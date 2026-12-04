# Undervisited Radar: Rank the Next Roblox Breakout

Entry for the make.fun bounty "Undervisited Radar: Rank the Next Roblox
Breakout". The program reads one snapshot JSON (`{"snapshot_date", "games"}`
with 14 daily visit counts per game) from `/input/<id>.in` and writes a
ranked shortlist of at most 10 eligible game ids (visits < 25,000) most
likely to pass 100,000 visits within the next 30 days to `/output/<id>.out`.

## How it works

- **Spike cleaning**: a day more than 3x the median of the 3 prior days is
  replaced by that baseline (plus its declining tail). One-day spikes fade;
  they are the biggest source of false positives.
- **Level**: mean of the last 3 non-zero cleaned daily counts.
- **Growth**: log-linear slope of daily visits (last 7 days blended 30/70
  with the whole 14 days), shrunk toward a 2%/day prior when few non-zero
  days exist; games with 3 or fewer non-zero days use a fixed 3%/day prior.
- **Staying power**: the favorites share and session length scale the growth
  rate (favorites/0.05 capped 0.4–1.2, session/15 capped 0.55–1.25).
- **Projection**: 30 days of daily visits growing at the scaled rate, the
  rate decaying with a 25-day half-life. Games are ranked by snapshot visits
  plus projected future visits.
- **Week type**: from the 90th percentile and median of eligible games'
  slopes. A weak upper tail (p90 < 0.047 and median < −0.012) means a
  no-breakout week, answered with an empty list. Viral weeks (p90 ≥ 0.15)
  pick 10, normal weeks pick 5, quiet weeks pick 2 — with few breakouts,
  extra picks only grow the score denominator. Only games projecting at
  least 60,000 total visits are picked.

## Dev results (kit checker, bar 0.4)

12 of 13 public examples pass (total DCG 10.44/13): the brief example scores
1.0; quiet weeks 0.39–1.0, normal weeks 0.50–0.64, viral weeks 0.77–0.94,
and all three no-breakout weeks score 1.0 with an empty list. The one miss
is p01 (0.387), a quiet week where the second breakout is a 3-day-old game
whose 3-day history declines — indistinguishable from a fading launch.

## Run

```sh
node main.ts            # reads /input/<id>.in, writes /output/<id>.out
node main.ts in.json out.json   # explicit paths (local testing)
```

Deterministic, no randomness, no network, no dependencies. Runs in ~0.2 s
per snapshot (cap: 2 s).
