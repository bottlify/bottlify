# A skeleton of the program, made as it loads

Status: plan, 2026-12-22. No product code. The figures were measured on 2026-12-21 and 22
unless marked *expected*; those of 3D games were taken by the session that coordinates this
work, on its own machine. Conditions are in [Figures](#figures).

A worker reads the image while the program starts and records where its functions and blocks
begin and its jump tables: no code, 6-7 % of the code's size. The translator then fills one
region a function with the blocks that ran, instead of discovering the function's shape piece
by piece.

## The contract

The skeleton is a hint. It says what to translate together, what to prepare and what to look
at. It never says what may be left out of the code: no flag, register store or memory check
goes because of it. What it missed, or has wrong, costs time: the translator still reads the
program's bytes, checks each jump's target and goes to the interpreter for the rest, as today.
Two gates hold this: a skeleton spoiled on purpose (starts missing, false, shifted) against the
interpreter, and code written over or unpacked, whose part of the skeleton is dropped with the
page by the path that drops its translations.

## Steps

1. A switch whose entry is loaded into a register before the jump, one mechanism at both
   widths. Useful alone.
2. In a large function, jumps back into the middle of a loop go through the function's own
   dispatch, not out through the entry hash.
3. The scan, in a translation worker, its table in the guest's memory, serving what it has
   found so far.
4. One region a function, filled from the hot counts, stopping where another region of the
   function begins, but never at a block on a loop of the function
   ([its speed](#the-rules-apart-and-their-speed)).

Before 3 and 4: what filling costs; a first answer is under
[Live](#live-with-no-record-of-an-earlier-run). Re-forming a region each time a block first ran was refuted
twice on 2026-12-04 by its weight ([negative results](negative-results.md)). The prototype's
gains used a record of an earlier run, so they do not answer this.

## Where it lives

In the guest's memory from the first version, as numbers in tables: the functions, the blocks,
the jump tables, the hot counts and each region's list of blocks. Every runtime of the process
and every worker reads them in place. There is no JS object a function or a block, and a step
that fills a region makes no garbage. Neither the scanner nor the patch of the prototype is
built so; they measure what the shape is worth.

A translation is to have one record in shared memory too, planned apart. A region's list of
blocks belongs to both, so the two are settled as one form before either is built.

Its gate: a run's allocations counted with and without the skeleton, and the same tables read
by two runtimes at once while a worker still adds to them.

## Skeleton, translator and compression as one system

The skeleton knows a program's functions and blocks beforehand, so it can say which translated
piece is bigger than it needs to be. Three uses, in the order they are expected to pay. The
order is itself to be tested.

| Use | What suggests it | Measured by | Refuted if |
| --- | --- | --- | --- |
| Not making it: one region a function, no block in two regions without a reason | guest code held over distinct: Crysis 2.14 and 1.76, CoD4 1.53-1.71, SQLite 1.87, Lua 1.63; 78 482 of the 292 632 blocks one Crysis runtime formed first were in a region already | bytes made and held; held over distinct; time, as a copy in a loop saves a call | held falls by less than a tenth, or a row slows past its noise |
| Knowing what is temporary: the module of a function still being filled is not compressed or kept | Crysis made 344 MB to hold 96; in Doom 3, 98 of 144 MB of functions kept for a relink were never read again | bytes compressed and kept; the workers' time; how often a module judged temporary was wanted again | those wanted again cost more than was saved |
| A budget: wasm bytes a guest byte expected of a block of its kind, those far past it named | 33 bytes a guest byte on CoreMark's 21 functions, where 10 is possible | first a report only: the share of all held bytes in the pieces it names | the excess is spread evenly, with no pieces to name |

- The first use needs a list of the reasons a copy is worth its bytes. One is known: a small
  callee inside a loop, where a stop costs more than the copy (2026-12-18, `sort` 1.2-2.5 times
  slower without it).
- The second depends on step 4: "still being filled" needs a rule for when a function is full,
  and a program can always reach a new block later.
- The third is about size only, under the contract above: a piece past its budget is looked at,
  never cut because of it.
- The three overlap. What is not made is not compressed either, so each is measured over the
  one before, not alone.

Every measure is taken on the same runs: bytes made, held and compressed, and each thread's
time, on Crysis, CoD4 and Doom 3 beside Lua and SQLite.

## Live, with no record of an earlier run

Functions from the scan, blocks from the live hot counts, no region formed again: a function is
formed from its start once, when a block of it first runs hot, and what runs later in it is
formed apart, stopping where another region of the function begins. 2026-12-22, one run an arm,
output equal to the processor's, regions of the usual 128 blocks; today is cork 9ba1be372.

| | wasm held, MB | made, MB | guest code held / distinct | V8's code made, MB | time, s |
| --- | ---: | ---: | ---: | ---: | ---: |
| SQLite, today | 21.2 | 22.0 | 1.87 | 69.4 | 15.3 |
| SQLite, skeleton | 16.8 | 17.7 | 1.43 | 54.8 | 13.2 |
| Lua, today | 4.6 | 8.3 | 1.63 | 27.1 | 16.5 |
| Lua, skeleton | 4.1 | 5.9 | 1.52 | 18.9 | 14.1 |
| CoreMark, today | 0.16 | 0.37 | 1.55 | 1.6 | 10.7 |
| CoreMark, skeleton | 0.16 | 0.34 | 1.28 | 1.4 | 7.7 |

- The bench's rows, 3 rounds, checksums right, cork 8cbf42372 against the skeleton (wasm held at
  the end, KB; share of the processor's speed, %):

  | | held, today | held, skeleton | speed, today | speed, skeleton |
  | --- | ---: | ---: | ---: | ---: |
  | `containers`, x86 | 410 | 233 | 29.8 | 28.7 |
  | `containers`, x64 | 468 | 259 | 24.9 | 25.3 |
  | `vm`, x86 | 248 | 257 | 17.6 | 17.7 |
  | `vm`, x64 | 322 | 325 | 11.5 | 11.5 |
  | `lz`, x86 | 114 | 115 | 14.9 | 15.1 |
  | `lz`, x64 | 146 | 145 | 12.0 | 12.1 |

  What grows in `vm` is not known yet: to be read off its regions, today's beside the skeleton's.
- The time compares more than the skeleton: its arm has the next-page fix, which is worth a
  quarter of CoreMark's time by itself. Its share on SQLite and Lua is not measured apart.
- What is held varies a little run to run with the relinks' timing (Lua 4.6 to 6.6 MB).
- Without the stop at the function's other regions SQLite holds 19.0 MB (1.81).
- Regions of up to 640 blocks hold more, not less: SQLite 25.4 MB, Lua 6.3.
- A callee on no loop never formed into its caller, with no skeleton: SQLite 21.0 to 20.7 MB,
  the bench 4.0 to 4.4 MB. Not worth it.

### The rules apart, and their speed

**Invalidated 2026-12-22, the "loops whole" and "cut anywhere" columns.** The prototype's scan took
a block that only returns for one of the loop before it (SQLite x86 27 339 blocks on a loop, 19 753
rightly), so "loops whole" stopped at fewer places than its rule says. To be measured again with
the scan of the product (`modules/cork/src/scan.js`). "Dispatch" is not touched by it; the rule that
went in is another, a loop of more than 32 blocks.

2026-12-22, over cork 8cbf42372, so the next-page fix is in every arm. Node 24.24, 4-core Xeon at
2.10 GHz, seven rounds, the arms alternating, each program's output the same in every arm. Time is
the median of each round's ratio to today, the range in brackets.

- dispatch: steps 1 and 2 alone. The weight is step 2's: SQLite x86 made 20.2 MB with it alone,
  22.2 with step 1 alone (one run each).
- cut anywhere: a region starts at its function's start and stops at any block on no loop of its
  own that another region of the function holds.
- loops whole: the same, but not at a block on a loop of the function, which the scan knows.

| time | dispatch | cut anywhere | loops whole |
| --- | --- | --- | --- |
| SQLite x86 | 0.98 (0.87-1.26) | 0.90 (0.87-1.15) | **0.94 (0.86-0.99)** |
| SQLite x64 | 0.98 (0.85-1.13) | 1.17 (1.02-1.41) | **0.88 (0.82-0.99)** |
| Lua x86 | 0.90 (0.80-1.06) | 0.88 (0.73-1.15) | 0.91 (0.77-1.12) |
| Lua x64 | 1.01 (0.88-1.06) | 1.03 (0.89-1.07) | 1.03 (0.84-1.15) |
| CoreMark x86 | 1.00 (0.85-1.11) | 0.92 (0.84-1.03) | 0.91 (0.89-1.28) |
| geometric mean | 0.973 | 0.976 | **0.933** |

| wasm made, MB (median) | today | dispatch | cut anywhere | loops whole |
| --- | ---: | ---: | ---: | ---: |
| SQLite x86 | 22.3 | 20.2 | 17.5 | 19.0 |
| SQLite x64 | 33.5 | 30.1 | 17.8 | 25.5 |
| Lua x86 | 8.8 | 7.1 | 5.8 | 6.3 |
| Lua x64 | 6.4 | 6.1 | 5.8 | 5.8 |
| CoreMark x86 | 0.38 | 0.38 | 0.34 | 0.34 |

Loops whole is the rule taken: it was faster than today in every round on SQLite at both widths.
Cutting anywhere is lighter and was slower in every round on SQLite x64: its regions part inside
loops, 54 M transfers against 46. The rows of Lua and CoreMark lie inside this machine's noise.

The longest single forming does not change: SQLite 31-36 ms in every arm, Lua 12-23, CoreMark 8-9.

An image does not always load where its file says (SQLite and Lua x64 load at 0x400000, not at
0x140000000): the table holds offsets into the image.

On today's cork SQLite's copies are 64.8 % overlap inside one function, 21.6 % callees on no
loop and 13.4 % callees on a loop (Lua 25.1, 51.1 and 22.4). A quarter of what SQLite's regions
hold never ran.

## Open questions

1. How many regions are formed before their function is known, and what that costs.
2. Why SQLite ran slower in the prototype (21.1 to 23.5 s, one run) while holding a fifth less.
3. From what size a function takes its own dispatch: 160 blocks was a guess. The curve from 40
   to 640.
4. The scan's coverage at 64 bits, and on games against what ran.
5. Of the 33 wasm bytes a guest byte: how much is the frame table, how much registers stored
   and loaded at regions' edges, how much exits. Only the last two are the skeleton's to win.
6. Two runtimes of one process each hold their own form of a function (Crysis 1.76 and 2.14,
   counted apart). What one skeleton shared by them saves: at least one shape for both, so that
   one's function can be taken by the other.
7. When the scan runs again: for a second image, a library loaded late, and a program that
   unpacks itself, whose code is bytes written after the first scan.

## Figures

- Scan, first pass in a process, x86: Lua 125 ms, 16 KB for 237 KB of code, 97.8 % of the
  functions a run entered and 99.1 % of the blocks that ran; SQLite 169 ms, 58 KB for 903 KB,
  98.2 and 99.8 %. Doom 3 616 ms, 198 KB for 2.87 MB; Crysis 370 ms, 131 KB for 2.41 MB, a
  game running beside it.
- Prototype on Lua, 3 interleaved pairs, output equal to the processor's: time 0.84 (0.71-0.85),
  held 4.7 to 2.7 MB, transfers 127 to 60 million. SQLite and CoreMark, one run each with other
  work on the machine: held 21.5 to 17.2 MB and 0.2 to 0.1 MB.
- Machine: 4-core Intel Xeon at 2.80 GHz, Node 24.24.0, cork 9691e2d05 with the next-page
  window fix. The scratch change and the scanner: `tools/prototype/skeleton-scan/`.
