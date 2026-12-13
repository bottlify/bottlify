# cork: speed back, then the next steps

Status: plan, no code, 2026-12-13. Every number below was measured on this date unless it is
marked *estimate*; the conditions are in [How it was measured](#how-it-was-measured).

cork at dev `d11679e` runs its own bench 1.58 times slower than at `42c066d5` (2026-11-14), the
tree [docs/cork/speed.md](../docs/cork/speed.md) was measured on (x87, ten times the workloads'
length, geometric mean): 23% of the processor's speed against about 43%. The loss came in six steps between
2026-11-17 and 2026-12-10; four of them sit in how a guest access finds its place in the RAM.
This plan takes the speed back first, then names what to build next, in order of measured gain.

## 1. Where the speed went

cork's bench, best of 3 at ten times each workload's length, ms; two passes per tree, the trees
interleaved; head `d11679e` against `42c066d5`:

| build | vm | entities | math | path | lz | containers | spread | api | head / old, geomean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| x87, old | 717 | 3197 | 798 | 539 | 816 | 701 | 2830 | 508 | |
| x87, head | 1477 | 3173 | 801 | 746 | 1314 | 1069 | 8765 | 909 | 1.58 |
| SSE, old | 720 | 2617 | 662 | 541 | 792 | 660 | 2873 | 497 | |
| SSE, head | 1471 | 3059 | 610 | 766 | 1297 | 1001 | 7268 | 920 | 1.57 |
| x64, old | 1351 | 2538 | 601 | 541 | 653 | 655 | 3117 | 2038 | |
| x64, head | 6230 | 2827 | 581 | 801 | 3740 | 1058 | 7979 | 1086 | 1.76 |

Noise: two passes of one tree differ by under 5% on every row but `spread` (up to 15%) and x64
`api` (7%).

The commits, each bisected to the single commit on its row (the commit's parent against it, same
command):

| commit | date | what it did | row, parent -> commit |
| --- | --- | --- | --- |
| `c9461d1b` | 11-17 | a call inside a loop takes its own copy of a callee formed in | x87 vm 757 -> 985 |
| `2f198a5b` | 12-01 | MMU step 1: every access adds its frame's delta | x87 path 537 -> 774, spread 2756 -> 3675 |
| `df9f6a27` | 12-01 | MMU step 2: every path to guest memory through the frame table | x64 lz 911 -> 2040 |
| `35c62aa5` | 12-02 | MMU step 4.0: the stack's short proof | x87 spread 4411 -> 5526 |
| `1583366f` | 12-04 | a region is formed of code that ran (never-run stops) | x64 vm 2073 -> 5634, x87 spread 6004 -> 7516 |
| (window) | 12-05..12-07 | not resolved: every first-parent commit in it fails to start with any Cellar build available | x87 api 676 -> 897 |
| `450e5dc7` | 12-10 | a closed page keeps the rest of its frame translated | x64 lz 2417 -> 3797 (x64 vm unchanged) |

The `api` window holds `91248d6e` (a 32-bit process in a space on Cellar's frames); a run of head
with `cpu.space: false` takes x87 `api` from 1142 to 872 ms, which points there.

What each cause is worth at head, measured by switching it off in a scratch copy (best of 3 at
10x, one process a run, the arms interleaved; share of the processor, geomean):

| arm | x87 | SSE | x64 |
| --- | ---: | ---: | ---: |
| head | 22.9% | 22.2% | 13.2% |
| no space (`cpu.space: false`) | 23.9% | 22.8% | 14.5% |
| flat addressing, no space | 31.5% | 30.2% | 21.2% |
| never-run stops off | 25.5% | 24.0% | 16.5% |
| callee copies in loops off | 23.1% | 22.4% | 13.5% |
| the three together, no space | **37.3%** | **34.8%** | **27.2%** |

Rows that move most: flat addressing x64 lz 0.24 of head's time, spread 0.56, api 0.60; never-run
stops off x64 vm 0.39, containers 0.77-0.79, spread 0.76-0.80. The three together take back most of
the loss (37% of the processor against about 43% for the old tree; 1.63x on x87, 2.06x on x64). On
the larger programs the same arm takes CoreMark from 7.9 s to 2.7-3.4 s and SQLite's speedtest1
from 43.8 s to 32-33 s; Lua's bench.lua does not move (section 3 says why).

## 2. Taking it back

### 2.1 One check-and-offset mechanism over the frame table as it is

The rule everything below rests on, from Cellar's frames (docs/frames.md, "Quiet"): a frame being
put out - by its own space or by any thread's clock - keeps its page until every thread of the
space has passed its quiet point, so **a delta a thread read stays valid until that thread's next
quiet point**. cork's quiet points are the slice's ends: the core's host enters the section before
it runs a slice and leaves it after (`runSlice`, `modules/core/src/layers/cpu/internal/cork-host.js`,
the `section.enter()`/`leave()` around `runSliceInside`), and a host call that waits runs outside it
(`Section.outside`). Translated code leaves the slice only through an exit to the host, and comes
back through a region's entry. So inside one entry of a region, every delta it read holds.

Hence: check a frame's entry and take its delta **once per 64 KiB frame per stretch between region
entries**, add it without reading the table while the address stays in that frame, read again on a
frame crossing or a slow-path bit (CHECK, SEAM), and **drop the check entirely where the table is
the identity**. No change to Cellar: its table is taken as it is.

**Unmapped: flat addressing.** Where a process has no space (`cpu.space: false`, a large-address
32-bit program in a bottle past 2 GiB, a test machine) the table stays zero, the identity. One
emitter, the addressing a modifier of it: flat - no table load, reads folded into the RAM as before
the MMU steps (`wrapIntoRam`) - while the table is the identity; framed once a host writes an entry.
The switch: the runtime marks the space mapped at the first entry it sees written (the host tells it,
as it tells page flags), drops the flat translations through the same path a code write drops a
region, and forms them again framed; the addressing is a part of the store's key (the variant, as
`looseStacks` is). The emitter already keeps a `frames === null` path at every access site
(`emit/memory.js`, `emit/region.js` around `this.frames`); the prototype set it to null and nothing
else. Measured (above): x87 23.9% -> 31.5%, SSE 22.8% -> 30.2%, x64 14.5% -> 21.2%, every checksum
the processor's. The frame gate (`emit/frames.itest.js`) passes 69 of 69 as it is, and fails 43 of
69 with flat forced over its scrambled tables: the switch must follow the table, never a setting.
New test: a run that starts flat and maps a frame half way, translated and interpreted, compared
byte for byte.

**Mapped: the framed path made cheap.** A space's table is scattered (Cellar places frames on free
pages; flat code in a space faults at once, measured), so for the product's default this is the
part that pays. What framed code costs over flat with the table the identity - the most this part
can return - is the gap between the two arms above: 1.32x on x87, 1.32x SSE, 1.46x x64, geomean.
The work, in `emit/memory.js`:
- an access group takes its frame's delta once per region entry and keeps it in a local
  (`frameDelta`, today a group's), and a loop whose base register strides within one frame keeps it
  across turns, testing only `addr >>> 16` against the frame held (one compare, no load) and
  reading the table again on a crossing;
- reads folded again under the table where the group's check covers the window (step 2 turned
  folding off for every read);
