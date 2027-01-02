/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The executor contract: what an execution engine gives the cpu layer.
 *
 * The layer runs a program on a translator package such as `@bottlify/cork`,
 * loaded at `boot()` by the module URL in the layer's configuration. This
 * file is the whole of what the layer and a translator package agree on: the
 * package implements these names, and the layer's host (`internal/cork-host.js`)
 * composes a runtime with the layer's own contexts, traps and faults.
 * Typedefs, and the contract's version; the layer never imports an engine
 * package.
 *
 * Every field is sized for 32-bit code today and named so that a 64-bit engine
 * implements the same contract with `bits: 64` rather than a second one.
 */

/**
 * The version of this contract. An engine package exports the one it implements as `contract`
 * (and its own release as `version`, which the processor is named after); the layer refuses one
 * that implements another. Raised whenever a name here changes its meaning.
 *
 * 2: `takeWrites`' last argument is the first untested page of a range, not one page's answer;
 * the `rdtsc` import leaves its count in the state page and gives nothing back.
 * 3: `takeWrites` is asked of pages, the first and the last, not of bytes.
 * 4: the interpreter takes no `statics`; `STATE_SPARE_AT` and `STATE_HELD` are the state page's.
 */
export const ENGINE_CONTRACT = 5;

/**
 * Why an engine module cannot run here, or null when it can.
 *
 * @param {{ contract?: unknown, recordFrames?: Partial<RecordFrames> }} engineModule
 * @param {string} url  Where it was loaded from, for the message.
 * @returns {string | null}
 */
export function engineContractProblem(engineModule, url){
    if (engineModule.contract === ENGINE_CONTRACT)
    {
        return typeof engineModule.recordFrames?.inflateRaw === 'function' ? null
            : `cpu: the engine at ${url} has no recordFrames, which the translation store keeps`
                + ' its records by: install the @bottlify/cork version core depends on';
    }
    const theirs = String(engineModule.contract ?? 'none');
    return `cpu: the engine at ${url} implements contract ${theirs}, this core needs`
        + ` ${ENGINE_CONTRACT}: install the @bottlify/cork version core depends on`;
}

/**
 * Where each register lives in the memory a runtime executes over, as byte
 * offsets. Translated code addresses registers by these constants, so the
 * layout is part of every translation's identity (`id`). The engine makes it
 * (cork's `ownLayout`), for the memory it allocates.
 *
 * @typedef {Object} StateLayout
 * @property {32 | 64} bits        The register width.
 * @property {number} ramBase      Wasm address of guest address 0.
 * @property {number} ramSize      The RAM's whole size.
 * @property {number} [space]      Long mode's address space when larger than 4 GiB: a power of
 *     two to 64 GiB, every access through the frame table, a frame's index from the whole address.
 * @property {number} [mmu]  Where the frame table lies, an entry a 64 KiB frame of the space.
 * @property {'i32' | 'i64'} [address]  The memory's address type, Cellar's: 'i64' for a
 *           memory64 past 4 GiB, which every access then reaches with an i64; absent for i32.
 * @property {4 | 8} [entryBytes]  The frame table's entry bytes, Cellar's: 8 with `address`
 *           'i64' (a delta of the whole address); absent for 4.
 * @property {number} [codeBase]  Cork's own, with `space`: the 4 GiB block the process's code
 *     lies in; the translator's instruction addresses are offsets in it.
 * @property {number} [staleSpan]  Cork's own, with `space`: the span the stores into code reached
 *     since the runtime last looked, as two quadwords (the first byte complemented, one past the
 *     last), in place of the tables' 32-bit one.
 * @property {number} [hashShift]  32 less the bits of a slot's number in the entry hash (16, a
 *     hash of 2^16 slots, when absent; 22 at the most): which slot, `slotOf` in cork's
 *     `runtime/entries.js` says.
 * @property {number} regs         8 × i32 (eax ecx edx ebx esp ebp esi edi); 16 × i64 at 64.
 * @property {number} eip
 * @property {number} previousIp
 * @property {number} eflags       The eager word.
 * @property {number} [flagRecord] Cork's own: five i32 (kind, result, op1, op2, carry in) of
 *     the arithmetic record a region leaves instead of folding it into `eflags`; the word
 *     is whole only once `eflagsOf` has folded it. Absent: the word is folded at exit.
 * @property {number} x87          8 × 16 bytes: each register's value as an f64.
 * @property {number} x87Top       u8.
 * @property {number} x87Empty     u8 bitmask, bit i set = register i empty.
 * @property {number} x87Control   u16.
 * @property {number} x87Status    u16.
 * @property {number} [x87Exact]   Cork's own, u8: the physical registers a quadword `fild`
 *     loaded and nothing has written since, each register's quadword in the eight bytes past
 *     its double (`x87 + 16 i + 8`), kept for a quadword `fistp` whichever executor runs it;
 *     absent, no executor keeps one past its own run.
 * @property {number} xmm          8 × 16 bytes.
 * @property {number} mxcsr
 * @property {number} fsBase       The thread block's linear address (32-bit Windows).
 * @property {number} gsBase       The same for 64-bit Windows; -1 when absent.
 * @property {number} counter      u32 retired-instruction word.
 * @property {number} [callProfile] Cork's own: where translated code notes its indirect calls
 *     while the runtime asks -- a flag, a count, and sixteen pairs of the call's address and
 *     its target, the last calls (`callTargets`); absent, no profile.
 * @property {number} [stackLo]  Start of the thread's contiguous readable and writable stack.
 * @property {number} [stackHi]  Exclusive end; both bounds are zero without a proven run.
 * @property {number} [stackSafe]  Where esp may lie from for a window of cork's slack each side.
 * @property {number} [stackRoom]  How far past `stackSafe`; all four from `writeStackBounds`.
 * @property {number} [origin]     Cork's own: i32, the budget the current run started with,
 *     which the retired count is taken from when it leaves for the host.
 * @property {number} [nanFirst]   Cork's own, outside the state block: under `precise`, a NaN
 *     hunt's record (`NanRecord` in cork's emit/x87.js).
 * @property {number} tsc          Cork's own, outside the state block: f64, the count the host
 *     puts there for an `rdtsc` in translated code (`EngineImports`).
 * @property {number} tables       Wasm address of the engine's own tables.
 * @property {number} [pageFlags]  Cork's own: where the page flags lie when not in `tables` --
 *     another executor of a process reads and writes the first's (`executorLayout`).
 * @property {number} [codeRanges] Cork's own: the same for the pages' code granules.
 * @property {number} [used] Cork's own: the same for the bytes its regions set when entered.
 * @property {number} [processors] Cork's own: how many processors `cpuid` says the machine has
 *     -- the process's executors -- where more than one; absent, one.
 * @property {number} [processor]  Cork's own: which of them this layout's executor is, the
 *     initial APIC id `cpuid` gives code running there.
 * @property {number} [interrupt]  Cork's own, outside the state block, where the process has
 *     several executors: an i32 another executor stores when it needs this one's answer --
 *     not zero, every back edge of this one's translated code leaves as on a spent budget.
 * @property {number} [apic]  Cork's own, beside `interrupt`: an i32 holding the processor this
 *     executor is to the code it runs, where `cpuid`'s leaf 1 answers it (EBX[31:24]); a
 *     translation made for every executor reads it there.
 * @property {number} [lockWord]  Cork's own, where the process has several executors: an i32
 *     in the first executor's page, the same address for every executor, held around a locked
 *     access no host atomic spans (across two aligned quadwords, `cmpxchg16b`).
 * @property {boolean} [shared]  Cork's own: the process's shared layout (`sharedLayout`), whose
 *     state fields and tables are offsets from bases each instance is given.
 * @property {number} [place]  Cork's own: where the process's own range begins (`ownLayout`'s
 *     `stateAt`), its state and tables in it; absent where the layout names no such range.
 * @property {boolean} [placed]  Cork's own: a layout translations are made for whose process's
 *     range lies at `place` from where it really is (`placedLayout`): its addresses are moved
 *     there as a translation is loaded.
 * @property {number} [runBase]  Cork's own: how far past its address each frame of a 32-bit
 *     space's one run lies (`inRun`), for code that reads no frame table.
 * @property {number} [runSize]  Cork's own: the guest's bytes that run holds, from address 0.
 * @property {number} [runTop]  Cork's own: where an executor's word lies that says how far of
 *     them the memory reaches now (`runReach`).
 * @property {string} id           A hash of every field above.
 */

/** @typedef {(why: 'stackCode' | 'stackFar' | 'stackLeft', said: string) => void} CheckStackStores
 *  `said`: the reason in words, for the diagnostics. */

/**
 * What the layer hands an engine factory.
 *
 * @typedef {Object} EngineEnv
 * @property {() => WriteWatch} [writeWatch]  Shared by the process's executors.
 * @property {CheckStackStores} [onStackChecks]  Notify the image once, before the
 *     low block retires its own unchecked stack translations.
 * @property {(live: number, slots: number) => void} [onHashFull]  Told once, as the first entry
 *     finds no room in the hash (`hashSlots`).
 * @property {() => void} [onFramesMapped]  Told as the executor's code reads the frame table
 *     from then on, whichever executor of the process found that it has to.
 * @property {(why: string) => void} [onNoTables]  Told once that the run had no page for the tables
 *     of a translation made on this thread: such code is interpreted until there is one.
 * @property {(look: () => boolean) => boolean} [settled]  Runs a look at the frame table with no
 *     frame of the space moving meanwhile, and answers what it found.
 * @property {(words: Uint32Array, from: number, to: number) => void} [onPublished]  Told the
 *     block starts of a region that has entries from now on, each before its label, in
 *     `words` from `from` to `to`, lent for the call. The host counts them anew:
 *     they are met interpreted again only at another x87 top or once the region is gone, and a
 *     count that stood at its most told of neither.
 * @property {WebAssembly.Memory} memory  The layer's memory.
 * @property {StateLayout} layout
 * @property {StateLayout} [sharedLayout]  Cork's own: the process's shared layout
 *     (`sharedLayout`), translations are made for where it has several executors -- the same
 *     bytes on all of them, each instance given this executor's bases.
 * @property {EngineConfig} config
 * @property {(address: number) => number} read   One byte of guest memory.
 * @property {EngineImports} imports
 * @property {() => number} [now]  Cork's own: the clock, in milliseconds, a page's rewrites
 *     are timed by (`volatileWindowMs`, `volatileHoldMs`): the host's by default. A host whose
 *     program has a clock of its own (cork's machine, a host on `clock: 'virtual'`: the
 *     instructions it retired) passes that, so what is translated follows the program and not
 *     how busy the machine is. The engine thread's own time a worker's batches may take
 *     (`holdMs`) is the machine's whatever this is.
 * @property {{ simd: boolean, tailCalls: boolean, sharedMemory: boolean,
 *     defaultNaNNegative: boolean, armHost?: boolean }} [features]  Cork's own: the host
 *     features its translator makes code for, in place of the ones it finds here -- a test's
 *     run of what an arm64 host's translator makes, whose default NaN is positive (`armHost`:
 *     one whose NaN's sign is left as the host makes it).
 */

