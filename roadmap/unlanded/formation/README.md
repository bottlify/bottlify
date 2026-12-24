# Formation: what is known and what is open

Data and scratch tools, not to be merged. As of 2026-12-24. Counts are machine instructions a guest
instruction (`translator-bench`, tools of cloud/cork-split 6c8be99e0, node 24.24.0 under qemu 8.2.2),
one run a side. `counts/` has the bench's own files: `s1-*` the start point 90c0f876c against
ee0b8cf4b, `cube-ROW-K` the switches (K 1: all rules against no stops; 2: no translateOnce against no
loop bound; 3: neither stops nor once against neither stops nor bound; 4: neither once nor bound
against none), `form4-*` the loop rule by the switch against the one before.

## The three rules, code / start / whole / KB of wasm made

Tree 1a2de1712 with the rule of what ran. vm's rows and the first six of entities sse are with its
first mend, which made vm worse; no row of vm was counted again.

| row | all | no stops | no once | no loop bound | no stops, no once | no stops, no bound | no once, no bound | none |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| vm sse | 6.91 12.9 8.81 66 | 6.84 13.2 8.84 74 | 6.91 12.9 8.80 66 | 5.97 14.3 8.52 126 | 6.84 13.1 8.82 74 | 6.47 14.7 9.00 134 | 5.97 14.3 8.51 126 | 6.47 14.7 8.98 134 |
| vm x64 | 9.46 18.4 11.56 143 | 10.58 19.3 12.64 129 | 9.46 18.4 11.55 145 | 8.20 21.9 11.27 293 | 10.58 19.4 12.66 132 | 8.07 24.0 11.62 337 | 8.20 21.9 11.27 296 | 8.07 24.1 11.64 340 |
| entities sse | 7.45 21.0 14.50 587 | 7.45 21.0 14.49 587 | 7.19 21.1 14.20 606 | 6.86 21.0 12.37 649 | 7.19 21.1 14.20 606 | 6.86 21.0 12.37 649 | 6.61 21.1 12.09 669 | 6.61 21.1 12.09 669 |
| entities x64 | 12.35 28.3 24.21 945 | 12.35 28.4 24.22 949 | 11.94 27.9 23.86 959 | 12.02 28.3 21.08 1042 | 11.94 27.9 23.83 966 | 12.02 28.4 21.09 1046 | 11.60 27.9 20.72 1055 | 11.60 27.9 20.68 1063 |
| containers sse | 2.51 13.1 5.62 153 | 2.45 12.4 5.41 124 | 2.51 13.5 5.71 155 | 2.52 13.9 5.83 176 | 2.46 12.9 5.54 127 | 2.47 12.4 5.42 130 | 2.52 14.2 5.91 178 | 2.47 13.0 5.57 132 |
| containers x64 | 4.89 19.1 9.38 267 | 4.82 18.5 9.17 233 | 4.89 19.2 9.47 279 | 4.90 19.8 9.61 306 | 4.82 18.8 9.26 249 | 4.83 18.5 9.19 243 | 4.90 20.0 9.73 317 | 4.83 18.7 9.27 259 |
| spread sse | 5.69 52.0 17.66 1773 | 5.64 50.4 20.29 2717 | 5.30 58.9 24.17 4302 | 5.69 52.0 17.66 1773 | 5.13 55.9 22.89 3910 | 5.64 50.4 20.29 2717 | 5.30 58.9 24.17 4302 | 5.13 55.9 22.89 3910 |
| lua32 | 7.44 157 59.6 4586 | 8.29 295 116.4 12338 | 7.29 165 60.0 4820 | 8.20 112 53.7 4226 | 8.24 308 105.9 11405 | 8.74 290 96.5 11323 | 8.02 189 68.6 7108 | 8.70 323 105.7 13134 |

Not counted: lua64 and sqlite32 of the eight, so translateOnce for SQLite alone.

## Blocks compiled again, by cause (tree 31cea54e1, no worker, no store, bare counts)

| program | blocks | again | formed again with callees | a new entry runs into held code of its function | a callee held elsewhere | loop copies | entry inside another |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Lua32 frame 400 | 14363 | 72 % | 4785 | 2989 | 1317 | 897 | 276 |
| SQLite32 size 5 | 42419 | 49 % | 2223 | 11319 | 4407 | 1582 | 1160 |
| entities 1000 | 1534 | 66 % | 438, new callees 447 | 8 | 0 | 0 | 114 |

A relink comes in none of these runs (it waits for 2^30 quiet instructions).

## Call of Duty 4, bog_a at 230 s, two executors (lists of fc5f3338a, by share of guest code)

70.7 MB held: further x87 tops of an entry 13.0 (the same code 8.3), a region whole inside another
10.2, the same region in both executors 8.1, functions of regions gone 1.7. They overlap. The
function lengths in those lists are wrong and used nowhere here (`cod4b.py`, not `cod4.py`'s table).

## Open

1. absorb (cloud/absorb-whole) and the tops (cloud/tops-asked) wait for the game's record.
2. entities x87 on cloud/tops-asked against cloud/absorb-whole: code 0.903, start 1.321, whole
   1.096, wasm 1062 to 1334 KB. It has no entry at two tops: the function at 403140, of up to 527
   blocks, is formed again for one indirect call after another, and when each comes due moved.
   Bare, KB: 1166, with the tops 1438, with cloud/wip-reform-rules over them 1238.
3. A price for a copied straight way: transfers it spares (countTransfers) for blocks copied.
4. One form for all tops past an entry's first, if many of them run often (cloud/try-tops says).
5. Garbage: region.js copies `starts` (8 bytes an instruction) and `marks` for each region, and
   reads code a byte a call; `garb.mjs` lists allocation by site.
6. The page on overlapping regions of one function was not begun.
