// Undervisited Radar: rank the next Roblox breakout.
//
// Reads one snapshot JSON from /input/<id>.in and writes {"ranked": [...]} to
// /output/<id>.out: at most 10 eligible games (visits < 25,000) most likely to
// reach 100,000 visits within 30 days, most likely first.
//
// Model (fitted on the 12 public practice snapshots + their outcomes):
//  - Clean one-day spikes: a day >3x the median of the 3 prior days is replaced
//    by that baseline (and its declining tail with it). Spikes fade; they are
//    the single biggest source of false positives.
//  - Level = mean of the last 3 non-zero cleaned daily counts.
//  - Growth = log-linear slope of daily visits (last 7 days blended 30/70 with
//    the whole 14 days), shrunk toward a 2%/day prior when few non-zero days
//    exist. Games with <=3 non-zero days use a fixed 3%/day prior rate.
//  - Staying power: favorites share and session length scale the growth rate
//    (favorites/0.05 capped 0.4..1.2, session/15 capped 0.55..1.25, geometric
//    mean). Low favorites + short sessions = growth that does not last.
//  - Project 30 days: daily level grows at the scaled rate, the rate decaying
//    with a 25-day half-life; rank by visits + projected future visits.
//  - Week type from the 90th percentile / median of eligible games' slopes:
//    no-breakout weeks have a weak upper tail (p90 < 0.047 and median < -0.012)
//    -> answer the empty list (any pick scores 0 there). Viral weeks
//    (p90 >= 0.15) have 11+ breakouts, so all 10 picks are free (the score
//    denominator is capped at 10) -> pick 10. Normal weeks -> pick 5, quiet
//    weeks -> pick 2: with few breakouts, extra picks only grow the denominator.
//  - Only games projecting >= 60,000 total visits are picked.
//
// Deterministic, no randomness, no network, no dependencies. Runs in ~ms.
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from "node:fs";
import { join, basename, dirname } from "node:path";

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
};

const EMPTY_P90 = 0.047;
const EMPTY_MED = -0.012;
const VIRAL_P90 = 0.15;
const NORMAL_P90 = 0.09;
const PICK_FLOOR = 60000;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

// Replace one-day spikes (and their declining tail) with the pre-spike baseline.
function cleanSeries(d: number[]): number[] {
  const n = d.length;
  const dc = [...d];
  let i = 0;
  while (i < n) {
    if (i >= 1) {
      const prior = dc.slice(Math.max(0, i - 3), i).filter((x) => x > 0);
      const base = prior.length > 0 ? median(prior) : 0;
      if (base > 0 && dc[i] > 3 * base && dc[i] > 300) {
        let j = i;
        while (j < n && dc[j] >= base * 1.5 && (j === i || dc[j] < dc[j - 1])) {
          dc[j] = base;
          j++;
        }
        i = j;
        continue;
      }
    }
    i++;
  }
  return dc;
}