/**
 * The host functions translated code may call.
 *
 * @typedef {Object} EngineImports
 * @property {(id: number) => 0 | 1 | 2} trap
 *     The trap port write. Answers 1 when the handler moved EIP, so the region goes on
 *     where it points through the entry hash, and 2 (`TRAP_END_TURN`) when the turn is to
 *     end there and the region leaves for the host.
 * @property {(budget: number) => void} rdtsc
 *     Puts what an `rdtsc` answers, a whole count below 2^53, into the layout's `tsc`: a
 *     double given back to wasm is an object made at every read. Told what is left of the
 *     budget.
 */

/**
 * The engine's own configuration, the `cork` object of the cpu layer's.
 *
 * @typedef {Object} EngineConfig
 * @property {() => Promise<TranslatorPort | null>} [openAhead]  Test-only: opens the worker that
 *     compiles functions ahead of their first call. Default: `ahead.worker.js`, beside the runtime.
 * @property {boolean} [translateFirst]  Test-only: code is translated before one instruction of
 *     it is interpreted, on the calling thread and with no store, and what the translator refuses
 *     is counted by why. Default false.
 * @property {number | false} [interpretedBy]  Milliseconds after which what is interpreted is
 *     counted by why it is not translated (cork's `settings.js`).
 * @property {boolean} [checkEmitter]  With `emitRust: 'alone'`, each batch made by the
 *     JavaScript too, and a difference told (cork's `settings.js`).
 * @property {boolean | 'counted' | 'layers' | 'alone'} [emitRust]  Test-only: the emitter in
 *     Rust asked first on the translation workers (`modules/cork/src/emit-rust`), or the JavaScript
 *     counted as it is, or what is left counted by layer too, or the Rust with no JavaScript
 *     emitter loaded, on the workers and on the threads that run the program. Default false; a
 *     page's run is given 'alone' (`process/cork-emitter.js`).
 * @property {number} [hotThreshold]     Times the interpreter reaches a jump target before the
 *     address is a region candidate (the cork host's count). Past 128, which a count of a byte
 *     still tells, one jump in 2, 4 or more is counted and stands for them all. Default 64.
 * @property {number} [moduleBytes]  What the process keeps for a wasm module beside its bytes:
 *     regions are cut out of a stored batch until the cuts, each with this, have cost its wasm;
 *     then the batch is taken whole. Default 16384.
 * @property {boolean} [cutStored]  Regions are cut out of a stored batch while that is less than
 *     the batch; false takes each batch whole. Default true.
 * @property {number} [sharedWholeBytes]  The largest stored module taken whole for a few of its
 *     regions because another executor runs it so; 0 cuts all. Default 10 MiB.
 * @property {number} [sharedModulePart]  The part of such a module an executor is charged where
 *     another pays for it: one in so many. Default 3.
 * @property {number} [hotDecay]  Instructions a host interprets, or without `warmCode`
 *     retires, between two halvings of every hot count, which makes a count a rate (0: counts
 *     only grow). Default 67108864.
 * @property {boolean} [warmCode]  Code a program comes to a few times a frame is translated, for
 *     the memory it takes. Default true.
 * @property {number} [knownHeld]  Bytes of the program's code translated from the last run's list
 *     and held until the program comes to it. Default 1048576.
 * @property {number} [maxRegionBlocks]  Default 128.
 * @property {number} [hashSlots]  The entry hash's slots, a power of two: a block start
 *     past three quarters of them is reached from translated code only through the host.
 *     Default 2^20 (`Tables.HASH_SLOTS`), and by the bottle's RAM in the core
 *     (`entrySlotsOf`).
 * @property {boolean} [precise]         Nothing relaxed for speed: the x87 exception flags,
 *     signalling NaNs, underflow and C1 kept as the processor keeps them, and the flags an
 *     instruction leaves undefined left as the instruction model leaves them rather than as the
 *     cheapest code does. Default false, as games run; the
 *     corpora run with it.
 * @property {boolean} [pagesAtTouch]  What a program commits for itself takes its pages as it
 *     touches them, where its memory is read by the frame table and there is a page file. Default
 *     false: a disk that takes less than it promised leaves such a page with none to come.
 * @property {boolean} [flatSpace]  A process's memory asked for as one run of the run's memory
 *     (Cellar's `Frames.window`), which translated code addresses with no table read.
 *     Default true; false: every access goes through the frame table.
 * @property {boolean | null} [checkReads]  An instruction that only reads tests its pages as a
 *     store does, so a page the program cannot reach -- a reservation's page not committed, one
 *     protected PAGE_NOACCESS -- faults with its address, as on Windows, and those pages are
 *     closed (`pageAccess`). Default false: a translated read is wrapped into RAM, and every
 *     page reads.
 * @property {boolean} [tablesZeroed]    The host made the tables zero itself: a memory just
 *     made, or one it zeroed where they lie. The entry hash is then not cleared at the start,
 *     which wrote every page of it. The cpu layer sets it. Default false.
 * @property {((detail: string) => void) | null} [onLoss]  Told once of code left to the
 *     interpreter for a fault of the translator's own: a region its own record forms otherwise.
 *     The cpu layer sets it.
 * @property {boolean} [atomic]          Locked instructions (`lock`-prefixed read-modify-writes,
 *     `xchg` with memory) as wasm atomics, each indivisible on the shared memory: for a process
 *     whose threads run on more than one executor. Default false.
 * @property {boolean} [blockProfile]    A diagnostic: every block counts its executions.
 * @property {number} [blockProfileFrom]  With `blockProfile`: seconds after start at which the
 *           counts start over.
 * @property {boolean} [copyCauses]  A diagnostic: the guest code held more than once, by what
 *     brought each copy (`copies` in the figures).
 * @property {boolean} [heldDigests]  A diagnostic: every held module and region by a digest, with
 *     its wasm bytes (`heldDigests` in the figures).
 * @property {boolean | 'rows'} [madeLog]  A diagnostic: the regions published and what they died
 *     of (`madeLog` in the figures); `'rows'`: each of them too, megabytes for a game.
 * @property {boolean} [regionRows]  A diagnostic: every live region, what it holds and what
 *     forming it was told (`regionRows` in the figures).
 * @property {number} [firstCallBytes]  The wasm body from which on a new region waits for a
 *     translator to compile it, rather than its first call on the engine's thread; the rest of
 *     its batch does not wait. Default 16384.
 * @property {number} [tableAfter]  Accesses off the space's one run a flat region leaves for before
 *     it is formed again reading the frame table; 0: never. Default 8.
 * @property {number} [tableWait]  Instructions of translated code after which a running region gone
 *     to the frame table is tried flat again, four times as many after each time it went back; 0:
 *     it stays. Default 2^33.
 * @property {number} [enteredMs]  Milliseconds a window: in which of the last seven a held region
 *     was entered is known (`entered` in the figures).
 * @property {boolean} [timings]         A diagnostic: the host clock read around the translator's
 *     phases and the host's slices, for the milliseconds of `EngineDiagnostics` and the record of
 *     long holds. Default false -- a shipped build reads no clock for its own account, and those
 *     figures stay 0.
 * @property {number} [cacheVersion]    A version to keep translations under when it is higher
 *     than the translator's own (`CACHE_VERSION`), which leaves every store of a lower one
 *     as a miss.
 *     Default: the translator's.
 * @property {boolean} [traceStore]      A diagnostic: every store key put and missed, in the
 *     diagnostics' `storeTrace`.
 * @property {number} [batchRegions]     Regions per wasm module. Default 32.
 * @property {number} [maxBatchRegions]  The most regions one batch takes when the queue is deep
 *     (the whole queue for a translator, else a quarter of it past `batchRegions`), and with its
 *     regions' direct callees. Default 256.
 * @property {number} [gatherMs]         Milliseconds from a translator's batch of new code to the
 *     next, for more code to come into it; a full one goes at once. 0: none waits. Default 16.
 * @property {number} [maxQueued]        Candidates kept waiting at most; past it the coldest,
 *     oldest is evicted (the interpreter notes it again should it get hot). Default 8192.
 * @property {number} [missThreshold]    Untranslated exits to one address before the engine
 *     queues it as a candidate of its own. Default 256.
 * @property {('x87' | 'mmx' | 'sse')[]} [leaveOut]  Instruction classes the translator leaves
 *     to the other executor (a region exits before one), so a defect can be localised by
 *     class from a run; a run with any class left out keeps no translation store. Default none.
 * @property {number} [trapPort]         The I/O port that is the host's call channel: a
 *     write of eax to it by translated code calls the host's `trap` import, which runs
 *     the handler. Without it, the instruction is left to the interpreter.
 * @property {'frame' | 'slice'} [feed]  When candidates are formed: once a frame (the
 *     default, paced by presentation) or after every slice, for a run that has no frames - a
 *     test in a process without a presenter.
 * @property {boolean | 'here'} [worker]  Emit and encode off the engine thread, in a translation
 *     worker. Default: on wherever a `Worker` exists (a page); a process without one uses
 *     `worker_threads` only when `workerUrl` is named. `false` emits inline; 'here' has the
 *     translator by the Rust on the engine thread, for tests in Node.
 * @property {string} [workerUrl]  The `translator.worker.js` URL. Default: the file beside
 *     the runtime. Named explicitly by a test process, or a bundler that moves it.
 * @property {{ posted: { buffer: SharedArrayBuffer, index: number },
 *     bell: { buffer: SharedArrayBuffer, index: number } }} [doorbell]
 *     (the bell's count at `index`, the waits asleep on it in the word after)
 *     Words in shared memory the translation worker rings each time it posts a batch:
 *     the count of answers posted, and the doorbell the engine thread sleeps on. A
 *     thread that is not given its event loop on a timer hears an answer by them
 *     rather than at its next yield. Absent, nothing is rung.
 * @property {import('@bottlify/cellar').MemoryHandle} [run]  The run's memory as this thread
 *     opened it: this thread and its translation workers each take one range of it for a
 *     translation's working tables (cork's `emit/workspace.js`); the cpu layer sets it where
 *     the process runs in the run's memory. Absent, a thread that translates must have one
 *     placed by its host, or it fails.
 * @property {{ at: number, index: number } | null} [sharedCode]  Where the process's record of
 *     code shared between its executors lies in memory and which executor this runtime is, when
 *     other executors share its page flags (cork's `shared-code.js`); the cpu layer sets it.
 *     Absent or null, one executor.
 * @property {string} [engine]  The browser's wasm engine, whose own defaults are taken:
 *     `'JavaScriptCore'`.
 * @property {boolean} [codeByBytes]  Whether the engine keeps one compiled code for a module's
 *     bytes in every worker of the process (V8 does). The cpu layer sets it. Default false.
 * @property {() => boolean} [awaited]  Whether another executor waits for this thread's
 *     answer: forming and looking up regions stop at the next region, as when their time is
 *     up, and go on once it is answered. Absent, nothing waits.
 * @property {number} [inFlightMs]  How long a batch may be with the worker before it is given
 *     up, on time the engine thread was free to hear its answer -- past it by the clock and the
 *     event loop come round twice since. Default 10000; tests shorten it.
 * @property {number} [formingMarkMs]  How long another executor's mark that it forms a region
 *     holds: a miss at it is left to that executor's record meanwhile, the code interpreted
 *     (`markForming`). Default 1000; 0, every executor forms what it misses.
 * @property {TranslationStore | null} [store]  Per-bundle cache. Null disables module reuse.
 * @property {string} [bundleId]         The cache's namespace.
 * @property {boolean} [translate]       Test-only: false keeps the translator off, so a run
 *     is the interpreter tier's alone. Default true.
 * @property {boolean} [alignedVectors]  32-bit code faults where a legacy SSE instruction's 16-byte
 *     operand lies off its boundary, as a processor does and long mode's code. Default false.
 * @property {boolean} [crossTailCalls]  False keeps every tail call inside its instance, a
 *     transfer to another region entered by the runtime's loop, a guest call still a wasm call;
 *     `withoutFaultingTailCalls` sets it, where asked, for an iPhone whose WebKit faults on one
 *     into another instance (HACK until iOS ships https://github.com/WebKit/WebKit/pull/76671).
 * @property {number} [callDepth]  With `callReturn`, how many calls made as wasm calls may wait
 *     at once, each a region's frames on the worker's stack; a deeper call leaves for the
 *     runtime's loop and its callers return through the entry hash. Unset, measured from the
 *     thread's own native stack (a probe recursion, once per thread), 256 at most;
 *     `withoutFaultingTailCalls` names fewer where asked (HACK until iOS ships
 *     https://github.com/WebKit/WebKit/pull/76671).
 * @property {boolean} [wasmInterpreter]  What is not translated yet runs on the interpreter in
 *     wasm (`interp-wasm.js`); false runs the reference in JavaScript, on an engine that has it.
 *     Default true.
 * @property {number} [volatileAfter]  Writes that drop one page's code, within
 *     `volatileWindowMs` of each other, before the page is left to the interpreter. Default 8.
 * @property {number} [volatileWindowMs]  The window those writes are counted in. Default 100.
 * @property {number} [volatileHoldMs]  How long a page is left to the interpreter before it is
 *     translated again, twice as long each time it is left again. Default 2000.
 * @property {boolean} [countTransfers]  A diagnostic: transfers between regions through the hash
 *     counted. Default false.
 * @property {boolean} [checkTransfers]  Check direct transfers against live code. Default false.
 * @property {{ address: number, length: number }[]} [watchWrites]  Guest byte ranges to
 *     trace across all executors. The host supplies the history in EngineEnv.writeWatch.
 * @property {boolean} [checkStale]  A diagnostic: regions whose bytes no longer form as they
 *     did named in the diagnostics. Default false.
 * @property {[number, number] | null} [interpretRange]  A diagnostic: addresses in [from, to)
 *     left to the interpreter. Default none.
 * @property {number} [relinkAfter]  Regions published before the running ones are gathered
 *     into large modules (0: never). Default 160.
 * @property {number} [relinkQuiet]  Instructions of translated code since the last batch
 *     module before the running regions are gathered. Default 2^30.
 * @property {number} [relinkWait]  Instructions of translated code a relink that has enough
 *     waits for that quiet; then it begins without one. Default 2^32.
 * @property {number} [relinkRegions]  Regions in each gathered module. Default 512.
 * @property {boolean} [absorb]  A region with every entry of a running one takes them, and that
 *     one goes.
 * @property {number} [mergeAfter]  Transfers between two modules' regions before the two are
 *     gathered into one on the translation worker (0: never). Default 2^16.
 * @property {number} [relinkLive]  Regions the program runs in a module a relink builds, and so
 *     moved at once. Default 40.
 * @property {number} [relinkPauseMs]  Milliseconds between two such modules let in, where a
 *     worker translates. Default 1000.
 * @property {number} [relinkCold]  Regions in each module a relink builds of those no entry
 *     or crossing reached lately: a module is held or let go whole. Default 128.
 * @property {number} [coldShare]  The share of a gathered module's code not entered for a minute,
 *     or in no region any more, from which on what runs of it is gathered anew and the rest let
 *     go. Default 0: never.
 * @property {number} [deadShare]  The share of a gathered module's functions no region has any
 *     more from which on the others are gathered anew without them, 0 for never.
 *     Default 0.25.
 * @property {boolean} [relinkUnrun]  A relink takes along regions no entry ever reached, else
 *     they are let go to the store. Default false.
 * @property {boolean} [summaries]  A stored region is taken by its record's summary, without
 *     forming it; false: formed as its record says, then compared.
 * @property {boolean} [dispatch]  Each module placed in a range of the table, a transfer inside
 *     it a direct tail call. Default false.
 * @property {boolean} [leafCalls]  A small leaf callee formed into its caller. Default true.
 * @property {boolean} [translateOnce]  A region formed after others stops where they hold its
 *     code outside its own loops (`translated-once.js`). Default true.
 * @property {boolean} [switchOnce]  A region that little of the loop round a switch fits ends
 *     at that switch where another region holds it. Default true.
 * @property {boolean} [formsApart]  A region no store holds is formed by the translator that
 *     emits it, not on the engine's thread. Default true.
 * @property {boolean} [helpers]  A call to a compiler's or C runtime's function the dictionary
 *     knows by its bytes formed as what it does (`memcpy` as one `memory.copy`). Default true.
 * @property {readonly { name: string, does: string, code: ArrayLike<number> }[]} [helpersAlso]
 *     Routines told by their whole code formed so too, beside the dictionary: the engine's own
 *     C runtime's (`win32/msvcrt/known-routines.js`, which the app hands it).
 * @property {number} [leafBytes]  Its bytes at most. Default 512.
 * @property {number} [formDepth]  How many levels of callees formed in may keep direct calls
 *     of their own, those callees formed in as well when small; 0 forms leaves alone. Default 1.
 * @property {number} [coldReach]  How far a conditional branch of a callee formed in may reach
 *     and still be followed; a farther one is a way out to cold code, so a small function with
 *     a far error path is formed in as a leaf. 0 follows every branch. Default 4096.
 * @property {boolean} [callTargets]  Indirect calls sampled and their few small callees formed
 *     in. Default true.
 * @property {number} [reformWait]  Translated instructions from a region's publication to its
 *     one forming again for its calls (0: as often as they come due). Default 2^24.
 * @property {number} [predictAfter]  Samples of one call before its callees are looked at.
 *     Default 48.
 * @property {number} [callWindow]  The window a call's samples are counted in. Default 1024.
 * @property {boolean} [callReturn]  A call out of a region a wasm call, the region going on after
 *     the `ret`. Default true; `false` is for cork's own tests, and a run refuses it.
 * @property {boolean} [doorstep]  A long-mode region entered by a wasm function that reads its
 *     registers: `false`, from JavaScript, each a bigint.
 * @property {boolean} [wasmRuntime]  The rounds of a slice made by the interpreter's wasm module:
 *     a region entered and what it retired counted, and code without one interpreted. Default
 *     true.
 * @property {boolean} [emptyCalls]  A call to a function that does nothing -- a `ret` or
 *     `ret imm16`, after at most three direct jumps -- returns without entering a region.
 *     Default true.
 * @property {boolean} [exactNaN]  A NaN a float operation makes carries x86's sign on every
 *     host: on an arm64 one each x87 and SSE operation is followed by a compare and a branch
 *     that set it. Default false: the host's own NaN, which programs do not read.
 * @property {boolean} [wideFirst]  Each x87 region compiled for the precision control it runs
 *     under, tested once a block; one seen under both tests at every rounding operation.
 *     Default true.
 * @property {boolean} [floatSingles]  An x87 region compiled for single precision computes its
 *     arithmetic on floats in f32 where the operands are floats; a result past a float's range
 *     leaves for the host, and an entry that keeps leaving is compiled again rounding doubles.
 *     Default true.
 * @property {boolean} [x87Shapes]  x87 regions compiled for the stack's shape at their entries,
 *     tested once at an entry. Default true.
 * @property {number} [checkedAfter]  Failed shape tests before a region is formed again with no
 *     test. Default 4.
 * @property {boolean} [looseStacks]  A store through esp alone tests no page while no
 *     translated code lies on a stack. Default true.
 * @property {number} [translators]  Translation workers the runtime opens itself (0: a host's
 *     pool lends them). Default 1.
 * @property {number} [cacheBytes]  Wasm bytes of the modules running regions are in, past
 *     which those gone longest without running are let go and brought back from the store
 *     when asked for (0: no ceiling). Default 256 MiB; the cpu layer gives each executor's
 *     runtime its part of what the translation zone (`TRANSLATION_ZONE_BYTES`) leaves after
 *     the engine's tables (`cacheShare`). Its diagnostics say what it holds (`heldBytes`).
 * @property {number} [codeRoom]  The bytes of machine code the engine has room for, of the whole
 *     run: code is to be the hotter before it is translated the less is left. Default none, 288
 *     MiB in JavaScriptCore.
 * @property {number} [coldMs]  Milliseconds of the runtime's own work (its translated
 *     instructions, a million a millisecond) with none of a module's functions entered, by
 *     the host's loop or a tail call from another module, before it is let go and brought
 *     back from the store when asked for (0: never); an idle runtime ages nothing. Default
 *     10000.
 * @property {{ take(bytes: number): boolean, overdraw(bytes: number): void,
 *     give(bytes: number): void } | null} [charge]
 *     Where the host bounds what its runtimes hold together (the tab's memory): each
 *     module held is taken by its wasm bytes and given back as it is let go.
 * @property {(() => any) | null} [mapIn]  The interpreter's module, which keeps the entry map.
 * @property {import('./internal/compiled-bytes.js').CompiledBytes | null} [codeCount]  What the
 *     run's runtimes had compiled together, for `codeRoom`.
 * @property {{ take(bytes: number): boolean, give(bytes: number): void } | null} [sharedCharge]
 *     What the modules kept for the runtimes sharing a store are taken from: paid there
 *     once, and by no runtime running them.
 * @property {((bytes: number) => void) | null} [letGo]  Told the wasm bytes of each module
 *     the runtime lets go, so the host can bring forward the collection that frees its
 *     compiled code (`gc-nudge.js` `releasedCode`).
 * @property {number} [sharedModuleBytes]  Wasm bytes of compiled batch modules kept for every
 *     runtime handed the same `store`: a process the run starts again instantiates the modules
 *     an earlier one compiled, without compiling them (0: none kept). Default 256 MiB.
 * @property {number} [holdMs]  Where a translation worker is wanted, the engine thread's
 *     time the translator's work may take at a stretch: a batch is formed over several calls,
 *     the store's hits compiled off the thread, their compiles started and they and a worker's
 *     answers published a few at a call (0: a batch formed and published whole in one call).
 *     Default 4.
 * @property {number} [yieldChunk]  `createMachine` alone (cork's machine for its tests): the
 *     instructions translated code runs at a time. Default 2^24.
 * @property {number} [sliceMs]  How long a slice that has interpreted may take. Default 8.
 * @property {boolean} [lowBlock]  The core's host over a space whose code block lies
 *     past 4 GiB: the block below it translated by a runtime of its own; false leaves its code
 *     to the interpreter tier. Default true.
 * @property {'host' | 'virtual'} [clock]  The clock the cork host and its translator take
 *     their decisions by: `host`, the machine's (the default); `virtual`, the instructions the
 *     guest retired, a million a millisecond (`VIRTUAL_INSTRUCTIONS_PER_MS`) -- a slice's
 *     length, the time-stamp counter, a page's rewrites (`now`) -- with the translation done
 *     on the engine thread: a worker's answers come back when the event loop has them, and
 *     the time its batches may take of the thread is the machine's. The same program then
 *     translates and runs the same code on any machine however busy it is: a stand's counts
 *     agree to the unit, and only the time it took is the machine's. In a whole run
 *     (`createApp`) the program's own clocks and its threads' turns go by it too, a wait
 *     is passed at once, and a fetch takes 5 ms of the guest's time however long it
 *     takes the machine: on one executor and one process the run repeats, one run
 *     for each `quantum`. What the program draws at random and what an earlier run kept
 *     (`bundle.store`) are not its own. Not what a product runs.
 */

