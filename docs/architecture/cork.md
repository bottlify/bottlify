# cork, the execution core

cork, our x86-32 to WebAssembly translator with a runtime of its own (the [`cork/`](../../modules/cork/) package), runs all
of the program's code. What it is, how it translates and runs code, what it supports and how fast it
is: [`modules/cork/README.md`](../../modules/cork/README.md). This section is about how it sits in
Bottlify.

The engine does not import cork: the `cpu` layer loads it by URL (`/engine/cork/index.js`), and
`createEngine` implements the executor contract in
[`core/src/layers/cpu/engine.js`](../../modules/core/src/layers/cpu/engine.js); `@bottlify/core` adds
Win32, threads and the scheduler on top. Only user-mode code runs: nothing reaches a Windows
kernel, and where a system call would be, a trap into the bridge fires instead (section 6).

| Where | What it does |
| --- | --- |
| Engine thread | The interpreters, region forming, store lookups, publishing and running translated code, traps into the bridge |
| Translation threads | The emitter and the encoder: a batch of regions becomes a wasm module, and the module a compiled `WebAssembly.Module`. Several may work for one process, each with a batch of its own |
| OPFS | The translation store: records as bodies of the run's cache, `records/<id>/`, kept in the origin's store `bottlify-cache.v1/` |
| Server | The code of cork and its worker (`/engine/cork/`). A bundle may bring translations ready-made |

