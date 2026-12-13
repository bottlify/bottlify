/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, Version 2.0
 * See LICENSE for details
 */

/**
 * The cork host: the cpu layer's host over cork's own memory.
 *
 * A `WebAssembly.Memory` of its own, cork's own layout (a 512-byte state block,
 * the guest's RAM after it, cork's tables after that), and the translator's
 * runtime over the two. The slice loop is the translator's entry, or -- where
 * none exists yet -- the interpreter tier of 5.2, which runs cork's own decoder
 * and evaluator over the state block one instruction at a time. An instruction
 * the evaluator has no model for is the engine's no-tier answer, and a fault
 * becomes the host's fault record.
 *
 * Nothing runs before the program: cork's layout has no segment registers and
 * no control registers, flat 32-bit protected mode being all it translates, so
 * the host sets the registers a thread starts with -- esp at the initial stack,
 * eflags reserved-bit set, the x87 control word and the MXCSR at their
 * defaults, every x87 register empty -- and reads eip from the entry vector at
 * the first slice (the loader writes the entry point there after boot).
 *
 * Nothing here imports the cork package statically -- the layer never imports an
 * engine package, so the engine module (`createEngine`, `ownLayout`, the table
 * and page arithmetic) is handed in by `module.js`, which loaded it by URL.
 */

import { FRAME_OUT, FRAME_TRIMMED, RUN_HOLDER, deltaOf, frameDelta, framesBytes, isUnmapped,
    mapFrame,
    markFrameClosed, openAccount, openCharge, openFrames, openQuiet, openWords, quietBytes, reaches,
    bufferReaching, wordsBytes } from '@bottlify/cellar';
import { exceptionName, hostFault } from './faults.js';
import { releasedCode, runsJavaScriptCore } from './gc-nudge.js';
import { captureBlockContext, restoreBlockContext } from './context.js';
import { createPorts } from './ports.js';
import { openTsc } from './tsc.js';
import { markGuest, ownedMemory } from '../../../system/buffers.js';
import { bodiesFile, laidSource, readMapped, writeMapped } from '../../../system/laid-image.js';

/**
 * How a guest's memory is counted in the run's account: by its length where
 * growing a memory makes its pages the tab's at once (JavaScriptCore: a grow
 * made every grown page resident), by what the guest was given elsewhere (V8
 * holds a page only once it is written), as Windows counts a process's commit
 * and not its address space.
 *
 * @param {'length' | 'given' | undefined} asked  `cpu.guestCharge`
 * @returns {boolean} whether by length
 */
export function guestByLength(asked){
    return asked === 'length' || (asked === undefined && runsJavaScriptCore());
}

/**
 * What a byte of a translated module held costs the tab, its own included:
 * the compiled machine code, the engine's metadata for the module, and the
 * translator's records of its regions on the JavaScript heap. Measured on the
 * .NET Framework 4.8's setup in Chrome, five processes standing: 14
 * (`roadmap/decisions.md` A245).
 */
const TRANSLATION_WEIGHT = 14;

/** Register names in the state block's reg32 view, in index order. */
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
/** Long mode's sixteen, as the 64-bit block holds them. */
const REGISTERS64 = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10',
    'r11', 'r12', 'r13', 'r14', 'r15'];

/**
 * How far the counter runs ahead of the guest's clock inside a slice: the
 * clock's own ceiling on one credit, so the two never drift further apart.
 */
const TSC_DRIFT_MS = 16;
/** How many rdtscs in a row read the clocks once (`readTsc`). */
const TSC_LOOK_EVERY = 8;

/** The translator's page flag that closes a page (`PageFlag.INACCESSIBLE`). */
const PAGE_INACCESSIBLE = 1;
/** cork's NO_EXECUTE: a page that reads and runs nothing. */
const PAGE_NO_EXECUTE = 16;
/**
 * A page closed only while another thread reads it where it lies
 * (`holdPages`): the translator has no use for the bit, past its own flags'.
 */
const PAGE_HELD = 128;

/** The default x87 control word: double-extended precision, round to nearest. */
const DEFAULT_CONTROL_WORD = 0x037f;
/** The default MXCSR: every SIMD exception masked. */
const DEFAULT_MXCSR = 0x1f80;
/**
 * eflags after boot: bit 1 is reserved and always set. IF stays clear although
 * a Windows thread reads it set from pushfd: no interrupt is ever delivered
 * (threads are switched on retired instructions, not a timer), and this is the
 * word every program here has started with -- setting IF changes what a program
 * reads from pushfd, a change to make when one is found to look.
 */
const DEFAULT_EFLAGS = 0x2;
/**
 * An interpreted stretch runs a hundred times slower than translated code, so a
 * quantum of it held the engine thread for tens of milliseconds while frames,
 * the translator's answers and the other threads waited. The interpreter runs
 * in chunks of this many instructions, and a slice that has interpreted ends
 * once it has taken `SLICE_MS`, as a time slice would; translated code, which
 * runs a quantum in a fraction of that, is not looked at.
 */
const INTERPRET_CHUNK = 8192;
const SLICE_MS = 8;
/**
 * The rate the guest's own clock runs at (`clock: 'virtual'`): a millisecond a
 * million instructions retired, a guest of a thousand MIPS.
 */
const VIRTUAL_INSTRUCTIONS_PER_MS = 1e6;
/** The flat 32-bit code selector the segments are implicit at. */
const FLAT_CS = 0x08;
/** #UD, the fault an instruction the processor does not know raises. */
const INVALID_OPCODE = 6;
/** #PF. */
const PAGE_FAULT = 14;
/** A Cellar frame no access may read through its entry: paged out or trimmed. */
const FRAME_AWAY = FRAME_OUT | FRAME_TRIMMED;
const GENERAL_PROTECTION = 13;
/** How many of those the diagnostics name. */
const UNTIERED_KEPT = 16;
/**
 * How far the JavaScript interpreter carries a process's hosts before the wasm
 * tier takes over, in their instructions (`wasmInterpreterAfter`'s default),
 * and what a jump target new to a host counts as. The tier's start -- its
 * module compiled, and the optimising compile the wasm engine gives its `run`
 * a few hundred instructions in, once a process -- costs more on one core than
 * the two to four thousand instructions a small program interprets before its
 * loops are translated; new code is what the JavaScript interpreter is slow at
 * (a decode and closures an instruction), so a loader or a table of many small
 * functions hands over within a few dozen new targets, a loop only once it has
 * run the whole stretch.
 */
const WASM_AFTER = 8192;
/**
 * The longest host write into the RAM made a dword at a time (`copyIn`): the
 * structures a call fills in, past which a byte copy is faster and has no
 * thread reading it as it is written.
 */
const WORDWISE_BYTES = 256;
const NEW_TARGET_WORK = 128;
/** The names an engine module must export for this host. */
const ENGINE_EXPORTS = Object.freeze([
    'createEngine', 'ownLayout', 'pagesFor', 'Tables', 'STATE_BLOCK_SIZE',
    'interpret', 'blockState', 'eflagsOf', 'setEflags', 'executorLayout', 'executorBytes',
    'tablesSize', 'blockFields',
    'SHARED_CODE_BYTES', 'WASM_INTERPRETER_STATICS_AT', 'WASM_INTERPRETER_STATICS',
]);

/**
 * @param {number} value
 * @param {number} [width]
 */
const hex = (value, width = 8)=>(value >>> 0).toString(16).padStart(width, '0');

/** How long a space waits for room another space gives (`waitRoom`) before it asks again. */
const WAIT_ROOM_MS = 50;

/**
 * The images a space's process mapped from files (`mapFile`), in its own range past the
 * pages it keeps closed: a generation word, then a slot an image - its serial (0 free)
 * and its description in words (`writeMapped`) - so every executor of the
 * process gives its own opening of the frames the image's source before it touches one.
 */
const IMAGE_SLOTS = 128;
const IMAGE_SLOT_BYTES = 2048;
const IMAGES_BYTES = 64 + IMAGE_SLOTS * IMAGE_SLOT_BYTES;

/**
 * What a range of a space's frames is made from (Cellar's `FrameSource`). After a fill's
 * 'later', `wait` waits a bounded time for its bytes (true: ask again; false: none
 * awaited, the `later` was room; else why they cannot come here); `arrival` answers a
 * promise of their commit where this thread's event loop brings them (null: `wait` does).
 *
 * @typedef {import('@bottlify/cellar').FrameSource
 *     & { wait?: (frame: number) => boolean | string,
 *         arrival?: () => true | Promise<boolean> | null }} RangeSource
 */

/** @typedef {import('../../../system/laid-image.js').MappedFile} MappedFile */

/**
 * A thread's section of a space's quiet (Cellar's): inside it the thread may keep a
 * frame's delta it read, and no frame it may hold is written out or given back.
 * Entered and left in pairs at any depth; `outside` runs a wait with none held, as a
 * thread that waits must not hold back every other thread's evictions. One a thread
 * and quiet, its executors' hosts sharing it: a slot is the thread's identity's.
 *
 * @typedef {{ quiet: import('@bottlify/cellar').Quiet, enter: () => void,
 *     leave: () => void, outside: <T>(work: () => T) => T, close: () => void }} Section
 */

/** This thread's sections, by quiet's memory and place. @type {WeakMap<object, Map<number, Section & { users: number }>>} */
const sections = new WeakMap();

/**
 * This thread's section of the quiet at `at` of `memory`, opened at its first use.
 *
 * @param {WebAssembly.Memory} memory @param {number} at
 * @param {(at: number) => import('@bottlify/cellar').Quiet} open
 * @returns {Section}
 */
function sectionOf(memory, at, open){
    const byAt = sections.get(memory) ?? new Map();
    sections.set(memory, byAt);
    const known = byAt.get(at);
    if (known !== undefined)
    {
        known.users++;
        return known;
    }
    const quiet = open(at);
    const slot = quiet.join();
    let depth = 0;
    /** @type {Section & { users: number }} */
    const section = {
        quiet,
        users: 1,
        enter: ()=>{
            if (depth++ === 0)
            {
                quiet.enter(slot);
            }
        },
        leave: ()=>{
            if (--depth === 0)
            {
                quiet.leave(slot);
            }
        },
        outside: work=>{
            const held = depth;
            if (held > 0)
            {
                depth = 0;
                quiet.leave(slot);
            }
            try
            {
                return work();
            }
            finally
            {
                if (held > 0)
                {
                    quiet.enter(slot);
                    depth = held;
                }
            }
        },
        close: ()=>{
            if (--section.users === 0)
            {
                byAt.delete(at);
                quiet.close();
            }
        },
    };
    byAt.set(at, section);
    return section;
}

/**
 * `memory`'s buffer as far as `end` at least: a stale one another thread's grow left
 * this thread is taken again, and a place past the memory throws.
 *
 * @param {WebAssembly.Memory} memory @param {number} end
 */
export const reaching = (memory, end)=>{
    bufferReaching(memory, end);
    return memory.buffer;
};

/**
 * @typedef {Object} CorkHostConfig
 * @property {any} engine  The cork engine module: `{ createEngine, ownLayout,
 *     pagesFor, Tables, STATE_BLOCK_SIZE }`.
 * @property {number} memorySize   The guest's window: the RAM its address space
 *     reaches, which a growing memory holds only as far as it is given.
 * @property {number} [ramLimit]  What the guest may be given of it in all (images,
 *     stacks, the heap's reach): its RAM, the program's limit; a gift past it is
 *     refused (`chargeGuest`). None where not given.
 * @property {number} [codeBase]   A 64-bit space's (`space`) 4 GiB block the process's code
 *     lies in.
 * @property {{ at: number, size: number }} [hostAlias]  With `codeBase`: the image's span at
 *     its low dword, kept free below 4 GiB; a host access there is the image's (`codeBase`
 *     past it), the pointer a handler reads as `args[i] >>> 0`. The RAM is lent in place
 *     (`ramView`) to nobody then.
 * @property {number} trapPort
 * @property {number} entryVector  Linear address of the dword holding the entry point.
 * @property {number} [thunkBase]  Where the thunk table and its park loop begin.
 * @property {number} initialStack Initial guest ESP.
 * @property {[number, number]} [stack]  The first thread's stack, `[low, high)`, where no
 *     kernel names it (`setContextStack`): a harness running an image alone.
 * @property {import('../engine.js').EngineConfig} [cork]  The translator's config.
 * @property {number} [translationZone]  The bytes the translator may hold, its tables
 *     past the guest's RAM included: under the iOS hack (`crossTailCalls` false) the
 *     runtime is given its part of the rest (`cacheBytes`), elsewhere no ceiling, unless
 *     its config names a figure of its own.
 * @property {number} [noExecuteBelow]  Addresses below this run nothing -- an
 *     instruction fetched there is a page fault -- whatever reads and writes
 *     they answer.
 * @property {number} [space]  A process's address space where it is as large as its RAM
 *           (`memorySize`, the bottle) or larger: no frame is its own address, and a range
 *           the guest is given takes frames of the RAM (`back`), the lowest free, and the
 *           memory, the RAM at most, is as long as the frames given (`roadmap/mmu.md`,
 *           step 7.5). A 64-bit process's is past 4 GiB, a power of two to 64 GiB (cork's
 *           `spaceLayout`). Default the RAM.
 * @property {number} [slotAt]  With `space`, for an executor past the first: where its
 *           process's own range begins (the first executor's `slotAt()`): its first
 *           executor's state page, its tables, its other executors' pages - a run of the
 *           RAM's frames the first executor took.
 * @property {number} [closedBelow]  Addresses below this are no-access: a fetch, a
 *           store or an interpreted read there faults. Zero, the default, closes none.
 * @property {[number, number][]} [readThrough]  Ranges past RAM, [from, to), a read
 *           finds where an untested translated read finds them (`wrappedAddress`),
 *           their stores faulting: a page the host keeps at that place in RAM, the
 *           system's shared page in a RAM short of 0x7FFE0000. Default none.
 * @property {number} [executors]  Executors the memory has room for, each a state page and
 *     tables of its own past the first's (`executorLayout`). Default 1.
 * @property {number} [executor]   Which of them this host is. Default 0, the first, whose state
 *     block is at the start of the memory.
 * @property {WebAssembly.Memory} [memory]  The memory, made by the host of another executor of
 *     the process (`wasmMemory`) -- shared, sized for `executors` -- rather than one of its own.
 * @property {import('@bottlify/cellar').MemoryHandle} [run]  With `space`: the run's memory
 *     as this thread opened it (Cellar's `createMemory`, `openMemory`), its pages the frames.
 * @property {{ memory: WebAssembly.Memory, guestEnd: number, executors?: number,
 *     written?: [number, number][], engine?: { layout: string, ranges: [number, number][] } }}
 *     [reused]  The memory of a process that has gone, taken instead of a new one where it is
 *     the size this host would make: a finished process's memory is freed only by a garbage
 *     collection nothing prompts, and a parent starting one short-lived child after another
 *     would otherwise hold one memory per child. Below `guestEnd` the guest may have written;
 *     above it the guest's memory is as it was made. `written`: the guest ranges zeroed at
 *     the start, the rest below `guestEnd` left for the host to zero as it hands it out
 *     again; without it everything below `guestEnd` is zeroed at the start. `executors`: how
 *     many executors' pages, from the first, may hold the gone process's state (its
 *     `executorsTouched`), each zeroed as it opens; all when absent. `engine`: where the gone
 *     process's engine pages lay (its `engineLeft`): laid out elsewhere, they are zeroed at
 *     the start and every executor's as it opens.
 * @property {import('../../cache/account.js').RunAccounts} memoryBudget  The run's accounts
 *     (`createRunAccount`): a memory made here, and every page it grows by, is taken from the
 *     machine's as `guest`; the engine's tables from the tab's as `engine`, the modules as
 *     `translation`. A grow the machine cannot cover, once its keeper let cold bodies go for
 *     it (`memoryRoom`), is refused as one past the ceiling is, and said (`onMemoryRefused`).
 *     A test's: `testAccount` (`cpu/testing.fixture.js`).
 * @property {((bytes: number) => boolean) | null} [memoryRoom]  Room made in the machine's
 *     account for `bytes` more (the run's cache's keeper, here or across the link; an executor's,
 *     across its link to the process)
 * @property {(refusal: { kind: string, bytes: number, used: number, limit: number | null,
 *     past?: boolean }) => void} [onMemoryRefused]  a take the account refused once room was
 *     asked for, or the translator's taken past it (`past`)
 * @property {import('@bottlify/cellar').PageFile | null} [pageFile]  Where a space's cold
 *     frames go and come back from (the run's cache's keeper, here or across its link);
 *     none: no frame of this thread's goes out or comes back
 * @property {((name: string) => { with: <T>(key: string, read: (body: Uint8Array) => T,
 *     options?: { wait?: boolean }) => T | undefined,
 *     waitFor?: (key: string, timeoutMs: number) => boolean,
 *     waitForAsync?: (key: string, timeoutMs: number) => Promise<boolean> }) | null}
 *     [cacheSpace]  A space of the run's cache by its name, read in place: where an image
 *     mapped from a file is read (`mapFile`)
 * @property {(space: string, key: string) => boolean} [warmBody]  A body of a space an
 *     image's frame is filled from, brought back by the thread that can (an executor's,
 *     across its link to the process): true where it is here now; false where it was
 *     asked for and comes later, its access's thread parked on it (`frameComing`)
 * @property {boolean} [waitForBodies]  Whether a body `warmBody` asked for comes through
 *     another thread (an executor's, the process fetching it), so a fill waits for it by
 *     name here rather than park its thread
 * @property {(space: string, key: string) => boolean | null} [bringBody]  A body fetched
 *     again and waited for on this thread where another thread fetches it (the process's,
 *     its bundle fetched on the run's thread), so a host call that touches it waits as a
 *     guest access does: whether it is here now; null where only this thread's event
 *     loop fetches it
 * @property {(detail: string) => void} [onLoss]  Says what the guest lost (a frame that
 *     could not come back); without it the loss throws
 * @property {'length' | 'given'} [guestCharge]  How the guest's memory is counted
 *     against the machine's (`guestByLength`): its length, or what it was given.
 * @property {number} [memoryHolder]  The holder of the run's account this process
 *     takes on, given back whole as it is gone.
 * @property {{ left: number }} [memoryCredit]  What the run took of the machine's memory for
 *     this process's start (`roomForProcess`): its memory and its grows draw on it first, so a
 *     start never finds the machine full half way.
 * @property {import('./tsc.js').TscPlace} [tsc]  The time-stamp counter every executor of
 *     the process shares, in the run's memory (`tsc.js`; with `run`): the guest's clock as
 *     the process last published it, and the last count any of them read.
 * @property {{ simd: boolean, tailCalls: boolean, sharedMemory: boolean,
 *     defaultNaNNegative: boolean }} [features]  What the engine translates for in place of
 *     what it finds in this host's: the tests run here what another host's translator makes.
 * @property {{ everyMs: number, bytes: number } | false} [gcNudge]  How the threads holding
 *     the guest's memory bring JavaScriptCore's collections forward (`gc-nudge.js`), as the
 *     process settled it; an executor's worker nudges by it.
 * @property {{ at: number, span: number, heapAt?: number,
 *     others?: { at: number, span: number } }} [engineArea]
 *     A range of the guest's own space the process keeps from the program, `at` a MiB
 *     boundary: the memory then grows as the guest is given more (`growTo`), the engine's
 *     tables and other executors' pages kept there, where the whole `memorySize` was committed
 *     at the start. With `others`, the other executors' pages lie there instead, apart, and the
 *     memory reaches them as each opens (`makeRoomFor`): it starts holding the first range.
 *     Only over shared memory, for a 32-bit process and a `memorySize` a power of two; a fixed
 *     memory otherwise.
 *     `heapAt`, where the program's heap begins, sizes the window with the RAM past it.
 * @property {32 | 64} [bits]  64 for a long-mode (x86-64) process: the engine's 64-bit state
 *     block, run on its long-mode interpreter, on one executor. Default 32.
 */


/** The frame an address lies in, of a space past 4 GiB too. @param {number} address */
const frameOf = address=>Math.floor(address / 0x10000);
/** The page an address lies in, of a space past 4 GiB too. @param {number} address */
const pageOf = address=>Math.floor(address / 4096);

/**
 * The rate cork's time-stamp counter advances at, in MHz, which is the speed
 * the machine reports everywhere else too -- the registry's `~MHz` and CPUID
 * leaves 0x15 and 0x16 -- because a program turns rdtsc deltas into seconds with it. A
 * machine's era is read off this figure: a program that finds 1 GHz picks the
 * settings it ships for the slowest machine it supports.
 */
export const CORK_TSC_MHZ = 3000;

/** The least a runtime is given to hold its modules in: its own `cacheBytes` 0 would be none. */
const LEAST_CACHE = 8 << 20;

/** The bytes of a word that are not zero, as their top bits. @param {number} word */
const nonzeroBytes = word=>(((word & 0x7f7f7f7f) + 0x7f7f7f7f) | word) & 0x80808080;

/**
 * Halves every hot count, four to a word, `halvings` times over: a count is then a
 * rate (`hotDecay`). A count that was not zero stays 1 at least - a region is formed
 * of the code that ran (`seenWith`), and a start halved to nothing read as never run,
 * cutting regions there. A word of zeros is left unwritten: its page may never have
 * been touched.
 *
 * @param {Uint32Array} words @param {number} halvings  1 to 8
 */
export function halveCounts(words, halvings){
    const kept = (0xff >>> halvings) * 0x01010101;
    for (let at = 0; at < words.length; at++)
    {
        const word = words[at];
        if (word !== 0)
        {
            const halved = (word >>> halvings) & kept;
            words[at] = halved | ((nonzeroBytes(word) & ~nonzeroBytes(halved)) >>> 7);
        }
    }
}

/**
 * The count a start becomes a translation candidate at (`hotThreshold`), held to the
 * highest power of two a count's byte holds: past it no count would ever reach it.
 *
 * @param {{ hotThreshold?: number } | undefined} cork
 */
const hotThresholdOf = cork=>Math.min(cork?.hotThreshold ?? 64, 128);

/**
 * An executor's part of what its process's translators may hold of their
 * modules: each executor's runtime makes instances of its own, so the zone is
 * split, not given whole to each. One executor (a phone's) holds it all. With
 * more, the process's own executor, which runs the main thread and every
 * thread bound to the host, takes three quarters and the others share the
 * rest: a half each way had the process's own let its modules go and bring
 * them back thousands of times a run (the Doom 3 demo, four executors) while
 * the others held little. Never less than `LEAST_CACHE`, which a zone the
 * tables leave too little of goes past (the run's zones table says so).
 *
 * @param {number} bytes  the zone less the engine's tables
 * @param {number} executors
 * @param {number} executor
 */