/**
 * The engine's interpreter tier in wasm, as the host drives it: the integer, x87 and SSE
 * instructions run straight from guest memory over the state block, the host's own
 * interpreter taking what it leaves. It is the engine's `createWasmInterpreter` that makes one.
 *
 * @typedef {{ source: string, key: string, module: WebAssembly.Module }} WasmInterpreterModule
 */

/**
 * @typedef {{ at: number, end: number, retired: number, traps: number, halted: boolean }} SliceEnd
 *     where a slice began and ended, what it ran, its calls of the host and whether it halted
 * @typedef {{ full: () => boolean,
 *     take: (tell: (entry: number, ran: number, interpreted: number, took: number) => void)
 *         => void, note: (began: number, ended: number, ran: number, traps: number,
 *         halted: boolean) => void, recent: () => SliceEnd[], began: () => number }} SliceEnds
 */

/**
 * @typedef {{ enter: (label: number, budget: number, index: number) => number, at: number,
 *     rounds: () => number, words: Int32Array, slices: Int32Array, ends: SliceEnds,
 *     calls: { read: () => void, at: number, told: Int32Array } }}
 *     RegionTurns  what enters the region at a place in the functions' table, answering its way
 *     out, and where its words lie (`Turn` of interp-wasm.js); what makes a slice's rounds and the
 *     words told of them (`Rounds`, `Slices`, `SliceEnds`); the calls noted (`call_pairs.rs`)
 */

