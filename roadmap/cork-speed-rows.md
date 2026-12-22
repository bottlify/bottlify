# cork's speed against its tree of 14 November

Status: measurements, 2026-12-22.

Share of the processor's speed, %, median of 5 rounds; the last column is the time of "page"
over cork's in the same round, median and range.

| Row | Processor, ms | `42c066d5` | `5ab11da` | cork `9691e2d05` | "page" | page / cork, time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| CoreMark, x86 | 1257 | 32.3 | 11.5 | 11.6 | 15.4 | 0.75 (0.74-0.76) |
| CoreMark, x64 | 1167 | 28.6 | 13.1 | 13.0 | 15.3 | 0.85 (0.82-0.88) |
| `vm`, x86, x87 | 483 | 38.9 | 17.7 | 18.0 | 17.5 | 1.03 (1.02-1.04) |
| `entities`, x86, x87 | 1025 | 22.6 | 19.2 | 20.0 | 19.8 | 0.99 (0.98-1.02) |
| `math`, x86, x87 | 448 | 37.1 | 27.1 | 27.8 | 27.7 | 1.00 (0.98-1.01) |
| `path`, x86, x87 | 386 | 47.3 | 32.3 | 32.2 | 32.0 | 1.01 (1.00-1.03) |
| `lz`, x86, x87 | 465 | 34.2 | 14.7 | 14.5 | 14.6 | 0.98 (0.97-1.02) |
| `containers`, x86, x87 | 505 | 46.6 | 28.7 | 28.2 | 28.7 | 0.98 (0.96-1.03) |
| `spread`, x86, x87 | 559 | 15.8 | 8.3 | 8.4 | 8.3 | 1.00 (0.98-1.04) |
| `api`, x86, x87 | 471 | 49.9 | 29.9 | 29.5 | 34.3 | 0.86 (0.85-0.87) |
| `vm`, x86, SSE | 417 | 32.6 | 15.2 | 15.2 | 15.2 | 1.00 (0.96-1.01) |
| `entities`, x86, SSE | 919 | 22.5 | 18.7 | 19.7 | 19.5 | 1.01 (0.99-1.03) |
| `math`, x86, SSE | 364 | 34.0 | 35.3 | 35.4 | 35.4 | 1.00 (0.99-1.02) |
| `path`, x86, SSE | 371 | 46.2 | 31.2 | 31.3 | 30.7 | 1.03 (0.97-1.11) |
| `lz`, x86, SSE | 452 | 34.1 | 15.0 | 15.0 | 15.0 | 1.00 (0.98-1.03) |
| `containers`, x86, SSE | 481 | 48.0 | 29.7 | 29.7 | 29.5 | 1.00 (0.99-1.02) |
| `spread`, x86, SSE | 559 | 16.1 | 8.7 | 8.6 | 8.6 | 1.00 (0.96-1.04) |
| `api`, x86, SSE | 469 | 52.1 | 30.4 | 30.0 | 34.4 | 0.87 (0.86-0.88) |
| `vm`, x64 | 479 | 19.5 | 11.5 | 11.6 | 11.3 | 1.02 (0.96-1.05) |
| `entities`, x64 | 835 | 20.1 | 16.3 | 17.1 | 17.2 | 1.00 (0.98-1.05) |
| `math`, x64 | 335 | 34.5 | 30.7 | 31.0 | 30.7 | 1.00 (0.94-1.15) |
| `path`, x64 | 346 | 42.7 | 24.5 | 24.4 | 24.2 | 1.00 (1.00-1.02) |
| `lz`, x64 | 617 | 51.5 | 11.9 | 11.9 | 11.9 | 1.00 (0.99-1.00) |
| `containers`, x64 | 457 | 45.4 | 24.0 | 24.1 | 24.1 | 1.01 (0.95-1.03) |
| `spread`, x64 | 556 | 15.0 | 7.1 | 7.3 | 7.2 | 1.01 (0.99-1.03) |
| `api`, x64 (1 round) | 140 | 5.2 | 6.6 | 6.9 | 7.6 | 0.91 (0.91-0.91) |

