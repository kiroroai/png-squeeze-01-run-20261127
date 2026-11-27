# PNG Squeeze — lossless PNG optimizer

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/kiroroai/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/kiroroai/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

A lossless PNG re-encoder written from scratch in pure TypeScript + Node
built-ins, for the [png-squeeze-01-run-20261127](https://make.fun/c/png-squeeze-01-run-20261127)
bounty on make.fun. One program answers all 8 screenshots (1280x720 RGBA)
of a set in a single run, writing each back as the smallest valid PNG it can.

## How it works (`main.ts`, no dependencies)

1. **Own PNG decoder** — parses chunks, inflates the IDAT stream with
   `node:zlib`, un-filters rows (all five filters, all colour types).
2. **One analysis pass** over the pixels: unique colours, all-grey?,
   all-opaque?
3. **Smallest loss-less representation per instance**: palette (≤256 colours,
   with PLTE + tRNS), grey, grey+alpha, RGB, or RGBA — whichever compresses
   smallest.
4. **Filter search**: tries six whole-image filter strategies for real —
   per-row adaptive (sum-of-absolute-values cost), all-Paeth, all-Sub,
   all-Up, all-Avg, all-None — deflates each at zlib level 9 and keeps the
   smallest; the winning stream is also tried with `Z_FILTERED` and
   `memLevel: 9`.
5. **Strict writer**: IHDR, PLTE, tRNS, IDAT, IEND only, bit depth 8, not
   interlaced. Fully deterministic — no clock, no randomness.

If anything fails on an instance, the program falls back to copying the
input file verbatim (still a valid, pixel-exact PNG).

## Local grade (practice set, kit `grade-local --driver process`)

| | bytes | score |
| --- | --- | --- |
| This entry | 563,717 | **700,974** |
| House baseline (fixed-paeth 1.0.0) | 708,151 | 420,399 |

8/8 instances answered, byte-identical across two runs, ~25 s per run
(wall budget is 60 s).

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
