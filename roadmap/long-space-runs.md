# A 64-bit program's memory without a table look-up

Status: 2026-12-24. Step 1 was built and taken out again, step 2 is built (B14 and A288 in
[`decisions.md`](decisions.md)), step 3 is a plan, no code. For whoever decides how translated code
reaches a 64-bit process's memory. *Measured*, *calculated* and *guessed* are marked; the conditions
are at the end.

## The answer

- **A base, a limit and a delta held in locals, with the table behind them, does not pay as the
  general form.** Of the machine instructions through the table it leaves 1.00 (geomean of seven
  rows; the eighth is below), and 0.97 to 1.04 of the time on three of them.
- **One run at a constant, as 32-bit code has, does**: 0.65 of the table's instructions in the
  guest's own code, 0.72 with the engine's work beside it, over eight rows; and
  0.73, 0.34, 0.80 and 0.73 of the time on four. It takes the 2.05 of 30 November to 1.47. It serves
  what lies in the run - image, stacks, heap - and not the reservations past 4 GiB.
- **Sixteen reservations of 512 MB cannot each have one base.** They are 8 GiB and the run's memory
  is 4 GiB at most. What has one base is a stretch Cellar placed together, some 16 MB of one.
- **A frame before a seam is dear, and that is cheap to mend.** The last frame of the main stack
  has SEAM up, so each access to it by a pointer takes the slow branch. Without the bit `lz` falls
  from 17.0 to 10.2, `api` by 6 % and `spread` by 3 %.

The order: the seam, then one run at 64 bits with a way out to the table, then the pieces, once a
stretch of a real Unity game is recorded to judge them by.

## Counted again: the guest's own code alone (measured)