"page" is cork 9691e2d05 with the change of 8cbf42372: a window of stores that ends
before a flagged next page no longer calls its helper. It costs 1.6 % more wasm at 32 bits and
1.1 % at 64 on the emit corpus.

## Conditions

- 4-core Intel Xeon at 2.80 GHz (a cloud VM), nothing else heavy on it: short scripts and tests
  of a second to a minute ran beside some rounds at low priority. Node 24.24.0 (V8 13.6). Power
  plan: not recorded.
- The bench's committed programs at ten times their own length; CoreMark at commit 1f483d5b,
  30 000 iterations, MinGW-w64 GCC 13 `-O2`, the x64 build at image base 0x400000 with static
  memory. The processor: `bench/bin/peload` and `peload64`, and CoreMark built for Linux with
  GCC 13 `-O2`.
- One process a run, translation on the engine's own thread, no store; the time is of `app.run`.
  Rounds interleaved, the arms' order turned by one each round, the processor in each round.
- `42c066d5` runs with the Cellar in its own tree, the others with Cellar f0dc0b3.
- Every run's checksum was the processor's.
- Stopped before its end: x64 `api` has one round, and Lua and SQLite were not run.

## What it says

- `42c066d5` (2026-11-14) is faster than cork on every row but `math` SSE and x64 `api` (one
  round): 1.1 to 4.3 times.
- CoreMark lost it in two steps, by single runs: the frame table on every access at `2f198a5b`
  (4.4 to 6.5 s), and about twice again when a 32-bit process took a scattered space by default,
  between `cf14cb881` and `077cbe263`. "page" takes back part of the second.
- `vm`, x87, by a bisect of the first parents of `42c066d5..5ab11da` (time over the processor's,
  median of 3 a step, steps of 10 % and more; 2.56 to 5.55):

  | commit | date | `vm` | `lz` |
  | --- | --- | ---: | ---: |
  | `c9461d1b`, a call in a loop takes its own copy of a callee | 11-17 | 1.49 | 1.03 |
  | `2f198a5b`, the frame table on every access | 12-01 | 1.24 | 1.25 |
  | `fef9b674`, CHECK in the frame table and in every reader | 12-02 | 1.13 | 1.31 |

  The three make 2.08 of `vm`'s 2.17, 95 % on a log scale. Of `lz`'s 2.35 they make 1.68: the
  rest was not bisected.
- Undoing the first does not help today: with no copies `vm` runs at 0.98-1.00 of its time at
  each build, and `sort` and `lua` on the stand move by no more than their noise at 32 bits, `sort`
  8 % slower at 64. What it cost then, something later costs now.
- What `vm` spends today, by samples of its hot function's machine code: 38 % in moves between
  registers and the stack, against 23 % in `42c066d5`. The loop has more values to keep than the
  processor has registers. One region from the function's start does not change it.
- Where those moves come from, by taking calls out: a framed access's rare path called a helper
  from inside the loop. With no call there, on `cloud/cork-frame-exit`, 3 rounds against 8cbf42372
  on another machine (4-core Xeon at 2.10 GHz): `vm` x87 0.82 of the time, `lz` x87 0.80, `vm` x64
  0.90, `lz` x64 0.99, `entities` 0.96, `containers` 1.01. The helper was called 0 times on six
  programs of seven. The machine code before and after is still to be compared.
- The frame exit and "page", by machine instructions an iteration (`run-count.mjs`, qemu 8.2.2,
  node 24.24, 300 warm, in a space, str, crc, vm, switch, game, tree and sort at both widths),
  against cork 5e3ed123d: "page" 1.008 (vm x64 1.034), both 0.964; the frame exit against "page"
  0.956, from str x64 0.913 to tree 0.998. SQLite's time, seven rounds: x86 1.01 and x64 0.96 with
  "page", 1.01 and 0.94 with both, ranges over 1.00: no loss, no proven gain. An earlier series of
  five rounds had x86 at 1.06, slower in all five; it did not repeat.