/**
 * @typedef {Object} WasmInterpreter
 * @property {(now?: boolean) => WasmInterpreterModule | null} [compiled]  A module ready to
 *     send; `now` compiles one not compiled yet.
 * @property {(seed: WasmInterpreterModule) => boolean} [reuse]  A peer's exact build only.
 * @property {(budget: number) => number} run  runs from the state block's eip, at most
 *     `budget` instructions; answers a `WasmExit`, with eip and the eager flags word back
 *     in the block
 * @property {() => number} retired     instructions the last run retired
 * @property {() => number} exitValue
 * @property {() => number} exitSize
 * @property {() => { address: number, write: boolean } | null} fault  the access a #GP the last
 *     run ended with is for: its lowest byte that cannot be reached. null of another cause
 * @property {() => number} step        one instruction, or a repeated string's one round, as a
 *     processor steps with TF set: a `WasmExit`
 * @property {() => boolean} shadowed   whether the last one loaded SS, after which no trap comes
 * @property {() => (budget: number) => number} entry  the tier's own `enter`, a wasm function
 *     translated code calls at an untranslated exit with no region (`Runtime.interpretWith`):
 *     it counts the target as a jump's, runs from the state block's eip and answers the
 *     `WasmExit` with what it retired above the low byte, added to the counter word already;
 *     the module is instantiated if it was not
 * @property {() => number} entered     instructions those calls have retired, all told
 * @property {() => number} [instructionsRead]  read anew, having no record of them
 * @property {() => number} readAgain  of these, the ones it had a record of that was pushed out
 * @property {(at: number) => void} useRecords  between runs: the instructions it reads are kept
 *     from now on at `at`, `MANY_RECORDS_BYTES` of zeros, or where they are kept always, for 0
 * @property {(read: (address: number) => number, address: number) => any} instructionAt  what the
 *     instruction at an address is, by the translator's own reading (`ReadInstruction` in cork's
 *     instruction-reader.js); the module is instantiated if it was not
 * @property {SliceEnds} sliceEnds  how the last slices ended, whoever ran them
 * @property {Float64Array} clock  as a slice read it last, and till when slices are made one after
 *     another, in milliseconds
 * @property {Int32Array} slices  what the host and wasm tell each other of slices (`Slices`)
 * @property {() => any} module  its exports, which the runtime's tables are kept by (`mapIn`)
 * @property {(range?: number, interrupt?: number, runsFrom?: number) => RegionTurns | null}
 *     [turnsOf]  turns of translated regions (`wasmRuntime`), null where the module has none;
 *     `range`: where the process's range lies, if regions carry it; `interrupt`: where another
 *     executor asks this one to stop, 0 for nowhere; `runsFrom`: no code lies below it
 * @property {{ still: (address: number) => boolean, entered: (address: number) => void,
 *     next: () => void, forget: () => void, heldBack: () => number,
 *     room: (used: number, room: number) => number }} hotStarts
 *     Which of the starts it counted are to be translated (`hot_starts.rs`; the reference and what
 *     each does, `hot-starts.js`).
 * @property {{ made: (bytes: number, step: number) => number,
 *     gone: (bytes: number, born: number) => void, held: (step: number) => number }} codeReckoning
 *     The machine code reckoned of the modules made (`code_room.rs`; the reference and what each
 *     does, `code-reckoning.js`).
 * @property {Uint8Array} hotCounts     the counts, a slot per `(address >>> 2) & (HOT_SLOTS - 1)`
 * @property {Uint32Array} starts       the ring of recent jump targets
 * @property {() => number} startIndex  the ring's next slot, not yet wrapped
 * @property {(...pages: number[]) => void} [configureMet]  where it counts what it runs, for a
 *     report: five places, or five 0 for nowhere (cork's `met_code.rs`)
 * @property {(value: number) => void} setStartIndex
 */

/** A record as a store keeps it: `write` lays its `length` bytes, the record borrowed till then.
 * @typedef {{ length: number, write: (into: Uint8Array) => void }} Framed */

