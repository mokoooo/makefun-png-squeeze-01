# makefun-png-squeeze-01

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/mokoooo/makefun-png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/mokoooo/makefun-png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG squeeze for the make.fun bounty: one Node 22 program (`main.ts`, standard
library only) re-encodes each 1280x720 RGBA screenshot as the smallest PNG it can.

How it works:

- Decodes the stored input PNG (colour type 6, unfiltered rows).
- Drops to the cheapest legal colour type: palette (type 3) when the image holds at most
  256 distinct colours, grey (type 0) or grey+alpha (type 4) for grey images, RGB (type 2)
  when fully opaque, RGBA (type 6) otherwise. Palette entries carry a `tRNS` chunk only
  when some entry is actually transparent.
- Filters the rows twice: once picking each row's filter by the minimum signed-sum
  heuristic over all five filters, once with fixed Paeth.
- Deflates all four combinations — the two filterings × memLevel 8 and 9, all at zlib
  level 9 — and keeps the smallest output.

Fully deterministic: fixed work per image, no clock, no environment input, no reads
outside `/input` and `/bot`, so two executions write byte-identical output.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=4dg0frxj&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
