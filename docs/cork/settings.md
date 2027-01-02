# cork settings

cork has no settings for a person to tune. Every number it works by is a constant beside its use,
chosen by measurement. What it takes as `config` (to `createMachine`, `--config '<json>'` to
`cork run`, or `createApp({ cork: { config } })` in `@bottlify/core`) is of three kinds: what a
host passes to wire cork into itself, switches that turn a path off or add an instrument while a
defect or a cost is hunted, and levers tests need to reach a state quickly. None of them is for a
shipped program to change.

The tables below are written from the one table of them,
[`SETTINGS`](../../modules/cork/src/runtime/settings.js), by
`node tools/checks/check-cork-settings.mjs --write`; `npm run check:boundaries` fails where this
page or the core's `EngineConfig` parts from it.

**What a host passes**

<!-- settings: host -->
| Setting | Default | What it is |
| --- | --- | --- |
| `atomic` | `false` | `lock`-prefixed instructions and `xchg` with memory as wasm atomics: set by the core for a process whose threads run on several executors over one memory. |
| `trapPort` | none | The I/O port whose `out` is the host's call. |
| `worker` | on where `Worker` exists, unless `feed` is `'slice'` | Emit and compile in translation workers; `false` translates on the calling thread. `'here'`: the translator by the Rust a worker has, on this thread, for tests in Node (`translator-here.js`). |
| `workerUrl` | beside the runtime | Where the translator's worker is, when a bundler moves it: `translator-rust.worker.js` under `emitRust: 'alone'`, else `translator.worker.js`. |
| `translators` | 1 | Workers the runtime opens itself; 0 when a host's pool lends them. Each takes 512 KiB of the run's memory for its translation tables and one word for progress. |
| `run` | none | The run's memory as this thread opened it (Cellar's `MemoryHandle`): this thread and its translation workers each take one range of it for a translation's working tables; without it a thread that translates fails. |
| `sharedCode` | none | Where the process's record of code shared between its executors lies, and which executor this runtime is, when other executors share its page flags. |
| `engine` | none | The browser's wasm engine by name, where a default is its own: `'JavaScriptCore'` has shorter regions and relinks none. |
| `codeByBytes` | `false` | Whether the engine keeps one compiled code for a module's bytes in every worker of the process, as V8 does: a stored module another executor runs is then taken whole and charged in part (`sharedWholeBytes`); else it is cut and charged as if nobody ran it. |
| `doorbell` | none | The words a translation worker rings after it answers: the count of answers posted and the bell the engine thread sleeps on, its count followed by the count of the waits asleep on it. |
| `tablesZeroed` | `false` | The host made the tables zero itself (a memory just made, or zeroed where they lie): the entry hash is not cleared at the start, which made all of it resident. |
| `awaited` | none | Whether another executor waits for this one's answer: forming and lookups stop at the next region while it does. |
| `store` | none | Where translations are kept between runs (the core gives one per bundle in OPFS). |
| `bundleId` | `'unknown'` | The namespace of the store's records. |
| `cacheVersion` | the translator's | A version above the translator's own: every record of another version misses. |
| `feed` | `'frame'` | When candidates are formed: once a frame, and at a slice's end once the program has run a frame's worth with none presented, or after every slice (`'slice'`; `createMachine`'s). |
| `cacheBytes` | 256 MiB | The wasm bytes of the modules running regions are in, past which those gone longest without running are let go (0: no ceiling); the core sets a ceiling only where `crossTailCalls` is off, the iOS path below. |
| `codeRoom` | Infinity | The bytes of machine code the engine has room for, as they are reckoned of the wasm held or let go of and not yet collected (`code_room.rs`). Past 84 % of them code is to be the hotter before it is translated the less is left, 4 times at 92 %, 29 at 97, and what does not run is let go the sooner. |
| `coldMs` | 10000 | Milliseconds of the runtime's own work (its translated instructions, a million a millisecond) with none of a module's functions entered (by the host's loop or a tail call from another module) before it is let go to the store, brought back from it if asked for again (0: never), then twice as long for each time. A runtime left idle ages nothing. |
| `charge` | none | Where a host bounds what its runtimes hold together: `{ take(bytes), overdraw(bytes), give(bytes) }`. Each module held is taken by its wasm bytes and given back as it is let go; one it has no room for lets those gone longest without running go until there is, and where none is left it is taken past the bound (`overdraw`, which the host counts and says; `overdrawnBytes` in the diagnostics). |
| `codeCount` | none | Where a host counts what its runtimes had compiled together, for `codeRoom`: `{ take(bytes, workMs), give(bytes, born), wanted() }`. A module is taken as it is made and given back with what that answered as it is collected; `wanted`: how many times as hot as usual code is to be before it is translated. Without it, once. |
| `mapIn` | none | The interpreter's module over the runtime's memory, asked for at the first entry: the entry map is its own there (`entries.rs`). Without it, or with no run's memory, the map is JavaScript's. |
| `sharedCharge` | none | What the modules kept for the runtimes sharing a store (`sharedModuleBytes`) are taken from, by the first runtime of the thread to keep one: `{ take(bytes), give(bytes) }`, as `charge`. A kept module is paid for there and by no runtime running it; one it has no room for lets the kept used longest ago go until it fits, and is not kept where none is left. |
| `onLoss` | none | Told once of code the runtime leaves to the interpreter for a fault of its own: a region its own record forms otherwise. |
| `letGo` | none | Told the wasm bytes of each module the runtime lets go (no running region in it any more: replaced, evicted or written over), so a host can ask its engine to collect the compiled code it no longer reaches. |
| `sharedModuleBytes` | 256 MiB | The wasm bytes of compiled batch modules kept for every runtime handed the same `store` (`shared-modules.js`): a process the run starts again instantiates what an earlier one compiled, its lazily compiled and tiered-up code with it (0: none kept). The store's own `hold`, where it has one, keeps each such module alive for runtimes in other threads too. A store made for one runtime (`alone: true`, as a process or an executor in a worker of its own is handed) is kept beside only from the second runtime handed it on; `hold` is called all the same. |
| `crossTailCalls` | `true` | HACK until iOS ships [WebKit PR #76671](https://github.com/WebKit/WebKit/pull/76671): `false` keeps every tail call inside its own instance, as iOS 27, which kills the page on a tail call into another instance ([WebKit bug 325447](https://bugs.webkit.org/show_bug.cgi?id=325447)), is given it. |
| `dispatch` | `false` | Each module placed in a range of the table, a transfer inside it a direct tail call. |
| `callDepth` | 256 | With `callReturn`, the calls made as wasm calls that may wait at once. Unset, the engine measures its own thread's native stack at start (a probe recursion shaped like a region's call, once per thread) and takes what it holds with a margin, 256 at most; a depth named here is used as given. A call past it goes through the dispatcher. Translated code reads it from the thread's state, so a translation is the same on every thread. (`withoutFaultingTailCalls` names 64 where it is asked for.) |
<!-- /settings -->

The core also takes `cork.pool`, `cork.poolPerProcess`, `cork.poolCapacity`, `cork.poolWindowMs` and `cork.poolDriver`
beside `config`, and `quantum` and `executors` on `createApp`: see
[`docs/core/configuration.md`](../../docs/core/configuration.md#cpu).

**Debugging**

Each turns a path off to rule it out, or adds an instrument; each is slower or larger, and a run
with `blockProfile` or with classes left out (`leaveOut`) keeps no translation store. Several are
the reference arm of a differential gate.

<!-- settings: debug -->
| Setting | Default | What it does |
| --- | --- | --- |
| `translate` | `true` | `false` interprets everything: the reference a translated run is compared with. |
| `leaveOut` | `[]` | Instruction classes (`'x87'`, `'mmx'`, `'sse'`) left to the interpreter. |
| `interpretRange` | none | `[from, to)`: addresses left to the interpreter. |
| `wasmInterpreter` | `true` | `false` runs what is not translated on the interpreter in JavaScript, the reference the wasm one is tested against (the core's host). |
| `precise` | `false` | x87 exception flags, signalling NaNs, underflow, C1 and the flags an instruction leaves undefined kept as the processor keeps them; the conformance tests and the hardware corpus turn it on. |
| `exactNaN` | `false` | Every NaN a float operation makes carries x86's sign, not the host's. |
| `flatSpace` | `true` | A process's memory asked for as one run, which its translated code addresses with no table read; the frame table where none is had, and in a region that keeps missing the run. `false` keeps every process to the table; `true`, named, has the run on JavaScriptCore too. |
| `pagesAtTouch` | `false` | What a program commits for itself (`VirtualAlloc`, a heap's large block) takes each page as it is first touched, as Windows has it, where its memory is read by the frame table (`flatSpace: false`, or JavaScriptCore) and there is a page file. Not ready: a disk that takes less than it promised leaves such a page with none to come. |
| `checkReads` | unset | `true` tests every read's pages from the start, `false` never closes a page; unset, a read is compared with the ends of the run, or its frame looked up, until the program first faults on a closed page, and its page tested from then on. |
| `alignedVectors` | `false` | `true` has 32-bit code fault, as a processor does, where the 16-byte operand of an SSE instruction other than an unaligned move lies off its boundary. |
| `looseStacks` | `true` | `false` tests the pages of every store through `esp`. |
| `leafCalls` | `true` | `false` forms no leaf callee into its caller. |
| `translateOnce` | `true` | `false` forms a region whole wherever other regions hold its code, rather than stopping where they have an entry outside the loops left once it stops at code that never ran. |
| `switchOnce` | `true` | `false` forms the loop round a switch again at each way into it, though little of it fits a region. |
| `formsApart` | `true` | `false` forms every new region on the engine's thread, rather than on the translator that emits it. |
| `helpers` | `true` | `false` makes every call to a compiler's or C runtime's function the dictionary knows as it is, rather than as what it does (`memcpy` as one `memory.copy`). |
| `helpersAlso` | none | Routines told by their whole code, each a name, an operation and its bytes, and formed as that operation beside the dictionary: Bottlify's own C runtime routines, which the app hands it. |
| `tableAfter` | 8 | Accesses off the space's one run a flat region leaves for, before it is formed again reading the frame table (0: never). |
| `tableWait` | 8192 MiB | Instructions of translated code after which a running region that went to the frame table is tried flat again, if a frame came home to the run since; four times as many after each time it went back (0: it stays). |
| `formDepth` | 1 | Levels of callees formed in that may keep direct calls of their own (0: leaves alone); 2 and 3 measured slower. |
| `emptyCalls` | `true` | `false` enters a function that does nothing rather than returning from it in the transfer. |
| `wasmRuntime` | `true` | The rounds of a slice made in the interpreter's wasm module: a region entered, and what it retired counted, and code without one interpreted. `false` makes them in JavaScript, their reference. |
| `doorstep` | `true` | `false` hands a region its registers from JavaScript rather than by a wasm function that reads them. |
| `callTargets` | `true` | `false` samples no indirect call and forms no predicted callee in. |
| `wideFirst` | `true` | `false` tests the precision control at every x87 rounding operation. |
| `floatSingles` | `true` | `false` rounds every single-precision x87 result from a double. |
| `x87Shapes` | `true` | `false` checks every x87 register access rather than the stack's shape once at an entry. |
| `blockProfile` | `false` | Execution counts per block, with `mechanisms` (how calls, returns and jumps went) and `forms` (each instruction form's executions and wasm bytes); a run with it keeps no translation store. |
| `enteredMs` | 20000 | Milliseconds a window: in which of the last seven a held region was entered is known, so a relink has the functions of those that run compiled ahead, and `entered` in the diagnostics says what of the held code was last entered how many windows ago, and how many entries came back after how many without one (0: only whether a region ever was). |
| `copyCauses` | `false` | `copies` in the diagnostics: the guest code live regions hold more than once, by what brought each copy. Every region is formed again for it, seconds of a game's run each time the diagnostics are asked. |
| `heldDigests` | `false` | `heldDigests` in the diagnostics: every held module and region by a digest, with its wasm bytes, by which a run's report says what several executors hold. |
| `regionRows` | `false` | `regionRows` in the diagnostics: every live region, what it holds and what forming it was told, so the regions of two executors can be compared. Megabytes for a game. |
| `madeLog` | `false` | `madeLog` in the diagnostics: the regions published, by the minute and by why each was, how many were published and moved how many times, the twenty addresses met most often, and the modules and wasm bytes made and dead, by what the regions died of (`made-log.js`). `"rows"`: each region made here with its time as well, and what was interpreted from where, megabytes for a game. |
| `blockProfileFrom` | 0 | With `blockProfile`: seconds after the runtime is made at which the counts start over. |
| `timings` | `false` | The translator's phases timed: forming, lookups, emitting, encoding, storing, instantiating and publishing, and the record of long holds. |
| `traceStore` | `false` | Translation store keys put, missed and hit, as `entry:hash:top`. |
| `checkTransfers` | `false` | Check direct transfers against the entry hash, live regions and code pages. `transferChecks` reports counts and the first eight mismatches per executor. |
| `checkStale` | `false` | Regions still published whose bytes no longer form as they did (`staleRegions`). |
| `watchWrites` | none | Array of guest `{address, length}` ranges. `writeWatch.ranges` gives the count and first and last 64 stores per range with the writer and bytes before and after. Watched stores step through the interpreter. |
| `countTransfers` | `false` | Transfers between regions through the hash; `transfers` in the diagnostics only with it. |
<!-- /settings -->

**For tests**

Levers a test sets to reach a state in a few instructions or to make a run repeatable. The
default is the product's.

<!-- settings: test -->
| Setting | Default | What it moves |
| --- | --- | --- |
| `openAhead` | `ahead.worker.js` | Opens the worker that compiles functions ahead (`ahead-compiler.js`). |
| `firstCallBytes` | 16384 | The wasm body from which on a new region waits for a translator to compile it, rather than its first call on the engine's thread; the rest of its batch does not wait. `Infinity`, as on JavaScriptCore: the engine compiles nothing at a first call, and no function is compiled ahead. |
| `translateFirst` | `false` | Code is translated before one instruction of it is interpreted, on the calling thread and however slow, with no store: a short program judges the translator. Its reads are tested from the start, a game's from its first fault on: `checkReads: null` has that, and `false`, none ever tested, is no game's. What the translator refuses is interpreted an instruction at a time, `interpretedFirst` in the diagnostics by why. All a region reaches is in it, not only what ran. |
| `emitRust` | `false` | The emitter in Rust asked first for each region a translation worker emits, the JavaScript taking what it leaves: the same modules (`emitters` in the diagnostics). Each worker takes 1 MiB of the run's memory for it, and up to 8 once a region needs them. `'counted'`: the JavaScript alone, counted as with it; `'layers'`: what the regions left need counted too, which makes garbage; `'alone'`: neither the workers nor the threads that run the program load an emitter in JavaScript (`index-rust.js`), which is what `@bottlify/core` asks for in a page's run (decision A366); what waits for a translator is interpreted meanwhile, and what the Rust has no code for is a loss and the interpreter's, as is all of it where no translator can be opened. |
| `checkEmitter` | `false` | With `emitRust: 'alone'`, each batch is made by the JavaScript too, of the same request and memory, and where the two differ is a loss and in the diagnostics (`emitterChecked`); what the Rust made runs. |
| `interpretedBy` | `false` | What is interpreted is counted by where a stretch begins and why it was not translated (`metCode` of the diagnostics), and the regions are timed (`regionPace`), from so many milliseconds after the executor was made on. An address past 4 GiB is told by its low half. |
| `callReturn` | `true` | `false` makes every call and return out of a region a transfer through the entry hash: the reference the JavaScript emitter's calls are held to. Refused with `emitRust: 'alone'`, and by Bottlify, which never runs so. |
| `hotThreshold` | 64 (`createMachine`: 50) | Jumps to a target before it is a candidate. Past 128, which a count of a byte still tells, one jump in 2, 4 or more is counted and stands for them all. From 64 on a start is waited for in one more slice: what was over within one is not worth translating. |
| `moduleBytes` | 16 KiB | What the process keeps for a wasm module beside its bytes. Regions are cut out of a stored batch until the cuts, each with this, have cost its wasm; then the batch is taken whole. |
| `cutStored` | `true` | Regions are cut out of a stored batch while that is less than the batch; `false` takes each batch whole. |
| `sharedWholeBytes` | 10 MiB | The largest stored module taken whole for a few of its regions because another executor of the process runs it so: the code is then one for both, where regions cut out of it are a copy. Its bytes are walked again on the thread that takes it, some 0.5 ms a megabyte; a larger one is cut as if nobody ran it, and 0 cuts all. |
| `sharedModulePart` | 3 | An executor running a stored module whole that another pays for is charged this part of it (a third): its instance and the records of its regions. |
| `warmCode` | `true` | The hot counts are halved by what is interpreted, 2^26 of it unless `hotDecay` says, and by 64 times as many retired: code a program comes to a few times a frame is translated, for the memory it takes. Without it by what is retired. |
| `hotDecay` | 2^26 | Instructions a host interprets, or without `warmCode` retires, between two halvings of every hot count, which makes a count a rate (0: counts only grow). |
| `missThreshold` | 256 | Untranslated exits to one address before it is a candidate. |
| `maxQueued` | 8192 | Candidates waiting; past it the coldest is dropped. |
| `batchRegions` | 32 | Regions per wasm module. |
| `maxBatchRegions` | 256 | The most regions a deep queue's batch takes. |
| `gatherMs` | 16 | Milliseconds from a translator's batch of new code to the next, for more to come into it; a full one goes at once (0, or no `holdMs`: none waits). |
| `holdMs` | 4 | The engine thread's time the translator's work may take at a stretch where a worker is wanted (0: a batch formed and published whole in one call). |
| `inFlightMs` | 10000 | How long a worker may go without reporting progress before its batch is given up. |
| `formingMarkMs` | 1000 | How long another executor's mark that it forms a region holds: a miss at it waits for that executor's record, interpreted (0: each forms what it misses). |
| `volatileAfter` | 8 | Writes dropping a page's code within `volatileWindowMs` of each other before the page is left to the interpreter. |
| `volatileWindowMs` | 100 | The window those writes are counted in. |
| `volatileHoldMs` | 2000 | How long a page is left to the interpreter, twice as long each time it is left again. |
| `maxRegionBlocks` | 128 | Blocks of the largest region. |
| `leafBytes` | 512 | Bytes of a leaf callee formed in. |
| `coldReach` | 4096 | Bytes a callee's conditional branch may reach and still be followed; a farther one is a way out to cold code, not part of the callee (0: every branch followed). |
| `reformWait` | 2^24 | Translated instructions from a region's publication to its one forming again for its calls, those due meanwhile formed in together (0: each as it is due, however often). |
| `predictAfter` | 48 | Samples of an indirect call before its callees are looked at. |
| `callWindow` | 1024 | The readings an indirect call's samples are kept for. |
| `relinkAfter` | 160 | Regions published before the running ones are gathered into large modules (0: never); not one the run had let go of and its store gave back. |
| `relinkQuiet` | 2^30 | Instructions of translated code since the last batch module before the running regions are gathered. |
| `relinkWait` | 2^32 | Instructions of translated code a relink that has enough waits for such a quiet; then it begins without one. |
| `deadShare` | 0.25 | The share of a gathered module's functions no region has any more from which on its other regions are gathered anew without them, the program quiet (0: never). |
| `coldShare` | 0 | The share of a gathered module's code not entered for three windows of `enteredMs`, or in no region any more, from which on what runs of it is gathered anew and the rest let go (0: never). A region that was let go and came back is not cold. 0 until it is measured over a level left and come back to: an earlier form was declined for its cost there ([trade-offs, 2026-12-24](../../roadmap/trade-offs.md)). |
| `relinkRegions` | 512 | Regions in each gathered module. |
| `relinkLive` | 40 | Regions the program runs in a module a relink builds, and so moved at once. |
| `relinkPauseMs` | 1000 | Milliseconds between two such modules let in, where a worker translates. |
| `relinkCold` | 128 | Regions in each module a relink builds of those no entry reached lately. |
| `knownHeld` | 1 MiB | Bytes of the program's code, some 20 of wasm each, translated from the last run's list and held until the program comes to it. |
| `relinkUnrun` | `false` | `true` has a relink take along regions no entry ever reached; else they are let go to the store, which gives them back if one is asked for. |
| `summaries` | `true` | A stored region is taken by its record's summary, without forming it (`summary.js`); false: formed as its record says, then compared. |
| `mergeAfter` | 2^16 | Transfers between two modules before they are merged on the translation worker (0: never). |
| `absorb` | `true` | A region with every entry of a running one takes them, and that one goes. |
| `checkedAfter` | 4 | Failed x87 shape tests before a region is formed again without one. |
| `hashSlots` | 2^20 | Slots of the entry hash (12 bytes each); the core gives a process 2^19 in a bottle of 1 GiB and more, 2^18 in a smaller one (`entrySlotsOf`). |
| `yieldChunk` | 2^24 | `createMachine` alone (cork's machine for its tests): the instructions translated code runs at a time. |
| `lowBlock` | `true` | The core's host: over a space whose code block is past 4 GiB, the block below it translated by a runtime of its own (`twoBlockRuntime`); false leaves its code to the interpreter tier. |
| `sliceMs` | 8 | How long an interpreting slice may take. |
| `clock` | `host` | The clock the cork host and the translator decide by. `virtual`: the instructions the guest retired, a million a millisecond, for a slice's length, the time-stamp counter and a page's rewrites, the translation done on the engine thread. The same program then translates and runs the same code on any machine however busy it is; the time it took is the machine's alone. For stands, not the product. |
<!-- /settings -->

A few sizes stay fixed because translated code or the prebuilt wasm interpreter are built around
them: the state block's offsets, the page-flag table (one byte per 4 KiB page), the code-granule
table, and the wasm interpreter's hot-count table.