/**
 * How a record is kept, as it is or compressed. `compressedLength`: -1 for one `unframe` reads
 * whole, null for none. `inflateRaw`: of any bytes. `pieceKeys`: of what was added, in order.
 * @typedef {{ framing: (bytes: Uint8Array) => Framed, pieceKeys: (key: string) => string[],
 *     unframe: (body: Uint8Array, room?: Uint8Array) => Uint8Array | null,
 *     unframeLater: (body: Uint8Array) => Promise<Uint8Array | null>,
 *     compressedLength: (body: Uint8Array) => number,
 *     inflateInto: (body: Uint8Array, into: Uint8Array) => void,
 *     inflateRaw: (deflated: Uint8Array, into?: Uint8Array) => Uint8Array }} RecordFrames
 */

/**
 * Where translations are kept between runs.
 *
 * @typedef {Object} TranslationStore
 * @property {(key: string) => Promise<Uint8Array | null>} get  The record, the caller's own.
 * @property {<T>(key: string, read: (bytes: Uint8Array, lent: boolean) => T)
 *     => T | null | undefined | Promise<T | null>} [readCurrent]  Reads a replaceable
 *     record synchronously if the store has `getNow`. A relay may first warm its body.
 *     Lent bytes are valid only inside the callback. A reader can keep bytes inflated
 *     for it alone. Returns null for a miss and undefined while the store is loading.
 * @property {<T>(key: string, read: (record: Uint8Array) => T) => T | null
 *     | Promise<T | null>} [withRecord]  The record read where the store keeps it: `read` is
 *     handed its bytes, which are the store's and valid only inside the call, and answers
 *     what it makes of them (never undefined); null where there is none. At once where the
 *     store answers `getNow` at once. Asked only for a record whose bytes never change under
 *     its key (a batch's module, named by what its bytes hash to), so a store that hands
 *     records on to other threads (an executor's, through its process) may lay it once
 *     where they all read it. Optional: without it the record is read through `get`.
 * @property {(key: string, fill: (length: number, write: (into: Uint8Array) => void)
 *     => boolean) => boolean | null | Promise<boolean | null>} [layRecord]  The record laid
 *     where `fill` gives room for its length - `write` lays it there, a compressed one
 *     inflated straight into it - answering `fill`'s answer, null where there is none: a
 *     record `withRecord` reads, laid where other threads read it. Required of the store of
 *     a process whose executors read the run's cache (a relay over a store without it is
 *     refused as it is made); optional elsewhere.
 * @property {(key: string, length: number) => ({ view: Uint8Array,
 *     done: (written: boolean) => boolean } | null | false)} [roomFor]  Room in the run's cache
 *     for a record of `length` framed bytes (`RecordFrames`) that another thread writes in
 *     place: `done(true)` keeps it, answering whether it was, `done(false)` lets it go. Null
 *     where the cache has none, false where another writer's room for the key is out (one at
 *     a time). Optional: an executor's put then crosses its link as bytes.
 * @property {(key: string, bytes: Uint8Array, options?: { needs?: string,
 *     framed?: Uint8Array }) => Promise<void> | void} put  Nothing where it is done already.
 *     The bytes are the store's from the call on: a directory store hands a record that is the
 *     whole of its buffer to the worker that writes it, and the caller's view of it is then
 *     empty. `needs` names the record this one's code is in (a region's batch module): a
 *     store that lets records go by their last use keeps the two together only as far as a
 *     region read reads its module too, and a region whose module went is a miss
 *     (`missNoModule`). `framed` is the same record framed already (`RecordFrames`), by the
 *     translation worker that made it: a store that keeps records framed takes it as it is.
 * @property {boolean} [lent]  Whether `put` only borrows its bytes: it has read them once its
 *     promise settles, so a batch module is put from the run's memory where it was made, and
 *     its range given back then. A store without it is handed an array of its own. Optional.
 * @property {(key: string, bytes: Uint8Array) => Promise<void>} [append]  Adds the bytes to
 *     a record, or makes one of them: behind it, or as a record of their own under the next of
 *     `RecordFrames.pieceKeys`, which whoever reads it reads after it. A map a run adds to
 *     (cork's blocks) is written by its additions, not whole at each. The bytes are the
 *     store's from the call on, as `put`'s are. Optional.
 * @property {(key: string) => void} [dropModule]  Lets a batch's module go, which no record
 *     names any more. Optional: it stays until its room is wanted.
 * @property {(key: string) => void} [touch]  Counts a record as used without reading it (a
 *     module whose instance the run holds already). Optional.
 * @property {() => any} [heldModules]  The compiled modules it keeps alive (`withHeldModules`).
 * @property {() => any} [stats]  What the store holds and what its opening kept, for the
 *     report. Optional.
 * @property {(key: string, module: WebAssembly.Module, bytes: number) => void} [hold]  Keeps a
 *     batch's compiled module (stored under `key`, `bytes` of wasm) alive for the run, where the
 *     store is shared by threads: a runtime elsewhere compiling the same bytes is handed the code
 *     already compiled and tiered up, by the wasm engine's cache of live modules, rather than
 *     starting it over in its baseline tier. Optional.
 * @property {(key: string) => void} [retire]  Releases compiled code after replacement or
 *     eviction. The stored bytes remain available for a later visit.
 * @property {boolean} [alone]  Made for one runtime (a proxy a process or an executor in a
 *     worker made for itself): cork keeps compiled modules beside it for
 *     other runtimes of its thread (`sharedModuleBytes`) only from the second
 *     runtime handed it on, a child run beside its parent; `hold` is called all the same.
 *     Optional.
 * @property {(key: string) => boolean | Promise<boolean>} [warm]  Ask the keeper to
 *     bring a cold record into the same cache where every executor reads it.
 * @property {(key: string) => boolean} [hot]  Whether a record lies in that cache's memory now,
 *     counted as used: one that does is not asked for by `warm`. Nothing is made for the answer.
 * @property {import('@bottlify/cellar').SharedIndex} [recordIndex] The cache owning the prefix.
 * @property {(key: string) => string} [nameOf]  Where a record lies in that cache, framed: with
 *     `recordIndex` a translation worker reads batches' modules there for a relink. Optional: a
 *     relink of a store without them emits its regions again.
 * @property {string} [records]  The names its records lie under in the run's cache, where it
 *     keeps them there: a process in a worker of its own reads them in place (`recordsIn`).
 *     Optional.
 * @property {(key: string) => Uint8Array | null | undefined} [getNow]  The record at once,
 *     without a turn of the event loop, where the store can answer so; undefined where it
 *     cannot yet, and the translator asks `get`. Optional.
 * @property {(keys: string[]) => (Uint8Array | null)[] | undefined} [getManyNow]  Every
 *     record named, at once and in order, as `getNow` answers one: a store across a link
 *     answers a batch's names in one wait. Optional.
 * @property {() => Promise<void>} [prepare]  Opens the store ahead of its first lookup (a
 *     directory store reads its index). Optional.
 * @property {() => Promise<void>} [flush]  Writes any pending bookkeeping
 *     (a directory store's index) before the run ends. Optional.
 * @property {() => (void | Promise<void>)} [close]  Lets go of what the store holds open (a
 *     directory store's access handle on its records file) once its writes are done. Optional.
 */

/**
 * Why a run of translated code came back, with the state block complete:
 * every register, EIP, an eager EFLAGS, the x87 block with top and empty
 * mask, XMM. Nothing is held outside the block between runs, which is what
 * makes a thread switch, a context capture and a fall back to the other
 * executor the same operation -- nothing.
 *
 * @typedef {'untranslated' | 'budget' | 'trap' | 'halt' | 'fault' | 'stale'
 *     | 'interpreted' | 'watch'} ExitKind
 *   watch         A watched access needs one interpreter step at EIP.
 *   untranslated  EIP in the state block has no translated entry.
 *   budget        A back-edge found the slice's budget spent; EIP is the loop header.
 *   trap          A trap handler moved EIP or asked to stop; EIP is what it set.
 *   halt          The region executed `hlt`.
 *   fault         A precise exception; EIP is the faulting instruction, registers as
 *                 before it.
 *   stale         The region was invalidated while running; EIP is the next instruction.
 *   interpreted   An untranslated exit ran the interpreter tier in wasm in place
 *                 (`interpretWith`), which stopped short of an entry: `vector` is the
 *                 tier's `WasmExit`, its `exitValue` and `exitSize` what goes with it.
 */

/**
 * @typedef {Object} ExitRecord  Valid until the next `run`: the engine may hand out one
 *     record and rewrite it, so a caller that keeps an exit copies its fields.
 * @property {number} retired  Instructions retired in this run, already added to `counter`.
 * @property {ExitKind} kind
 * @property {number} vector   For `fault`: 0 (#DE), 6 (#UD), 3 (int 3), 13 (page flag);
 *                             `int n` reports n.
 * @property {number} [staleAt]   The span of code the run's stores reached, in the window,
 * @property {number} [staleSize] its size 0 for none: a space's other code block's
 *                             runtime is told of it (cork-host's `twoBlockRuntime`).
 */

/**
 * @typedef {{ sequence: number, writer: string, executor: number, thread: number | null,
 *     eip: number | null, path: string | null, address: number, length: number,
 *     before: string | null, after: string | null, partial?: boolean }} WriteRecord
 * @typedef {{ ranges: { address: number, length: number, count: number,
 *     first: WriteRecord[], last: WriteRecord[] }[] }} WriteWatch
 */

