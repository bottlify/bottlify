/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime's settings, one table: every key cork takes as `config`, its default and a
 * line saying what it is, with why the default is what it is where that was measured.
 * docs/cork/settings.md is written from it and the core's `EngineConfig` names the same
 * keys (`tools/checks/check-cork-settings.mjs` fails where they part). Apart from the
 * runtime's state so the defaults read as one table; the host's keys win.
 *
 * Each entry: `kind`, the docs' section (`host`: what a host passes to wire cork into
 * itself; `debug`: a switch that turns a path off or adds an instrument; `test`: a lever a
 * test or a stand moves); `value`, the default the runtime applies, undefined where it
 * applies none and the key's reader decides (`shown` then says what it does); `doc`, the
 * line the docs give it.
 */

import { FIRST_CALL_BYTES } from './compiled-ahead.js';
import { measuredCallDepth } from './stack-probe.js';
import { COLD_REACH, FORM_DEPTH, LEAF_BYTES, REGION_BLOCKS } from '../region-limits.js';
import { CallStack } from './state-places.js';

/**
 * @typedef {Object} Setting
 * @property {'host' | 'debug' | 'test'} kind
 * @property {unknown} value
 * @property {string} doc
 * @property {string} [shown]  the default as the docs give it, where the value alone
 *     does not say it
 */