export function cacheShare(bytes, executors, executor){
    const share = executors <= 1 ? bytes
        : executor === 0 ? bytes * 3 / 4 : bytes / 4 / (executors - 1);
    return Math.max(LEAST_CACHE, Math.floor(share));
}

/** The run's charge for the modules kept for its processes, by its tab's account. @type {WeakMap<object, ReturnType<typeof openCharge>>} */
const sharedCharges = new WeakMap();

/**
 * What the translator's modules kept for every process of a run are taken from:
 * the run's own part of the tab's account (`RUN_HOLDER`), one charge for the
 * run, so its processes share one keeping and another run on the same store
 * keeps its own (`sharedModulesOf`).
 *
 * @param {import('../../cache/account.js').RunAccounts} budget  the run's (`memoryBudget`)
 */
export function runSharedCharge(budget){
    let charge = sharedCharges.get(budget.tab);
    if (charge === undefined)
    {
        charge = openCharge(openAccount(budget.tab, { holder: RUN_HOLDER }), 'translation',
            TRANSLATION_WEIGHT);
        sharedCharges.set(budget.tab, charge);
    }
    return charge;
}

/**
 * Builds the cork host over a memory of its own.
 *
 * @param {CorkHostConfig} config
 */
export function createCorkHost(config){
    const { engine, memorySize, trapPort, entryVector, initialStack, stack, cork: corkConfig,
        closedBelow = 0, readThrough = [], noExecuteBelow = 0, executors = 1,
        executor = 0, memory: given, reused, tsc, features, translationZone, bits = 32,
        codeBase = 0, hostAlias, memoryBudget, memoryCredit,
        memoryHolder, memoryRoom = null, onMemoryRefused, guestCharge, ramLimit = Infinity,
        space = memorySize, slotAt, run: runMemory } = config;
    const long = bits === 64;
    /**
     * A space larger than the RAM (`space`): the memory is the run's (`run`), grown as its
     * frames are given (Cellar's pages), and the process's own range - its state page,
     * tables, other executors' pages - a run of those frames.
     */
    // A space as large as the RAM (a 2 GiB bottle) is one too: its frames lie anywhere.
    const spaced = config.space !== undefined && space >= memorySize
        && config.engineArea === undefined && typeof engine?.nullFrameOf === 'function';
    /**
     * The run's memory as this thread opened it, where `what` - something this executor
     * shares with the others - lies: thrown where none was given.
     *
     * @param {string} what @returns {import('@bottlify/cellar').MemoryHandle}
     */
    const runOf = what=>{
        if (runMemory === undefined)
        {
            throw new Error(`cpu: ${what} lies in the run's memory, and none was given (\`run\`)`);
        }
        return runMemory;
    };
    if (spaced && runMemory === undefined)
    {
        throw new Error('cpu: the frames of a space are pages of the run memory (`run`), and'
            + ' none was given');
    }
    // Whether the guest's memory counts by its length, not by what it was given: a
    // space, whose memory is as long as the frames it was given, by those.
    const byLength = guestByLength(guestCharge) && !spaced;
    const told = onMemoryRefused ?? (()=>{});
    /** Says what the guest lost; without a listener the loss throws. @param {string} detail */
    const lose = config.onLoss ?? (detail=>{
        throw new Error(`cpu: ${detail}`);
    });
    /** The machine's memory this process's grows are taken from. */
    const machine = openAccount(memoryBudget.machine, { holder: memoryHolder, room: memoryRoom,
        onRefused: told });
    /** The tab's: the engine's tables and the translator's modules, never the guest's room. */
    const tab = openAccount(memoryBudget.tab, { holder: memoryHolder, onRefused: told });
    /**
     * The machine's memory as this process takes it: what the run took for its
     * start first, then the machine's own.
     */
    const machineBudget = {
        ...machine,
        /** @param {number} bytes @param {string} [kind] */
        take(bytes, kind = 'guest'){
            const credit = memoryCredit ?? { left: 0 };
            const drawn = Math.min(credit.left, bytes);
            if (bytes - drawn > 0 && !machine.take(bytes - drawn, kind))
            {
                return false;
            }
            credit.left -= drawn;
            return true;
        },
        /** @param {number} bytes @param {string} [kind] */
        give: (bytes, kind = 'guest')=>machine.give(bytes, kind),
    };
    // An image past 4 GiB as the host is handed it: a pointer's low dword (a handler
    // reads `args[i] >>> 0`). The image's span below 4 GiB is kept free (`app.js`), so a
    // host access there is the image's, in the block from `codeBase`.
    const aliasFrom = hostAlias?.at ?? 0;
    const aliasTo = hostAlias === undefined ? 0 : aliasFrom + hostAlias.size;
    /** @param {number} address */
    const hostAt = address=>(address >= aliasFrom && address < aliasTo ? address + codeBase
        : address);
    // Long mode (`long`): the 64-bit block, the shared runtime's regions at its width
    // and the long-mode interpreter.
    if (long && typeof engine?.interpret64 !== 'function')
    {
        throw new Error('cpu: a 64-bit process runs on an engine with a long-mode interpreter');
    }
    // Where code may run from: a closed range runs nothing either.
    const runsFrom = Math.max(closedBelow, noExecuteBelow) >>> 0;
    for (const name of ENGINE_EXPORTS)
    {
        if (engine?.[name] === undefined)
        {
            throw new Error(`cpu: the cork engine module does not export ${name}`);
        }
    }
    const { createEngine, ownLayout, pagesFor, Tables, STATE_BLOCK_SIZE, interpret, blockState,
        eflagsOf, setEflags, WasmExit, executorLayout, executorBytes, tablesSize,
        blockFields, WASM_INTERPRETER_STATICS_AT, WASM_INTERPRETER_STATICS } = engine;
    if (!(executor >= 0 && executor < executors))
    {
        throw new Error(`cpu: executor ${executor} of ${executors}`);
    }
    // How long an interpreted slice may take: a test's own where it names one
    // (`EngineConfig`), so its slices are cut by instructions alone.
    const sliceMs = corkConfig?.sliceMs ?? SLICE_MS;
    // The clock the host and its translator decide by (`EngineConfig.clock`): the
    // machine's, or the guest's own, the instructions it retired (`virtualNow`).
    const virtualClock = corkConfig?.clock === 'virtual';

    // The guest RAM is the whole memorySize; the tables and the state block are
    // memory of cork's own beside it, not carved out of the guest's. `own` is
    // the first executor's layout.
    // The entry hash's slots are the engine's own unless the config names a size.
    // Guest RAM from the memory's start: a Windows program maps nothing in its
    // first 64 KiB, where the state page lies instead (`ownLayout`), and RAM
    // addressed from 0 is shorter code on arm64. An engine whose layout has no
    // such choice keeps its own.
    // A space (`spaced`): the state page and the tables in the process's own range of
    // frames, nothing of the engine's in the guest's space - laid out at 0 here to size
    // the range, then where the range is taken. A 64-bit one is past 4 GiB (cork's
    // `spaceLayout`), the code in the 4 GiB block from `codeBase`.
    const layoutOptions = { ramSize: memorySize, processors: executors, ramBase: 0,
        // A run's memory past 4 GiB is a memory64, its entries 8 bytes: cork reads them so.
        ...(spaced ? { stateAt: 0, address: /** @type {NonNullable<typeof runMemory>} */ (
            runMemory).address, entryBytes: runMemory?.entryBytes } : {}),
        ...(long ? { bits } : {}),
        ...(long && spaced ? { space, codeBase } : {}),
        ...(corkConfig?.hashSlots ? { hashSlots: corkConfig.hashSlots } : {}) };
    // Long mode's RAM may reach the whole 4 GiB only in a memory that grows,
    // which keeps the window's last page from it (`longLayout`): the layout the
    // tables are sized by is laid out short of it until that is known.
    const wholeWindow = long && !spaced && memorySize > 2 ** 32 - 4096;
    let own = ownLayout(wholeWindow ? { ...layoutOptions, ramSize: 2 ** 32 - 4096 }
        : layoutOptions);
    const blockSize = long ? engine.STATE_BLOCK_SIZE_64 : STATE_BLOCK_SIZE;
    // The guest's addresses the state page and the wasm interpreter's statics
    // past it hold: closed to the program for good. Its first page stays open,
    // where a read through a null pointer finds zeroes as on a page nobody
    // maps, and so does the rest of the range, as the program's. None where the
    // state page lies past the RAM.
    const enginePages = own.ramBase === 0 && !spaced
        ? { from: own.regs, to: own.regs + WASM_INTERPRETER_STATICS_AT + WASM_INTERPRETER_STATICS }
        : { from: 0, to: 0 };
    /** Whether the engine holds a guest address. @param {number} address */
    const engineHolds = address=>engineRanges.some(range=>address >= range.from
        && address < range.to);
    const tables = tablesSize(own);
    // A profiling run (`blockProfile`) has the block profile past the tables,
    // and the interpreter tier in wasm its hot counts past that.
    const profileSize = import.meta.BOTTLIFY_DIAGNOSTICS !== false && corkConfig?.blockProfile
        ? Tables.BLOCK_PROFILE_SIZE : 0;
    const wasmWanted = typeof engine.createWasmInterpreter === 'function'
        && corkConfig?.wasmInterpreter !== false;
    const past = tables + profileSize + (wasmWanted ? engine.WASM_INTERPRETER_AREA : 0);
    // Every other executor's: its state page, its tables and what lies past them.
    const executorPages = Math.ceil((executorBytes(own) - tables + past) / 65536);
    const sharedPages = executors > 1 ? Math.ceil(engine.SHARED_CODE_BYTES / 65536) : 0;
    /**
     * The guest's memory, where this host makes it: shared, so another worker -- an
     * executor, the graphics worker, the sound worklet -- reads and writes it in place.
     *
     * @param {number} initial @param {number} maximum  in wasm pages
     */
    const newGuestMemory = (initial, maximum)=>ownedMemory({ layer: 'cpu',
        purpose: 'guest memory', kind: 'guest' }, { initial, maximum, shared: true });
    /** A space's memory and its account of frames (`spaced`), the run's; null elsewhere. */
    const spaceMemory = spaced ? /** @type {NonNullable<typeof runMemory>} */ (runMemory).memory
        : null;
    const spacePages = spaced ? /** @type {NonNullable<typeof runMemory>} */ (runMemory).pages
        : null;
    /** The frames of the space's frame table, and the bytes of its bits of pages kept closed. */
    const spaceTop = long && spaced ? space : 2 ** 32;
    const spaceFrames = spaceTop / 0x10000;
    const keptClosedWords = spaceFrames * 16 / 32;
    const keptClosedBytes = wordsBytes({ count: keptClosedWords });
    /** What the process keeps in its own range past its tables: those bits, its images. */
    const keptBytes = keptClosedBytes + IMAGES_BYTES;
    /**
     * The space's frames' head (Cellar's `openFrames`) and its threads' quiet words, the
     * last pages of the process's own range: a slot of quiet for each thread of the run.
     */
    const quietSlots = spaced ? /** @type {NonNullable<typeof runMemory>} */ (runMemory)
        .identities.count : 0;
    const framesHead = spaced ? framesBytes(spaceFrames,
        /** @type {NonNullable<typeof spacePages>} */ (spacePages).count) : 0;
    const framesPages = spaced ? Math.ceil((framesHead + quietBytes(quietSlots)) / 65536) : 0;
    // A space whose code block lies past 4 GiB: the block below it, where the system's
    // libraries, the heap and a JIT's pages lie, is translated by a runtime of its own
    // (`twoBlockRuntime`), its tables past everything of the first's.
    const lowWanted = long && spaced && codeBase !== 0 && executors === 1
        && corkConfig?.lowBlock !== false;
    const lowPages = lowWanted ? Math.ceil(tables / 65536) : 0;
    /** The bytes of the process's own range: its first executor's pages, the others', their record. */
    const slotBytes = !spaced ? 0 : (pagesFor(own, past + keptBytes)
        + (executors - 1) * executorPages + sharedPages + lowPages + framesPages) * 65536;
    /**
     * Where the process's own range begins: a run of frames its first executor takes.
     *
     * @type {number | undefined}
     */
    let stateAt;
    if (spacePages !== null)
    {
        if (executor === 0)
        {
            // Pages of the guest's memory, the bottle's: the machine's to count, as the
            // frames and the cache's segments beside them are, so its account has room
            // only where the pages have it.
            if (!machineBudget.take(slotBytes))
            {
                throw Object.assign(new Error(`cpu: the machine's memory has no room for a`
                    + ` process's tables (${slotBytes} bytes)`), { code: 'MACHINE_MEMORY' });
            }
            // Counted, and still no run: the pages have none free in a row, or the host
            // would not grow the memory to it.
            const run = spacePages.takeRun(slotBytes / 65536);
            if (run === null)
            {
                machineBudget.give(slotBytes);
                throw Object.assign(new Error(`cpu: no run of ${slotBytes} bytes for a process's`
                    + ' tables: the run pages have none in a row, or the host would not grow'
                    + ' its memory'), { code: 'MACHINE_MEMORY' });
            }
            stateAt = run.page * 65536;
            // Placed: the frames keep their head in it, and never take it for a frame.
            spacePages.placed(run.page, slotBytes / 65536);
            // Frames another held once: the tables are zero as a runtime starts on them.
            if (run.given.length > 0)
            {
                new Uint8Array(/** @type {WebAssembly.Memory} */ (spaceMemory).buffer)
                    .fill(0, stateAt, stateAt + slotBytes);
            }
        }
        else if (slotAt === undefined)
        {
            throw new Error('cpu: another executor of a space is told where its process\'s'
                + ' range is (`slotAt`)');
        }
        else
        {
            stateAt = slotAt;
        }
        own = ownLayout({ ...layoutOptions, stateAt });
    }
    // A growing memory (`engineArea`): the first executor's tables, the other
    // executors' pages and their shared record in a range of the guest's own
    // space the process keeps from the program, RAM at 0 up to a ceiling of
    // `memorySize`, and the memory holding only the RAM the guest has been given,
    // grown as it is given more (`growTo`) -- where a memory of the whole RAM was
    // committed by every process at its start. Only over shared memory, whose
    // growth leaves every view taken as it was; a RAM a power
    // of two; an engine that knows the layout (`WRAP_SLACK`). Long mode's 4 GiB
    // layout too.
    const area = config.engineArea;
    // Where the other executors' pages lie apart from the first's (`others`), the
    // first's range holds its tables and the record they share; otherwise all
    // of them, the record last.
    const apart = area?.others;
    const othersBytes = (executors - 1) * executorPages * 65536;
    const areaBytes = Math.ceil(past / 65536) * 65536 + sharedPages * 65536
        + (apart ? 0 : othersBytes);
    const growing = area !== undefined && typeof engine.WRAP_SLACK === 'number'
        && (memorySize & memorySize - 1) === 0
        && area.at % 0x100000 === 0 && area.at >= 0x100000 && areaBytes <= area.span
        && area.at + areaBytes <= memorySize
        && (apart === undefined || (apart.at % 0x100000 === 0 && othersBytes <= apart.span
            && apart.at >= area.at + areaBytes && apart.at + othersBytes <= memorySize));
    /**
     * The RAM a growing memory always holds: up to its engine's range, a power
     * of two -- the first executor's range alone where the others' lie apart,
     * which the memory reaches as each opens (`makeRoomFor`).
     */
    const ramFloor = growing
        ? Math.max(0x100000, 2 ** Math.ceil(Math.log2(area.at + areaBytes))) : memorySize;
    if (growing)
    {
        own = ownLayout({ ...layoutOptions, tablesAt: area.at, ramFloor });
    }
    else if (wholeWindow)
    {
        throw new Error('cpu: long mode\'s whole 4 GiB is RAM only in a memory that grows'
            + ' (`engineArea`)');
    }
    /** The engine's range inside the guest's space, empty where it has none. */
    const engineArea = growing ? { from: area.at, to: area.at + areaBytes } : { from: 0, to: 0 };
    /** The other executors' pages where they lie apart from the first's, empty otherwise. */
    const othersArea = growing && apart ? { from: apart.at, to: apart.at + othersBytes }
        : { from: 0, to: 0 };
    // Long mode's last page of the 4 GiB window, which a growing layout counts
    // as RAM (`longLayout`): kept from the guest, so a store window crossing
    // 4 GiB still faults by its flag alone.
    const windowEnd = long && !spaced && memorySize === 2 ** 32
        ? { from: 2 ** 32 - 4096, to: 2 ** 32 } : { from: 0, to: 0 };
    /** Every guest range the engine holds, in address order: closed to the program. */
    const engineRanges = [enginePages, engineArea, othersArea, windowEnd]
        .filter(range=>range.to > range.from).sort((a, b)=>a.from - b.from);
    // Every field from the start of a state block, as the block's views read
    // it: the same on every executor, whose blocks a thread's context moves
    // between (`blockLayout`).
    const inBlock = blockFields(own);
    /**
     * Where a space keeps a bit for each page of the space the program closed while its
     * frame was not backed (`keptShut`): in the process's own range, past its first
     * executor's tables; -1 elsewhere.
     */
    const keptAt = stateAt === undefined ? -1 : own.tables + past;
    const firstPages = growing ? Math.ceil((own.tables + past) / 65536)
        : pagesFor(own, past + (keptAt < 0 ? 0 : keptBytes));
    const fixedPages = firstPages + (executors - 1) * executorPages + sharedPages + lowPages;
    const lowLayout = lowWanted
        ? ownLayout({ ...layoutOptions, stateAt, codeBase: 0, tablesAt: firstPages * 65536 })
        : null;
    /** Where an executor's state page begins. @param {number} index */
    const executorBase = index=>(index === 0 ? own.regs
        : othersArea.to > othersArea.from ? othersArea.from + (index - 1) * executorPages * 65536
            : (firstPages + (index - 1) * executorPages) * 65536);
    const stateBase = executorBase(executor);
    const layout = executor === 0 ? own : executorLayout(own, stateBase, executor);
    const wasmArea = layout.tables + tables + profileSize;
    // Past every executor's pages, the record they keep together of who holds
    // code where and which stores reached it (`shared-code.js`).
    const sharedAt = executors < 2 ? -1
        : othersArea.to > othersArea.from ? firstPages * 65536
            : (firstPages + (executors - 1) * executorPages) * 65536;
    // A growing memory starts with its floor and the slack past it, and may
    // grow to its whole RAM's (wasm's 4 GiB at most).
    const pages = growing ? (ramFloor + engine.WRAP_SLACK) / 65536 : fixedPages;
    // A growing memory's window holds the RAM where the program is given it: the
    // heap's start, the RAM past it and the engine's ranges, in a power of two
    // (the wrap mask). The RAM bounds what the guest is given in bytes
    // (`chargeGuest`), as Windows bounds commits, not addresses. No larger: a
    // reservation is the browser's to grant out of what every other buffer of
    // the page needs too (an iPhone's Safari refused a cache segment beside a
    // 2 GiB one); and halved where the browser grants less.
    let ramCeiling = !growing || !Number.isFinite(ramLimit) ? memorySize
        : Math.min(memorySize, Math.max(ramFloor, 2 ** Math.ceil(Math.log2((area?.heapAt ?? 0)
            + ramLimit + areaBytes + othersBytes))));
    const maximumUnder = (/** @type {number} */ top)=>(growing
        ? Math.min(65536, (top + engine.WRAP_SLACK) / 65536) : pages);
    /** Why the browser would not reserve the RAM's whole maximum; null where it did. */
    let ceilingRefusedBecause = /** @type {string | null} */ (null);
    const makeMemory = ()=>{
        for (;;)
        {
            try
            {
                return newGuestMemory(pages, maximumUnder(ramCeiling));
            }
            catch (e){
                if (!(e instanceof RangeError) || !growing || ramCeiling / 2 < ramFloor)
                {
                    throw e;
                }
                // What the guest may reach is lower from now on: said, with why.
                ceilingRefusedBecause = e.message;
                ramCeiling /= 2;
            }
        }
    };
    if (!spaced && given !== undefined && given.buffer.byteLength < pages * 65536)
    {
        throw new Error(`cpu: a memory of ${given.buffer.byteLength} bytes has no room for`
            + ` ${executors} executors`);
    }
    // A growing memory takes a gone one that holds at least its floor: the same
    // ceiling, and what the other grew to is kept, closed past the floor.
    const taken = !spaced && given === undefined && reused !== undefined
        && (growing ? reused.memory.buffer.byteLength >= pages * 65536
            : reused.memory.buffer.byteLength === pages * 65536)
        ? reused.memory : undefined;
    // A memory made here is the machine's to give: refused past it, as a
    // process Windows cannot find the memory for fails to start. A taken one
    // is held already, by the process that left it.
    if (given === undefined && taken === undefined && byLength)
    {
        if (!machineBudget.take(pages * 65536))
        {
            throw Object.assign(new Error(`cpu: the machine's memory has no room for a process`
                + ` (${pages * 65536} bytes wanted, ${machineBudget.figures().used} of`
                + ` ${machineBudget.figures().limit} held)`), { code: 'MACHINE_MEMORY' });
        }
    }
    // A memory handed from another thread is the same program's: the copy guard is told here too.
    const memory = markGuest(spaceMemory ?? given ?? taken ?? makeMemory());
    // The memory past the guest's RAM, or a growing memory's engine range: the
    // engine's tables and pages for every executor, which the translator's zone
    // holds before any module of it.
    const engineBytes = spaced ? slotBytes
        : growing ? areaBytes + othersArea.to - othersArea.from
            : memory.buffer.byteLength - own.ramBase - memorySize;
    // Where the guest counts by what it was given, the first executor's tables
    // are the engine's, written as it translates (the others' as each opens).
    if (!byLength && !spaced && executor === 0
        && !tab.take(growing ? areaBytes : engineBytes, 'engine'))
    {
        throw Object.assign(new Error('cpu: the tab\'s memory has no room for a'
            + ' process\'s tables'), { code: 'MACHINE_MEMORY' });
    }
    // A ceiling only where the iOS hack runs (`crossTailCalls` false): a phone's tab is
    // what it is for. Elsewhere it let a desktop's other executors, a sixteenth of the
    // zone each, let modules go and bring them back without end: CoD4 on four cores
    // fell from 58 to 42 frames a second in its menu, under one core's 61.
    // The translator's modules taken from the tab's account, each byte weighed
    // for what holding it costs past itself (`TRANSLATION_WEIGHT`): never from
    // the guest's room. A take refused here is no loss: the translator lets its
    // coldest modules go for it, and what it still cannot do without is taken
    // past the account (`overdraw`), which is one.
    const translationCharge = openCharge(openAccount(memoryBudget.tab, { holder: memoryHolder,
        onOverdrawn: refusal=>told({ ...refusal, past: true }) }),
    'translation', TRANSLATION_WEIGHT);
    // The modules kept for every runtime sharing the run's store are the run's:
    // they outlive this process, in the run's thread where the store is (a
    // worker's store is its process's alone and keeps none), so they are taken
    // from the run's own part, once, and from no process running them.
    // One for the run, so every process of it finds the run's keeping.
    const sharedCharge = runSharedCharge(memoryBudget);
    const cacheBytes = corkConfig?.cacheBytes
        ?? (translationZone === undefined ? undefined
            : corkConfig?.crossTailCalls !== false ? 0
                : cacheShare(translationZone - engineBytes, executors, executor));
    /**
     * The engine's bytes executor `index` keeps, [from, to): the first's tables
     * and what lies past them, its state page with them where that is past the RAM
     * (else in the guest's first 64 KiB), another's state page, tables and past.
     *
     * @param {number} index
     */
    const executorRange = index=>(index === 0
        ? { from: stateAt ?? own.tables, to: firstPages * 65536 }
        : { from: executorBase(index), to: executorBase(index) + executorPages * 65536 });
    /** The record the executors keep together, empty for a process on one. */
    const sharedRange = sharedAt < 0 ? { from: 0, to: 0 }
        : { from: sharedAt, to: sharedAt + sharedPages * 65536 };
    /**
     * The executors, from the first, whose pages a gone process may have left
     * its engine's state in: zeroed as each opens (`makeRoomFor`), not all at
     * the start -- a process that never opens one leaves its pages untouched,
     * where zeroing them made every executor's 19 MiB resident.
     */
    /**
     * Where the engine's pages lie, for whether a gone process's lay where this
     * one's do: the executors' ranges, from the first, and the shared record.
     */
    const engineLayout = [executorRange(0).from, executorRange(0).to, executors,
        executors > 1 ? executorRange(1).from : 0, executorPages, sharedRange.from].join(':');
    /** The gone process's engine lay where this one's does: its executors' pages are known. */
    const sameEngine = reused?.engine === undefined || reused.engine.layout === engineLayout;
    const dirtyExecutors = taken === undefined ? 0
        : sameEngine ? Math.min(executors, Math.max(1, reused?.executors ?? executors))
            : executors;
    /** The executors this process made room for, the first among them. */
    const readied = new Set([0]);
    if (taken !== undefined)
    {
        // A new memory is zero; this one is made so where it was used: its
        // state block and the guest's RAM where the guest wrote, past the RAM,
        // and the first executor's tables and the record the executors keep
        // together. Another executor's are zeroed when it opens. Where the host
        // names the ranges to zero now (`written`), the rest of what the guest
        // was given is the host's to zero as it hands it out again; otherwise
        // all of it up to `guestEnd`.
        const bytes = new Uint8Array(memory.buffer);
        /** @param {number} from @param {number} to */
        const zero = (from, to)=>bytes.fill(0, Math.max(0, from),
            Math.max(0, Math.min(to, bytes.length)));
        const written = reused?.written;
        if (written === undefined)
        {
            const guestEnd = Math.min(Math.max(reused?.guestEnd ?? memorySize, 0), memorySize);
            zero(0, own.ramBase + guestEnd);
        }
        else
        {
            // The guest's first 64 KiB, the state page among them.
            zero(0, Math.max(0x10000, own.ramBase, enginePages.to));
            for (const [from, to] of written)
            {
                zero(own.ramBase + from, own.ramBase + to);
            }
            // A gone process's engine laid out elsewhere: its pages wherever they were.
            for (const [from, to] of sameEngine ? [] : reused?.engine?.ranges ?? [])
            {
                zero(from, to);
            }
        }
        if (!growing)
        {
            bytes.fill(0, own.ramBase + memorySize, executorRange(0).to);
        }
        for (const range of [executorRange(0), sharedRange])
        {
            bytes.fill(0, range.from, range.to);
        }
    }

    // A fixed memory (initial === maximum) never detaches its buffer, and a
    // growing one is shared, whose growth leaves every view as it was: the
    // views over the engine's pages are taken once. Those over the RAM are
    // taken again as the memory grows (`fitRam`).
    const stateBuffer = reaching(memory, Math.max(stateBase + blockSize, layout.regs + 128,
        layout.xmm + 256));
    const block = new Uint8Array(stateBuffer, stateBase, blockSize);
    const blockView = new DataView(stateBuffer, stateBase, blockSize);
    const reg32 = new Int32Array(stateBuffer, layout.regs, 8);
    /** The registers a region that ran nothing left, kept across its forced step. */
    const forcedRegisters = new Int32Array(8);
    const reg64 = long ? new BigUint64Array(stateBuffer, layout.regs, 16) : null;
    /** A general register's low dword, either mode's. @param {number} index */
    const regLow = index=>(reg64 === null ? reg32[index] >>> 0
        : Number(reg64[index] & 0xffffffffn));
    const xmm = new Uint32Array(stateBuffer, layout.xmm, long ? 64 : 32);
    /** The process's wrap word, as a dword index (`ramFloor`), -1 for a fixed memory. */
    const wrapWord = growing ? /** @type {number} */ (own.wrap) >>> 2 : -1;
    let wholeWords = new Int32Array(stateBuffer);
    /** The RAM the memory holds now: a growing memory's, as its wrap word says. */
    const heldNow = ()=>(wrapWord >= 0 ? (Atomics.load(wholeWords, wrapWord) >>> 0) + 1
        : spaced ? memory.buffer.byteLength : memorySize);
    if (growing && executor === 0 && given === undefined)
    {
        Atomics.store(wholeWords, wrapWord, (ramFloor - 1) | 0);
    }
    /**
     * Tells translated code which processor this executor is (`layout.apic`, the
     * word `cpuid`'s leaf 1 is answered from): its own, or the one it plays.
     *
     * @param {number} processor
     */
    const nameProcessor = processor=>{
        if (layout.apic !== undefined && typeof engine.apicWord === 'function')
        {
            Atomics.store(wholeWords, layout.apic >>> 2, engine.apicWord(processor));
        }
    };
    nameProcessor(layout.processor ?? 0);
    let held = heldNow();
    let ram = new Uint8Array(memory.buffer, layout.ramBase, held);
    // The RAM's words and its view.
    let ramWords = new Int32Array(memory.buffer);
    let ramData = new DataView(memory.buffer);
    /** @type {((held: number) => void)[]} */
    const growListeners = [];
    /**
     * The views over the RAM taken again where the memory grew since they
     * were: on the process's own executor by its `growTo`, on another one at
     * its next slice. Answers whether they were.
     *
     * @param {number} [end]  a byte of the memory asked for: a space's memory, grown
     *     by whichever executor was given a frame, is asked again where this thread's
     *     buffer ends before it (`reaches`)
     */
    const fitRam = (end = 0)=>{
        if (spaced)
        {
            reaches(memory, end);
        }
        const now = heldNow();
        if (now === held)
        {
            return false;
        }
        held = now;
        const buffer = reaching(memory, layout.ramBase + held);
        wholeWords = new Int32Array(buffer);
        ramWords = new Int32Array(buffer);
        ramData = new DataView(buffer);
        ram = new Uint8Array(buffer, layout.ramBase, held);
        // A space's memory grew with the frames given: whoever holds views of it is told,
        // as a growing memory's grow tells them.
        if (spaced)
        {
            for (const listener of growListeners)
            {
                listener(held);
            }
        }
        return true;
    };
    // The process's own executor's interrupt word (`layout.interrupt`), where
    // the process has others: they store it when they need its answer, and its
    // translated code leaves at the next back edge; it reads and clears it.
    const interruptWord = own.interrupt === undefined ? -1 : own.interrupt >>> 2;
    const interruptible = executor === 0 && interruptWord >= 0;
    /**
     * Answers what the other executors stored the word for (`onInterrupt`);
     * false puts the answer off to the next back edge.
     *
     * @type {(() => boolean | void) | null}
     */
    let interruptHandler = null;
    let interrupts = 0;
    /** Whether another executor stored the word since this one last took it. */
    const interrupted = ()=>interruptible && Atomics.load(wholeWords, interruptWord) !== 0;

    /** The flags word, whole: the record a region left is folded into it first. */
    const eflagsWord = ()=>eflagsOf(blockView, inBlock) >>> 0;
    /** @param {number} address  A guest address. */
    const ramOffset = address=>layout.ramBase + address;
    /**
     * A host write that would reach the engine's pages -- the whole RAM made
     * new at once -- writes around them: the machine's state and the
     * interpreter's statics stay as they were.
     *
     * @param {number} address @param {number} length
     */
    const acrossEngine = (address, length)=>engineRanges.some(range=>address < range.to
        && address + length > range.from);
    /**
     * A host write past the RAM the memory holds grows it first (`growTo`):
     * what the host puts in the guest's memory -- an image, a stack, a file
     * read into a buffer -- is memory the guest was given.
     *
     * @param {number} end  one past the write's last byte
     */
    /**
     * Whether the memory holds `[address, address + length)` of RAM: asked again
     * of the wrap word where it did not, another executor having grown it.
     *
     * @param {number} address @param {number} length
     */
    const holds = (address, length)=>address + length <= held
        || (fitRam(layout.ramBase + address + length) && address + length <= held);
    /**
     * The frame table's first word (`roadmap/mmu.md`), where the layout has one:
     * a guest address's bytes lie at the address plus its frame's entry, the
     * CHECK bit off (the regions the host writes through are committed).
     */
    const mmuAt = typeof engine.mmuAt === 'function' ? engine.mmuAt(layout) : -1;
    // A shift below 4 GiB keeps it a small integer to the engine; a memory64's may lie past.
    const mmuWord = mmuAt < 0 ? -1 : mmuAt < 2 ** 32 ? mmuAt >>> 2 : mmuAt / 4;
    /** The words an entry takes: a memory64's are two, the low one first (Cellar's frame-table). */
    const entryWords = (layout.entryBytes ?? 4) / 4;
    /** Where frame `frame`'s entry, or its low half, is in the words. @param {number} frame */
    const entryWord = frame=>mmuWord + frame * entryWords;
    /**
     * The delta of `address`'s frame, brought back first where it is paged out or
     * trimmed (`faultIn`); a frame that does not come back is the access's page fault.
     *
     * @param {number} address
     */
    const entryOf = address=>{
        const frame = frameOf(address);
        if ((ramWords[mmuWord + frame * entryWords] & FRAME_AWAY) !== 0 && frames !== null
            && !faultIn(frame))
        {
            throw Object.assign(new Error(`cpu: no page at 0x${address.toString(16)}`),
                { vector: PAGE_FAULT, address });
        }
        // An 8-byte entry read whole, its delta of the whole address.
        return entryWords === 2 ? frameDelta(frameTable(), frame)
            : deltaOf(ramWords[mmuWord + frame]);
    };
    /** A space's memory: every frame of it given its own place in the run's memory. */
    const mapped = spaced && mmuWord >= 0;
    if (mapped && keptAt < 0)
    {
        throw new Error('cpu: a space larger than the RAM lays its state out past the RAM');
    }
    /**
     * A space's (`spaced`) frames, Cellar's over the run memory's pages: every executor of
     * the process opens them over one head in its own range, a frame backed where its
     * entry has no CHECK, and a frame cold enough goes to the run's page file
     * (`pageFile`) and comes back on its next access. Null elsewhere.
     */
    const framesAt = mapped ? /** @type {number} */ (stateAt) + slotBytes - framesPages * 65536
        : -1;
    // Over the memory the pages' account is in: this thread's own views of it are its own.
    const framesMemory = spacePages?.memory ?? memory;
    const section = mapped ? sectionOf(framesMemory, framesAt + framesHead, at=>openQuiet({
        memory: framesMemory, at,
        slots: quietSlots, identity: /** @type {NonNullable<typeof runMemory>} */ (runMemory)
            .identity })) : null;
    const frames = !mapped ? null : openFrames({ memory: framesMemory,
        table: entryWords === 2
            ? new BigInt64Array(reaching(framesMemory, mmuWord * 4 + spaceFrames * 8), mmuWord * 4,
                spaceFrames)
            : new Int32Array(reaching(framesMemory, mmuWord * 4 + spaceFrames * 4), mmuWord * 4,
                spaceFrames),
        at: framesAt, nullFrame: engine.nullFrameOf(layout),
        pages: /** @type {NonNullable<typeof spacePages>} */ (spacePages),
        quiet: /** @type {NonNullable<typeof section>} */ (section).quiet,
        pageFile: config.pageFile ?? null, prefix: `frames/${framesAt / 65536}/` });
    // Cellar's words: the process's executors set and read them, each its own opening.
    // The buffer is taken as far as the words first: a stale one this thread holds is not.
    const keptClosed = mapped && reaching(memory, keptAt + keptClosedBytes)
        ? openWords({ memory, at: keptAt, count: keptClosedWords }) : null;
    /** The images' words (`IMAGE_SLOTS`), where the memory is a space. */
    const images = mapped ? new Int32Array(reaching(memory, keptAt + keptBytes),
        keptAt + keptClosedBytes, IMAGES_BYTES / 4) : null;
    /** Whether the program closed a page of a frame not backed. @param {number} page */
    const keptShut = page=>(/** @type {NonNullable<typeof keptClosed>} */ (keptClosed)
        .load(page >>> 5) & (1 << (page & 31))) !== 0;
    /** The frame table as words (`mapFrame`, `isUnmapped`), made again only as the RAM's views are. */
    /** @type {Int32Array | BigInt64Array | null} */
    let frameWords = null;
    const frameTable = ()=>(frameWords?.buffer === ramWords.buffer ? frameWords
        : (frameWords = entryWords === 2
            ? new BigInt64Array(ramWords.buffer, mmuWord * 4, spaceFrames)
            : ramWords.subarray(mmuWord, mmuWord + spaceFrames)));
    /** Whether a frame of the space is backed. @param {number} frame */
    const isBacked = frame=>{
        return !isUnmapped(frameTable(), frame, engine.nullFrameOf(layout));
    };
    /**
     * Raises CHECK on the mapped frames of [from, to) with a page the program or the
     * engine closed, and drops it where none is left (`markFrameClosed`): an entry
     * without CHECK says every page of its frame is readable, so a read the translator
     * leaves untested faults on a closed page too. A page held for another thread's
     * read (`PAGE_HELD`) is no closed page: reads go on as before.
     *
     * @param {number} from @param {number} to
     */
    const checkFrames = (from, to)=>{
        if (mmuWord < 0 || runtime.pages === undefined || to <= from)
        {
            return;
        }
        const table = frameTable();
        for (let frame = frameOf(from); frame < Math.min(spaceFrames, Math.ceil(to / 0x10000));
            frame++)
        {
            let closed = false;
            for (let page = frame * 16; page < frame * 16 + 16 && !closed; page++)
            {
                const flags = runtime.pages.get(page);
                closed = (flags & PAGE_INACCESSIBLE) !== 0 && (flags & PAGE_HELD) === 0;
            }
            markFrameClosed(table, engine.nullFrameOf(layout), frame, closed);
        }
        runtime.framesWritten?.(frameOf(from), Math.ceil(to / 0x10000));
    };
    /**
     * Whether the guest access that faulted last found its frame not back yet and waits
     * for it outside its slice (`faultIn`), not here.
     */
    let frameLater = false;
    /**
     * The commit the thread that faulted last parks on (`frameComing`): its frame's bytes
     * come through this thread's event loop, which a wait here would hold.
     *
     * @type {Promise<boolean> | null}
     */
    let coming = null;
    /**
     * Brings frame `frame` back where it is paged out or trimmed: true once mapped, false
     * for the access's fault; `failed`, or bytes its source cannot bring here, a loss.
     * `later` is waited for outside the section and asked again - but by a guest access
     * (`slice`) whose bytes come only through this thread's event loop: its slice ends
     * (`frameLater`) and its thread parks on their commit (`frameComing`).
     *
     * @param {number} frame @param {boolean} [slice]
     */
    const faultIn = (frame, slice = false)=>{
        if (slice && frameLater)
        {
            // The access already waits for its frame outside this slice.
            return false;
        }
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        syncImages();
        for (let waited = false; ; waited = true)
        {
            const answer = opened.fault(frame);
            if (answer === 'ok')
            {
                fitRam();
                return true;
            }
            if (answer !== 'later')
            {
                if (answer === 'failed')
                {
                    lose(`frame 0x${frame.toString(16)} of the space could not be brought back`);
                }
                return false;
            }
            const source = sourceAt(frame);
            if (slice)
            {
                const arrival = source?.arrival?.() ?? null;
                if (arrival === true && !waited)
                {
                    continue;
                }
                if (arrival !== null || waited)
                {
                    coming = arrival === true ? null : arrival;
                    frameLater = true;
                    return false;
                }
            }
            // A source's bytes on their way are waited for where they come; else room.
            const awaited = /** @type {NonNullable<typeof section>} */ (section).outside(()=>{
                opened.settle();
                const bytes = source?.wait?.(frame) ?? false;
                if (bytes === false)
                {
                    opened.waitRoom?.(WAIT_ROOM_MS);
                }
                return bytes;
            });
            if (typeof awaited === 'string')
            {
                lose(`frame 0x${frame.toString(16)} of the space could not be filled: ${awaited}`);
                return false;
            }
        }
    };
    /**
     * The ranges of frames backed by a source (`sourceRange`), by their first frame:
     * their end, the source, and their frames still clean - a host write makes one its
     * program's own first (`owning`), as a write makes a page of an image a private copy.
     *
     * @type {Map<number, { end: number, source: RangeSource, clean: Set<number>,
     *     slot?: number }>}
     */
    const sourced = new Map();
    /** The source frame `frame` is backed by, or null. @param {number} frame */
    const sourceAt = frame=>{
        for (const [first, range] of sourced)
        {
            if (frame >= first && frame < range.end)
            {
                return range.source;
            }
        }
        return null;
    };
    /**
     * Makes the clean frames of a source's range in [from, to) their program's own
     * (Cellar's `own`): kept from then on, never filled again from the source.
     *
     * @param {number} from @param {number} to
     */
    const owning = (from, to)=>{
        if (sourced.size === 0 || to <= from)
        {
            return;
        }
        const first = frameOf(from);
        const end = Math.ceil(to / 0x10000);
        for (const range of sourced.values())
        {
            for (const frame of range.clean)
            {
                if (frame >= first && frame < end)
                {
                    /** @type {NonNullable<typeof frames>} */ (frames).own(frame * 0x10000,
                        0x10000);
                    range.clean.delete(frame);
                }
            }
        }
    };
    /**
     * Opens the pages of the space's frames of [first, end) just backed, but those the
     * program closed, the engine holds or that lie below `closedBelow` (the null
     * pointer's), and marks a frame with one closed (`FRAME_CLOSED`).
     *
     * @param {number} first @param {number} end  frames
     */
    const openBacked = (first, end)=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        for (let frame = first; frame < end; frame++)
        {
            let closed = false;
            for (let small = frame * 16; small < frame * 16 + 16; small++)
            {
                if (!keptShut(small) && !engineHolds(small * 4096) && small * 4096 >= closedBelow)
                {
                    runtime.pages?.clearRange(small * 4096, 4096, PAGE_INACCESSIBLE);
                }
                else
                {
                    closed = true;
                }
            }
            opened.locked(()=>markFrameClosed(frameTable(), engine.nullFrameOf(layout), frame,
                closed));
        }
        runtime.framesWritten?.(first, end);
    };
    /**
     * Backs the space's frames of [from, to) with zeroed pages where they have none, a
     * range one run of the RAM where it can be, so a region read across its frames'
     * edges (a thread's stack, decisions.md B13) lies in the RAM as in the opened. A
     * `later` is settled and asked again; false where the RAM or the commit limit has
     * no room.
     *
     * @param {number} from @param {number} to
     */
    const backRange = (from, to)=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        const first = frameOf(from);
        const end = Math.ceil(to / 0x10000);
        let wanted = 0;
        /** Which frames of the range are backed already. @type {boolean[]} */
        const wasBacked = [];
        for (let frame = first; frame < end; frame++)
        {
            wasBacked.push(isBacked(frame));
            wanted += isBacked(frame) ? 0 : 1;
        }
        if (wanted === 0)
        {
            return true;
        }
        if (!chargeRam(wanted * 0x10000))
        {
            return false;
        }
        let answer = opened.map(first * 0x10000, (end - first) * 0x10000);
        while (answer === 'later')
        {
            /** @type {NonNullable<typeof section>} */ (section).outside(()=>{
                opened.settle();
                opened.waitRoom?.(WAIT_ROOM_MS);
            });
            answer = opened.map(first * 0x10000, (end - first) * 0x10000);
        }
        if (answer !== 'ok')
        {
            giveGuestRam(wanted * 0x10000);
            return false;
        }
        fitRam();
        // Only the frames backed now open: one backed already keeps its pages' access,
        // a held page's hold among it.
        for (let frame = first; frame < end; frame++)
        {
            if (!wasBacked[frame - first])
            {
                openBacked(frame, frame + 1);
            }
        }
        return true;
    };
    /**
     * Backs the space's frames of [from, to), none backed yet, with `source` (Cellar's
     * `source`): each filled by it on its first access, a clean one let go of with
     * nothing written and filled again. Charged as `backRange` charges; false where the
     * RAM or the commit limit has no room or a frame of it is backed already.
     *
     * @param {number} from @param {number} to @param {RangeSource} source
     */
    const sourceRange = (from, to, source)=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        const first = frameOf(from);
        const end = Math.ceil(to / 0x10000);
        if (end <= first || !chargeRam((end - first) * 0x10000))
        {
            return end <= first;
        }
        let answer = opened.source(first * 0x10000, (end - first) * 0x10000, source);
        while (answer === 'later')
        {
            /** @type {NonNullable<typeof section>} */ (section).outside(()=>{
                opened.settle();
                opened.waitRoom?.(WAIT_ROOM_MS);
            });
            answer = opened.source(first * 0x10000, (end - first) * 0x10000, source);
        }
        if (answer !== 'ok')
        {
            giveGuestRam((end - first) * 0x10000);
            return false;
        }
        /** @type {Set<number>} */
        const clean = new Set();
        for (let frame = first; frame < end; frame++)
        {
            if (!source.writable(frame))
            {
                clean.add(frame);
            }
        }
        sourced.set(first, { end, source, clean });
        fitRam();
        openBacked(first, end);
        return true;
    };
    /** Where image slot `slot` begins in `images`. @param {number} slot */
    const slotWord = slot=>16 + slot * (IMAGE_SLOT_BYTES / 4);
    /**
     * Image slot `slot` as it was published (`mapFile`): its serial and description;
     * null where it is free or was written again while read.
     *
     * @param {number} slot @returns {{ serial: number, image: MappedFile } | null}
     */
    const readSlot = slot=>{
        const words = /** @type {Int32Array} */ (images);
        const at = slotWord(slot);
        const serial = Atomics.load(words, at);
        if (serial === 0)
        {
            return null;
        }
        const image = readMapped(words, at + 1);
        return Atomics.load(words, at) === serial ? { serial, image } : null;
    };
    /**
     * An image's frames filled as it is laid out, its file read where it lies in the
     * run's cache, on whichever executor faults.
     *
     * @param {MappedFile} image
     */
    const fileSource = image=>{
        const named = image.place.space;
        const reader = spaces.get(named)
            ?? spaces.set(named, /** @type {NonNullable<typeof bodies>} */ (bodies)(named))
                .get(named);
        return laidSource(bodiesFile(/** @type {NonNullable<typeof reader>} */ (reader),
            image.place, config.warmBody && (key=>config.warmBody?.(named, key) === true),
            config.waitForBodies === true,
            config.bringBody && (key=>config.bringBody?.(named, key) ?? null)),
        image.layout);
    };
    const bodies = config.cacheSpace ?? null;
    /** The spaces of the run's cache images are read from, by name. @type {Map<string, any>} */
    const spaces = new Map();
    /**
     * Maps the image `image` describes over [from, to) as frames filled from its file
     * (`sourceRange`), and publishes it for the process's other executors (`syncImages`).
     * False where the memory is no space, the run's cache is not here, its slots are
     * full or its description too long for one, or the frames could not be backed.
     *
     * @param {number} from @param {number} to @param {MappedFile} image
     */
    const mapFile = (from, to, image)=>{
        const words = images;
        if (words === null || bodies === null)
        {
            return false;
        }
        let slot = 0;
        while (slot < IMAGE_SLOTS && Atomics.load(words, slotWord(slot)) !== 0)
        {
            slot++;
        }
        // Written before its serial: a slot is read only once its serial is not 0.
        const at = slotWord(slot);
        if (slot === IMAGE_SLOTS || writeMapped(words, at + 1, IMAGE_SLOT_BYTES / 4 - 1, image) < 0
            || !sourceRange(from, to, fileSource(image)))
        {
            return false;
        }
        Atomics.store(words, at, Atomics.add(words, 1, 1) + 1);
        Atomics.add(words, 0, 1);
        /** @type {NonNullable<ReturnType<typeof sourced.get>>} */ (
            sourced.get(frameOf(from))).slot = slot;
        return true;
    };
    /** The images' generation an executor last gave its opening, and theirs by serial. */
    let imagesSeen = 0;
    /** @type {Map<number, number>} */
    const knownImages = new Map();
    /**
     * On an executor past the process's own, gives its opening of the frames the source
     * of each image the process mapped since it last looked, and forgets those gone: a
     * function does not cross threads, the description in the process's range does.
     */
    const syncImages = ()=>{
        if (executor === 0 || images === null || bodies === null
            || Atomics.load(images, 0) === imagesSeen)
        {
            return;
        }
        imagesSeen = Atomics.load(images, 0);
        /** @type {Set<number>} */
        const now = new Set();
        for (let slot = 0; slot < IMAGE_SLOTS; slot++)
        {
            const one = Atomics.load(images, slotWord(slot)) === 0 ? null : readSlot(slot);
            if (one === null)
            {
                continue;
            }
            now.add(one.serial);
            if (knownImages.has(one.serial))
            {
                continue;
            }
            const { base, size } = one.image.layout;
            const first = frameOf(base);
            const end = Math.ceil((base + size) / 0x10000);
            const source = fileSource(one.image);
            if (/** @type {NonNullable<typeof frames>} */ (frames).source(first * 0x10000,
                (end - first) * 0x10000, source) === 'ok')
            {
                sourced.set(first, { end, source, clean: new Set() });
                knownImages.set(one.serial, first);
            }
        }
        for (const [serial, first] of knownImages)
        {
            if (!now.has(serial))
            {
                sourced.delete(first);
                knownImages.delete(serial);
            }
        }
    };
    /**
     * The threads' stacks pinned (`pinStack`), by their low end: the high one. A
     * region adds a stack's delta checking its bounds alone (decisions.md B13), so
     * no frame of a stack is trimmed, put out or moved while it is one.
     *
     * @type {Map<number, number>}
     */
    const stackPins = new Map();
    /**
     * Unmaps the space's whole frames in [from, to): each at once, its pages closed, its
     * page given back once no thread holds the delta it loaded (Cellar's quiet). A frame
     * pinned stays mapped, and that is said.
     *
     * @param {number} from @param {number} to
     */
    const unbackRange = (from, to)=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        const closed = /** @type {NonNullable<typeof keptClosed>} */ (keptClosed);
        for (const [low, high] of stackPins)
        {
            if (low < to && high > from)
            {
                opened.release(low, high - low);
                stackPins.delete(low);
            }
        }
        for (const [first, range] of sourced)
        {
            if (first >= Math.ceil(from / 0x10000) && range.end <= Math.floor(to / 0x10000))
            {
                sourced.delete(first);
                if (range.slot !== undefined && images !== null)
                {
                    Atomics.store(images, slotWord(range.slot), 0);
                    Atomics.add(images, 0, 1);
                }
            }
        }
        unmapBacked(Math.ceil(from / 0x10000), Math.floor(to / 0x10000), frame=>{
            runtime.pages?.markRange(frame * 0x10000, 0x10000, PAGE_INACCESSIBLE);
            // The next owner sets its pages' access itself: none is kept closed.
            closed.and((frame * 16) >>> 5, ~(0xffff << ((frame * 16) & 31)));
            giveGuestRam(0x10000);
        }, frame=>lose(`frame 0x${frame.toString(16)} was freed while pinned: it stays`));
    };
    /**
     * Unmaps the backed frames of [first, end): `done` is told each frame unmapped,
     * `pinned` each one a pin kept.
     *
     * @param {number} first @param {number} end
     * @param {(frame: number) => void} done @param {(frame: number) => void} pinned
     */
    const unmapBacked = (first, end, done, pinned)=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        for (let frame = first; frame < end; frame++)
        {
            if (isBacked(frame))
            {
                (opened.unmap(frame * 0x10000, 0x10000) ? done : pinned)(frame);
            }
        }
    };
    /**
     * Gives the process's own range back - its pages to the run, its bytes to the
     * machine - where its first executor took one; once, its executors gone. The space
     * ends first: its frames' pages, and the pages under its head, go back with it.
     */
    const giveSlotBack = ()=>{
        if (executor !== 0 || stateAt === undefined || spacePages === null)
        {
            return;
        }
        // A space ends with no pin on it (Cellar refuses it): the stacks', the held
        // pages' and a lend's, whoever took them - the process holds them all now.
        stackPins.clear();
        frames?.releaseAll();
        frames?.close({ end: true });
        section?.close();
        for (let page = stateAt / 65536; page < (stateAt + slotBytes) / 65536; page++)
        {
            if (spacePages.taken(page))
            {
                spacePages.give(page);
            }
        }
        machineBudget.give(slotBytes);
        stateAt = undefined;
    };
    /**
     * Unmaps every frame of the space the process holds, its executors gone so no one
     * holds a delta: what a process gone leaves. Answers how many were unmapped.
     */
    const giveBackAll = ()=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        let unmapped = 0;
        unmapBacked(0, spaceFrames, ()=>{
            unmapped++;
        }, ()=>{});
        opened.settle();
        // The system page's frame was taken, not charged.
        giveGuestRam(Math.min(ramGiven, unmapped * 0x10000));
        return unmapped;
    };
    /**
     * Refuses a host write into a frame of the space not backed: every region is
     * declared, and backed, before the host writes into it (`memory.register`, an
     * allocator's `back`), so one not is a region nobody declared. A source's clean
     * frame written is made its program's own first (`owning`).
     *
     * @param {number} from @param {number} to
     */
    const writesBacked = (from, to)=>{
        for (let frame = frameOf(from); frame < Math.ceil(to / 0x10000); frame++)
        {
            if (!isBacked(frame))
            {
                throw new Error(`cork-host: a host write at 0x${from.toString(16)}`
                    + ` into 0x${(frame * 0x10000).toString(16)}, which no region holds`);
            }
        }
        owning(from, to);
    };
    /** Where the bytes of `address` lie in the RAM. @param {number} address */
    const placed = address=>(mmuWord < 0 ? address : entryWords === 2
        ? address + entryOf(address) : (address + entryOf(address)) >>> 0);
    /**
     * Whether `[address, address + length)` lies in frames apart in the RAM: one
     * of its frames' entries is not the first's (one entry is one run of the RAM).
     *
     * @param {number} address @param {number} length
     */
    const framesApart = (address, length)=>{
        if (mmuWord < 0 || length <= 0)
        {
            return false;
        }
        const first = entryOf(address);
        for (let frame = frameOf(address) + 1; frame <= frameOf(address + length - 1); frame++)
        {
            if (entryOf(frame * 0x10000) !== first)
            {
                return true;
            }
        }
        return false;
    };
    /**
     * The span in pieces each in one frame: its offset, length and where its
     * bytes lie in the RAM.
     *
     * @param {number} address @param {number} length
     * @returns {Generator<[number, number, number]>}
     */
    function* framePieces(address, length){
        if (mmuWord < 0)
        {
            yield [0, length, address];
            return;
        }
        for (let offset = 0; offset < length;)
        {
            // A 64-bit space's address whole: its frame is its own past 4 GiB.
            const at = long ? address + offset : (address + offset) >>> 0;
            const piece = Math.min(length - offset, 0x10000 - at % 0x10000);
            yield [offset, piece, placed(at)];
            offset += piece;
        }
    }
    const reach = (/** @type {number} */ end)=>{
        if (end > held && !fitRam(layout.ramBase + end) && executor === 0)
        {
            growTo(end);
        }
    };
    /**
     * The host's write into the RAM. A short one at an aligned address goes in
     * a dword at a time, each one store, as an x86 dword store is: the shared
     * memory's copy went a byte at a time unless both ends were 8-aligned, and
     * a pointer, count or flag the host published was read half written by a
     * thread on another executor (3.4 M of 157 M reads in a probe). A long one
     * -- a texture, a file read -- has no such reader and keeps the copy.
     *
     * @param {number} address @param {Uint8Array} bytes
     */
    const copyIn = (address, bytes)=>{
        const length = bytes.length;
        if (length > WORDWISE_BYTES || (address & 3) !== 0)
        {
            ram.set(bytes, address);
            return;
        }
        // Divided rather than shifted: a space's places may run past 2 GiB.
        const first = ramOffset(address) / 4;
        let at = 0;
        for (; at + 4 <= length; at += 4)
        {
            ramWords[first + (at >>> 2)] = bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16
                | bytes[at + 3] << 24;
        }
        for (; at < length; at++)
        {
            ram[address + at] = bytes[at];
        }
    };
    // A dword's bytes for the store that cannot go as one word: written
    // through before the call returns, so one is enough.
    const dwordBytes = new Uint8Array(4);
    const dword = new DataView(dwordBytes.buffer);
    /** @param {number} address @param {Uint8Array} bytes */
    const copyAround = (address, bytes)=>{
        reach(address + bytes.length);
        if (!acrossEngine(address, bytes.length))
        {
            copyIn(address, bytes);
            return;
        }
        let from = address;
        for (const range of engineRanges)
        {
            const end = address + bytes.length;
            if (range.to <= from || range.from >= end)
            {
                continue;
            }
            if (from < range.from)
            {
                copyIn(from, bytes.subarray(from - address, range.from - address));
            }
            from = Math.max(from, range.to);
        }
        if (from < address + bytes.length)
        {
            copyIn(from, bytes.subarray(from - address));
        }
    };
    /** @param {number} address @param {number} value @param {number} length */
    const fillAround = (address, value, length)=>{
        reach(address + length);
        if (!acrossEngine(address, length))
        {
            ram.fill(value, address, address + length);
            return;
        }
        let from = address;
        for (const range of engineRanges)
        {
            if (range.to <= from || range.from >= address + length)
            {
                continue;
            }
            ram.fill(value, from, Math.max(from, range.from));
            from = Math.max(from, range.to);
        }
        ram.fill(value, from, Math.max(from, address + length));
    };

    // The boot state: the registers a thread starts with, and nothing run.
    block.fill(0);
    if (reg64 === null)
    {
        reg32[4] = initialStack | 0; // ESP
    }
    else
    {
        reg64[4] = BigInt(initialStack >>> 0);
    }
    if (stack !== undefined)
    {
        engine.writeStackBounds?.(blockView, inBlock, stack[0], stack[1]);
    }
    blockView.setUint32(inBlock.eflags, DEFAULT_EFLAGS, true);
    blockView.setUint16(inBlock.x87Control, DEFAULT_CONTROL_WORD, true);
    block[inBlock.x87Empty] = 0xff; // every register empty
    blockView.setUint32(inBlock.mxcsr, DEFAULT_MXCSR, true);

    /** @type {((value: number) => void) | null} */
    let trapHandler = null;
    let trapCrossings = 0;
    /** The instructions met that neither tier carries, as they were answered. */
    /** @type {string[]} */
    const untiered = [];
    /** The last slices, newest last: where each began and ended, what it
     * retired, the traps it crossed and whether it halted -- what a run that
     * makes no progress is read by.
     * @type {{ at: number, end: number, retired: number, traps: number, halted: boolean }[]} */
    const recent = [];
    const RECENT = 16;
    // The park loop (hlt; jmp at the thunk base) is where a thread waits, not
    // a path: its starts are left out so the ring keeps how the thread got there.
    const parkBase = (config.thunkBase ?? 0x100000) >>> 0;
    /**
     * The interpreter tier in wasm (`interp-wasm.js`): the integer instruction
     * set run straight from guest memory, the JavaScript interpreter taking
     * what it leaves, once the JavaScript interpreter has carried the
     * process's first stretch (`interpretRange`). It counts hotness in the
     * same table and keeps the same ring of starts, in its area past the
     * tables, from the first instruction; `wasmInterpreter: false` runs the
     * JavaScript interpreter alone.
     *
     * @type {import('../engine.js').WasmInterpreter | null}
     */
    const wasmTier = wasmWanted
        ? engine.createWasmInterpreter({ memory, layout, area: wasmArea,
            statics: stateBase + WASM_INTERPRETER_STATICS_AT,
            hotThreshold: hotThresholdOf(corkConfig), trapPort, parkBase,
            precise: corkConfig?.precise === true, atomic: corkConfig?.atomic === true,
            ...lowLayout === null ? {} : { lowHash: lowLayout.tables + Tables.HASH } })
        : null;
    /** The last run starts the interpreter ran, a ring: the path a run took
     * into wherever it sits. The wasm tier's, when there is one. */
    const starts = wasmTier?.starts ?? new Uint32Array(256);
    let ownStartAt = 0;
    const startIndex = wasmTier ? wasmTier.startIndex : ()=>ownStartAt;
    /** @param {number} at */
    const noteStart = at=>{
        const index = startIndex();
        starts[index & 255] = at;
        if (wasmTier)
        {
            wasmTier.setStartIndex(index + 1);
        }
        else
        {
            ownStartAt = index + 1;
        }
    };
    // Instructions the wasm tier retired: with the JavaScript interpreter's own
    // count, what the feed's spacing is measured in.
    let wasmRetired = 0;
    let halted = false;
    let stopped = false;

    // Set when the interpreter notes a hot start: the slice ends there so the
    // layer's feed forms the candidate before the next slice, instead of the
    // whole first pass running interpreted ahead of the translator.
    let feedDue = false;
    // A hot note under the frame feed: the interpreter yields so the translator
    // can run, but the slice does NOT end -- the loop below feeds and carries on
    // with what is left of the budget. A loading phase is one long frame, so a
    // frame-boundary feed alone would run the whole load interpreted.
    let translateDue = false;
    // The interpreter's count at the last in-slice feed: a feed waits for
    // FEED_MIN_STEPS interpreted instructions after it, so a loader that meets
    // a new start every few instructions does not translate on every one.
    let retiredAtFeed = 0;
    const FEED_MIN_STEPS = 2048;
    // A candidate was noted since that feed.
    let notedSinceFeed = false;
    // Read through these in a loop condition: `stopped` is set by `stop()` and
    // `halted` by a nested slice, which the static check cannot see.
    const isHalted = ()=>halted;
    const isStopped = ()=>stopped;
    // Read through a function like the two above: `countHot` sets it.
    const isFeedDue = ()=>feedDue;
    // eip is read from the entry vector at the first slice: the loader writes
    // the entry point after boot.
    // Another executor's threads are placed in its block by the process: it
    // never starts from the entry vector.
    let entered = executor !== 0;
    /** @type {import('./faults.js').GuestFault | null} */
    let lastFault = null;
    /**
     * Who is offered a fault before it stops the machine: the layer, which
     * hands it to the program's own exception handlers.
     *
     * @type {((fault: import('./faults.js').GuestFault) => boolean) | null}
     */
    let faultHandler = null;
    /**
     * Who waits out the hold on a page the program found closed by one
     * (`holdPages`): whether the page is open again and the access is to be
     * made once more.
     *
     * @type {((address: number) => boolean) | null}
     */
    let heldPageHandler = null;
    let hostWrites = 0;
    let hostWrittenBytes = 0;
    // The counter word folded the way the layer folds it: exact as long as reads
    // come less than 2^32 instructions apart.
    let counted = 0;
    let lastWord = 0;
    /** Fold the block's 32-bit counter word into the exact count. */
    const fold = ()=>{
        const word = blockView.getUint32(inBlock.counter, true) >>> 0;
        counted += (word - lastWord) >>> 0;
        lastWord = word;
    };
    /**
     * The clock the host and its translator decide by, in milliseconds: the
     * machine's, or on `clock: 'virtual'` the instructions retired so far, the
     * counter word folded in (`fold`), a million a millisecond.
     */
    const now = virtualClock ? ()=>{
        fold();
        return counted / VIRTUAL_INSTRUCTIONS_PER_MS;
    } : ()=>performance.now();

    // RIP in long mode, whole: a space's code may lie past 4 GiB. There it is read as
    // two dwords: the loop asks at every crossing between its code blocks, and the
    // quadword's BigInt made a crossing a third dearer (jit64's strlen loop: 46 to 27
    // machine instructions a guest one). In 4 GiB the quadword read is the cheaper
    // (calls8 0.2 % fewer machine instructions an iteration).
    const eip = !long ? ()=>blockView.getUint32(inBlock.eip, true) >>> 0
        : !spaced ? ()=>Number(blockView.getBigUint64(inBlock.eip, true))
            : ()=>blockView.getUint32(inBlock.eip, true)
                + blockView.getUint32(inBlock.eip + 4, true) * 2 ** 32;
    /** @param {number} value */
    const setEip = value=>{
        if (long)
        {
            // Whole: a space's code may lie past 4 GiB.
            blockView.setBigUint64(inBlock.eip, BigInt(value < 0 ? value >>> 0 : value), true);
        }
        else
        {
            blockView.setUint32(inBlock.eip, value >>> 0, true);
        }
        entered = true;
    };
    const x87Top = ()=>block[inBlock.x87Top] & 7;
    /** @param {number} index */
    const x87At = index=>inBlock.x87 + (index & 7) * 16;

    /** The trap the call channel reaches: run the handler, answer whether to leave
     * -- 1 where the handler moved EIP, 2 where the turn is to end (a stop, a halt),
     * which a region answers by going back to the loop rather than on to the
     * region found for EIP.
     * @param {number} value
     */
    const raiseTrap = value=>{
        trapCrossings++;
        const at = eip();
        if (trapHandler)
        {
            trapHandler(value >>> 0);
        }
        return halted || stopped ? 2 : eip() !== at ? 1 : 0;
    };

    /**
     * The interpreter tier (5.2): cork's own decoder and evaluator over the
     * state block, one instruction at a time. A `Fault` becomes the fault
     * record; an `Unsupported` instruction is this engine's no-tier answer.
     *
     * @type {any}
     */
    let interpreter = null;
    /**
     * The processor this executor plays while it is not its own (`playProcessor`):
     * the one `cpuid` names: the interpreter is told with each run, translated
     * code reads it from the executor's state page (`nameProcessor`).
     *
     * @type {number | undefined}
     */
    let played;

    // Cork's own time-stamp counter, at CORK_TSC_MHZ, the rate CPUID's leaves
    // 0x15 and 0x16 state: ticks of the guest's clock once one is given (`useGuestClock`,
    // the clock QueryPerformanceCounter and GetTickCount read), so a program
    // that calibrates the counter against them measures that rate whatever the
    // host did meanwhile; the page's clock since the host was made until then. The
    // guest's clock moves between slices, so within one the counter goes on at
    // the page's rate from its last move, at most a credit's worth, and never
    // backward.
    //
    // Another executor's guest clock is the one the process publishes in the
    // shared counter (`tsc`), and the last count is shared too, so a thread
    // reads one counter wherever it runs, as on a machine whose cores' counters
    // are in step: counted from this worker's own page clock, a thread that ran
    // a slice here saw the time go back by however long the process had run
    // before this executor opened, and a game timing its frames by it slept
    // that long.
    const tscBase = virtualClock ? 0 : now();
    const TICKS_PER_MS = CORK_TSC_MHZ * 1000;
    const shared = tsc === undefined ? null
        : openTsc(tsc, runOf('a shared time-stamp counter').identity);
    /** @type {(() => number) | null} milliseconds of guest time */
    let guestClock = null;
    /** @returns {number | null} milliseconds of guest time, if any is given or published */
    const guestNow = ()=>{
        if (guestClock !== null)
        {
            return guestClock();
        }
        const us = shared?.guestUs() ?? null;
        return us === null ? null : us / 1000;
    };
    let guestMs = 0;
    let guestMovedAt = 0;
    let lastTsc = 0;
    /** @param {number} ticks @returns {number} the count read: past every count read before */
    const later = ticks=>{
        if (shared === null)
        {
            lastTsc = Math.max(lastTsc + 1, ticks);
            return lastTsc;
        }
        return shared.later(ticks);
    };
    /**
     * The rdtscs read since the clocks were last read. A game reads the
     * counter in every loop that waits on time, and two reads of the page's
     * clock a time were a seventh of the engine thread; the clock moves in
     * 5 us steps on an isolated page, so reads in a row mostly found it where
     * it was and gave the last count and one. The clocks are read at a slice's
     * first rdtsc and every TSC_LOOK_EVERY after; between, the count goes on by
     * one, as it did when the clock had not moved.
     */
    let tscLooks = 0;
    let tscTicks = 0;
    const readTsc = ()=>{
        if (tscLooks++ % TSC_LOOK_EVERY !== 0)
        {
            return later(tscTicks);
        }
        const at = now();
        let ticks = (at - tscBase) * TICKS_PER_MS;
        const ms = guestNow();
        if (ms !== null)
        {
            if (ms !== guestMs)
            {
                guestMs = ms;
                guestMovedAt = at;
            }
            ticks = (guestMs + Math.min(at - guestMovedAt, TSC_DRIFT_MS)) * TICKS_PER_MS;
        }
        tscTicks = Math.floor(ticks);
        return later(tscTicks);
    };
    const ports = createPorts(()=>readTsc() / TICKS_PER_MS);
    // A slow slice's account of itself reads the clock around every range the
    // interpreter runs -- a tenth of a crossing's cost -- so only a run that
    // asked for the translator's timings keeps one, and a production bundle
    // has none.
    const timings = import.meta.BOTTLIFY_DIAGNOSTICS !== false && corkConfig?.timings === true;
    const clock = import.meta.BOTTLIFY_DIAGNOSTICS !== false && timings
        ? ()=>performance.now() : ()=>0;

    /** What every runtime of this host is made with: the image's code block's, and the
     * one below 4 GiB of a space (`lowLayout`) with its own layout. */
    const engineEnv = {
        memory,
        layout,
        ...(features === undefined ? {} : { features }),
        // One translation for every executor of a process of several, its own
        // included: made for the shared layout, it is the same on each, so the
        // run's cache and the store keep it once. The process's own executor on
        // a layout of its own translated what it ran elsewhere too a second
        // time (Doom 3: 78 % of one layout's blocks under the other as well);
        // its bases cost speed, not memory (roadmap/decisions.md A296). A
        // process of one executor keeps its constant addresses.
        ...(executors > 1 && typeof engine.sharedLayout === 'function'
            ? { sharedLayout: engine.sharedLayout(own) } : {}),
        config: { ...(trapPort === undefined ? {} : { trapPort }),
            ...corkConfig,
            // On the guest's clock the translation is done on this thread: a
            // worker's answers come back when the event loop has them.
            ...virtualClock ? { worker: false } : {},
            // The tables are zero as the runtime starts: a memory just made, or
            // one zeroed where they lie (`reused`, `makeRoomFor`).
            tablesZeroed: true,
            // Code it lets go brings this thread's full collection forward.
            letGo: releasedCode,
            ...(cacheBytes === undefined ? {} : { cacheBytes }),
            charge: translationCharge,
            sharedCharge,
            ...(sharedAt < 0 ? {} : { sharedCode: { at: sharedAt, index: executor,
                identity: runOf('the executors\' shared record of code').identity } }) },
        ...virtualClock ? { now } : {},
        // The code the translator forms, where its frames put it (`placed`): past the
        // RAM held, nothing, which a copy keeps as zeros.
        read: (/** @type {number} */ address)=>{
            const at = placed(address);
            return at < ram.length ? ram[at] : 0;
        },
        readBytes: (/** @type {number} */ start, /** @type {number} */ end)=>{
            const bytes = new Uint8Array(end - start);
            for (const [offset, piece, at] of framePieces(start, end - start))
            {
                bytes.set(ram.subarray(Math.min(at, ram.length), Math.min(at + piece,
                    ram.length)), offset);
            }
            return bytes;
        },
        imports: {
            trap: raiseTrap,
            rdtsc: readTsc,
        },
    };
    const imageRuntime = codeBlockRuntime(createEngine(engineEnv), codeBase);
    const runtime = lowLayout === null ? imageRuntime
        : twoBlockRuntime(imageRuntime, createEngine({ ...engineEnv, layout: lowLayout,
            // The block profile lies past the first runtime's tables alone.
            config: { ...engineEnv.config, blockProfile: false } }));
    /** A forming that failed: said, the code it would have formed left interpreted. */
    const formingFailed = (/** @type {unknown} */ e)=>{
        lose(`translating hot code failed, it runs interpreted: ${
            /** @type {any} */ (e)?.stack ?? e}`);
    };
    /**
     * Whether every store into `[address, address + length)` tests its pages
     * (`storesTested` of the runtimes).
     *
     * @param {number} address @param {number} length
     */
    const storesTested = (address, length)=>{
        if (length <= 0 || typeof runtime.storesTested !== 'function')
        {
            return true;
        }
        const last = Math.floor((address + length - 1) / 4096);
        for (let page = Math.floor(address / 4096); page <= last; page++)
        {
            if (!runtime.storesTested(page))
            {
                return false;
            }
        }
        return true;
    };
    /** Forms what was found hot (`translatePending`), not waited for. */
    const formPending = ()=>{
        runtime.translatePending().catch(formingFailed);
    };

    // A translated read outside `precise` still wraps into RAM rather than
    // testing the range (`checkReads`): the interpreter and stores find it closed.
    if (closedBelow > 0)
    {
        runtime.pages?.markRange(0, closedBelow, PAGE_INACCESSIBLE);
        checkFrames(0, closedBelow);
    }
    for (const range of engineRanges)
    {
        runtime.pages?.markRange(range.from, range.to - range.from, PAGE_INACCESSIBLE);
        checkFrames(range.from, range.to);
    }
    // The pages read through past a RAM short of them, mapped where they are kept
    // (`mapFramesThrough`); a growing memory's wrap still finds them, as its RAM moves.
    if (layout.wrap === undefined && !mapped)
    {
        for (const [from, to] of readThrough)
        {
            engine.mapFramesThrough?.(memory, layout, from, to);
            runtime.framesWritten?.(frameOf(from) - 1, Math.ceil(to / 0x10000));
        }
    }
    if (mapped && executor === 0)
    {
        // A space: no frame of it backed, each given as the guest is (`back`), the
        // system page too, at its own address (`wrappedAddress`), read through nothing. The
        // process's own executor sets it out, before any other. The account of the
        // frames is the memory's, zero in a memory just made: no process clears it.
        const table = frameTable();
        for (let frame = 0; frame < Math.min(spaceFrames, frameOf(memorySize)); frame++)
        {
            mapFrame(table, engine.nullFrameOf(layout), frame, -1);
            runtime.pages?.markRange(frame * 0x10000, 0x10000, PAGE_INACCESSIBLE);
        }
        runtime.framesWritten?.();
    }
    // A growing memory's pages past the RAM it holds: closed until it grows,
    // so every access translated code tests faults there rather than reaching
    // past the memory.
    if (!mapped && held < memorySize)
    {
        runtime.pages?.markRange(held, memorySize - held, PAGE_INACCESSIBLE);
        checkFrames(held, memorySize);
    }
    /**
     * Pages past the RAM held that the program closed itself (`pageAccess`): a
     * reservation not committed, PAGE_NOACCESS. They stay closed when the
     * memory grows over them. One byte a page, made the first time it is needed.
     *
     * @type {Uint8Array | null}
     */
    let closedPastHeld = null;
    /** Grows the machine's memory refused this process (`memoryBudget`). */
    let refusedGrows = 0;
    /** Why the browser last refused to grow the memory; null where it never did. */
    let growRefusedBecause = /** @type {string | null} */ (null);
    /** What the guest was given of its RAM (`chargeGuest`), and what was refused past its limit. */
    let ramGiven = 0;
    let refusedPastLimit = 0;
    /**
     * Bytes the guest was given (a heap's reach, a commit, an image, a stack, a frame)
     * taken from the machine's memory where it counts by what was given; false where
     * it has no room, past the program's RAM limit (`ramLimit`) first.
     *
     * @param {number} bytes
     */
    function chargeRam(bytes){
        if (ramGiven + bytes > ramLimit)
        {
            refusedPastLimit++;
            return false;
        }
        if (!byLength && !machineBudget.take(bytes))
        {
            return false;
        }
        ramGiven += bytes;
        return true;
    }
    /** Bytes `chargeRam` took, given back. @param {number} bytes */
    function giveGuestRam(bytes){
        ramGiven -= bytes;
        if (!byLength)
        {
            machineBudget.give(bytes);
        }
    }
    /**
     * Grows a growing memory to hold `end` bytes of RAM, in a power of two up to
     * the ceiling: its pages added, the views taken again, the new pages opened
     * but those the program closed or the engine holds, and the wrap word set
     * last, so a read wrapped by it finds the memory there. Only the process's
     * own executor grows; the others take the views again at their next slice.
     * Answers the RAM held, which is less than `end` where the memory could not
     * grow -- past the ceiling, or a browser that refused the pages.
     *
     * @param {number} end
     */
    function growTo(end){
        if (!growing || executor !== 0 || end <= held)
        {
            return held;
        }
        let want = held;
        while (want < end && want < ramCeiling)
        {
            want *= 2;
        }
        want = Math.min(want, ramCeiling);
        const wantPages = Math.min(65536, (want + engine.WRAP_SLACK) / 65536);
        const havePages = memory.buffer.byteLength / 65536;
        // The machine's memory first: a grow it cannot cover is the guest's
        // allocation refused, as a full machine refuses it.
        const grown = byLength ? Math.max(0, wantPages - havePages) * 65536 : 0;
        if (!machineBudget.take(grown))
        {
            refusedGrows++;
            return held;
        }
        try
        {
            if (wantPages > havePages)
            {
                memory.grow(wantPages - havePages);
            }
        }
        catch (e){
            // The browser would not grow it (its limit for the tab, an address space it
            // could not reserve): refused as the machine's refusal is, and said why.
            machineBudget.give(grown);
            refusedGrows++;
            growRefusedBecause = String(/** @type {any} */ (e)?.message ?? e);
            return held;
        }
        const from = held;
        const buffer = reaching(memory, layout.ramBase + want);
        wholeWords = new Int32Array(buffer);
        ramWords = new Int32Array(buffer);
        ramData = new DataView(buffer);
        ram = new Uint8Array(buffer, layout.ramBase, want);
        // Opened page by page where the program closed some, at once otherwise.
        const firstPage = from >>> 12;
        const lastPage = Math.ceil(want / 4096);
        let runStart = firstPage;
        for (let page = firstPage; page <= lastPage; page++)
        {
            const kept = page < lastPage && (closedPastHeld?.[page] === 1
                || engineHolds(page * 4096));
            if (kept || page === lastPage)
            {
                if (page > runStart)
                {
                    runtime.pages?.clearRange(runStart * 4096, (page - runStart) * 4096,
                        PAGE_INACCESSIBLE);
                    checkFrames(runStart * 4096, page * 4096);
                }
                runStart = page + 1;
            }
        }
        held = want;
        Atomics.store(wholeWords, wrapWord, (want - 1) | 0);
        for (const listener of growListeners)
        {
            listener(want);
        }
        return held;
    }
    // And nothing below `runsFrom` runs on either interpreter: the wasm tier
    // leaves a fetch there to the host, which faults it.
    if (runsFrom > 0)
    {
        runtime.pages?.markRange(0, runsFrom, PAGE_NO_EXECUTE);
    }

    /**
     * A host write over translated code drops the regions made of a byte it
     * changed (`stored`); one that writes the bytes already there drops none.
     *
     * @param {number} address
     * @param {number} length
     * @param {boolean} [guest]  the program's own store, met by an interpreter
     */
    const invalidate = (address, length, guest = false)=>{
        if (length <= 0)
        {
            return;
        }
        if (sharedAt >= 0)
        {
            // The process's other executors drop theirs too.
            runtime.codeWritten(address, length);
            return;
        }
        runtime.stored(address, length, guest);
    };

    // Hotness in cork mode, counted by the interpreter itself: a start run
    // `hotThreshold` times becomes a candidate, and the layer's feed forms it.
    // A translated start is never interpreted again, so the count stops there.
    // 64, with the counts halved every `hotDecay` instructions (a rate): a
    // threshold of 2 made a title's loader, millions of instructions each met
    // once or twice, translated - Doom 3's demo to 40 G instructions made 180 MB
    // of wasm and held 150, against 110 and 85 (2 runs an arm), in the same time.
    // The runtime drains its queue hottest first: the count keeps growing while a
    // candidate waits and is handed over at every power of two.
    const hotThreshold = hotThresholdOf(corkConfig);
    // The counts live in a flat array rather than a map: one byte per four
    // bytes of the first sixteen megabytes of address space, wrapping there.
    // A map grew an entry for every instruction a straight-line loader ran
    // once and never again, which a real route's loading code is millions of;
    // a slot two addresses share only makes the count reach the threshold a
    // visit early, and a candidate noted for an address that is not hot is a
    // translation the runtime declines for nothing.
    const HOT_SLOTS = 1 << 22;
    const HOT_MASK = HOT_SLOTS - 1;
    const hotCounts = wasmTier?.hotCounts.length === HOT_SLOTS
        ? wasmTier.hotCounts : new Uint8Array(HOT_SLOTS);
    // Hotness as a rate: every `hotDecay` instructions this host retires, the counts
    // halve, so a start's count says how often it ran lately. Code a load meets in a
    // burst and never again cools before it is translated; a loop stays hot. Counted in
    // the guest's instructions, not time: what is translated is then the same however
    // fast or busy the machine. 0: counts only grow.
    const hotDecay = corkConfig?.hotDecay ?? 2 ** 27;
    const hotWords = new Uint32Array(hotCounts.buffer, hotCounts.byteOffset, HOT_SLOTS >>> 2);
    let hotRetired = 0;
    let hotDecayedAt = 0;
    const decayHot = ()=>{
        const halvings = Math.min(8, Math.floor((hotRetired - hotDecayedAt) / hotDecay));
        if (halvings <= 0)
        {
            return;
        }
        hotDecayedAt += halvings * hotDecay;
        halveCounts(hotWords, halvings);
    };
    // A region is formed of the code that ran: what these counts have seen a jump to,
    // which their halving keeps (`halveCounts`).
    runtime.seenWith?.((/** @type {number} */ address)=>hotCounts[(address >>> 2) & HOT_MASK] > 0);
    // Whether translated code runs the wasm tier at a miss of the entry hash
    // (`interpretWith`): from the tier's first run on this host.
    let tierInstalled = false;
    /** Instructions either interpreter has retired, the wasm tier's runs from translated code
     * among them. */
    const interpretedSoFar = ()=>(interpreter?.retired ?? 0) + wasmRetired
        + (tierInstalled && wasmTier !== null ? wasmTier.entered() : 0);
    // The JavaScript interpreter's stretch before the wasm tier (WASM_AFTER).
    // It is the process's, not the host's: the tier's start is paid once a
    // process, so every host adds what it runs to the tier's one account, and
    // a host made once the tier has started runs it from the first
    // instruction. Once the stretch is spent the tier runs every range, and
    // `wasmSwitch` ends the range it ran out in.
    const wasmAfter = corkConfig?.wasmInterpreterAfter ?? WASM_AFTER;
    let wasmDue = wasmTier !== null && (wasmAfter <= 0 || wasmTier.started());
    let wasmSwitch = false;
    /** Counts one interpreted start and notes the address once it is hot.
     * @param {number} address
     */
    const countHot = address=>{
        const slot = (address >>> 2) & HOT_MASK;
        if (hotCounts[slot] === 0 && !wasmDue && wasmTier !== null)
        {
            wasmTier.stretch.work += NEW_TARGET_WORK;
            if (wasmTier.stretch.work >= wasmAfter)
            {
                wasmDue = true;
                wasmSwitch = true;
            }
        }
        // Saturating: past 255 a start is as hot as it gets.
        if (hotCounts[slot] < 255)
        {
            hotCounts[slot]++;
        }
        const count = hotCounts[slot];
        // Handed over at the threshold and again at every power of two after
        // it, each time with the count as its heat, so a candidate that keeps
        // running moves up the runtime's queue while it waits.
        if (count >= hotThreshold && (count & (count - 1)) === 0)
        {
            runtime.noteHot(address, x87Top(), count);
            // Under the slice feed the candidate is formed at the slice's end,
            // so leave the interpreter there rather than run the whole hot
            // body interpreted before the translator ever sees it. Under the
            // frame feed the slice does not end; the loop feeds in place.
            if (corkConfig?.feed === 'slice')
            {
                feedDue = true;
            }
            else
            {
                notedSinceFeed = true;
            }
        }
        // A candidate noted too soon after the last feed is fed once the
        // spacing allows, here at a later start: a tight loop is noted for the
        // last time on its 128th turn, and with no frame to feed it -- a
        // loader's long stretch -- it ran interpreted to its end.
        if (notedSinceFeed && interpretedSoFar() - retiredAtFeed >= FEED_MIN_STEPS)
        {
            translateDue = true;
        }
    };


    /**
     * The fault record built from a `fault` exit. Cork-alone has no IDT, so
     * there is no frame the processor pushed to read: the record is the vector
     * the exit carries and the state the faulting instruction left.
     *
     * @param {number} vector
     * @returns {import('./faults.js').GuestFault}
     */
    const buildFault = vector=>{
        const at = eip();
        const name = exceptionName(vector);
        return {
            ...hostFault({
                vector,
                name,
                detail: `${name} at 0x${hex(at)}`,
                eip: at,
            }),
            cs: FLAT_CS,
            eflags: eflagsWord(),
        };
    };

    /**
     * A fault either tier raised. Offered first to the handler, with what a
     * handler needs beside the vector -- the faulting code's own stack, its eax
     * and edx -- and, when the handler takes it, the machine goes on wherever
     * the handler has put eip. Either way the slice ends here, with a halt.
     *
     * @param {number} vector
     * @param {{ address: number, write: boolean } | null} [page]  for an access to a page the
     *     program cannot reach: raised as a page fault there
     */
    const takeFault = (vector, page = null)=>{
        const fault = {
            ...buildFault(vector),
            stack: regLow(4),
            eax: regLow(0),
            edx: regLow(2),
            // A page fault's error code and the address it could not reach (CR2):
            // not present, and whether the access wrote.
            // Whole: a far reservation's (`far`) lies past 4 GiB.
            ...page === null ? {} : { errorCode: page.write ? 2 : 0,
                address: page.address < 0 ? page.address >>> 0 : page.address },
        };
        // A closed page inside RAM, the null range's or one the program closed
        // itself: translated reads that wrap into RAM would read it as zeros,
        // so they test from now on.
        if (page !== null && page.address >= 0 && page.address < held
            && !engineHolds(page.address))
        {
            runtime.readsFaulted?.();
        }
        if (faultHandler?.(fault) !== true)
        {
            lastFault = fault;
        }
        halted = true;
    };

    /**
     * A fault translated code or the wasm tier left with, before the instruction:
     * a #GP there is what either raises for a page the program cannot reach,
     * whose address neither carries, so the instruction runs once more on the
     * JavaScript interpreter, which raises the same fault with the address --
     * or, if the page was opened meanwhile, simply runs it. Any other vector is
     * taken as it is.
     *
     * @param {number} vector
     */
    const takeTieredFault = vector=>{
        if (vector !== GENERAL_PROTECTION)
        {
            takeFault(vector);
            return;
        }
        interpretJs(eip(), 1, true, false, false);
    };

    // Where the last run the interpreter stepped began, so a no-tier answer
    // names the instruction it actually met rather than the address the range
    // started at.
    let lastStart = 0;
    // The interpreter's hooks, one object for every range: where translated
    // code calls into a page left to the interpreter, a range is one run long,
    // and new closures and options for each were a tenth of the crossing.
    const hooks = {
        // Answered before each run of instructions: the runs the host owns the
        // far side of. A recorded trap has to leave so the handler can move
        // eip or stop the machine; an address with an entry is translated code
        // and a different register file.
        shouldStop: ()=>interpreter.trapped.length > 0 || feedDue || translateDue || hooks.once
            || wasmSwitch || runtime.entryOf(interpreter.eip, x87Top()) >= 0,
        onStep: (/** @type {number} */ at, /** @type {boolean} */ jumped)=>{
            lastStart = at;
            // Nothing runs below `runsFrom`: a call through a null pointer
            // faults there, as it does on Windows, rather than sliding through
            // zeroes into whatever lies above.
            if (at < runsFrom)
            {
                throw Object.assign(new Error('a fetch from the null range'),
                    { vector: PAGE_FAULT, eip: at });
            }
            // Neither the park loop nor a slide through zero-filled memory
            // (add [eax], al, twice a step) is a path: the ring keeps the code
            // that led there.
            if (((at - parkBase) >>> 0) > 2 && (ram[at] !== 0 || ram[at + 1] !== 0))
            {
                noteStart(at);
            }
            if (jumped)
            {
                countHot(at);
            }
        },
        force: false,
        entered: false,
        asked: false,
        /** @type {boolean | undefined} set by the interpreter on return */
        jumped: false,
        // One run and no more: an instruction the wasm tier left, and the rest
        // of its run, before the wasm tier goes on.
        once: false,
    };
    /**
     * The interpreter tier over a whole budget: the decoder and evaluator run
     * over the block from `address` until it halts, faults, records a trap the
     * host must answer, or reaches an address the translator has an entry for
     * -- a boundary the interpreter must not cross, because translated code
     * carries its own register file. One `syncIn` and one `syncOut` bracket the
     * run rather than one per instruction, and each interpreted start is
     * counted for hotness, so a run of cold code costs a translation on its
     * second visit instead of a thousand syncs.
     *
     * A `Fault` from the evaluator builds the fault record and stops the
     * machine; an instruction the evaluator has no model for is this engine's
     * no-tier answer.
     *
     * With `force`, the first instruction runs whatever `shouldStop` answers:
     * the host forces one step when a turn would otherwise retire nothing.
     * `jumpedIn` says `address` is where a region's untranslated exit went: a
     * jump's target, counted for hotness like one the interpreter took itself.
     * Any other range starts where an earlier one stopped -- mid-block, at the
     * slice's end or at a feed -- and a start counted there became a region
     * entered in the middle of another's block, a different set each run.
     *
     * The JavaScript interpreter runs the process's first stretch
     * (`WASM_AFTER`) even where the wasm tier exists, a range cut where the
     * stretch ends.
     *
     * @param {number} address @param {number} budget @param {boolean} [force]
     * @param {boolean} [jumpedIn]
     * @returns {number}
     */
    const interpretRange = (address, budget, force = false, jumpedIn = false)=>{
        if (address < runsFrom)
        {
            setEip(address);
            takeFault(PAGE_FAULT);
            return 0;
        }
        // A forced step is one instruction, as the 32-bit one's is: long mode's
        // JavaScript interpreter, a hundred times slower than the tier, run on to the next
        // entry ran a self-patching routine's whole caller in it.
        if (wasmTier === null || force)
        {
            return interpretJs(address, budget, force, jumpedIn, force && long);
        }
        // Long mode's own interpreter is no faster start than the tier: none
        // runs before it.
        if (!wasmDue && !long)
        {
            const account = wasmTier.stretch;
            const left = wasmAfter - account.work;
            if (left > 0 && !wasmTier.started())
            {
                const retired = interpretJs(address, Math.min(budget, left), false, jumpedIn,
                    false);
                account.work += retired;
                return retired;
            }
            wasmDue = true;
        }
        wasmSwitch = false;
        return interpretWasm(wasmTier, address, budget, jumpedIn);
    };

    /**
     * The interpreter tier in wasm over a range, as `interpretRange` runs one:
     * it stops where the JavaScript interpreter would -- a hot start noted, a
     * start with an entry, a trap, a halt, a fault -- and hands each
     * instruction it leaves to the JavaScript interpreter for one run of it.
     *
     * @param {NonNullable<typeof wasmTier>} tier
     * @param {number} address @param {number} budget @param {boolean} jumpedIn
     * @returns {number}
     */
    const interpretWasm = (tier, address, budget, jumpedIn)=>{
        if (!tierInstalled)
        {
            // Started: an untranslated exit whose target has no region runs
            // the tier in place from now on, and goes on at the entry it stops
            // at without coming back here.
            tierInstalled = true;
            runtime.interpretWith?.(tier.entry(), tier.entered);
        }
        if (long)
        {
            // Whole: a space's code may lie past 4 GiB.
            blockView.setBigUint64(inBlock.eip, BigInt(address), true);
        }
        else
        {
            blockView.setUint32(inBlock.eip, address >>> 0, true);
        }
        lastStart = address;
        if (jumpedIn)
        {
            countHot(address);
        }
        let retired = 0;
        let tierRetired = 0;
        // The first instruction runs whatever is due, as the JavaScript
        // interpreter's first run does: the jump that brought the range here
        // may have made its start hot and the feed due, and a range that
        // retired nothing would be a forced step.
        let first = true;
        try
        {
            while (retired < budget && (first || (!feedDue && !translateDue)))
            {
                const left = budget - retired;
                // A candidate is waiting: back after the feed's spacing, to feed it.
                const code = tier.run(first && (feedDue || translateDue) ? 1
                    : notedSinceFeed ? Math.min(left, FEED_MIN_STEPS) : left);
                first = false;
                const ran = tier.retired();
                retired += ran;
                tierRetired += ran;
                wasmRetired += ran;
                const at = eip();
                if (notedSinceFeed && interpretedSoFar() - retiredAtFeed >= FEED_MIN_STEPS)
                {
                    translateDue = true;
                }
                if (code === WasmExit.BUDGET || code === WasmExit.CODE_WRITE)
                {
                    if (code === WasmExit.CODE_WRITE)
                    {
                        invalidate(tier.exitValue(), tier.exitSize(), true);
                    }
                    continue;
                }
                if (code === WasmExit.HOT || code === WasmExit.ENTRY)
                {
                    if (code === WasmExit.HOT)
                    {
                        runtime.noteHot(at, x87Top(), tier.exitValue());
                        if (corkConfig?.feed === 'slice')
                        {
                            feedDue = true;
                        }
                        else
                        {
                            notedSinceFeed = true;
                        }
                    }
                    if (runtime.entryOf(at, x87Top()) >= 0)
                    {
                        break;
                    }
                    continue;
                }
                if (code === WasmExit.TRAP)
                {
                    // After the port write, as the JavaScript interpreter raises it.
                    raiseTrap(tier.exitValue());
                    break;
                }
                if (code === WasmExit.HALT)
                {
                    halted = true;
                    break;
                }
                if (code === WasmExit.FAULT)
                {
                    takeTieredFault(tier.exitValue());
                    break;
                }
                retired += interpretJs(at, left, false, false, true);
                if (halted || stopped || runtime.entryOf(eip(), x87Top()) >= 0)
                {
                    break;
                }
                // The run ended at a jump's target, which the JavaScript interpreter
                // counts when it goes on there: counted here, where the wasm tier does.
                if (hooks.jumped === true)
                {
                    noteStart(eip());
                    countHot(eip());
                }
            }
        }
        finally
        {
            // The wasm tier's instructions count in the block's word as the
            // JavaScript interpreter's do, a range that dies on a no-tier
            // instruction included.
            if (tierRetired > 0)
            {
                const word = blockView.getUint32(inBlock.counter, true);
                blockView.setUint32(inBlock.counter, (word + tierRetired) >>> 0, true);
            }
        }
        return retired;
    };

    /**
     * The JavaScript interpreter over a range; with `once`, one run of it.
     *
     * @param {number} address @param {number} budget @param {boolean} force
     * @param {boolean} jumpedIn @param {boolean} once
     * @returns {number}
     */
    const interpretJs = (address, budget, force, jumpedIn, once)=>{
        if (long)
        {
            return interpretLong(address, budget, force || once, once);
        }
        interpreter ??= blockState({
            memory,
            layout,
            rdtsc: readTsc,
            atomic: corkConfig?.atomic === true,
            readThrough,
            ...(trapPort === undefined ? {} : { ports: { ...ports, trapPort } }),
            // An interpreted store into a page a region was translated on
            // invalidates it, as a translated store's `stale` exit does.
            onCodeWrite: (/** @type {number} */ at, /** @type {number} */ size)=>{
                invalidate(at, size, true);
            },
        });
        const state = interpreter;
        // A frame paged out or trimmed is brought back before the interpreter reads it.
        state.frameAway = frames === null ? null : (/** @type {number} */ frame)=>faultIn(frame, true);
        state.syncIn();
        state.eip = address;
        state.processor = played;
        // A `hlt` on an earlier run left the block's halted flag set; a slice
        // the machine is awake for clears it, as the host's own flag is.
        state.halted = false;
        const before = state.retired;
        lastStart = address;
        /** @type {unknown} */
        let thrown = null;
        try
        {
            hooks.force = force;
            hooks.entered = jumpedIn;
            hooks.once = false;
            // The slice loop calls with no entry at the address and no feed
            // due, so only a trap still recorded -- one a fault cut the last
            // range short of raising -- leaves the first start's question open.
            hooks.asked = state.trapped.length === 0;
            if (once)
            {
                hooks.asked = true;
                hooks.once = true;
            }
            interpret(state, budget, hooks);
        }
        catch (e){
            const fault = /** @type {{ vector?: number, eip?: number, op?: string }} */ (e);
            if (typeof fault.vector === 'number' || typeof fault.op === 'string')
            {
                state.eip = fault.eip ?? lastStart;
            }
            thrown = e;
        }
        return settle(state, state.retired - before, thrown);
    };

    /**
     * The long-mode interpreter over a range, as `interpretJs` runs the 32-bit
     * one: no translator to stop for and no hotness to count, nothing below
     * `runsFrom` fetched, a trap answered once the run ends.
     *
     * With `once`, one run of it, as the wasm tier hands one back.
     *
     * @param {number} address @param {number} budget @param {boolean} force
     * @param {boolean} [once]
     * @returns {number}
     */
    const interpretLong = (address, budget, force, once = false)=>{
        interpreter ??= engine.blockState64({
            memory,
            layout,
            rdtsc: readTsc,
            readThrough,
            atomic: corkConfig?.atomic === true,
            ...(trapPort === undefined ? {} : { ports: { ...ports, trapPort } }),
            onCodeWrite: (/** @type {number} */ at, /** @type {number} */ size)=>{
                invalidate(at, size, true);
            },
        });
        const state = interpreter;
        state.syncIn();
        // Whole: a space's code may lie past 4 GiB.
        state.rip = BigInt(address < 0 ? address >>> 0 : address);
        state.processor = played;
        state.halted = false;
        const before = state.retired;
        lastStart = address;
        /** @type {unknown} */
        let thrown = null;
        try
        {
            const onStep = (/** @type {number} */ at, /** @type {boolean} */ jumped)=>{
                lastStart = at;
                if (at < runsFrom)
                {
                    throw Object.assign(new Error('a fetch from the null range'),
                        { vector: PAGE_FAULT, eip: at });
                }
                if (((at - parkBase) >>> 0) > 2)
                {
                    noteStart(at);
                }
                if (long && jumped)
                {
                    countHot(at);
                }
            };
            // A run stops, as the 32-bit one does (`hooks`), where translated
            // code begins or a hot start waits to be formed.
            const shouldStop = once ? ()=>true
                : ()=>state.trapped.length > 0 || feedDue || translateDue
                    || runtime.entryOf(Number(state.rip), x87Top()) >= 0;
            engine.interpret64(state, budget, { force, shouldStop, onStep });
        }
        catch (e){
            const fault = /** @type {{ vector?: number, eip?: number, op?: string }} */ (e);
            if (typeof fault.vector === 'number' || typeof fault.op === 'string')
            {
                state.rip = BigInt(fault.eip ?? lastStart);
            }
            thrown = e;
        }
        return settle(state, state.retired - before, thrown);
    };

    /**
     * Whether the page an access found closed is open now, the access to be made
     * again: a hold (`holdPages`) waited out, or one another thread let go of
     * between the access and this look - which a held page's flags and the
     * handler's answer no longer show.
     *
     * @param {number} address  whole: a far one lies past 4 GiB
     */
    const reopened = address=>{
        const flags = runtime.pages;
        if (!flags || address < 0 || address >= spaceTop)
        {
            return false;
        }
        if (frames !== null && (ramWords[entryWord(frameOf(address))] & FRAME_AWAY) !== 0)
        {
            return faultIn(frameOf(address), true);
        }
        // A hold waited out is an access to make again, whatever the flags say by now:
        // another thread may have held the page again since (the next draw's lend), and
        // the access then waits that hold out too.
        if ((flags.get(pageOf(address)) & PAGE_HELD) !== 0 && heldPageHandler?.(address) === true)
        {
            return true;
        }
        // Open, or the access faults as any other: a hold its holder does not know is
        // not retried for good.
        return (flags.get(pageOf(address)) & PAGE_INACCESSIBLE) === 0;
    };

    /**
     * What either JavaScript interpreter's range leaves: the state written
     * back, its count in the block's word, a fault or a no-tier instruction
     * taken, the traps it recorded raised.
     *
     * @param {any} state @param {number} retired @param {unknown} thrown
     * @returns {number}
     */
    const settle = (state, retired, thrown)=>{
        state.syncOut();
        // The interpreter's instructions count in the block's own word, so the
        // layer's instruction count and the translated share are over the whole
        // run rather than only over what the translator ran.
        if (retired > 0)
        {
            const word = blockView.getUint32(inBlock.counter, true);
            blockView.setUint32(inBlock.counter, (word + retired) >>> 0, true);
        }
        if (thrown !== null)
        {
            const fault = /** @type {{ vector?: number, eip?: number, op?: string,
                address?: number, write?: boolean }} */ (thrown);
            if (typeof fault.vector === 'number')
            {
                // An access to a page the program cannot reach is the page fault
                // Windows raises, with the address its handler commits.
                if (typeof fault.address === 'number')
                {
                    // A page held for another thread's read is the program's
                    // still: once the hold is over the access is made again.
                    if (reopened(fault.address < 0 ? fault.address >>> 0 : fault.address))
                    {
                        return retired;
                    }
                    // Its frame not back yet: the slice ends here and the access is made
                    // again once what it waits for came (`frameComing`).
                    if (frameLater)
                    {
                        frameLater = false;
                        stopped = true;
                        return retired;
                    }
                    takeFault(PAGE_FAULT, { address: fault.address, write: fault.write === true });
                }
                else
                {
                    takeFault(fault.vector);
                }
                return retired;
            }
            if (typeof fault.op === 'string')
            {
                // An instruction neither tier carries is answered as a
                // processor answers one it does not know: an invalid-opcode
                // fault the program's own handlers can take. Kept in the
                // diagnostics, where it once stopped the whole engine.
                const at = eip();
                if (untiered.length < UNTIERED_KEPT)
                {
                    untiered.push(`0x${hex(ram[at] ?? 0, 2)} (${fault.op}) at 0x${hex(at)}`);
                }
                takeFault(INVALID_OPCODE);
                return retired;
            }
            throw thrown;
        }
        if (state.trapped.length > 0)
        {
            for (const value of state.trapped.splice(0))
            {
                raiseTrap(value);
            }
        }
        if (state.halted)
        {
            halted = true;
        }
        return retired;
    };

    /**
     * Runs at most `maxInstructions` and answers how many were retired.
     *
     * While the guest stands at an address the translator has an entry for, the
     * translator runs it with what remains of the budget; otherwise the
     * interpreter runs the budget's worth of cold code in one call (5.2) until
     * it meets translated code, a trap or a stop. A `fault` exit builds the
     * fault record and stops the machine; a `halt` puts the processor where a
     * `hlt` would; a `trap` exit re-looks-up wherever the handler left eip.
     *
     * @param {number} maxInstructions
     * @returns {number}
     */
    const runSlice = (/** @type {number} */ maxInstructions)=>{
        // Between slices this thread holds no frame's delta: what waited on it is done.
        frames?.settle();
        section?.enter();
        try
        {
            return runSliceInside(maxInstructions);
        }
        finally
        {
            section?.leave();
        }
    };
    /** @param {number} maxInstructions */
    const runSliceInside = maxInstructions=>{
        const sliceAt = clock();
        const wallAt = now();
        if (sharedAt >= 0)
        {
            // What the process's other executors wrote over code meanwhile.
            runtime.takeCodeWrites();
        }
        // The memory may have grown on another executor since the last slice.
        fitRam();
        stopped = false;
        coming = null;
        feedDue = false;
        // A slice is the clock's tick: `hlt` holds a processor until its next
        // interrupt, and this host has no timer, so being asked to run is the
        // tick -- the guest goes on at the instruction after the `hlt`, and a
        // halt ends a slice, never the machine. A fault's halt ends the same
        // way: the layer has read the record and decided where to run.
        halted = false;
        if (!entered)
        {
            // Through the frame table, as every host read: the vector's frame need not
            // lie at its own place in the RAM.
            const vector = ramOffset(placed(entryVector));
            setEip(long ? Number(ramData.getBigUint64(vector, true))
                : ramData.getUint32(vector, true));
        }
        if (hotDecay > 0)
        {
            decayHot();
        }
        let remaining = maxInstructions;
        let ran = 0;
        const startedAt = eip();
        const trapsBefore = trapCrossings;
        // What the slice spent on the interpreter, for a slow slice's account of
        // itself: the instructions it took and the time they cost.
        let interpreted = 0;
        let interpretMs = 0;
        // And on forming regions, which the call below does before it hands
        // the batch to the worker.
        let formMs = 0;
        // The last region left through an untranslated exit: `eip` is a jump's target.
        let jumpedIn = false;
        // An ask the handler put off: the guest runs on to its next back edge first.
        let putOff = false;
        // Each slice's first rdtsc reads the clocks (`readTsc`).
        tscLooks = 0;
        while (remaining > 0 && !isHalted() && !isStopped() && !isFeedDue())
        {
            if (!putOff && interrupted())
            {
                // Cleared before it is answered: a store after the answer
                // looked is the next one's.
                Atomics.store(wholeWords, interruptWord, 0);
                interrupts++;
                if (interruptHandler?.() === false)
                {
                    // Not answered here (the thread is inside a routine whose
                    // lock the answer may wait for): stored again, so the
                    // guest leaves at its next back edge and is asked again.
                    Atomics.store(wholeWords, interruptWord, 0x7fffffff);
                    putOff = true;
                }
                continue;
            }
            putOff = false;
            if (translateDue)
            {
                // Form what the interpreter noted and carry on with the rest
                // of the budget: the slice's count is unchanged, so a loader
                // that never presents a frame still translates.
                translateDue = false;
                notedSinceFeed = false;
                retiredAtFeed = interpretedSoFar();
                const formAt = clock();
                formPending();
                formMs += clock() - formAt;
            }
            const at = eip();
            const entry = runtime.entryOf(at, x87Top());
            if (entry >= 0)
            {
                // With `timings`: what the tier ran in place of the run's misses,
                // shared among the starts it noted (`interpretedAt`).
                const tierWatched = timings && tierInstalled && wasmTier !== null;
                const tierBefore = tierWatched ? wasmTier?.entered() ?? 0 : 0;
                const startsBefore = tierWatched ? wasmTier?.startIndex() ?? 0 : 0;
                const exit = runtime.run(entry, remaining);
                if (tierWatched)
                {
                    const inTier = ((wasmTier?.entered() ?? 0) - tierBefore) >>> 0;
                    const noted = Math.min(256,
                        ((wasmTier?.startIndex() ?? 0) - startsBefore) >>> 0);
                    const share = noted > 0 ? Math.round(inTier / noted) : 0;
                    for (let i = share > 0 ? 1 : noted + 1; i <= noted; i++)
                    {
                        runtime.interpretedAt?.(starts[(startsBefore + noted - i) & 255], share);
                    }
                }
                jumpedIn = exit.kind === 'untranslated';
                remaining -= exit.retired;
                ran += exit.retired;
                if (exit.kind === 'interpreted' && wasmTier !== null)
                {
                    // A miss ran the wasm tier in place, which stopped short of
                    // an entry: what it stopped for, answered as for a run of it
                    // here (`interpretWasm`); an instruction it leaves, the budget
                    // or an entry at another top go round the loop.
                    const code = exit.vector;
                    if (code === WasmExit.HALT)
                    {
                        halted = true;
                        break;
                    }
                    if (code === WasmExit.FAULT)
                    {
                        takeTieredFault(wasmTier.exitValue());
                        break;
                    }
                    if (code === WasmExit.HOT)
                    {
                        runtime.noteHot(eip(), x87Top(), wasmTier.exitValue());
                        if (corkConfig?.feed === 'slice')
                        {
                            feedDue = true;
                        }
                        else
                        {
                            notedSinceFeed = true;
                        }
                    }
                    else if (code === WasmExit.CODE_WRITE)
                    {
                        invalidate(wasmTier.exitValue(), wasmTier.exitSize(), true);
                    }
                    else if (code === WasmExit.TRAP)
                    {
                        raiseTrap(wasmTier.exitValue());
                    }
                    if (notedSinceFeed && interpretedSoFar() - retiredAtFeed >= FEED_MIN_STEPS)
                    {
                        translateDue = true;
                    }
                }
                if (exit.kind === 'halt')
                {
                    halted = true;
                    break;
                }
                if (exit.kind === 'fault')
                {
                    takeTieredFault(exit.vector);
                    break;
                }
                if (exit.kind === 'trap')
                {
                    // A port write the region could not answer itself (x87
                    // held in its locals, or no trap import): it left past the
                    // write, and the handler runs here with the value it wrote.
                    raiseTrap(reg32[0]);
                    continue;
                }
                if (exit.kind === 'budget')
                {
                    if (remaining > 0 && interrupted())
                    {
                        // Left at a back edge for the word, not the budget:
                        // answered above, and the slice goes on.
                        continue;
                    }
                    break;
                }
                if (exit.retired === 0 && eip() === at)
                {
                    // The region at this (address, top) ran nothing -- it is
                    // compiled for another top, or leaves at its own entry.
                    // Force one interpreted instruction so the turn moves
                    // rather than spinning on the same entry. The registers
                    // are read before it, as the region found them.
                    forcedRegisters.set(reg32);
                    const forced = interpretRange(at, remaining, true);
                    runtime.forcedStep(at, x87Top(),
                        `region ran nothing (${exit.kind} ${exit.vector})`,
                        ()=>Array.from(forcedRegisters));
                    remaining -= forced;
                    ran += forced;
                    if (forced === 0 && eip() === at)
                    {
                        break;
                    }
                }
                continue;
            }
            const interpretAt = clock();
            const stepped = interpretRange(at, Math.min(remaining, INTERPRET_CHUNK), false,
                jumpedIn);
            interpretMs += clock() - interpretAt;
            interpreted += stepped;
            runtime.interpretedAt?.(at, stepped);
            jumpedIn = false;
            remaining -= stepped;
            ran += stepped;
            // A slice stopped (an access waiting for its frame) is not forced on.
            if (stepped === 0 && eip() === at && !stopped)
            {
                // A budget of zero, or a first instruction that retired
                // nothing: force one instruction rather than spinning on it.
                const forced = interpretRange(at, remaining, true);
                runtime.forcedStep(at, x87Top(), 'interpreter retired nothing');
                remaining -= forced;
                ran += forced;
                if (forced === 0 && eip() === at)
                {
                    break;
                }
            }
            if (now() - wallAt >= sliceMs)
            {
                break;
            }
        }
        fold();
        recent.push({ at: startedAt, end: eip(), retired: ran, traps: trapCrossings - trapsBefore,
            halted });
        // A slice is a few milliseconds; one of twenty holds a timer's thread,
        // and says what it spent them on.
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && timings)
        {
            runtime.noteStall?.(`slice i${interpreted}/${Math.round(interpretMs)}ms`
                + ` f${Math.round(formMs)}ms t${ran - interpreted} h${trapCrossings - trapsBefore}`,
            sliceAt, 20);
        }
        if (recent.length > RECENT)
        {
            recent.shift();
        }
        hotRetired += ran;
        return ran;
    };

    /** Takes the exact-quadword marks (`x87Exact`) off registers the host wrote. @param {number} mask */
    const dropExact = mask=>{
        if (layout.x87Exact !== undefined && layout.x87Exact >= 0)
        {
            block[inBlock.x87Exact] &= ~mask;
        }
    };

    const fpu = {
        /** @param {number} value */
        setResult(value){
            const top = (block[inBlock.x87Top] - 1) & 7;
            const empty = block[inBlock.x87Empty];
            const occupied = (empty >>> top & 1) === 0;
            block[inBlock.x87Top] = top;
            block[inBlock.x87Empty] = empty & ~(1 << top);
            if (occupied)
            {
                const status = blockView.getUint16(inBlock.x87Status, true);
                blockView.setUint16(inBlock.x87Status, status | 0x201, true);
            }
            blockView.setFloat64(x87At(top), occupied ? -Infinity : value, true);
            dropExact(1 << top);
        },
        /** @param {number} index */
        get(index){
            return blockView.getFloat64(x87At(block[inBlock.x87Top] + index), true);
        },
        pop(){
            const top = block[inBlock.x87Top];
            block[inBlock.x87Empty] |= 1 << top;
            block[inBlock.x87Top] = (top + 1) & 7;
        },
        depth(){
            const empty = block[inBlock.x87Empty];
            let count = 0;
            for (let index = 0; index < 8; index++)
            {
                count += (empty >>> index & 1) === 0 ? 1 : 0;
            }
            return count;
        },
        controlWord: ()=>blockView.getUint16(inBlock.x87Control, true),
        /** `fldcw`. @param {number} word */
        setControlWord(word){
            blockView.setUint16(inBlock.x87Control, word & 0xffff, true);
        },
        /** `fnstsw`, the stack's top left out. */
        statusWord: ()=>blockView.getUint16(inBlock.x87Status, true) & ~0x3800,
        /** `fnclex`: the exception flags, the summary and busy bits cleared. */
        clearExceptions(){
            const status = blockView.getUint16(inBlock.x87Status, true);
            blockView.setUint16(inBlock.x87Status, status & 0x7f00, true);
        },
    };

    /** @type {Record<string, any>} */
    const host = {
        /** The translator's runtime, for the layer's sampler and diagnostics. */
        cork: ()=>runtime,
        formPending,
        /** The memory's bytes past the guest's RAM: the engine's, every executor's. */
        engineBytes: ()=>engineBytes,
        /** What the translator was given to hold its modules in, if anything. */
        cacheBytes: ()=>cacheBytes ?? null,
        corkDiagnostics: ()=>({
            ...runtime.diagnostics(),
            // Whether this process runs in a gone one's memory rather than a new one.
            memoryReused: taken !== undefined,
            // Whether it runs in the run's one memory, its frames from the run's account.
            inRunMemory: spaced && given !== undefined,
            ...wasmTier === null ? {} : { interpretedRelaxedReads: wasmTier.relaxedReads() },
            // What the JavaScript interpreter retired, a hundred times slower than the tier.
            interpretedByScript: interpreter?.retired ?? 0,
            // And by either interpreter, the tier in wasm's runs from translated code included.
            interpreted: interpretedSoFar(),
            ...untiered.length === 0 ? {} : { untiered: [...untiered] },
        }),

        /** Lets the machine run: slices until it halts or is stopped. */
        run(){
            stopped = false;
            while (!isHalted() && !isStopped())
            {
                const before = eip();
                const stepped = runSlice(1 << 20);
                if (feedDue)
                {
                    // A hot start was noted: form it before the next slice so
                    // the hot body is not interpreted whole ahead of it.
                    formPending();
                }
                if (stepped === 0 && eip() === before && !feedDue)
                {
                    break;
                }
            }
        },
        /**
         * What the translator took of the tab's memory given back, as the
         * process or the executor goes (its modules go with it, unlet).
         */
        release(){
            const bytes = translationCharge.held();
            if (bytes > 0)
            {
                translationCharge.give(bytes);
            }
        },
        stop(){
            stopped = true;
            // Where the others interrupt this one, the stop takes the same
            // road: the slice ends at its next back edge, not at its next
            // region's end.
            if (interruptible)
            {
                Atomics.store(wholeWords, interruptWord, 0x7fffffff);
            }
        },
        /** Whether something asked the turn to end since the slice began (`stop`). */
        stopRequested: ()=>stopped,
        /** @param {boolean} value */
        setStopRequested(value){
            stopped = value;
        },
        /** Where executor `index`'s state page begins in the memory. */
        executorBase,
        /**
         * Whether this executor's translated code leaves at a back edge when
         * another stores its interrupt word: the process's own, with others.
         */
        interruptible,
        /**
         * What this executor runs, inside a slice, when another stored the word
         * (`interruptProcess`); the slice goes on after. A handler that answers
         * false has it asked again at the guest's next back edge.
         *
         * @param {(() => boolean | void) | null} handler
         */
        onInterrupt(handler){
            interruptHandler = handler;
        },
        /**
         * Asks the process's own executor for its answer before its slice ends:
         * stored after the ask is said, so the answer finds it.
         */
        interruptProcess(){
            if (interruptWord >= 0)
            {
                Atomics.store(wholeWords, interruptWord, 0x7fffffff);
            }
        },
        /** The slices the word interrupted. */
        interrupts: ()=>interrupts,
        runSlice,
        /**
         * What the slice just ended waits for: the commit of the bytes of a frame its
         * access found not back (`faultIn`), which come through this thread's event loop.
         * The thread parks on it rather than look again each slice; taken once.
         *
         * @returns {Promise<boolean> | null}
         */
        frameComing(){
            const awaited = coming;
            coming = null;
            return awaited;
        },

        /** One byte of guest memory, for the runtime's decoder. @param {number} at */
        readByte: at=>{
            const address = placed(hostAt(at));
            return holds(address, 1) ? ram[address] : 0;
        },
        /** Cork's own memory. */
        wasmMemory: ()=>memory,
        /**
         * Readies executor `index`'s pages before its worker takes the memory:
         * zeroed where a gone process may have left its engine's state there.
         * Only the process's own executor makes room.
         *
         * @param {number} index
         */
        makeRoomFor: index=>{
            if (executor !== 0 || !(index >= 1 && index < executors))
            {
                return;
            }
            const range = executorRange(index);
            // Its pages apart from the first's, past what the memory holds: the
            // memory reaches them now, the RAM held and its wrap as they were.
            const want = Math.ceil(range.to / 65536);
            reaches(memory, want * 65536);
            const have = memory.buffer.byteLength / 65536;
            if (want > have)
            {
                // An executor the machine has no memory for does not open: its
                // threads run on the executors the process has.
                if (byLength && !machineBudget.take((want - have) * 65536))
                {
                    refusedGrows++;
                    return false;
                }
                memory.grow(want - have);
            }
            // Its tables, written as it translates, the engine's where the
            // guest counts by what it was given.
            if (!byLength && !readied.has(index)
                && !tab.take(range.to - range.from, 'engine'))
            {
                refusedGrows++;
                return false;
            }
            if (index < dirtyExecutors && !readied.has(index))
            {
                new Uint8Array(memory.buffer).fill(0, range.from, range.to);
            }
            readied.add(index);
        },
        /**
         * Bytes the guest was given (a heap's reach, a commit, an image, a
         * stack) taken from the machine's memory where it counts by what was
         * given; false where it has no room, and the guest's allocation fails.
         *
         * @param {number} bytes
         */
        // A space larger than the RAM counts each frame it backs (`backRange`), not
        // the bytes a caller says it gave by the highest address it reached.
        chargeGuest: bytes=>mapped || chargeRam(bytes),
        /** Bytes the guest was given back. @param {number} bytes */
        giveGuest: bytes=>{
            if (mapped)
            {
                return;
            }
            ramGiven = Math.max(0, ramGiven - bytes);
            if (!byLength)
            {
                machineBudget.give(bytes);
            }
        },
        /** What the guest holds of its RAM limit, and the gifts refused past it. */
        ramGiven: ()=>({ given: ramGiven, limit: ramLimit, refused: refusedPastLimit,
            ceiling: ramCeiling, ceilingRefusedBecause }),
        /**
         * How many executors, from the first, may hold a gone process's state in
         * this memory once this process has gone: what the next process to take it
         * zeroes as each opens (`CorkHostConfig.reused`).
         */
        executorsTouched: ()=>Math.max(dirtyExecutors, ...[...readied].map(index=>index + 1)),
        /**
         * The machine's memory as the run holds it now (bytes) and the grows it
         * refused this process.
         */
        machineMemory: ()=>({ ...machineBudget.figures(), refusedGrows, growRefusedBecause }),
        /** The tab's account as the run holds it now: the engine's parts, the translations. */
        tabMemory: ()=>tab.figures(),
        /** The space's frames as Cellar counts them (`Frames.figures`); null where none. */
        framesFigures: ()=>frames?.figures() ?? null,
        /**
         * What a process taking this memory next is told of the engine's pages
         * (`CorkHostConfig.reused`'s `engine`): where they lie, and the ranges of
         * the executors that may hold this process's state there.
         *
         * @returns {{ layout: string, ranges: [number, number][] }}
         */
        engineLeft: ()=>{
            const touched = Math.max(dirtyExecutors, ...[...readied].map(index=>index + 1));
            /** @type {[number, number][]} */
            const ranges = [];
            for (const range of [...Array.from({ length: touched }, (_, index)=>
                executorRange(index)), sharedRange])
            {
                if (range.to > range.from)
                {
                    ranges.push([range.from, range.to]);
                }
            }
            return { layout: engineLayout, ranges };
        },
        /** The eager flags word. */
        getEflags: eflagsWord,
        /** The x87 stack's top, for the runtime's entry lookup. */
        x87Top,
        /** Cork's own layout; the reserve is not carved from the guest's RAM. */
        stateLayout: ()=>layout,
        /**
         * The processor this executor plays from its next instruction (the
         * kernel's trade), the one `cpuid` names; undefined, its own.
         *
         * @param {number | undefined} processor
         */
        playProcessor(processor){
            played = processor;
            nameProcessor(processor ?? layout.processor ?? 0);
        },
        halt(){
            halted = true;
        },
        halted: ()=>halted,
        haltedFlag: ()=>(halted ? 1 : 0),
        /** @param {number} value */
        setHaltedFlag(value){
            halted = value !== 0;
        },
        wake(){
            halted = false;
        },
        /** @param {(value: number) => void} handler */
        onTrap(handler){
            trapHandler = handler;
        },
        raiseTrap,

        /** @param {number} at @param {number} length @returns {Uint8Array} */
        readPhysical: (at, length)=>{
            if (framesApart(hostAt(at), length))
            {
                // In frames apart: their pieces copied out, one after another.
                const bytes = new Uint8Array(length);
                for (const [offset, piece, address] of framePieces(hostAt(at), length))
                {
                    if (holds(address, piece))
                    {
                        bytes.set(ram.subarray(address, address + piece), offset);
                    }
                }
                return bytes;
            }
            const address = placed(hostAt(at));
            if (holds(address, length))
            {
                return ram.subarray(address, address + length);
            }
            // Past the RAM a growing memory holds: zeros, as a page never given.
            const bytes = new Uint8Array(length);
            bytes.set(ram.subarray(Math.min(address, held), Math.min(address + length, held)));
            return bytes;
        },
        /** @param {number} at */
        readU32: at=>{
            if (framesApart(hostAt(at), 4))
            {
                return new DataView(host.readPhysical(at, 4).slice().buffer).getUint32(0, true);
            }
            const address = placed(hostAt(at));
            return !holds(address, 4) ? 0
                : (address & 3) === 0 ? ramWords[ramOffset(address) / 4] >>> 0
                    : ramData.getUint32(ramOffset(address), true);
        },
        /**
         * Dwords, signed, into an array: a host call's stack words in one call.
         *
         * @param {number} to @param {number} count @param {number[]} into @param {number} at
         */
        readU32sInto: (to, count, into, at)=>{
            if (framesApart(hostAt(to), count * 4))
            {
                for (let word = 0; word < count; word++)
                {
                    into[at + word] = host.readU32(to + word * 4) | 0;
                }
                return;
            }
            const address = placed(hostAt(to));
            const from = ramOffset(address);
            const inside = holds(address, count * 4);
            for (let word = 0; word < count; word++)
            {
                into[at + word] = inside || holds(address + word * 4, 4)
                    ? ramData.getInt32(from + word * 4, true) : 0;
            }
        },
        /** @param {number} at */
        readF32: at=>{
            if (framesApart(hostAt(at), 4))
            {
                return new DataView(host.readPhysical(at, 4).slice().buffer).getFloat32(0, true);
            }
            const address = placed(hostAt(at));
            return holds(address, 4) ? ramData.getFloat32(ramOffset(address), true) : 0;
        },

        /** @param {number} at @param {Uint8Array} bytes */
        writePhysical: (at, bytes)=>{
            const address = hostAt(at);
            if (mapped)
            {
                writesBacked(address, address + bytes.length);
            }
            hostWrites++;
            hostWrittenBytes += bytes.length;
            // Each frame's piece where it lies; what was made of them dropped by address.
            for (const [offset, piece, into] of framePieces(address, bytes.length))
            {
                copyAround(into, bytes.subarray(offset, offset + piece));
            }
            invalidate(address, bytes.length);
        },
        /** @param {number} at @param {Uint8Array} bytes */
        writeData: (at, bytes)=>{
            const address = hostAt(at);
            if (mapped)
            {
                writesBacked(address, address + bytes.length);
            }
            hostWrites++;
            hostWrittenBytes += bytes.length;
            // Each frame's piece where it lies; what was made of them dropped by address.
            for (const [offset, piece, into] of framePieces(address, bytes.length))
            {
                copyAround(into, bytes.subarray(offset, offset + piece));
            }
            invalidate(address, bytes.length);
        },
        /**
         * A dword the host stores into data: one word into the RAM, nothing
         * made for it, where it lies whole in the RAM clear of the engine's
         * own ranges; anywhere else the bytes go as writeData's.
         *
         * @param {number} at @param {number} value
         */
        writeU32Data: (at, value)=>{
            if (mapped)
            {
                writesBacked(hostAt(at), hostAt(at) + 4);
            }
            const address = placed(hostAt(at));
            if (address < 0 || (address & 3) !== 0 || acrossEngine(address, 4))
            {
                dword.setUint32(0, value >>> 0, true);
                host.writeData(at, dwordBytes);
                return;
            }
            reach(address + 4);
            ramWords[ramOffset(address) / 4] = value | 0;
            hostWrites++;
            hostWrittenBytes += 4;
            invalidate(hostAt(at), 4);
        },
        /**
         * Bytes already in the RAM -- swapped there by the host, written by a
         * worker sharing it -- taken as written: what was made of them is
         * dropped, and nothing is copied, so a store another executor made
         * to them meanwhile stays.
         *
         * @param {number} at @param {number} length
         */
        wrote: (at, length)=>{
            const address = hostAt(at);
            hostWrites++;
            hostWrittenBytes += length;
            invalidate(address, length);
        },
        /** @param {number} at @param {number} value @param {number} length */
        fillData: (at, value, length)=>{
            const address = hostAt(at);
            if (mapped && value === 0)
            {
                // A frame not backed is zero when it is given (`backRange`): zeroes
                // go only into those backed, and a reservation zeroed holds nothing.
                hostWrites++;
                hostWrittenBytes += length;
                const end = address + length;
                owning(address, end);
                for (let from = address; from < end; from = (frameOf(from) + 1) * 0x10000)
                {
                    if (isBacked(frameOf(from)))
                    {
                        const next = (frameOf(from) + 1) * 0x10000;
                        fillAround(placed(from), 0, Math.min(end, next) - from);
                    }
                }
                invalidate(address, length);
                return;
            }
            if (mapped)
            {
                writesBacked(address, address + length);
            }
            hostWrites++;
            hostWrittenBytes += length;
            for (const [, piece, into] of framePieces(address, length))
            {
                fillAround(into, value, piece);
            }
            invalidate(address, length);
        },

        /** @param {string} name @returns {number} */
        readReg32(name){
            if (name === 'eip')
            {
                return eip();
            }
            if (name === 'eflags')
            {
                return eflagsWord();
            }
            const index = REGISTERS.indexOf(name);
            if (index === -1)
            {
                throw new Error(`Unknown register "${name}"`);
            }
            return regLow(index);
        },
        /** @param {string} name @param {number} value */
        writeReg32(name, value){
            if (name === 'eip')
            {
                setEip(value);
                return;
            }
            if (name === 'eflags')
            {
                setEflags(blockView, inBlock, value);
                return;
            }
            const index = REGISTERS.indexOf(name);
            if (index === -1)
            {
                throw new Error(`Unknown register "${name}"`);
            }
            if (reg64 !== null)
            {
                // A dword write, which in long mode clears the upper half.
                reg64[index] = BigInt(value >>> 0);
                return;
            }
            reg32[index] = value | 0;
        },
        /** The register width: 64 for a long-mode process. */
        bits: ()=>bits,
        /**
         * A long-mode register whole, by its name (rax..r15, rip).
         *
         * @param {string} name @returns {bigint}
         */
        readReg64(name){
            if (name === 'rip')
            {
                return BigInt(eip());
            }
            const index = REGISTERS64.indexOf(name);
            if (reg64 === null || index === -1)
            {
                throw new Error(`Unknown register "${name}"${reg64 === null ? ' (32-bit)' : ''}`);
            }
            return reg64[index];
        },
        /** @param {string} name @param {bigint} value */
        writeReg64(name, value){
            if (name === 'rip')
            {
                setEip(Number(BigInt.asUintN(64, value)));
                return;
            }
            const index = REGISTERS64.indexOf(name);
            if (reg64 === null || index === -1)
            {
                throw new Error(`Unknown register "${name}"${reg64 === null ? ' (32-bit)' : ''}`);
            }
            reg64[index] = BigInt.asUintN(64, value);
        },

        /**
         * The general registers in place, for the bridge's crossing; none in long
         * mode, whose registers are quadwords (`readReg64`).
         *
         * @returns {Int32Array | null}
         */
        registerFile: ()=>(long ? null : reg32),
        /** @param {number} base @param {number} size */
        noteStack: (base, size)=>{
            runtime.noteStack(base, size);
        },
        /**
         * @param {number} address @param {number} length
         * @returns {number[] | null}
         */
        takeWrites: (address, length)=>runtime.takeWrites?.(address, length) ?? null,
        /** @param {number} address @param {number} length */
        markWritten: (address, length)=>runtime.markWritten?.(address, length),
        /**
         * Where an untested read of `address` finds RAM (the engine's
         * `wrappedAddress`): the address itself inside RAM. Null from an engine
         * that does not say.
         *
         * @param {number} address
         * @returns {number | null}
         */
        wrappedAddress: address=>{
            if (growing)
            {
                return (address & held - 1) >>> 0;
            }
            // A space larger than the RAM holds every address of it where it is.
            if (mapped && address < space)
            {
                return address;
            }
            return typeof engine.wrappedAddress === 'function'
                ? engine.wrappedAddress(address, memorySize) : null;
        },
        /**
         * Opens or closes pages to the program, as a reservation's commit and
         * VirtualProtect do: a closed one faults any access, with its address.
         * Not with `checkReads: false`, where translated reads never test -- a
         * translated read would wrap into RAM where the interpreter faults, the
         * same instruction answering two ways for the whole run; left unset,
         * the first fault on such a page has reads tested from then on
         * (`takeFault`). Never below `closedBelow`, in the engine's own pages
         * or past RAM, which stay closed. Answers whether it did.
         *
         * @param {number} address @param {number} length @param {boolean} open
         */
        pageAccess: (address, length, open)=>{
            // The page flags hold the space: past it, no page wrapped onto is closed.
            if (corkConfig?.checkReads === false || !runtime.pages || address + length > spaceTop)
            {
                return false;
            }
            const start = Math.max(spaceTop > 2 ** 32 ? address : address >>> 0, closedBelow);
            const end = Math.min(start + (length >>> 0), mapped ? space : memorySize);
            if (mapped)
            {
                // Kept for the frames not backed yet, applied below to those that are.
                const closed = /** @type {NonNullable<typeof keptClosed>} */ (keptClosed);
                for (let page = pageOf(start); page < Math.ceil(end / 4096); page++)
                {
                    if (open)
                    {
                        closed.and(page >>> 5, ~(1 << (page & 31)));
                    }
                    else
                    {
                        closed.or(page >>> 5, 1 << (page & 31));
                    }
                }
                for (let frame = frameOf(start); frame < Math.ceil(end / 0x10000); frame++)
                {
                    if (!isBacked(frame))
                    {
                        continue;
                    }
                    const from = Math.max(start, frame * 0x10000);
                    const to = Math.min(end, (frame + 1) * 0x10000);
                    for (let page = pageOf(from); page < Math.ceil(to / 4096); page++)
                    {
                        if (engineHolds(page * 4096))
                        {
                            continue;
                        }
                        // A held page the program opens stays closed until the hold ends;
                        // one it closes stays closed after (`keptShut`, `holdPages`).
                        const holding = (runtime.pages.get(page) & PAGE_HELD) !== 0;
                        if (open && !holding)
                        {
                            runtime.pages.clearRange(page * 4096, 4096, PAGE_INACCESSIBLE);
                        }
                        else if (!open)
                        {
                            runtime.pages.markRange(page * 4096, 4096, PAGE_INACCESSIBLE);
                        }
                    }
                }
                checkFrames(start, end);
                return true;
            }
            // Past the RAM a growing memory holds the pages stay closed; what the
            // program asked is kept for when the memory grows over them (`growTo`).
            if (end > held && length > 0)
            {
                closedPastHeld ??= new Uint8Array(0x100000);
                closedPastHeld.fill(open ? 0 : 1, Math.max(start, held) >>> 12,
                    Math.ceil(end / 4096));
            }
            // Either side of the engine's pages, inside the RAM held.
            let from = start;
            const inside = Math.min(end, held);
            for (const range of [...engineRanges, { from: inside, to: inside }])
            {
                const to = Math.min(range.from, inside);
                if (to > from)
                {
                    if (open)
                    {
                        runtime.pages.clearRange(from, to - from, PAGE_INACCESSIBLE);
                    }
                    else
                    {
                        runtime.pages.markRange(from, to - from, PAGE_INACCESSIBLE);
                    }
                    // A held page the program closes stays closed when the hold
                    // ends; one it opens stays held until then.
                    for (let page = from >>> 12; page < Math.ceil(to / 4096); page++)
                    {
                        if ((runtime.pages.get(page) & PAGE_HELD) !== 0)
                        {
                            if (open)
                            {
                                runtime.pages.markRange(page * 4096, 4096, PAGE_INACCESSIBLE);
                            }
                            else
                            {
                                runtime.pages.clearRange(page * 4096, 4096, PAGE_HELD);
                            }
                        }
                    }
                }
                from = Math.max(from, range.to);
            }
            checkFrames(start, inside);
            return true;
        },
        /**
         * Holds whole pages from the program's accesses while another thread
         * reads them where they lie, or lets them go: a held page is closed as
         * one the program closed, but an access there goes to the held page's
         * handler (`onHeldPage`), which waits the hold out, and is made again.
         * Translated reads, which do not test their page, read it as before.
         * A page held already stays as it is. Answers whether it held them: not
         * where any page is closed by the program, the engine's, past the RAM held,
         * below `closedBelow`, or one whose stores go untested (a thread's stack
         * while stores through esp test no page).
         *
         * @param {number} address @param {number} length  page-aligned
         * @param {boolean} hold
         */
        holdPages: (address, length, hold)=>{
            const flags = runtime.pages;
            const start = spaceTop > 2 ** 32 ? address : address >>> 0;
            const end = start + (length >>> 0);
            if (!flags || end > spaceTop || start % 4096 !== 0 || end % 4096 !== 0)
            {
                return false;
            }
            if (!hold)
            {
                for (let page = pageOf(start); page < end / 4096; page++)
                {
                    if ((flags.get(page) & PAGE_HELD) !== 0)
                    {
                        // A page the program closed meanwhile stays closed.
                        const shut = mapped && keptClosed !== null && keptShut(page);
                        flags.clearRange(page * 4096, 4096,
                            shut ? PAGE_HELD : PAGE_HELD | PAGE_INACCESSIBLE);
                        frames?.release(page * 4096, 4096);
                    }
                }
                return true;
            }
            // In a space the range is the program's where its frames are backed;
            // elsewhere where the memory holds it.
            if (start < closedBelow || (!mapped && end > held))
            {
                return false;
            }
            for (let page = pageOf(start); page < end / 4096; page++)
            {
                const pageFlags = flags.get(page);
                if ((pageFlags & PAGE_HELD) === 0 && ((pageFlags & PAGE_INACCESSIBLE) !== 0
                    || engineHolds(page * 4096) || (mapped && !isBacked(page >>> 4))))
                {
                    return false;
                }
            }
            if (!storesTested(start, end - start))
            {
                // A store through esp there would not stop at the hold.
                return false;
            }
            // A held page is pinned, a pin a page: its frame stays where the reader
            // reads it, never evicted, discarded or unmapped under it.
            /** @type {number[]} */
            const pinned = [];
            for (let page = pageOf(start); page < end / 4096; page++)
            {
                if ((flags.get(page) & PAGE_HELD) !== 0)
                {
                    continue;
                }
                if (frames !== null && frames.pin(page * 4096, 4096) !== 'ok')
                {
                    for (const one of pinned)
                    {
                        frames.release(one * 4096, 4096);
                    }
                    return false;
                }
                pinned.push(page);
            }
            for (const page of pinned)
            {
                flags.markRange(page * 4096, 4096, PAGE_INACCESSIBLE | PAGE_HELD);
            }
            return true;
        },
        /**
         * Whether every store into the range tests its pages: not a thread's stack while
         * stores through esp go untested (cork's `looseStacks`), where a hold or a closed
         * page would not stop them.
         *
         * @param {number} address @param {number} length
         */
        storesTested: (address, length)=>storesTested(address, length),
        /**
         * Whether any page of the range is held (`holdPages`): a host write over none
         * has nothing to wait for.
         *
         * @param {number} address @param {number} length
         */
        pagesHeld: (address, length)=>{
            const flags = runtime.pages;
            const start = spaceTop > 2 ** 32 ? address : address >>> 0;
            if (!flags || length <= 0 || start >= spaceTop)
            {
                return false;
            }
            const last = pageOf(Math.min(spaceTop, start + length) - 1);
            for (let page = pageOf(start); page <= last; page++)
            {
                if ((flags.get(page) & PAGE_HELD) !== 0)
                {
                    return true;
                }
            }
            return false;
        },
        /**
         * Who waits out a hold an access found (`holdPages`): answers whether
         * the page is open again.
         *
         * @param {((address: number) => boolean) | null} handler
         */
        onHeldPage(handler){
            heldPageHandler = handler;
        },
        /**
         * An access another executor of the process found held, waited out here.
         *
         * @param {number} address  whole, as `reopened` has it: a far one lies past 4 GiB
         */
        offerHeldPage: address=>heldPageHandler?.(address) === true,
        /**
         * Where a guest address's byte lies in `ramView`: its frame's place
         * (`roadmap/mmu.md`). A span is in one place only within a frame.
         *
         * @param {number} at
         */
        placed: at=>placed(hostAt(at)),
        /** Where the frame table lies in the memory's buffer, in bytes; -1 where there is none. */
        framesAt: ()=>(mmuWord < 0 ? -1 : mmuWord * 4),
        /** Whether the RAM lies in the run's memory (a space), not in a memory of its own. */
        ramInRun: ()=>spaced,
        /** The guest's RAM in place, byte 0 at address 0, as much of it as the memory holds. */
        ramView: ()=>{
            fitRam();
            // Not with an image past 4 GiB: a view in place would miss its alias.
            return hostAlias === undefined ? ram : null;
        },
        /**
         * Grows a growing memory to hold `end` bytes of RAM (`growTo`); answers the
         * RAM it holds, the whole RAM for a memory that does not grow.
         *
         * @param {number} end
         */
        growTo: end=>growTo(end >>> 0),
        /**
         * Whether the guest's memory holds [from, to), which the guest is given -
         * grown to where it grows (`growTo`).
         *
         * @param {number} from @param {number} to
         */
        back: (from, to)=>(mapped ? backRange(from, to) : growTo(to) >= to),
        /**
         * Backs [from, to), whole frames none backed yet, with `source` (`sourceRange`):
         * each frame filled by it when first touched. False where the memory is no space
         * backed by frames, has no room, or holds a frame of it already.
         *
         * @param {number} from @param {number} to @param {RangeSource} source
         */
        source: (from, to, source)=>mapped && sourceRange(from, to, source),
        /**
         * Maps [from, to), whole frames none backed yet, as an image read from its file
         * where it lies in the run's cache, on every executor (`mapFile`). False where
         * it cannot, and nothing is backed.
         *
         * @param {number} from @param {number} to @param {MappedFile} image
         */
        mapFile: (from, to, image)=>mapped && mapFile(from, to, image),
        /**
         * Makes a source's frames touching [from, to) their program's own (`owning`): a
         * page of an image made writable (VirtualProtect) is the program's private copy.
         *
         * @param {number} from @param {number} to
         */
        own: (from, to)=>{
            owning(from, to);
        },
        /**
         * Gives back the RAM's frames under the whole frames of [from, to), which
         * nothing of the guest's holds any longer (`unbackRange`); nothing where
         * the memory is not a space backed by frames.
         *
         * @param {number} from @param {number} to
         */
        unback: (from, to)=>{
            if (mapped)
            {
                unbackRange(from, to);
            }
        },
        /** The RAM the memory holds now. */
        ramHeld: ()=>{
            fitRam();
            return held;
        },
        /** Whether the memory grows as the guest is given more (`engineArea`). */
        growing: ()=>growing,
        /** Whether the memory is a space whose frames are backed as the guest is given them. */
        backsByFrame: ()=>mapped,
        /**
         * Gives every frame of the RAM back to the run's account once the process is
         * gone (`giveBackAll`), and its own range (`giveSlotBack`): how many frames of
         * the RAM; 0 where the memory is no space.
         */
        giveBackAll: ()=>{
            const unmapped = mapped ? giveBackAll() : 0;
            giveSlotBack();
            return unmapped;
        },
        /** Where a space's process's own range begins, for its other executors; -1 elsewhere. */
        slotAt: ()=>stateAt ?? -1,
        /** The run's free frames of the RAM, where the memory is a space; null elsewhere. */
        framesFree: ()=>spacePages?.free() ?? null,
        /** The space's frames (Cellar's), where the memory is a space; null elsewhere. */
        frames: ()=>frames,
        /**
         * Pins a thread's stack, [low, high), once, until its frames are unbacked
         * (`stackPins`); nothing where the memory is no space. False where the frames
         * could not be pinned, said as a loss.
         *
         * @param {number} low @param {number} high
         */
        pinStack: (low, high)=>{
            if (frames === null || stackPins.has(low) || high <= low)
            {
                return true;
            }
            const answer = frames.pin(low, high - low);
            if (answer !== 'ok')
            {
                lose(`the stack at 0x${low.toString(16)} could not be pinned (${answer}): a region`
                    + ' reading it through its delta may read another frame');
                return false;
            }
            stackPins.set(low, high);
            return true;
        },
        /**
         * A program's word about its memory (MEM_RESET, Discard/Offer/Reclaim/Prefetch-
         * VirtualMemory) said to the whole frames of [from, to): `discard` lets them go now,
         * `offer` when room is wanted, `reclaim` takes them back (false where some went),
         * `pageIn` reads them back. True where the memory is no space, which keeps all.
         *
         * @param {'discard' | 'offer' | 'reclaim' | 'pageIn'} kind
         * @param {number} from @param {number} to
         */
        hint: (kind, from, to)=>{
            if (frames === null)
            {
                return true;
            }
            const first = kind === 'pageIn' ? Math.floor(from / 0x10000) : Math.ceil(from / 0x10000);
            const end = kind === 'pageIn' ? Math.ceil(to / 0x10000) : Math.floor(to / 0x10000);
            if (end <= first)
            {
                return true;
            }
            const at = first * 0x10000;
            const length = (end - first) * 0x10000;
            if (kind === 'discard')
            {
                frames.discard(at, length);
            }
            else if (kind === 'offer')
            {
                frames.offer(at, length);
            }
            else if (kind === 'reclaim')
            {
                return frames.reclaim(at, length);
            }
            else
            {
                frames.pageIn(at, length);
            }
            return true;
        },
        /**
         * Called with the RAM held each time the memory grows.
         *
         * @param {(held: number) => void} listener
         */
        onGrow: listener=>{
            growListeners.push(listener);
        },
        /** The guest range the engine keeps for its tables, empty where none. */
        engineRange: ()=>({ ...engineArea }),
        /** The state block, for the block-based context capture and the tests. */
        block: ()=>block,
        blockLayout: ()=>inBlock,
        /** The host-built fault record, or null. */
        fault: ()=>lastFault,
        /**
         * Offers each fault to `handler` before recording it: one it answers
         * true for is the handler's, and eip is wherever the handler left it.
         *
         * @param {(fault: import('./faults.js').GuestFault) => boolean} handler
         */
        onFault(handler){
            faultHandler = handler;
        },
        /**
         * A fault another executor of the process took, offered to this one's handler
         * with that executor's state in this one's block: whether the handler claimed it.
         *
         * @param {any} fault
         */
        offerFault: fault=>faultHandler?.(fault) === true,
        clearFault(){
            lastFault = null;
        },
        fpu: ()=>fpu,

        /**
         * One XMM register's four lanes as u32 bit patterns, in a buffer of the caller's own.
         * @param {number} index
         */
        readXmm: index=>xmm.slice(index * 4, index * 4 + 4),
        /** The XMM registers where they lie in the state block, valid until the thread runs. */
        xmmBytes: ()=>new Uint8Array(xmm.buffer, xmm.byteOffset, xmm.byteLength),
        /**
         * Lanes written as they come: a Uint32Array takes a lane's bits modulo 2^32 itself.
         * @param {number} index @param {Uint32Array} words
         */
        writeXmm(index, words){
            xmm.set(words, index * 4);
        },
        readMxcsr: ()=>blockView.getUint32(inBlock.mxcsr, true) >>> 0,
        /** @param {number} value */
        writeMxcsr(value){
            blockView.setUint32(inBlock.mxcsr, value >>> 0, true);
        },
        x87State(){
            const registers = new Float64Array(8);
            // As bytes: a signalling NaN read as a double and stored as one may
            // come back quieted where the engine compiled the store so.
            const registerBytes = new Uint8Array(registers.buffer);
            const raw = new Uint8Array(128);
            for (let index = 0; index < 8; index++)
            {
                const at = x87At(index);
                registerBytes.set(block.subarray(at, at + 8), index * 8);
                raw.set(block.subarray(at, at + 16), index * 16);
            }
            const top = x87Top();
            return {
                top,
                empty: block[inBlock.x87Empty],
                control: blockView.getUint16(inBlock.x87Control, true),
                status: (blockView.getUint16(inBlock.x87Status, true) & ~0x3800
                    | top << 11) & 0xffff,
                registers,
                raw,
            };
        },
        /**
         * @param {{ top: number, empty: number, control: number, status: number,
         *     raw: Uint8Array }} state
         */
        restoreX87State(state){
            block.set(state.raw, inBlock.x87);
            dropExact(0xff);
            block[inBlock.x87Top] = state.top & 7;
            block[inBlock.x87Empty] = state.empty & 0xff;
            blockView.setUint16(inBlock.x87Control, state.control, true);
            blockView.setUint16(inBlock.x87Status, state.status & ~0x3800, true);
        },

        /** @returns {number} instructions retired since boot */
        instructionCount(){
            fold();
            return counted;
        },
        eip,
        trapCrossings: ()=>trapCrossings,
        /** The I/O ports the program touched other than the trap port. */
        ports: ports.diagnostics,
        /** The last thirty-two interpreted run starts (a jump's target, or where
         * straight-line code resumed) with their first bytes, oldest first, two
         * per string. */
        recentStarts: ()=>{
            const out = [];
            for (let i = 224; i < 256; i += 2)
            {
                const parts = [];
                for (let k = 0; k < 2; k++)
                {
                    const at = starts[(startIndex() + i + k) & 255] >>> 0;
                    let bytes = '';
                    for (let n = 0; n < 8; n++)
                    {
                        bytes += hex(ram[at + n] ?? 0, 2);
                    }
                    parts.push(`${hex(at)}:${bytes}`);
                }
                out.push(parts.join(' '));
            }
            return out;
        },
        /** The last slices as short strings, newest last. */
        recentSlices: ()=>recent.map(r=>`${hex(r.at)}->${hex(r.end)} r${r.retired} t${r.traps}`
            + (r.halted ? ' H' : '')),
        hostWrites: ()=>hostWrites,
        hostWrittenBytes: ()=>hostWrittenBytes,
        compiledModules: ()=>runtime.counters().modules,
        // Both interpreters' instructions, the wasm tier's among them: a frame's
        // share of them is what tells a drop on new code from one in translated code.
        interpretedSteps: ()=>interpretedSoFar(),
        /** The instructions the interpreter tier in wasm retired, for a gate that judges it. */
        wasmRetired: ()=>wasmRetired,
        instructionStats: ()=>null,
        profile: {
            available: ()=>false,
            start: ()=>false,
            stop(){},
            read: ()=>null,
        },
    };

    /**
     * Runs the time-stamp counter on the guest's clock from here on.
     *
     * @param {() => number} readMs  milliseconds of guest time
     */
    host.useGuestClock = readMs=>{
        guestClock = readMs;
        host.publishGuestClock();
    };
    /** Writes the guest's clock where the process's other executors read it, if they do. */
    host.publishGuestClock = ()=>{
        if (shared !== null && guestClock !== null)
        {
            shared.publish(Math.round(guestClock() * 1000));
        }
    };
    // The record a region left is folded into the flags word first, the same
    // state said whole: a saved context's word is what GetThreadContext answers
    // and what a context set back puts in place, and the record would be dropped
    // there - a .NET collector restores the context it read once it is done.
    host.captureContext = (/** @type {any} */ into)=>{
        eflagsWord();
        return captureBlockContext(host, into);
    };
    host.restoreContext = (/** @type {any} */ context)=>{
        restoreBlockContext(host, context);
        entered = true;
    };
    // A host access holds this thread's section while it reads the frame table and the
    // bytes: no frame it reads is written out or given back under it.
    if (section !== null)
    {
        const inside = section;
        for (const name of /** @type {const} */ (['readPhysical', 'readU32', 'readU32sInto',
            'readF32', 'writePhysical', 'writeData', 'writeU32Data', 'fillData']))
        {
            const access = /** @type {(...args: any[]) => any} */ (host[name]);
            /** @type {any} */ (host)[name] = (/** @type {any[]} */ ...args)=>{
                inside.enter();
                try
                {
                    return access(...args);
                }
                finally
                {
                    inside.leave();
                }
            };
        }
    }
    return host;
}

