# Cellar's speed at 90611c5, against 2.0.0 and 1.4.2

Raw values of 2026-12-23, one JSON line a value: the row, its round, the tree (`arm`), `ns` an
operation. Weigh a file with `gunzip -k` and `node by-row.mjs weigh FILE NEW/BASE`.

| Condition | Value |
| --- | --- |
| Workloads | `scripts/bench-workloads.mjs` of Cellar 90611c5, over each tree; the `frames` files: its `scripts/bench-frames.mjs --runs 3`, figures in us though the field says `ns` |
| Trees | `cur`, `curB`: 90611c5; `r200`: e6a098e (2.0.0); `r142`, `r142B`: 3ceeff2 (1.4.2); `c-X`: commit X |
| Changed trees | `nocopy`: 90611c5 with `SHORT_COPY` 0; `cdc-lim0`: cdc1e5b with it 0; `cdc-oldcopy`: cdc1e5b with one of its copies as before; `cdc-oldlend`: cdc1e5b with `lending.js` as before |
| Order | a fresh process a value, the trees by turns within a round, their order changing |
| Verdict | the median of the rounds' ratios, 95 % interval by bootstrap; slower where all of it is past 1.03, in two runs |
| Noise floor | one tree given twice, in the same file (`curB/cur`, `r142B/r142`), where the run had it |
| Machine | 4-core Xeon VM, 2.10 GHz, Linux 6.18, no other work; cores idle for 300 ms before each value |
| Runtime | Node 24.24.0 |
| GPU, browser | none used |
| Power plan | not recorded |

| File | Rounds | What it asks |
| --- | --- | --- |
| `screen` | 7 | every row; those 2.5 times faster than 1.4.2 in a first pass are not run on 1.4.2 |
| `confirm` | 20 | the 25 rows in doubt |
| `spaced-commits` | 10 | four rows over nine commits from 2.0.0 on |
| `past-budget`, `lend`, `full-cache`, `full-cache-2` | 7, 25, 25, 30 | which commit |
| `lend-copy-limit`, `lend-commit-parts` | 25 | what in cdc1e5b |
| `lend-a4d94c3` | 40 | the lend row at a4d94c3 (`a4d`, `a4dB`), by `by-row.mjs` itself |
| `to-2.0.0`, `since-1.4.2` | 20, 30 | which release |
| `frames`, `frames-spaced` | 15, 18 | faults and the rest of the frames' costs |

`cache put past its budget` is not measured on 1.4.2: its reader cannot run the row.