export const SETTINGS = {
    // --- What a host passes ---
    // Locked instructions as wasm atomics, each one indivisible on the shared
    // memory: for a process whose threads run on more than one executor.
    // Off, a process on one executor pays nothing.
    atomic: { kind: 'host', value: false,
        doc: '`lock`-prefixed instructions and `xchg` with memory as wasm atomics: set by the'
            + ' core for a process whose threads run on several executors over one memory.' },
    trapPort: { kind: 'host', value: undefined, shown: 'none',
        doc: 'The I/O port whose `out` is the host\'s call.' },
    worker: { kind: 'host', value: /** @type {boolean | 'here' | undefined} */ (undefined),
        shown: 'on where `Worker` exists, unless `feed` is `\'slice\'`',
        doc: 'Emit and compile in translation workers; `false` translates on the calling'
            + ' thread. `\'here\'`: the translator by the Rust a worker has, on this thread, for'
            + ' tests in Node (`translator-here.js`).' },
    workerUrl: { kind: 'host', value: undefined, shown: 'beside the runtime',
        doc: 'Where the translator\'s worker is, when a bundler moves it:'
            + ' `translator-rust.worker.js` under `emitRust: \'alone\'`,'
            + ' else `translator.worker.js`.' },
    openAhead: { kind: 'test',
        value: /** @type {(() => Promise<import('./translator.js').WorkerAdapter | null>) | undefined} */ (
            undefined),
        shown: '`ahead.worker.js`',
        doc: 'Opens the worker that compiles functions ahead (`ahead-compiler.js`).' },
    // Translation workers the runtime opens itself, each with a batch of its
    // own out: a loading phase keeps one busy most of the time with work
    // queued behind its batch. 0 with a worker: none opened here, a host's
    // pool lends them (`attachTranslator`).
    translators: { kind: 'host', value: 1,
        doc: 'Workers the runtime opens itself; 0 when a host\'s pool lends them. Each takes'
            + ' 512 KiB of the run\'s memory for its translation tables and one word'
            + ' for progress.' },
    // A translation's working tables lie in the run's memory (`emit/workspace.js`),
    // this thread's and its translation workers'.
    run: { kind: 'host',
        value: /** @type {import('@bottlify/cellar').MemoryHandle | undefined} */ (undefined),
        shown: 'none',
        doc: 'The run\'s memory as this thread opened it (Cellar\'s `MemoryHandle`): this thread'
            + ' and its translation workers each take one range of it for a translation\'s working'
            + ' tables; without it a thread that translates fails.' },
    // Null for a process on one executor (`shared-code.js`).
    sharedCode: { kind: 'host',
        value: /** @type {{ at: number, index: number } | null} */ (null), shown: 'none',
        doc: 'Where the process\'s record of code shared between its executors lies, and which'
            + ' executor this runtime is, when other executors share its page flags.' },
    engine: { kind: 'host', value: undefined, shown: 'none',
        doc: 'The browser\'s wasm engine by name, where a default is its own:'
            + ' `\'JavaScriptCore\'` has shorter regions and relinks'
            + ' none.' },
    codeByBytes: { kind: 'host', value: false,
        doc: 'Whether the engine keeps one compiled code for a module\'s bytes in every worker of'
            + ' the process, as V8 does: a stored module another executor runs is then taken whole'
            + ' and charged in part (`sharedWholeBytes`); else it is cut and charged as if nobody'
            + ' ran it.' },
    doorbell: { kind: 'host', value: undefined, shown: 'none',
        doc: 'The words a translation worker rings after it answers: the count of answers'
            + ' posted and the bell the engine thread sleeps on, its count followed by the'
            + ' count of the waits asleep on it.' },
    // Whether the host made the tables zero itself -- a memory just made, or one
    // it zeroed where they lie: the entry hash is then left as it is at the start,
    // where clearing it made its 12 MiB resident in a memory nothing had touched.
    tablesZeroed: { kind: 'host', value: false,
        doc: 'The host made the tables zero itself (a memory just made, or zeroed where they'
            + ' lie): the entry hash is not cleared at the start, which made all of it'
            + ' resident.' },
    awaited: { kind: 'host', value: undefined, shown: 'none',
        doc: 'Whether another executor waits for this one\'s answer: forming and lookups stop'
            + ' at the next region while it does.' },
    store: { kind: 'host', value: undefined, shown: 'none',
        doc: 'Where translations are kept between runs (the core gives one per bundle in'
            + ' OPFS).' },
    bundleId: { kind: 'host', value: undefined, shown: '`\'unknown\'`',
        doc: 'The namespace of the store\'s records.' },
    cacheVersion: { kind: 'host', value: undefined, shown: 'the translator\'s',
        doc: 'A version above the translator\'s own: every record of another version'
            + ' misses.' },
    feed: { kind: 'host', value: undefined, shown: '`\'frame\'`',
        doc: 'When candidates are formed: once a frame, and at a slice\'s end once the program'
            + ' has run a frame\'s worth with none presented, or after every slice (`\'slice\'`;'
            + ' `createMachine`\'s).' },
    // Their regions leave the table and the entry hash, stay in the store, and
    // are brought back from it as any miss is (`EVICT_HOLD`).
    cacheBytes: { kind: 'host', value: 256 << 20,
        doc: 'The wasm bytes of the modules running regions are in, past which those gone'
            + ' longest without running are let go (0: no ceiling); the core sets a ceiling'
            + ' only where `crossTailCalls` is off, the iOS path below.' },
    // JavaScriptCore reserves room for machine code once, and a function it had none for is
    // interpreted for good, slower than the program's own code by this interpreter.
    codeRoom: { kind: 'host', value: Infinity,
        doc: 'The bytes of machine code the engine has room for, as they are reckoned of the wasm'
            + ' held or let go of and not yet collected (`code_room.rs`). Past 84 % of them code'
            + ' is to be the hotter before it is translated the less is left, 4 times at 92 %, 29'
            + ' at 97, and what does not run is let go the sooner.' },
    // A menu and a level's load reach code the level's frames never run again,
    // and outside the iOS ceiling nothing let it go: a module not entered over this
    // much of the runtime's work is let go to the store (`evictCold`).
    coldMs: { kind: 'host', value: 10_000,
        doc: 'Milliseconds of the runtime\'s own work (its translated instructions, a million a'
            + ' millisecond) with none of a module\'s functions entered (by the host\'s loop or a'
            + ' tail call from another module) before it is let go to the store, brought back'
            + ' from it if asked for again (0: never), then twice as long for each time. A'
            + ' runtime left idle ages nothing.' },
    // A module the bound has no room for lets those gone longest without running
    // go until there is (`take` answers false where there is none).
    charge: { kind: 'host',
        value: /** @type {{ take(bytes: number): boolean, overdraw(bytes: number): void,
            give(bytes: number): void } | null} */ (null),
        shown: 'none',
        doc: 'Where a host bounds what its runtimes hold together: `{ take(bytes),'
            + ' overdraw(bytes), give(bytes) }`. Each module held is taken by its wasm bytes and'
            + ' given back as it is let go; one it has no room for lets those gone longest'
            + ' without running go until there is, and where none is left it is taken past the'
            + ' bound (`overdraw`, which the host counts and says; `overdrawnBytes` in the'
            + ' diagnostics).' },
    // The engine's room for code is all runtimes' of the browser's process.
    codeCount: { kind: 'host',
        value: /** @type {{ take(bytes: number, workMs: number): number,
            give(bytes: number, born: number): void, wanted(): number, used?: () => number }
            | null} */ (null),
        shown: 'none',
        doc: 'Where a host counts what its runtimes had compiled together, for `codeRoom`:'
            + ' `{ take(bytes, workMs), give(bytes, born), wanted() }`. A module is taken'
            + ' as it is made and given back with what that answered as it is collected; `wanted`:'
            + ' how many times as hot as usual code is to be'
            + ' before it is translated. Without it, once.' },
    mapIn: { kind: 'host', value: /** @type {(() => any) | null} */ (null),
        shown: 'none',
        doc: 'The interpreter\'s module over the runtime\'s memory, asked for at the first entry:'
            + ' the entry map is its own there (`entries.rs`). Without it, or with no run\'s'
            + ' memory, the map is JavaScript\'s.' },
    // The keeping's code is one whatever runtimes run it: paid once, by it.
    sharedCharge: { kind: 'host',
        value: /** @type {{ take(bytes: number): boolean, give(bytes: number): void } | null} */
            (null),
        shown: 'none',
        doc: 'What the modules kept for the runtimes sharing a store (`sharedModuleBytes`) are'
            + ' taken from, by the first runtime of the thread to keep one: `{ take(bytes),'
            + ' give(bytes) }`, as `charge`. A kept module is paid for there and by no runtime'
            + ' running it; one it has no room for lets the kept used longest ago go until it'
            + ' fits, and is not kept where none is left.' },
    onLoss: { kind: 'host', value: /** @type {((detail: string) => void) | null} */ (null),
        shown: 'none',
        doc: 'Told once of code the runtime leaves to the interpreter for a fault of its own: a'
            + ' region its own record forms otherwise.' },
    // The engine keeps a module's compiled code until a full collection finds
    // it unreachable, which a thread with a small heap may not run for minutes.
    letGo: { kind: 'host', value: /** @type {((bytes: number) => void) | null} */ (null),
        shown: 'none',
        doc: 'Told the wasm bytes of each module the runtime lets go (no running region in'
            + ' it any more: replaced, evicted or written over), so a host can ask its engine'
            + ' to collect the compiled code it no longer reaches.' },
    sharedModuleBytes: { kind: 'host', value: 256 << 20,
        doc: 'The wasm bytes of compiled batch modules kept for every runtime handed the same'
            + ' `store` (`shared-modules.js`): a process the run starts again instantiates what'
            + ' an earlier one compiled, its lazily compiled and tiered-up code with it (0: none'
            + ' kept). The store\'s own `hold`, where it has one, keeps each such module alive'
            + ' for runtimes in other threads too. A store made for one runtime (`alone: true`,'
            + ' as a process or an executor in a worker of its own is handed) is kept beside'
            + ' only from the second runtime handed it on; `hold` is called all the same.' },
    // HACK until iOS ships https://github.com/WebKit/WebKit/pull/76671:
    // false keeps every tail call inside its own instance, a transfer to a
    // region of another module leaving for this loop, which enters it. iOS
    // 27's JavaScriptCore faults on a tail call into another instance
    // (WebKit bug 325447) and runs those inside one. A guest call stays a wasm
    // call into the other instance (`addGuestCall`), which `dispatch` would take
    // away (`withoutFaultingTailCalls` in core's tail-calls.js, applied where asked).
    crossTailCalls: { kind: 'host', value: true,
        doc: 'HACK until iOS ships [WebKit PR #76671](https://github.com/WebKit/WebKit/pull/76671):'
            + ' `false` keeps every tail call inside its own instance, as iOS 27, which kills the'
            + ' page on a tail call into another instance ([WebKit bug'
            + ' 325447](https://bugs.webkit.org/show_bug.cgi?id=325447)), is given it.' },
    // Each module is placed in a range of the table, and a transfer to a
    // function of the same module is a direct tail call, the table's
    // indirect one only another module's (false: every transfer through
    // the table). Off unless asked: the benchmarks gain at most a few per
    // cent from it, and in the games `callTargets` names one still ran at
    // 57 % of the frame rate it had with neither when this one alone was on.
    dispatch: { kind: 'host', value: false,
        doc: 'Each module placed in a range of the table, a transfer inside it a direct tail'
            + ' call.' },
    // With `callReturn`, how many wasm calls may wait at once, each the
    // frames of a region function on the host's stack; a deeper call
    // leaves for this loop (`callAndReturn` in emit/integer.js). A host
    // whose worker stack holds fewer of them is given fewer (HACK until iOS
    // ships https://github.com/WebKit/WebKit/pull/76671, with
    // `crossTailCalls`: `withoutFaultingTailCalls` in core's tail-calls.js).
    callDepth: { kind: 'host', value: CallStack.LIMIT,
        doc: 'With `callReturn`, the calls made as wasm calls that may wait at once. Unset, the'
            + ' engine measures its own thread\'s native stack at start (a probe recursion shaped'
            + ' like a region\'s call, once per thread) and takes what it holds with a margin,'
            + ' 256 at most; a depth named here is used as given. A call past it goes through'
            + ' the dispatcher. Translated code reads it from the thread\'s state, so a'
            + ' translation is the same on every thread. (`withoutFaultingTailCalls` names 64'
            + ' where it is asked for.)' },

    // --- Debugging ---
    // Test-only: a run with the translator off, so the whole program is
    // the interpreter tier's and the corpus can judge it alone.
    translate: { kind: 'debug', value: true,
        doc: '`false` interprets everything: the reference a translated run is compared'
            + ' with.' },
    leaveOut: { kind: 'debug', value: undefined, shown: '`[]`',
        doc: 'Instruction classes (`\'x87\'`, `\'mmx\'`, `\'sse\'`) left to the'
            + ' interpreter.' },
    interpretRange: { kind: 'debug', value: /** @type {[number, number] | null} */ (null),
        shown: 'none', doc: '`[from, to)`: addresses left to the interpreter.' },
    wasmInterpreter: { kind: 'debug', value: undefined, shown: '`true`',
        doc: '`false` runs what is not translated on the interpreter in JavaScript, the reference'
            + ' the wasm one is tested against (the core\'s host).' },
    // Everything the translator relaxes for speed kept exact instead: off, what
    // the cheapest code leaves there; on, what the instruction model leaves.
    // Off, as games run: the tests and the hardware corpus turn it on.
    precise: { kind: 'debug', value: false,
        doc: 'x87 exception flags, signalling NaNs, underflow, C1 and the flags an instruction'
            + ' leaves undefined kept as the processor keeps them; the conformance tests and the'
            + ' hardware corpus turn it on.' },
    // On an arm64 host x86's sign took a compare and a branch after every
    // operation, and programs do not read a NaN's sign.
    exactNaN: { kind: 'debug', value: false,
        doc: 'Every NaN a float operation makes carries x86\'s sign, not the host\'s.' },
    flatSpace: { kind: 'debug', value: true,
        doc: 'A process\'s memory asked for as one run, which its translated code addresses with'
            + ' no table read; the frame table where none is had, and in a region that keeps'
            + ' missing the run. `false` keeps every process to the table; `true`, named, has the'
            + ' run on JavaScriptCore too.' },
    pagesAtTouch: { kind: 'debug', value: false,
        doc: 'What a program commits for itself (`VirtualAlloc`, a heap\'s large block) takes each'
            + ' page as it is first touched, as Windows has it, where its memory is read by the'
            + ' frame table (`flatSpace: false`, or JavaScriptCore) and there is a page file. Not'
            + ' ready: a disk that takes less than it promised leaves such a page with none to'
            + ' come.' },
    // Left unset, a read is compared with the run's ends (one branch for a shift, a load and
    // a branch) until the program first touches a closed page where it is
    // tested -- the interpreter, a store -- and tested from then on
    // (`readsFaulted`): a program that never goes near one pays nothing.
    checkReads: { kind: 'debug', value: /** @type {boolean | undefined} */ (undefined),
        shown: 'unset',
        doc: '`true` tests every read\'s pages from the start, `false` never closes a page;'
            + ' unset, a read is compared with the ends of the run, or its frame looked up, until'
            + ' the program first faults on a closed page, and its page tested from then on.' },
    // Long mode always tests it (`prepareAddress` in emit/simd.js).
    alignedVectors: { kind: 'debug', value: false,
        doc: '`true` has 32-bit code fault, as a processor does, where the 16-byte operand of an'
            + ' SSE instruction other than an unaligned move lies off its boundary.' },
    // A stack holds no code unless a program runs code there; the runtime
    // switches it off for good once translated code lies on one (`noteStack`).
    looseStacks: { kind: 'debug', value: true,
        doc: '`false` tests the pages of every store through `esp`.' },
    leafCalls: { kind: 'debug', value: true,
        doc: '`false` forms no leaf callee into its caller.' },
    // A region formed where others hold its code goes to them (`translated-once.js`).
    translateOnce: { kind: 'debug', value: true,
        doc: '`false` forms a region whole wherever other regions hold its code, rather than'
            + ' stopping where they have an entry outside the loops left once it stops at code'
            + ' that never ran.' },
    // A bytecode interpreter's loop was formed again for each case and each return into one.
    switchOnce: { kind: 'debug', value: true,
        doc: '`false` forms the loop round a switch again at each way into it, though little of'
            + ' it fits a region.' },
    // What no store holds formed where it is emitted (`first-batch.js`).
    formsApart: { kind: 'debug', value: true,
        doc: '`false` forms every new region on the engine\'s thread, rather than on the'
            + ' translator that emits it.' },
    // `helpers.js`, `emit/crt.js`; a list of entries: those alone (a test's).
    helpers: { kind: 'debug', value: true,
        doc: '`false` makes every call to a compiler\'s or C runtime\'s function the dictionary'
            + ' knows as it is, rather than as what it does (`memcpy` as one'
            + ' `memory.copy`).' },
    // An engine's own in place of a runtime's (`routineHelper`).
    helpersAlso: { kind: 'debug',
        value: /** @type {readonly import('../helper-list.js').KnownRoutine[] | undefined} */ (
            undefined),
        shown: 'none',
        doc: 'Routines told by their whole code, each a name, an operation and its bytes, and'
            + ' formed as that operation beside the dictionary: Bottlify\'s own C runtime'
            + ' routines, which the app hands it.' },
    // Ever, and not within a while: a region that misses once a frame does so for good.
    tableAfter: { kind: 'debug', value: 8,
        doc: 'Accesses off the space\'s one run a flat region leaves for, before it is formed'
            + ' again reading the frame table (0: never).' },
    // A window of `enteredMs` at 430 million instructions a second.
    tableWait: { kind: 'debug', value: 2 ** 33,
        doc: 'Instructions of translated code after which a running region that went to the frame'
            + ' table is tried flat again, if a frame came home to the run since; four times as'
            + ' many after each time it went back (0: it stays).' },
    formDepth: { kind: 'debug', value: FORM_DEPTH,
        doc: 'Levels of callees formed in that may keep direct calls of their own (0: leaves'
            + ' alone); 2 and 3 measured slower.' },
    // An entry that is a function doing nothing -- a `ret`, after a thunk's
    // jumps (`emptyCode` in region.js) -- marked in the entry hash
    // (`finishModule` in emit/region.js).
    emptyCalls: { kind: 'debug', value: true,
        doc: '`false` enters a function that does nothing rather than returning from it in'
            + ' the transfer.' },
    // One switch for what of the runtime is wasm already (roadmap/cork-rust.md): off until a game
    // says it is as good.
    wasmRuntime: { kind: 'debug', value: true,
        doc: 'The rounds of a slice made in the interpreter\'s wasm module: a region entered, and'
            + ' what it retired counted, and code without one interpreted. `false` makes them in'
            + ' JavaScript, their reference.' },
    // From JavaScript a quadword is a bigint, and in Chrome a number past 30 bits an object too:
    // four at every entry (`addDoorstep` in emit/helpers.js).
    doorstep: { kind: 'debug', value: true,
        doc: '`false` hands a region its registers from JavaScript rather than by a wasm function'
            + ' that reads them.' },
    // Where the entry in the target's first slot is the one the transfer would
    // take at its first look, the transfer's hashing, probe and checks are not
    // run (`addGuestCall` in emit/calls.js).
    // Far Cry in Chromium ran 4-6% more instructions a second with it, cold
    // and warm, once the regions it forms again were formed under the credit
    // (`holdMs`); formed in one call they had frozen frames, and with
    // `dispatch` beside it a game had lost half its frame rate
    // (roadmap/negative-results.md).
    callTargets: { kind: 'debug', value: true,
        doc: '`false` samples no indirect call and forms no predicted callee in.' },
    // A block testing precision control once rather than every operation
    // rounding by it; a region seen under both tests at every such operation.
    wideFirst: { kind: 'debug', value: true,
        doc: '`false` tests the precision control at every x87 rounding operation.' },
    // `Singles` in emit/x87.js: the 24-bit result in one operation, where
    // rounding a double's took four after it. A region whose results keep
    // leaving the float's range is translated again rounding them.
    floatSingles: { kind: 'debug', value: true,
        doc: '`false` rounds every single-precision x87 result from a double.' },
    // A region whose test fails `checkedAfter` times is translated again with
    // no test and the checks inside.
    x87Shapes: { kind: 'debug', value: true,
        doc: '`false` checks every x87 register access rather than the stack\'s shape once at'
            + ' an entry.' },
    // Only in a memory the host sized for it (cork's own layout); such a run
    // keeps no store.
    blockProfile: { kind: 'debug', value: false,
        doc: 'Execution counts per block, with `mechanisms` (how calls, returns and jumps'
            + ' went) and `forms` (each instruction form\'s executions and wasm bytes); a run'
            + ' with it keeps no translation store.' },
    firstCallBytes: { kind: 'test', value: FIRST_CALL_BYTES,
        doc: 'The wasm body from which on a new region waits for a translator to compile it,'
            + ' rather than its first call on the engine\'s thread; the rest of its batch'
            + ' does not wait. `Infinity`, as on JavaScriptCore: the engine compiles nothing at'
            + ' a first call, and no function is compiled ahead.' },
    enteredMs: { kind: 'debug', value: 20_000,
        doc: 'Milliseconds a window: in which of the last seven a held region was entered is'
            + ' known, so a relink has the functions of those that run compiled ahead, and'
            + ' `entered` in the diagnostics says what of the held code was last entered how many'
            + ' windows ago, and how many entries came back after how many without one (0: only'
            + ' whether a region ever was).' },
    copyCauses: { kind: 'debug', value: false,
        doc: '`copies` in the diagnostics: the guest code live regions hold more than once, by'
            + ' what brought each copy. Every region is formed again for it, seconds of a game\'s'
            + ' run each time the diagnostics are asked.' },
    heldDigests: { kind: 'debug', value: false,
        doc: '`heldDigests` in the diagnostics: every held module and region by a digest, with its'
            + ' wasm bytes, by which a run\'s report says what several executors hold.' },
    regionRows: { kind: 'debug', value: false,
        doc: '`regionRows` in the diagnostics: every live region, what it holds and what forming it'
            + ' was told, so the regions of two executors can be compared. Megabytes for a game.' },
    madeLog: { kind: 'debug', value: /** @type {boolean | 'rows'} */ (false),
        doc: '`madeLog` in the diagnostics: the regions published, by the minute and by why each'
            + ' was, how many were published and moved how many times, the twenty addresses met'
            + ' most often, and the modules and wasm bytes made and dead, by what the regions died'
            + ' of (`made-log.js`). `"rows"`: each region made here with its time as well,'
            + ' and what was interpreted from where, megabytes for a game.' },
    // So a profile holds a steady state and not the load.
    blockProfileFrom: { kind: 'debug', value: 0,
        doc: 'With `blockProfile`: seconds after the runtime is made at which the counts start'
            + ' over.' },
    // Off, as a shipped build runs, the clock is read only where the translator
    // needs it (a batch that never comes back is freed after a time).
    timings: { kind: 'debug', value: false,
        doc: 'The translator\'s phases timed: forming, lookups, emitting, encoding, storing,'
            + ' instantiating and publishing, and the record of long holds.' },
    // What tells two runs' keys apart.
    traceStore: { kind: 'debug', value: false,
        doc: 'Translation store keys put, missed and hit, as `entry:hash:top`.' },
    checkTransfers: { kind: 'debug', value: false,
        doc: 'Check direct transfers against the entry hash, live regions and code pages.'
            + ' `transferChecks` reports counts and the first eight mismatches per executor.' },
    // Translated code a write left standing, formed again when it is asked for.
    checkStale: { kind: 'debug', value: false,
        doc: 'Regions still published whose bytes no longer form as they did'
            + ' (`staleRegions`).' },
    watchWrites: { kind: 'debug', value: undefined,
        doc: 'Array of guest `{address, length}` ranges. `writeWatch.ranges` gives the count and'
            + ' first and last 64 stores per range with the writer and bytes before and after.'
            + ' Watched stores step through the interpreter.' },
    countTransfers: { kind: 'debug', value: false,
        doc: 'Transfers between regions through the hash; `transfers` in the diagnostics only'
            + ' with it.' },

    // --- For tests ---
    translateFirst: { kind: 'test', value: false,
        doc: 'Code is translated before one instruction of it is interpreted, on the calling thread'
            + ' and however slow, with no store: a short program judges the translator. Its reads'
            + ' are tested from the start, a game\'s from its first fault on: `checkReads: null`'
            + ' has that, and `false`, none ever tested, is no game\'s. What the translator'
            + ' refuses is interpreted an instruction at a time, `interpretedFirst` in the'
            + ' diagnostics by why. All a region reaches is in it, not only what ran.' },
    emitRust: { kind: 'test',
        value: /** @type {boolean | 'counted' | 'layers' | 'alone'} */ (false),
        doc: 'The emitter in Rust asked first for each region a translation worker emits,'
            + ' the JavaScript taking what it leaves: the same modules (`emitters` in the'
            + ' diagnostics). Each worker takes 1 MiB of the run\'s memory for it, and up to'
            + ' 8 once a region needs them. `\'counted\'`: the JavaScript alone, counted'
            + ' as with it;'
            + ' `\'layers\'`: what the regions left need counted too, which makes garbage;'
            + ' `\'alone\'`: neither the workers nor the threads that run the program load an'
            + ' emitter in JavaScript (`index-rust.js`), which is what `@bottlify/core` asks for in'
            + ' a page\'s run (decision A366); what waits for a'
            + ' translator is interpreted meanwhile, and what the Rust has no code for is a loss'
            + ' and the interpreter\'s, as is all of it where no translator can be opened.' },
    checkEmitter: { kind: 'test', value: false,
        doc: 'With `emitRust: \'alone\'`, each batch is made by the JavaScript too, of the same'
            + ' request and memory, and where the two differ is a loss and in the diagnostics'
            + ' (`emitterChecked`); what the Rust made runs.' },
    interpretedBy: { kind: 'test', value: /** @type {number | false} */ (false),
        doc: 'What is interpreted is counted by where a stretch begins and why it was not'
            + ' translated (`metCode` of the diagnostics), and the regions are timed'
            + ' (`regionPace`), from so many milliseconds after the executor was made on. An'
            + ' address past 4 GiB is told by its low half.' },
    // A call out of a region a wasm call, and the region going on after the
    // `ret` that comes back to it, rather than a transfer through the entry
    // hash each way (`callAndReturn` in emit/integer.js).
    callReturn: { kind: 'test', value: true,
        doc: '`false` makes every call and return out of a region a transfer through the'
            + ' entry hash: the reference the JavaScript emitter\'s calls are held to. Refused'
            + ' with `emitRust: \'alone\'`, and by Bottlify, which never runs so.' },
    hotThreshold: { kind: 'test', value: undefined, shown: '64 (`createMachine`: 50)',
        doc: 'Jumps to a target before it is a candidate. Past 128, which a count of a byte'
            + ' still tells, one jump in 2, 4 or more is counted and stands for them all. From 64'
            + ' on a start is waited for in one more slice: what was over within one is not worth'
            + ' translating.' },
    moduleBytes: { kind: 'test', value: 16 << 10, shown: '16 KiB',
        doc: 'What the process keeps for a wasm module beside its bytes. Regions are cut out of'
            + ' a stored batch until the cuts, each with this, have cost its wasm; then the'
            + ' batch is taken whole.' },
    cutStored: { kind: 'test', value: true,
        doc: 'Regions are cut out of a stored batch while that is less than the batch; `false`'
            + ' takes each batch whole.' },
    sharedWholeBytes: { kind: 'test', value: 10 << 20, shown: '10 MiB',
        doc: 'The largest stored module taken whole for a few of its regions because another'
            + ' executor of the process runs it so: the code is then one for both, where regions'
            + ' cut out of it are a copy. Its bytes are walked again on the thread that takes it,'
            + ' some 0.5 ms a megabyte; a larger one is cut as if nobody ran it, and 0 cuts all.' },
    sharedModulePart: { kind: 'test', value: 3,
        doc: 'An executor running a stored module whole that another pays for is charged this'
            + ' part of it (a third): its instance and the records of its regions.' },
    warmCode: { kind: 'test', value: true,
        doc: 'The hot counts are halved by what is interpreted, 2^26 of it unless `hotDecay` says,'
            + ' and by 64 times as many retired: code a program comes to a few times a frame is'
            + ' translated, for the memory it takes. Without it by what is retired.' },
    hotDecay: { kind: 'test', value: 2 ** 26, shown: '2^26',
        doc: 'Instructions a host interprets, or without `warmCode` retires, between two halvings'
            + ' of every hot count, which makes a count a rate (0: counts only grow).' },
    // A stub reached through such exits alone is no jump of the interpreter's, which counts it
    // in no other way.
    missThreshold: { kind: 'test', value: 256,
        doc: 'Untranslated exits to one address before it is a candidate.' },
    maxQueued: { kind: 'test', value: 8192,
        doc: 'Candidates waiting; past it the coldest is dropped.' },
    batchRegions: { kind: 'test', value: 32, doc: 'Regions per wasm module.' },
    maxBatchRegions: { kind: 'test', value: 256,
        doc: 'The most regions a deep queue\'s batch takes.' },
    gatherMs: { kind: 'test', value: 16,
        doc: 'Milliseconds from a translator\'s batch of new code to the next, for more to come'
            + ' into it; a full one goes at once (0, or no `holdMs`: none waits).' },
    // The engine thread's time the translator's work may take at a stretch
    // (and `HOLD_SHARE` of its time over a while, `forming.js`), where a worker
    // is wanted: a batch goes on forming in the calls after, the store's hits
    // are compiled off the thread, their compiles started and they and a
    // worker's answers published a share's worth a call, and a call that finds
    // the share spent does nothing until it has come back. A program reaching
    // code it had not run held the thread for batches formed whole, a tenth of
    // a second at a time in the runs measured -- frames the guest did not run,
    // its sound late -- where the translation is the one to wait.
    holdMs: { kind: 'test', value: 4,
        doc: 'The engine thread\'s time the translator\'s work may take at a stretch where a'
            + ' worker is wanted (0: a batch formed and published whole in one call).' },
    // On time the engine thread was free to hear its answer.
    inFlightMs: { kind: 'test', value: 10_000,
        doc: 'How long a worker may go without reporting progress before its batch is given up.' },
    // Two executors running one thread met its new code together and each made a module of
    // it: in node, two executors with workers made 18 % less with marks held 1000 ms (none less
    // with 300: a batch's round trip is longer), the run no slower.
    formingMarkMs: { kind: 'test', value: 1000,
        doc: 'How long another executor\'s mark that it forms a region holds: a miss at it'
            + ' waits for that executor\'s record, interpreted (0: each forms what it misses).' },
    // A mixer patching a voice in as a sound starts writes its code a few times
    // a second for as long as the program runs, and a page left for good after
    // its eighth sound ran interpreted from then on. The interpreter runs MMX
    // code hundreds of times slower than its translation, so a page is left
    // only when it is rewritten about as fast as it can be translated again:
    // eighty times a second.
    volatileAfter: { kind: 'test', value: 8,
        doc: 'Writes dropping a page\'s code within `volatileWindowMs` of each other before'
            + ' the page is left to the interpreter.' },
    volatileWindowMs: { kind: 'test', value: 100,
        doc: 'The window those writes are counted in.' },
    volatileHoldMs: { kind: 'test', value: 2000,
        doc: 'How long a page is left to the interpreter, twice as long each time it is left'
            + ' again.' },
    maxRegionBlocks: { kind: 'test', value: REGION_BLOCKS, doc: 'Blocks of the largest region.' },
    // Its blocks are `formRegion`'s own bound.
    leafBytes: { kind: 'test', value: LEAF_BYTES, doc: 'Bytes of a leaf callee formed in.' },
    // `coldBranch` in region.js: a small function with a far error path is
    // formed in as a leaf.
    coldReach: { kind: 'test', value: COLD_REACH,
        doc: 'Bytes a callee\'s conditional branch may reach and still be followed; a farther'
            + ' one is a way out to cold code, not part of the callee (0: every branch'
            + ' followed).' },
    // Short at first: a call's first callees are the few seen by then, and until the rest came
    // in a loop of virtual calls ran at half its speed.
    reformWait: { kind: 'test', value: 2 ** 24, shown: '2^24',
        doc: 'Translated instructions from a region\'s publication to its one forming again for'
            + ' its calls, those due meanwhile formed in together (0: each as it is due, however'
            + ' often).' },
    // `PREDICT_AFTER` in relink.js.
    predictAfter: { kind: 'test', value: 48,
        doc: 'Samples of an indirect call before its callees are looked at.' },
    // At a few hundred readings a second, 64 was a fifth of a second: a site
    // taking one call in a hundred gathered ten samples in it and never came due.
    callWindow: { kind: 'test', value: 1024,
        doc: 'The readings an indirect call\'s samples are kept for.' },
    // A tail call into another module costs more the more modules there are,
    // but the engine thread instantiates each one whole -- 4096 regions of a
    // real title held it for 160 ms, 512 for 23 -- and a stall that long is a
    // frame lost and a sound mixer late.
    // Sixteen batches as a game's load has them: Doom 3's 910 held 9 941 regions, eleven each.
    // By modules, one region formed again or given back weighed as much as a batch.
    relinkAfter: { kind: 'test', value: 160,
        doc: 'Regions published before the running ones are gathered into large modules (0:'
            + ' never); not one the run had let go of and its store gave back.' },
    // Gathering emits and compiles every region again: 71 % more work over the first
    // 215 million instructions of a program of 453 regions, for the same cost of an
    // instruction once settled. So only once the program has stopped reaching new code.
    relinkQuiet: { kind: 'test', value: 2 ** 30, shown: '2^30',
        doc: 'Instructions of translated code since the last batch module before the running'
            + ' regions are gathered.' },
    relinkWait: { kind: 'test', value: 2 ** 32, shown: '2^32',
        doc: 'Instructions of translated code a relink that has enough waits for such a quiet;'
            + ' then it begins without one.' },
    // A region formed again, or that gave way to a larger one, leaves its function in the module,
    // and its machine code with it: some 15 % of what a run held.
    deadShare: { kind: 'test', value: 0.25,
        doc: 'The share of a gathered module\'s functions no region has any more from which on its'
            + ' other regions are gathered anew without them, the program quiet (0: never).' },
    // A module goes whole, and a relink's holds dozens of regions: of Doom 3's 31 MB 13 lay cold in
    // modules one region of which still ran, and at 0.75 a quarter less was held. Off: that is one
    // level with the player standing, and an earlier form of it had Crysis take twice as long to
    // load a level it came back to (roadmap/trade-offs.md, 2026-12-24 and 2026-12-31).
    coldShare: { kind: 'test', value: 0,
        doc: 'The share of a gathered module\'s code not entered for three windows of `enteredMs`,'
            + ' or in no region any more, from which on what runs of it is gathered anew and the'
            + ' rest let go (0: never). A region that was let go and came back is not cold. 0 until'
            + ' it is measured over a level left and come back to: an earlier form was declined'
            + ' for its cost there ([trade-offs, 2026-12-24](../../roadmap/trade-offs.md)).' },
    relinkRegions: { kind: 'test', value: 512, doc: 'Regions in each gathered module.' },
    // Forty of Doom 3's left no mark in its frames, and hot code in one module of 512 had won
    // nothing over many (`mergeAfter` in negative-results.md).
    relinkLive: { kind: 'test', value: 40,
        doc: 'Regions the program runs in a module a relink builds, and so moved at once.' },
    relinkPauseMs: { kind: 'test', value: 1000,
        doc: 'Milliseconds between two such modules let in, where a worker translates.' },
    // A module is held or let go whole (`cacheBytes`), and one hot region in a
    // module of cold ones held them all.
    relinkCold: { kind: 'test', value: 128,
        doc: 'Regions in each module a relink builds of those no entry reached lately.' },
    // Regions made ahead of a call that never came were moved from module to module by each
    // relink: a third of the wasm CoD4 held in a fight, a tenth of Doom 3's.
    knownHeld: { kind: 'test', value: 1 << 20,
        doc: 'Bytes of the program\'s code, some 20 of wasm each, translated from the last run\'s'
            + ' list and held until the program comes to it.' },
    relinkUnrun: { kind: 'test', value: false,
        doc: '`true` has a relink take along regions no entry ever reached; else they are let go'
            + ' to the store, which gives them back if one is asked for.' },
    summaries: { kind: 'test', value: true,
        doc: 'A stored region is taken by its record\'s summary, without forming it'
            + ' (`summary.js`); false: formed as its record says, then compared.' },
    // A relink's cost against the direct tail calls it buys; never without a
    // worker.
    mergeAfter: { kind: 'test', value: 1 << 16,
        doc: 'Transfers between two modules before they are merged on the translation worker'
            + ' (0: never).' },
    absorb: { kind: 'test', value: true,
        doc: 'A region with every entry of a running one takes them, and that one goes.' },
    checkedAfter: { kind: 'test', value: 4,
        doc: 'Failed x87 shape tests before a region is formed again without one.' },
    hashSlots: { kind: 'test', value: undefined, shown: '2^20',
        doc: 'Slots of the entry hash (12 bytes each); the core gives a process 2^19 in'
            + ' a bottle of 1 GiB and more, 2^18 in a smaller one (`entrySlotsOf`).' },
    yieldChunk: { kind: 'test', value: undefined, shown: '2^24',
        doc: '`createMachine` alone (cork\'s machine for its tests): the instructions translated'
            + ' code runs at a time.' },
    lowBlock: { kind: 'test', value: undefined, shown: '`true`',
        doc: 'The core\'s host: over a space whose code block is past 4 GiB, the block'
            + ' below it translated by a runtime of its own (`twoBlockRuntime`); false leaves'
            + ' its code to the interpreter tier.' },
    sliceMs: { kind: 'test', value: undefined, shown: '8',
        doc: 'How long an interpreting slice may take.' },
    clock: { kind: 'test', value: /** @type {'host' | 'virtual' | undefined} */ (undefined),
        shown: '`host`',
        doc: 'The clock the cork host and the translator decide by. `virtual`: the'
            + ' instructions the guest retired, a million a millisecond, for a slice\'s length,'
            + ' the time-stamp counter and a page\'s rewrites, the translation done on the'
            + ' engine thread. The same program then translates and runs the same code on any'
            + ' machine however busy it is; the time it took is the machine\'s alone. For'
            + ' stands, not the product.' },
};

