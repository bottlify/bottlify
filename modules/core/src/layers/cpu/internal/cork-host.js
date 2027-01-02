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

import { createHotStarts } from './hot-starts.js';
import { createGatherPause } from './gather-pause.js';
import { entrySlotsOf } from './entry-slots.js';
import { growthOf, liesIn } from '../../../system/buffer-now.js';
import { HOST_MS, readHost } from '../../../system/host-clock.js';
import { bindTextMemory } from '../../../system/text-kernel.js';
import { countForward, MACHINE_MS, UPTIME_MS } from '../../../system/guest-time.js';
import { standing } from '../../../system/sections.js';
import { writeMade } from '../../../system/port.js';
import { ACCOUNT_UNIT, FRAME_CHECK, FRAME_ENTRY_BITS, FRAME_OUT, FRAME_SEAM, FRAME_TRIMMED,
    TOLD_BYTES, framesBytes, isUnmapped, mapFrame,
    markFrameClosed, openAccount, openCharge, openFrames, openQuiet, openWords, quietBytes, reaches,
    bufferReaching, copyWithinRun, wordsBytes, zero } from '@bottlify/cellar';
import { CORK_TSC_MHZ } from '../machine.js';
import { TRANSLATION_WEIGHT, runSharedCharge } from './shared-charge.js';
import { keptLater } from '../../../system/kept-later.js';
import { createCodeReckoning } from './code-reckoning.js';
import { createCompiledBytes } from './compiled-bytes.js';
import { exceptionName, hostFault, toldWhere } from './faults.js';
import { releasedCode, runsJavaScriptCore, runsV8 } from './gc-nudge.js';
import { captureBlockContext, restoreBlockContext } from './context.js';
import { framesPrefix } from './executor-channel.js';
import { createPorts } from './ports.js';
import { createLentRoom, lentRoomBytes } from './lent-room.js';
import { WORD_STORES_BYTES, createWordStores } from './word-stores.js';
import { createLeftInstructions } from './left-instructions.js';
import { createTinyFloats } from './tiny-floats.js';
import { AT, MACHINE, TSC_CELLS_BYTES, UPTIME, openTsc } from './tsc.js';
import { PagingTimes, TimedPageFile } from './paging-times.js';
import { bitsFloat } from '../../../system/floats.js';
import { markGuest, ownedMemory } from '../../../system/buffers.js';
import { movesUnseen } from './watched-thread.js';
import { bodiesFile, bodiesOf, laidSource, readMapped, writeMapped } from '../../../system/laid-image.js';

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

/** The account rounds the outstanding amount of each charge as a whole.
 * @param {number} wasmBytes */
const chargedBytes = wasmBytes=>Math.ceil(wasmBytes * TRANSLATION_WEIGHT / ACCOUNT_UNIT)
    * ACCOUNT_UNIT;

/** Register names in the state block's reg32 view, in index order. */
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
/** Long mode's sixteen, as the 64-bit block holds them. */
const REGISTERS64 = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10',
    'r11', 'r12', 'r13', 'r14', 'r15'];

/**
 * How many rdtscs in a row read the clocks once (`readTsc`), and within how many
 * instructions they are in a row: about a microsecond of them.
 */
const TSC_LOOK_EVERY = 8;
const TSC_LOOK_WORK = 2000;

/**
 * The longest range of a file filled as it is mapped into a space's one run: some hundredths of
 * a second, where a longer one costs the space the one compare a read there takes.
 */
const FILLED_AT_ONCE = 16 << 20;
/** The translator's page flag that closes a page (`PageFlag.INACCESSIBLE`). */
const PAGE_INACCESSIBLE = 1;
/** The longest piece `readInto` copies a byte at a time rather than through a view of it. */
const BYTEWISE_COPY = 256;
/** Both states of a watch (cork's WATCH and WRITTEN). */
const PAGE_WATCHED = 4 | 64;
/** cork's NO_EXECUTE: a page that reads and runs nothing. */
const PAGE_NO_EXECUTE = 16;
/** cork's AWAY: a page code flat over a space's run does not find there. */
const PAGE_AWAY = 128;
/**
 * A page closed only while another thread reads it where it lies (`holdPages`): closed, and
 * told from one the program closed by the mark of what runs nothing, which only the pages below
 * `runsFrom` have beside. All of it in one byte, as one look must tell the two apart.
 */
const PAGE_HELD = PAGE_INACCESSIBLE | PAGE_NO_EXECUTE;
/** `Frames.windowStateAt`'s word: every frame of the space in its run has its page, one may be
 * away (its pages' flags say so), or the space's frames lie in one run no more. */
const RUN_WHOLE = 0;
const RUN_AWAY = 1;
const RUN_LEFT = 2;
/** The vector a region leaves with before an instruction it would fault at or store into code
 * by (`HELD` in cork's emit/memory.js). */
const LEFT_HELD = 1;
/** The frames paged out it reads back for that, where they are all that is away. */
const BROUGHT_MOST = 16;
/** Of the homes others have, the pieces a report names. */
const LARGEST_KEPT = 8;
/** Why a process's code leaves its run (`leftFor`): a host mapped a frame past it, unless this
 * thread knows better; or the space is at its end. */
const NOT_FOUND = 'its memory lies where it does not look';
const SPACE_LEFT = 'the space gave its run up';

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
/** Interpreted stretches between two looks at the clock. */
const STRETCHES = 256;
const SLICE_MS = 8;
const STALL_MS = 20;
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
/** The debug exception: after an instruction begun with TF set. */
const DEBUG = 1;
/** The trap flag in EFLAGS. */
const TF = 1 << 8;
/** STATUS_IO_DEVICE_ERROR: what an in-page error says the read of the page failed with. */
const IN_PAGE_STATUS = 0xc0000185;
/** A Cellar frame no access may read through its entry: paged out or trimmed. */
const FRAME_AWAY = FRAME_OUT | FRAME_TRIMMED;
const GENERAL_PROTECTION = 13;
/** A host's counts, by place (`totals`): fields of an object changed its shape as each grew past a
 * small integer, and the slice's loop left its optimised code for it a hundred times in a run. */
const RETIRED = 0, LAST_WORD = 1, WRITES = 2, WRITTEN_BYTES = 3;
/** The starts kept by the interpreter in JavaScript, in the host's part of a state page. */
const STARTS = 256;
/** How many of those the diagnostics name. */
const UNTIERED_KEPT = 16;
/** Instructions interpreted with esp off its stack and no memory under it (`stackLeft`) before
 * the process's stacks are tested instead: a program that counts in esp is no slower for it. */
const ESP_ASTRAY = 2 ** 16;
/**
 * How long one access is asked again for a page other threads change each time, no
 * instruction run between: past it the access is the program's fault, and a loss said.
 */
const AGAIN_MS = 10_000;
/** How long a program's access waits for a page of the run for its frame, and how often it
 * looks: one comes back as another thread ends its use of it. */
const ROOM_MS = 10_000;
const ROOM_LOOK_MS = 10;
/** Asked again later than this is another access's wait, not the same one going round. */
const AGAIN_GAP_MS = 1000;
/**
 * The longest host write into the RAM made a dword at a time (`copyIn`): the
 * structures a call fills in, past which a byte copy is faster and has no
 * thread reading it as it is written.
 */
const WORDWISE_BYTES = 256;
/** Instructions of code no block holds before the program's journal is told of it. */
const TOLD_UNTRANSLATABLE = 1_000_000;
/** The names an engine module must export for this host. */
const ENGINE_EXPORTS = Object.freeze([
    'createEngine', 'ownLayout', 'pagesFor', 'Tables', 'STATE_BLOCK_SIZE',
    'eflagsOf', 'setEflags', 'executorLayout', 'executorBytes', 'executorTablesBytes',
    'tablesSize', 'blockFields',
    'sharedCodeBytes', 'STATE_SPARE_AT', 'STATE_HELD', 'HOT_SLOTS', 'HOST_ROUNDS', 'Round',
    'Rounds', 'Slices',
]);

/**
 * @param {number} value
 * @param {number} [width]
 */
const hex = (value, width = 8)=>(value >>> 0).toString(16).padStart(width, '0');

/**
 * The spaces this thread runs, by the run's memory: each process's own opening of its
 * frames. A space gives pages for the account's demand only at its own next call, so
 * the spaces of the processes beside one another on one thread give only when this
 * thread calls them.
 *
 * @type {WeakMap<WebAssembly.Memory, Set<import('@bottlify/cellar').Frames>>}
 */
const spacesHere = new WeakMap();

/** A read for a report (`look`) of a page that is on the disk, or never filled. */
export class NotInMemory extends Error {
    /** @param {number} address */
    constructor(address){
        super(`0x${address.toString(16)} is not in memory`);
        this.name = 'NotInMemory';
    }
}

const nothing = ()=>{};
/** What a walk of a map that is empty goes over, with no walker made. @type {readonly never[]} */
const NO_RANGES = [];
/** @param {import('@bottlify/cellar').Frames} space */
const settleSpace = space=>{
    space.settle();
};
/** What the calls that may wait for room are made of (`roomFor`), each a function of what it is
 * given: a page brought back made four closures.
 * @param {import('@bottlify/cellar').Frames} opened @param {number} frame */
const faultFrame = (opened, frame)=>opened.fault(frame);
/** @param {import('@bottlify/cellar').Frames} opened @param {number} frame @param {number} count */
const pinCounted = (opened, frame, count)=>opened.pinFrames(frame, count);
/** @param {import('@bottlify/cellar').Frames} opened @param {number} first @param {number} end */
const mapRun = (opened, first, end)=>opened.map(first * 0x10000, (end - first) * 0x10000);
/** A map whose pages come at their first access (Cellar's). */
const AT_TOUCH = Object.freeze({ deferred: true });
/** @param {import('@bottlify/cellar').Frames} opened @param {number} first @param {number} end */
const mapAtTouch = (opened, first, end)=>opened.map(first * 0x10000, (end - first) * 0x10000,
    AT_TOUCH);
/** How a thread's stack is backed: what its code reaches by one delta is as long as its row
 * (`nameStack`), so it takes one never touched before the pieces a program gave back. */
const IN_A_ROW = Object.freeze({ row: /** @type {const} */ (true) });
/** @param {import('@bottlify/cellar').Frames} opened @param {number} first @param {number} end */
const mapRow = (opened, first, end)=>opened.map(first * 0x10000, (end - first) * 0x10000,
    IN_A_ROW);
/**
 * One ask of `call` (a `map`, `source` or `fault` of a space's frames) for Cellar's
 * `withRoom`: every space of this thread settled first, so each gives for the demand
 * what it can; null where the call is `later` still.
 *
 * @template {string} Answer
 * @param {() => Answer} call @param {Set<import('@bottlify/cellar').Frames>} here
 */
const askRoom = (call, here)=>{
    here.forEach(settleSpace);
    const answer = call();
    return answer === 'later' ? null : answer;
};
/** What `withRoom` says it refused. */
const roomRefused = ()=>'no page for the frames of a process\'s space';

/**
 * The images a space's process mapped from files (`mapFile`), in its own range past the
 * pages it keeps closed: a generation word and the frames the process was given
 * (`GIVEN_WORD`), then a slot an image - its serial (0 free), its description in words
 * (`writeMapped`) and its clean frames (`CLEAN_WORD`) - so every executor of the process
 * gives its own opening of the frames the image's source before it touches one.
 */
const IMAGE_SLOTS = 128;
const IMAGE_SLOT_BYTES = 2048;
const IMAGES_BYTES = 64 + IMAGE_SLOTS * IMAGE_SLOT_BYTES;
const GIVEN_WORD = 2;
/** In a slot, its last word: how many of its frames are the file's still, charged to none. */
const CLEAN_WORD = IMAGE_SLOT_BYTES / 4 - 1;
/** How a frame about to be written is made its program's: the write is made whatever is
 * answered, so past the commit limit where it must be. */
const WRITTEN = Object.freeze({ past: true });
/** How one that may be written later is: refused, and said so, where there is no commit for it. */
const REFUSABLE = Object.freeze({ refusal: true });
/** A range's clean frames once it is unmapped: far below 0, whoever subtracts from it late. */
const UNMAPPED = -(2 ** 30);

/**
 * What a range of a space's frames is made from (Cellar's `FrameSource`). `owned`: the
 * frames its program may write, charged as they are mapped. After a fill's 'later', `wait`
 * waits a bounded time (true: ask again; false: the `later` was room; else why the bytes
 * cannot come here); `arrival` promises their commit through this thread's event loop.
 *
 * @typedef {import('@bottlify/cellar').FrameSource & { owned?: Iterable<number>,
 *     wait?: (frame: number) => boolean | string,
 *     arrival?: () => true | string | Promise<boolean> | null }} RangeSource
 */

/** @typedef {import('../../../system/laid-image.js').MappedFile} MappedFile */

/**
 * Hosts on this thread share one Cellar reader slot per space; only the outer trap may
 * relinquish it during a transfer, as a nested slice can still hold a translation. A wait
 * runs outside every section of the thread, so that frames can go: another process's too,
 * in whose host call this slice runs, or two threads so crossed hold the pages from each
 * other.
 */

/**
 * @typedef {{ quiet: import('@bottlify/cellar').Quiet, enter: () => void,
 *     single: () => boolean, leave: () => void, aside: () => void, back: () => void,
 *     outside: <T>(work: () => T) => T, close: () => void, holdTurn: () => void,
 *     endTurn: () => void, turnHeld: () => boolean, clear: () => boolean,
 *     byWasm: (inside: boolean) => void }} Section
 */

/** This thread's sections, by quiet's memory and place. @type {WeakMap<object, Map<number, Section & { users: number }>>} */
const sections = new WeakMap();

