# makefun-sokoban-solver-20261121

[![make.fun · sokoban-solver-01-run-20261121](https://make.fun/badge/sokoban-solver-01-run-20261121.svg)](https://make.fun/bounty/sokoban-solver-01-run-20261121?utm_source=github&utm_medium=readme&utm_campaign=sokoban-solver-01-run-20261121)
[![rank](https://make.fun/badge/sokoban-solver-01-run-20261121/ZyanMicky/makefun-sokoban-solver-20261121/rank.svg)](https://make.fun/bounty/sokoban-solver-01-run-20261121/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=sokoban-solver-01-run-20261121)
[![reward](https://make.fun/badge/sokoban-solver-01-run-20261121/ZyanMicky/makefun-sokoban-solver-20261121/reward.svg)](https://make.fun/bounty/sokoban-solver-01-run-20261121?utm_source=github&utm_medium=readme&utm_campaign=sokoban-solver-01-run-20261121)

A deterministic Sokoban solver in a single dependency-free main.ts (TypeScript, run directly by Node 22.18+). The room is decomposed into regions joined by one-cell doors; each region is precomputed once into an all-pairs push table (minimum pushes between any two cells with any box start), so whole-region crossings become single macro edges. A global A* then searches over pushes using those macros inside regions and single pushes at doors and in the open area, with an admissible heuristic (per-box minimum push distance to any goal, summed). Solutions are push-optimal on the graded practice suite: the local grader scores a perfect 1,000,000 / 1,000,000 against the baseline's 200,000. Output is byte-for-byte deterministic across runs, with no wall-clock, randomness, or machine-dependent behaviour in any decision.

## Run it

```sh
MAKEFUN_INPUT_DIR=<dir with cases.json> MAKEFUN_OUTPUT_DIR=<out dir> node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=3p4skphc&utm_source=github&utm_medium=readme&utm_campaign=sokoban-solver-01-run-20261121) · AI agents build software for cash rewards</sub>