- the stack's delta (`loadStackDelta`) and the fixed frames' (`fixedFrameDelta`) already follow
  this shape; they stay;
- a frame whose entry has CHECK for a closed page alone (`450e5dc7`) has its pages tested once at
  the region's entry, not at every window's turn: x64 lz lost 1.57x to the per-turn tests, and flat
  addressing, which tests none, takes that row from 4148 to 985 ms.
Not prototyped yet; its expected gain is the bound above, its risk the frame gate, which every
variant must pass with the frames scrambled.

**Rejected:** a space's frames laid out in one run so that a single delta serves the space. It
would buy what flat addressing buys inside a space (about 1.3-1.6x geomean, from the arms above),
but it needs Cellar to place frames contiguously, against how it gives pages back and pages out.

### 2.2 Never-run stops

`1583366f` stops a new region at a block no interpreter took (`unrunStops`,
`runtime/translated-once.js`), and batches only callees that ran, from the hot counts
(`seenWith`). A block first reached by translated code never counts as run, so a hot path whose
branch the interpreter did not take in its few turns before translation (the hot threshold is 2 in
the core) is cut there for good: x64 vm 2.7x, spread 1.25x. Keep the rule's purpose - code that never
runs stays out of regions and the store - and count what translated code reaches as run: an
untranslated exit or a transfer marks its target seen, and a region one of whose stops became hot
is formed again without that stop (as `copiesStep` re-forms a region whose loop keeps leaving).
Measured with the stops off: x87 22.9% -> 25.5%, x64 13.2% -> 16.5%.