/** @param {Section} one */
const asideOf = one=>one.aside();
/** @param {Section} one */
const backOf = one=>one.back();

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
    /** Whether the section stands for this turn of the event loop alone (`holdTurn`). */
    let turn = false;
    const endTurn = ()=>{
        if (turn)
        {
            turn = false;
            section.leave();
        }
    };
    /** How deep the thread was in it at each `outside` under way: one in another's wait, and so on.
     * A list grows and shrinks at each, and is made anew for it. */
    const asides = new Int32Array(256);
    let asideOnes = 0;
    /** @type {Section & { users: number }} */
    const section = {
        quiet,
        users: 1,
        single: ()=>depth === 1,
        // The host's own code outside a call of the program - a control painted after an await -
        // is in no section: one that uses a view on is, till its turn ends.
        holdTurn: ()=>{
            if (depth === 0)
            {
                turn = true;
                section.enter();
                queueMicrotask(endTurn);
            }
        },
        endTurn,
        turnHeld: ()=>turn,
        byWasm: inside=>{
            depth = inside ? 1 : 0;
        },
        clear: ()=>depth === 0,
        enter: ()=>{
            if (depth++ === 0)
            {
                standing.sections++;
                quiet.enter(slot);
            }
        },
        leave: ()=>{
            if (--depth === 0)
            {
                standing.sections--;
                quiet.leave(slot);
            }
        },
        aside: ()=>{
            asides[asideOnes++] = depth;
            if (depth > 0)
            {
                depth = 0;
                standing.sections--;
                quiet.leave(slot);
            }
        },
        back: ()=>{
            const held = asideOnes > 0 ? asides[--asideOnes] : 0;
            if (held > 0)
            {
                standing.sections++;
                quiet.enter(slot);
                depth = held;
            }
        },
        outside: work=>{
            byAt.forEach(asideOf);
            try
            {
                return work();
            }
            finally
            {
                byAt.forEach(backOf);
            }
        },
        close: ()=>{
            if (--section.users === 0)
            {
                endTurn();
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
export const reaching = (memory, end)=>bufferReaching(memory, end);

/**
 * @typedef {Object} CorkHostConfig
 * @property {any} engine  The cork engine module: `{ createEngine, ownLayout,
 *     pagesFor, Tables, STATE_BLOCK_SIZE }`.
 * @property {() => string | null} [writer]  Host call charged by the memory layer.
 * @property {number} memorySize   The guest's window: the RAM its address space
 *     reaches.
 * @property {number} [commitLimit]  What the guest may be given in all (images,
 *     stacks, the heap's reach): the RAM and the page file; a gift past it is
 *     refused (`chargeGuest`). None where not given.
 * @property {number} [codeBase]   A 64-bit space's (`space`) 4 GiB block the process's code
 *     lies in.
 * @property {{ at: number, size: number }} [hostAlias]  With `codeBase`: the image's span at
 *     its low dword, kept free below 4 GiB; a host access there is the image's (`codeBase`
 *     past it), the pointer a handler reads as `args[i] >>> 0`. The RAM is lent in place
 *     (`ramView`) then only to who looks up where each address lies.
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
 *           executor's state page, its tables, the record its executors share - a run of the
 *           RAM's frames the first executor took.
 * @property {number} [executorAt]  With `space`, for an executor past the first: where its own
 *           state page and tables lie, a run taken for it (`makeRoomFor`).
 * @property {boolean} [cleared]  False where those pages were another's: this host clears them,
 *           on its own thread, before it reads them. Default true.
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
 * @property {(brief: Record<string, any>) => void} [tellInterpreted]  Takes what `interpretedBy`
 *     counted, every so often: of an executor that answers no report while it is at work.
 * @property {{ memory: WebAssembly.Memory, state: Int32Array, epoch: number, retired: number,
 *     plays: number, bell: Int32Array, go: number }} [counted]  Of an executor in a thread of its
 *     own, the words others read how it does by, and those it is told by (`Word`, `Bell` of
 *     executor-channel.js).
 * @property {(body: Uint8Array, n: number) => boolean} [keepKnown]  Takes a piece of what the next
 *     run of the program is to translate before it is asked for (`knownCode`), a while after the
 *     last of it came: whether it had room.
 * @property {((name: string, options?: { disk?: 'kept' | 'run' | 'never',
 *     idle?: 'go' | 'stay' }) => {
 *     with: <T>(key: string, read: (body: Uint8Array) => T,
 *     options?: { wait?: boolean }) => T | undefined,
 *     look?: (key: string) => 'hot' | 'cold' | null,
 *     put?: (key: string, bytes: Uint8Array) => boolean,
 *     waitFor?: (key: string, timeoutMs: number) => boolean }) | null}
 *     [cacheSpace]  A space of the run's cache by its name, read in place: where an image
 *     mapped from a file is read (`mapFile`)
 * @property {(space: string, key: string) => boolean | string | Promise<void>}
 *     [warmBody]  A body of a space an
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
 * @property {(space: string, names: string[]) => (() => void) | null} [needBodies]  Bodies
 *     an image is mapped from, that stay until what it answers is called where only this
 *     thread's event loop brings one back: a host call that touches the image holds it
 * @property {(at: number, page: number, pages: number) => void} [onSpace]  Told the space the
 *     process made: where its head lies, and its own range, `pages` pages from `page`
 * @property {(detail: string) => void} [onStands]  Told where an access of the program's has
 *     waited a second for a page of the run (`roomLater`)
 * @property {(space: { host: any, frames: any, pages: any, memory: WebAssembly.Memory }) => void}
 *     [whileOutside]  A gate's: told each time this thread left its section of the space's
 *     frames for a wait, before it waits, when any frame not pinned may go
 * @property {(detail: string) => void} [onStacksTested]  Told once why stores through esp are
 *     tested from then on (`looseStacks`), which costs translated code some speed
 * @property {(detail: string) => void} [onHashFull]  Told once by each runtime whose entry hash
 *     has no room for one more entry (`entrySlotsOf`)
 * @property {(detail: string) => void} [onNoTables]  Told once that translating waits for room.
 * @property {(detail: string) => void} [onRunLeft]  Told once why a flat process's code reads
 *     the frame table from then on, all of it (`flatSpace`): one region that misses the run
 *     goes to the table alone and is not told
 * @property {(detail: string) => void} [onLoss]  Says what the guest lost (a frame that
 *     could not come back); without it the loss throws
 * @property {(detail: string) => void} [onDeparture]  Told once what the program asked of the
 *     processor that is done otherwise (`tiny-floats.js`)
 * @property {'length' | 'given'} [guestCharge]  How the guest's memory is counted
 *     against the machine's (`guestByLength`): its length, or what it was given.
 * @property {number} [memoryHolder]  The holder of the run's account this process
 *     takes on, given back whole as it is gone.
 * @property {{ active: boolean }} [startup]  Refusal during process construction is fatal.
 * @property {import('./tsc.js').TscPlace} [tsc]  The time-stamp counter every executor of
 *     the process shares, in the run's memory (`tsc.js`; with `run`): the guest's clock as
 *     the process last published it, and the last count any of them read.
 * @property {{ simd: boolean, tailCalls: boolean, sharedMemory: boolean,
 *     defaultNaNNegative: boolean }} [features]  What the engine translates for in place of
 *     what it finds in this host's: the tests run here what another host's translator makes.
 * @property {32 | 64} [bits]  64 for a long-mode (x86-64) process: the engine's 64-bit state
 *     block, run on its long-mode interpreter, on one executor. Default 32.
 */


// Below 4 GiB by a shift: a fraction on the way is an object to V8 until the code is optimised.
const LOW_END = 2 ** 32;
/** The frame an address lies in, of a space past 4 GiB too. @param {number} address */
const frameOf = address=>(address < LOW_END ? address >>> 16 : Math.floor(address / 0x10000));
/** The page an address lies in, of a space past 4 GiB too. @param {number} address */
const pageOf = address=>(address < LOW_END ? address >>> 12 : Math.floor(address / 4096));

/**
 * How many halvings of the hot counts the interpreter's decoded runs are kept over, met
 * again or not: some 17 thousand million instructions, half a minute or more of a game.
 * Of the runs Call of Duty 4 holds after four minutes, nine in ten were last met two
 * minutes before or earlier.
 */
const RUNS_KEPT_HALVINGS = 128;
/** One instruction read again, some 60 ns, in so many retired is a loss worth 4 MB of the run. */
const READ_AGAIN = 512;
/** Instructions retired between two looks at it. */
const READ_LOOKED = 2 ** 27;
/** After so many of them the counts of hot starts are halved, however little was interpreted. It is
 * the machine's time and no number of frames, which nothing here knows: some 9 s at 500 million a
 * second, so what a start is to be met in is every second frame at 10 a second and every eighth at
 * 30. Under 4 frames a second a start of every frame may stay interpreted. */
const LOOKS_HALVE = 32;

/** The least a runtime is given to hold its modules in: its own `cacheBytes` 0 would be none. */
const LEAST_CACHE = 8 << 20;

/** The bytes of a word that are not zero, as their top bits. @param {number} word */
const nonzeroBytes = word=>(((word & 0x7f7f7f7f) + 0x7f7f7f7f) | word) & 0x80808080;

/**
 * Halves every hot count, four to a word, `halvings` times over: a count is then a
 * rate (`hotDecay`). A count that was not zero stays 1 at least - a region is formed
 * of the code that ran (`seenWith`), and a start halved to nothing read as never run,
 * cutting regions there. So counts of 0 and 1 stand as they are, nearly all of them once
 * a program is translated: eight words of such are passed over by one test, and left
 * unwritten, their page perhaps never touched.
 *
 * @param {Uint32Array} words  a multiple of eight @param {number} halvings  1 to 8
 */
export function halveCounts(words, halvings){
    const kept = (0xff >>> halvings) * 0x01010101;
    for (let run = 0; run < words.length; run += 8)
    {
        const any = words[run] | words[run + 1] | words[run + 2] | words[run + 3]
            | words[run + 4] | words[run + 5] | words[run + 6] | words[run + 7];
        if ((any & 0xfefefefe) === 0)
        {
            continue;
        }
        for (let at = run; at < run + 8; at++)
        {
            const word = words[at];
            const halved = (word >>> halvings) & kept;
            words[at] = halved | ((nonzeroBytes(word) & ~nonzeroBytes(halved)) >>> 7);
        }
    }
}

/**
 * The jumps after which a start is a translation candidate (`hotThreshold`).
 *
 * @param {{ hotThreshold?: number } | undefined} cork
 */
const hotThresholdOf = cork=>cork?.hotThreshold ?? 64;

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

/**
 * Whether a host's guest lies in a space larger than its RAM, or as large: a 2 GiB
 * bottle's frames lie anywhere too.
 *
 * @param {Pick<CorkHostConfig, 'engine' | 'space' | 'memorySize'>} config
 */
const isSpaced = ({ engine, space, memorySize })=>space !== undefined && space >= memorySize
    && typeof engine?.nullFrameOf === 'function';

/**
 * Loads what `createCorkHost`, which waits for nothing, needs of the engine for this
 * config: the one build of its interpreter in wasm that the layout it makes runs.
 *
 * @param {Pick<CorkHostConfig, 'engine' | 'space' | 'memorySize' | 'bits' | 'run' | 'cork'>} config
 * @param {import('../engine.js').WasmInterpreterModule | null} [interpreter]  the process's,
 *     compiled, where it hands it over (`reuseInterpreter`)
 */
export async function loadHostEngine(config, interpreter = null){
    const { engine, bits, space, run, cork } = config;
    if (cork?.worker === 'here')
    {
        await engine.loadTranslatorHere(run?.address === 'i64');
    }
    if (cork?.wasmInterpreter !== false)
    {
        await engine.loadInterpreter?.({ bits, ...isSpaced(config)
            ? { address: run?.address, ...bits === 64 ? { space } : {} } : {} }, interpreter);
    }
}

/** Whether a module's function takes addresses of 64 bits. @param {(from: any, to: any) => void} change */
const isWide = change=>{
    try
    {
        // Neither side: nothing changes.
        change(0, 0);
        return false;
    }
    catch (e){
        void e;
        return true;
    }
};

/**
 * Builds the cork host over a memory of its own.
 *
 * @param {CorkHostConfig} config
 */
export function createCorkHost(config){
    const { engine, memorySize, trapPort, entryVector, initialStack, stack, cork: corkConfig,
        closedBelow = 0, readThrough = [], noExecuteBelow = 0, executors = 1,
        executor = 0, memory: given, tsc, features, translationZone, bits = 32,
        codeBase = 0, hostAlias, memoryBudget, startup,
        memoryHolder, memoryRoom = null, onMemoryRefused, guestCharge, commitLimit = Infinity,
        space = memorySize, slotAt, executorAt, cleared = true, run: runMemory } = config;
    if (corkConfig?.callReturn === false)
    {
        throw new Error('cpu: callReturn: false is for cork\'s own tests: no run is made with it');
    }
    const long = bits === 64;
    /**
     * A space larger than the RAM (`space`): the memory is the run's (`run`), grown as its
     * frames are given (Cellar's pages), and the process's own range - its state page,
     * tables, other executors' pages - a run of those frames.
     */
    const spaced = isSpaced(config);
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
    const machineBudget = {
        ...machine,
        /** @param {number} bytes @param {string} [kind] */
        take: (bytes, kind = 'guest')=>machine.take(bytes, kind),
        /** @param {number} bytes @param {string} [kind] */
        give: (bytes, kind = 'guest')=>machine.give(bytes, kind),
        /** @param {number} bytes */
        overdraw: bytes=>machine.overdraw(bytes, 'guest'),
    };
    // An image past 4 GiB as the host is handed it: a pointer's low dword (a handler
    // reads `args[i] >>> 0`). The image's span below 4 GiB is kept free (`app.js`), so a
    // host access there is the image's, in the block from `codeBase`.
    const aliasFrom = hostAlias?.at ?? 0;
    const aliasTo = hostAlias === undefined ? 0 : aliasFrom + hostAlias.size;
    /** @param {number} address */
    const hostAt = address=>(address >= aliasFrom && address < aliasTo ? address + codeBase
        : address);
    // Where code may run from: a closed range runs nothing either.
    const runsFrom = Math.max(closedBelow, noExecuteBelow) >>> 0;
    /** The first page that lies there whole. */
    const runsFromPage = Math.ceil(runsFrom / 4096);
    for (const name of ENGINE_EXPORTS)
    {
        if (engine?.[name] === undefined)
        {
            throw new Error(`cpu: the cork engine module does not export ${name}`);
        }
    }
    const { createEngine, ownLayout, pagesFor, Tables, STATE_BLOCK_SIZE, interpret, blockState,
        eflagsOf, setEflags, WasmExit, Hosts, executorLayout, executorBytes, executorTablesBytes,
        tablesSize,
        blockFields, STATE_SPARE_AT, STATE_HELD } = engine;
    if (!(executor >= 0 && executor < executors))
    {
        throw new Error(`cpu: executor ${executor} of ${executors}`);
    }
    // How long an interpreted slice may take: a test's own where it names one
    // (`EngineConfig`), so its slices are cut by instructions alone.
    const sliceMs = corkConfig?.sliceMs ?? SLICE_MS;
    const toldOutside = config.whileOutside ?? null;
    /** `wait` with `whileOutside` told first. @template T @param {() => T} wait */
    const toldBefore = wait=>()=>{
        toldOutside?.({ host, frames, pages: spacePages, memory: framesMemory });
        return wait();
    };
    // The clock the host and its translator decide by (`EngineConfig.clock`): the
    // machine's, or the guest's own, the instructions it retired (`virtualNow`).
    const virtualClock = corkConfig?.clock === 'virtual';

    // The guest RAM is the whole memorySize; the tables and the state block are
    // memory of cork's own beside it, not carved out of the guest's. `own` is
    // the first executor's layout.
    // The entry hash's slots are the bottle's (`entrySlotsOf`) unless the config names a size.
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
        ...(corkConfig?.hashSlots ? { hashSlots: corkConfig.hashSlots }
            : runMemory ? { hashSlots: entrySlotsOf(runMemory) } : {}) };
    // Long mode's RAM reaches the whole 4 GiB only in a space: a memory of its own keeps
    // the window's last page from it (`longLayout`).
    if (long && !spaced && memorySize > 2 ** 32 - 4096)
    {
        throw new Error('cpu: long mode\'s whole 4 GiB is RAM only in a space (`space`)');
    }
    let own = ownLayout(layoutOptions);
    const blockSize = long ? engine.STATE_BLOCK_SIZE_64 : STATE_BLOCK_SIZE;
    // The guest's addresses the engine's part of the state page holds: closed to the program for
    // good. Its first page stays open, where a read through a null pointer finds zeroes as on a
    // page nobody maps, and so does the rest of the range, as the program's. None where the state
    // page lies past the RAM.
    const enginePages = own.ramBase === 0 && !spaced
        ? { from: own.regs, to: own.regs + STATE_HELD }
        : { from: 0, to: 0 };
    /** Whether the engine holds a guest address. @param {number} address */
    const engineHolds = address=>acrossEngine(address, 1);
    const tables = tablesSize(own);
    // A profiling run (`blockProfile`) has the block profile past the tables,
    // and the interpreter tier in wasm its hot counts past that.
    const profileSize = import.meta.BOTTLIFY_DIAGNOSTICS !== false && corkConfig?.blockProfile
        ? Tables.BLOCK_PROFILE_SIZE : 0;
    const wasmWanted = typeof engine.createWasmInterpreter === 'function'
        && corkConfig?.wasmInterpreter !== false;
    const past = tables + profileSize + (wasmWanted ? engine.WASM_INTERPRETER_AREA : 0);
    // A space whose code block lies past 4 GiB: the block below it, where the libraries that could
    // be moved, the heap and a JIT's pages lie, is translated by a runtime of its own
    // (`twoBlockRuntime`), its tables past everything of the first's on each executor.
    const lowWanted = long && spaced && codeBase !== 0 && corkConfig?.lowBlock !== false;
    const lowPages = lowWanted ? Math.ceil(tables / 65536) : 0;
    // Every other executor's: its state page, its tables and what lies past them, and its tables
    // of the block below.
    const executorFirstPages = Math.ceil((executorBytes(own) - tables + past) / 65536);
    const executorPages = executorFirstPages
        + (lowWanted ? Math.ceil(executorTablesBytes(own) / 65536) : 0);
    /** What the executors know of code together, a record for each block. */
    const blockRecordPages = executors > 1
        ? Math.ceil(engine.sharedCodeBytes(executors) / 65536) : 0;
    const sharedPages = blockRecordPages * (lowWanted ? 2 : 1);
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
    const ranges = corkConfig?.watchWrites;
    if (ranges !== undefined && typeof engine.writeTraceBytes !== 'function')
    {
        throw new Error('cpu: this engine cannot measure watchWrites');
    }
    const traceBytes = ranges === undefined ? 0 : engine.writeTraceBytes(ranges, spaceTop);
    // The interpreters in JavaScript, the reference the other is tested against: a program runs
    // on them where it is told to, or has a write trace, which watches their stores.
    if ((!wasmWanted || traceBytes)
        && typeof (long ? engine.interpret64 : engine.interpret) !== 'function')
    {
        throw new Error('cpu: the engine has no interpreter in JavaScript, which'
            + ` ${wasmWanted ? 'a write trace' : 'wasmInterpreter: false'} runs on`);
    }
    const spaceFrames = spaceTop / 0x10000;
    const keptClosedWords = spaceFrames * 16 / 32;
    const keptClosedBytes = wordsBytes({ count: keptClosedWords });
    /** What the process keeps in its own range past its tables: those bits, its images, what it
     * says of itself to `word-stores.js`, and where the pages lent to its executors lie. */
    const keptBytes = keptClosedBytes + IMAGES_BYTES + WORD_STORES_BYTES
        + lentRoomBytes(executors);
    /**
     * The space's frames' head (Cellar's `openFrames`) and its threads' quiet words, the
     * last pages of the process's own range: a slot of quiet for each thread of the run.
     */
    const quietSlots = spaced ? /** @type {NonNullable<typeof runMemory>} */ (runMemory)
        .identities.count : 0;
    const framesHead = spaced ? framesBytes({ count: spaceFrames,
        pageCount: /** @type {NonNullable<typeof spacePages>} */ (spacePages).count }) : 0;
    const framesPages = spaced
        ? Math.ceil((framesHead + quietBytes({ slots: quietSlots })) / 65536) : 0;
    /** The other executors' pages beside the first's: in a space each takes its own as it opens. */
    const besidePages = spaced ? 0 : (executors - 1) * executorPages;
    /** The bytes of the process's own range: its first executor's pages, the executors' record. */
    const slotBytes = !spaced ? 0 : (pagesFor(own, past + keptBytes + traceBytes)
        + sharedPages + lowPages + framesPages) * 65536;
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
            // Counted, and none in a row free: the cold frames of the run's spaces and the
            // cache's bodies leave for it, as for any room.
            const length = slotBytes / 65536;
            let run;
            try
            {
                run = /** @type {any} */ (spacePages.withRoom(length,
                    askRoom, ()=>`no ${length} pages in a row`,
                    ()=>/** @type {NonNullable<typeof spacePages>} */ (spacePages)
                        .takeRun(length) ?? 'later',
                    spacesHere.get(spacePages.memory) ?? new Set()));
            }
            catch (e){
                machineBudget.give(slotBytes);
                if (/** @type {any} */ (e)?.name !== 'RoomRefused')
                {
                    throw e;
                }
                throw Object.assign(new Error(`cpu: no run of ${slotBytes} bytes for a process's`
                    + ` tables: ${/** @type {Error} */ (e).message}`), { code: 'MACHINE_MEMORY' });
            }
            stateAt = run.page * 65536;
            // Placed: the frames keep their head in it, and never take it for a frame. By a name,
            // so a report says whose they are and no one asks the cache to move from them.
            spacePages.placed(run.page, slotBytes / 65536, spacePages.named('tables'));
            // The tables are zero as a runtime starts on them. Only the pages another held need
            // clearing: one written is memory the tab pays for, used or not.
            const bytes = new Uint8Array(reaching(
                /** @type {WebAssembly.Memory} */ (spaceMemory), stateAt + slotBytes));
            for (const page of run.given)
            {
                bytes.fill(0, page * 65536, (page + 1) * 65536);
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
    /** Every guest range the engine holds: closed to the program. */
    const engineRanges = [enginePages].filter(range=>range.to > range.from);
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
    const traceOffset = past + (keptAt < 0 ? 0 : keptBytes);
    const firstPages = pagesFor(own, traceOffset + traceBytes);
    /** The memory of its own a process outside a space is made with: every executor's pages. */
    const pages = firstPages + besidePages + sharedPages + lowPages;
    /** The block below 4 GiB, as the process's first executor has it. */
    const lowOwn = lowWanted
        ? ownLayout({ ...layoutOptions, stateAt, codeBase: 0, tablesAt: firstPages * 65536 })
        : null;
    /** Where each open executor past the first has its pages, in a space. @type {Map<number, number>} */
    const executorsAt = new Map(executor === 0 || executorAt === undefined ? []
        : [[executor, executorAt]]);
    /** Where an executor's state page begins. @param {number} index */
    const executorBase = index=>{
        const at = index === 0 ? own.regs
            : spaced ? executorsAt.get(index) : (firstPages + (index - 1) * executorPages) * 65536;
        if (at === undefined)
        {
            throw new Error(`cpu: executor ${index} has no pages in the space (\`makeRoomFor\`)`);
        }
        return at;
    };
    const stateBase = executorBase(executor);
    const layout = executor === 0 ? own : executorLayout(own, stateBase, executor);
    const lowLayout = lowOwn === null || executor === 0 ? lowOwn
        : executorLayout(lowOwn, stateBase, executor, stateBase + executorFirstPages * 65536);
    const wasmArea = layout.tables + tables + profileSize;
    // Past every executor's pages, the record they keep together of who holds
    // code where and which stores reached it (`shared-code.js`).
    const sharedAt = executors < 2 ? -1 : (firstPages + besidePages + lowPages) * 65536;
    if (!spaced && given !== undefined && given.buffer.byteLength < pages * 65536)
    {
        throw new Error(`cpu: a memory of ${given.buffer.byteLength} bytes has no room for`
            + ` ${executors} executors`);
    }
    // A memory made here is the machine's to give: refused past it, as a
    // process Windows cannot find the memory for fails to start.
    if (given === undefined && byLength)
    {
        if (!machineBudget.take(pages * 65536))
        {
            throw Object.assign(new Error(`cpu: the machine's memory has no room for a process`
                + ` (${pages * 65536} bytes wanted, ${machineBudget.figures().used} of`
                + ` ${machineBudget.figures().limit} held)`), { code: 'MACHINE_MEMORY' });
        }
    }
    // A memory handed from another thread is the same program's: the copy guard is told here too.
    const memory = markGuest(spaceMemory ?? given ?? newGuestMemory(pages, pages));
    // The memory past the guest's RAM: the engine's tables and pages for every
    // executor, which the translator's zone holds before any module of it.
    const engineBytes = spaced ? slotBytes : memory.buffer.byteLength - own.ramBase - memorySize;
    // Where the guest counts by what it was given, the first executor's tables
    // are the engine's, written as it translates (the others' as each opens).
    if (!byLength && !spaced && executor === 0
        && !tab.take(engineBytes, 'engine'))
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
    // Cold diagnostics only. A holder can cover several executors. The
    // shared charge is scoped to the run on this JS thread. Neither figure
    // is a sum to take across executor reports. RSS is for the whole native
    // process, including unrelated work. Browsers expose no equivalent here.
    const translationMemory = ()=>{
        const privateWasmBytes = translationCharge.held();
        const sharedWasmBytes = sharedCharge.held();
        return {
            weight: TRANSLATION_WEIGHT,
            accountUnitBytes: ACCOUNT_UNIT,
            privateWasmBytes,
            privateChargedBytes: chargedBytes(privateWasmBytes),
            sharedWasmBytes,
            sharedChargedBytes: chargedBytes(sharedWasmBytes),
            holderTranslationBytes: tab.heldBy('translation'),
            nodeProcessResidentBytes: globalThis.process?.memoryUsage?.rss?.() ?? null,
        };
    };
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
    if (executor !== 0 && !cleared)
    {
        const { from, to } = executorRange(executor);
        new Uint8Array(reaching(memory, to), from, to - from).fill(0);
    }
    /** The executors this process made room for, the first among them. */
    const readied = new Set([0]);
    /** How often an executor past the first found no room for its pages (`makeRoomFor`). */
    let roomlessExecutors = 0;
    /** An executor's pages, back to the run. @param {number} first */
    const givePages = first=>{
        for (let page = first; page < first + executorPages; page++)
        {
            /** @type {NonNullable<typeof spacePages>} */ (spacePages).give(page);
        }
    };
    /**
     * An executor's pages in a space, one run of them, or null where none is free now. Never
     * waited for, nor any frame moved aside for it: this thread is in the middle of the
     * program's frame, and the program goes on without that executor.
     */
    const takeExecutorPages = ()=>{
        const { limit, used } = machineBudget.figures();
        const bytes = executorPages * 65536;
        if ((limit ?? Infinity) - used < bytes || !machineBudget.take(bytes))
        {
            return null;
        }
        const from = /** @type {NonNullable<typeof spacePages>} */ (spacePages);
        const run = from.takeRun(executorPages);
        // Its tables are told by an offset from before its page (`executorLayout`).
        if (run === null || run.page * 65536 < Tables.OWN)
        {
            run && givePages(run.page);
            machineBudget.give(bytes);
            return null;
        }
        from.placed(run.page, executorPages, from.named('tables'));
        return { at: run.page * 65536, cleared: run.given.length === 0 };
    };
    /** Gives an executor's pages back, its worker past its last write. @param {number} index */
    const giveRoomOf = index=>{
        const at = executorsAt.get(index);
        if (executor !== 0 || at === undefined)
        {
            return;
        }
        executorsAt.delete(index);
        lentRecords?.ended(index);
        givePages(at / 65536);
        machineBudget.give(executorPages * 65536);
    };

    // A fixed memory (initial === maximum) never detaches its buffer, and a space's is
    // shared, whose growth leaves every view as it was: the views over the engine's
    // pages are taken once. Those over the RAM are taken again as it grows (`fitRam`).
    const stateBuffer = reaching(memory, Math.max(stateBase + blockSize, layout.regs + 128,
        layout.xmm + 256, layout.tsc + 8));
    const block = new Uint8Array(stateBuffer, stateBase, blockSize);
    const blockView = new DataView(stateBuffer, stateBase, blockSize);
    const reg32 = new Int32Array(stateBuffer, layout.regs, 8);
    /** The registers a region that ran nothing left, kept across its forced step. */
    const forcedRegisters = new Int32Array(8);
    const readForcedRegisters = ()=>Array.from(forcedRegisters);
    const reg64 = long ? new BigUint64Array(stateBuffer, layout.regs, 16) : null;
    /** @param {string} name */
    const unknownRegister = name=>new Error(
        `Unknown register "${name}"${long ? '' : ' (32-bit)'}`);
    /** The same by dwords, the low one of each first. */
    const regHalves = long ? new Int32Array(stateBuffer, layout.regs, 32) : null;
    /** A general register's low dword, either mode's. @param {number} index */
    const regLow = index=>(reg64 === null ? reg32[index] >>> 0
        : Number(reg64[index] & 0xffffffffn));
    const xmm = new Uint32Array(stateBuffer, layout.xmm, long ? 64 : 32);
    let ramWords = new Int32Array(stateBuffer);
    /**
     * The memory's byte the RAM is seen from (`ram`, `placed`): a space's one run where it
     * has one, so a place in it is the guest's address itself - a sum with the run's place is
     * past what V8 keeps without an object.
     */
    let ramFrom = layout.ramBase;
    /** The same in dwords. */
    let ramWord = ramFrom / 4 >>> 0;
    /** The RAM the memory holds now: a space's, as long as the frames given. */
    const heldNow = ()=>(spaced ? memory.buffer.byteLength - ramFrom : memorySize);
    // Cork's state page keeps interrupt, APIC and lock together, then Cellar's
    // wait count. Every executor signals the first page and names itself in its own.
    const LOCK_WORD = 2;
    const controls = own.interrupt === undefined ? null
        : openWords({ memory, at: own.interrupt, count: 3 });
    const cpuWords = executor === 0 ? controls : layout.interrupt === undefined ? null
        : openWords({ memory, at: layout.interrupt, count: 3 });
    /**
     * Tells translated code which processor this executor is (`layout.apic`, the
     * word `cpuid`'s leaf 1 is answered from): its own, or the one it plays.
     *
     * @param {number} processor
     */
    const nameProcessor = processor=>{
        if (cpuWords && typeof engine.apicWord === 'function')
        {
            cpuWords.store(1, engine.apicWord(processor));
        }
    };
    nameProcessor(layout.processor ?? 0);
    let held = heldNow();
    const initialRam = reaching(memory, ramFrom + held);
    // Growth replaces the shared buffer object. Older views still address the same bytes.
    const ramBuffers = new WeakSet([initialRam]);
    let ram = new Uint8Array(initialRam, ramFrom, held);
    /** All of the memory, the RAM within it: what a read into a place beside the RAM copies in. */
    let wholeMemory = new Uint8Array(initialRam);
    bindTextMemory(memory, ram, layout.address === 'i64');
    /** Its end, held: a length past 2^31 is a number made at each ask. */
    let wholeEnd = initialRam.byteLength;
    let ramData = new DataView(initialRam, ramFrom, held);
    /** The RAM's own dwords by place; `ramWords` are the memory's, the frame table's among them. */
    let dataWords = new Int32Array(initialRam, ramFrom, Math.floor(held / 4));
    if (initialRam !== stateBuffer)
    {
        ramWords = new Int32Array(initialRam);
    }
    /** @type {((held: number) => void)[]} */
    const growListeners = [];
    const grew = growthOf(memory);
    /** The views over the RAM made, over as much as the memory holds now. */
    const viewRam = ()=>{
        const buffer = reaching(memory, ramFrom + held);
        ramBuffers.add(buffer);
        ramWords = new Int32Array(buffer);
        dataWords = new Int32Array(buffer, ramFrom, Math.floor(held / 4));
        ramData = new DataView(buffer, ramFrom, held);
        ram = new Uint8Array(buffer, ramFrom, held);
        ramWord = ramFrom / 4 >>> 0;
        wholeMemory = new Uint8Array(buffer);
        bindTextMemory(memory, ram, layout.address === 'i64');
        wholeEnd = buffer.byteLength;
    };
    /**
     * The views over the RAM taken again where a space's memory grew since they
     * were. Answers whether they were.
     *
     * @param {number} [end]  a byte of the memory asked for: a space's memory, grown
     *     by whichever executor was given a frame, is asked again where this thread's
     *     buffer ends before it (`reaches`)
     */
    const fitRam = (end = 0)=>{
        if (!spaced)
        {
            return false;
        }
        if (end > 0)
        {
            reaches(memory, end);
        }
        // A grown memory has another buffer. Its length is asked for only then: a number made
        // at every ask, and every slice asks.
        if (!grew())
        {
            return false;
        }
        const now = heldNow();
        if (now === held)
        {
            return false;
        }
        seeRam(now);
        return true;
    };
    /**
     * The views made over `now` bytes from `ramFrom`: a space's memory grew with the frames
     * given, or is seen from elsewhere, and whoever holds views of it is told.
     *
     * @param {number} now
     */
    const seeRam = now=>{
        held = now;
        viewRam();
        if (spaced)
        {
            for (const listener of growListeners)
            {
                listener(held);
            }
        }
    };
    // The process's own executor's interrupt word (`layout.interrupt`), where
    // the process has others: they store it when they need its answer, and its
    // translated code leaves at the next back edge; it reads and clears it.
    const interruptible = executor === 0 && controls !== null;
    /**
     * Answers what the other executors stored the word for (`onInterrupt`);
     * false puts the answer off to the next back edge.
     *
     * @type {(() => boolean | void) | null}
     */
    let interruptHandler = null;
    let interrupts = 0;
    /** Whether another executor stored the word since this one last took it. */
    const interrupted = ()=>interruptible && controls.load(0) !== 0;

    /** The flags word, whole: the record a region left is folded into it first. */
    const eflagsWord = ()=>eflagsOf(blockView, inBlock) >>> 0;
    /**
     * A host write that would reach the engine's pages -- the whole RAM made
     * new at once -- writes around them: the machine's state stays as it was.
     *
     * @param {number} address @param {number} length
     */
    const acrossEngine = (address, length)=>{
        for (let i = 0; i < engineRanges.length; i++)
        {
            const range = engineRanges[i];
            if (address < range.to && address + length > range.from)
            {
                return true;
            }
        }
        return false;
    };
    /**
     * Whether the memory holds `[address, address + length)` of RAM: asked again
     * of the memory where it did not, another executor having grown it.
     *
     * @param {number} address @param {number} length
     */
    const holds = (address, length)=>address + length <= held
        || (fitRam(ramFrom + address + length) && address + length <= held);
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
     * The delta of `address`'s frame, in frames: an entry's is a whole number of them, and in
     * bytes it is past a small integer and boxed at a call. The frame is brought back first
     * where it is paged out or trimmed (`faultIn`); one that does not come back is the access's
     * page fault, and to a host call the memory layer's refused access (`GUEST_ACCESS`), which
     * its program is handed as an access violation rather than the run ending on it.
     *
     * @param {number} address
     */
    const entryOf = address=>{
        const frame = frameOf(address);
        // A fault can wake while the frame is still out, or an eviction can win
        // immediately after it. Test the entry that supplies the delta.
        do {
            if (entryWords === 2)
            {
                // One load, as another thread puts a new entry in whole; a number from there, as
                // the delta is whole frames below 2^53, its flags the dword's part under them.
                const entry = Number(Atomics.load(
                    /** @type {BigInt64Array} */ (frameTable()), frame));
                const delta = Math.floor(entry / 0x10000);
                if ((entry - delta * 0x10000 & FRAME_AWAY) === 0 || frames === null)
                {
                    return delta;
                }
            }
            else
            {
                const entry = ramWords[mmuWord + frame];
                if ((entry & FRAME_AWAY) === 0 || frames === null)
                {
                    return entry >>> 16;
                }
            }
        }
        while (faultIn(frame));
        throw noPage(address);
    };
    /** Whether what is read now is for a report, of what is in memory alone (`look`). */
    let looking = false;
    /**
     * The refused access of a frame that does not come back. The frame table does not say
     * whether the host meant to write: told as a read.
     *
     * @param {number} address
     */
    const noPage = address=>looking ? new NotInMemory(address)
        : Object.assign(new Error(`cpu: no page at 0x${address.toString(16)}`),
            { vector: PAGE_FAULT, address, code: 'GUEST_ACCESS', length: 1, mode: 'read',
                ...inPageAt(address) });
    /** Whether frame `frame` is paged out, trimmed or not filled yet. @param {number} frame */
    const isAway = frame=>frames !== null && (ramWords[entryWord(frame)] & FRAME_AWAY) !== 0;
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
    const standing = new PagingTimes();
    const frames = !mapped ? null : openFrames({ memory: framesMemory,
        table: entryWords === 2
            ? new BigInt64Array(reaching(framesMemory, mmuWord * 4 + spaceFrames * 8), mmuWord * 4,
                spaceFrames)
            : new Int32Array(reaching(framesMemory, mmuWord * 4 + spaceFrames * 4), mmuWord * 4,
                spaceFrames),
        at: framesAt, nullFrame: engine.nullFrameOf(layout),
        pages: /** @type {NonNullable<typeof spacePages>} */ (spacePages),
        quiet: /** @type {NonNullable<typeof section>} */ (section).quiet,
        pageFile: config.pageFile ? new TimedPageFile(config.pageFile, standing) : null,
        prefix: framesPrefix(framesAt / 65536),
        // The space in one run of the memory, where it can be had, a page of it with no
        // memory under it told translated code by a flag.
        window: corkConfig?.flatSpace !== false && entryWords === 1
            ? { flags: { at: engine.pageFlagsAt(own), bit: PAGE_AWAY } } : false });
    /** Where this thread's opening of the space is told of to what is in Rust, which holds its
     * frames from there; 0 once it is given back. */
    let toldAt = frames === null ? 0 : /** @type {NonNullable<typeof runMemory>} */ (runMemory)
        .place(TOLD_BYTES, { name: 'told' });
    frames?.pinByCrate(toldAt);
    const forgetTold = ()=>{
        toldAt && /** @type {NonNullable<typeof runMemory>} */ (runMemory).give(toldAt);
        toldAt = 0;
    };
    if (frames !== null && executor === 0)
    {
        config.onSpace?.(framesAt, /** @type {number} */ (stateAt) / 65536, slotBytes / 65536);
    }
    /** The space's one run (Cellar's `Frames.window`), null where it has none. */
    const spaceRun = frames?.window ?? null;
    /** Why a process that asked for one run has none, for the diagnostics. */
    const noRunFor = corkConfig?.flatSpace === false || spaceRun !== null ? undefined
        : !mapped || entryWords === 2 ? 'its memory is no 4 GiB space'
            : runMemory?.window === null ? 'the bottle has too few places for a program\'s memory'
                : 'another process of the run has the places';
    /**
     * Where it lies, in frames: the delta of each of its own. In bytes it is an object to V8,
     * and so is what a division of one leaves, until it is made whole.
     */
    const runFrames = spaceRun === null ? -1 : spaceRun.at / 0x10000 >>> 0;
    /** The delta of a frame that lies in the views at its own address: the run's, 0 without. */
    let ramInFrames = 0;
    if (spaceRun !== null)
    {
        ramFrom = spaceRun.at;
        ramInFrames = runFrames;
        held = heldNow();
        viewRam();
    }
    /** The word saying how the run may be read (`runNow`), null where there is none. */
    const runWordAt = frames?.windowStateAt ?? 0;
    const runWord = spaceRun === null ? null
        : new Int32Array(reaching(memory, runWordAt + 4), runWordAt, 1);
    /** The word saying how many frames of the run its memory reaches, null where it is whole. */
    const topWord = spaceRun === null || frames?.windowTopAt === undefined ? null
        : new Int32Array(reaching(memory, frames.windowTopAt + 4), frames.windowTopAt, 1);
    // The process's own opening is among this thread's spaces until its space ends.
    if (frames !== null && executor === 0)
    {
        const here = spacesHere.get(framesMemory) ?? new Set();
        spacesHere.set(framesMemory, here.add(frames));
    }
    // Cellar's words: the process's executors set and read them, each its own opening.
    // The buffer is taken as far as the words first: a stale one this thread holds is not.
    const keptClosed = mapped && reaching(memory, keptAt + keptClosedBytes)
        ? openWords({ memory, at: keptAt, count: keptClosedWords }) : null;
    /** The images' words (`IMAGE_SLOTS`), where the memory is a space. */
    const images = mapped ? new Int32Array(reaching(memory, keptAt + keptBytes),
        keptAt + keptClosedBytes, IMAGES_BYTES / 4) : null;
    /** Room for more of the instructions its interpreter read, while the run has it. */
    const lentRecords = mapped && wasmWanted ? createLentRoom({ index: executor,
        words: new Int32Array(reaching(memory, keptAt + keptBytes),
            keptAt + keptBytes - lentRoomBytes(executors), executors),
        pages: /** @type {import('./lent-room.js').HomePages} */ (spacePages),
        budget: machineBudget,
        length: Math.ceil(engine.MANY_RECORDS_BYTES / 65536),
        clear: (page, count)=>void new Uint8Array(reaching(memory, (page + count) * 65536),
            page * 65536, count * 65536).fill(0) }) : null;
    /** Whether the program closed a page of a frame not backed. @param {number} page */
    const keptShut = page=>(/** @type {NonNullable<typeof keptClosed>} */ (keptClosed)
        .load(page >>> 5) & (1 << (page & 31))) !== 0;
    /** The frame table as words (`mapFrame`), made again only as the RAM's views are. */
    /** @type {Int32Array | BigInt64Array | null} */
    let frameWords = null;
    const frameTable = ()=>(frameWords?.buffer === ramWords.buffer ? frameWords
        : (frameWords = entryWords === 2
            ? new BigInt64Array(ramWords.buffer, mmuWord * 4, spaceFrames)
            : ramWords.subarray(mmuWord, mmuWord + spaceFrames)));
    const nullAt = mmuWord < 0 ? 0 : engine.nullFrameOf(layout);
    const wordStores = frames === null ? null : createWordStores({ memory: framesMemory, frames,
        at: keptAt + keptClosedBytes + IMAGES_BYTES, flagsAt: engine.pageFlagsAt(own),
        nullFrame: nullAt });
    /**
     * Whether a frame of the space is backed, by one look at its entry: put out by another
     * thread between two, a backed one was the null frame's with nothing kept elsewhere.
     * A mapped entry with CHECK says why beside it, except an 8-byte one while its place
     * changes: where the low half is the null frame's, asked again under the frames' lock.
     *
     * @param {number} frame
     */
    const isBacked = frame=>(Atomics.load(ramWords, entryWord(frame)) & ~FRAME_SEAM)
        !== (nullAt - frame * 0x10000 | FRAME_CHECK)
        || entryWords === 2 && frames !== null && !unmappedNow(frame);
    /** @param {number} frame */
    const unmappedNow = frame=>/** @type {NonNullable<typeof frames>} */ (frames).locked(
        ()=>isUnmapped(frameTable(), frame, nullAt));
    /** Whether flat code asks a frame's page flags whether it finds it in the run: below 4 GiB.
     * Past there it leaves by the address. @param {number} frame */
    const runFlagged = frame=>spaceRun !== null && frame < 2 ** 32 / 0x10000;
    /** Whether the space's frame has a page outside its run. @param {number} frame */
    const elsewhere = frame=>runFlagged(frame) && !inRunNow(frame)
        && (ramWords[entryWord(frame)] & FRAME_AWAY) === 0;
    /**
     * Why page `page`, its flags `found`, is not to be held for another thread's read; null where
     * it is. One flat code finds away from its home has no flag of its own to be held by.
     *
     * @param {number} found @param {number} page
     */
    const unheld = (found, page)=>((found & PAGE_INACCESSIBLE) !== 0 ? 'closed'
        : engineRanges.length > 0 && engineHolds(page * 4096) ? 'the engine\'s'
            : mapped && !isBacked(page >>> 4) ? 'not backed' : null);
    /** The frames of the space's run on another page than their home, which go there as it
     * comes free (Cellar's); a page shared lies where its owner has it. */
    const strays = ()=>{
        let away = 0;
        eachStray(()=>{ away++; });
        return away;
    };
    /** @param {(frame: number) => void} each */
    const eachStray = each=>{
        const end = Math.min(spaceFrames, (spaceRun?.bytes ?? 0) / 0x10000);
        for (let frame = 0; frame < end; frame++)
        {
            if (elsewhere(frame) && frames?.kindOf(frame) === 'own')
            {
                each(frame);
            }
        }
    };
    /** Whether flat code finds the space's frame in its run now. @param {number} frame */
    const inRunNow = frame=>{
        const entry = ramWords[entryWord(frame)];
        return (entry & FRAME_AWAY) === 0
            && (entry & ~FRAME_ENTRY_BITS) >>> 16 === runFrames;
    };
    /**
     * Whether a page whose flags were `found` is held for another thread's read
     * (`holdPages`). One look at the flags: another thread may move them.
     *
     * @param {number} found @param {number} page
     */
    const isHeld = (found, page)=>(found & PAGE_HELD) === PAGE_HELD && page >= runsFromPage;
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
        const flagsOf = runtime.pages;
        const nullFrame = engine.nullFrameOf(layout);
        for (let frame = frameOf(from); frame < Math.min(spaceFrames, Math.ceil(to / 0x10000));
            frame++)
        {
            let closed = false;
            for (let page = frame * 16; page < frame * 16 + 16 && !closed; page++)
            {
                const flags = flagsOf.get(page);
                closed = (flags & PAGE_INACCESSIBLE) !== 0 && !isHeld(flags, page);
            }
            // Under the frames' lock where a space has them, so the layout epoch moves.
            if (frames === null)
            {
                markFrameClosed(frameTable(), nullFrame, frame, closed);
            }
            else
            {
                frames.locked(markFrameClosed, frameTable(), nullFrame, frame, closed);
            }
        }
        runtime.framesWritten?.(frameOf(from), Math.ceil(to / 0x10000));
    };
    /** The calls of the space's frames refused room (`roomFor`), and what waiting for it took. */
    let roomsRefused = 0;
    const roomWaits = { count: 0, ms: 0, most: 0 };
    /** The mappings of files (`sourceRange`): how long they took, how many met bytes that were
     * not here, and how many of those were left to their first access. */
    const mappings = { count: 0, ms: 0, most: 0, missed: 0, left: 0 };
    /** The fills a source of this thread answered `later`, its bytes on their way, and the
     * frame of the last. */
    let fillsLater = 0;
    let lateFrame = -1;
    /**
     * A source whose fills are counted so, as each is given to the frames. Cellar's own count is
     * every thread's, and one of its figures, for which every page of the run is looked at.
     *
     * @param {RangeSource} source @returns {RangeSource}
     */
    const counted = source=>({ ...source, fill: (frame, bytes)=>{
        const filled = source.fill(frame, bytes);
        if (filled === 'later')
        {
            fillsLater++;
            lateFrame = frame;
        }
        return filled;
    } });
    /**
     * `call` of the space's frames, its `later` told apart: `filling` where a source answered
     * a fill `later` in it, `later` where it is room.
     *
     * @template {string} Answer @template A, B, C
     * @param {(a: A, b: B, c: C) => Answer} call @param {A} a @param {B} b @param {C} c
     * @returns {Answer | 'filling'}
     */
    const askedOf = (call, a, b, c)=>{
        const fills = fillsLater;
        const answer = call(a, b, c);
        return answer === 'later' && fillsLater !== fills ? 'filling' : answer;
    };
    /**
     * Whether pages of the run are out to another thread that reads them. Pinned till this one,
     * which nobody else does it for, sees them read: so it is asked at every look of a wait.
     */
    const readsOut = ()=>roomWaitHandler?.() === true;
    /**
     * `askedOf` at a look of a wait: where no frame may go but for reads that are out, one may.
     *
     * @param {RoomWait} wait
     */
    const askedAnew = ({ call, a, b, c })=>{
        const out = readsOut();
        const answer = askedOf(call, a, b, c);
        return out && answer === 'failed' ? 'later' : answer;
    };
    /**
     * A wait for room: what it asks for, and its own two functions, made once. A wait may stand
     * inside another, so there is one at each depth ever come to.
     *
     * @typedef {{ wanted: number, call: (a: any, b: any, c: any) => string, a: any, b: any,
     *     c: any, anew: () => string, ask: () => string | { refused: string } }} RoomWait
     * @type {RoomWait[]}
     */
    const waits = [];
    let waiting = 0;
    /** This one's space alone: what an executor's thread, which lists none, settles. */
    const ownSpace = new Set(frames === null ? [] : [frames]);
    const spacesNow = ()=>spacesHere.get(framesMemory) ?? ownSpace;
    /** @returns {RoomWait} */
    const makeWait = ()=>{
        /** @type {RoomWait} */
        const wait = { wanted: 0, call: ()=>'ok', a: null, b: null, c: null,
            anew: ()=>askedAnew(wait),
            ask: ()=>{
                const from = performance.now();
                try
                {
                    return /** @type {string} */ (/** @type {NonNullable<typeof spacePages>} */ (
                        spacePages).withRoom(wait.wanted, askRoom, roomRefused, wait.anew,
                        spacesNow()));
                }
                catch (e){
                    if (/** @type {any} */ (e)?.name !== 'RoomRefused')
                    {
                        throw e;
                    }
                    roomsRefused++;
                    return { refused: /** @type {Error} */ (e).message };
                }
                finally
                {
                    const ms = performance.now() - from;
                    standing.room(from);
                    roomWaits.count++;
                    roomWaits.ms += ms;
                    roomWaits.most = Math.max(roomWaits.most, ms);
                }
            } };
        return wait;
    };
    /**
     * `call(a, b, c)` of the space's frames, `later` for want of pages, asked again through the
     * run's one way to room (Cellar's `withRoom`), outside the section: its answer, or the
     * refusal's words. `filling` ends the wait, as no page brings a source's bytes.
     *
     * @template {string} Answer @template A, B, C
     * @param {number} wanted  pages @param {(a: A, b: B, c: C) => Answer} call
     * @param {A} [a] @param {B} [b] @param {C} [c]
     * @returns {Answer | 'filling' | { refused: string }}
     */
    const roomFor = (wanted, call, a, b, c)=>{
        const wait = waits[waiting] ??= makeWait();
        waiting++;
        wait.wanted = wanted;
        wait.call = call;
        wait.a = a;
        wait.b = b;
        wait.c = c;
        try
        {
            return /** @type {any} */ (section).outside(wait.ask);
        }
        finally
        {
            waiting--;
            wait.a = wait.b = wait.c = null;
        }
    };
    /**
     * Pins the space's frames of a range, brought back where they are out as an access has them:
     * null, or why they are not. `later` is another thread at one of them, or no page ready yet:
     * asked again with room made. Taken for a refusal, a range on its way out was lent to no one
     * and the graphics worker read zeros for it.
     *
     * By the number of a frame: an address past 2^30 is an object to V8 at every call.
     *
     * @param {number} frame @param {number} count
     */
    const pinRefused = (frame, count)=>{
        const first = /** @type {NonNullable<typeof frames>} */ (frames).pinFrames(frame, count);
        return first === 'ok' ? null : first === 'later' ? pinLater(frame, count) : first;
    };
    /** `pinRefused` asked again, apart as its closure is: a hold asks for each page of a draw.
     * @param {number} frame @param {number} count */
    const pinLater = (frame, count)=>{
        const answer = roomFor(count, pinCounted,
            /** @type {NonNullable<typeof frames>} */ (frames), frame, count);
        return answer === 'ok' ? null : typeof answer === 'string' ? answer : answer.refused;
    };
    /**
     * What Cellar answers a call that waits for the threads inside a section, asked outside
     * this one's where only the call is in it: where it changes how a space's run is read
     * this thread knows, as the call ends its turn (`followRun`).
     *
     * @template T
     * @param {() => T} ask
     * @returns {T}
     */
    const askOutside = ask=>(section?.single() && (trapDepth === 1 || section.turnHeld())
        ? section.outside(ask) : ask());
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
     * A source's bytes on their way, waited for where they come: true to ask again, false where
     * none were missing, else why they cannot come here (`RangeSource.wait`).
     *
     * @param {RangeSource | null} source @param {number} frame
     */
    const broughtFor = (source, frame)=>/** @type {NonNullable<typeof section>} */ (section).outside(
        ()=>{
            /** @type {NonNullable<typeof frames>} */ (frames).settle();
            return source?.wait?.(frame) ?? false;
        });
    /** What the machine had retired as it was last looked at. */
    const retiredNow = ()=>blockView.getUint32(inBlock.counter, true);
    /**
     * Whether the instruction at hand is the one of `access` still, made again: an instruction
     * refused counts as one retired, a second is one that ran.
     *
     * @param {{ eip: number, retired: number }} access
     */
    const sameAccess = access=>access.eip === eip() && retiredNow() - access.retired >>> 0 <= 1;
    /**
     * The access given up last, for which frame, or page (below 0): it faults, and its loss was
     * said. A program's stays given up until another instruction ran or its fault was handled, as
     * one tier after another makes it again; a host call's (`once`) until its fault says so.
     */
    const givenUp = { what: NaN, eip: 0, retired: 0, once: false };
    /** @param {number} what @param {string} why @param {boolean} [once] @returns {false} */
    const giveUp = (what, why, once = false)=>{
        givenUp.what = what;
        givenUp.eip = eip();
        givenUp.retired = retiredNow();
        givenUp.once = once;
        lose(why);
        return false;
    };
    /** @param {number} what */
    const isGivenUp = what=>{
        if (givenUp.what !== what || !givenUp.once && !sameAccess(givenUp))
        {
            return false;
        }
        givenUp.retired = retiredNow();
        return true;
    };
    /** @param {number} frame @param {string} why @param {boolean} slice */
    const unfilled = (frame, why, slice)=>giveUp(frame,
        `frame 0x${frame.toString(16)} of the space could not be filled: ${why}`, !slice);
    /** What a fault at `address` says of it beside the address. @param {number} address */
    const inPageAt = address=>{
        if (!isGivenUp(frameOf(address)))
        {
            return null;
        }
        if (givenUp.once)
        {
            givenUp.what = NaN;
        }
        return { inPage: IN_PAGE_STATUS };
    };
    /** The access asked again: for which frame, or page (below 0), at which instruction,
     * since when and last when, and what the machine had retired as it last was. */
    const again = { what: 0, eip: 0, since: -Infinity, last: -Infinity, retired: 0 };
    /** Whether the access to `what` may be asked again still (`AGAIN_MS`). @param {number} what */
    const goesOn = what=>{
        const at = performance.now();
        if (what !== again.what || !sameAccess(again) || at - again.last > AGAIN_GAP_MS)
        {
            again.what = what;
            again.eip = eip();
            again.since = at;
        }
        again.retired = retiredNow();
        again.last = at;
        return at - again.since < AGAIN_MS;
    };
    /** The frames programs' accesses wait for with no page to be had: since when, and when the
     * run was last asked for one, and why it gave none; `said` after a second, that a run which
     * stands is no riddle.
     * @type {Map<number, { since: number, asked: number, why: string, said?: boolean }>} */
    const short = new Map();
    /**
     * An access of the program's whose frame gets no page (`why`) looks again in a while: on
     * the process's own executor its thread parks and others run, which may give one back; past
     * that it stands, as nothing else runs there. False past `ROOM_MS`: a loss, the access's fault.
     * The time is the access's all the same (`again`): a page had and lost again and again ends.
     *
     * @param {number} frame @param {string} why
     * @returns {boolean} whether to ask again now
     */
    const roomLater = (frame, why)=>{
        const at = performance.now();
        const wait = short.get(frame) ?? { since: at, asked: at, why };
        wait.why = why;
        if (at - wait.since >= ROOM_MS)
        {
            short.delete(frame);
            return giveUp(frame, why);
        }
        if (at - wait.since >= AGAIN_GAP_MS && !wait.said)
        {
            wait.said = true;
            config.onStands?.(`an access of the program's waits for memory: ${why}`);
        }
        short.set(frame, wait);
        if (executor !== 0)
        {
            /** @type {NonNullable<typeof section>} */ (section).outside(()=>
                frames?.waitRoom(ROOM_LOOK_MS));
            again.last = performance.now();
            return true;
        }
        frameLater = true;
        coming = new Promise(resolve=>{
            setTimeout(resolve, ROOM_LOOK_MS, true);
        });
        return false;
    };
    /** Whether the run is asked for frame `frame`'s page again, which may hold this thread a
     * second: at its first look, then once a second. @param {number} frame */
    const asksRoom = frame=>{
        const wait = short.get(frame);
        const at = performance.now();
        if (wait === undefined || at - wait.asked >= AGAIN_GAP_MS)
        {
            if (wait !== undefined)
            {
                wait.asked = at;
            }
            return true;
        }
        return false;
    };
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
        if (looking)
        {
            return false;
        }
        sliceBegan();
        if (slice && frameLater)
        {
            // The access already waits for its frame outside this slice.
            return false;
        }
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        syncImages();
        if (isGivenUp(frame))
        {
            return false;
        }
        // While it waits for a page that wait has its own end, and says it.
        if (!goesOn(frame) && !short.has(frame))
        {
            return giveUp(frame, `frame 0x${frame.toString(16)} of the space was put out as often`
                + ` as it was brought back, for ${AGAIN_MS} ms`, !slice);
        }
        for (let waited = false; ; waited = true)
        {
            let answer = faultOf(opened, frame);
            if (answer === 'later' || (answer === 'failed' && readsOut()))
            {
                // Between two askings what the last one was refused for still holds.
                const room = !slice || asksRoom(frame) ? roomFor(1, faultFrame, opened, frame)
                    : null;
                if (room === null || typeof room === 'object')
                {
                    const why = room === null ? /** @type {any} */ (short.get(frame)).why
                        : `frame 0x${frame.toString(16)} of the space was given no page:`
                            + ` ${room.refused}`;
                    if (!slice)
                    {
                        lose(why);
                        return false;
                    }
                    if (roomLater(frame, why))
                    {
                        continue;
                    }
                    return false;
                }
                if (room !== 'ok' && room !== 'failed')
                {
                    continue;
                }
                // Refused outside the section, where what was begun inside it ends (the disk
                // took none of the frames put out): asked anew it would begin the same again.
                answer = room;
            }
            if (answer === 'ok')
            {
                if (short.size > 0)
                {
                    short.delete(frame);
                }
                fitRam();
                return true;
            }
            if (answer !== 'filling')
            {
                if (answer === 'failed')
                {
                    const why = `frame 0x${frame.toString(16)} of the space could not be brought`
                        + ' back';
                    if (!slice)
                    {
                        return giveUp(frame, why, true);
                    }
                    if (roomLater(frame, why))
                    {
                        continue;
                    }
                    return false;
                }
                // `real` is also the answer where another thread brought the frame back
                // before this one asked and a page of it is closed: the access is made again.
                return isBacked(frame);
            }
            const source = sourceAt(frame);
            if (slice)
            {
                const arrival = source?.arrival?.() ?? null;
                if (typeof arrival === 'string')
                {
                    return unfilled(frame, arrival, slice);
                }
                if (arrival === true && !waited)
                {
                    continue;
                }
                if (arrival !== null || waited)
                {
                    coming = arrival === true ? null : arrival;
                    frameLater = true;
                    // Its bytes take the time they take.
                    again.last = -Infinity;
                    return false;
                }
            }
            // A source's bytes on their way are waited for where they come.
            const awaited = broughtFor(source, frame);
            if (typeof awaited === 'string')
            {
                return unfilled(frame, awaited, slice);
            }
        }
    };
    /**
     * `faultIn` for an access that goes on in frame `beside` where it lies - the wasm tier's
     * instruction's bytes, the other end of a copy: that one is pinned meanwhile, as a wait
     * for bytes or for room leaves the section.
     *
     * @param {number} frame @param {number} beside
     */
    const bringBeside = (frame, beside)=>{
        if (frames === null)
        {
            return false;
        }
        const pinned = frames.pin(beside * 0x10000, 0x10000) === 'ok';
        try
        {
            return faultIn(frame);
        }
        finally
        {
            if (pinned)
            {
                frames.release(beside * 0x10000, 0x10000);
            }
        }
    };
    /** `fault(frame)` of the space's frames, `filling` told from `later` (`askedOf`).
     * @param {import('@bottlify/cellar').Frames} opened @param {number} frame */
    const faultOf = (opened, frame)=>askedOf(faultFrame, opened, frame, null);
    /**
     * The ranges of frames backed by a source (`sourceRange`), by their first frame:
     * the source supplies bytes on demand. Cellar owns the frame state; `clean` at
     * `cleanAt` counts the frames still the source's, for every executor.
     *
     * @typedef {{ end: number, source: RangeSource, slot?: number, clean: Int32Array,
     *     cleanAt: number, letGo?: () => void }} SourcedRange
     * @type {Map<number, SourcedRange>}
     */
    const sourced = new Map();
    /** The range of `sourced` frame `frame` lies in, or null. @param {number} frame */
    const rangeAt = frame=>{
        for (const [first, range] of sourced)
        {
            if (frame >= first && frame < range.end)
            {
                return range;
            }
        }
        return null;
    };
    /** The source frame `frame` is backed by, or null. @param {number} frame */
    const sourceAt = frame=>rangeAt(frame)?.source ?? null;
    /**
     * Makes a source's clean frames touched by `length` bytes at `from` their program's own
     * (Cellar's `own`): kept from then on, never filled again from the source. False where
     * `how` may be refused and one was, for want of commit. By a length, not an end: past 2^30
     * an address is an object to V8, and each made anew is one more.
     *
     * @param {number} from @param {number} length
     * @param {typeof WRITTEN | typeof REFUSABLE} [how]
     */
    const owning = (from, length, how = WRITTEN)=>{
        // Cellar checks just the affected frames and rechecks under its
        // lock before taking ownership. Every executor sees the same bits.
        if (length <= 0 || frames === null)
        {
            return true;
        }
        // Frame by frame, so each made its program's is counted in its own range.
        const first = frameOf(from);
        const end = frameOf(from + length - 1);
        for (let frame = first; frame <= end; frame++)
        {
            const owned = frames.own(frame === first ? from : frame * 0x10000, 1, how);
            if (owned < 0)
            {
                return false;
            }
            if (owned > 0)
            {
                syncImages();
                owns(rangeAt(frame));
            }
        }
        return true;
    };
    /**
     * `owned` clean frames of a source's range just made their program's: charged from now,
     * past the limit where they must be, as the write they hold cannot be refused. Those of
     * a range unmapped meanwhile, or not published yet (`mapFile`), are settled there.
     *
     * @param {SourcedRange | null} range @param {number} [owned]
     */
    const owns = (range, owned = 1)=>{
        if (owned <= 0 || range === null)
        {
            return;
        }
        // Charged before it is counted: an unmap between the two would give it back first.
        machineBudget.overdraw(owned * 0x10000);
        addGiven(owned * 0x10000);
        if (Atomics.sub(range.clean, range.cleanAt, owned) < UNMAPPED / 2)
        {
            giveGuestRam(owned * 0x10000);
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
            if (spaceRun !== null && frame * 0x10000 >= spaceRun.bytes)
            {
                // Past the run it has no home: flat code leaves it to the interpreter, told so
                // before its pages open.
                if (runFlagged(frame))
                {
                    runtime.pages?.markRange(frame * 0x10000, 0x10000, PAGE_AWAY);
                }
            }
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
            opened.locked(markFrameClosed, frameTable(), engine.nullFrameOf(layout), frame,
                closed);
        }
        runtime.framesWritten?.(first, end);
    };
    // A request can cover frames already backed. Count only changes made here.
    /** @type {Record<string, [number, number]>} */
    const callers = Object.create(null);
    /** @param {string} [caller] */
    const counts = (caller = 'other')=>callers[caller] ??= [0, 0];
    const callerTotals = ()=>Object.fromEntries(Object.entries(callers)
        .map(([name, [maps, unmaps]])=>[name, [maps, unmaps]]));
    /**
     * What a program commits for itself, by the caller's name: a VirtualAlloc, a heap's large
     * block. As on Windows, a page of it is there once it is touched - where code reads the
     * frame table, which a home's plain accesses do not, and where others' pages can go to the
     * disk for it: with no page file whoever asked first would have the page promised here.
     * Asked for alone (`pagesAtTouch`): a disk that takes less than it promised leaves such a page
     * with none to come (`past-ram.itest.js`), and what the touches cost a game is not measured.
     */
    const COMMITS = new Set(corkConfig?.pagesAtTouch === true && spaceRun === null
        && config.pageFile ? ['virtual', 'heap large'] : []);
    /** `map` of frames asked for again as room is made (`roomFor`).
     * @param {NonNullable<typeof frames>} opened @param {number} first @param {number} end
     * @param {number} wanted @param {typeof mapRun} map */
    const mapLater = (opened, first, end, wanted, map)=>roomFor(wanted, map, opened,
        first, end);
    /**
     * The requests waiting for room, the last inside the wait of the one before it: the spans of
     * frames each asked for, and of those the ones another was given meanwhile. What such a
     * request has mapped so far is nobody's yet: to another that asks it is not backed.
     *
     * @type {{ spans: number[], taken: Set<number> }[]}
     */
    const requests = [];
    /** Whether `frame` is among `spans`, first and end by turns. @param {number[]} spans
     * @param {number} frame */
    const spanned = (spans, frame)=>{
        for (let i = 0; i < spans.length; i += 2)
        {
            if (frame >= spans[i] && frame < spans[i + 1])
            {
                return true;
            }
        }
        return false;
    };
    /** Whether a request that waits is to have `frame`. @param {number} frame */
    const isAwaited = frame=>requests.some(({ spans, taken })=>
        spanned(spans, frame) && !taken.has(frame));
    /** Whether `frame` is backed for whoever was given it. @param {number} frame */
    const isGiven = frame=>isBacked(frame) && (requests.length === 0 || !isAwaited(frame));
    /** Tells the requests that wait of the frames of [first, end), given to another now.
     * @param {number} first @param {number} end */
    const takeOfRequests = (first, end)=>{
        for (const { spans, taken } of requests)
        {
            for (let frame = first; frame < end; frame++)
            {
                spanned(spans, frame) && taken.add(frame);
            }
        }
    };
    /** Unmaps the frames of `spans`: how many a pin kept. @param {number[]} spans */
    const keptOf = spans=>{
        let kept = 0;
        const pinned = ()=>{
            kept++;
        };
        for (let i = 0; i < spans.length; i += 2)
        {
            unmapBacked(spans[i], spans[i + 1], nothing, pinned);
        }
        return kept;
    };
    /**
     * `map` of the `wanted` frames of `spans` that answered `said`, asked again as room is made
     * where that was `later`: the frames another was given meanwhile are its, their charge given
     * back, and none of a refused request stays mapped.
     *
     * @param {string} said @param {number} first @param {number} end @param {number} wanted
     * @param {number[]} spans @param {typeof mapRun} map
     * @returns {number[] | null}  the spans that are the request's, null where it is refused
     */
    const waitForRoom = (said, first, end, wanted, spans, map)=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        const request = { spans, taken: /** @type {Set<number>} */ (new Set()) };
        requests.push(request);
        /** @type {ReturnType<typeof roomFor>} */
        let answer;
        try
        {
            answer = said === 'later' ? mapLater(opened, first, end, wanted, map) : 'failed';
        }
        finally
        {
            requests.pop();
        }
        const { taken } = request;
        /** @type {number[]} */
        const rest = [];
        for (let i = 0; i < spans.length; i += 2)
        {
            let from = spans[i];
            for (let frame = from; frame <= spans[i + 1]; frame++)
            {
                if (frame === spans[i + 1] || taken.has(frame))
                {
                    frame > from && rest.push(from, frame);
                    from = frame + 1;
                }
            }
        }
        giveGuestRam((answer === 'ok' ? taken.size : wanted - keptOf(rest)) * 0x10000);
        return answer === 'ok' ? rest : null;
    };
    /**
     * Backs the space's frames of [from, to) with zeroed pages where they have none, a
     * range one run of the RAM where it can be, so a region read across its frames'
     * edges (a thread's stack, decisions.md B13) lies in the RAM as in the opened. A
     * `later` is asked again through `roomFor`; false where the RAM or the commit limit
     * has no room.
     *
     * @param {number} from @param {number} to @param {string} [caller]
     * @param {number[]} [fresh]  filled with the spans of frames given now, upwards
     */
    const backRange = (from, to, caller, fresh)=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        const first = frameOf(from);
        const end = Math.ceil(to / 0x10000);
        let wanted = 0;
        // A single new span needs no scratch storage. Remember only
        // earlier spans when existing frames split the new ones.
        let low = first;
        let high = first;
        /** @type {number[] | undefined} */
        let earlier;
        for (let frame = first; frame < end; frame++)
        {
            if (isGiven(frame))
            {
                continue;
            }
            if (frame !== high)
            {
                if (high > low)
                {
                    (earlier ??= []).push(low, high);
                }
                low = frame;
            }
            high = frame + 1;
            wanted++;
        }
        const map = caller === 'stack' ? mapRow
            : COMMITS.has(caller ?? '') ? mapAtTouch : mapRun;
        if (wanted === 0)
        {
            return true;
        }
        if (!chargeRam(wanted * 0x10000))
        {
            return false;
        }
        lentRecords?.grows();
        const answer = map(opened, first, end);
        if (answer !== 'ok')
        {
            // What was mapped before it stays, as Cellar answers `later` and `failed`.
            earlier = waitForRoom(answer, first, end, wanted, [...earlier ?? [], low, high],
                map) ?? undefined;
            if (earlier === undefined)
            {
                return false;
            }
            low = high;
        }
        fitRam();
        counts(caller)[0] += wanted;
        // A previously backed frame keeps its pages' access, including holds.
        const spans = earlier ?? [];
        for (let i = 0; i < spans.length; i += 2)
        {
            openBacked(spans[i], spans[i + 1]);
            takeOfRequests(spans[i], spans[i + 1]);
            fresh?.push(spans[i] * 0x10000, spans[i + 1] * 0x10000);
        }
        openBacked(low, high);
        takeOfRequests(low, high);
        fresh?.push(low * 0x10000, high * 0x10000);
        return true;
    };
    /**
     * Backs the space's frames of [from, to), none backed yet, with `source` (Cellar's): a
     * clean one is the source's, charged to none, `clean` at `cleanAt` their count; those the
     * program may write are its own. False where there is no room or one is backed already.
     * In a space's one run they are filled now, as code there sees no first access, but for a
     * long range that is no image (`whole`), whose reads test their pages from then on.
     *
     * @param {number} from @param {number} to @param {RangeSource} made
     * @param {{ clean?: Int32Array, cleanAt?: number, whole?: boolean }} [options]
     */
    const sourceRange = (from, to, made, options = {})=>{
        const source = counted(made);
        const began = performance.now();
        const fills = fillsLater;
        const { clean = new Int32Array(1), cleanAt = 0, whole = false } = options;
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        const first = frameOf(from);
        const end = Math.ceil(to / 0x10000);
        const written = [...source.owned ?? []];
        const charge = written.length * 0x10000;
        if (end <= first || !chargeRam(charge))
        {
            return end <= first;
        }
        const bytes = (end - first) * 0x10000;
        const ask = (/** @type {boolean} */ late)=>opened.source(first * 0x10000, bytes, source,
            { late });
        /**
         * Bytes not here yet are brought, where they can be while this thread waits, and asked
         * again; else, and where they did not come in one wait's time, `filling`: the frames
         * are left to their first access.
         *
         * @param {boolean} late
         */
        const back = late=>{
            for (let brought = 0; ; brought++)
            {
                /** @type {ReturnType<typeof roomFor>} */
                let answer = late ? askOutside(()=>ask(true)) : askedOf(ask, false, null, null);
                if (answer === 'later')
                {
                    answer = roomFor(1, ask, late);
                }
                // A block that goes again as the next comes is no reason to go on for ever.
                if (answer !== 'filling' || late || brought > end - first
                    || broughtFor(source, lateFrame) !== true)
                {
                    return answer;
                }
            }
        };
        const later = spaceRun !== null && !whole && bytes > FILLED_AT_ONCE;
        let answer = back(later);
        if (answer !== 'ok' && spaceRun !== null && !later)
        {
            // None of it left half filled.
            opened.unmap(first * 0x10000, bytes);
            mappings.left++;
            answer = back(true);
        }
        const ms = performance.now() - began;
        mappings.count++;
        mappings.missed += fillsLater === fills ? 0 : 1;
        mappings.ms += ms;
        mappings.most = Math.max(mappings.most, ms);
        // One filled as it was mapped is its program's already, and none is made so (0).
        const refused = answer === 'ok' && written.some(frame=>
            opened.own(frame * 0x10000, 0x10000, REFUSABLE) < 0);
        if (answer !== 'ok' || refused)
        {
            if (answer === 'ok')
            {
                opened.unmap(first * 0x10000, (end - first) * 0x10000);
            }
            giveGuestRam(charge);
            return false;
        }
        Atomics.store(clean, cleanAt, end - first - written.length);
        counts('source')[0] += end - first;
        sourced.set(first, { end, source, clean, cleanAt });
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
    const fileSource = image=>laidSource(placedFile(image.place), image.layout);
    /** @param {MappedFile['place']} place @returns {ReturnType<typeof bodiesFile>} */
    const placedFile = place=>{
        const named = place.space;
        const reader = spaces.get(named)
            ?? spaces.set(named, /** @type {NonNullable<typeof bodies>} */ (bodies)(named))
                .get(named);
        return bodiesFile(/** @type {NonNullable<typeof reader>} */ (reader), place,
            config.warmBody && (key=>config.warmBody?.(named, key) ?? false),
            config.waitForBodies === true,
            config.bringBody && (key=>config.bringBody?.(named, key) ?? null),
            place.under ? placedFile(place.under) : null);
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
     * @param {boolean} [whole]  an image the program runs (`sourceRange`)
     */
    const mapFile = (from, to, image, whole = false)=>{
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
        const uncharged = /** @type {NonNullable<typeof frames>} */ (frames).uncharged();
        const source = fileSource(image);
        if (slot === IMAGE_SLOTS || writeMapped(words, at + 1, CLEAN_WORD - 1, image) < 0
            || !sourceRange(from, to, source,
                { clean: words, cleanAt: at + CLEAN_WORD, whole }))
        {
            return false;
        }
        Atomics.store(words, at, Atomics.add(words, 1, 1) + 1);
        Atomics.add(words, 0, 1);
        const range = /** @type {SourcedRange} */ (sourced.get(frameOf(from)));
        range.slot = slot;
        if (whole)
        {
            range.letGo = config.needBodies?.(image.place.space, bodiesOf(image)) ?? undefined;
        }
        // Another executor may have made a frame of it its own before it was published. One
        // counted twice here is given back twice as the range is unmapped, never too few.
        owns(range, uncharged + Atomics.load(range.clean, range.cleanAt)
            - /** @type {NonNullable<typeof frames>} */ (frames).uncharged());
        return true;
    };
    /** The images' generation an executor last gave its opening, and theirs by serial. */
    let imagesSeen = 0;
    /** @type {Map<number, { first: number, slot: number }>} */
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
        // Those gone first: another may lie at the same address by now.
        for (const [serial, { first, slot }] of knownImages)
        {
            if (Atomics.load(images, slotWord(slot)) !== serial)
            {
                sourced.delete(first);
                knownImages.delete(serial);
            }
        }
        for (let slot = 0; slot < IMAGE_SLOTS; slot++)
        {
            const one = Atomics.load(images, slotWord(slot)) === 0 ? null : readSlot(slot);
            if (one === null || knownImages.has(one.serial))
            {
                continue;
            }
            const { base, size } = one.image.layout;
            const first = frameOf(base);
            const end = Math.ceil((base + size) / 0x10000);
            const source = counted(fileSource(one.image));
            if (/** @type {NonNullable<typeof frames>} */ (frames).source(first * 0x10000,
                (end - first) * 0x10000, source) === 'ok')
            {
                sourced.set(first, { end, source, clean: images,
                    cleanAt: slotWord(slot) + CLEAN_WORD });
                knownImages.set(one.serial, { first, slot });
            }
        }
    };
    /**
     * Pinned stacks and engine words (`pinRange`), keyed by start address. A
     * region adds a stack's delta checking its bounds alone (decisions.md B13), so
     * no frame of a stack is trimmed, put out or moved while it is one.
     *
     * @type {Map<number, number>}
     */
    const rangePins = new Map();
    /** Thread stacks named (`nameStack`), and those whose frames lie in several rows. */
    const stacksNamed = { all: 0, apart: 0 };
    /** Who `unbackRange` is unmapping for. @type {string | undefined} */
    let unbackedBy;
    /** One it unmapped. @param {number} frame */
    const frameFreed = frame=>{
        counts(unbackedBy)[1]++;
        for (const { taken } of requests)
        {
            taken.delete(frame);
        }
        letCodeGo(frame * 0x10000, 0x10000);
        // The next owner sets its pages' access itself: none is kept closed.
        const closed = /** @type {NonNullable<typeof keptClosed>} */ (keptClosed);
        closed.and((frame * 16) >>> 5, ~(0xffff << ((frame * 16) & 31)));
    };
    const frameStays = (/** @type {number} */ frame)=>
        lose(`frame 0x${frame.toString(16)} was freed while pinned: it stays`);
    /**
     * Unmaps the space's whole frames in [from, to): each at once, its pages closed, its
     * page given back once no thread holds the delta it loaded (Cellar's quiet). A frame
     * pinned stays mapped, and that is said.
     *
     * @param {number} from @param {number} to @param {string} [caller]
     */
    const unbackRange = (from, to, caller)=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        for (const [low, high] of rangePins.size > 0 ? rangePins : NO_RANGES)
        {
            const start = Math.max(low, Math.ceil(from / 65536) * 65536);
            const end = Math.min(high, Math.floor(to / 65536) * 65536);
            if (start < end)
            {
                opened.release(start, end - start);
                rangePins.delete(low);
                if (start > low)
                {
                    rangePins.set(low, start);
                }
                if (end < high)
                {
                    rangePins.set(end, high);
                }
            }
        }
        const low = Math.ceil(from / 0x10000);
        const high = Math.floor(to / 0x10000);
        unbackedBy = caller;
        /** The clean frames of the ranges unmapped, which nothing was charged for. */
        let clean = 0;
        for (const [first, range] of sourced.size > 0 ? sourced : NO_RANGES)
        {
            const start = Math.max(first, low);
            const end = Math.min(range.end, high);
            if (start < end && (start > first || end < range.end))
            {
                // A part of it: the clean ones among them, by Cellar's count of the space's.
                const before = opened.uncharged();
                const unmapped = unmapBacked(start, end, frameFreed, frameStays);
                const left = before - opened.uncharged();
                Atomics.sub(range.clean, range.cleanAt, left);
                giveGuestRam((unmapped - left) * 0x10000);
            }
            else if (start < end)
            {
                clean += Atomics.exchange(range.clean, range.cleanAt, UNMAPPED);
                sourced.delete(first);
                range.letGo?.();
                if (range.slot !== undefined && images !== null)
                {
                    Atomics.store(images, slotWord(range.slot), 0);
                    Atomics.add(images, 0, 1);
                }
            }
        }
        giveGuestRam((unmapBacked(low, high, frameFreed, frameStays) - clean) * 0x10000);
    };
    /**
     * Unmaps the backed frames of [first, end): `done` is told each frame unmapped,
     * `pinned` each one a pin kept. How many were unmapped.
     *
     * @param {number} first @param {number} end
     * @param {(frame: number) => void} done @param {(frame: number) => void} pinned
     */
    const unmapBacked = (first, end, done, pinned)=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        let unmapped = 0;
        for (let frame = first; frame < end; frame++)
        {
            if (isBacked(frame))
            {
                // Its pages shut before it has no home, as another executor may look then: opened
                // again where a pin kept it.
                let open = 0;
                for (let small = 0; small < 16; small++)
                {
                    open |= ((runtime.pages?.get(frame * 16 + small) ?? 0)
                        & PAGE_INACCESSIBLE) === 0 ? 1 << small : 0;
                }
                runtime.pages?.markRange(frame * 0x10000, 0x10000, PAGE_INACCESSIBLE);
                const gone = opened.unmap(frame * 0x10000, 0x10000);
                for (let small = gone ? 16 : 0; small < 16; small++)
                {
                    if ((open & 1 << small) !== 0)
                    {
                        runtime.pages?.clearRange((frame * 16 + small) * 4096, 4096,
                            PAGE_INACCESSIBLE);
                    }
                }
                unmapped += gone ? 1 : 0;
                (gone ? done : pinned)(frame);
            }
        }
        return unmapped;
    };
    /**
     * Gives the process's own range back - its pages to the run, its bytes to the
     * machine - where its first executor took one; once, its executors gone. The space
     * ends first: its frames' pages, and the pages under its head, go back with it. False
     * while it has not ended - a thread that may not block is not waited for, nor one of
     * another space that holds its leave - and nothing is given yet: asked again, it goes on.
     */
    const giveSlotBack = ()=>{
        if (executor !== 0 || stateAt === undefined || spacePages === null)
        {
            return true;
        }
        // A space ends with no pin on it (Cellar refuses it): the stacks', the held
        // pages' and a lend's, whoever took them - the process holds them all now.
        rangePins.clear();
        frames?.releaseAll();
        for (const range of sourced.values())
        {
            range.letGo?.();
            range.letGo = undefined;
        }
        if (frames !== null)
        {
            spacesHere.get(framesMemory)?.delete(frames);
        }
        if (frames?.close({ end: true }) === false)
        {
            return false;
        }
        forgetTold();
        section?.close();
        [...executorsAt.keys()].forEach(giveRoomOf);
        lentRecords?.ended();
        for (let page = stateAt / 65536; page < (stateAt + slotBytes) / 65536; page++)
        {
            if (spacePages.taken(page))
            {
                spacePages.give(page);
            }
        }
        machineBudget.give(slotBytes);
        stateAt = undefined;
        return true;
    };
    /**
     * An executor past the first lets go of the space, which goes on without it: its opening
     * of the frames and of the quiet closed on its own thread. Left open, the process's thread
     * walked every frame of the space for what this one might have half done.
     */
    const leaveSpace = ()=>{
        if (executor === 0)
        {
            throw new Error('cork-host: the process\'s own executor ends its space');
        }
        frames?.settle();
        frames?.close();
        forgetTold();
        section?.close();
        lentRecords?.ended();
    };
    /**
     * Unmaps every frame of the space the process holds, its executors gone so no one
     * holds a delta: what a process gone leaves. Answers how many were unmapped.
     */
    const giveBackAll = ()=>{
        const opened = /** @type {NonNullable<typeof frames>} */ (frames);
        const unmapped = unmapBacked(0, spaceFrames, ()=>{}, ()=>{});
        opened.settle();
        giveGuestRam(givenNow());
        return unmapped;
    };
    /**
     * Refuses a host write into a frame of the space not backed. The memory layer is
     * asked first (`onUnbacked`): in an arena it is the program's fault, and raised so.
     * Any other region is backed as it is declared (`memory.register`), so one not is a
     * region nobody declared. A source's clean frame written is made its program's own.
     *
     * @param {number} from @param {number} length
     */
    const writesBacked = (from, length)=>{
        const last = length > 0 ? frameOf(from + length - 1) : -1;
        for (let frame = frameOf(from); frame <= last; frame++)
        {
            if (!isBacked(frame))
            {
                unbackedHandler?.(Math.max(from, frame * 0x10000), from + length);
                throw new Error(`cork-host: a host write at 0x${from.toString(16)}`
                    + ` into 0x${(frame * 0x10000).toString(16)}, which no region holds`);
            }
        }
        owning(from, length);
    };
    /** Where the bytes of `address` lie in the RAM. @param {number} address */
    const placed = address=>{
        if (ramInFrames !== 0)
        {
            const entry = entryOf(address);
            return entry === ramInFrames ? address : placedApart(address, entry);
        }
        return mmuWord < 0 ? address : entryWords === 2
            ? address + entryOf(address) * 0x10000
            : (address + entryOf(address) * 0x10000) >>> 0;
    };
    /**
     * Where `address` lies, for an access that goes on to `next`: both frames are in the
     * memory after, and stay where they lie until the section is left.
     *
     * @param {number} address @param {number} next
     */
    const placedWith = (address, next)=>{
        for (;;)
        {
            // Placed again after each frame brought back: it may not have been held meanwhile.
            const at = placed(address);
            if (!isAway(frameOf(next)))
            {
                return at;
            }
            if (!bringBeside(frameOf(next), frameOf(address)))
            {
                throw noPage(next);
            }
        }
    };
    /**
     * The code byte at `address` for a report, 0 where none is backed: no frame is brought
     * back for it.
     *
     * @param {number} address
     */
    const codeByte = address=>{
        const frame = frameOf(address);
        return mapped && (frame >= spaceFrames || !isBacked(frame)
            || (ramWords[entryWord(frame)] & FRAME_AWAY) !== 0) ? 0 : ram[placed(address)] ?? 0;
    };
    /**
     * Where the bytes of an address not at its place in the space's run lie: past the RAM
     * where its frame is not backed, which reads as zeros there. A page the space shares may
     * lie before its run; the RAM is seen whole from then on, each place a number made.
     *
     * @param {number} address @param {number} entry  its delta, in frames
     */
    const placedApart = (address, entry)=>{
        if (!isBacked(frameOf(address)))
        {
            return held;
        }
        const at = (address + entry * 0x10000) >>> 0;
        if (at < ramFrom)
        {
            ramFrom = layout.ramBase;
            ramInFrames = 0;
            seeRam(heldNow());
        }
        return at - ramFrom;
    };
    /**
     * Whether `[address, address + length)` lies in frames apart in the RAM: one
     * of its frames' entries is not the first's (one entry is one run of the RAM).
     * A frame brought back may have put out one before it, so they are looked at
     * again, and a range still coming back then is taken piece by piece.
     *
     * @param {number} address @param {number} length
     */
    const framesApart = (address, length)=>{
        if (mmuWord < 0 || length <= 0)
        {
            return false;
        }
        const low = frameOf(address);
        const high = frameOf(address + length - 1);
        if (low === high)
        {
            return false;
        }
        for (let look = 0; look < 2; look++)
        {
            const first = entryOf(address);
            let brought = false;
            for (let frame = low + 1; frame <= high; frame++)
            {
                brought = isAway(frame) || brought;
                if (entryOf(frame * 0x10000) !== first)
                {
                    return true;
                }
            }
            if (!brought)
            {
                return false;
            }
        }
        return true;
    };
    /**
     * The span in pieces each in one frame: its offset, length and where its
     * bytes lie in the RAM.
     *
     * @param {number} address @param {number} length
     * @template T
     * @param {(value: T, offset: number, size: number, at: number) => void} each
     * @param {T} value @param {number} [from]  offset in the caller's span
     */
    function framePieces(address, length, each, value, from = 0){
        if (mmuWord < 0)
        {
            each(value, from, length, address);
            return;
        }
        if (address % 0x10000 + length <= 0x10000
            && (long || address >= 0 && address <= 0xffffffff))
        {
            // In one frame, as most are: its address handed on as it came.
            length > 0 && each(value, from, length, placed(address));
            return;
        }
        for (let offset = 0; offset < length;)
        {
            // A 64-bit space's address whole: its frame is its own past 4 GiB.
            const at = long ? address + offset : (address + offset) >>> 0;
            const piece = Math.min(length - offset, 0x10000 - at % 0x10000);
            each(value, from + offset, piece, placed(at));
            offset += piece;
        }
    }
    /**
     * The surrounding section keeps every borrowed frame resident while
     * `take` runs. No generator, tuple or backing store per piece; `inPlace`, no view either.
     *
     * @template T @param {number} address @param {number} length
     * @param {(state: T, offset: number, bytes: Uint8Array, from?: number,
     *     length?: number) => T} take
     * @param {T} seed @param {boolean} inPlace  each piece as a place in the RAM (`FoldRuns`)
     */
    const foldPieces = (address, length, take, seed, inPlace)=>{
        const start = hostAt(address);
        for (let offset = 0; offset < length;)
        {
            const at = long ? start + offset : (start + offset) >>> 0;
            const size = mmuWord < 0 ? length
                : Math.min(length - offset, 0x10000 - at % 0x10000);
            const from = placed(at);
            const whole = holds(from, size);
            seed = !inPlace ? take(seed, offset, whole ? ram.subarray(from, from + size)
                : padded(from, size)) : whole ? take(seed, offset, ram, from, size)
                : take(seed, offset, padded(from, size), 0, size);
            offset += size;
        }
        return seed;
    };
    /**
     * The last destination `readInto` was given, and its first dword in the memory.
     * @type {Uint8Array}
     */
    let intoLast = new Uint8Array(0);
    let intoWord = -1;
    /**
     * Where `into` begins in this memory, in dwords: -1 where it is another's, or begins inside
     * one. In bytes the place is a number V8 keeps as an object, made at each question.
     *
     * @param {Uint8Array} into
     */
    const wordOf = into=>{
        if (into !== intoLast)
        {
            // Another object of the memory's is this memory too, though no view of the RAM was
            // taken over it: one a thread was answered as it asked how long the memory is.
            const here = ramBuffers.has(into.buffer) || liesIn(into, memory);
            if (here && !ramBuffers.has(into.buffer))
            {
                ramBuffers.add(into.buffer);
            }
            intoLast = into;
            // A wasm memory ends at 16 GiB: its dwords are counted in 32 bits.
            intoWord = here && into.byteOffset % 4 === 0 ? into.byteOffset / 4 >>> 0 : -1;
        }
        return intoWord;
    };
    /**
     * A destination in this memory - the RAM, or a place beside it such as a graphics ring -
     * is copied within it, a view of neither end made: by dwords where both ends and the
     * length are whole ones. Other buffers need a source view only for long pieces.
     *
     * @param {number} address @param {number} length @param {Uint8Array} into @param {number} at
     */
    const readInto = (address, length, into, at)=>{
        const first = wordOf(into);
        const fits = at >= 0 && at + length <= into.length;
        const words = first >= 0 && fits && (at | length) % 4 === 0
            && first + (at + length) / 4 <= ramWords.length;
        const start = hostAt(address);
        for (let offset = 0; offset < length;)
        {
            const where = long ? start + offset : (start + offset) >>> 0;
            const size = mmuWord < 0 ? length
                : Math.min(length - offset, 0x10000 - where % 0x10000);
            const from = placed(where);
            if (!holds(from, size))
            {
                into.set(padded(from, size), at + offset);
            }
            // Each piece its own dwords: one past a frame's end may begin on one in the source and
            // inside one of the destination.
            else if (words && (from | offset | size) % 4 === 0)
            {
                const source = ramWord + from / 4;
                ramWords.copyWithin(first + (at + offset) / 4, source, source + size / 4);
            }
            else if (fits && ramBuffers.has(into.buffer)
                && into.byteOffset + at + length <= wholeEnd)
            {
                wholeMemory.copyWithin(into.byteOffset + at + offset, ramFrom + from,
                    ramFrom + from + size);
            }
            else if (size <= BYTEWISE_COPY)
            {
                for (let i = 0; i < size; i++)
                {
                    into[at + offset + i] = ram[from + i];
                }
            }
            else
            {
                into.set(ram.subarray(from, from + size), at + offset);
            }
            offset += size;
        }
        return length;
    };
    /**
     * An owned result, including any zero tail beyond the RAM held.
     * @param {number} address @param {number} length
     */
    const padded = (address, length)=>{
        const bytes = new Uint8Array(length);
        if (address < held && length)
        {
            bytes.set(ram.subarray(address, Math.min(address + length, held)));
        }
        return bytes;
    };
    /**
     * A scalar crossing two separate frames. Read each piece once in
     * little-endian order without materialising a physical snapshot.
     * @param {number} address
     */
    const splitWord = address=>{
        const size = 0x10000 - address % 0x10000;
        const next = long ? address + size : (address + size) >>> 0;
        const low = placedWith(address, next);
        const high = placed(next);
        let word = 0;
        if (holds(low, size))
        {
            for (let i = 0; i < size; i++)
            {
                word |= ram[low + i] << (8 * i);
            }
        }
        if (holds(high, 4 - size))
        {
            for (let i = size; i < 4; i++)
            {
                word |= ram[high + i - size] << (8 * i);
            }
        }
        return word >>> 0;
    };
    const reach = (/** @type {number} */ end)=>{
        if (end > held)
        {
            fitRam(ramFrom + end);
        }
    };
    /**
     * The host's write into the RAM. A short one at an aligned address goes in
     * a dword at a time, each one store, as an x86 dword store is: the shared
     * memory's copy went a byte at a time unless both ends were 8-aligned, and
     * a pointer, count or flag the host published was read half written by a
     * thread on another executor (3.4 M of 157 M reads in a probe). A long one
     * - a texture, a file read - has no such reader and keeps the copy.
     *
     * @param {Uint8Array} bytes  not a view of the RAM that overlaps the target (`shift`)
     * @param {number} offset @param {number} length @param {number} address
     */
    const copyIn = (bytes, offset, length, address)=>{
        if (length > WORDWISE_BYTES || (address & 3) !== 0)
        {
            if (length === bytes.length)
            {
                ram.set(bytes, address);
            }
            else if (!copyWithinRun(ram, address, bytes, offset, length))
            {
                // A host buffer can lie outside the run, e.g. a file being read in.
                ram.set(bytes.subarray(offset, offset + length), address);
            }
            return;
        }
        // Divided rather than shifted: a space's places may run past 2 GiB.
        const first = address / 4;
        let at = 0;
        for (; at + 4 <= length; at += 4)
        {
            const i = offset + at;
            dataWords[first + (at >>> 2)] = bytes[i] | bytes[i + 1] << 8 | bytes[i + 2] << 16
                | bytes[i + 3] << 24;
        }
        for (; at < length; at++)
        {
            ram[address + at] = bytes[offset + at];
        }
    };
    /**
     * Bytes moved within the RAM, whatever overlaps: a short move to an aligned
     * place a dword at a time as `copyIn`'s, from the end the bytes move toward, so
     * none is written over before it is read; any other by the array's own memmove.
     *
     * @param {number} to @param {number} from @param {number} length  both ends held
     */
    const shift = (to, from, length)=>{
        if (length > WORDWISE_BYTES || (to & 3) !== 0)
        {
            ram.copyWithin(to, from, from + length);
            return;
        }
        const whole = length & ~3;
        if (to > from)
        {
            for (let at = length - 1; at >= whole; at--)
            {
                ram[to + at] = ram[from + at];
            }
            for (let at = whole - 4; at >= 0; at -= 4)
            {
                dataWords[(to + at) / 4] = ramData.getInt32(from + at, true);
            }
            return;
        }
        for (let at = 0; at < whole; at += 4)
        {
            dataWords[(to + at) / 4] = ramData.getInt32(from + at, true);
        }
        for (let at = whole; at < length; at++)
        {
            ram[to + at] = ram[from + at];
        }
    };
    // A dword's bytes for the store that cannot go as one word: written
    // through before the call returns, so one is enough.
    const dwordBytes = new Uint8Array(4);
    const dword = new DataView(dwordBytes.buffer);
    /**
     * Subdivide a frame around engine reservations, keeping the offset in the
     * original span. Pass the value through so ordinary writes need no closure.
     * @template T
     * @param {number} address @param {number} length
     * @param {(value: T, offset: number, size: number, at: number) => void} each
     * @param {T} value @param {number} [offset]
     */
    function outsideEngine(address, length, each, value, offset = 0){
        const end = address + length;
        reach(end);
        let from = address;
        for (let i = 0; i < engineRanges.length; i++)
        {
            const range = engineRanges[i];
            if (range.to <= from || range.from >= end)
            {
                continue;
            }
            if (from < range.from)
            {
                each(value, offset + from - address, range.from - from, from);
            }
            from = Math.max(from, range.to);
        }
        if (from < end)
        {
            each(value, offset + from - address, end - from, from);
        }
    }
    /** @param {number} address @param {Uint8Array} bytes */
    const copyAround = (address, bytes)=>outsideEngine(address, bytes.length, copyIn, bytes);
    /**
     * Zeroes go eight bytes a store (Cellar's `zero`): a byte array's own fill over shared
     * memory goes a byte at a time in V8, and every HEAP_ZERO_MEMORY and memset of the
     * host's comes here.
     * @param {number} value @param {number} offset @param {number} size @param {number} at
     */
    const fillRam = (value, offset, size, at)=>{
        if (value === 0)
        {
            zero(ram, at, size);
        }
        else
        {
            ram.fill(value, at, at + size);
        }
    };
    /** @type {typeof copyIn} */
    const copyPiece = (bytes, offset, size, at)=>outsideEngine(at, size, copyIn, bytes, offset);
    /** @type {typeof fillRam} */
    const fillPiece = (value, offset, size, at)=>outsideEngine(at, size, fillRam, value, offset);
    /**
     * @param {Uint8Array} out @param {number} offset @param {number} size @param {number} at
     */
    const readPiece = (out, offset, size, at)=>{
        if (holds(at, size))
        {
            out.set(ram.subarray(at, at + size), offset);
        }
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
    let trapDepth = 0;
    let trapCrossings = 0;
    /** While slices are timed (`slicePaced`): the milliseconds of host calls inside them, the guest
     * code such a call runs apart, and since when one is under way. */
    let paces = false;
    const hostTime = new Float64Array(2);
    const CALLS_MS = 0, SINCE = 1;
    const hostBegins = ()=>{
        readHost();
        hostTime[SINCE] = HOST_MS[0];
    };
    const hostEnds = ()=>{
        readHost();
        hostTime[CALLS_MS] += HOST_MS[0] - hostTime[SINCE];
    };
    /** What a timed slice took and its calls of it, as `notePace` is told: a fraction handed over
     * is an object made, and a game that stood once is timed for half a million slices. */
    const sliceTook = new Float64Array(2);
    /** The instructions met that neither tier carries, as they were answered. */
    /** @type {string[]} */
    const untiered = [];
    // The park loop (hlt; jmp at the thunk base) is where a thread waits, not
    // a path: its starts are left out so the ring keeps how the thread got there.
    const parkBase = (config.thunkBase ?? 0x100000) >>> 0;
    /**
     * The interpreter (`interp-wasm.js`): instructions run straight from guest memory, the
     * counts of hot starts and the ring of recent ones in its area past the tables.
     * `wasmInterpreter: false` runs the reference in JavaScript instead.
     *
     * @type {import('../engine.js').WasmInterpreter | null}
     */
    const wasmTier = wasmWanted
        ? engine.createWasmInterpreter({ memory, layout, area: wasmArea,
            hotThreshold: hotThresholdOf(corkConfig), trapPort, parkBase,
            warmCode: corkConfig?.warmCode !== false,
            atomic: corkConfig?.atomic === true,
            bring: bringBeside, rdtsc: (/** @type {number} */ budget)=>putTsc(budget),
            // Made below: the machine's clock is theirs too.
            ports: { read: (/** @type {number} */ port, /** @type {number} */ size)=>
                ports.read(port, size),
            write: (/** @type {number} */ port, /** @type {number} */ size,
                /** @type {number} */ value)=>ports.write(port, size, value) },
            playing: ()=>played, table: ()=>runtime.functionTable?.() ?? null,
            ...lowLayout === null ? {} : { lowHash: lowLayout.tables + Tables.HASH } })
        : null;
    /** How the last slices ended: a run that stalled needs only those, in order. */
    const sliceEnds = wasmTier?.sliceEnds ?? null;
    const compiledBytes = createCompiledBytes(memoryBudget, memoryHolder,
        wasmTier?.codeReckoning ?? createCodeReckoning());
    /** An instruction as the translator reads it; the reference's decoder where the reference
     * runs. @type {(read: (at: number) => number, address: number) => any} */
    const instructionAt = wasmTier === null
        ? (read, address)=>engine.decode(read, address, { bits })
        : wasmTier.instructionAt;
    // The wasm tier records offsets in its code block. With JavaScript alone the ring keeps whole
    // addresses, in the host's part of the state page.
    const starts = wasmTier?.starts
        ?? new Float64Array(stateBuffer, stateBase + STATE_SPARE_AT, STARTS).fill(0);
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
    // Instructions the interpreter retired: what the feed's spacing is measured in.
    let wasmRetired = 0;
    /** Where slices run whole in wasm are told of, and the last of them this host has seen.
     * @type {Int32Array | null} */
    let sliceWords = null;
    let halted = false;
    let stopped = false;

    // Set when the interpreter notes a hot start: the slice ends there so the
    // layer's feed forms the candidate before the next slice, instead of the
    // whole first pass running interpreted ahead of the translator.
    let feedDue = false;
    /** What is this host's own before a slice begins in wasm (`Hosts`): kept in the word wasm looks
     * at, and in no variable here. */
    const hosts = wasmTier?.slices ?? new Int32Array(1);
    /** @param {number} bit */
    const asks = bit=>(hosts[0] & bit) !== 0;
    /** @param {number} bit @param {boolean} on */
    const ask = (bit, on)=>{
        hosts[0] = on ? hosts[0] | bit : hosts[0] & ~bit;
    };
    /** Something waits to be translated, in the middle of a slice: the interpreter yields and the
     * slice goes on with what is left of it. A loading phase is one long frame, and would run
     * interpreted to its end if a frame's end alone asked the translator. */
    const isTranslateDue = ()=>asks(Hosts.TRANSLATE);
    const translateSoon = ()=>ask(Hosts.TRANSLATE, true);
    // The interpreter's count at the last in-slice feed: a feed waits for
    // FEED_MIN_STEPS interpreted instructions after it, so a loader that meets
    // a new start every few instructions does not translate on every one.
    /**
     * Numbers kept in cells because they are fractions or past 2^30: in a closure's variable,
     * answered by a function or held over a call each would be an object made. What the
     * interpreters had retired as code was last fed, and as it was last told
     * (`takeInterpreted`).
     */
    const cells = new Float64Array(2);
    const [FED_AT, TOLD_AT] = [0, 1];
    /** The same of the slices under way, one inside another's trap, four each: when it began and
     * where; and while slices are timed, when by the machine's clock and the calls' time then. */
    const DEEPER = 4, PACED_AT = 2, HOST_BEFORE = 3;
    let sliceCells = new Float64Array(DEEPER * 8);
    let depth = -DEEPER;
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
    ask(Hosts.START, executor === 0);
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
    /**
     * Who lets go of the pages another thread was lent and has read (`onRoomWait`).
     * @type {(() => boolean) | null}
     */
    let roomWaitHandler = null;
    /** @type {((address: number, end: number) => void) | null} */
    let unbackedHandler = null;
    // V8 updates large counts in numeric fields without boxing each sum.
    // The block's instruction word is exact if folds are less than 2^32 instructions apart.
    const totals = new Float64Array(4);
    /** @param {number} bytes */
    const countWrite = bytes=>{
        totals[WRITES]++;
        totals[WRITTEN_BYTES] += bytes;
    };
    /** Fold the block's 32-bit counter word into the exact count. */
    const fold = ()=>{
        const word = blockView.getUint32(inBlock.counter, true) >>> 0;
        totals[RETIRED] += (word - totals[LAST_WORD]) >>> 0;
        totals[LAST_WORD] = word;
    };
    /**
     * The clock the host and its translator decide by, in milliseconds: the
     * machine's, or on `clock: 'virtual'` the instructions retired so far, the
     * counter word folded in (`fold`), a million a millisecond.
     */
    const now = virtualClock ? ()=>{
        fold();
        return totals[RETIRED] / VIRTUAL_INSTRUCTIONS_PER_MS;
    } : ()=>performance.now();

    // RIP in long mode, whole: a space's code may lie past 4 GiB. There it is read as
    // two dwords: the loop asks at every crossing between its code blocks, and the
    // quadword's BigInt made a crossing a third dearer (jit64's strlen loop: 46 to 27
    // machine instructions a guest one). In 4 GiB the quadword read is the cheaper
    // (calls8 0.2 % fewer machine instructions an iteration).
    const eip = !long ? ()=>blockView.getUint32(inBlock.eip, true) >>> 0
        : ()=>blockView.getUint32(inBlock.eip, true)
            + blockView.getUint32(inBlock.eip + 4, true) * 2 ** 32;
    const tinyFloats = createTinyFloats({ word: ()=>blockView.getUint32(inBlock.mxcsr, true), eip,
        executor, say: config.onDeparture });
    /** @param {number} value */
    const setEip = value=>{
        if (long)
        {
            // Whole: a space's code may lie past 4 GiB.
            const at = value < 0 ? value >>> 0 : value;
            blockView.setUint32(inBlock.eip, at, true);
            blockView.setUint32(inBlock.eip + 4, at / 2 ** 32, true);
        }
        else
        {
            blockView.setUint32(inBlock.eip, value >>> 0, true);
        }
        ask(Hosts.START, false);
    };
    const x87Top = ()=>block[inBlock.x87Top] & 7;
    /** @param {number} index */
    const x87At = index=>inBlock.x87 + (index & 7) * 16;

    /** `runWord` as this host last followed it, and whether the program closed pages since. */
    let runSeen = -1;
    let denied = false;
    /** How many frames of the run its memory reaches, as this host last told its code. */
    let topSeen = -1;
    /** The first address past what the run's memory reaches, in a cell: past 2^30, and asked
     * at every trap. */
    const reachEnd = new Float64Array(1);
    const noteReach = (/** @type {number} */ bytes)=>{
        reachEnd[0] = engine.NULL_RANGE + engine.runReach(bytes);
    };
    if (spaceRun !== null)
    {
        noteReach(topWord === null ? spaceRun.bytes : 0);
    }
    const followTop = ()=>{
        const top = topWord === null ? topSeen : Atomics.load(topWord, 0);
        if (top !== topSeen)
        {
            topSeen = top;
            noteReach(top * 0x10000);
            runtime.runTop?.(top * 0x10000);
        }
    };
    /** When a run a page of which was away is asked whether all are home. */
    const gather = createGatherPause();
    /**
     * Has the run read without a look at its pages again, where all of it has come back.
     */
    const gatherRun = ()=>{
        if (runSeen === RUN_AWAY && executor === 0 && gather.due(now())
            && /** @type {NonNullable<typeof frames>} */ (frames)
                .becomeWhole({ bring: BROUGHT_MOST }))
        {
            gather.whole(now());
        }
    };
    /**
     * Has the translator read the space's run as it may be read now: whether that changed
     * since this host last looked.
     */
    const followRun = ()=>{
        if (runWord === null)
        {
            return false;
        }
        followTop();
        const word = Atomics.load(runWord, 0);
        const changed = denied || word !== runSeen;
        if (word !== runSeen)
        {
            runSeen = word;
            if (word === RUN_WHOLE)
            {
                runtime.runWhole?.();
            }
            else if (word === RUN_AWAY)
            {
                gather.left(now());
                runtime.runHoled?.();
            }
            else if (word === RUN_LEFT)
            {
                leftFor = SPACE_LEFT;
                runtime.runLeft?.();
            }
        }
        denied = false;
        return changed;
    };

    /** Instructions interpreted while esp was a number off its stack (`stackLeft`). */
    let espAstray = 0;
    /**
     * Whether the thread's stack is named and, as far as this host knows, held at its place
     * (`holdStack`): the pins are the process's own executor's to know.
     */
    const stackHeld = ()=>{
        const { stackLo, stackHi } = inBlock;
        const high = stackHi === undefined ? 0 : blockView.getUint32(stackHi, true);
        const low = stackLo === undefined ? 0 : blockView.getUint32(stackLo, true);
        if (high === 0 || executor !== 0)
        {
            return high !== 0;
        }
        for (const [from, to] of rangePins)
        {
            if (from <= low && to >= high)
            {
                return true;
            }
        }
        return false;
    };
    /**
     * Whether a stack [low, high) may be pinned: held already, or with it no more than half of
     * the RAM is. Stacks of more than all of it, each brought back for its pin, put one another
     * out without end; one not pinned is paged as any memory, its stores tested.
     *
     * @param {number} low @param {number} high
     */
    const mayHold = (low, high)=>{
        let bytes = high - low;
        for (const [from, to] of rangePins)
        {
            if (from <= low && to >= high)
            {
                return true;
            }
            bytes += to - from;
        }
        return spacePages === null || bytes <= spacePages.count * 0x8000;
    };
    /** Whether esp lies on the thread's stack, as `writeStackBounds` names it - or, with none
     * named, in what the run's memory reaches, by the top last looked at. */
    const espOnStack = ()=>{
        if (long && blockView.getUint32(inBlock.regs + 4 * 8 + 4, true) !== 0)
        {
            return false;
        }
        const esp = blockView.getUint32(inBlock.regs + 4 * (long ? 8 : 4), true);
        const { stackLo, stackHi } = inBlock;
        const high = stackHi === undefined ? 0 : blockView.getUint32(stackHi, true);
        return high === 0 || stackLo === undefined ? esp >= engine.NULL_RANGE && esp < reachEnd[0]
            : esp >= blockView.getUint32(stackLo, true) && esp <= high;
    };
    /** Whether a run's code may make plain accesses through esp. */
    const looseOnRun = ()=>spaceRun !== null && runLeft === null
        && (runSeen === RUN_WHOLE || runSeen === RUN_AWAY && runtime.stacksLoose());
    /**
     * What to do where esp lies off the thread's stack while a run's code makes plain accesses
     * through it, which see neither a closed page nor the code they write over: 0, nothing, it
     * does not or they are tested by now. 2, they are from here on: memory of the program's
     * lies there. 1, interpret: no memory does, so it is a number for a while, or for so long
     * that it is taken for a pointer.
     *
     * @returns {0 | 1 | 2}
     */
    const stackLeft = ()=>{
        if (!looseOnRun())
        {
            return 0;
        }
        if (runSeen === RUN_AWAY && !stackHeld())
        {
            runtime.stackAstray?.('a stack nobody named, or held');
            return 2;
        }
        if (espOnStack())
        {
            return 0;
        }
        followTop();
        if (espOnStack() || !runtime.stacksLoose())
        {
            return 0;
        }
        const at = inBlock.regs + 4 * (long ? 8 : 4);
        const esp = blockView.getUint32(at, true)
            + (long ? blockView.getUint32(at + 4, true) * 2 ** 32 : 0);
        const frame = Math.floor((esp - 1) / 0x10000);
        // The engine has memory of its own in the null range, where no stack lies.
        if (espAstray < ESP_ASTRAY
            && !(esp > engine.NULL_RANGE && frame < spaceFrames && isBacked(frame)))
        {
            return 1;
        }
        const named = [inBlock.stackLo, inBlock.stackHi].map(field=>
            `0x${(field === undefined ? 0 : blockView.getUint32(field, true)).toString(16)}`);
        runtime.stackOff(`esp 0x${esp.toString(16)} off its thread's stack, ${named.join('..')},`
            + ` at 0x${eip().toString(16)}`);
        return 2;
    };

    /** Whether translated code lay on memory the program let go of or closed since its last call. */
    let codeGone = false;
    /**
     * The program freed or closed [at, at + length): what was translated of it goes, and the code
     * that asked, which may lie there itself, goes on from here. The process's other executors are
     * told, and drop theirs at their next slice, or as a call of theirs comes back (`raiseTrap`).
     *
     * @param {number} at @param {number} length @param {boolean} [closed]
     */
    const letCodeGo = (at, length, closed = false)=>{
        for (let page = pageOf(at); page < Math.ceil((at + length) / 4096); page++)
        {
            if (runtime.holdsPage?.(page))
            {
                codeGone = true;
                closed ? runtime.codeClosed?.(page * 4096) : invalidate(page * 4096, 4096);
            }
        }
    };

    /** The trap the call channel reaches: run the handler, answer whether to leave
     * -- 1 where the handler moved EIP, 2 where the turn is to end (a stop, a halt),
     * which a region answers by going back to the loop rather than on to the
     * region found for EIP.
     * @param {number} value
     */
    const raiseTrap = value=>{
        sliceBegan();
        trapCrossings++;
        const at = eip();
        if (trapHandler)
        {
            trapDepth++;
            paces && hostBegins();
            try
            {
                trapHandler(value >>> 0);
            }
            finally
            {
                paces && hostEnds();
                trapDepth--;
            }
        }
        // A call that changed how the run is read ends the turn: the code that made it, and
        // its callers waiting in wasm, read as it was. So does one that comes back on a stack
        // past the run, one whose thread is to be stepped from here (TF), and one that freed code.
        if (sharedAt >= 0 && runtime.codeWaits?.() === true)
        {
            runtime.takeCodeWrites();
            codeGone = true;
        }
        const off = stackLeft() !== 0 || codeGone;
        codeGone = false;
        attend();
        return followRun() || off || halted || stopped || trapFlag()
            || watched !== null && onWatchedStack() ? 2 : eip() !== at ? 1 : 0;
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
    // guest's clock moves between slices, so within one the counter goes on with
    // the host from the moment of its last move, by as much as the next credit may
    // be (`CREDIT_MS` of `tsc-rust`), and never backward: the credit is then no step.
    //
    // Another executor's guest clock is the one the process publishes, with that
    // moment, in the shared counter (`tsc`), and the last count is shared too, so a thread
    // reads one counter wherever it runs, as on a machine whose cores' counters
    // are in step: counted from this worker's own page clock, a thread that ran
    // a slice here saw the time go back by however long the process had run
    // before this executor opened, and a game timing its frames by it slept
    // that long.
    const tscBase = virtualClock ? 0 : now();
    const TICKS_PER_MS = CORK_TSC_MHZ * 1000;
    // Its cells lie in the host's part of the state page, but where several executors share a
    // counter of the run's and the program's memory is another.
    const apart = tsc !== undefined && memory !== runOf('a shared time-stamp counter').memory;
    const counter = openTsc({ memory: apart ? runOf('its cells').memory : memory,
        at: apart ? runOf('its cells').place(TSC_CELLS_BYTES, { name: 'tsc' })
            : stateBase + STATE_SPARE_AT + STARTS * 8,
        place: tsc ?? null, originMs: virtualClock ? 0 : performance.timeOrigin,
        baseMs: tscBase, ticksPerMs: TICKS_PER_MS });
    const { cells: tscCells, halves: tscHalves } = counter;
    /** @type {(() => number) | null} milliseconds of guest time */
    let guestClock = null;
    /** @type {(() => void) | null} moves the guest's clock up to the host's */
    let creditGuest = null;
    /** @type {{ words: Int32Array, at: number[] } | null} */
    let mirror = null;
    let mirroredMs = -1;
    /** The host's time put where the counter reads it. */
    const readTscClock = ()=>{
        if (virtualClock)
        {
            tscCells[AT] = now();
        }
        else
        {
            tscCells[AT] = performance.now();
        }
    };
    // Consecutive reads share one sample of the host clock. A frame's
    // work between reads starts a new sample even inside the same slice.
    let tscLooks = 0;
    let tscBudget = 0;
    /** @param {number} [budget] */
    const sampleTsc = budget=>{
        tscLooks = 1;
        tscBudget = budget ?? 0;
        readTscClock();
        // What else says the time moves as the count comes to another millisecond: the shared
        // page, the block, the deadlines. Not on another executor, which has no clock to credit.
        if (guestClock !== null && creditGuest !== null && counter.due())
        {
            creditGuest();
        }
        counter.sample(guestClock !== null);
    };
    /** The counter read, into its cells: a double handed on by value is an object made at every
     * read. @param {number} [budget]  From the interpreter every read takes a fresh
     * sample. */
    const countTsc = budget=>{
        sliceBegan();
        const ran = budget === undefined ? TSC_LOOK_WORK : tscBudget - budget;
        if (tscLooks++ % TSC_LOOK_EVERY === 0 || ran < 0 || ran >= TSC_LOOK_WORK)
        {
            sampleTsc(budget);
        }
        // A read of the shared page after the counter must never go backwards.
        const milliseconds = counter.count();
        if (milliseconds !== mirroredMs)
        {
            mirror ??= counter.mirrored();
            if (mirror !== null)
            {
                mirroredMs = milliseconds;
                countForward(mirror.words, mirror.at[0], milliseconds);
                countForward(mirror.words, mirror.at[1], milliseconds);
            }
        }
    };
    /** @param {number} [budget] */
    const countedTsc = budget=>{
        countTsc(budget);
        return counter.last();
    };
    /** @type {((read: (budget?: number) => number, budget?: number) => number) | null} */
    let tscAnswered = null;
    /** An interpreted `rdtsc`. */
    const readTsc = ()=>(tscAnswered === null ? countedTsc() : tscAnswered(countedTsc));
    const tscWord = new Float64Array(stateBuffer, layout.tsc, 1);
    const tscWordHalves = new Uint16Array(stateBuffer, layout.tsc, 4);
    /** A translated one (`EngineImports.rdtsc`). @param {number} budget */
    const putTsc = budget=>{
        if (tscAnswered === null)
        {
            countTsc(budget);
            for (let half = 0; half < 4; half++)
            {
                tscWordHalves[half] = tscHalves[half];
            }
        }
        else
        {
            tscWord[0] = tscAnswered(countedTsc, budget);
        }
    };
    const ports = createPorts(()=>readTsc() / TICKS_PER_MS);
    // A slow slice's account of itself reads the clock around every range the
    // interpreter runs -- a tenth of a crossing's cost -- so only a run that
    // asked for the translator's timings keeps one, and a production bundle
    // has none.
    const timings = import.meta.BOTTLIFY_DIAGNOSTICS !== false && corkConfig?.timings === true;
    const clock = import.meta.BOTTLIFY_DIAGNOSTICS !== false && timings
        ? ()=>performance.now() : ()=>0;
    const unknown = createLeftInstructions(codeByte, long);

    // A snapshot must not fault in a neighbouring frame or read the null frame for it.
    const trace = traceBytes ? engine.createWriteTrace({ memory, layout, ranges,
        at: own.tables + traceOffset,
        read: (/** @type {number} */ address)=>{
            if (mapped && (!isBacked(frameOf(address))
                || (ramWords[entryWord(frameOf(address))] & FRAME_AWAY) !== 0))
            {
                return undefined;
            }
            return ram[placed(address)];
        } }) : undefined;

    /** Why this process's code leaves its run, as far as this thread knows. */
    let leftFor = NOT_FOUND;
    /**
     * How the frames of the run lie to their homes: those off them, of those the ones whose
     * homes others have, in how many pieces and the largest, whose length and place tell whose
     * they are; and what taking homes back from the run's cache cost since the space began
     * (Cellar's counts).
     */
    const homesNow = ()=>{
        /** @type {{ frame: number, length: number }[]} */
        const pieces = [];
        let kept = 0;
        eachStray(frame=>{
            if (!spacePages?.taken(spacePages.homesAt + frame))
            {
                return;
            }
            kept++;
            const last = pieces.at(-1);
            if (last !== undefined && last.frame + last.length === frame)
            {
                last.length++;
                return;
            }
            pieces.push({ frame, length: 1 });
        });
        pieces.sort((a, b)=>b.length - a.length);
        const { homeWaits = 0, homeWaitUs = 0, homeWaitMostUs = 0, wentHome = 0 } =
            /** @type {Record<string, any>} */ (frames?.figures() ?? {});
        return { strays: strays(), kept, pieces: pieces.length,
            largest: pieces.slice(0, LARGEST_KEPT),
            homeWaits, homeWaitUs, homeWaitMostUs, wentHome };
    };
    /** When its code left the run, in instructions, why, and how its frames lay then.
     * @type {{ why: string, after: number } & ReturnType<typeof homesNow> | null} */
    let runLeft = null;
    /** What every runtime of this host is made with: the image's code block's, and the
     * one below 4 GiB of a space (`lowLayout`) with its own layout. */
    const engineEnv = {
        writeWatch: trace?.report,
        // Slower code from here on, by one word in the process's life: a slow title says why.
        onStackChecks: (/** @type {string} */ _why, /** @type {string} */ said)=>
            config.onStacksTested?.(`every store through esp is tested from now on: ${said}`),
        onHashFull: (/** @type {number} */ live, /** @type {number} */ slots)=>
            config.onHashFull?.(`the entry hash is full, ${live} of ${slots} slots: code translated`
                + ' from now on is reached through the host, slowly'),
        memory,
        layout: spaceRun === null ? layout : engine.inRun(layout, spaceRun),
        ...(features === undefined ? {} : { features }),
        // One translation for every executor of a process of several, its own
        // included: made for the shared layout, it is the same on each, so the
        // run's cache and the store keep it once. The process's own executor on
        // a layout of its own translated what it ran elsewhere too a second
        // time (Doom 3: 78 % of one layout's blocks under the other as well);
        // its bases cost speed, not memory (roadmap/decisions.md A296). A
        // process of one executor keeps its constant addresses.
        ...(executors > 1 && typeof engine.sharedLayout === 'function'
            ? { sharedLayout: engine.sharedLayout(spaceRun === null ? own
                : engine.inRun(own, spaceRun)) } : {}),
        config: { ...(trapPort === undefined ? {} : { trapPort }),
            ...corkConfig,
            // On the guest's clock the translation is done on this thread: a
            // worker's answers come back when the event loop has them.
            ...virtualClock ? { worker: false } : {},
            // The tables are zero as the runtime starts: a memory just made, or
            // frames given zeroed.
            tablesZeroed: true,
            onLoss: lose,
            // A translation's working tables lie in the run's memory, where there is one.
            ...(runMemory === undefined ? {} : { run: runMemory }),
            // Code it lets go brings this thread's full collection forward.
            letGo: releasedCode,
            ...(cacheBytes === undefined ? {} : { cacheBytes }),
            charge: translationCharge,
            sharedCharge,
            codeCount: compiledBytes,
            ...wasmTier === null ? {} : { mapIn: wasmTier.module },
            codeByBytes: runsV8(),
            ...(runsJavaScriptCore() ? { engine: 'JavaScriptCore' } : {}),
            ...(sharedAt < 0 ? {} : { sharedCode: { at: sharedAt, index: executor } }) },
        ...virtualClock ? { now } : {},
        // The code the translator forms, where its frames put it (`placed`): past the
        // RAM held, nothing, which a copy keeps as zeros.
        read: (/** @type {number} */ address)=>{
            const at = placed(address);
            return holds(at, 1) ? ram[at] : 0;
        },
        imports: {
            trap: raiseTrap,
            rdtsc: putTsc,
        },
        // One that ran stays one that ran (`seenWith`).
        onPublished: (/** @type {Uint32Array} */ words, /** @type {number} */ from,
            /** @type {number} */ to)=>
        {
            for (let i = from; i < to; i += 2)
            {
                const slot = (words[i] >>> 2) & HOT_MASK;
                hotCounts[slot] = Math.min(hotCounts[slot], 1);
            }
        },
        // The frames' lock: whoever moves one writes its entry and its flags under it.
        ...frames === null ? {} : { settled: (/** @type {() => boolean} */ look)=>
            frames.locked(look) },
        onNoTables: (/** @type {string} */ why)=>config.onNoTables?.(
            `code waits to be translated, no page is free for the translator's tables: ${why}`),
        onFramesMapped: ()=>{
            if (spaceRun === null || runLeft !== null)
            {
                return;
            }
            fold();
            runLeft = { why: leftFor, after: totals[RETIRED], ...homesNow() };
            // Said by the process's own executor, which follows the others; not of a space's
            // end, when nothing of it runs.
            if (executor === 0 && leftFor !== SPACE_LEFT)
            {
                config.onRunLeft?.(`flat code gave way to the frame table: ${leftFor}`);
            }
        },
    };
    const imageRuntime = codeBlockRuntime(createEngine(engineEnv), codeBase);
    const runtime = lowLayout === null ? imageRuntime
        : twoBlockRuntime(imageRuntime, createEngine({ ...engineEnv, layout: lowLayout,
            // Both blocks can write the same low stack. Only this one can run code on it.
            onStackChecks: imageRuntime.checkStackStores,
            ...lowOwn === null || executors === 1 ? {}
                : { sharedLayout: engine.sharedLayout(lowOwn) },
            // The block profile lies past the first runtime's tables alone.
            config: { ...engineEnv.config, blockProfile: false, ...sharedAt < 0 ? {}
                : { sharedCode: { at: sharedAt + blockRecordPages * 65536,
                    index: executor } } } }));
    /** A forming that failed: said, the code it would have formed left interpreted. */
    const formingFailed = (/** @type {unknown} */ e)=>{
        lose(`translating hot code failed, it runs interpreted: ${
            /** @type {any} */ (e)?.stack ?? e}`);
    };
    /**
     * Whether every store into the pages `[first, last)` tests its page (`storesTested` of the
     * runtimes).
     *
     * @param {number} first @param {number} last
     */
    const pagesTested = (first, last)=>{
        let page = typeof runtime.storesTested === 'function' ? first : last;
        while (page < last && runtime.storesTested(page))
        {
            page++;
        }
        return page >= last;
    };
    /** Keeps what this run translates for the next one, where somebody takes it; not on the
     * virtual clock: what a timer puts in a full cache, another body goes for. */
    const knownLater = config.keepKnown === undefined || !runtime.knownCode || virtualClock ? null
        // cold: once in two and a half seconds at the most
        : keptLater(()=>runtime.knownCode?.kept((/** @type {Uint8Array} */ body,
            /** @type {number} */ n)=>config.keepKnown?.(body, n) !== false));
    knownLater && runtime.knownCode?.heard(knownLater.came);
    wasmTier?.configureMet && runtime.countInterpreted?.(wasmTier.configureMet,
        // cold: once a host
        config.tellInterpreted && ((/** @type {Record<string, any>} */ brief)=>
            config.tellInterpreted?.(Object.assign(host.corkFigures(), brief))));
    /** An idle translator returns the same promise. One handler sees its answer.
     * @type {Promise<number> | undefined} */
    let observed;
    const formPending = ()=>{
        compiledBytes.look(hotStarts, runtime.codeRoom?.() ?? Infinity, runtime.workMs?.() ?? 0);
        const batch = runtime.translatePending();
        if (batch !== observed)
        {
            batch.catch(formingFailed);
            observed = batch;
        }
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
    // (`mapFramesThrough`).
    if (!mapped)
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
    // A memory's pages past the RAM it holds: closed, so every access translated code
    // tests faults there rather than reaching past the memory.
    if (!mapped && held < memorySize)
    {
        runtime.pages?.markRange(held, memorySize - held, PAGE_INACCESSIBLE);
        checkFrames(held, memorySize);
    }
    /** What the guest was given of its RAM (`chargeGuest`), and what was refused past its limit:
     * a space's in frames, one count of all its executors (`GIVEN_WORD`). */
    let ramGiven = 0;
    const givenNow = ()=>(images === null ? ramGiven : Atomics.load(images, GIVEN_WORD) * 0x10000);
    /** @param {number} bytes */
    function addGiven(bytes){
        if (images === null)
        {
            ramGiven += bytes;
            return;
        }
        Atomics.add(images, GIVEN_WORD, bytes / 0x10000);
    }
    let refusedPastLimit = 0;
    /** An allocation the guest can retry is fatal while building its image. @param {number} bytes */
    function refuseGuest(bytes){
        if (startup?.active)
        {
            throw Object.assign(new Error(`cpu: the process needs ${bytes} more bytes`),
                { code: 'MACHINE_MEMORY' });
        }
        return false;
    }
    /**
     * Bytes the guest was given (a heap's reach, a commit, an image, a stack, a frame)
     * taken from the machine's memory where it counts by what was given; false where
     * it has no room, past the commit limit (`commitLimit`) first.
     *
     * @param {number} bytes
     */
    function chargeRam(bytes){
        if (bytes > 0 && givenNow() + bytes > commitLimit)
        {
            refusedPastLimit++;
            return refuseGuest(bytes);
        }
        if (!byLength && !machineBudget.take(bytes))
        {
            return refuseGuest(bytes);
        }
        addGiven(bytes);
        return true;
    }
    /** Bytes `chargeRam` took, given back. @param {number} bytes */
    function giveGuestRam(bytes){
        addGiven(-bytes);
        if (!byLength)
        {
            machineBudget.give(bytes);
        }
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

    // Hotness, counted by the interpreter itself: a start jumped to `hotThreshold` times is a
    // candidate, formed by the layer's feed, and told again at every power of two while it
    // waits, as the queue is drained hottest first. 64, the counts halved every `hotDecay`
    // instructions: at 2 all a loader met once or twice was translated. A count is a byte, and
    // its last power of two 128: past it one jump stands for several, as in the interpreter
    // (`configure` of run_machine.rs).
    const hotEvery = 2 ** Math.ceil(Math.log2(Math.ceil(hotThresholdOf(corkConfig) / 128)));
    const hotThreshold = Math.floor(hotThresholdOf(corkConfig) / hotEvery);
    let hotJumps = 0;
    // One table for this loop and the wasm tier, whose size it is: with two, code each
    // ran was hot in neither. A map grew an entry for every instruction a loader ran
    // once; a slot two addresses share only brings a count to the threshold early.
    const hotCounts = wasmTier?.hotCounts ?? new Uint8Array(engine.HOT_SLOTS);
    const HOT_MASK = hotCounts.length - 1;
    const hotStarts = wasmTier?.hotStarts ?? createHotStarts(hotCounts, hotThreshold,
        corkConfig?.warmCode !== false);
    /** A start is to be translated: the runtime is told. @param {number} address
     * @param {number} count */
    const noteHotStart = (address, count)=>{
        if (runtime.entryOf(address, x87Top()) >= 0)
        {
            hotStarts.entered(address);
        }
        runtime.noteHot(address, x87Top(), count);
    };
    // Hotness as a rate: every `hotDecay` instructions this host interprets, the counts
    // halve, so a start's count says how often it ran lately. Code a load meets in a
    // burst and never again cools before it is translated; a loop stays hot. Counted in
    // the guest's instructions, not time: what is translated is then the same however
    // fast or busy the machine. 0: counts only grow.
    const warmCode = corkConfig?.warmCode !== false;
    const hotDecay = corkConfig?.hotDecay ?? (warmCode ? 2 ** 26 : 2 ** 27);
    const hotWords = new Uint32Array(hotCounts.buffer, hotCounts.byteOffset,
        hotCounts.length >>> 2);
    let halvingsSinceForgot = 0;
    /** Instructions interpreted since the counts were halved, and retired since it was looked at
     * how many were read again: small, where their sums are no small integers, and a number made
     * at each slice. By what is interpreted: the more of a program is translated, the seldomer the
     * rest is met among all it runs, and what it runs once a frame was never told of. */
    let hotSince = 0, ranSince = 0, looksSince = 0;
    const readLooked = (warmCode ? 2 : 1) * (corkConfig?.hotDecay ?? 0) || READ_LOOKED;
    /** What the tier had run from translated code as it was last counted there. */
    let enteredSeen = 0;
    /** @param {number} ran @param {number} interpreted  of them, past the tier's own runs */
    const noteRan = (ran, interpreted)=>{
        const inTier = tierInstalled && wasmTier !== null ? wasmTier.entered() | 0 : 0;
        hotSince = hotSince + (warmCode ? interpreted + (inTier - enteredSeen | 0) : ran) | 0;
        enteredSeen = inTier;
        ranSince = ranSince + ran | 0;
    };
    let readAgainThen = 0;
    /**
     * Of so many instructions retired, more than one in `READ_AGAIN` read again: what it interprets
     * is longer than what it keeps, and room for more is asked. @param {number} retired
     */
    const keepMoreRead = retired=>{
        const count = wasmTier?.readAgain() ?? 0;
        const many = (count - readAgainThen >>> 0) * READ_AGAIN > retired;
        readAgainThen = count;
        // In the outermost slice no run of the interpreter is under way.
        const at = many && depth === 0 && lentRecords !== null ? lentRecords.take() : 0;
        at !== 0 && at !== recordsAt && wasmTier?.useRecords(recordsAt = at);
    };
    /** Where the lent room lies that it keeps them in, 0 for its own. */
    let recordsAt = 0;
    const decayHot = ()=>{
        if (ranSince >= readLooked)
        {
            keepMoreRead(ranSince);
            ranSince = 0;
            // What is interpreted grows less as code is translated, and the counts with it ever
            // older: code of every tenth frame would be had for the memory of every frame's.
            if (++looksSince >= LOOKS_HALVE && hotSince < hotDecay)
            {
                hotSince = hotDecay;
            }
        }
        if (hotSince < hotDecay)
        {
            return;
        }
        let halvings = 0;
        for (; halvings < 8 && hotSince >= hotDecay; halvings++)
        {
            hotSince -= hotDecay;
        }
        looksSince = 0;
        halveCounts(hotWords, halvings);
        hotStarts.forget();
        halvingsSinceForgot += halvings;
        if (halvingsSinceForgot >= RUNS_KEPT_HALVINGS && interpreter)
        {
            halvingsSinceForgot = 0;
            engine.forgetRuns?.(interpreter);
        }
    };
    // A region is formed of the code that ran: what these counts have seen a jump to,
    // which their halving keeps (`halveCounts`).
    const translateFirst = corkConfig?.translateFirst === true;
    // Each slice is looked at, or is begun for what it forms at its end.
    ask(Hosts.TOOL, timings || trace !== undefined || translateFirst
        || corkConfig?.feed === 'slice' || runtime.slicesSeen?.() === true);
    // Where code is translated before it runs, none has: a region has all it reaches.
    translateFirst || runtime.seenWith?.((/** @type {number} */ address)=>hotCounts[(address >>> 2) & HOT_MASK] > 0,
        hotCounts === wasmTier?.hotCounts ? { at: hotCounts.byteOffset, mask: HOT_MASK } : null);
    // Whether translated code runs the wasm tier at a miss of the entry hash
    // (`interpretWith`): from the tier's first run on this host.
    let tierInstalled = false;
    /** Instructions either interpreter has retired, the wasm tier's runs from translated code
     * among them. */
    const interpretedSoFar = ()=>(interpreter?.retired ?? 0) + wasmRetired
        + (sliceWords === null ? 0 : sliceWords[engine.Slices.INTERPRETED] >>> 0)
        + (tierInstalled && wasmTier !== null ? wasmTier.entered() : 0);
    /** Whether so much was interpreted since code was last fed that more is due. */
    const feedLate = ()=>interpretedSoFar() - cells[FED_AT] >= FEED_MIN_STEPS;
    const noteFed = ()=>{
        cells[FED_AT] = interpretedSoFar();
    };
    const beginSlice = ()=>{
        depth += DEEPER;
        if (depth === sliceCells.length)
        {
            const more = new Float64Array(2 * depth);
            for (let at = 0; at < depth; at++)
            {
                more[at] = sliceCells[at];
            }
            sliceCells = more;
        }
        sliceCells[depth] = now();
    };
    /** Whether the slice under way had the wall time one may have. */
    const sliceOver = ()=>{
        if (sliceCells[depth] === 0)
        {
            // Begun in wasm, which has no clock: from the first look on.
            sliceCells[depth] = now();
        }
        return now() - sliceCells[depth] >= sliceMs;
    };
    /** Counts one interpreted start and notes the address once it is hot.
     * @param {number} address
     */
    const countHot = address=>{
        hotJumps = (hotJumps + 1) % hotEvery;
        if (hotJumps !== 0)
        {
            return;
        }
        const slot = (address >>> 2) & HOT_MASK;
        // Saturating: past 255 a start is as hot as it gets.
        if (hotCounts[slot] < 255)
        {
            hotCounts[slot]++;
        }
        const count = hotCounts[slot];
        // Handed over at the threshold and again at every power of two after
        // it, each time with the count as its heat, so a candidate that keeps
        // running moves up the runtime's queue while it waits.
        if (count >= hotThreshold && (count & (count - 1)) === 0 && hotStarts.still(address))
        {
            noteHotStart(address, count);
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
        if (notedSinceFeed && feedLate())
        {
            translateSoon();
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
                address: page.address < 0 ? page.address >>> 0 : page.address,
                ...inPageAt(page.address < 0 ? page.address >>> 0 : page.address) },
        };
        // A closed page inside RAM, the null range's or one the program closed
        // itself: translated reads that wrap into RAM would read it as zeros,
        // so they test from now on. In a run the null range and all past it are
        // found without (`runWhole`): only a page between is news.
        if (page !== null && page.address >= (spaceRun === null ? 0 : closedBelow)
            && page.address < (spaceRun?.bytes ?? held)
            && !engineHolds(page.address))
        {
            runtime.readsFaulted?.();
        }
        if (faultHandler?.(fault) !== true)
        {
            lastFault = fault;
        }
        else
        {
            // Handled: made again, the access is asked for anew.
            givenUp.what = NaN;
            again.last = -Infinity;
        }
        halted = true;
    };

    /** An access is to be made again, its page back: it retires nothing, so the slice's time is
     * looked at before it goes on, or a sweep over pages put out would hold the thread. */
    let retried = false;
    /** An access flat code left to the interpreter, which made it. @param {number} at */
    const noteStray = at=>runtime.runMissed?.(at);
    /**
     * A fault an interpreter ended with, `access` the page's it is for: that is the page fault
     * Windows raises, with the address its handler commits. True where the access is to be made
     * again: its page was held for another thread's read, or its frame is back.
     *
     * @param {number} vector @param {{ address: number, write: boolean } | null} access
     */
    const raiseFault = (vector, access)=>{
        if (access === null)
        {
            takeFault(vector);
            return false;
        }
        const { write } = access;
        const address = access.address < 0 ? access.address >>> 0 : access.address;
        // Nothing runs there, as on Windows, rather than slides through zeroes.
        if (address < runsFrom && address === eip())
        {
            takeFault(PAGE_FAULT);
            return false;
        }
        runtime.closedReached?.();
        if (reopened(address))
        {
            retried = true;
            return true;
        }
        // Its frame not back yet: the slice ends here and the access is made
        // again once what it waits for came (`frameComing`).
        if (frameLater)
        {
            frameLater = false;
            stopped = true;
            attend();
            return false;
        }
        // The tier's record is one, which a fault met in the wait wrote over.
        access.write = write;
        access.address = address;
        takeFault(PAGE_FAULT, access);
        return false;
    };
    /** An instruction no interpreter runs is answered as a processor answers one it does not know:
     * an invalid-opcode fault the program's own handlers can take. */
    const takeUnknown = ()=>{
        const at = eip();
        import.meta.BOTTLIFY_DIAGNOSTICS !== false && timings && unknown.note(at);
        if (untiered.length < UNTIERED_KEPT)
        {
            untiered.push(`0x${hex(codeByte(at), 2)} (${unknown.nameOf(at)}) at 0x${hex(at)}`);
        }
        takeFault(INVALID_OPCODE);
    };
    /** The interpreter's instructions counted, the block's word with them.
     * @param {number} ran */
    const countTier = ran=>{
        wasmRetired += ran;
        const word = blockView.getUint32(inBlock.counter, true);
        blockView.setUint32(inBlock.counter, (word + ran) >>> 0, true);
    };
    /**
     * What the interpreter stopped for, answered: false where the run is over with it.
     *
     * @param {NonNullable<typeof wasmTier>} tier @param {number} code  a `WasmExit`
     */
    const goesOnAfter = (tier, code)=>{
        switch (code)
        {
            case WasmExit.BUDGET:
                return true;
            case WasmExit.CODE_WRITE:
                invalidate(tier.exitValue(), tier.exitSize(), true);
                return true;
            case WasmExit.TRAP:
                // After the port write.
                raiseTrap(tier.exitValue());
                return false;
            case WasmExit.HALT:
                halted = true;
                return false;
            case WasmExit.FAULT:
                return raiseFault(tier.exitValue(), tier.fault()) && !sliceOver();
            case WasmExit.UNSUPPORTED:
                takeUnknown();
                return false;
            default:
                return false;
        }
    };
    /**
     * A fault translated code left with, before the instruction: a #GP there is for a page the
     * program cannot reach, whose address it does not carry, so the instruction runs once more
     * interpreted, which raises it with the address, or runs it if the page was opened meanwhile.
     *
     * @param {number} vector
     * @returns {number}  the instructions run
     */
    const takeTranslatedFault = vector=>{
        if (vector !== GENERAL_PROTECTION)
        {
            takeFault(vector);
            return 0;
        }
        // Past the top its code was made to know, which may have risen since.
        followTop();
        const at = eip();
        let ran;
        if (wasmTier === null || storesSeen !== undefined || trace)
        {
            ran = interpretJs(at, 1, true, false, false);
        }
        else
        {
            const code = wasmTier.run(1);
            ran = wasmTier.retired();
            countTier(ran);
            goesOnAfter(wasmTier, code);
        }
        if (spaceRun !== null && ran > 0)
        {
            noteStray(at);
        }
        return ran;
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
        shouldStop: ()=>interpreter.trapped.length > 0 || feedDue || isTranslateDue() || hooks.once
            || broughtLate
            || ((long ? interpreter.rflags : interpreter.eflags) & TF) !== 0
            || runtime.entryOf(long ? Number(interpreter.rip) : interpreter.eip, x87Top()) >= 0,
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
            // Keep the path into the park loop or a 32-bit slide through
            // zeroes. A high address can share the park loop's low dword.
            if ((at < parkBase || at > parkBase + 2)
                && (long || codeByte(at) !== 0 || codeByte(at + 1) !== 0))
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
        // One run and no more: an instruction the wasm tier left, and at 32 bits, whose runs
        // are kept compiled, the rest of its run, before the wasm tier goes on.
        once: false,
    };
    /**
     * The interpreter over a whole budget, from `address` until it halts, faults, writes the trap
     * port, whose handler can move eip or stop the machine, or reaches an address the translator
     * has an entry for. Each jump's target is counted for hotness.
     *
     * With `force`, the first instruction runs whatever is there: the host forces one step when a
     * turn would otherwise retire nothing (the wasm interpreter always does).
     * `jumpedIn` says `address` is where a region's untranslated exit went: a
     * jump's target, counted for hotness like one the interpreter took itself.
     * Any other range starts where an earlier one stopped -- mid-block, at the
     * slice's end or at a feed -- and a start counted there became a region
     * entered in the middle of another's block, a different set each run.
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
        if (wasmTier === null || storesSeen !== undefined)
        {
            return interpretJs(address, budget, force, jumpedIn, force && long);
        }
        return interpretWasm(wasmTier, address, budget, jumpedIn);
    };

    /**
     * Only the tracing path needs to capture an instruction address.
     * @param {NonNullable<typeof trace>} active @param {number} at
     */
    const traceStore = (active, at)=>active.runAs('wasm',
        ()=>interpretJs(at, 1, true, false, true));

    /** An untranslated exit whose target has no region runs the tier in place from now on, and
     * goes on at the entry it stops at without coming back here.
     * @param {NonNullable<typeof wasmTier>} tier */
    const installTier = tier=>{
        tierInstalled = true;
        runtime.interpretWith?.(tier.entry(), tier.entered, tier.turnsOf,
            interruptible ? own.interrupt : 0, runsFrom);
    };
    /**
     * The tier stopped for the host: answered, and whether the run goes on with it.
     * @param {NonNullable<typeof wasmTier>} tier @param {number} code  a `WasmExit`
     */
    const tierStopped = (tier, code)=>{
        if (code !== WasmExit.HOT)
        {
            return goesOnAfter(tier, code);
        }
        if (tier.exitValue() !== 0)
        {
            noteHotStart(eip(), tier.exitValue());
            if (corkConfig?.feed === 'slice')
            {
                feedDue = true;
            }
            else
            {
                notedSinceFeed = true;
            }
        }
        return true;
    };

    /**
     * `interpretRange` on the interpreter in wasm.
     *
     * @param {NonNullable<typeof wasmTier>} tier
     * @param {number} address @param {number} budget @param {boolean} jumpedIn
     * @returns {number}
     */
    const interpretWasm = (tier, address, budget, jumpedIn)=>{
        if (!tierInstalled && !translateFirst)
        {
            installTier(tier);
        }
        setEip(address);
        if (jumpedIn)
        {
            countHot(address);
        }
        let retired = 0;
        const worked = runtime.work();
        // The first instruction runs whatever is due: the jump that brought the
        // range here may have made its start hot and the feed due, and a range
        // that retired nothing would be a forced step.
        let first = true;
        while (first || (!isFeedDue() && !isTranslateDue()))
        {
            const left = budget - retired - (runtime.work() - worked >>> 0);
            if (left <= 0)
            {
                break;
            }
            // A candidate is waiting: back after the feed's spacing, to feed it.
            const code = tier.run(first && (feedDue || isTranslateDue()) ? 1
                : notedSinceFeed ? Math.min(left, FEED_MIN_STEPS) : left);
            first = false;
            const ran = tier.retired();
            retired += ran;
            countTier(ran);
            const at = eip();
            if (notedSinceFeed && feedLate())
            {
                translateSoon();
            }
            if (code === WasmExit.HOT || code === WasmExit.ENTRY)
            {
                code === WasmExit.HOT && tierStopped(tier, code);
                if (runtime.entryOf(at, x87Top()) >= 0)
                {
                    break;
                }
                continue;
            }
            if (code === WasmExit.UNSUPPORTED && trace)
            {
                // A store on a page the trace keeps armed.
                retired += traceStore(trace, at);
                if (halted || stopped || trapFlag() || runtime.entryOf(eip(), x87Top()) >= 0)
                {
                    break;
                }
                // The run ended at a jump's target, which the JavaScript interpreter
                // counts when it goes on there: counted here, where the wasm one does.
                if (hooks.jumped === true)
                {
                    noteStart(eip());
                    countHot(eip());
                }
                continue;
            }
            if (!tierStopped(tier, code))
            {
                break;
            }
        }
        return retired;
    };

    /** The thread followed from a host call (`watchThread`). @type {import('./watched-thread.js')
     *     .Watched | null} */
    let watched = null;
    /** @param {import('./watched-thread.js').Watched | null} thread */
    const watchStack = thread=>{
        watched = thread;
        ask(Hosts.WATCHED, thread !== null);
    };
    const registerWords = new Uint32Array(stateBuffer, layout.regs, long ? 32 : 8);
    const onWatchedStack = ()=>{
        const at = registerWords[long ? 8 : 4];
        return watched !== null && at >= watched.stackFrom && at < watched.stackTo;
    };
    /** Whether a general register holds an address of the range. @param {number} from @param {number} to */
    const registerIn = (from, to)=>{
        for (let index = long ? 15 : 7; index >= 0; index--)
        {
            // By words: a whole one is a BigInt, an object at each of sixteen a step.
            const value = !long ? registerWords[index]
                : registerWords[index * 2] + registerWords[index * 2 + 1] * 2 ** 32;
            if (value >= from && value < to)
            {
                return true;
            }
        }
        return false;
    };
    /** A byte of the instruction at eip, by its place in it. @param {number} index */
    const followedByte = index=>{
        const place = placed(eip() + index);
        return holds(place, 1) ? ram[place] : 0;
    };
    /** Another executor may take the thread from here, which follows none (`watchThread`). */
    const losesSight = ()=>{
        const { has } = /** @type {import('./watched-thread.js').Watched} */ (watched);
        watchStack(null);
        has();
    };
    /**
     * An instruction of a thread that is followed, or the end of that: the instructions run, or
     * -1 where it stands where it stood. Thousands a frame, so no address goes by a call.
     *
     * @param {import('./watched-thread.js').Watched} thread
     */
    const stepWatched = thread=>{
        if (thread.left-- <= 0 || movesUnseen(followedByte, long))
        {
            watchStack(null);
            thread.has();
            return 0;
        }
        const tier = /** @type {NonNullable<typeof wasmTier>} */ (wasmTier);
        const before = eip();
        const code = tier.step();
        const ran = tier.retired();
        countTier(ran);
        goesOnAfter(tier, code);
        if (ran === 0 && eip() === before && watched !== null)
        {
            return -1;
        }
        if (watched === thread && registerIn(thread.from, thread.to))
        {
            watchStack(null);
            thread.has();
        }
        return ran;
    };
    /** What `watchStores` has the interpreter's stores go through. @type {any} */
    let storesSeen;
    const openInterpreter = ()=>{
        if (engine.blockState === undefined)
        {
            throw new Error('cpu: the engine has no interpreter in JavaScript, which'
                + ' watched stores run on');
        }
        const options = {
            writeTrace: storesSeen ?? trace,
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
        };
        const state = long ? engine.blockState64(options) : blockState(options);
        // A 32-bit process has only one block of frames. Long mode
        // retries through settle and reopened with the full fault address.
        if (frames && !long)
        {
            state.frameAway = (/** @type {number} */ frame)=>{
                const came = faultIn(frame, true);
                // Brought back inside the instruction, which goes on: a chunk of these took a
                // quarter of a second, no look at the clock among them.
                broughtLate ||= came && sliceOver();
                return came;
            };
        }
        if (!long)
        {
            state.pageHeld = (/** @type {number} */ address)=>{
                const page = pageOf(address);
                if (address >= spaceTop || !isHeld(runtime.pages.get(page), page))
                {
                    return false;
                }
                runtime.closedReached?.();
                return reopened(address);
            };
        }
        return state;
    };
    /** @param {number} address */
    const startInterpreter = address=>{
        if (long)
        {
            interpreter.rip = BigInt(address);
        }
        else
        {
            interpreter.eip = address;
        }
    };

    /**
     * The JavaScript interpreter over a range, or one run with `once`.
     *
     * @param {number} address @param {number} budget @param {boolean} force
     * @param {boolean} jumpedIn @param {boolean} once
     * @returns {number}
     */
    const interpretJs = (address, budget, force, jumpedIn, once)=>{
        const state = interpreter ??= openInterpreter();
        state.syncIn();
        startInterpreter(long && address < 0 ? address >>> 0 : address);
        state.processor = played;
        // A `hlt` on an earlier run left the block's halted flag set; a slice
        // the machine is awake for clears it, as the host's own flag is.
        state.halted = false;
        const before = state.retired;
        const workBefore = state.work;
        lastStart = address;
        /** @type {unknown} */
        let thrown = null;
        try
        {
            hooks.force = force || (long && once);
            hooks.entered = jumpedIn;
            hooks.once = once;
            // Only a trap left by an interrupted range needs the first
            // start checked again. A forced step runs even then.
            hooks.asked = once || state.trapped.length === 0;
            if (long)
            {
                // One, and the tier has the rest: nothing of long mode's is kept from a run to
                // the next here, and each instruction makes garbage.
                engine.interpret64(state, once ? 1 : budget, hooks);
            }
            else
            {
                interpret(state, budget, hooks);
            }
        }
        catch (e){
            const fault = /** @type {{ vector?: number, eip?: number, op?: string }} */ (e);
            if (typeof fault.vector === 'number' || typeof fault.op === 'string')
            {
                startInterpreter(fault.eip ?? lastStart);
            }
            thrown = e;
        }
        if (state.work !== workBefore)
        {
            runtime.addWork(state.work - workBefore);
        }
        return settle(state, state.retired - before, thrown);
    };

    /** Whether TF is set: the thread then runs an instruction at a time (`stepOnce`). */
    const trapFlag = ()=>(blockView.getUint32(inBlock.eflags, true) & TF) !== 0;

    /**
     * One instruction with TF set, and the debug exception after it, at the next: a repeated
     * string instruction is one a round. None comes from an instruction with a fault of its own,
     * which is raised with TF still set; none from a load of SS, whose exception waits for the
     * instruction after it; nor from a call into the host, whose return is the next to step.
     *
     * @param {number} at
     * @returns {number}  the instructions run
     */
    const stepOnce = at=>{
        const crossed = trapCrossings;
        /** @type {boolean} */
        let shadow;
        /** @type {number} */
        let ran;
        if (wasmTier === null || storesSeen !== undefined || trace)
        {
            const state = interpreter ??= openInterpreter();
            state.stepping = true;
            state.shadow = false;
            ran = interpretJs(at, 1, true, false, true);
            state.stepping = false;
            ({ shadow } = state);
        }
        else
        {
            const code = wasmTier.step();
            ran = wasmTier.retired();
            shadow = wasmTier.shadowed();
            countTier(ran);
            goesOnAfter(wasmTier, code);
        }
        if (ran > 0 && !halted && !shadow && trapCrossings === crossed)
        {
            // Away as the exception is taken: a handler that wants another sets it again.
            setEflags(blockView, inBlock, eflagsWord() & ~TF);
            takeFault(DEBUG);
        }
        return ran;
    };

    const runner = trace ? {
        /** @param {number} entry @param {number} budget */
        run(entry, budget){
            const exit = runtime.run(entry, budget);
            if (exit.kind === 'watch')
            {
                const stepped = trace.runAs('translated', ()=>interpretJs(eip(), 1, true,
                    false, true));
                exit.retired += stepped;
                if (!stepped)
                {
                    // A fault already settled by the interpreter needs no forced step.
                    exit.kind = 'budget';
                }
            }
            return exit;
        },
    } : runtime;

    /** `wait` with this thread in no section of the space's frames: any of them may go. @template T
     * @param {() => T} wait @returns {T} */
    const outsideOf = wait=>(section === null ? wait() : section.outside(wait));
    let waitedFor = 0;
    const waitForHeld = ()=>heldPageHandler?.(waitedFor) === true;
    /**
     * A held page waited for outside the section, as its reader may wait for a frame to go out;
     * the access is made again, from nothing found before it. The wait is one function, as a
     * program meets held pages every frame; it reads the address before anything else runs.
     *
     * @param {number} address
     */
    const waitedOut = address=>{
        waitedFor = address;
        return outsideOf(waitForHeld);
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
        // One look: a page another thread holds between two, for the next draw's lend, was
        // the program's own closed one by them. A hold waited out is an access to make
        // again, whatever the flags say by now: it waits the next one out too.
        const found = flags.get(pageOf(address));
        if (!isHeld(found, pageOf(address)))
        {
            return (found & PAGE_INACCESSIBLE) === 0;
        }
        const awaited = -1 - pageOf(address);
        if (isGivenUp(awaited))
        {
            return false;
        }
        if (!goesOn(awaited))
        {
            return giveUp(awaited, `page 0x${address.toString(16)} was held again each time it was`
                + ` let go of, for ${AGAIN_MS} ms`);
        }
        if (heldPageHandler !== null && waitedOut(address))
        {
            return true;
        }
        // Open, or the access faults as any other: a hold its holder does not know is
        // not retried for good.
        return (flags.get(pageOf(address)) & PAGE_INACCESSIBLE) === 0;
    };

    /** Whether a page was brought back past the slice's time: the range ends at its next run. */
    let broughtLate = false;
    /** Whether the last range ended at an access whose page is here only now: it is to be made
     * again, and a step that retired nothing for it is no slice that gets nowhere. */
    let madeAgain = false;
    /** `madeAgain`, once. */
    const isMadeAgain = ()=>{
        const was = madeAgain;
        madeAgain = false;
        return was;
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
                madeAgain = raiseFault(fault.vector, fault.address === undefined ? null
                    : { address: fault.address, write: fault.write === true });
                return retired;
            }
            if (typeof fault.op === 'string')
            {
                takeUnknown();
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

    /** The work the last slice did past the instructions it retired (`runtime.work`). */
    let sliceWork = 0;
    /**
     * What this host learns between its slices of what its code is made by: how the space's run may
     * be read, the code others wrote and what they learned of the program, and how far the memory
     * reaches, which may have grown on another executor. A slice does the same step by step: one
     * function for it cost each slice an object.
     */
    const followProgram = ()=>{
        followRun();
        if (sharedAt >= 0)
        {
            runtime.takeCodeWrites();
        }
        fitRam();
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
     * @param {boolean} [exact]  by the interpreter alone, which ends at the very instruction
     *     asked for: a region looks at its budget where it loops or leaves
     * @returns {number}
     */
    const runSlice = (maxInstructions, exact = false)=>runSlices(maxInstructions, false, exact);
    /**
     * The same, and more of them while the thread may go on (`counted`), nothing is this host's
     * to do and the clock is before `slicesUntil`: what all of them ran.
     * @param {number} maxInstructions @param {boolean} many @param {boolean} [exact]
     */
    const runSlices = (maxInstructions, many, exact = false)=>{
        followPlays();
        if (!exact && mayRunWhole())
        {
            const ran = slicesThere(maxInstructions, many);
            if (ran >= 0)
            {
                return ran;
            }
        }
        sliceCounted(0, false);
        enterSlice();
        hotStarts.next();
        let ran = 0;
        try
        {
            gatherRun();
            followRun();
            ran = runSliceInside(maxInstructions, exact);
            tinyFloats.note(1);
            watched !== null && depth === 0 && sharedAt >= 0 && losesSight();
            return ran;
        }
        catch (e){
            throw toldWhere(e, eip());
        }
        finally
        {
            leaveSlice();
            sliceCounted(ran, true);
            depth < 0 && waitedAt < 0 && readyWhole();
        }
    };
    /** Where others read how this executor does, and whether it may go on with its thread past a
     * slice: none for the process's own. */
    const others = config.counted ?? null;
    /** A run of guest code begun, or ended having retired so much. @param {number} ran
     * @param {boolean} ended */
    const sliceCounted = (ran, ended)=>{
        if (others !== null && depth < 0)
        {
            Atomics.add(others.state, others.epoch, 1);
            ended && Atomics.add(others.state, others.retired, ran);
        }
    };
    let playsSeen = 0;
    /** The processor the kernel has this executor play, one more than its number, 0 its own. */
    const followPlays = ()=>{
        const plays = others === null ? 0 : Atomics.load(others.state, others.plays);
        if (plays !== playsSeen)
        {
            playsSeen = plays;
            played = plays === 0 ? undefined : plays - 1;
            nameProcessor(played ?? layout.processor ?? 0);
        }
    };
    /** `whole_slices` of the module, where slices may be run whole there. */
    /** @type {((asked: number, many: number) => number) | null} */
    let wholeSlices = null;
    /** After a slice here: the next may be whole in wasm, and what changes till then is seen by
     * the words looked at there (`host_first`) or by `mayRunWhole`. */
    const readyWhole = ()=>{
        sliceWords ??= runtime.sliceWords?.() ?? null;
        if (sliceWords === null)
        {
            return;
        }
        if (wholeSlices === null)
        {
            const module = wasmTier?.module();
            if (module?.whole_slices === undefined || !tellSection(module) || !tellCounts())
            {
                return;
            }
            wholeSlices = module.whole_slices;
        }
        foldSlices();
        readySlices();
    };
    /** The module told where others read of this executor: whether it writes it itself. */
    const tellCounts = ()=>{
        const words = /** @type {Int32Array} */ (sliceWords);
        const { Slices } = engine;
        if (others !== null && others.memory !== memory)
        {
            return false;
        }
        words[Slices.EPOCH] = others === null ? 0
            : others.state.byteOffset + 4 * others.epoch;
        words[Slices.RETIRED] = others === null ? 0
            : others.state.byteOffset + 4 * others.retired;
        words[Slices.GO] = others === null ? 0 : others.bell.byteOffset + 4 * others.go;
        return true;
    };
    /** The module told where the section of this space's frames lies: whether it enters it itself.
     * @param {any} module */
    const tellSection = module=>{
        if (section === null)
        {
            module.configureSection(0);
            return true;
        }
        if (framesMemory !== memory || toldAt === 0)
        {
            return false;
        }
        module.configureSection(toldAt);
        return true;
    };
    /** Whether the next slice begins in wasm: what this host keeps in variables says nothing is
     * its own to do first. */
    const mayRunWhole = ()=>{
        ask(Hosts.CLOSED, false);
        if (hosts[0] !== 0 || wholeSlices === null || depth >= 0 || waitedAt >= 0)
        {
            return false;
        }
        const loose = looseOnRun();
        if (runSeen === RUN_AWAY && (loose || executor === 0))
        {
            return false;
        }
        section?.endTurn();
        if (section?.clear() === false)
        {
            return false;
        }
        readyRounds(loose);
        const words = /** @type {Int32Array} */ (sliceWords);
        words[engine.Slices.TIMED] = runtime.readyEnds?.() === true ? 1 : 0;
        return true;
    };
    /**
     * Slices begun in wasm and, where nothing there is the host's, ended there (`whole_slices`):
     * what they ran, the last gone on with here where it is; or -1 where the first is the host's
     * from its begin.
     * @param {number} maxInstructions @param {boolean} many
     */
    const slicesThere = (maxInstructions, many)=>{
        const words = /** @type {Int32Array} */ (sliceWords);
        const { Slices, WholeSlice } = engine;
        frames?.settle();
        lentRecords?.begin() === true && wasmTier?.useRecords(recordsAt = 0);
        slateClean();
        depth += DEEPER;
        sliceCells[depth] = 0;
        section?.byWasm(true);
        const callsThen = runtime.callsWaiting?.() ?? 0;
        const crossings = trapCrossings;
        let inside = true, hosted = true, ran = 0;
        try
        {
            const how = /** @type {NonNullable<typeof wholeSlices>} */ (wholeSlices)(
                maxInstructions, many ? 1 : 0);
            hosted = how === WholeSlice.HOSTS_ON;
            inside = hosted || how === WholeSlice.INSIDE;
            begunSeen = words[Slices.BEGUN];
            if (how === WholeSlice.NOT_BEGUN)
            {
                return -1;
            }
            const all = wholeDone(words);
            if (!hosted)
            {
                return all;
            }
            sliceCells[depth + 1] = eip();
            const pending = words[Slices.PENDING];
            words[Slices.PENDING] = 0;
            foldSlices();
            followRun();
            const before = sliceWork;
            ran = goOnFrom(maxInstructions, pending, crossings);
            sliceWork += before;
            tinyFloats.note(1);
            watched !== null && sharedAt >= 0 && losesSight();
            return all + ran;
        }
        catch (e){
            runtime.callsWaiting?.(callsThen);
            throw toldWhere(e, eip());
        }
        finally
        {
            depth -= DEEPER;
            lentRecords?.end();
            inside ? section?.leave() : section?.byWasm(false);
            if (hosted)
            {
                sliceCounted(ran, true);
                readyWhole();
            }
        }
    };
    /** The slices run whole in wasm by one call counted with this host's: what they retired.
     * @param {Int32Array} words */
    const wholeDone = words=>{
        const { Slices } = engine;
        roundsMade.calls++;
        roundsMade.slices += words[Slices.MADE];
        roundsMade.whole += words[Slices.MADE];
        roundsMade.stretches += words[Slices.STRETCHED];
        sliceWork = words[Slices.WORKED] >>> 0;
        runtime.roundsOver?.();
        if (notedSinceFeed && feedLate())
        {
            translateSoon();
        }
        fold();
        words[Slices.TINY] !== 0 && tinyFloats.note(words[Slices.TINY]);
        if (hotDecay > 0 && words[Slices.RAN] >>> 0 >= readLooked)
        {
            // Where little is interpreted nothing else has the host look, and the count would wrap.
            foldSlices();
            decayHot();
            words[Slices.COOL] = hotDecay - hotSince;
        }
        return words[Slices.RAN_ALL] >>> 0;
    };
    /** This thread in the section of the frames, and a slice deeper. */
    const enterSlice = ()=>{
        // Between slices this thread holds no frame's delta: what waited on it is done.
        section?.endTurn();
        frames?.settle();
        // What it asks of the run is asked inside the section: a run left is left once no section
        // entered before that look is open, so no code made for it runs after.
        section?.enter();
        if (depth < 0 && lentRecords?.begin())
        {
            wasmTier?.useRecords(recordsAt = 0);
        }
        beginSlice();
    };
    const leaveSlice = ()=>{
        depth -= DEEPER;
        depth < 0 && lentRecords?.end();
        section?.leave();
    };
    /** How many calls waited in wasm as the slices were opened, -1 while none are. */
    let waitedAt = -1;
    /**
     * From here to `closeSlices` slices may be run by a loop of Rust's own, by the module's
     * `run_slice`, and its threads changed by `switch_to` (roadmap/wasm-to-wasm.md): false where
     * they may not now, and nothing was opened. What a slice here asks of the process's memory and
     * of its other executors is asked once, and the words that say it changed are watched there.
     */
    const openSlices = ()=>{
        if (depth >= 0 || waitedAt >= 0 || !roundsReady())
        {
            return false;
        }
        sliceWords ??= runtime.sliceWords?.() ?? null;
        if (sliceWords === null)
        {
            return false;
        }
        enterSlice();
        try
        {
            gatherRun();
            followProgram();
            hotDecay > 0 && decayHot();
            waitedAt = runtime.callsWaiting?.() ?? 0;
            sliceCells[depth + 1] = eip();
            if (readySlices())
            {
                return true;
            }
        }
        catch (e){
            closeSlices();
            throw toldWhere(e, eip());
        }
        closeSlices();
        return false;
    };
    /** The slice `run_slice` left to the host, gone on with from where it stands: what ran of it in
     * all. @param {number} asked  as it was asked there */
    const goOnSlice = asked=>{
        const words = /** @type {Int32Array} */ (sliceWords);
        const pending = words[engine.Slices.PENDING];
        words[engine.Slices.PENDING] = 0;
        foldSlices();
        sliceBegan();
        pending === 0 && hotStarts.next();
        followRun();
        sliceCells[depth + 1] = eip();
        const ran = pending === 0 ? runSliceInside(asked, false)
            : goOnFrom(asked, pending, trapCrossings);
        readySlices();
        return ran;
    };
    const closeSlices = ()=>{
        if (waitedAt < 0)
        {
            leaveSlice();
            return;
        }
        foldSlices();
        ask(Hosts.CLOSED, true);
        runtime.callsWaiting?.(waitedAt);
        waitedAt = -1;
        // Of all the slices since they were opened, the thread's that is here now.
        tinyFloats.note(1);
        leaveSlice();
    };
    /**
     * A slice under way: of its budget what is left, and what ran; the work word as it was last
     * read; what it spent on the interpreter, the instructions, the time and those a region's
     * misses had the tier run in place, and on forming; whether eip is a jump's target, the last
     * region having left through an untranslated exit; and whether an ask the handler put off
     * waits for the guest's next back edge. One each depth of calls into the host, used again.
     */
    // cold: once a depth of calls
    const newSlice = ()=>({ left: 0, ran: 0, work: 0, interpreted: 0, interpretMs: 0, tiered: 0,
        formMs: 0, jumped: false, putOff: false, pending: 0 });
    /** @typedef {ReturnType<typeof newSlice>} Slice */
    /** @type {Slice[]} */
    const slicesUnderWay = [];
    /** The rounds of every slice: the stretches interpreted by those made in wasm, and the host's
     * own, by why it was asked; how often wasm was called for them, for how many slices whole,
     * from the begin to the end, and how many the host began itself. */
    const roundsMade = { slices: 0, whole: 0, begun: 0, calls: 0, stretches: 0, host: 0 };
    /** @type {Record<string, number>} */
    const roundsAsked = {};
    /** @param {string} why */
    const noteAsked = why=>{
        roundsAsked[why] = (roundsAsked[why] ?? 0) + 1;
    };
    /** @param {number} at */
    const sliceOf = at=>(slicesUnderWay[at] ??= newSlice());

    /**
     * What a region left for, answered: whether the slice ends at it.
     * @param {Slice} one @param {import('../engine.js').ExitRecord} exit
     * @param {number} at  where it was entered
     */
    const regionLeft = (one, exit, at)=>{
        one.jumped = exit.kind === 'untranslated';
        one.left -= exit.retired;
        one.ran += exit.retired;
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
                return true;
            }
            if (code === WasmExit.FAULT)
            {
                raiseFault(wasmTier.exitValue(), wasmTier.fault());
                one.left--;
                retried = true;
                return false;
            }
            if (code === WasmExit.HOT && wasmTier.exitValue() !== 0)
            {
                noteHotStart(eip(), wasmTier.exitValue());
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
            if (notedSinceFeed && feedLate())
            {
                translateSoon();
            }
        }
        if (exit.kind === 'halt')
        {
            halted = true;
            return true;
        }
        if (exit.kind === 'fault')
        {
            one.ran += takeTranslatedFault(exit.vector);
            one.left--;
            retried = true;
            return false;
        }
        if (exit.kind === 'trap')
        {
            // A port write the region could not answer itself (x87
            // held in its locals, or no trap import): it left past the
            // write, and the handler runs here with the value it wrote.
            raiseTrap(reg32[0]);
            return false;
        }
        if (exit.kind === 'budget')
        {
            if (one.left > 0 && interrupted())
            {
                // Left at a back edge for the word, not the budget:
                // answered above, and the slice goes on.
                return false;
            }
            return true;
        }
        if (exit.retired === 0 && eip() === at)
        {
            // The region at this (address, top) ran nothing -- it is
            // compiled for another top, or leaves at its own entry.
            // Force one interpreted instruction so the turn moves
            // rather than spinning on the same entry. The registers
            // are read before it, as the region found them.
            forcedRegisters.set(reg32);
            // On to the next entry: such a leave comes a thousand times a second.
            const forced = interpretRange(at, one.left, true);
            runtime.forcedStep(at, x87Top(), exit.kind, readForcedRegisters,
                exit.vector);
            if (exit.kind === 'untranslated' && exit.vector === LEFT_HELD
                && (runtime.pastRun?.() || runSeen === RUN_AWAY))
            {
                // Its window of accesses lies on such a page, or on code just written.
                noteStray(at);
            }
            if (translateFirst)
            {
                runtime.refusedFirst(at, forced, `its region left there: ${exit.kind}`);
            }
            one.left -= forced;
            one.ran += forced;
            // A page it met is here now (`madeAgain`): a turn ended at each had a
            // thread whose memory is out run eight instructions a turn.
            if (forced === 0 && eip() === at && !(retried = isMadeAgain()))
            {
                return true;
            }
        }
        return false;
    };

    /**
     * The interpreter stopped, or had its share: whether the slice ends here.
     * @param {Slice} one @param {number} at  where it began @param {number} stepped
     */
    const stretchOver = (one, at, stepped)=>{
        // A slice stopped (an access waiting for its frame) is not forced on.
        if (stepped === 0 && eip() === at && !stopped)
        {
            // A budget of zero, or a first instruction that retired
            // nothing: forced on rather than spun on.
            const forced = interpretRange(at, one.left, true);
            runtime.forcedStep(at, x87Top(), 'interpreter retired nothing');
            one.left -= forced;
            one.ran += forced;
            if (forced === 0 && eip() === at && !isMadeAgain())
            {
                return true;
            }
        }
        if (sliceOver())
        {
            return true;
        }
        return false;
    };

    /** What ran of code no runtime translates, which lies in no block of code of theirs, and where
     * it was met last. Interpreted for as long as the program runs: told of once it is no few. */
    const untranslatable = { ran: 0, at: 0, told: false };
    /** @param {number} at */
    const inNoBlock = at=>long && at - codeBase >= 2 ** 32 || at < codeBase
        && !(lowLayout !== null && at < 2 ** 32);
    const noteUntranslatable = (/** @type {number} */ at, /** @type {number} */ ran)=>{
        untranslatable.ran += ran;
        untranslatable.at = at;
        if (!untranslatable.told && untranslatable.ran >= TOLD_UNTRANSLATABLE)
        {
            untranslatable.told = true;
            config.onDeparture?.(`code at 0x${at.toString(16)} lies in no block of code that is`
                + ' translated: it is interpreted for good, slowly');
        }
    };
    /** A stretch interpreted: whether the slice ends at it.
     * @param {Slice} one @param {number} at @param {boolean} exact */
    const stretchHere = (one, at, exact)=>{
        const interpretAt = clock();
        const stepped = interpretRange(at, Math.min(one.left, INTERPRET_CHUNK), exact,
            one.jumped);
        one.interpretMs += clock() - interpretAt;
        one.interpreted += stepped;
        inNoBlock(at) && noteUntranslatable(at, stepped);
        runtime.interpretedAt?.(at, stepped);
        one.jumped = false;
        one.left -= stepped;
        one.ran += stepped;
        return stretchOver(one, at, stepped);
    };

    /** One round of a slice, every case of it: whether the slice ends at it. The reference of the
     * rounds in wasm, which leave it those they do not know.
     * @param {Slice} one @param {boolean} exact */
    const roundHere = (one, exact)=>{
        roundsMade.host++;
        // What ran as part of an instruction, a long copy, is of the turn's budget too.
        const workNow = runtime.work();
        if (workNow !== one.work)
        {
            const units = workNow - one.work >>> 0;
            one.work = workNow;
            sliceWork += units;
            one.left -= units;
            if (one.left <= 0)
            {
                return true;
            }
        }
        if (broughtLate || retried && sliceOver())
        {
            return true;
        }
        retried = false;
        if (!one.putOff && interrupted())
        {
            // Cleared before it is answered: a store after the answer
            // looked is the next one's.
            controls?.store(0, 0);
            interrupts++;
            if (interruptHandler?.() === false)
            {
                // Not answered here (the thread is inside a routine whose
                // lock the answer may wait for): stored again, so the
                // guest leaves at its next back edge and is asked again.
                controls?.store(0, 0x7fffffff);
                one.putOff = true;
            }
            return false;
        }
        one.putOff = false;
        if (isTranslateDue())
        {
            // Form what the interpreter noted and carry on with the rest
            // of the budget: the slice's count is unchanged, so a loader
            // that never presents a frame still translates.
            ask(Hosts.TRANSLATE, false);
            notedSinceFeed = false;
            noteFed();
            const formAt = clock();
            formPending();
            one.formMs += clock() - formAt;
        }
        if (watched !== null && !trapFlag() && onWatchedStack())
        {
            const once = stepWatched(watched);
            one.jumped = false;
            if (once < 0)
            {
                return true;
            }
            one.left -= once;
            one.ran += once;
            return false;
        }
        const at = eip();
        if (trapFlag())
        {
            const once = stepOnce(at);
            one.left -= once;
            one.ran += once;
            one.jumped = false;
            if (once === 0 && eip() === at)
            {
                return true;
            }
            return false;
        }
        const astray = stackLeft() === 1;
        const entry = exact ? -1 : runtime.entryOf(at, x87Top());
        if (entry >= 0 && astray)
        {
            const forced = interpretRange(at, one.left, true);
            espAstray += forced;
            one.left -= forced;
            one.ran += forced;
            one.jumped = false;
            if (forced === 0 && eip() === at && !(retried = isMadeAgain()))
            {
                return true;
            }
            return false;
        }
        if (entry >= 0)
        {
            // With `timings`: what the tier ran in place of the run's misses,
            // shared among the starts it noted (`interpretedAt`).
            const tierWatched = timings && tierInstalled && wasmTier !== null;
            const tierBefore = tierWatched ? wasmTier?.entered() ?? 0 : 0;
            const startsBefore = tierWatched ? wasmTier?.startIndex() ?? 0 : 0;
            const exit = runner.run(entry, one.left);
            if (tierWatched)
            {
                const inTier = ((wasmTier?.entered() ?? 0) - tierBefore) >>> 0;
                one.tiered += inTier;
                const noted = Math.min(256,
                    ((wasmTier?.startIndex() ?? 0) - startsBefore) >>> 0);
                const share = noted > 0 ? Math.round(inTier / noted) : 0;
                for (let i = share > 0 ? 1 : noted + 1; i <= noted; i++)
                {
                    runtime.interpretedAt?.(starts[(startsBefore + noted - i) & 255], share);
                }
            }
            return regionLeft(one, exit, at);
        }
        if (translateFirst && !exact)
        {
            if (runtime.translateAt(at, x87Top()) >= 0)
            {
                return false;
            }
            const refused = interpretRange(at, 1, true);
            runtime.refusedFirst(at, refused);
            one.interpreted += refused;
            one.left -= refused;
            one.ran += refused;
            one.jumped = false;
            if (refused === 0 && eip() === at || sliceOver())
            {
                return true;
            }
            return false;
        }
        return stretchHere(one, at, exact);
    };

    /** The words the rounds in wasm tell in, once the tier is there and has them. */
    /** @type {Int32Array | null} */
    let roundWords = null;
    /** Whether the rounds can be made in wasm: the tier is brought for the first slice asked. */
    const roundsReady = ()=>{
        if (roundWords === null && wasmTier !== null && !tierInstalled)
        {
            installTier(wasmTier);
            roundWords = runtime.roundWords?.() ?? null;
        }
        return roundWords !== null;
    };
    /** The host ran, whatever it did: the rounds ask it before the next one. */
    const attend = ()=>{
        if (roundWords !== null)
        {
            roundWords[engine.Rounds.HOSTED] = 1;
        }
    };

    /** What the rounds in wasm go by, as it is now. @param {boolean} loose  `looseOnRun` */
    const readyRounds = loose=>{
        // Where a candidate waits, back after the feed's spacing, to feed it.
        /** @type {NonNullable<typeof runtime.readyRounds>} */ (runtime.readyRounds)(loose,
            notedSinceFeed ? FEED_MIN_STEPS : INTERPRET_CHUNK, timings ? 1 : STRETCHES,
            notedSinceFeed, notedSinceFeed
                ? Math.max(0, FEED_MIN_STEPS - interpretedSoFar() + cells[FED_AT]) : 0);
    };

    /**
     * Rounds of a slice made in wasm (`run_slice.rs`), up to one the host answers for or makes:
     * whether the slice ends at it.
     * @param {Slice} one
     */
    const roundsThere = one=>{
        const loose = looseOnRun();
        if (one.pending === 0 && loose && runSeen === RUN_AWAY && !stackHeld())
        {
            return roundHere(one, false);
        }
        const { Round, Rounds } = engine;
        const words = /** @type {Int32Array} */ (roundWords);
        const tier = /** @type {NonNullable<typeof wasmTier>} */ (wasmTier);
        const tierBefore = timings ? tier.entered() : 0;
        const pending = one.pending;
        one.pending = 0;
        pending === 0 && readyRounds(loose);
        const why = pending !== 0 ? pending - 1
            : /** @type {NonNullable<typeof runtime.rounds>} */ (runtime.rounds)(one.left,
                one.jumped, one.work, one.putOff);
        pending !== 0 && runtime.roundsOver?.();
        roundsMade.calls++;
        roundsMade.stretches += (timings ? 1 : STRETCHES) - words[Rounds.STRETCHES];
        const stepped = words[Rounds.INTERPRETED];
        one.left = words[Rounds.LEFT];
        one.ran += words[Rounds.RAN] >>> 0;
        one.work = words[Rounds.WORK];
        one.jumped = words[Rounds.JUMPED] !== 0;
        one.putOff = words[Rounds.PUT_OFF] !== 0;
        one.interpreted += stepped;
        sliceWork += words[Rounds.UNITS] >>> 0;
        wasmRetired += stepped;
        // They go on in the block the program's code lies in alone.
        const at = (words[Rounds.AT] >>> 0) + (own.codeBase ?? 0);
        if (timings)
        {
            one.tiered += (tier.entered() - tierBefore) >>> 0;
            stepped > 0 && runtime.interpretedAt?.(at, stepped);
        }
        if (notedSinceFeed && feedLate())
        {
            translateSoon();
        }
        switch (why)
        {
            case Round.SPENT:
                return true;
            case Round.ENDED:
                runtime.roundEnded?.();
                return true;
            case Round.LEFT:
            {
                // Counted there, and here as every region's leaving is.
                one.left += words[Rounds.LAST];
                one.ran -= words[Rounds.LAST] >>> 0;
                const exit = /** @type {any} */ (runtime.roundLeft)();
                noteAsked(exit.kind);
                return regionLeft(one, exit, at);
            }
            case Round.STOPPED:
            {
                const last = words[Rounds.LAST], code = words[Rounds.ANSWER];
                noteAsked('interpreter');
                const on = tierStopped(tier, code);
                if (code === WasmExit.HOT && last === 0)
                {
                    // The jump that came there made it so: run on from it all the same.
                    notedSinceFeed && feedLate() && translateSoon();
                    return stretchHere(one, at, false);
                }
                return !on && stretchOver(one, at, last);
            }
            case Round.LOOK:
                noteAsked('clock');
                return sliceOver();
            default:
                noteAsked(engine.HOST_ROUNDS[words[Rounds.ANSWER]]);
                return roundHere(one, false);
        }
    };

    /** What a slice begins without, left by the one before. */
    const slateClean = ()=>{
        stopped = false;
        coming = null;
        feedDue = false;
        // A slice is the clock's tick: `hlt` holds a processor until its next
        // interrupt, and this host has no timer, so being asked to run is the
        // tick -- the guest goes on at the instruction after the `hlt`, and a
        // halt ends a slice, never the machine. A fault's halt ends the same
        // way: the layer has read the record and decided where to run.
        halted = false;
        // Each slice's first rdtsc reads the clocks (`readTsc`).
        tscLooks = 0;
        retried = false;
        madeAgain = false;
        broughtLate = false;
    };
    let begunSeen = 0;
    /** Before anything of the host's that is a slice's: one begun in wasm begins here too. */
    const sliceBegan = ()=>{
        if (sliceWords === null)
        {
            return;
        }
        sliceWords[engine.Slices.CALLED] = 1;
        if (sliceWords[engine.Slices.BEGUN] !== begunSeen)
        {
            begunSeen = sliceWords[engine.Slices.BEGUN];
            slateClean();
        }
    };
    /** What whole slices ran in wasm since it was read, counted as the host's are. */
    const foldSlices = ()=>{
        const words = /** @type {Int32Array} */ (sliceWords);
        const { Slices } = engine;
        noteRan(words[Slices.RAN], words[Slices.INTERPRETED]);
        wasmRetired += words[Slices.INTERPRETED] >>> 0;
        words[Slices.RAN] = words[Slices.INTERPRETED] = 0;
        fold();
    };
    /** Whether slices may begin in wasm from here, and what they go by where they may. */
    const readySlices = ()=>{
        const words = /** @type {Int32Array} */ (sliceWords);
        const { Slices } = engine;
        const loose = looseOnRun();
        ask(Hosts.CLOSED, false);
        const host = hosts[0] !== 0 || loose && runSeen === RUN_AWAY;
        ask(Hosts.CLOSED, host);
        words[Slices.PENDING] = 0;
        words[Slices.PAGES] = memory.buffer.byteLength / 65536;
        words[Slices.COOL] = hotDecay > 0
            ? Math.min(hotDecay - hotSince, 2 ** 31 - 1) : 2 ** 31 - 1;
        words[Slices.STRETCHES] = STRETCHES;
        words[Slices.BY_RAN] = warmCode ? 0 : 1;
        watchWord(0, runWord === null ? 0 : runWord.byteOffset, runSeen);
        watchWord(1, topWord === null ? 0 : topWord.byteOffset, topSeen);
        const places = runtime.codeWaitsAt ?? null;
        watchWord(2, places === null ? 0 : places[0], runtime.switchesTaken?.() ?? 0);
        watchWord(3, places === null ? 0 : places[1], 0);
        watchWord(4, others === null ? 0
            : others.state.byteOffset + 4 * others.plays, playsSeen);
        host || readyRounds(loose);
        return !host;
    };
    /** A word others write is the host's to follow once it reads otherwise.
     * @param {number} k @param {number} at  0 for none @param {number} seen */
    const watchWord = (k, at, seen)=>{
        const words = /** @type {Int32Array} */ (sliceWords);
        const from = engine.Slices.WATCHED + 2 * k;
        words[from] = at;
        words[from + 1] = seen;
    };
    /** From here the slice is timed, where somebody looks. @param {boolean} paced */
    const beginPace = paced=>{
        // Guest code a host call runs: that call's own time stops meanwhile.
        paces && trapDepth > 0 && hostEnds();
        paces = paced;
        if (paced)
        {
            readHost();
            sliceCells[depth + PACED_AT] = HOST_MS[0];
            sliceCells[depth + HOST_BEFORE] = hostTime[CALLS_MS];
        }
    };
    /** A slice's count of itself, from nothing. @param {number} left @param {number} pending */
    const freshSlice = (left, pending)=>{
        const one = sliceOf(depth / DEEPER);
        one.left = left;
        one.ran = 0;
        one.work = runtime.work();
        one.interpreted = one.interpretMs = one.tiered = one.formMs = 0;
        one.jumped = one.putOff = false;
        one.pending = pending;
        sliceWork = 0;
        return one;
    };
    /** A slice from its begin: what ran of it.
     * @param {number} maxInstructions @param {boolean} exact  as `runSlice` has them */
    const runSliceInside = (maxInstructions, exact)=>{
        roundsMade.begun++;
        const crossings = trapCrossings;
        const paced = runtime.slicePaced?.() === true;
        beginPace(paced);
        if (sharedAt >= 0)
        {
            // What the process's other executors wrote over code meanwhile.
            runtime.takeCodeWrites();
        }
        // The memory may have grown on another executor since the last slice.
        fitRam();
        slateClean();
        if (asks(Hosts.START))
        {
            // Through the frame table, as every host read: the vector's frame need not
            // lie at its own place in the RAM.
            const vector = placed(entryVector);
            setEip(!holds(vector, long ? 8 : 4) ? 0
                : long ? Number(ramData.getBigUint64(vector, true))
                    : ramData.getUint32(vector, true));
        }
        if (hotDecay > 0)
        {
            decayHot();
        }
        const one = freshSlice(maxInstructions, 0);
        sliceCells[depth + 1] = eip();
        // The rounds are the host's own where an instruction at a time is looked at.
        const stepwise = exact || trace !== undefined || translateFirst || storesSeen !== undefined
            || !roundsReady();
        return sliceGoes(one, stepwise, exact, paced, crossings);
    };
    /** A slice begun in wasm, from what it stands at for this host: what ran of all of it. What a
     * begin asks is asked at the next.
     * @param {number} asked @param {number} pending  what stopped its rounds, and one; or 0
     * @param {number} crossings  the calls of the host before it */
    const goOnFrom = (asked, pending, crossings)=>{
        const paced = /** @type {Int32Array} */ (sliceWords)[engine.Slices.TIMED] !== 0;
        beginPace(paced);
        fitRam();
        return sliceGoes(freshSlice(asked, pending), false, false, paced, crossings);
    };
    /**
     * The rounds of a slice to its end, and it counted: what ran of it.
     * @param {Slice} one @param {boolean} stepwise  the rounds are the host's
     * @param {boolean} exact @param {boolean} paced @param {number} crossings
     */
    const sliceGoes = (one, stepwise, exact, paced, crossings)=>{
        roundsMade.slices++;
        const sliceAt = clock();
        const tierAt = paced ? wasmTier?.entered() ?? 0 : 0;
        while (one.pending !== 0
            || one.left > 0 && !isHalted() && !isStopped() && !isFeedDue())
        {
            const here = one.pending === 0 && (stepwise || watched !== null || isTranslateDue()
                || broughtLate || retried);
            if (here ? roundHere(one, exact) : roundsThere(one))
            {
                break;
            }
        }
        sliceWork += runtime.work() - one.work >>> 0;
        fold();
        const traps = trapCrossings - crossings;
        sliceEnds?.full() && runtime.readyEnds?.();
        sliceEnds?.note(sliceCells[depth + 1], eip(), one.ran, traps, halted);
        // Only a slow slice needs a description.
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && timings && clock() - sliceAt >= STALL_MS)
        {
            runtime.noteStall?.(`slice i${one.interpreted}/${Math.round(one.interpretMs)}ms`
                + ` f${Math.round(one.formMs)}ms t${one.ran - one.interpreted}`
                + ` h${traps}`,
            sliceAt, STALL_MS);
        }
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && timings)
        {
            runtime.noteSlice?.(sliceAt, clock(), one.interpreted + one.tiered, one.ran,
                sliceCells[depth + 1]);
        }
        if (paced)
        {
            readHost();
            sliceTook[0] = HOST_MS[0] - sliceCells[depth + PACED_AT];
            sliceTook[1] = hostTime[CALLS_MS] - sliceCells[depth + HOST_BEFORE];
            runtime.notePace?.(sliceTook, one.ran, one.interpreted
                + ((wasmTier?.entered() ?? 0) - tierAt >>> 0), traps,
            trapDepth > 0);
            trapDepth > 0 && hostBegins();
        }
        noteRan(one.ran, one.interpreted);
        return one.ran;
    };

    /** Takes the exact-quadword marks (`x87Exact`) off registers the host wrote. @param {number} mask */
    const dropExact = mask=>{
        if (layout.x87Exact !== undefined && layout.x87Exact >= 0)
        {
            block[inBlock.x87Exact] &= ~mask;
        }
    };

    /** ST(0) for a result, and whether the place was taken: a stack overflow. */
    const pushed = ()=>{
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
        dropExact(1 << top);
        return { at: x87At(top), occupied };
    };
    /**
     * The register at `at` made quiet where it holds a signalling NaN: an x87 has none, as it
     * quiets what it loads, and translated code stores what lies there as it is.
     * @param {number} at
     */
    const quieted = at=>{
        const value = blockView.getFloat64(at, true);
        Number.isNaN(value) && blockView.setUint8(at + 6, blockView.getUint8(at + 6) | 8);
    };
    const fpu = {
        /** @param {number} value */
        setResult(value){
            const { at, occupied } = pushed();
            blockView.setFloat64(at, occupied ? -Infinity : value, true);
            Number.isNaN(value) && quieted(at);
        },
        /** The same by the double's two words, a NaN's bits kept. @param {number} low @param {number} high */
        setWords(low, high){
            const { at, occupied } = pushed();
            blockView.setUint32(at, occupied ? 0 : low, true);
            blockView.setUint32(at + 4, occupied ? 0xfff00000 : high, true);
            (high & 0x7ff00000) === 0x7ff00000 && quieted(at);
        },
        /** ST(index)'s two words. @param {number} index @returns {[number, number]} */
        getWords(index){
            const at = x87At(block[inBlock.x87Top] + index);
            return [blockView.getUint32(at, true), blockView.getUint32(at + 4, true)];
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

    /**
     * A producer of a complete range can fill each frame where it lies.
     * An engine reservation must still be skipped by the normal store path.
     * @param {Parameters<import('../../../system/port.js').WriteInto>[2]} make
     * @param {number} offset @param {number} size @param {number} at
     */
    const makePiece = (make, offset, size, at)=>{
        reach(at + size);
        if (acrossEngine(at, size))
        {
            writeMade(copyAround, at, size, (part, index)=>make(part, offset + index));
            return;
        }
        make(ram.subarray(at, at + size), offset);
    };
    /** @type {typeof makePiece} */
    const editRam = (make, offset, size, at)=>make(ram.subarray(at, at + size), offset);
    /** @type {typeof makePiece} */
    const editPiece = (make, offset, size, at)=>outsideEngine(at, size, editRam, make, offset);
    /** @type {import('../../../system/port.js').WriteInto} */
    const writePhysicalInto = (at, length, make, preserve)=>{
        if (!length)
        {
            return;
        }
        const address = hostAt(at);
        if (mapped)
        {
            writesBacked(address, length);
        }
        countWrite(length);
        try
        {
            framePieces(address, length, preserve ? editPiece : makePiece, make);
        }
        finally
        {
            // A producer can throw after writing a prefix of any piece.
            invalidate(address, length);
        }
    };

    /**
     * @param {number} at @param {Uint8Array} bytes
     * @param {number} [from] @param {number} [length]  checked by the port
     */
    const writeBlock = (at, bytes, from = 0, length = bytes.length - from)=>{
        const address = hostAt(at);
        if (mapped)
        {
            writesBacked(address, length);
        }
        countWrite(length);
        framePieces(address, length, copyPiece, bytes, from);
        invalidate(address, length);
    };

    /**
     * memmove inside the guest's memory: pieces that lie in one frame at both ends,
     * the last first where the bytes move up onto themselves.
     *
     * @param {number} to @param {number} from @param {number} length  checked by the caller
     */
    const moveData = (to, from, length)=>{
        const target = hostAt(to);
        const source = hostAt(from);
        if (mapped)
        {
            writesBacked(target, length);
        }
        countWrite(length);
        const up = target > source && target < source + length;
        for (let done = 0; done < length;)
        {
            const left = length - done;
            // How far each end is from its frame's edge, on the side still to go.
            const size = mmuWord < 0 ? left : up
                ? Math.min(left, (target + left - 1) % 0x10000 + 1,
                    (source + left - 1) % 0x10000 + 1)
                : Math.min(left, 0x10000 - (target + done) % 0x10000,
                    0x10000 - (source + done) % 0x10000);
            const offset = up ? left - size : done;
            const at = placedWith(target + offset, source + offset);
            const bytes = placed(source + offset);
            reach(at + size);
            if (!holds(bytes, size) || acrossEngine(at, size))
            {
                copyPiece(padded(bytes, size), 0, size, at);
            }
            else
            {
                shift(at, bytes, size);
            }
            done += size;
        }
        invalidate(target, length);
    };

    /** @type {Record<string, any>} */
    const host = {
        /** The translator's runtime, for the layer's sampler and diagnostics. */
        cork: ()=>runtime,
        formPending,
        /** Whether a turn of the event loop may bring what the translator waits for. */
        awaits: ()=>runtime.awaitsTurn?.() !== false,
        /** The memory's bytes past the guest's RAM: the engine's, every executor's. */
        engineBytes: ()=>engineBytes,
        /** What the translator was given to hold its modules in, if anything. */
        cacheBytes: ()=>cacheBytes ?? null,
        // Compiled for the peer where it is not yet, under a millisecond: the peer then has
        // no text of it to load. It still makes its instance over its own stack and registers.
        compiledInterpreter: ()=>wasmTier?.compiled?.(true) ?? null,
        /** @param {import('../engine.js').WasmInterpreterModule} seed */
        reuseInterpreter: seed=>wasmTier?.reuse?.(seed) === true,
        /** What was run since the last asking, and where most of its time went. */
        paceOver: ()=>runtime.paceOver?.() ?? null,
        /** What the translator and its host count, nothing they hold walked. */
        corkFigures: ()=>({
            ...(runtime.figures ?? runtime.diagnostics)(),
            // Whether its memory lies in one run (`flatSpace`), and why not where it was asked.
            oneRun: spaceRun !== null,
            noRunFor,
            stacksNamed: { ...stacksNamed },
            // Whether it runs in the run's one memory, its frames from the run's account.
            inRunMemory: spaced,
            // What the JavaScript interpreter retired, a hundred times slower than the tier.
            interpretedByScript: interpreter?.retired ?? 0,
            // And by either interpreter, the tier in wasm's runs from translated code included.
            interpreted: interpretedSoFar(),
            // Of them read anew, the tier having no record of the instruction.
            instructionsRead: wasmTier?.instructionsRead?.(),
            lentRecords: lentRecords?.counts,
            // Of them, those of code nothing translates, whatever it runs.
            untranslatable: { ran: untranslatable.ran, at: untranslatable.at },
            ...untiered.length === 0 ? {} : { untiered: [...untiered] },
        }),
        /** The translator's whole report: its regions, the store and every frame walked. */
        corkDiagnostics(){
            return {
                ...this.corkFigures(),
                ...runtime.diagnostics(frames?.kindOf),
                frameBacking: frames ? { ...frames.figures(), callers: callerTotals() }
                    : undefined,
                // Entries that read a page not their frame's, or one paged out: none in a sound
                // table.
                frameAudit: frames?.audit(),
                // How its frames lie to their homes there, and when and why its code left it.
                ...spaceRun === null ? {} : { runHomes: homesNow(), runLeft },
                translationMemory: translationMemory(),
                // cold: for a report
                rounds: { ...roundsMade, asked: { ...roundsAsked } },
                tinyFloats: tinyFloats.figures(),
                // cold: for a report
                codeRoom: { room: runtime.codeRoom?.(), used: compiledBytes.used(),
                    wanted: compiledBytes.wanted(), heldBack: hotStarts.heldBack() },
            };
        },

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
        /** A piece of what the last run translated (`keepKnown`), to be translated before it is
         * asked for: whether another follows. @param {Uint8Array} body @returns {boolean} */
        knownCode: body=>runtime.knownCode?.begin(body) === true,
        /**
         * What the translator took of the tab's memory given back, as the
         * process or the executor goes (its modules go with it, unlet).
         */
        release(){
            knownLater?.end();
            runtime.releaseModules?.();
            const bytes = translationCharge.held();
            if (bytes > 0)
            {
                translationCharge.give(bytes);
            }
            compiledBytes.end();
        },
        stop(){
            sliceBegan();
            stopped = true;
            attend();
            // Where the others interrupt this one, the stop takes the same
            // road: the slice ends at its next back edge, not at its next
            // region's end.
            if (interruptible)
            {
                controls?.store(0, 0x7fffffff);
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
            controls?.store(0, 0x7fffffff);
        },
        /**
         * `work` holding the word translated code holds around a locked access no atomic spans
         * (`layout.lockWord`): one step beside every other such access of the process's. The
         * bytes it touches are there and writable already, or it would hold the word waiting.
         *
         * @template T @param {() => T} work @returns {T}
         */
        lockHeld(work){
            if (controls === null)
            {
                return work();
            }
            while (controls.cmpxchg(LOCK_WORD, 0, 1) !== 0)
            {
                // Another executor's few instructions.
            }
            try
            {
                return work();
            }
            finally
            {
                controls.store(LOCK_WORD, 0);
            }
        },
        /** The slices the word interrupted. */
        interrupts: ()=>interrupts,
        /** What this space's frames wait for threads by, for a gate. */
        framesQuiet: ()=>section?.quiet ?? null,
        runSlice, runSlices,
        /** Till when `runSlices` makes many: a cell, as a fraction handed over is an object. */
        slicesUntil: wasmTier?.clock.subarray(1) ?? new Float64Array(1),
        openSlices, goOnSlice, closeSlices,
        /** The module that has `run_slice` and `switch_to`, for a loop that calls them: null
         * without one. */
        sliceModule: ()=>(roundsReady() ? wasmTier?.module() ?? null : null),
        /** The work the last slice did past the instructions it retired: long copies. */
        sliceWork: ()=>sliceWork,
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
        /** Executor `index`'s worker ended: what it ran is nobody's. @param {number} index */
        executorGone: index=>runtime.executorGone?.(index),
        /** Cork's own memory. */
        wasmMemory: ()=>memory,
        /**
         * Readies executor `index`'s pages before its worker takes the memory: what its host is
         * told of where they lie, or null where there is no room and the executor does not open
         * now. In a space they are taken of the machine and given back by `giveRoomOf`; elsewhere
         * they lie in the process's memory, and the tab's account pays from the first opening.
         * Only the process's own executor makes room.
         *
         * @param {number} index
         * @returns {{ slotAt?: number, executorAt?: number, cleared: boolean } | null}
         */
        makeRoomFor(index){
            if (executor !== 0 || !(index >= 1 && index < executors))
            {
                return { cleared: true };
            }
            if (spaced)
            {
                const taken = executorsAt.has(index) ? null : takeExecutorPages();
                if (taken === null)
                {
                    roomlessExecutors++;
                    return null;
                }
                executorsAt.set(index, taken.at);
                return { slotAt: /** @type {number} */ (stateAt), executorAt: taken.at,
                    cleared: taken.cleared };
            }
            // Fresh pages are zero. On reuse the old hash names functions in a
            // table that went away with the worker.
            const range = executorRange(index);
            const fresh = !readied.has(index);
            if (fresh && !byLength && !tab.take(range.to - range.from, 'engine'))
            {
                roomlessExecutors++;
                return null;
            }
            readied.add(index);
            return { cleared: fresh };
        },
        giveRoomOf,
        /** The pages of executors past the first: the bytes held now, in a space, and how often
         * none were free for one. */
        executorRoom: ()=>({ bytes: executorsAt.size * executorPages * 65536,
            refused: roomlessExecutors }),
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
        /**
         * What the guest holds of its RAM limit, the gifts refused past it, and the
         * calls of its space's frames refused room (`roomFor`).
         */
        ramGiven: ()=>({ given: givenNow(), limit: commitLimit, refused: refusedPastLimit,
            roomsRefused, ceiling: memorySize }),
        /**
         * The machine's memory as the run holds it now (bytes).
         */
        machineMemory: ()=>machineBudget.figures(),
        /** The tab's account as the run holds it now: the engine's parts, the translations. */
        tabMemory: ()=>tab.figures(),
        /**
         * The space's frames as Cellar counts them (`Frames.figures`); null where none.
         */
        framesFigures: ()=>frames?.figures() ?? null,
        /** This thread's waits for the frames' pages; null with no frames. */
        roomWaits: ()=>(frames === null ? null : { ...roomWaits, refused: roomsRefused,
            standing: standing.figures() }),
        /** And its mappings of files. */
        fileMappings: ()=>(frames === null ? null : { ...mappings }),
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
            sliceBegan();
            halted = true;
            attend();
        },
        halted: ()=>halted,
        haltedFlag: ()=>(halted ? 1 : 0),
        /**
         * Has every store the JavaScript interpreter makes, as `runSlice`'s `exact` runs all
         * of them, made by `seen`: before the first one, for a run that is recorded.
         * @param {(address: number, length: number, store: () => boolean) => void} seen
         */
        watchStores(seen){
            if (trace)
            {
                throw new Error('watchWrites watches the stores already: a run is recorded'
                    + ' without it');
            }
            /** @param {number} address @param {number} length @param {number} _
             * @param {() => boolean} store */
            const through = (address, length, _, store)=>seen(address, length, store);
            storesSeen = engine.storeObserver(through);
            ask(Hosts.TOOL, true);
            interpreter = null;
        },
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

        /**
         * Keep the frames resident until the synchronous writer is done.
         * A fault, watch or source needing a private copy takes the normal store.
         * @param {number} at @param {number} length
         */
        writablePhysical(at, length){
            const start = hostAt(at);
            const end = start + length;
            if (!runtime.pages || start < closedBelow || end > (mapped ? space : memorySize))
            {
                return null;
            }
            section?.enter();
            let lent = false;
            try
            {
                for (let page = pageOf(start); page < Math.ceil(end / 4096); page++)
                {
                    if (runtime.pages.get(page) & (PAGE_INACCESSIBLE | PAGE_WATCHED))
                    {
                        return null;
                    }
                }
                if (frames)
                {
                    for (let frame = frameOf(start); frame < Math.ceil(end / 0x10000); frame++)
                    {
                        if (!isBacked(frame) || (ramWords[entryWord(frame)] & FRAME_AWAY)
                            || frames.sourceOf(frame * 0x10000))
                        {
                            return null;
                        }
                    }
                }
                const bytes = host.contiguousPhysical(at, length);
                if (!bytes || bytes.length !== length || acrossEngine(placed(start), length))
                {
                    return null;
                }
                lent = true;
                return { bytes, close: ()=>section?.leave() };
            }
            finally
            {
                if (!lent)
                {
                    section?.leave();
                }
            }
        },
        /** A direct range or null. No joining, padding or change of ownership.
         * @param {number} at @param {number} length */
        contiguousPhysical: (at, length)=>{
            const start = hostAt(at);
            if (framesApart(start, length))
            {
                return null;
            }
            const from = placed(start);
            return holds(from, length) ? ram.subarray(from, from + length) : null;
        },
        /**
         * Whether a view `readPhysical` made of the bytes at `at` still lies where they do: a
         * frame that went out comes back wherever a page is free, and its old page is another's.
         * Asked before a view kept from an earlier call is used again, and holds it there till the
         * turn of the event loop ends, or the call of the program it is asked in. A copy, of
         * frames apart, is its holder's own and stands.
         *
         * @param {Uint8Array} bytes @param {number} at
         */
        viewStands: (bytes, at)=>{
            const { length } = bytes;
            if (frames === null || length === 0 || bytes.buffer instanceof ArrayBuffer)
            {
                return length > 0;
            }
            const start = hostAt(at);
            return !framesApart(start, length)
                && ram.byteOffset + placed(start) === bytes.byteOffset;
        },
        /** A number that is another once a frame lies elsewhere: Cellar's layout epoch. */
        layoutEpoch: ()=>frames?.layoutEpoch() ?? 0,
        /** @param {number} at @param {number} length @param {boolean} [copy] */
        readPhysical: (at, length, copy = false)=>{
            const start = hostAt(at);
            if (framesApart(start, length))
            {
                // In frames apart: their pieces copied out, one after another.
                const bytes = new Uint8Array(length);
                framePieces(start, length, readPiece, bytes);
                return bytes;
            }
            const address = placed(start);
            const inside = holds(address, length);
            if (inside && !copy)
            {
                return ram.subarray(address, address + length);
            }
            return padded(address, length);
        },
        /** @type {import('../../../system/port.js').FoldBytes} */
        foldPhysical: (address, length, take, seed)=>
            foldPieces(address, length, take, seed, false),
        /** @type {import('../../../system/port.js').FoldRuns} */
        foldRuns: (address, length, take, seed)=>foldPieces(address, length, take, seed, true),
        readInto,
        /** @param {number} at */
        readU32: at=>{
            const start = hostAt(at);
            if (framesApart(start, 4))
            {
                return splitWord(start);
            }
            const address = placed(start);
            return !holds(address, 4) ? 0
                : (address & 3) === 0 ? dataWords[address / 4] >>> 0
                    : ramData.getUint32(address, true);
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
            const inside = holds(address, count * 4);
            for (let word = 0; word < count; word++)
            {
                into[at + word] = inside || holds(address + word * 4, 4)
                    ? ramData.getInt32(address + word * 4, true) : 0;
            }
        },
        /** @param {number} at */
        readF32: at=>{
            const start = hostAt(at);
            if (framesApart(start, 4))
            {
                return bitsFloat(splitWord(start));
            }
            const address = placed(start);
            return holds(address, 4) ? ramData.getFloat32(address, true) : 0;
        },

        writePhysical: writeBlock,
        writePhysicalInto,
        writeData: writeBlock,
        moveData,
        /**
         * The first `count` of four dwords in a row, stored with one look at what they go into
         * (`word-stores.js`), code or data: false, and nothing stored, where that is out of
         * the ordinary, and `writeU32Data`'s or `writePhysical`'s to do or to refuse.
         *
         * @param {number} at @param {number} count  1 to 4
         * @param {number} a @param {number} b @param {number} c @param {number} d
         */
        storeWords: (at, count, a, b, c, d)=>{
            const address = hostAt(at);
            // Code asked for and not translated yet has no flag: the long way judges the store.
            if (wordStores === null || runtime.pageAsked(Math.floor(address / 4096))
                || runtime.pageAsked(Math.floor((address + count * 4 - 1) / 4096))
                || !wordStores.store(address, count, a, b, c, d))
            {
                return false;
            }
            countWrite(count * 4);
            return true;
        },
        /** How often they were stored at one look, and how often not. */
        wordStores: ()=>wordStores?.counts ?? null,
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
                writesBacked(hostAt(at), 4);
            }
            const address = placed(hostAt(at));
            if (address < 0 || (address & 3) !== 0 || acrossEngine(address, 4))
            {
                dword.setUint32(0, value >>> 0, true);
                host.writeData(at, dwordBytes);
                return;
            }
            reach(address + 4);
            dataWords[address / 4] = value | 0;
            countWrite(4);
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
            countWrite(length);
            invalidate(address, length);
        },
        /** @param {number} at @param {number} value @param {number} length */
        fillData: (at, value, length)=>{
            const address = hostAt(at);
            if (mapped && value === 0)
            {
                // A frame not backed is zero when it is given (`backRange`): zeroes
                // go only into those backed, and a reservation zeroed holds nothing.
                countWrite(length);
                const end = address + length;
                owning(address, length);
                for (let from = address; from < end; from = (frameOf(from) + 1) * 0x10000)
                {
                    if (isBacked(frameOf(from)))
                    {
                        const next = (frameOf(from) + 1) * 0x10000;
                        outsideEngine(placed(from), Math.min(end, next) - from, fillRam, 0);
                    }
                }
                invalidate(address, length);
                return;
            }
            if (mapped)
            {
                writesBacked(address, length);
            }
            countWrite(length);
            framePieces(address, length, fillPiece, value);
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
                throw unknownRegister(name);
            }
            return reg64[index];
        },
        /**
         * Half of a long-mode register, a signed dword: a call's arguments are read by it, as
         * a quadword read whole is a bigint, and its two halves four more.
         *
         * @param {string} name  rax..r15 @param {boolean} high
         */
        readRegHalf(name, high){
            const index = REGISTERS64.indexOf(name);
            if (regHalves === null || index === -1)
            {
                throw unknownRegister(name);
            }
            return regHalves[index * 2 + (high ? 1 : 0)];
        },
        /**
         * A long-mode register by its two dwords, as a call's answer is written: no bigint made.
         *
         * @param {string} name  rax..r15 @param {number} low @param {number} high
         */
        writeRegHalves(name, low, high){
            const index = REGISTERS64.indexOf(name);
            if (regHalves === null || index === -1)
            {
                throw unknownRegister(name);
            }
            regHalves[index * 2] = low;
            regHalves[index * 2 + 1] = high;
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
                throw unknownRegister(name);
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
        /** Every store through esp tested from now on. @param {string} said  why */
        testStacks: said=>runtime.checkStackStores?.('stackLeft', said),
        /**
         * @param {number} first @param {number} last  pages
         * @param {number[]} written  filled from its start
         * @returns {number | null}  how many pages, or null where the engine cannot say
         */
        takeWrites: (first, last, written)=>
            runtime.takeWrites?.(first, last, written) ?? null,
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
            // A space larger than the RAM holds every address of it where it is.
            if (mapped && address < space)
            {
                return address;
            }
            return typeof engine.wrappedAddress === 'function'
                ? engine.wrappedAddress(address, memorySize) : null;
        },
        /**
         * Follows the thread whose host call this is from its return on (`watched-thread.js`).
         * False where the call is not this executor's, or nothing here runs an instruction at a
         * time: `has` is not called then.
         *
         * @param {import('./watched-thread.js').Watched} thread
         */
        watchThread(thread){
            const at = regLow(4);
            if (trapDepth === 0 || wasmTier === null || trace || storesSeen !== undefined
                || watched !== null || at < thread.stackFrom || at >= thread.stackTo
                || registerIn(thread.from, thread.to))
            {
                return false;
            }
            watchStack(thread);
            return true;
        },
        /** @param {import('./watched-thread.js').Watched} thread */
        unwatchThread(thread){
            watched === thread && watchStack(null);
        },
        /** The program closed pages of its own to a read (the cpu layer's `readsDenied`):
         * through the frame table a closed frame is found by its entry, in a run it is not. */
        readsDenied: ()=>{
            if (spaceRun !== null)
            {
                denied = true;
                runtime.readsFaulted?.();
            }
        },
        /**
         * Opens or closes pages to the program, as a reservation's commit and
         * VirtualProtect do: a closed one faults any access, with its address. A page the
         * program closes itself takes `readsDenied` too, or flat reads by it go on untested.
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
                        const holding = isHeld(runtime.pages.get(page), page);
                        if (open && !holding)
                        {
                            runtime.pages.clearRange(page * 4096, 4096, PAGE_INACCESSIBLE);
                        }
                        else if (!open)
                        {
                            runtime.pages.markRange(page * 4096, 4096, PAGE_INACCESSIBLE);
                            letCodeGo(page * 4096, 4096, true);
                        }
                    }
                }
                checkFrames(start, end);
                return true;
            }
            // Either side of the engine's pages, inside the RAM held.
            let from = start;
            const inside = Math.min(end, held);
            for (const range of [...engineRanges, { from: inside, to: inside }])
            {
                const to = Math.min(range.from, inside);
                if (to > from)
                {
                    // A held page the program closes stays closed when the hold
                    // ends; one it opens stays held until then.
                    for (let page = from >>> 12; page < Math.ceil(to / 4096); page++)
                    {
                        const holding = isHeld(runtime.pages.get(page), page);
                        if (!open)
                        {
                            runtime.pages.markRange(page * 4096, 4096, PAGE_INACCESSIBLE);
                            holding && runtime.pages.clearRange(page * 4096, 4096,
                                PAGE_NO_EXECUTE);
                        }
                        else if (!holding)
                        {
                            runtime.pages.clearRange(page * 4096, 4096, PAGE_INACCESSIBLE);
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
         * A page held already stays as it is. True where it held them, else why not, in a
         * word or two a report counts by: any page closed by the program, the engine's, past
         * the RAM held, below `runsFrom`, or one whose stores go untested (a thread's stack
         * while stores through esp test no page).
         *
         * @param {number} address @param {number} length  page-aligned
         * @param {boolean} hold
         * @returns {true | string}
         */
        holdPages: (address, length, hold)=>{
            const flags = runtime.pages;
            const start = spaceTop > 2 ** 32 ? address : address >>> 0;
            // By page number from here on: an address past 2^30 is an object to V8 at every call.
            const first = pageOf(start);
            const last = first + (length >>> 12);
            if (!flags || last * 4096 > spaceTop || start % 4096 !== 0 || length % 4096 !== 0)
            {
                return 'no page of the program\'s';
            }
            if (!hold)
            {
                for (let page = first; page < last; page++)
                {
                    if (isHeld(flags.get(page), page))
                    {
                        // A page the program closed meanwhile stays closed.
                        const shut = mapped && keptClosed !== null && keptShut(page);
                        flags.clear(page, shut ? PAGE_NO_EXECUTE : PAGE_HELD);
                        frames?.releaseFrames(page >>> 4, 1);
                    }
                }
                return true;
            }
            // In a space the range is the program's where its frames are backed;
            // elsewhere where the memory holds it.
            if (start < runsFrom || (!mapped && last * 4096 > held))
            {
                return 'no page of the program\'s';
            }
            for (let page = first; page < last; page++)
            {
                const pageFlags = flags.get(page);
                const refused = isHeld(pageFlags, page) ? null : unheld(pageFlags, page);
                if (refused !== null)
                {
                    return refused;
                }
            }
            if (!pagesTested(first, last))
            {
                // A store through esp there would not stop at the hold.
                return 'stores untested';
            }
            // A held page is pinned, a pin a page: its frame stays where the reader
            // reads it, never evicted, discarded or unmapped under it.
            let low = first;
            let high = low;
            /** @type {true | string} */
            let success = true;
            /** @type {number[] | undefined} */
            let earlier;
            for (let page = low; page < last; page++)
            {
                if (isHeld(flags.get(page), page))
                {
                    continue;
                }
                if (frames !== null && pinRefused(page >>> 4, 1) !== null)
                {
                    success = 'not pinned';
                    break;
                }
                if (page !== high)
                {
                    if (high > low)
                    {
                        (earlier ??= []).push(low, high);
                    }
                    low = page;
                }
                high = page + 1;
            }
            // Publish one contiguous hold at a time. On failure release
            // exactly this call's pins, including the unfinished span.
            if (low === high)
            {
                return success;
            }
            const spans = earlier?.length ?? 0;
            for (let i = 0; i <= spans; i += 2)
            {
                const from = earlier?.[i] ?? low;
                const to = earlier?.[i + 1] ?? high;
                if (success === true)
                {
                    for (let page = from; page < to; page++)
                    {
                        flags.set(page, PAGE_HELD);
                    }
                }
                else
                {
                    for (let page = from; page < to; page++)
                    {
                        frames?.releaseFrames(page >>> 4, 1);
                    }
                }
            }
            return success;
        },
        /**
         * Whether every store into the range tests its pages: not a thread's stack while
         * stores through esp go untested (cork's `looseStacks`), where a hold or a closed
         * page would not stop them.
         *
         * @param {number} address @param {number} length
         */
        storesTested: (address, length)=>length <= 0
            || pagesTested(pageOf(address), pageOf(address + length - 1) + 1),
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
                if (isHeld(flags.get(page), page))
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
         * Who is asked at each look of a wait for pages: sends what this thread lent another and
         * had not sent, lets go of what was read, and says whether some is read still.
         *
         * @param {(() => boolean) | null} handler
         */
        onRoomWait(handler){
            roomWaitHandler = handler;
        },
        /**
         * Who is told a host write reaches `[address, end)` of the space where nothing
         * is backed, before a byte is stored: raises the program's fault where it is one.
         *
         * @param {((address: number, end: number) => void) | null} handler
         */
        onUnbacked(handler){
            unbackedHandler = handler;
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
        /** How many frames it has: a 64-bit space's reach past 4 GiB. */
        frameCount: ()=>(mmuWord < 0 ? 0 : spaceFrames),
        /** How far past where the table counts from `ramView` begins: a space's one run. */
        ramStart: ()=>ramFrom - layout.ramBase,
        /** Whether the RAM lies in the run's memory (a space), not in a memory of its own. */
        ramInRun: ()=>spaced,
        /**
         * The RAM in place. A placed range may be in a frame another executor just grew.
         * @param {number} [end]  exclusive physical end within RAM
         * @param {boolean} [byPlace]  the caller looks up each address's place (`placed`)
         */
        ramView: (end = 0, byPlace = false)=>{
            fitRam(end ? ramFrom + end : 0);
            // Not with an image past 4 GiB: read by address, a view would miss its alias.
            return hostAlias === undefined || byPlace ? ram : null;
        },
        /**
         * Whether the guest's memory holds [from, to), which the guest is given: a space's
         * frames backed, or within a memory of its own.
         *
         * @param {number} from @param {number} to @param {string} [caller]
         * @param {number[]} [fresh]  as `backRange` fills it
         */
        back: (from, to, caller, fresh)=>(mapped ? backRange(from, to, caller, fresh)
            : to <= held),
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
         * @param {boolean} [whole]
         */
        mapFile: (from, to, image, whole)=>mapped && mapFile(from, to, image, whole),
        /**
         * Makes a source's frames touching [from, to) their program's own (`owning`): a
         * page of an image made writable (VirtualProtect) is the program's private copy.
         * False where there is no commit for them, unless `written`: a write under way,
         * which cannot be refused. Those before the first refused stay the program's:
         * only a charge, given back as they are unmapped.
         *
         * @param {number} from @param {number} to @param {boolean} [written]
         */
        own(from, to, written = false){
            return owning(from, to - from, written ? WRITTEN : REFUSABLE);
        },
        /**
         * Gives back the RAM's frames under the whole frames of [from, to), which
         * nothing of the guest's holds any longer (`unbackRange`); nothing where
         * the memory is not a space backed by frames.
         *
         * @param {number} from @param {number} to @param {string} [caller]
         */
        unback: (from, to, caller)=>{
            if (mapped)
            {
                unbackRange(from, to, caller);
            }
        },
        /** The RAM the memory holds now. */
        ramHeld: ()=>{
            fitRam();
            return held;
        },
        /** Whether the memory is a space whose frames are backed as the guest is given them. */
        backsByFrame: ()=>mapped,
        /** Whether a frame of the space has a page. @param {number} frame */
        backed: frame=>!mapped || isBacked(frame),
        /**
         * The bytes of [from, to) in frames that lie in memory now: given and not out on the
         * disk. cold: for a report
         *
         * @param {number} from @param {number} to
         */
        inMemory: (from, to)=>{
            if (!mapped)
            {
                return Math.max(0, Math.min(to, held) - from);
            }
            const end = Math.min(to, spaceTop);
            let bytes = 0;
            for (let frame = frameOf(from); frame * 0x10000 < end; frame++)
            {
                bytes += isBacked(frame) && !isAway(frame)
                    ? Math.min(end, (frame + 1) * 0x10000) - Math.max(from, frame * 0x10000) : 0;
            }
            return bytes;
        },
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
        /** Goes on with that range's give; false while the space has not ended. */
        endSpace: giveSlotBack,
        leaveSpace,
        /** Where a space's process's own range begins, for its other executors; -1 elsewhere. */
        slotAt: ()=>stateAt ?? -1,
        /** The run's free frames of the RAM, where the memory is a space; null elsewhere. */
        framesFree: ()=>spacePages?.free() ?? null,
        /** The space's frames (Cellar's), where the memory is a space; null elsewhere. */
        frames: ()=>frames,
        /**
         * A returning trap rechecks its frame translations. Only this
         * executor in its outer call can leave the shared reader slot.
         * Nested slices and calls from another host keep it occupied.
         * @param {number} at @param {number} length
         * @param {import('@bottlify/cellar').Pages} account
         * @param {(reason: string) => void} [refused]
         */
        takeFrames(at, length, account, refused){
            if (!frames)
            {
                refused?.('flat');
                return null;
            }
            return askOutside(()=>frames.takeResident(at, length, account, refused));
        },
        /**
         * Cellar's `share`: it waits until every thread inside a section knows that a page may
         * lie past its place in the run (`askOutside`).
         *
         * @param {number} at @param {number} length @param {any} [other]
         */
        shareFrames(at, length, other){
            if (!frames)
            {
                return null;
            }
            const bound = askOutside(()=>frames.share(at, length, other));
            // A page before the run is seen now: no access is between its place and its bytes.
            const end = bound === null ? at : at + length;
            for (let from = at; from < end; from += 0x10000)
            {
                placed(from);
            }
            return bound;
        },
        /**
         * What `work` reads for a report: a page that is not in memory is not brought back nor
         * room waited for, its read a `NotInMemory`. The program may have stopped for want of
         * just that, and a report that waits for it is never read.
         *
         * @template T
         * @param {() => T} work
         * @returns {T}
         */
        look(work){
            const before = looking;
            looking = true;
            try
            {
                return work();
            }
            finally
            {
                looking = before;
            }
        },
        /**
         * A process answering a synchronous request may need to evict a
         * frame from this slice. Rejoin even when the answer throws.
         * @template T
         * @param {() => T} wait
         * @returns {T}
         */
        outsideFrames: wait=>outsideOf(toldOutside === null || section === null ? wait
            : toldBefore(wait)),
        /**
         * The bytes the run may still commit to programs: its limit less what they hold and what
         * the run has taken for itself by now - tables, rings, the cache's bodies that stay. Null
         * where the memory is no space of frames.
         */
        commitRoom(){
            if (frames === null || spacePages === null)
            {
                return null;
            }
            const { free, frames: framed } = spacePages.holders();
            const taken = spacePages.count - free - framed - spacePages.spare();
            return Math.max(0, spacePages.limit - Math.max(0, taken) - spacePages.committedNow())
                * 0x10000;
        },
        /**
         * Leaves free `count` runs of pages, or as many as can be, each for a hold of
         * `length` bytes in the run's cache, made of the space's frames: for another
         * thread, which cannot have them put out while this one waits for it. Whether
         * there is any.
         *
         * @param {number} length @param {number} count
         */
        makeRuns(length, count){
            const account = spacePages;
            if (frames === null || account === null)
            {
                return false;
            }
            // A hold is its bytes and a page for the cache's own words beside them.
            const each = Math.ceil(length / 0x10000) + 1;
            const runs = [];
            while (runs.length < count)
            {
                /** @type {{ page: number } | null} */
                let run = null;
                roomFor(each, ()=>((run = account.takeRun(each)) === null ? 'later' : 'ok'));
                if (run === null)
                {
                    break;
                }
                runs.push(/** @type {{ page: number }} */ (run).page);
            }
            for (const page of runs)
            {
                for (let at = page; at < page + each; at++)
                {
                    account.give(at);
                }
            }
            return runs.length > 0;
        },
        /**
         * Pins a stack or engine block [low, high) until its frames are unbacked
         * (`rangePins`); nothing where the memory is no space. False where the frames
         * could not be pinned, said as a loss.
         *
         * @param {number} low @param {number} high
         */
        pinRange: (low, high)=>{
            if (frames === null || high <= low)
            {
                return true;
            }
            let start = Math.floor(low / 65536) * 65536;
            let endFrame = Math.ceil(high / 65536) * 65536;
            if ((rangePins.get(start) ?? 0) >= endFrame)
            {
                return true;
            }
            const [asked, bytes] = [start, endFrame - start];
            const refused = pinRefused(asked / 0x10000, bytes / 0x10000);
            if (refused !== null)
            {
                lose(`the range at 0x${low.toString(16)} could not be pinned (${refused})`);
                return false;
            }
            // Keep disjoint intervals with one pin per frame. Pin the new
            // request first so a refusal leaves the previous views intact.
            for (const [from, to] of rangePins)
            {
                if (from < endFrame && to > start)
                {
                    const overlap = Math.max(start, from);
                    frames.release(overlap, Math.min(endFrame, to) - overlap);
                    rangePins.delete(from);
                    start = Math.min(start, from);
                    endFrame = Math.max(endFrame, to);
                }
            }
            rangePins.set(start, endFrame);
            return true;
        },
        /**
         * Pins the frames of [low, high) for a reader that ends before they are unbacked
         * (`unpinRun`): counted by Cellar, whoever else pins them. One freed meanwhile stays
         * mapped, and that is said; a space that ends lets go of them all. False where they
         * could not be pinned, which the reader does without.
         *
         * @param {number} low @param {number} high
         */
        pinRun: (low, high)=>{
            if (frames === null)
            {
                return true;
            }
            const start = Math.floor(low / 65536) * 65536;
            const bytes = Math.ceil(high / 65536) * 65536 - start;
            return pinRefused(start / 0x10000, bytes / 0x10000) === null;
        },
        /** @param {number} low @param {number} high */
        unpinRun: (low, high)=>{
            const start = Math.floor(low / 65536) * 65536;
            frames?.release(start, Math.ceil(high / 65536) * 65536 - start);
        },
        /**
         * Pins the frames of [low, high) for a while, each brought back where it is out: what
         * another thread is to read there while this one waits for it outside its section, where
         * any other frame may go. A frame none can bring back is left out and counted.
         *
         * @param {number} low @param {number} high
         * @returns {{ missing: number, letGo: () => void }}
         */
        keepFrames(low, high){
            /** @type {number[]} */
            const kept = [];
            let missing = 0;
            let room = true;
            const end = frames === null ? 0 : high;
            for (let at = Math.floor(low / 0x10000) * 0x10000; at < end; at += 0x10000)
            {
                const pin = ()=>/** @type {NonNullable<typeof frames>} */ (frames).pin(at, 0x10000);
                const first = pin();
                // Refused room once, the next is not waited for: each such wait is a second.
                /** @type {ReturnType<typeof pin> | 'filling' | { refused: string }} */
                const answer = first === 'later' && room ? roomFor(1, pin) : first;
                if (answer === 'ok')
                {
                    kept.push(at);
                    continue;
                }
                room = room && typeof answer === 'string';
                missing++;
            }
            return { missing, letGo: ()=>kept.forEach(at=>frames?.release(at, 0x10000)) };
        },
        /**
         * Names a thread's stack [low, high) in its state block (`writeStackBounds`): its
         * frames pinned, and of them those in one row with its top's, as short of memory it
         * lies in several; none where they could not be pinned (decisions.md B13).
         *
         * @param {number} low @param {number} high
         * @param {DataView} [view]  the block, the running thread's where none is given
         * @param {import('../engine.js').StateLayout} [at]
         */
        nameStack: (low, high, view = blockView, at = inBlock)=>{
            stacksNamed.all++;
            if (!host.holdStack(low, high))
            {
                stacksNamed.apart++;
                engine.writeStackBounds?.(view, at, 0, 0);
                return;
            }
            let from = low;
            if (frames !== null && high > low)
            {
                const delta = entryOf(high - 1);
                for (let edge = frameOf(high - 1) * 0x10000; edge > low; edge -= 0x10000)
                {
                    if (entryOf(edge - 1) !== delta)
                    {
                        from = edge;
                        stacksNamed.apart++;
                        break;
                    }
                }
            }
            engine.writeStackBounds?.(view, at, from, high);
        },
        /**
         * Pins [low, high), a thread's stack from here on (`pinRange`), and has accesses through
         * esp tested while pages of the run are away where it is not held at its place there
         * (`stackAstray`): a page pinned stays where it lies, which may be another's place.
         *
         * @param {number} low @param {number} high
         * @returns {boolean} whether it could be pinned
         */
        holdStack: (low, high)=>{
            const pinned = mayHold(low, high) && host.pinRange(low, high);
            if (spaceRun === null || high <= low)
            {
                return pinned;
            }
            if (high > spaceRun.bytes)
            {
                // No place in the run at all: a plain store there leaves the memory, whether
                // or not a page of the run is away.
                runtime.checkStackStores?.('stackLeft', `the stack 0x${low.toString(16)}..0x${
                    high.toString(16)} lies past the run`);
                return pinned;
            }
            for (let frame = Math.floor(low / 0x10000); frame * 0x10000 < high; frame++)
            {
                if (!pinned || !inRunNow(frame))
                {
                    const why = pinned ? `frame 0x${frame.toString(16)} lies elsewhere`
                        : 'not pinned';
                    runtime.stackAstray?.(`the stack 0x${low.toString(16)}..0x${
                        high.toString(16)}: ${why}`);
                    return pinned;
                }
            }
            return pinned;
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
        /** The state block, for the block-based context capture and the tests. */
        block: ()=>block,
        blockLayout: ()=>inBlock,
        /**
         * This host's state block and another executor's changed for one another, but for the
         * count of what each retired: counted with the thread's, a frame presented inside another
         * executor's call read its word and jumped by the difference.
         * @param {number} at  where the other lies
         */
        swapBlock(at){
            const words = block.length >> 2;
            const kept = inBlock.counter - inBlock.regs >= 0
                ? (inBlock.counter - inBlock.regs) >> 2 : words;
            const swap = wasmTier?.module()?.swapBlocks;
            if (swap !== undefined)
            {
                swap(block.byteOffset, at, words, kept);
                return;
            }
            const ours = new Int32Array(block.buffer, block.byteOffset, words);
            const theirs = new Int32Array(reaching(memory, at + block.length), at, words);
            for (let i = 0; i < words; i++)
            {
                const word = ours[i];
                ours[i] = i === kept ? word : theirs[i];
                theirs[i] = i === kept ? theirs[i] : word;
            }
        },
        instructionAt,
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

        /** Folds the machine's word into the count before it can wrap (`instructionCount`). */
        foldCount: fold,
        /** @returns {number} instructions retired since boot */
        instructionCount(){
            fold();
            return totals[RETIRED];
        },
        eip,
        /** Bytes this executor's translator made for code that had none before. */
        newCodeBytes: ()=>runtime.newCodeBytes?.() ?? 0,
        /** Where the program ran lately here (`warm`). @returns {number[]} */
        enteredLately: ()=>runtime.enteredLately?.() ?? [],
        /** Has this host know of the program what a slice begins with (`followProgram`), before
         * any code is asked for ahead (`warm`): made by what was true before, it all went at the
         * first slice. */
        followProgram(){
            section?.enter();
            try
            {
                followProgram();
            }
            finally
            {
                section?.leave();
            }
        },
        /** Asks for a region before it is run. @param {number} entry @param {number} top */
        warm: (entry, top)=>(runtime.warm ? runtime.warm(entry, top) : false),
        trapCrossings: ()=>trapCrossings,
        /** The I/O ports the program touched other than the trap port. */
        ports: ports.diagnostics,
        /** The instructions no interpreter has code for, the most met first; null in a run that
         * keeps no timings. */
        leftInstructions: ()=>(timings ? unknown.report() : null),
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
                    const at = starts[(startIndex() + i + k) & 255];
                    let bytes = '';
                    for (let n = 0; n < 8; n++)
                    {
                        bytes += hex(codeByte(at + n), 2);
                    }
                    parts.push(`${at.toString(16).padStart(8, '0')}:${bytes}`);
                }
                out.push(parts.join(' '));
            }
            return out;
        },
        /** The last slices as short strings, newest last. */
        // cold: for a report
        recentSlices: ()=>(sliceEnds?.recent() ?? []).map(one=>`${hex(one.at)}->${hex(one.end)}`
            + ` r${one.retired} t${one.traps}${one.halted ? ' H' : ''}`),
        hostWrites: ()=>totals[WRITES],
        hostWrittenBytes: ()=>totals[WRITTEN_BYTES],
        /** Frames this thread put out and had straight back since it was last taken. */
        takePagesBack: ()=>standing.takeBack(),
        compiledModules: ()=>runtime.counters().modules,
        // Both interpreters' instructions, the wasm tier's among them: a frame's
        // share of them is what tells a drop on new code from one in translated code.
        interpretedSteps: ()=>interpretedSoFar(),
        /** The same since it was last taken: a small number, asked after every slice. */
        takeInterpreted: ()=>{
            const since = interpretedSoFar() - cells[TOLD_AT];
            cells[TOLD_AT] += since;
            return since;
        },
        /** Where the last slice began. */
        sliceStart: ()=>sliceEnds?.began() ?? 0,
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

    /** The host's clock on `clock: 'virtual'`: the milliseconds the instructions retired are. */
    host.virtualNow = virtualClock ? now : null;
    /** Time went by with no instruction run, as in a thread's sleep: the next read looks anew. */
    host.timePassed = ()=>{
        tscLooks = 0;
    };

    /**
     * Runs the time-stamp counter on the guest's clock from here on.
     *
     * @param {() => number} readMs  milliseconds of guest time
     * @param {(() => void) | null} [credit]  moves it up to the host's clock, waking nobody
     */
    host.useGuestClock = (readMs, credit = null)=>{
        guestClock = readMs;
        creditGuest = credit;
        host.publishGuestClock();
    };
    /**
     * What an `rdtsc` answers from now on, `read` being the counter's own answer: a run
     * recorded keeps each, and one played gives them again. Handed the budget it is read
     * with, not a closure over it: a game asks at every turn of a wait.
     *
     * @param {(read: (budget?: number) => number, budget?: number) => number} answer
     */
    host.answerTsc = answer=>{
        tscAnswered = answer;
    };
    /**
     * The time-stamp counter in milliseconds of the guest's clock, read by the engine as an
     * `rdtsc` reads it: past every count any thread of the program was told before. Into
     * `into[at]`: answered, it would be an object made at every read.
     *
     * @param {Float64Array} into @param {number} at
     */
    host.readTimeStamp = (into, at)=>{
        countTsc();
        into[at] = counter.last() / TICKS_PER_MS;
    };
    /**
     * Where the guest's memory counts the milliseconds of that clock, for every executor.
     *
     * @param {{ words: Int32Array, at: number[] }} at
     */
    host.mirrorTicks = at=>{
        mirror = at;
        counter.mirror(at);
    };
    /**
     * Count from the host instant of the credit. At startup and on moves
     * without a machine reading the counter takes its own sample.
     * @param {import('../../../system/guest-time.js').ClockReading} [times]
     */
    host.publishGuestClock = times=>{
        if (guestClock === null)
        {
            return;
        }
        // Each where it is read: the one or the other is a number made.
        // Compared, not asked of `Number.isFinite`, which is handed a number made.
        if (!times || virtualClock || !(times[MACHINE_MS] >= 0))
        {
            readTscClock();
            tscCells[MACHINE] = NaN;
        }
        else
        {
            tscCells[MACHINE] = times[MACHINE_MS];
        }
        if (times)
        {
            tscCells[UPTIME] = times[UPTIME_MS];
        }
        else
        {
            tscCells[UPTIME] = guestClock();
        }
        counter.moved();
    };
    /** The module's own change of threads (`run_slice.rs`), once it is there, and how it takes an
     * address; null before, and where the registers lie in no memory of the machine's.
     * @type {((from: number, to: number) => void) | null} */
    let changesThreads = null;
    const threadChanger = ()=>{
        if (changesThreads === null && roundsReady())
        {
            const { switch_to: change } = /** @type {any} */ (wasmTier?.module() ?? {});
            changesThreads = change === undefined ? null
                // cold: once a processor.
                : isWide(change) ? (from, to)=>change(BigInt(from), BigInt(to)) : change;
        }
        return changesThreads;
    };
    /** Whether a saved block lies where the module finds it: asked once of each.
     * @param {any} context */
    const isInMachine = context=>context.near ??= liesIn(context.block, host.block());
    // The record a region left is folded into the flags word first, the same
    // state said whole: a saved context's word is what GetThreadContext answers
    // and what a context set back puts in place, and the record would be dropped
    // there - a .NET collector restores the context it read once it is done.
    host.captureContext = (/** @type {any} */ into)=>{
        const change = into === undefined || !isInMachine(into) ? null : threadChanger();
        if (change === null)
        {
            eflagsWord();
            return captureBlockContext(host, into);
        }
        // What the flags word owes is settled there.
        change(into.block.byteOffset, 0);
        into.inHlt = host.haltedFlag();
        return into;
    };
    host.restoreContext = (/** @type {any} */ context)=>{
        const change = isInMachine(context) ? threadChanger() : null;
        if (change === null)
        {
            restoreBlockContext(host, context);
        }
        else
        {
            change(0, context.block.byteOffset);
            host.setHaltedFlag(context.inHlt);
        }
        ask(Hosts.START, false);
    };
    if (trace)
    {
        // Install before the frame guards so both snapshots stay inside the section.
        host.traceWrite = (/** @type {number} */ address, /** @type {number} */ length,
            /** @type {string} */ name, /** @type {() => boolean} */ store)=>
            trace.write(hostAt(address), length, 'host', 0, config.writer?.() || name, store,
                name);
        host.traced = trace.overlaps;
        // Each dword is traced by the long way.
        host.storeWords = ()=>false;
        for (const name of ['writePhysical', 'writeData', 'writePhysicalInto', 'writeU32Data',
            'fillData', 'moveData', 'wrote', 'markWritten'])
        {
            const access = host[name];
            host[name] = (/** @type {any[]} */ ...args)=>{
                const length = name === 'writeU32Data' ? 4
                    : name === 'fillData' || name === 'moveData' ? args[2]
                        : name === 'writePhysical' || name === 'writeData'
                            ? args[3] ?? args[1].length - (args[2] ?? 0) : args[1];
                host.traceWrite(args[0], length, name, ()=>{
                    access(...args);
                    return true;
                });
            };
        }
    }
    // A host access holds this thread's section while it reads the frame table and the
    // bytes: no frame it reads is written out or given back under it.
    if (section !== null)
    {
        const inside = section;
        for (const name of /** @type {const} */ (['readPhysical', 'contiguousPhysical',
            'viewStands', 'foldPhysical', 'foldRuns', 'readInto', 'readU32', 'readU32sInto',
            'readF32', 'writePhysical', 'writeData', 'moveData', 'writePhysicalInto',
            'writeU32Data', 'storeWords', 'fillData']))
        {
            const access = /** @type {(...args: any[]) => any} */ (host[name]);
            // Six, the most one takes: a list of them was an array made at each access.
            /** @param {any} a @param {any} b @param {any} c @param {any} d @param {any} e
             * @param {any} f */
            const guarded = (a, b, c, d, e, f)=>{
                inside.enter();
                try
                {
                    return access(a, b, c, d, e, f);
                }
                finally
                {
                    inside.leave();
                }
            };
            /** @type {any} */ (host)[name] = guarded;
        }
        // Asked before a view is used on: where it stands it does till the turn ends.
        const { viewStands } = host;
        host.viewStands = (/** @type {Uint8Array} */ bytes, /** @type {number} */ at)=>{
            inside.holdTurn();
            return viewStands(bytes, at);
        };
    }
    return host;
}

/** What a runtime is told of an address of code, its first argument: each code block's knows its
 * own addresses alone, as offsets in the block. */
const BY_RIP = ['noteHot', 'missAt', 'runMissed', 'forcedStep', 'interpretedAt', 'refusedFirst',
    'codeClosed'];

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
    const byRip = name=>(/** @type {number} */ at, /** @type {any} */ a, /** @type {any} */ b,
        /** @type {any} */ c, /** @type {any} */ d)=>
        (below(at) ? low : image)[name]?.(at, a, b, c, d);
    // Asked for at every crossing: taken once, not through the image's proxy each time.
    const { entryOf: imageEntryOf, run: imageRun } = image;
    /** The two runtimes' slice counters, summed (`counters`). @type {Record<string, any>} */
    const summed = {};
    const lowEntryOf = low.entryOf.bind(low);
    const lowRun = low.run.bind(low);
    /** What a run stored into code, told to the other block's runtime, and by it to the other
     * executors: each runtime tells of its own block alone.
     * @param {Record<string, any>} other @param {any} exit  how a region left */
    const toldTo = (other, exit)=>{
        if ((exit.staleSize ?? 0) > 0)
        {
            other.codeWritten(exit.staleAt, exit.staleSize);
        }
        return exit;
    };
    /** @param {number} page */
    const storesTested = page=>image.storesTested?.(page) !== false
        && low.storesTested?.(page) !== false;
    /** @param {number} page @param {number} last */
    const untestedFrom = (page, last)=>Math.min(image.untestedFrom(page, last),
        low.untestedFrom(page, last));
    /** @type {Record<string, any>} */
    const own = {
        ...Object.fromEntries(BY_RIP.map(name=>[name, byRip(name)])),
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
            return fromLow ? toldTo(image, lowRun(entry - LOW_ENTRY, budget))
                : toldTo(low, imageRun(entry, budget));
        },
        // The rounds in wasm enter the image's regions alone.
        roundLeft: ()=>toldTo(low, image.roundLeft()),
        translateAt: (/** @type {number} */ at, /** @type {number} */ top)=>{
            if (!below(at))
            {
                return image.translateAt(at, top);
            }
            const entry = low.translateAt(at, top);
            return entry < 0 ? entry : entry + LOW_ENTRY;
        },
        stacksLoose: ()=>image.stacksLoose() || low.stacksLoose(),
        /** @param {string} said */
        stackOff: said=>{
            image.stackOff(said);
            low.stackOff(said);
        },
        storesTested,
        awaitsTurn: ()=>image.awaitsTurn() || low.awaitsTurn(),
        /** @param {number} page */
        pageAsked: page=>image.pageAsked(page) || low.pageAsked(page),
        untestedFrom,
        // Both blocks can write the same low stack. Arm the shared flags once
        // and trust the mark only when stores from both blocks would set it.
        /** @param {number} first @param {number} last @param {number[]} written */
        takeWrites: (first, last, written)=>
            image.takeWrites?.(first, last, written, untestedFrom),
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
        codeWaits: ()=>image.codeWaits() || low.codeWaits(),
        readsFaulted: ()=>{
            image.readsFaulted?.();
            low.readsFaulted?.();
        },
        closedReached: ()=>{
            image.closedReached?.();
            low.closedReached?.();
        },
        /** @param {number} base @param {number} size */
        noteStack: (base, size)=>{
            image.noteStack(base, size);
            low.noteStack(base, size);
        },
        knownCode: image.knownCode,
        // The image's follow it (`onStackChecks`).
        checkStackStores: low.checkStackStores,
        /** @param {(address: number) => boolean} seen
         * @param {{ at: number, mask: number } | null} [place] */
        seenWith: (seen, place)=>{
            image.seenWith?.(seen, place);
            low.seenWith?.(seen, place);
        },
        /** @param {number} [from] @param {number} [to] */
        framesWritten: (from, to)=>{
            image.framesWritten?.(from, to);
            low.framesWritten?.(from, to);
        },
        functionTable: ()=>image.functionTable?.() ?? null,
        // A loop of Rust's own is told of other executors' stores into the image's block alone.
        sliceWords: ()=>(image.codeWaitsAt == null ? image.sliceWords?.() ?? null : null),
        /** @param {(budget: number) => number} entry @param {() => number} entered
         * @param {import('../engine.js').WasmInterpreter['turnsOf']} [turnsOf]  the image's: the
         *     other block's regions are in a table of their own */
        interpretWith: (entry, entered, turnsOf)=>{
            low.interpretWith?.(entry, entered);
            return image.interpretWith?.(entry, entered, turnsOf);
        },
        /** @param {number} index */
        executorGone: index=>{
            image.executorGone?.(index);
            low.executorGone?.(index);
        },
        letGoModules: ()=>(image.letGoModules?.() ?? 0) + (low.letGoModules?.() ?? 0),
        releaseModules(){
            image.releaseModules?.();
            low.releaseModules?.();
        },
        /** @param {import('@bottlify/cellar').Frames['kindOf']} [kindOf] */
        diagnostics: kindOf=>({ ...image.diagnostics(kindOf), belowBlock: low.diagnostics() }),
        figures: ()=>({ ...image.figures(), belowBlock: low.figures() }),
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
        if (key === 'entryOf' || key === 'translateAt')
        {
            return (/** @type {number} */ at, /** @type {number} */ top)=>(inside(at)
                ? value.call(target, at - codeBase, top) : -1);
        }
        if (BY_RIP.includes(/** @type {string} */ (key)))
        {
            return (/** @type {number} */ at, /** @type {any} */ a, /** @type {any} */ b,
                /** @type {any} */ c, /** @type {any} */ d)=>(inside(at)
                ? value.call(target, at - codeBase, a, b, c, d) : undefined);
        }
        return typeof value === 'function' ? value.bind(target) : value;
    }
}