/**
 * Each key's value, typed as its entry has it.
 * @template {Record<string, { value: unknown }>} T
 * @param {T} table
 * @returns {{ [K in keyof T]: T[K]['value'] }}
 */
function valuesOf(table){
    return /** @type {any} */ (Object.fromEntries(Object.entries(table)
        .map(([name, { value }])=>[name, value])));
}

/** The defaults, made once: a runtime takes a copy of them under its host's keys. */
export const DEFAULTS = valuesOf(SETTINGS);

/**
 * The defaults that are an engine's own (`engine`). JavaScriptCore compiles a wasm function whole,
 * some 7 bytes of the tab a byte of it once it runs, holds what a better compile replaced till
 * every thread collects, and past 1,536 MB of the tab throws all compiled JavaScript away each
 * 30 s. So regions are short, and no relink has functions compiled anew. Doom 3, WebKitGTK 2.52.6,
 * 512 MB: over that mark at 5 to 7 looks of nine with 32 blocks, at one with 16, the frames alike;
 * in 600 s with relinks and without 122 and 121 MB of dead code against 83 and 84, 6929 and 6838
 * frames against 7639 and 9058, the tab no smaller, 61 and 101 modules held against 657 and 675.
 */
/* It interprets a function until it is hot: 800 of a translator's first called took 4.2 ms and 3.8
 * the second time (WebKitGTK 2.52.6), where V8 compiled them in 193 (node 24).
 */