/**
 * What an engine reports about itself, beside the layer's own figures.
 *
 * @typedef {Object} EngineDiagnostics
 * @property {WriteWatch} [writeWatch]  With watchWrites. Thread is the TEB, null if unset.
 * @property {number} regions          Translated and live.
 * @property {number} entries          Entry points in the hash (in the map alone, without
 *     tail calls).
 * @property {{ mean: number, most: number }} [entryLooks]  How many slots of the hash a search
 *     looks at for an entry in it.
 * @property {number} modules          Wasm modules instantiated.
 * @property {number} [relinks]        Relinks begun: the running regions gathered into big modules.
 * @property {number} [relinked]       Regions switched to a relinked module's function.
 * @property {number} [adopted]        Of `relinked`, those switched to a module another executor
 *     of the process relinked, its bytes taken as they are.
 * @property {number} [adoptions]      Takings up of another executor's relink between relinks of
 *     its own.
 * @property {number} [relinkNotQuiet]  Looks at a relink due by its count that waited for a
 *     stretch of no new code (`relinkQuiet`).
 * @property {number} [relinkElsewhere]  Those that waited for another executor's relink.
 * @property {number} [relinkBytes]    Of `moduleBytes`, the wasm bytes relinks and merges built.
 * @property {number} [merges]         Two modules gathered into one because one kept
 *     transferring into the other (`mergeAfter`).
 * @property {number} [merged]         The regions those merges built again (of `relinked`).
 * @property {'none' | 'loading' | 'ready'} [worker]  The translation worker: none (batches
 *     are emitted on the engine thread), made and still loading its modules (small batches
 *     emitted here meanwhile), or taking the batches.
 * @property {number} [reforms]        Regions formed again with the callees their indirect
 *     calls were sampled going to (`callTargets`).
 * @property {{ due: number, noShare: number, reformsOut: number, notFormed: number,
 *     noRegion: number, held: number, quiet: number, reforms: number,
 *     sites: object[], formed: { entry: number, site: number, callees: number[] }[]
 *     }} [prediction]  With `callTargets`: the indirect calls whose samples came
 *     due, and why each was left as it was -- no callee took a share of them, its regions formed
 *     again as often as they may be, its callees not formed in, no region holding it, or every
 *     region having its callees -- the calls a region was formed again without sampling
 *     (`quiet`), the most sampled calls, and by region each call's callees formed in.
 * @property {number} [copied]        Regions formed again with copies of the blocks inside
 *     their loops, which the machine kept coming back into there (`structure`).
 * @property {number} [crossings]      Transfers out of a running module into another,
 *     through the function table: the rest are direct tail calls.
 * @property {number} [tableSize]      The function table's length, which the regions' indices
 *     span: a placed module's range goes back to the rest once its regions have all gone.
 * @property {{ checked: Record<string, number>, mismatches: number,
 *     first: Record<string, any>[] }} [transferChecks]  Direct transfers checked per path,
 *     mismatches and the first eight observations on this executor.
 * @property {number} [transfers]      Transfers between regions, when counted (`countTransfers`).
 * @property {number} translatedShare  Instructions retired in the engine / retired, 0..1.
 * @property {number} retired          Instructions retired in the engine, for a frame's share.
 * @property {number} allRetired       All its executor retired, the interpreter's too.
 * @property {number} cacheHits        Regions taken from the store.
 * @property {number} [forgotten]      Regions taken from the store and never entered.
 * @property {number} cacheMisses
 * @property {number} [missNoRecord]   Misses the store had nothing for at the region's entry.
 * @property {number} [formingElsewhere]  Candidates with no record left to another executor
 *     forming them (`formingMarkMs`).
 * @property {number} [missChanged]    Misses where it had another region: other bytes, or one
 *     compiled for what this run does not give the entry (its precision, its stack's shape).
 * @property {number} [missBytes]      Of those, formed as its record says over other bytes.
 * @property {number} [missFormedOther]  Of those, formed again as its record says and other still.
 * @property {number} [missModes]      Of those, compiled for other modes: x87 precision, floats or
 *     the stack shape's tests.
 * @property {number} [missPrecision]  Of the modes, for another x87 precision control.
 * @property {number} [missFloats]     Of the modes, with floats where this run rounds.
 * @property {number} [missNoModule]   Misses whose record named a module the store no longer had.
 * @property {{ batches: number, bytes: number, cuts: number, regions: number, spent: number,
 *     whole: number }} [cutBatches]  The stored batches regions were cut out of, with their wasm,
 *     the cuts and their regions, what the cuts cost, and the batches taken whole since.
 * @property {number} [hitsFormedAgain]  Hits formed again as their record says, the region formed
 *     here otherwise (beside other regions, or before its callees were known).
 * @property {number} [formedAsRecorded]  Hits formed once, as their record says: the store
 *     answered before the region was formed.
 * @property {number} [takenUnformed]  Hits taken by their records' summaries, the region not
 *     formed (`summaries`).
 * @property {number} [onceStops]  Addresses new regions stopped at, other regions holding them.
 * @property {number} [unrunStops]  Addresses new regions stopped at, the code never run there.
 * @property {{ blocks: number, held: number }} [formedHeld]  The blocks of regions formed for
 *     the first time, and of them those another region held as an entry when it was formed.
 * @property {{ regions: number, bytes: number, distinctBytes: number }} [overlap]  The live
 *     regions' guest code: its bytes counted in every region holding them, and once.
 * @property {number} [sharedModules]  Store hits whose batch module a runtime sharing the store
 *     had compiled already (`sharedModuleBytes`), instantiated without compiling.
 * @property {{ weight: number, accountUnitBytes: number,
 *     privateWasmBytes: number, privateChargedBytes: number, sharedWasmBytes: number,
 *     sharedChargedBytes: number, holderTranslationBytes: number,
 *     nodeProcessResidentBytes: number | null }} [translationMemory]
 *     Private to this runtime, shared on this JS thread, and the account holder's
 *     translation total. RSS covers the whole Node process when available.
 * @property {{ held: number, bytes: number, hits: number, added: number, dropped: number,
 *     activeBytes?: number } | null} [sharedHeld]
 *     The compiled modules the runtimes sharing the store hold: how
 *     many, their wasm bytes, and what was found, added and let go since the store's first.
 * @property {number} [toStoredRegion]  Candidates at a block of a region the store holds, formed
 *     as that region instead.
 * @property {number} [lookedUpNow]    Batches the store answered without a turn of the event loop.
 * @property {number} [takenBeside]    Regions taken from the store with no translator free.
 * @property {number} [lookedUpLater]  Batches it answered a turn of the event loop later.
 * @property {number} [lookedUpInPart]  Calls that left a batch's answers half read (`holdMs`).
 * @property {number} [readSwitches]  1 once translated reads test their pages after a fault.
 * @property {number} [mapSwitches]  1 once translated code reads the frame table, a host having
 *     written it past what flat addressing finds (`framesWritten`).
 * @property {boolean} [framesMapped]  Whether translated code reads the frame table now.
 * @property {number} [precisionSwitches]  Times an x87 entry went to another precision control,
 *     or from one to a test at every rounding operation.
 * @property {boolean} [looseStacks]  Whether stores through esp alone go untested: until code
 *     is translated on a thread's stack (`noteStack`).
 * @property {string | null} [stacksTestedFor]  What switched that off, in words: the address of
 *     the code on a stack and the region that has it; null while they go untested.
 * @property {number} [stackCode]  Times code on a stack switched that off (once at most).
 * @property {{ wide: number, narrow: number, mixed: number }} [precision]  The x87 entries by
 *     the precision control they are compiled for: the wide ones, single, or either (a test
 *     at every rounding operation).
 * @property {number} [shapeMisses]  Entries that found the x87 stack in another shape than
 *     their block was compiled for, and left for the host.
 * @property {number} [shapeChecked]  x87 regions translated again checked for it.
 * @property {number} [floatMisses]  Single-precision operations on floats (`floatSingles`) that
 *     left for the host, their float result not the processor's.
 * @property {number} [windowsOwn]  Regions translated again with each access a window of its own
 *     after they kept leaving for a wider one.
 * @property {number} [framesClosed]  Regions translated again asking which pages of a frame are
 *     closed, after they kept leaving for one that has some.
 * @property {number} [floatsRounded]  Entries translated again rounding doubles after they kept
 *     leaving so.
 * @property {number} [x87RelaxedReads]  Translated x87 status-word reads (`fnstsw` into memory or
 *     into AX not read as C0 C2 C3 alone, `fnstenv`, `fnsave`) that may see the exception flags
 *     or C1, which only a `precise` run keeps: a strange result there is worth one.
 * @property {{ eip: string, count: number, order: number, a: number, c: number }} [nanFirst]
 *     Under `precise`: the first x87 NaN translated code made from numbers, its operands, how
 *     many were made; `order` is its place among the first events of a NaN hunt, from 1.
 * @property {{ eip: string, count: number, order: number, region: string, entryTop: number,
 *     empty: string, top: number }} [stackFaultFirst]  Under `precise`: the first x87 stack fault
 *     (an empty register read, a held one pushed onto), the region and the top it was entered at,
 *     the empty mask and the top it found, and how many.
 * @property {{ eip: string, count: number, order: number }} [nanResultFirst]  Under `precise`:
 *     the first x87 arithmetic with a NaN result, made or carried from an operand, and how many.
 * @property {{ eip: string, count: number, order: number, from: string }} [nanLoadFirst]  Under
 *     `precise`: the first x87 float load that read a NaN, the guest address it read, how many.
 * @property {{ eip: string, count: number, order: number, to: string }} [nanStoreFirst]  Under
 *     `precise`: the first x87 float store of a NaN, the guest address it wrote, how many.
 * @property {[number, number, number, number][]} [blockCounts]  With `blockProfile`: every
 *     counted block as [address, executions, shared slot, the entry of a region it is in
 *     or -1], most executed first.
 * @property {{ address: number, count: number, shared: boolean, entry: number,
 *     bytes: number }[]} [topBlocks]  The forty most executed, with the region each is in.
 * @property {Record<string, number>} [mechanisms]  With `blockProfile`: how calls and returns
 *     went -- formed into a region, wasm calls, or ways out -- transfers through the entry hash
 *     and `rdtsc`s, each counted by the code that took it (cork's `Mechanism`).
 * @property {{ regions: number, held: number, executed: number, bytes: number,
 *     perInstruction: number, forms: { form: string, executed: number, bytes: number,
 *     perInstruction: number, share: number }[] }} [forms]  With `blockProfile`: what the hot
 *     code is made of -- each instruction form's executions and the wasm bytes cork emits for
 *     it in the regions the run formed (emitted again without the profile's counts), the regions
 *     holding `held` of the counted executions.
 * @property {Record<string, { blocks: number, bytes: number, unseen: number,
 *     unseenBytes: number, unseenRan: number, ran: number }>} [formedReach]  With
 *     `blockProfile`: the blocks of regions formed first, by how the region came and how
 *     forming reached each (cork's `reachRows`).
 * @property {Record<string, { regions: number, blocks: number, bytes: number }>} [formedPast]
 *     With `blockProfile`: the regions formed first by where their entry lies - at a stop of
 *     code that never ran another region made, inside that region's span, or outside.
 * @property {[address: number, runs: number, regions: number, own: boolean, kind: string][]}
 *     [stopRows]  With `blockProfile`: where regions stopped at code that had not run, how often
 *     it ran since, the regions that stopped there, whether it lies in their own function, and
 *     whether a way from it comes back to it (`loop`), `rejoins` the region or `ends`.
 * @property {number} invalidations    Regions discarded by a write.
 * @property {number} [formChanges]  Regions let go of as code is made otherwise from then on.
 * @property {number} volatilePages    Times a page written so often was left to the interpreter.
 * @property {number} [volatileNow]     The pages left to the interpreter now.
 * @property {number} [storesKept]      Stores into code that changed no byte a region on the page
 *     was formed from, and dropped none.
 * @property {{ regions: number, sources: number, summaries: number, entries: number,
 *     queue: number, total: number }} [stateBytes]
 *     Estimated live translation state by kind, where the engine measures it.
 * @property {number} [dropped]        Regions dropped at publication because a page moved.
 * @property {number} [queued]         Candidates noted and not yet formed.
 * @property {number} [barren]         Candidate keys a region formed nothing at.
 * @property {number} [queueDrops]     Candidates a page write cleared.
 * @property {number} [queueEvictions] Candidates evicted cold when the queue was full.
 * @property {Record<ExitKind, number>} exits
 * @property {{ address: number, count: number, reason: string }[]} exitsByTarget
 * @property {{ address: number, count: number, tops: number, unowned: number,
 *     checked: number }[]} [shapeMissesByTarget]
 *     The entries that met another x87 stack than their block was made for, busiest first.
 *     The top untranslated-exit targets and why each has no entry.
 * @property {Record<string, number>} refused  Opcode ("0f 2e", "f3 0f 10") -> times met.
 * @property {Record<string, number>} [relaxedFlagReads]  Opcode -> translated instructions that
 *     read a flag an instruction before them in their block left undefined, which without
 *     `precise` holds whatever the cheapest code left there.
 * @property {string[]} [forcedAt]   The addresses most forced, busiest first: count, x87 top, why.
 * @property {number} forcedSteps      Turns that retired nothing and were forced to interpret one
 *     instruction, so no slice of translated-plus-interpreted code stops moving.
 * @property {number} translateMs      Milliseconds spent translating: the sum of the seven
 *     parts below, so a whole figure and its split always agree. It and every other
 *     millisecond figure here are 0 unless the engine was configured with `timings`, which
 *     `counters` says as `timed`.
 * @property {number} formingMs        Of it: forming the batch's regions, a decode each.
 * @property {number} lookupMs         Of it: the store's lookups, awaited.
 * @property {number} emitMs           Of it: emitting the regions the store did not hold.
 * @property {number} encodeMs         Of it: encoding their modules.
 * @property {number} storeMs          Of it: packing the records and handing them to the store.
 * @property {number} instantiateMs    Of it: compiling and instantiating the modules.
 * @property {number} publishMs        Of it: the entry hash, the page flags and the records.
 * @property {number} workerMs         Emitting and encoding the translation worker did,
 *     reported apart from `translateMs`, which is the engine thread's own.
 * @property {number} moduleBytes      Wasm bytes built this run.
 * @property {number} [batchModulesHeld]  Stored batches' instances still reachable (held weakly).
 * @property {number} [heldBytes]  Wasm bytes of the modules some running region is in now
 *     (what translated code holds; `moduleBytes` is all made in the run). One that several
 *     executors run whole is counted by the one that pays for it, so a sum has it once.
 * @property {number} [heldElsewhereBytes]  Those it runs too and another executor counts.
 * @property {number} [adoptedBytes]  Of `heldBytes`, the modules read from the store (another
 *     executor's, an earlier run's, or its own let go); the rest each made and holds itself.
 * @property {number} [heldModules]  How many such modules.
 * @property {number} [heldFunctions]  The region functions they hold, a running region's or
 *     one left in its module by a region gone: the wasm engine keeps a record of each.
 * @property {Record<'batch' | 'relinked' | 'adopted', { modules: number, regions: number }>}
 *     [heldKinds]  The held modules by what made them, and the regions running in each kind:
 *     a batch's, a relink of its own, another executor's relink taken from the store.
 * @property {number} [evictions]  Modules let go: past `cacheBytes`, or not entered for `coldMs`.
 * @property {number} [coldMs]  The age a module not entered is let go at (0: never).
 * @property {number} [evictedCold]  Modules let go for not being entered for `coldMs`.
 * @property {number} [evictedColdBytes]  Their wasm bytes.
 * @property {number} [evictedRegions]  Their regions.
 * @property {number} [broughtBack]  Regions of those published again (from the store).
 * @property {{ regions: number, afterSeconds: Record<string, number>,
 *     byTime: Record<string, number>, from: Record<string, number> }} [returns]  Those by the
 *     seconds they were gone, up to each, by the time it was that they had been let go, and by
 *     what they came back in.
 * @property {string} [emitLayout]  The id of the layout translations are made for: the
 *     process's shared one on every executor of a process of several.
 * @property {number} [crossingsAll]  Crossings out of placed modules since the start,
 *     modules gone included (`crossings` counts the running ones only).
 * @property {number} [gathers]  Gatherings of the hottest regions into one module.
 */