/**
 * A space's two code blocks (cork's `spaceLayout`), each translated by a
 * runtime of its own: the image's, from past 4 GiB, and the one below 4 GiB,
 * where the system's libraries, the heap and a JIT's pages lie. A RIP picks
 * the runtime, an entry of the second is told apart by `LOW_ENTRY`, and the
 * stores into code one's run met reach the other's code too. A jump from one
 * block into the other leaves translated code, and the host's loop enters
 * the other runtime there. Whatever else is asked of it is the image's.
 * `interpretedAt` is told the ring of starts' dwords, which name the block below
 * 4 GiB: a diagnostic, kept by the runtime that address names.
 *
 * @template {Record<string, any>} T
 * @param {T} image @param {Record<string, any>} low
 * @returns {T}
 */
function twoBlockRuntime(image, low){
    const LOW_ENTRY = 2 ** 30;
    /** @param {number} at */
    const below = at=>at < 2 ** 32;
    /** @param {string} name */
    const byRip = name=>(/** @type {number} */ at, /** @type {any} */ a, /** @type {any} */ b)=>
        (below(at) ? low : image)[name]?.(at, a, b);
    // Asked for at every crossing: taken once, not through the image's proxy each time.
    const { entryOf: imageEntryOf, run: imageRun } = image;
    /** The two runtimes' slice counters, summed (`counters`). @type {Record<string, any>} */
    const summed = {};
    const lowEntryOf = low.entryOf.bind(low);
    const lowRun = low.run.bind(low);
    /** @type {Record<string, any>} */
    const own = {
        /** @param {number} at @param {number} top */
        entryOf: (at, top)=>{
            if (!below(at))
            {
                return imageEntryOf(at, top);
            }
            const entry = lowEntryOf(at, top);
            return entry < 0 ? entry : entry + LOW_ENTRY;
        },
        /** @param {number} entry @param {number} budget */
        run: (entry, budget)=>{
            const fromLow = entry >= LOW_ENTRY;
            const exit = fromLow ? lowRun(entry - LOW_ENTRY, budget) : imageRun(entry, budget);
            if ((exit.staleSize ?? 0) > 0)
            {
                (fromLow ? image : low).stored(exit.staleAt, exit.staleSize, true);
            }
            return exit;
        },
        noteHot: byRip('noteHot'),
        missAt: byRip('missAt'),
        /** @param {number} page */
        storesTested: page=>image.storesTested?.(page) !== false
            && low.storesTested?.(page) !== false,
        forcedStep: byRip('forcedStep'),
        interpretedAt: byRip('interpretedAt'),
        translatePending: ()=>Promise.all([image.translatePending(), low.translatePending()]),
        /** @param {number} address @param {number} length @param {boolean} [guest] */
        stored: (address, length, guest)=>{
            image.stored(address, length, guest);
            low.stored(address, length, guest);
        },
        /** @param {number} address @param {number} length */
        codeWritten: (address, length)=>{
            image.codeWritten(address, length);
            low.codeWritten(address, length);
        },
        takeCodeWrites: ()=>image.takeCodeWrites() + low.takeCodeWrites(),
        readsFaulted: ()=>{
            image.readsFaulted?.();
            low.readsFaulted?.();
        },
        /** @param {number} base @param {number} size */
        noteStack: (base, size)=>{
            image.noteStack(base, size);
            low.noteStack(base, size);
        },
        /** @param {(address: number) => boolean} seen */
        seenWith: seen=>{
            image.seenWith?.(seen);
            low.seenWith?.(seen);
        },
        /** @param {number} [from] @param {number} [to] */
        framesWritten: (from, to)=>{
            image.framesWritten?.(from, to);
            low.framesWritten?.(from, to);
        },
        /** @param {any} entry @param {() => number} entered */
        interpretWith: (entry, entered)=>{
            low.interpretWith?.(entry, entered);
            return image.interpretWith?.(entry, entered);
        },
        diagnostics: ()=>({ ...image.diagnostics(), belowBlock: low.diagnostics() }),
        // Into one record kept, as each runtime's own: asked at every slice.
        counters: ()=>{
            const first = /** @type {Record<string, any>} */ (image.counters());
            const second = /** @type {Record<string, any>} */ (low.counters());
            for (const key in first)
            {
                const value = first[key];
                summed[key] = typeof value === 'number' && typeof second[key] === 'number'
                    ? value + second[key] : value;
            }
            return /** @type {any} */ (summed);
        },
    };
    // Whatever else is asked is the image's, through the prototype.
    return /** @type {T} */ (Object.setPrototypeOf(own, image));
}