/* On ARM64 it takes 336 MB of machine code at the most, all of a process's. Our JavaScript had 35
 * of them in Doom 3 and some 45 in The Sims 2; the rest is wasm's (`roadmap/jsc-made.md`).
 */
/** @type {Record<string, { maxRegionBlocks?: number, relinkAfter?: number,
 *     firstCallBytes?: number, codeRoom?: number }>} */
const BY_ENGINE = { JavaScriptCore: { maxRegionBlocks: 16, relinkAfter: 0,
    firstCallBytes: Infinity, codeRoom: 288 << 20 } };

/** What only the emitter in JavaScript does, or the thread that runs the program with it: by
 * setting, the values that ask for it.
 * @type {Record<string, (value: any) => boolean>} */
const BY_JAVASCRIPT = { callReturn: value=>value === false, formsApart: value=>value === false,
    blockProfile: value=>value === true, leaveOut: value=>value?.length > 0,
    interpretRange: value=>Boolean(value), traceStore: value=>value === true };

/** A run by the Rust alone is refused what it has nobody for: with no region formed all of it was
 * interpreted, and nothing said so. @param {Record<string, any>} settings */
export function refuseWithoutJavaScript(settings){
    if (settings.emitRust !== 'alone')
    {
        return;
    }
    for (const name in BY_JAVASCRIPT)
    {
        if (BY_JAVASCRIPT[name](settings[name]))
        {
            throw new Error(`cork: ${name}: ${settings[name]} is the JavaScript emitter's, which`
                + ' emitRust: \'alone\' runs without');
        }
    }
}

/** @param {import('../../../core/src/layers/cpu/engine.js').EngineConfig} config */
export function runtimeSettings(config){
    // The native stack this thread has, measured when the run names no depth: a
    // nested call past it is a RangeError, not the guest's fault.
    // A replacement for memcpy would hide the store's instruction.
    return { ...DEFAULTS, ...BY_ENGINE[config.engine ?? ''], ...config,
        ...(config.watchWrites?.length ? { helpers: false, looseStacks: false } : {}),
        ...(config.translateFirst === true
            // A read is untested until the interpreter meets a closed page: here it meets none.
            ? { worker: false, workerUrl: undefined, store: null,
                checkReads: config.checkReads === undefined ? true : config.checkReads } : {}),
        callDepth: config.callDepth ?? measuredCallDepth() };
}