/**
 * A connection to a translation worker: a worker of the runtime's own, or one
 * a pool lends it, whose messages run over a port of their own.
 *
 * @typedef {Object} TranslatorPort
 * @property {(message: any, transfer: any[]) => void} post
 * @property {(handler: (data: any) => void) => void} onMessage
 * @property {(handler: (reason: string) => void) => void} onLost
 * @property {() => void} terminate  Ends the connection: the runtime's own worker ends with
 *     it, a lent one goes back to its pool.
 */

/**
 * What was run between two looks: the milliseconds of all of its slices, by what they went to
 * (translated code, slices interpreted for a tenth or more, host calls in either); then of those
 * with no call in them and hardly interpreted the instructions and the time, and the region most
 * of that time went to (`entry`, -1 for none) with its own of both.
 *
 * @typedef {{ translatedMs: number, interpretedMs: number, hostMs: number, instructions: number,
 *     ms: number, entry: number, own: number, ownMs: number }} PaceOver
 */

/**
 * What a runtime answers to the host that composes it.
 *
 * @typedef {Object} Runtime
 * @property {(eip: number, x87Top?: number) => number} entryOf  Function index, or -1.
 * @property {(entry: number) => object | undefined} [recordOf]  The record of the region an
 *     entry is in, for a reader: what the runtime keeps of it while it runs.
 * @property {(entry: number, budget: number) => ExitRecord} run
 * @property {(eip: number, x87Top?: number, hotness?: number) => void} noteHot
 *     A start the interpreter counted hot, with the x87 top a region there is compiled for.
 * @property {(eip: number, x87Top: number) => number} translateAt  The entry there, its code
 *     translated in the call where it has none (`translateFirst`); -1 where there is to be none.
 * @property {(eip: number, count: number, why?: string) => void} refusedFirst  Instructions
 *     interpreted there for that, or for what its region left by.
 * @property {() => void} [readsFaulted]  The program faulted on a page it cannot reach: translated
 *     reads test their pages from now on (`checkReads` left unset).
 * @property {() => void} [runWhole]  Every frame mapped in the space's run has its memory and
 *     keeps it: translated reads test no page until `readsFaulted`.
 * @property {() => void} [runHoled]  A page of the space's run may be away: its reads test their
 *     pages until `runWhole` is told again.
 * @property {(bytes: number) => void} [runTop]  How many of its bytes the space's run holds now:
 *     a read past them leaves for the interpreter, and nothing is translated again.
 * @property {() => void} [runLeft]  The space's frames lie in one run no more (`inRun`): all
 *     translated code reads the frame table from now on.
 * @property {(at: number) => void} [runMissed]  The host's interpreter made the access a region
 *     left before at `at`, which the space's run does not have: a region that keeps missing reads
 *     the frame table from then on, no other.
 * @property {() => boolean} [pastRun]  Whether the program ever had memory past what the run
 *     reaches, whichever executor mapped it.
 * @property {() => boolean} [stacksLoose]  Whether accesses through esp go untested.
 * @property {(said: string) => void} [stackOff]  esp points into memory that is not its
 *     thread's stack: accesses through it are tested from now on, as any other.
 * @property {(said: string) => void} [stackAstray]  A thread's stack does not lie at its place in
 *     the space's run, or is not pinned there: accesses through esp are tested from now on
 *     whenever a page of the run may be away.
 * @property {() => void} [closedReached]  The host's interpreter met a closed page, held for
 *     another thread or the program's own: what a region last left to it was no false alarm.
 * @property {() => boolean} [readsChecked]  Whether translated reads test their pages now.
 * @property {(from?: number, to?: number) => void} [framesWritten]  The host wrote the frame
 *     table's entries of frames [from, to) (all of them unsaid), as it tells page flags:
 *     translated code addresses guest memory flat, with no table read, until an entry is one
 *     flat addressing does not find, and reads through the table from then on.
 * @property {(address: number, x87Top?: number, held?: boolean) => void} missAt  One
 *     untranslated exit to an address at an x87 top; it becomes a candidate once enough land
 *     there at that top -- unless the region left it to the host on purpose (`held`).
 * @property {(at?: number, top?: number, why?: string, registers?: () => number[],
 *     vector?: number) => void} forcedStep  Records one turn
 *     the host forced an interpreted instruction through, for the progress guarantee's
 *     `forcedSteps`, where, at what x87 top and why (`forcedAt`): `why` is the kind of a
 *     region's exit where its `vector` is given, else the reason itself.
 * @property {() => number} work  The work charged to turns past the instructions they
 *     retired - a repeated string instruction is one, whatever it moves - wrapping at 32 bits.
 * @property {(units: number) => void} addWork  As much more of it, the JavaScript interpreter's.
 * @property {(at: number, instructions: number) => void} [interpretedAt]  Instructions the
 *     host interpreted from an address on, for the diagnostics' `interpretedFrom`.
 * @property {() => Promise<number>} translatePending
 *     Regions published; resolves when the batch is instantiated.
 * @property {() => number} [letGoModules]  Lets go every module held, between slices, for a
 *     tool that weighs them: how many.
 * @property {() => void} [releaseModules] Release this runtime's shared code at disposal.
 * @property {(index: number) => void} [executorGone] Another executor's worker ended.
 * @property {() => Promise<void>} flush  Writes the store's own bookkeeping (a directory
 *     store's index) before a run ends.
 * @property {(records: [string, Uint8Array][], nameOf: (key: string) => string)
 *     => [string, Uint8Array][]} [seedRecords]  Of a store's records (name, bytes), the ones
 *     a seed for this translator needs: its region records and the modules they name.
 * @property {(adapter: TranslatorPort) => void} [attachTranslator]  A translation worker lent
 *     by the host's pool: it takes batches of its own once it has answered its first message.
 * @property {(adapter: TranslatorPort) => void} [detachTranslator]  The same worker asked
 *     back: it takes no batch from then on, and goes once the one it holds is answered.
 * @property {() => number} [translatedHere]  The milliseconds emitted on the
 *     machine's own thread, ever, and the times work waited for a worker instead: a pool
 *     reads a rise as a process that wants one
 * @property {(page: number) => void} invalidatePage  A host or guest write into code.
 * @property {(at: number) => void} [codeClosed]  The program closed the page of code at an address,
 *     as its flag says already: here and on the process's other executors nothing made of it runs.
 * @property {(address: number, size: number, own?: boolean) => void} stored  A write over
 *     `[address, address + size)`: the regions made of a byte it changed go; `own` when it is
 *     the program's own store, met by the host's interpreter.
 * @property {(address: number, size: number) => void} codeWritten  A write into code this
 *     executor met: its translations of the pages go, and the process's other executors are
 *     told (`sharedCode`).
 * @property {() => number} takeCodeWrites  The writes into code the process's other executors
 *     met since this one last looked: its translations of those pages go.
 * @property {() => boolean} [codeWaits]  Whether there are such writes to look at.
 * @property {[number, number] | null} [codeWaitsAt]  Where the two words lie that say so: the
 *     switches, which read `switchesTaken` where there are none, and 0 in the other.
 * @property {() => number} [switchesTaken]
 * @property {() => WebAssembly.Table | null} [functionTable]  the one every region is in
 * @property {(entry: (budget: number) => number, entered: () => number,
 *     turnsOf?: WasmInterpreter['turnsOf'], interrupt?: number, runsFrom?: number) => boolean}
 *     [interpretWith]  Cork alone: the interpreter tier in wasm's `entry`, which translated
 *     code then runs at an untranslated exit whose target has no region, going on at the
 *     entry it stops at, rather than leave, and its `entered`, which the translator's own
 *     share leaves out; false when the runtime has no function table to reach it through.
 * @property {(stacks: boolean, until: number, stretches: number, noted: boolean, due: number)
 *     => void} [readyRounds]  What the next rounds of a slice made in the tier's module go by,
 *     where `roundWords` has words for them.
 * @property {(left: number, jumped: boolean, work: number, putOff: boolean) => number} [rounds]
 *     The rounds: a `Round`, and `roundLeft` the exit it stopped at.
 * @property {() => void} [roundsOver]  rounds ended that `rounds` did not make
 * @property {(waiting?: number) => number} [callsWaiting]  how many calls of translated code wait
 *     in wasm, put back as an error left them
 * @property {() => Int32Array | null} [sliceWords]  where a loop that runs slices itself and the
 *     host tell each other of them (`Slices` of cork's `interp-wasm.js`)
 * @property {() => Int32Array | null} [roundWords]  @property {() => ExitRecord} [roundLeft]
 * @property {() => void} [roundEnded]  told where a region spent the slice's budget
 * @property {(seen: (address: number) => boolean,
 *     place?: { at: number, mask: number } | null) => void} [seenWith]  Whether the
 *     interpreters have jumped to an address: a region is formed of code that ran, the rest
 *     ways out (cork's `unrunStops`), and only a callee that ran is batched with its caller.
 *     `place`: the bytes it reads, one per four of code and wrapping past `mask`, where they
 *     lie in the run's memory, for a translator to read.
 * @property {(what: string, since: number, floorMs?: number) => void} [noteStall]
 *     A hold of the engine thread since that `performance.now`, kept when over the floor.
 * @property {(at: number, end: number, interpreted: number, ran: number, eip: number) => void}
 *     [noteSlice]  With `timings`: a slice from `at` to `end` (`performance.now`), its
 *     instructions no translation ran, all of them, and where it began.
 * @property {() => number} [codeRoom]  The bytes of machine code the engine has room for.
 * @property {{ begin: (body: Uint8Array) => boolean,
 *     kept: (send: (body: Uint8Array, n: number) => boolean) => void,
 *     heard: (tell: () => void) => void, figures: () => Record<string, number> }} [knownCode]
 *     What the last run translated, piece after piece while one says that another follows, to be
 *     translated in this one before it is asked for; and the pieces the next one is to begin with,
 *     none where nothing came since (cork's `known-code.js`).
 * @property {(configure: (...pages: number[]) => void,
 *     tell?: (brief: Record<string, any>) => void) => void} [countInterpreted]  With
 *     `interpretedBy`, what the interpreter runs is counted by why it is not translated, and told
 *     every so often.
 * @property {() => number} [workMs]  Its own work, in milliseconds of a million instructions.
 * @property {() => boolean} [awaitsTurn]  Whether something it waits for comes by a turn of this
 *     thread's event loop. Without it every turn may bring something.
 * @property {() => boolean} [slicesSeen]  Whether somebody looks at each slice as it begins and
 *     ends: none runs whole in wasm meanwhile.
 * @property {() => boolean} [readyEnds]  Before a slice whole in wasm: whether it is to be timed.
 * @property {() => boolean} [slicePaced]  Whether somebody looks at how fast regions go: the slice
 *     that begins is then timed for `notePace`.
 * @property {(took: Float64Array, ran: number, interpreted: number, crossings: number,
 *     inCall: boolean) => void} [notePace]
 *     How long such a slice took and how long its calls into the host, the guest code they ran
 *     apart, in a place the caller keeps; its instructions, those no translation ran, how often it
 *     crossed, and whether it was itself run by such a call.
 * @property {() => PaceOver | null} [paceOver]  What was run since the last asking; from then on
 *     slices are timed anew.
 * @property {(page: number) => boolean} holdsPage  Whether a published region spans the page.
 * @property {(page: number) => boolean} pageAsked  Whether code on a page of the space is
 *     translated or asked for: a host's store there is told (`stored`).
 * @property {CheckStackStores} [checkStackStores]  Retire unchecked translations
 *     and test future stack stores, even when the lower block switched first.
 * @property {(page: number) => boolean} [storesTested]  Whether stores test the flags of
 *     this absolute guest page (address divided by 4096, rounded down). The low stack
 *     is shared by code blocks. A high rsp ends unchecked stack stores.
 * @property {(page: number, last: number) => number} untestedFrom  The first page of a range
 *     that `storesTested` answers false for, `last + 1` where none is.
 * @property {(first: number, last: number, written: number[],
 *     untested?: (page: number, last: number) => number) => number} [takeWrites]  Fill
 *     written from its start with the absolute pages from first to last changed or never armed,
 *     and answer how many. Both code blocks share the marks, so a page needs store checks in
 *     both. The write clock accounts for other watches and stores in flight.
 * @property {(address: number, length: number) => void} [markWritten]  Bytes another
 *     thread wrote into guest memory in place: the armed pages they reach are marked.
 * @property {(base: number, size: number) => void} noteStack  A thread's stack: a store
 *     through esp may go untested while no translated code lies on one.
 * @property {(kindOf?: import('@bottlify/cellar').Frames['kindOf']) => EngineDiagnostics}
 *     diagnostics  The whole snapshot, for a report: it
 *     sorts and explains the exit targets, so it is not for a slice.
 * @property {() => number} [newCodeBytes]  Bytes made for code that had none before, all told.
 * @property {() => number[]} [enteredLately]  Each region the program entered lately: its
 *     address and x87 top, one after the other.
 * @property {(eip: number, top: number) => boolean | null} [warm]  Asks for a region ahead of
 *     running it: true once it is here, false where it is not to be had, null till then.
 * @property {() => Record<string, any>} [figures]  Of it, what the engine counts as it runs: no
 *     walk of what it holds, so it may be asked while the program plays.
 * @property {() => Pick<EngineDiagnostics, 'regions' | 'modules' | 'invalidations' | 'heldBytes'
 *     | 'translatedShare' | 'retired' | 'translateMs' | 'exits' | 'transferChecks'>
 *     & { timed: boolean, translateUs: number }} counters
 *     The slice-cheap subset, read by the frame counters every slice: one record the
 *     runtime fills again at each call, read at once and not kept.
 */

/**
 * The one export of an engine package's entry module.
 *
 * @typedef {(env: EngineEnv) => Runtime} EngineFactory
 */