**Memory.** Every process is a space (2 GiB, 4 GiB for a large-address-aware program, 16 GiB at
64 bits) over the run's one shared `WebAssembly.Memory`, with no memory of its own;
`memorySize` (1 GiB by default, 512 MiB in JavaScriptCore, 16 GiB at most) is a limit on what the program is given of it,
refused past it at the commit limit. A process runs on
the run's memory (Cellar's `createMemory`) - a memory64 past 4 GiB, whose frame entries are 8
bytes, a delta of the whole address, and every access of whose code takes an i64 address (the
code's own i32 widened as the access is made, from the process's range where its layout is
placed: `Body.memory64` in [`wasm/encoder.js`](../../modules/cork/src/wasm/encoder.js)): its space is Cellar's frames
(`openFrames`) over the memory's pages, their head, its threads' quiet words, its state page,
cork's tables and the other executors' pages in the process's own range (`slotAt`). Each 64 KiB
frame the program is given is mapped to a page through the frame table; a frame it holds no longer
goes back once no executor is inside the slice it was in (an executor enters Cellar's quiet for a
slice); a frame cold when room is wanted goes to the run's page file and an access brings it back
(a translated or interpreted access faults on it, the host calls `fault`, and the access is made
again; one that cannot come back is a `loss` and the program's page fault). A map, a source or a
fault that finds no free page (`later` for want of one) asks again through Cellar's `withRoom`:
every space this thread runs is settled before each ask, as a space gives pages only at its own
next call, and a space of another thread is waited for on the room bell; where none comes the map
is refused as at the commit limit and the fault is a `loss` (`roomFor`). A range may be backed
by a source instead (`source`, Cellar's `FrameSource`): a frame of it is filled the first time it
is touched, a clean one let go of with nothing written and filled again, one the host writes or
the program makes writable (`own`) kept as the program's from then on; a fill whose bytes are not
there yet answers `later`, and the access waits for them outside the slice where another thread
brings them; where they come only through this thread's event loop (a block fetched again where the
run's keeper is), the slice ends and the thread parks in the scheduler until they commit
(`frameComing`), the access then made again. A host call on that thread cannot end so: bytes only
its event loop brings are a `loss` and the access's fault, asked for so a later access finds them.
Made again, it
is the whole instruction from its start: a fault on any tier leaves every register as the instruction
found it (a push stores before its stack pointer moves). An
image of a bundle file is mapped so (`mapFile`): its layout as plain data and where its blocks lie
in the run's cache go into the process's own range, which every executor reads before it faults, so
each fills a frame of the image itself, reading the blocks where they lie; a block not there is
fetched when a fill finds it gone (`cache.bring`): another executor waits for it by name (Cellar's
`reader.waitFor`, `waitForBodies`), the process's own parks the thread on its commit
(`waitForAsync`), and a host call there waits for it where it stands where the run's thread fetches
the bundle (`bringBody`, a process on a thread of its own); on the bundle's own thread its blocks
are fetched before the image is mapped (decisions.md A297).
A process gone ends
its space, giving back its pages and its range to the account and to the machine's memory. What a process is given reads as zero: a frame is given zeroed. The layout
(program address `a` at offset `a`, the state block with the registers, 512 bytes, in the
program's first 64 KiB, which a Windows program never maps, on pages that fault the program's
stores - in a space larger than the RAM, past the RAM before the tables, the process's own
range (`stateAt`), translated for the range at 0 with its place given to each instance, so a
translation is stored, found and compiled once wherever a run puts the range - and cork's tables
with one flag byte per 4 KiB page) is in
[cork's README](../cork/how-it-works.md). With several executors, each further one
has a state page and tables of its own (`executorLayout`), while the program's memory is
everyone's. The page flags are `INACCESSIBLE`, `HAS_CODE`, `VOLATILE`, `CLOSED`, `NO_EXECUTE`, and
`WATCH` or `WRITTEN` on a page watched for writes (section 7). Bottlify adds a bit of its own, 128:
a page held while the graphics worker reads it where it lies (`cork-host.js` `holdPages`, a page
held already staying as it is), closed with `INACCESSIBLE` too. An access the interpreter finds there goes to the held page's handler
(`onHeldPage`; another executor asks the process's, as for a fault), which has the page's readers
claim it and opens the page, and the instruction is made again - even where another thread has held the page
again since, whose hold the next try waits out in turn - as it is wherever the page is open by the time
the fault is looked at, a hold another thread let go meanwhile: no fault reaches the program, and translated
reads, which do not test their page, are not made to test from then on, and a region that left
for the access keeps testing one window for several (`closedReached`).

## Translation in Bottlify

- **Several translation threads, one store.** A process can have several translation
  threads, each with a batch of its own out. A relink, a merge, and a region formed again take over
  running regions, so they go out alone. A relink or a merge emits nothing it need not: it takes
  each region's function out of the module the region's batch was stored in, read by the
  translating thread where the store keeps its records in the run's cache
  ([`runtime/stored-functions.js`](../../modules/cork/src/runtime/stored-functions.js)). The
  region's record must say the same bytes, the same variant and the same emitting options
  (`options`, a hash of all of them); anything else is emitted. A region with copies is two
  functions, which call each other by their index in the module and are renumbered where they land
  ([`wasm/calls.js`](../../modules/cork/src/wasm/calls.js) finds those indices). A module is
  inflated once for all its regions, one at a time, so a relink gathers its regions by module.
  Records gone to the disk are asked back first (`waitsStored` in
  [`runtime/relink.js`](../../modules/cork/src/runtime/relink.js)), a chunk waiting no longer than
  250 ms past the last that came. A second copy of each function was kept in the run's cache for
  this before, uncompressed: 243 MiB of a Doom 3 level. A store whose records do not lie there
  (`recordIndex`, `nameOf`), or none, leaves a relink to emit its regions again.
  A runtime's diagnostics say whence a relink's functions came (`relinkHow`: taken, or emitted
  and why) and how long relinks were held for records on the disk (`relinkWaits`); a game report
  prints them.
- **A translation's working tables lie in the run's memory.** Forming and emitting a region
  works in typed tables a translating thread takes from one range of the run's memory
  ([`emit/workspace.js`](../../modules/cork/src/emit/workspace.js)), opened and closed as
  nested scopes around each translation, not in objects made for each region: a relink forms
  every region again, and the garbage it left was the tab's memory peak. A relink forms each
  region as its emitting begins, so one formed region is held at a time, not a chunk's hundreds;
  a region whose bytes changed leaves its arm of the module empty. The engine's thread
  takes its range at its first translation and may grow it; a translation worker is given a
  fixed one of 512 KiB when attached (`WORKER_WORKSPACE_BYTES`), which the largest region
  forming makes fits ([`workspace-caps.itest.js`](../../modules/cork/src/emit/workspace-caps.itest.js)),
  and a translation past it fails loudly as a refused region.
- **Which regions share a module.** After enough batches and a quiet stretch
  (`relinkAfter`, `relinkQuiet`), a [relink](../../modules/cork/src/runtime/relink.js)
  gathers regions still in their original batches. Regions with more than one recent visit
  go together, busiest first, up to `relinkRegions` per module. The rest go separately, at
  most `relinkCold` per module, so a loop need not keep code used once during loading. The worker compiles
  the functions a program entered lately before it hands such a module over
  ([`compiled-ahead.js`](../../modules/cork/src/runtime/compiled-ahead.js)): the engine would
  compile each at its first call, between two frames of a program already running the code.
  The others stay so: half of what a game holds is not entered again. A new region with a
  function so large that its first call would be felt (`firstCallBytes`), its copies' too, is
  published once a translator has compiled it, apart (`publishCompiled`); the rest of its batch
  and the next do not wait. The report counts what is left to first calls (`firstCalls`). A stored
  batch is read, inflated, cut to the regions wanted and compiled by a worker the same way
  (`makeStored`), which reads the store itself; the engine's thread does so only where none can.
  Which regions were entered lately is a byte each marks as it is entered, moved a bit up every
  `enteredMs` ([`entered.js`](../../modules/cork/src/runtime/entered.js)).
  Visits include host entries, sampled transfers between modules and returns after eviction.
  They count over the last completed sweep interval and the current one. With sweeps off
  (`coldMs = 0`), they accumulate until relink.
- **When code leaves.** The [runtime](../../modules/cork/src/runtime/modules.js) sweeps
  between slices every quarter of `coldMs`, counting a million translated instructions per
  millisecond. It releases a whole module after `coldMs` without an observed entry.
  Every function sets the same Wasm mark, even on a tail call the host never sees. One
  active function therefore keeps its neighbours, including any that went idle after relink.
  When the last region leaves a batch, the runtime removes the instance from its
  lookup table immediately. Eviction and replacement by a different stored module
  also retire the compiled code here and at the store. A paid shared module stays
  charged until its last user releases it. [The lifetime test](../../modules/cork/src/runtime/held-modules.test.js)
  checks the keys before collection and the `moduleLives` counts of live instances
  and compiled modules after collection, with the region functions and wasm bytes of the
  compiled ones beside `heldFunctions`; `tools/translator/live-modules.mjs` reads them over a
  run of phases.
- **The pool's driver.** Every 500 ms it reads from shared memory how long each translation thread
  worked and how many regions it emitted (the threads write it there). One more joins a process
  when the median load of those already working for it reaches 80 %, at most `hardwareConcurrency`
  for a process. Each join is a trial: unless the process's regions a second rise by half of what
  one more thread adds at best, the joined thread leaves and the process keeps that count as its
  ceiling. That is what happens on four cores, where one translation thread already leaves no core
  free while a game loads, and a second made loading slower ([`roadmap/negative-results.md`](../../roadmap/negative-results.md), 2026-10-07).
  Joined threads leave at once when the process stops translating to wait, and after 3 s of a
  median under 40 % otherwise. Every decision is in the pool's journal (`translationPool()` on the
  run).
- **Regions do not repeat each other.** A candidate at a block of a region formed and not yet
  published (earlier in its batch, with a translator, or its module compiling) is not formed
  again beside it (for a region with x87 in it, at the top that region was formed for): it has an
  entry there once that region is published. A region runs on through a block another region has
  an entry for: stopping at every one translated a function's code once, but the hot code it cut
  crossed between regions. It stops only where no loop pays for the copy
  ([`translated-once.js`](../../modules/cork/src/runtime/translated-once.js)): at a loop translated
  before the function around it, which the holder holds whole, and at a small callee another
  region holds, called rather than copied, unless the call is on a loop of the new region or the
  callee has a loop of its own. Cork judges those loops after stopping at code that never ran.
  A stop can break the path back to a call or leave room for another callee under the block cap.
  A region is formed of code that ran: a block of its function
  or a callee reached only by a jump, a call or a return the interpreters never took there is a
  way out too, and a callee is batched with its caller only once it ran; a stop that runs is
  interpreted and formed once it is hot. A fall-through is kept, as the interpreters count only
  jumps. Otherwise a small leaf callee
  is formed into each caller, for the call it saves; a conditional branch of the callee that
  reaches farther than `coldReach` (4096 bytes) goes to cold code - an error path a compiler laid
  out by profile megabytes away - and is a way out of the region rather than part of the callee,
  so a small function whose rare path calls on is still formed in. A call to a function cork knows by its bytes
  (a compiler's helper, the C runtime's `memcpy`, `memset`, `strlen`, `sqrt` linked into the
  program) is formed as what the function does, and made as it is where that cannot be done whole
  ([cork's dictionary](../cork/how-it-works.md#functions-cork-knows-by-their-bytes)).
- **A new region is formed where it is emitted.** One no store holds is formed by the translator
  ([`first-batch.js`](../../modules/cork/src/runtime/first-batch.js)), its callees with it, and the
  engine's thread takes it by its summary as it takes a stored one, only where the bytes there
  hash the same ([`first-asked.js`](../../modules/cork/src/runtime/first-asked.js)). One formed
  again for its calls' callees goes the same way, and is not made where none of them fits. What decides
  its extent the translator reads in the run's memory with nothing locked, while the program runs:
  the page flags, the marks of code that ran, the pages of the stacks, and the engine's tables of
  entries and of what each region holds
  ([`held-reader.js`](../../modules/cork/src/runtime/held-reader.js)). One of them read wrong makes
  a region larger or smaller than it need be, never one that answers otherwise. Batches out at once
  claim the entries they form ([`claims.js`](../../modules/cork/src/runtime/claims.js)): a later one
  waits till those sent before have formed theirs, and gives way where they have its address. The
  engine's thread forms where there is no translator, no memory shared with one, a block profile
  is taken, or `formsApart` is `false`.
- **An image is scanned once a process, behind the program's code**, where regions are to be
  formed by its functions (`functionStarts`, `functionStops`, both off by default). Sixteen regions formed in an
  image mapped from its file, on any executor, raise a word of the image's in the process's memory
  (`MAP_WORD`, `cork-host.js`); the process's own executor then has it scanned
  (`runtime/image-scans.js`) by a translator, begun while no batch is out. The scan
  (`runtime/scan-job.js`) goes 3 ms or one step at a time, so a batch posted meanwhile goes next;
  it works in pages lent of the run's free ones, given back at its end, and with none to spare it is
  tried again later. The map of functions, blocks and loops (`runtime/code-map.js`) is one body in
  the run's cache, named by the file's place there, and the next start finds it. It tells of the
  file's code: a bit for each 64 KiB of an image says that the program made it its own or may write
  it with no word of it, so code unpacked or patched there is not taken for the file's. By it
  ([`by-function.js`](../../modules/cork/src/runtime/by-function.js)) a function is formed from its
  start once code inside it runs hot, one known by data alone only once its start has run, and a
  region stops at a block of its own function that another holds, on no loop of it. Where the map
  knows nothing, regions are formed as without one; a wrong one costs time, never an answer
  (`by-function.test.js`).
- **The store.** A translation is keyed by the cache version, the browser's features, the memory
  layout, the bundle id, the entry address, the x87 stack top (any top for a region with no x87 in
  it) and the run's modes. Its record says what forming made of it: a 64-bit FNV hash of the
  region's bytes, the blocks it left out (`stops`), the callees formed into it, the bases of
  the long-mode switch tables it read through registers (`bases`: a table whose base is set
  before the loop a region is entered in, as Clang hoists an interpreter's, is read through
  the register's value when the region is first formed where it runs; a wrong guess sends
  the jump out, never astray), its x87 precision, and a summary of the formed region
  ([`summary.js`](../../modules/cork/src/runtime/summary.js)): the spans of bytes the hash is
  taken over, the pages it read and was formed on, the calls it makes, the entries that do
  nothing. A run that meets a stored region's entry takes it by that summary without forming
  it: the bytes are hashed as the record names them, and the region is formed only when
  something asks for an instruction of it, or when the record is refused. A record with no
  summary is formed as the record says and taken when the bytes hash the same. The summary is
  words, read where they are needed: nothing of a record looked up and not taken is parsed. The engine thread forms a region
  without instruction records ([`region.js`](../../modules/cork/src/region.js) `records`): each
  instruction is decoded into one record rewritten by the next, and its blocks keep where their
  instructions start and what they are (x87, through esp, a call, MMX, what it does to the x87
  stack) - what the summary and the stops are made of. Every block, with records or without,
  keeps its x87 stack transition folded as it was formed
  ([`x87-stack.js`](../../modules/cork/src/emit/x87-stack.js)), which the x87 tracker applies
  without reading an instruction; a switch's guards decode a block again, one at a
  time; a translator forms the region again from its pages, and where this thread emits it, it
  is formed again from the bytes it read (`withRecords`). Formed with them, a region's records
  were the most the engine thread promoted to the old heap (Doom 3 in Electron, 512 MB, 180 MiB
  in 240 s): forming allocates enough that collections run inside it. The store
  also keeps a map of where its regions have entries: a run that meets a block of a stored region
  before the region's entry forms that region rather than a new one
  ([cork's README](../cork/how-it-works.md)). Every process of a run adds its
  regions to that map when it flushes, to the map as the store holds it then, and writes it back
  only when it adds a 64th of it: a tool a game starts many times a run would otherwise write the
  whole map each time. A stored region lives in its batch's module, and one region taken with a
  batch of hundreds would hold all of them: from a batch no instance of which runs here, the
  regions a step wants are cut out into a module of their own, nothing emitted
  ([`cut-module.js`](../../modules/cork/src/runtime/cut-module.js)), until the cuts have cost
  what the batch would, each with the 16 KiB a module costs beside its wasm (`moduleBytes`);
  then the batch is taken whole (`takeModule`). One that another executor of the process runs
  whole is taken whole at once, a relinked module of thousands of functions as a small batch: V8
  has one compiled code for the same bytes in every worker, and a cut is other bytes, a copy.
  Which are run so stands in the executors' shared record (`holdModule` in
  [`shared-code.js`](../../modules/cork/src/runtime/shared-code.js)); one of them pays the tab's
  account for the code, the others a third of it (`sharedModulePart`), and another takes the whole
  charge up as the payer goes. Past 10 MiB (`sharedWholeBytes`) a module is cut as before, its
  bytes being walked again on the thread that takes it. No engine but V8 is known to keep code
  by bytes, so in any other every module is cut and paid for as if nobody else ran it (`codeByBytes`). A batch module is read where the store keeps it (`withRecord`) and
  compiled inside that read, its bytes never copied out - where the work is bounded (an executor
  in a worker), off the thread a share at a call, read again as its compile starts; one moved
  to the process's range is moved in a copy of its own, since others read the same bytes. The processes of a run handed one store also share the batch modules they
  compiled, in the engine's thread
  ([`shared-modules.js`](../../modules/cork/src/runtime/shared-modules.js)): a store hit whose
  module an earlier process compiled is instantiated without compiling its bytes again, and with
  the code V8 has compiled and tiered up for it since (`sharedModuleBytes`; a process in a worker
  of its own gets that code by compiling the same bytes, the engine thread keeping the module
  alive where V8 runs). That code is one whatever processes run it, so the tab's account is
  charged for it once, by the run as it keeps it (`sharedCharge`), not by each process running
  it. The keeping is a cache inside that account: a module it has no room for lets the oldest go
  (`shrink`), and one no runtime took for `coldMs` goes as modules come. A process or an executor in a worker of its own is
  handed a store made for it (`alone`), and keeps none beside it: no other runtime of its
  thread would take them, unless the run, with no room for another worker, starts a child beside
  the process, from which runtime on they are kept. A bundle may bring
  translations along (`CORKSEED`); they are seeded before the first instruction.

## Execution in Bottlify

- **Counting instructions.** Each block subtracts its instruction count from a budget on the way
  out, and the budget is checked on backward jumps. Translated code is given the turn's whole
  budget; another executor's call ends it early at a back edge. How long a turn is (the 100,000-instruction quantum,
  a quarter of a millisecond among ready threads, about 750,000 for fast translated code, and a
  solo turn of ten quanta) is in [`core/configuration.md`](../core/configuration.md#kernel). While
  other executors run threads, a solo turn comes only where their calls interrupt the process's
  slice.
- **Two interpreters.** The first 8192 units of a process's work (instructions, plus 128 for each new
  jump target) run on the JS interpreter, the rest on the wasm interpreter.
- **Memory and self-modifying code.** Every access goes through the frame table
  ([`roadmap/mmu.md`](../../roadmap/mmu.md)), a 64 KiB frame of the address space to where it lies
  in the RAM; a frame nothing is mapped to, or holding a page the program or the engine closed,
  has its CHECK bit up, so a read there tests its page and faults on a closed one, and one
  whose next frame lies elsewhere has its SEAM bit up, so an access across its end goes to the
  interpreter. A block whose one window of accesses spans such a seam (an x87 structure across a
  frame's end) left at its entry each time; after `HELD_OWN` such leaves its region ends before
  the first access on the other side, and each side runs translated (`heldWindow`). The format is Cellar's (`frame-table.js`): an entry with CHECK says why in its low
  half (a closed page, paged out, trimmed), so every path takes its delta as `deltaOf`, the entry
  less its low 16 bits. A closed page keeps the rest of its frame translated: a block's window
  or an address the code fixes in such a frame tests its own pages, and leaves only where one of
  them is closed; a loop's window keeps the page it found open while it stays in it, until the
  run leaves translated code or a call comes back, so a page the program closes in a host call
  faults on the next turn and one another executor closes at this one's next slice. A frame paged out or trimmed is read on no tier: translated code and the
  wasm interpreter leave at the access, and the JS interpreter asks the host to bring the frame
  back (`frameAway`) before it reads. While the table is the identity - no space
  (`cpu.space` false), or a table no host has written past it - translated code addresses guest
  memory flat, each access at its address in the RAM with no entry read, an untested read
  wrapping into the RAM as before the frame table, and a frame with a closed page turning every
  read tested. A host tells the runtime what it wrote (`framesWritten`), as it tells page flags;
  at the first entry flat addressing does not reproduce, the flat regions go as code written
  over does, every executor follows at its next slice, and regions read the table from then on,
  the addressing a part of each translation's store key. A process may ask for its memory
  as one run of the run's memory (`flatSpace`): each frame then lies as far past
  its address as the run begins, code adds that constant and reads no entry (`inRun`), and a
  frame with no memory under it, or one outside the run, has a page flag of its own (`AWAY`) that
  closes it to this code alone, so the access is left to the interpreter. The places are the bottle's
  own RAM, so one of less than 512 MiB has too few for a program's addresses and its processes
  read the table (`flatBytesOf`; `noRunFor` in the diagnostics says why one has no run); in
  JavaScriptCore, which pays for a memory's length, one of less than 640. Places for a part of a
  program are worth nothing: a region whose accesses go both ways reads the table for all of
  them. While every frame given
  has its page there, a read is one compare with how far the run's memory reaches, a word each
  executor's state page holds (`runTop`), and tests no page; reads at addresses of the code's own,
  three or more in a region, share one such look at its entry (`reaches`). It tests them once one may
  be away: the program mapped one page at two addresses, mapped a file longer than 16 MiB (a
  shorter one is read as it is mapped), or the RAM ran short - until every page is back, a few
  times a run; for good once the program closed memory it had committed. An access to memory the
  run does not have - a page that lies elsewhere, an address past its end - is the interpreter's,
  and a region that leaves eight such within a span of the run's instructions is made again
  reading the frame table (`runMissed`), beside flat ones in the same module and the rest of the
  process flat as it was. Its record in the store says so: a later run takes it as it is and does
  not make it flat first, until the record goes. The diagnostics count both (`runMisses`,
  `tabled`) and say how the frames lay (`runHomes`). The host sees the RAM from the run on, a
  place in it the guest's own address. Outside
  precise mode reads of a mapped frame are not checked until the program first touches a page it
  cannot reach; from that fault on, every region tests the pages it reads. Every write checks the page's flag byte (the accesses a block makes off one register once
  for all of them, as one window). A store through `esp` alone goes unchecked while no translated
  code lies on a thread's stack (`looseStacks`), and in one run while no frame may lie elsewhere,
  since a program's stack may lie in any memory of its own. In one run esp is compared with how far the
  run's memory reaches wherever it is moved anywhere (`looseInRun`). A stack past that ends the untested
  accesses, and a region that works on it misses the run as any other does and goes to the frame table;
  an esp that is no address there is run by the interpreter for a while. Once code is
  translated on a stack, every region checks
  those too, and the diagnostics say which code it was (`stacksTestedFor`). A region takes in no
  code on a stack from outside one, so only code that has run there does that. Meanwhile no page of a stack is held for another thread's read (`storesTested`): a
  hold would not stop such a store. In long mode such an access through rsp takes rsp's low half, without the test of
  the 4 GiB window.
  When the program writes where translated code lies on a page, the region exits. The first such
  write drops all of that page's translations. The regions formed there afterwards keep a copy of
  the bytes they were formed from, and a later write drops only those whose bytes it actually
  changed: a mixer that rewrites its voice patches with the bytes already there keeps its code,
  and the code it drops is queued for translation at once. A page keeps one range of the 32-byte
  granules its code covers, so data between two pieces of code is inside that range. A write there
  that touches no region's bytes is judged against a copy of the page. If it changed the value (a
  variable written every turn of a loop), the page loses its translations: kept as code, it would
  send every such write to the interpreter. If it wrote the bytes already there, the page stays.
  A page that loses its translations 8 times within 100 ms is marked volatile (`VOLATILE`) and
  interpreted for 2 s, twice as long each time it is marked again, then translated again. With
  several executors a page loses all its translations on every such write.
- **Whose clock.** A page's rewrites are timed by the runtime's `now`, a slice's length and the
  time-stamp counter by the host's clock: the machine's in the product. On `clock: 'virtual'`
  ([`settings.md`](../cork/settings.md)) they are the instructions the guest retired, and the
  translation is done on the engine thread, where nothing else waits on time (the share of the
  thread a worker's batches may take is the machine's, and there is no worker). What is
  translated, and so every count of a run, is then the program's alone, and the time a run took
  tells how fast the machine was. In a whole run the program's own clocks, its threads' turns and
  its waits go by it too, and a fetch takes 5 ms of the guest's time: on one executor and one
  process the run is the same to the instruction, a race between its threads included
  ([`repeatable-run.itest.js`](../../modules/core/src/repeatable-run.itest.js)), and another
  `quantum` is another run that repeats. What the program draws at random and what an earlier run
  kept are the machine's still.
- **Several executors of a process.** How many a run gets, when they open, what the program is
  told of its processors and what an affinity mask means are in
  [`core/configuration.md`](../core/configuration.md#cpu) (`cpu.cores`, `cpu.eager`).
  - **Opened in parts, with the code at hand.** An executor's worker zeroes its own tables, joins
    the run and builds its engine on its own thread; the process's thread lets go between the few
    parts it does itself. Before it is given a thread it looks at how the process's memory is laid
    out now, and takes the regions the process entered lately (`takeAhead`), from the run's store
    or translated, their functions compiled off its thread. Those entered in both of the last
    windows go first, up to a weight of wasm (`cpu.executorTakesBytes`), as it holds them beside the
    process's own; the report says what of them it ran. Given a thread with none, it ran it
    interpreted and every frame waited. The report has what of the opening held the process's
    thread the longest.
  - **An executor of its own.** Each thread has an executor of its own, where its translations
    are: the process's first thread runs on the process's own, each later one on the other
    executor fewest live threads call theirs. A turn gives every free executor the next ready
    thread whose executor it is; a thread whose executor is busy goes to one left free (the
    process's own first) and has its code translated there too, rather than leave a processor
    idle. A thread is never started while another executor still runs it: one that waited there is
    made ready by its wake before that slice is taken, and the scheduler refuses the second start.
  - **One relink at a time.** A thread run on two executors has its code translated on both, and
    each relinked its regions into modules of its own: the same code twice, of different bytes, so
    V8 compiled and kept both. One executor of a process relinks at a time (a word in the shared
    record, `claimRelink`), and each first moves its regions whose records name a module another
    relinked to that module, read from the store under the key of its bytes
    (`relinkedElsewhere`), and relinks only the rest. The module is taken as a store hit's is
    (`takeModule`). V8 keeps one compiled module for the same bytes alive in another worker of
    the process: in Chrome 159 a second worker compiled them in 18-24 ms rather than 64-69.
    An executor that does not come to a relink of its own (one that trails the other through
    the same code takes the other's batches as new code, and is never quiet for `relinkQuiet`)
    takes up another's all the same: a relink ended and its records in the store moves a count
    in the shared record (`relinksStored`), and each executor that sees it move moves its regions
    to the modules it covers. That move is also a quiet stretch for each of them: a relink due
    there waits for no quiet of its own (`relinkQuiet`). An executor meeting new code all the
    time never had one: Doom 3's second executor held 482 batch modules of its own code while
    the first, relinking, held 29. Another's relink taken up counts toward no relink here, as
    it is no new code; but what it left in this one's batches is relinked here at once, without
    waiting for a count of this one's batches: those batches held the functions of the regions
    taken up beside this one's own, alive for as long as one of its own ran. The claim is given back once the relink's own chunks are
    published, not once every batch is in: an executor that keeps translating has one out at
    nearly every look.
  - **One executor forms a region.** Two executors running one thread meet its new code
    together, and each formed and emitted a module of it. One that forms a region the store
    holds no record of marks its key in the shared record (`markForming`); another that misses
    the same key within `formingMarkMs` leaves it, interpreted, and takes the record once it is
    put. A mark is a slot of a small table and a time: one overwritten, or never followed by a
    record, only costs the region made twice, as before.
  - **Threads that belong on the process's executor.** Two kinds of thread run there only, where
    they may. One calls into the host more often than once in 30 000 instructions over its last
    million or so instructions, since from another executor every such call is a round trip. The
    instructions are counted however many slices cut them: a thread that wakes, runs a few dozen
    instructions and waits again weighs as little as those. The other is a thread whose runs on
    another executor have mostly ended with the process's executor left nothing to run and calling
    it back, the run having done less than half of what the process's executor did meanwhile. It
    takes turns with the process's threads rather than running beside them; the share halves every
    second, so it tries again. A thread called back after doing at least half as much ran at once
    with them, as a render thread its main thread waits on each frame, and stays on its own
    executor. A thread of either kind waiting for the process's executor takes it from one that
    computes, which goes to another executor in its place.
  - **Spread.** All of the above is how threads are placed. For a debugging run, concentrated
    (`cpu.placement: 'concentrate'`) keeps every thread on the process's own executor where its
    mask allows, taking turns there as on one processor.
  - **A free host.** The process's own executor keeps itself for the answers: while a thread is
    pinned to its processor (a game's main thread, pinned to the first), another executor plays
    that processor and the process's own plays one no thread is pinned to. A game's main thread
    computed four tenths of the process's executor while its render thread, on another, waited
    half of its time for that executor's answers.
    GetCurrentProcessorNumber answers the processor played, so no thread is told of one its mask
    does not name.
  - **Answering calls.** The process's own thread runs its threads too, and answers the calls the
    others' threads make: at each of its own crossings into the host, between its turns, and inside
    them. An executor that needs its answer (a call, a fault, a slice's end) stores a word the
    process's translated code reads at every back edge as the floor of its budget, so its slice
    leaves there, the calls are answered and the slice goes on, each caller the current thread
    while it is answered. A back edge inside one of the host's unbroken routines puts the answer
    off to the next one past it: such a routine may hold a Direct3D device's lock, which the answer
    to another thread's call on that device takes.
  - **How long an executor keeps a thread.** While no ready thread waits for an executor and the
    process wants none back (suspended, ended by another), an executor keeps its thread slice after
    slice: its event loop turns in between, and the process hears of the thread at most every
    250 ms. While ready threads wait for an executor, it keeps its thread for a turn
    (1 ms) and gives it up at the first slice's end past that, as a processor keeps a
    thread to its quantum's end. The process's thread with nothing of its own to run waits for the
    others until its soonest deadline, 4 ms at most. An executor keeping a thread the process's
    executor may run lets it go at its slice's end and the thread comes to the process's executor,
    so a program whose one working thread was started while its first still ran runs it there.
    While a call into the host is still to answer through the event loop (a graphics worker's
    answer, a fetched block), the turn does not wait: the run loop waits for that answer and the
    others' bell together. The process's executor's own turns are as long while other executors
    run threads as while none does; such a turn ends when a thread a free executor could take is
    made ready, whoever made it ready, or when another executor's slice ends.
  - **Workers and translations.** An executor past the first is a cork host in a worker of its own
    over the process's memory ([`core/src/layers/cpu/internal/executor.worker.js`](../../modules/core/src/layers/cpu/internal/executor.worker.js)), with its own state
    page, entry hash and instances of translations. The process asks it for a slice and answers
    each trap and fault the slice raises over a link of their own (Cellar's `link`: a call of a
    few shared words for a slice and for a trap, a value call for a fault), the executor waiting
    in the middle of its instruction ([`executor-channel.js`](../../modules/core/src/layers/cpu/internal/executor-channel.js));
    a report asks its translator's diagnostics on the same link, answered between its slices:
    its account, without the lists that grow with the code translated (a block profile, the
    formed calls and sampled sites), which no reader takes from another executor. A report the
    link refuses is said in that executor's row (`not answered: <why>`) and counted
    (`executorReportsRefused`); the executor and the run go on.
    Their translations are shared: made for the
    process's shared layout (`sharedLayout`), which addresses the state block and the tables from
    two bases each instance is given, their bytes are the same on each of them - how deep a
    thread's native stack lets wasm calls nest is read from its state, not compiled in - and the run's
    cache of emitted functions serves them all and their translators. The process's own executor
    translates for the shared layout too, so code run on several executors is translated once
    (A296); its translated code checks its interrupt word from its state base. The bases cost a
    sixth more machine code in a small function and 7 % of the benchmark: the weight decides. A
    process of one executor keeps the state and the tables at constant addresses. The process keeps the run's
    translation store, and the others' translators ask it through the process: a lookup is
    answered on its event loop and a record handed over unwaited, so a thread that ran on another
    executor in one run takes its regions from the store in the next.
  - **Writes into code, unfinished routines.** The page flags and the code bounds are the
    process's, so a write on any executor into code any of them translated is found: the finder
    drops its own translations and marks the page for every other executor, in the process's
    memory, each of which drops its own at its next slice. A page waits once however often it is
    written, so an executor asleep through a load finds the pages written and no more ([`cork/src/runtime/shared-code.js`](../../modules/cork/src/runtime/shared-code.js)). A
    run that ends inside one of the host's routines no slice ends inside (a command record
    reserved and not yet finished) goes on to the routine's end first, on any executor
    (`unbroken.js`): taken off there, the thread would hold back every record after it until it
    ran again.
- **Memory order between executors.** x86 shows one thread's stores to another in the order they
  were made, and a program relies on it with plain `mov`s: data, then a flag another thread waits
  on. On arm64 another core may see the flag first, or read the data before the flag. cork keeps
  plain loads and stores plain: making every integer access a wasm atomic would keep x86's order
  there at about an eighth more machine code on arm64, and a program that hands data between its
  threads through locked instructions and kernel objects does not need it
  ([`roadmap/decisions.md`](../../roadmap/decisions.md)). The engine's own routines lock and let go
  with locked instructions (`tools/checks/check-lock-release.mjs`).
- **Exact exceptions.** A region exits right before the faulting instruction, with its EIP and
  registers. Division by zero gives #DE, an unknown instruction #UD, an access to a page the program cannot
  reach #PF with its address (translated code leaves, and the JavaScript interpreter runs the
  instruction once more to name the address), a jump below `0x10000` (a call through a null
  pointer, say) #PF. The first 64 KiB are closed, so a read through a null pointer is a #PF
  too, as the .NET runtime's JIT counts on; translated reads test their page from the run's
  first fault on a closed page, and one translated warm before it reads zeros there
  ([A79](../../roadmap/decisions.md)). `int3` is finished by the
  interpreter. The exception then goes to the program's SEH, where #GP and #PF become
  `EXCEPTION_ACCESS_VIOLATION`.

### 64-bit programs

An x86-64 program (a PE32+ image) runs on the same translator and runtime at a 64-bit width: the
sixteen 64-bit registers live in the state block. In its space its addresses reach 16 GiB, Cellar's frames over the run's memory as a 32-bit space's are
(`spaceLayout` in [`cork/src/runtime/layout.js`](../../modules/cork/src/runtime/layout.js)): every
access takes its frame by its whole address, bits 16 and up, from a table of 4-byte entries whose
delta is of the address's low half (a memory64's 8-byte ones, a delta of the whole address, its
high half added to the low half widened), and the page flags and code granules cover the whole space.
An address past the space faults; a read left untested wraps into the space as a 4 GiB one wraps
into its RAM. Below 4 GiB the process is laid out as a 32-bit one is; kernel32's arena reaches on to
the space's end, split at 4 GiB ([`heap.js`](../../modules/core/src/layers/win32/kernel32/heap.js)
`createHeapAllocator`): past it only reservations, each 64 KiB backed as a page of it is first
committed. An image linked past 4 GiB with no
relocations lies at its own base, its 4 GiB block's code translated by a runtime of its own and the
block below by another; a call, jump or return from one into the other leaves translated code
with the whole address (a far exit), and the host goes on in the other's runtime. Only a process of
one executor has that second runtime (`lowWanted`), so such a process is given one, whatever
`cpu.cores` allows (`executorsRefused`). Accesses through
rsp go untested only while the stack is below 4 GiB (an instruction that may move rsp anywhere
leaves when it moved it past). A 64-bit process runs on as many executors as a 32-bit one (its locked instructions one
indivisible access each, as at 32 bits). A run whose first program is 64-bit, or whose
`memorySize` is past 2 GiB, is a 64-bit Windows (`machine: 'amd64'`,
[API](../core/api.md#what-runs)), where a 32-bit child runs under WOW64.
What the Windows layer has at 64 bits is in [the limits](../core/limits/README.md#programs).

Where to look in the code: [`cork/src/decode/`](../../modules/cork/src/decode/), [`cork/src/region.js`](../../modules/cork/src/region.js), [`cork/src/emit/`](../../modules/cork/src/emit/),
[`cork/src/wasm/`](../../modules/cork/src/wasm/), [`cork/src/runtime/`](../../modules/cork/src/runtime/), [`cork/src/interp.js`](../../modules/cork/src/interp.js), [`cork/src/interp-wasm.c`](../../modules/cork/src/interp-wasm.c); the engine
glue is [`core/src/layers/cpu/internal/cork-host.js`](../../modules/core/src/layers/cpu/internal/cork-host.js). Where cork goes next is
[`roadmap/x64.md`](../../roadmap/x64.md).