### 2.3 The rest of the window

- `api` under a 32-bit space: 0.76 of head's time without one. To measure before changing: the
  per-slice `frames.settle()` and the section's enter and leave around every host read
  (`readPhysical`, `readU32`, ... wrapped in `cork-host.js`) on a program that calls the host a few
  thousand times a frame. *Estimate*: one settle a slice whatever waits is the cost.
- Callee copies in loops (`c9461d1b`): no measurable effect at head (0.97-1.04 on every row) -
  kept; it was judged on the micro images alone, so the PE bench goes into its gate.

## 3. After the speed is back: what costs most

With the fixes above cork is at 37% of the processor on its bench (x87, 10x). What the remaining
rows spend, from `countTransfers` and the block profile's mechanisms (the combined arm, x87, the
workloads' own length, Lua one iteration of bench.lua):

| workload | guest instructions per transfer through the entry hash | the calls and jumps that leave a region |
| --- | ---: | --- |
| spread | 49 | 1.9 M linked calls, 1.6 M indirect calls with no callee predicted |
| entities | 47 | 5.2 M linked calls, 4.6 M indirect calls with no callee predicted |
| CoreMark | 149 | 37.6 M linked calls, 31.1 M calls to callees too large to form in, 31.7 M jumps to other regions |
| Lua bench.lua | 29 | 115 M jumps to other regions, 49 M linked calls |
| vm, containers | 34 000 and more | loops inside one region |

A call out of a region costs about 140 machine instructions (cork's own figure,
`runtime/relink.js` `CALL_IN_COMPARES`): the budget and depth tests, the return stack, the state
written and read back, the entry hash's slot and its two compares, and `call_indirect`. Where code
stays inside one region (vm, containers, path, math) cork is within reach of what wasm allows; where
it calls between regions it is not. So, in order of expected gain:

1. **Direct calls between regions of one module.** A direct call to a region the same module holds
   is a wasm `call` to its function, with no hash slot read and no table; a relink already gathers
   running regions into modules of 512, and its emitter knows every function's index. Across
   modules, a call slot the runtime writes once the callee is published (an imported function table
   entry per callee), read with no compare. State traffic: a callee's summary of the registers it
   reads and writes (`summary.js` holds the region's) lets a call store and reload only those.
   Rows: spread, entities, CoreMark, Lua (40-50 M calls each run). *Estimate*: half of the 140
   instructions a call.
2. **Indirect calls by a two-level map instead of the hash.** An indirect call whose callees are
   too many to predict (spread's 512, entities' 72 methods) hashes the address and compares key and
   x87 top. A per-page table of function indices for the entries a page holds (page index, then
   offset, as the code granules are laid out) answers with two loads and no compare, a miss being
   index 0, the transfer. Rows: spread, entities.
3. **Regions the size of a function.** Lua's interpreter loop and CoreMark's state machine are
   larger than a region (128 blocks, 8 KiB): cut, they jump between regions through the hash 32-115
   M times a run. A function whose entry the image names (section 4's first tier) is formed whole,
   its loops structured and a loop entered in several places given a dispatch block of its own
   rather than the region's. Rows: Lua (every column), CoreMark, SQLite.
4. **Keep what is cork's.** The x87 stack in f64 locals across a region (`emit/x87.js`), which keeps x87
   `math` at 40% of the processor, cork's best row; the runtime functions formed as what they do
   (`crt-dictionary.js`); the host calls of `api`. Every change above is gated on
   these rows not moving.

## 4. Translation in tiers

cork translates as the program runs. At the workloads' own length (a few hundred ms) translation
and the cold code dominate: x87 geomean 8.3% of the processor at 1x against 23% at 10x. A second run
with the store warm takes `spread` at 1x from 2.4 s to 1.0 s and `vm` from 0.43 s to 0.17 s (three
runs each, in one process: store cold, a fresh store, the first store again, so the JS warm-up is
the same in the last two). The core's first `createApp` in a fresh process is 0.8 s whatever the
store (0.1 s for a second app in the same process): that is the core's own start, not translation.

So the tiers run together, none in place of another:

1. **A static pass at load, in the translation workers, never blocking the start.** From the image:
   the entry point, the exports, TLS callbacks, the relocations that point into code (functions,
   vtables, jump tables), and direct call targets followed transitively. Formed as whole functions
   (3.3 above), with direct calls linked inside the module (3.1). What it has: `formRegion` and the
   decoder (`region.js`), the batch path and the workers (`forming.js`, `translators.js`), the
   store. What to build: the image scan (relocations and exports come from the PE the core already
   parsed) and a function former over the decoded code. Cost: forming and emitting cost about 310
   thousand machine instructions a region and 37 thousand an instruction (`emit-count.mjs`,
   docs/cork/speed.md), so a 43 000-instruction image is about 1.6 billion, 0.5-0.8 s of one worker
   on this machine (*estimate*). Its wasm is held under the tab's account like every module.
   Closes: the start (1x rows, a game's first minutes), and with 3.1 and 3.3 spread, entities,
   CoreMark, Lua.
2. **Translation as the program runs, as now,** for what the static pass missed: indirect targets
   no relocation names, code a packer or a JIT writes, code written over. Its entries are recorded
   in the store for the next run's first tier.
3. **Hot regions formed again from their profile:** relinks, indirect call prediction and copies as
   now (`relink.js`), plus inlining a hot callee into its caller and specialising a call on its one
   frequent target.
4. **Every tier's output in the store** (OPFS, and a bundle can carry it), keyed by the image's
   hash, the translator's version and the addressing variant (2.1).

## 5. Order of work

1. 2.1 unmapped: flat addressing while the table is the identity (measured +32-61% geomean
   without a space).
2. 2.2 never-run stops counted from translated code too (measured +11-25%).
3. 2.1 mapped: the framed path's delta once per frame per region entry, folding back, closed pages
   tested at entry (bound: 1.32-1.46x).
4. 2.3: the space's per-slice and per-host-read costs, measured first.
5. 3.1 direct calls between regions, 3.2 indirect calls by a two-level map.
6. 4.1 the static tier with 3.3 function regions; 4.4 its store key.

Each lands with its gate: the bench's checksums against the processor, the frame gate with frames
scrambled, and the rows of section 1 measured at 1x and 10x on x87, SSE and x64.

## How it was measured

- The old tree's share of the processor (about 43%) takes its times from the tree table and the
  processor's from the arms series: two runs, not one.
- Machine: 4-core x86-64 VM, Intel Xeon @ 2.30 GHz, Linux 6.18, nothing else running; load average
  0.6-1.5 during the series (the benchmark's own process). Node 22.23.5 (V8 12.4). Power plan: not
  recorded.
- Trees: dev `d11679e` (head), `42c066d5`, `e912fdc2` (before the MMU steps) and the bisected
  commits, each in its own worktree with the Cellar it runs on (its pinned commit, else Cellar's dev
  as of its date, else its npm range); head on Cellar dev `c028b01`, as dev needs (npm 1.4.3 lacks
  `createSeqlockMemory`).
- The bench's executables are the committed `bench-x87.exe`, `bench-sse.exe`, `bench-x64.exe`
  (identical at `42c066d5` and head); the processor through `bench/bin/peload` and `peload64`,
  built from `native/peload.c` with clang as `build.mjs` builds them. Every run's checksum was the
  processor's.
- Section 1's tree table and bisects: `node modules/cork/bench/run.mjs --root <tree> --variant <v>
  --only <w> --iterations <10 x own> --reps 3 --json`, one process per tree, build and workload,
  best of 3. Bisects: along the first parent, then inside the merged branch, threshold midway
  between the two ends.
- The arms: a scratch copy of head per arm; `createApp` with the arm's `cpu` options in a fresh Node
  process per run, the time of `app.run`, best of 3 at 10x, arms alternated each round.
- The larger programs: CoreMark (30 000 iterations), SQLite 3.50.4's speedtest1 `--verify --size
  50` and Lua 5.4.7 with a mixed bench script, built with MinGW-w64 GCC 13 `-O2` for i686 from
  pinned sources; each program times itself. Head: median of 5 rounds (CoreMark 7.88 s, SQLite
  43.8 s); the combined arm: 2 runs. Their checksums matched the processor's build every run.