The tables further down mix translated code with the engine's JavaScript. These part them, by the
meter of 2026-12-23 (`code`: the guest's translated code after the first 300 million instructions;
`start`: all the process does in those, V8's compiles too). Same trees and conditions; geomean of
the eight workloads, over November's.

| | code | start |
| --- | ---: | ---: |
| 64 bits, the table (now) | 2.02 | 2.14 |
| 64 bits, one run | **1.31** | 1.67 |
| 64 bits, the table, the three rules of forming off | 1.91 | 2.03 |
| 64 bits, one run, the three rules off | 1.19 | 1.51 |
| 32 bits SSE, one run (now) | 1.18 | 1.50 |
| 32 bits SSE, the table | 1.68 | 1.83 |
| 32 bits x87, one run (now) | 1.20 | 1.43 |
| 32 bits x87, the table | 1.69 | 1.73 |

- One run takes 0.65 of the table's code at 64 bits, and 0.70 and 0.71 at 32. At 64 bits it leaves a
  program near where 32 bits stand now.
- The rules of forming (`unrunStops`, `translateOnce`, no wasm loop past 32 blocks) are 5 % of the
  table's code and 9 % of one run's.
- With SEAM never raised, through the table: `lz` 14.98 to 8.12, `api` 8.74 to 7.77, `spread` 7.95 to
  7.51, `containers` and `vm` level.
- A base, a limit and a delta in locals: `lz` 7.47, the other four measured 0.96 to 1.03 of the table.

As built, counted the same way, `code` a guest instruction at 64 bits:

| | November | the table | step 1: the first thread a frame lower | step 2: one run | both |
| --- | ---: | ---: | ---: | ---: | ---: |
| vm | 4.62 | 8.76 | 8.76 | 7.47 | 7.47 |
| entities | 7.09 | 12.29 | 11.99 | 9.01 | 9.01 |
| math | 2.73 | 3.60 | 3.55 | 2.90 | 2.87 |
| path | 2.96 | 6.59 | 6.59 | 4.41 | 4.41 |
| lz | 2.88 | 14.98 | 8.11 | 4.21 | 4.20 |
| containers | 2.73 | 4.78 | 4.77 | 3.20 | 3.20 |
| spread | 4.73 | 7.95 | 7.57 | 5.72 | 5.72 |
| api | 4.73 | 8.74 | 7.20 | 6.06 | 5.57 |
| geomean | 3.83 | 7.73 | 6.91 | **5.02** | 4.96 |

`start` goes 10.69, 22.83, 21.63, 17.91 with step 2. At 32 bits, SSE and x87, step 2 changes no row by
more than 0.1 % where the first thread begins at the same place. What is left over November is mostly
the rules of forming and the tests of reads and stores, by the arms below.

Counted again on 2026-12-24 (dev 4815c50f, whose translator had moved on): the table with step 1 6.82,
step 2 alone 4.89. A program that puts a stack past the bottle's memory has every access through esp
tested from then on, as if by `looseStacks: false`: 5.53 for 4.89, where the table is 7.60; at 32 bits
(SSE) 4.79 for 3.87, the table 5.50. Holding esp to the run where it is moved costs the rows nothing.

Step 1 is out because one run needs it no more and a program can see it (B14). What it still gave:

- `api`, 5.57 for 6.06, and 4.75 for 5.33 at 32 bits: `qsort`'s loop that swaps bytes, on an array in
  the stack's last page. A hoisted loop (`emitStreamWindow`) proves some 4 KiB of its turns ahead,
  whatever it has left; within a page or two of a closed page the proof fails, and the copy with a
  test at each access runs to the loop's end. Any loop near the end of mapped memory pays so, on a
  stack or not. Open: a shorter proof where the long one fails.
- `copy` of `pieces.c`, 5.74 for 7.74 (7.91 before either step): its regions read the table, where the
  stack's last frame has SEAM. Since looked at for less: a frame with no bit but SEAM is asked only
  whether the bytes cross its end, 7.35 for 7.78 (two counts each, the same to the last figure).
  The rest is that question, and the branch to it, at each access.

## November against now (measured)

Machine instructions a guest instruction, the process less V8's optimising compiles.

| | whole, Nov | now | | start, Nov | now | | rest, Nov | now | |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| vm | 5.43 | 10.09 | 1.86 | 7.50 | 14.32 | 1.91 | 4.71 | 8.98 | 1.91 |
| entities | 9.69 | 17.19 | 1.78 | 12.74 | 21.15 | 1.66 | 8.78 | 16.06 | 1.83 |
| math | 3.77 | 5.48 | 1.45 | 4.91 | 8.48 | 1.73 | 2.86 | 3.85 | 1.35 |
| path | 3.84 | 8.15 | 2.12 | 4.69 | 9.93 | 2.12 | 3.10 | 7.12 | 2.30 |
| lz | 3.83 | 17.02 | 4.45 | 4.72 | 19.90 | 4.22 | 3.02 | 15.30 | 5.06 |
| containers | 3.83 | 7.91 | 2.07 | 5.48 | 14.43 | 2.64 | 2.84 | 5.10 | 1.80 |
| spread | 10.94 | 14.58 | 1.33 | 19.55 | 35.45 | 1.81 | 7.48 | 8.45 | 1.13 |
| api | 6.48 | 15.90 | 2.45 | 9.16 | 16.02 | 1.75 | 5.09 | 15.86 | 3.11 |
| geomean | 5.46 | 11.16 | **2.05** | 7.52 | 15.93 | 2.12 | 4.31 | 8.95 | 2.08 |

The tree against itself reads 1.000 on all eight. `start` is the first 300 million instructions,
which hold much of the translator's own work (not split here). `api`
retires 1.0324 G instructions in November and 1.0708 G now (some calls became guest code, by the
look of it), so its row compares unlike work.

## What the difference is made of (measured, each part switched off)

Eight rows, geomean over November's. An arm that drops a test is wrong code; every one still gave
the program's exit code.

| Arm | whole | rest | wasm, of now's |
| --- | ---: | ---: | ---: |
| the table (now) | 2.05 | 2.08 | 1.00 |
| the table, the stack's delta a constant with no proof | 1.99 | 1.99 | 0.98 |
| a memory of the process's own (*breaks the one memory; a yardstick, not a proposal*) | 1.62 | 1.59 | 0.83 |
| one run at a constant, one compare a read | 1.47 | 1.40 | 0.74 |
| the same, no test of reads or stores | 1.24 | 1.13 | 0.59 |
| one run, regions not stopped at code that has not run, long loops kept | 1.29 | 1.27 | 0.51 |

As shares of the logarithm of 2.05 (calculated): the table with its seams and proofs 46 %; the
tests of reads and stores 24 %, some of which November paid too; the rest 30 %. The last arm is the
regions' forming. It overlaps those shares and is another task's.

Stores and reads apart, on vm, math, path, lz and containers, whole, over November's:

| | with | without stores' tests | without reads' | without either |
| --- | ---: | ---: | ---: | ---: |
| through the table | 2.21 | 2.09 | - | - |
| one run | 1.51 | 1.43 | 1.31 | 1.22 |

## Why the constant pays and the local does not (measured)

vm, math, path, lz and containers, geomean of the whole; without lz, whose seam both avoid, beside:

| Form | five rows | without lz |
| --- | ---: | ---: |
| the table | 9.06 | 7.73 |
| base, limit and delta in locals, the table on a miss | 8.02 | 7.67 |
| base and delta constants, the table on a miss | 8.02 | 7.64 |
| locals, the region left on a miss, the stack's delta a constant with no proof | 7.42 | 7.52 |
| one run: the constant in each access's own address, the region left on a miss | 6.16 | 6.17 |

A constant in place of the locals changes nothing while the delta is still added apart, and leaving
on a miss changes little. The gain comes with the constant folded into the address of every access,
the stack's and the fixed ones too. Which part of that does most was not taken apart.

## Where accesses fall (measured)

By instruction, on the JavaScript interpreter: 15 million accesses after the first 2 million
(SQLite: 20 after 4), those through a pointer.

| | through a pointer | same reservation as this instruction's last | same 64 KiB frame | reservations reached |
| --- | ---: | ---: | ---: | --- |
| vm, math, path, lz, containers, entities, spread | 31-98 % | 100 % | 82-100 % | image, stack |
| api | 41 % | 99.9 % | 98 % | image, stack, heap, 2 more |
| SQLite | 55 % | 97.9 % | 90 % | image, stack, heap, msvcrt |

The bench's rows hold no large reservation, so they say nothing of Unity. `programs/pieces.c` does:
sixteen of 512 MB, 2 MB committed in each, 6 million accesses counted once they are filled. Its
patterns are made up, not a game's.

| Pattern | same reservation, by instruction | same as the last access anywhere | time with locals refilled at each frame, of the table's |
| --- | ---: | ---: | --- |
| own (a loop a piece) | 100 % | 100 % | not timed: 1.00 of the instructions in `rest` |
| shared (one routine, a piece at a time) | 100 % | 100 % | 0.71 0.68 0.68 |
| mixed (next node in any piece) | 6 % | 93 % | 1.02 1.01 1.01 |
| alloc (the allocators' own code) | 57 % | 0 % | 1.14 1.13 1.11 |
| copy (from piece to piece) | 72 % | 90 % | 1.02 1.01 1.02 |

`shared` runs as many instructions either way (5.35 and 5.42 in `rest`) in 0.7 of the time, so a
count alone misjudges this form. A likely reason is the table's load standing in the way of each
address (guessed). `mixed` counts 1.26 of the instructions and `alloc` 1.08.

Cellar's placement: 8 MB committed in each piece in turns lies in one stretch a piece, 40 MB in 3, a
piece of 250 MB in 15 to 17.

## The form I would build

**1. No seam under a stack.** Built as the first thread beginning a frame below its stack's top, and
taken out once step 2 stood (B14).

**2. One run at 64 bits** (built). `flatSpace` for a long process: what lies below 2 GiB has its home in
the run's window, each access adds the run's constant, and a read makes one unsigned compare of the
whole 64-bit address, less 64 KiB, with how far the run reaches. The local switch that measured it
changed Cellar's window (asked for at 64 bits), `inRun`, `flatAddressing` and the emitter's
addresses. One thing is new against 32 bits: **a miss has to lead to a region that reads the table**
(a variant, as `frameFallback` makes), not to the interpreter. Before, a program that strayed had all
its code read the table for good. `pieces mixed 11` did so after 222 223 of them, and a Unity
player would soon lose the form (guessed). It was no slower for it: `rest` read 5.00 for the table's
5.73 in `mixed`, 4.83 for 5.35 in `shared`; why was not looked into.

| Asked for | Answer |
| --- | --- |
| a closed page | as at 32 bits: once the program closes memory it had committed, reads test their pages' flags; a store always does, but for the stack's |
| a page not given yet | its flag (`AWAY`) closes it to this code; the variant or the interpreter faults it or brings it |
| a reservation freed and given again | in the run a frame has one home, so the constant holds; past it the table is read at each access |
| an address past them all | the compare is of the whole address, so it misses; the table's own window test faults it |
| memory in the window's reach another process has | the table, for the process, as at 32 bits |

It stays in the run's one memory. Its homes are the bottle's own RAM, so a bottle under 512 MiB has
none, as at 32 bits.

**Threads after the first** begin at their stack's top still, where the frame before a seam is.
They gain nothing from beginning lower once a process lies in one run: flat code never looks at
SEAM (`lz` 4.21 over the run with its data there, 8.11 through the table a frame lower). Only a
process with no run would, for 64 KiB a thread; dropped.

**3. The pieces.** Only where a region's accesses keep missing the run, and only where they stay in
a stretch: `shared` gains 0.3, `alloc` loses 0.13. A refill by whole stretch, not by frame, needs a
word or two a frame from Cellar saying how far its stretch goes (1 to 2 MiB for a 16 GiB space,
calculated). Such a stretch leaves out any frame with CHECK, so a closed, absent or freed page is
the table's. The locals would have to be dropped after every host call, as deltas are; my prototype
did not do that.

## How step 2 works: a region goes to the table, not the process

Written before the code, from what the code was then; built so but where a line says otherwise. Both
widths, one mechanism. *Today* below is that day's tree.

**A miss** is a flat region's access that finds no memory where the constant says: a read whose
address is past the run's reach, or a page with `AWAY` (a frame off its home, or none given). It
leaves before the instruction with a vector of its own; today it leaves as a fault, and the host
finds out which. The interpreter makes the access, or faults it if the page is closed.

1. **How often one is left for the other.** A region counts its misses. At the eighth (guessed; to
   be measured) within one span of the run's instructions, as `heldMissed` counts (`HELD_SPAN`),
   its key joins `tabledKeys`, beside `ownKeys` and `frameFallbacks` in `variants.js`, the region
   is unpublished as `frameMissed` does it, and it is formed again reading the table. A miss an
   hour never adds up. A loop that misses every turn is interpreted for eight turns and until the
   new code is there, then never leaves for this again. It does not go back to flat by itself: one
   that did could change sides for ever. A relink may, when no frame is off its home any more.
   Open: the store keeps the mark, so a region sent to the table once, by one bad pointer, starts
   there in every later run until its record goes. A relink, or a run in which it would not have
   missed, should bring it back; a region that reads the table does not know that it would not.
2. **What tells the two apart.** `flat` is a field of a region's record and `-f` a part of its
   store key already, but every place that forms asks the process (`!rt.mapped`, seven of them);
   they would ask the key. A module's mode is an option of the whole module, and batches, relinks
   and merges put regions together by who calls whom: parted by kind, callers and callees would
   lie in two modules. So a module takes both kinds: the emitter has two contexts over one module,
   and a job says which is its own. The entry hash holds one function an entry, whichever is
   published. A flat function is true for any process of the layout and at any time, because what
   the constant misses is said by the page's flag, set before the frame moves: that is so today.
   Executors keep marks of their own; one that lags runs flat code that is still right, and misses
   its own eight times.
3. **The process switch goes.** `run-strays.js`, `runLeft` by strays and `HOMES_WAIT_MS` with it: a
   miss is the region's. What stays: a process that got no run is made with every key on the table,
   and `runHoled` / `runWhole` choose tested or untested reads, not the table. No drop of the whole
   process is left: Cellar gives a run up (`WINDOW_LEFT`) where its readers have no page flags, which
   this host always passes, or as the space ends, when nothing of the process runs.
   **What tests no page.** While every frame of the run is home, a read compares with the run's
   ends alone and an access through esp tests nothing, so neither would see a frame moved. None
   moves then. Before a frame that has a home may lie elsewhere (its home another's for good, a
   page at two addresses, a file read later, a frame put out), Cellar raises the run's state to
   `WINDOW_AWAY` and waits until every section entered before has ended (`mayStray`, `mayGo`);
   each executor looks at the state as it enters a slice and after each crossing (`followRun`),
   and drops the regions that test nothing (`runHoled`). A stack's frames are covered by the same.
   That state is the process's, and its price is tested reads and stores: to the end of the run
   where a frame was put out for want of RAM, else until all are home again (`becomeWhole`), once,
   and then for code made from there on: each way back and forth had the whole of it made again.
   A reservation past the run's reach does not raise it, so a program of sixteen pieces does not
   pay it for them. How often games stand in it is not known: `readSwitchesBy.holed` and
   `runHomes` in the diagnostics say it of a run.
4. **The wasm.** A module goes as its last region leaves it, so a flat function is let go when the
   table's is published; a cache beside it (`shared-modules.js`) keeps idle modules only for processes
   sharing a store, which one in a worker of its own does not. Measured in the running regions'
   modules, KB, the table before against one run: nothing strays in the bench's rows, and they hold 11
   to 38 % less (`containers` 360 and 255, `api` 187 and 138). `pieces.c`, whose every loop strays:
   own 98 and 156, shared 42 and 75, mixed 46 and 78, alloc 44 and 76, copy 39 and 70, so 1.6 to 1.8
   times. Its `code` is the table's: own 2.007 and 2.008, shared 4.326 and 4.325, mixed 4.571 and
   4.589, alloc 6.548 and 6.548, copy 7.906 and 7.738. The surplus was regions nothing ever entered:
   the interpreter goes on from wherever a miss left a flat region, and those places, and one the
   layer's sampler had noted meanwhile, were asked for beside the region's table form. Gone since, by
   the rework of forming that came to dev meanwhile. Held wasm at the program's end, KB, on 2026-12-24
   (Node 24, one executor, virtual clock): on 362ce86f own 149, shared 75, mixed 69, alloc 74, copy 56;
   on e5d3f1aa 88, 38, 38, 36 and 39, where the table alone holds 88, 39, 41, 36 and 40. The share of
   instructions run translated went from 0.85-0.95 to 0.998 and more (b68da980 describes that fault;
   not bisected). Refusing such places as candidates while the region is awaited gave the same bytes
   on 362ce86f and changes nothing on e5d3f1aa, so it was not taken; worth another look if a
   program's report shows many regions never entered.
5. **The gate.** `corpus-flat-N.itest.js` and `flat-space.itest.js` run flat beside the interpreter. New:
   seeded programs at both widths with pointers into the run, past it and past 4 GiB, and between
   turns a frame put out, brought back, laid off its home, unmapped, given again or closed; flat with
   the marks, all on the table and interpreted compared in registers, memory and faults. It has to
   fail with the `AWAY` test taken out. Two cases are met on purpose: a stack's frame laid off its
   home between two pushes, and a frame in mid-run moved while a plain read's loop runs on another
   executor.

At 64 bits besides: Cellar's window asked for by a long process, `inRun` and `flatAddressing` taking a
space past 4 GiB, a read's compare on the whole address, and a store's test of the high half.

## What it costs and brings

- **Wasm** (measured, eight rows): one run 0.74 of now's bytes; locals with the table behind them
  1.02, refilled at each frame 1.09. The variants of regions that miss come on top: not measured.
- **Of the 2.05** (calculated from the counts): one run takes it to 1.47. The seam alone takes `lz`
  from 4.45 to 2.67; one run avoids the seam as well, so the two do not add. SQLite, not one of the
  eight: 61.9 to 49.3.
- **For Unity**: not known. Step 2 helps its stack, image and heap below 2 GiB. How much of its
  work is in the pieces, and walked how, decides step 3.

## Not verified

- No Unity program was run. That it lives in sixteen pieces of 512 MB is taken from the task and
  decision A288.
- The figures of 2.0 against 5.0 ns by hand were not made again.
- One executor, one thread, virtual clock, no translation worker. No browser, no arm64.
- The unsafe arms and prototypes were checked by exit code and instruction count alone, not by
  cork's suites.
- Windows of `pe-count.mjs --windows` read higher than whole runs (containers at 600-700 million:
  8.0, where the whole run's `rest` is 5.1). Reading the report inside a window is the likely cause;
  a window ten times as long read 6.5. They are not used here.

## Conditions

The branch at 90c0f876c (cork and core as `dev`'s merge), Cellar b1662c4; November af95ae8df with
Cellar 1.1.0 and a local hook that marks its start at 300 million instructions. Node 24.24.0 under
qemu 8.2.2, x86-64, `memorySize` 1 GiB, the bench's sizes. One run a count: the tree against itself
parts by nothing at three decimals. Times by turns (`by-turns.mjs`), three launches, 16 pairs after
8, on a Xeon at 2.30 GHz with 4 cores in a virtual machine; the table against itself read 0.98 to
1.01. During part of them one or two counts ran beside.