// Log-linear slope of (index, log value) points; null when too few points.
function logSlope(pts: [number, number][]): number | null {
  if (pts.length < 4) return null;
  const mx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const my = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  let num = 0;
  let den = 0;
  for (const [x, y] of pts) {
    num += (x - mx) * (y - my);
    den += (x - mx) * (x - mx);
  }
  return den === 0 ? 0 : num / den;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

type Feats = {
  level: number;
  slope: number;
  slopeAll: number;
  favr: number;
  sess: number;
  nnz: number;
  last: number;
  visits: number;
};

function features(g: Game): Feats {
  const d = g.daily_visits.map(Number);
  const dc = cleanSeries(d);
  const nz = dc.filter((x) => x > 0);
  const nnz = nz.length;
  const last3 = nz.slice(-3);
  const level = last3.length > 0 ? last3.reduce((s, x) => s + x, 0) / last3.length : 0;
  const pts7: [number, number][] = [];
  dc.slice(-7).forEach((x, i) => {
    if (x > 0) pts7.push([i, Math.log(x)]);
  });
  const ptsA: [number, number][] = [];
  dc.forEach((x, i) => {
    if (x > 0) ptsA.push([i, Math.log(x)]);
  });
  const s7 = logSlope(pts7);
  const sA = logSlope(ptsA);
  const slopeAll = sA !== null ? sA : s7 !== null ? s7 : 0;
  const slope = s7 !== null ? s7 : slopeAll;
  return {
    level,
    slope,
    slopeAll,
    favr: g.visits > 0 ? g.favorites / g.visits : 0,
    sess: g.avg_session_min,
    nnz,
    last: d.length > 0 ? d[d.length - 1] : 0,
    visits: g.visits,
  };
}

// Projected total visits (snapshot visits + next 30 days).
function projectedTotal(f: Feats): number {
  let level = f.level;
  let r: number;
  if (f.nnz <= 3) {
    r = 0.03;
  } else {
    const rObs = 0.3 * f.slope + 0.7 * f.slopeAll;
    const shrink = f.nnz / (f.nnz + 4);
    r = rObs * shrink + 0.02 * (1 - shrink);
  }
  r = clamp(r, -0.15, 0.2);
  const qf = clamp(f.favr / 0.05, 0.4, 1.2);
  const qs = clamp(f.sess / 15, 0.55, 1.25);
  const rEff = r * Math.sqrt(qf * qs);
  // A huge single day on a 1-2 day old game looks like a launch spike: halve it.
  if (f.nnz <= 2 && f.last > 2500) level *= 0.5;
  let fut = 0;
  let lv = level;
  for (let t = 1; t <= 30; t++) {
    const decay = Math.pow(0.5, (t - 1) / 25);
    lv *= 1 + rEff * decay;
    fut += lv;
  }
  return f.visits + fut;
}

function main(): void {
  // The grader hands the case over through MAKEFUN_INPUT_DIR /
  // MAKEFUN_OUTPUT_DIR (process driver) or mounts it at /input and /output
  // (docker sandbox). Explicit argv paths / INPUT_PATH / OUTPUT_PATH are for
  // local testing and win when given.
  const inputDir = process.env.MAKEFUN_INPUT_DIR || "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  let inputPath = process.argv[2] || process.env.INPUT_PATH || "";
  let outputPath = process.argv[3] || process.env.OUTPUT_PATH || "";
  if (!inputPath) {
    const files = existsSync(inputDir)
      ? readdirSync(inputDir).filter((f) => f.endsWith(".in")).sort()
      : [];
    if (files.length === 0) {
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(join(outputDir, "answer.out"), JSON.stringify({ ranked: [] }));
      return;
    }
    inputPath = join(inputDir, files[0]);
  }
  if (!outputPath) {
    const id = basename(inputPath).replace(/\.in$/, "");
    outputPath = join(outputDir, id + ".out");
  }
  let ranked: string[] = [];
  try {
    const snap = JSON.parse(readFileSync(inputPath, "utf8")) as {
      games?: Game[];
    };
    const games = Array.isArray(snap.games) ? snap.games : [];
    const elig = games.filter((g) => g && typeof g.id === "string" && g.visits < 25000);
    // Compute each game's features once; reuse them for the week-type
    // classification and for the ranking itself.
    const scored = elig.map((g) => {
      const f = features(g);
      return { id: g.id, total: projectedTotal(f), slopeAll: f.slopeAll };
    });
    // Week type from the growth distribution of eligible games.
    const slopes = scored.map((s) => s.slopeAll).sort((a, b) => a - b);
    const n = slopes.length;
    const p90 = n > 0 ? slopes[Math.floor((9 * n) / 10)] : 0;
    const med = n > 0 ? slopes[Math.floor(n / 2)] : 0;
    if (!(p90 < EMPTY_P90 && med < EMPTY_MED)) {
      scored.sort((a, b) => b.total - a.total || (a.id < b.id ? -1 : 1));
      const k = p90 >= VIRAL_P90 ? 10 : p90 >= NORMAL_P90 ? 5 : 2;
      ranked = scored
        .slice(0, k)
        .filter((s) => s.total >= PICK_FLOOR)
        .map((s) => s.id);
    }
  } catch {
    ranked = [];
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, JSON.stringify({ ranked }) + "\n");
}

main();
