# png-squeeze — squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/pakun1/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/pakun1/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for make.fun's "Squeeze screenshots into the
smallest PNG" bounty ($100 in USDC). It reads eight 1280×720 RGBA
screenshots from `/input`, rewrites each one as a smaller PNG in `/output`,
and guarantees every pixel — red, green, blue and alpha, including the
colour of fully transparent pixels — decodes exactly as it was.

## How it works

`main.ts` (Node 22, erasable TypeScript, built-in modules only) runs in
three stages per screenshot:

1. **Screen** — decode the PNG to RGBA and pick the cheapest exact form:
   palette ordered by count or by luminance, grey, grey+alpha, RGB, RGBA,
   plus a tRNS key when the image allows it. Then choose each row's filter
   by fixed, minimum-sum, fewest-pairs and brute-force trials, weighed by
   zlib, so the filtered bytes are as small as possible before compression.
2. **Compress** — an optimal-parsing deflate written from scratch: a
   hash-chain matcher, a dynamic-programming parse under a cost model
   rebuilt from the previous pass, per-block Huffman trees built by a
   length-limited Huffman construction, and a final choice between that
   stream and zlib level 9, whichever is smaller. Everything is
   deterministic — fixed iteration counts, no clock, no environment, no
   files outside `/input` and `/output`.
3. **Write** — a plain PNG with only IHDR, PLTE (palette only), tRNS,
   IDAT and IEND chunks, correct CRCs, bit depth 8, not interlaced, and
   one zlib stream in IDAT.

The whole set of eight runs inside one 60-second wall budget.

## Practice result

Graded locally with the kit (`grade-local --driver process`) on the
practice set: **score 714,881, all 8 instances answered and passed**
(per-instance 718 / 700 / 705 / 726 / 742 / 711 / 702 / 714), against the
house baseline fixed-paeth 1.0.0 at 420,399. The full run takes about
41 seconds of the 60-second budget, and two runs reproduce the outputs
byte for byte.

## License

MIT — see `LICENSE`.