/**
 * The translator's runtime as a host that keeps RIP whole sees it: a space's
 * code lies in the 4 GiB block from `codeBase`, and the runtime's
 * addresses are offsets in it (cork's `spaceLayout`). A RIP outside the block
 * has no entry and is not counted hot: the interpreter runs it.
 *
 * @template {Record<string, any>} T
 * @param {T} runtime @param {number} codeBase
 * @returns {T}
 */
function codeBlockRuntime(runtime, codeBase){
    if (codeBase === 0)
    {
        return runtime;
    }
    /** @param {number} at */
    const inside = at=>at >= codeBase && at - codeBase < 2 ** 32;
    const byRip = new Set(['noteHot', 'missAt', 'forcedStep', 'interpretedAt']);
    // Each method made once: run is asked for at every slice.
    /** @type {Map<string | symbol, any>} */
    const made = new Map();
    return new Proxy(runtime, {
        get(target, key){
            if (made.has(key))
            {
                return made.get(key);
            }
            const answer = wrap(target, key);
            if (typeof answer === 'function')
            {
                made.set(key, answer);
            }
            return answer;
        },
    });

    /** @param {Record<string, any>} target @param {string | symbol} key */
    function wrap(target, key){
        const value = target[/** @type {string} */ (key)];
        if (key === 'entryOf')
        {
            return (/** @type {number} */ at, /** @type {number} */ top)=>(inside(at)
                ? value.call(target, at - codeBase, top) : -1);
        }
        if (byRip.has(/** @type {string} */ (key)))
        {
            return (/** @type {number} */ at, /** @type {any[]} */ ...rest)=>(inside(at)
                ? value.call(target, at - codeBase, ...rest) : undefined);
        }
        return typeof value === 'function' ? value.bind(target) : value;
    }
}
