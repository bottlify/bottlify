/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter tier in wasm, over cork's own memory: `emit-rust/run.rs`, built by
 * `scripts/build-emit-rust.mjs` into `interp-run.bytes.js` and those beside it.
 *
 * It runs instructions from guest memory, each read by the translator's decoder and kept as a
 * record that is compared with its bytes at every step, with the flags kept lazy, x87 and SSE as
 * `ir-x87.js` and `ir-simd.js` model them. Records and closures made of code run a handful of
 * times, and their garbage, were most of what it cost in JavaScript (`interp.js`, the reference it
 * is tested against). What it has no code for `run` answers as `WasmExit.UNSUPPORTED`, eip at the
 * instruction, nothing of it run.
 *
 * It keeps the counts of hot starts and the ring of recent ones past the tables
 * (`WASM_INTERPRETER_AREA` bytes), and looks a jump's target up in the entry hash translated code
 * probes: a start with a region leaves the run.
 *
 * Over a 64-bit layout it is the same source built for long mode, whose reference is `ir64.js`.
 * Over a space past 4 GiB (`spaceLayout`) an address is a quadword whole, its frame found by it,
 * and code is known to the hash, the counts and the ring by its offset in the code block, as the
 * translator knows it.
 */

import { bufferReaching } from '@bottlify/cellar';
import { eflagsOf } from './emit/flags.js';
import { atan2 } from './host-math.js';
import { Tables, codeRangesAt, mmuAt, pageFlagsAt, stateBlockSize } from './runtime/layout.js';
import { cpuidLeaf, topologyOf } from './cpuid.js';
import { withSharedMemoryImport } from './wasm/shared-import.js';
import { CallStack } from './runtime/state-places.js';
import { BUILDS, MANY_RECORDS, MANY_RECORDS_BYTES, MOST_RECORDS, MOST_RECORDS_BYTES, OWN_BYTES,
    placesOf } from './interp-builds.js';

export { MANY_RECORDS_BYTES, MOST_RECORDS_BYTES };
import { INSTRUCTION_BYTES, instructionBy } from './instruction-reader.js';

/** How a run of the tier ended. `run_machine.rs` has the same numbers. */
export const WasmExit = Object.freeze({
    /** The budget is spent. */
    BUDGET: 1,
    /** There is no code for the instruction at eip; nothing of it ran. */
    UNSUPPORTED: 2,
    /** A `hlt` retired; eip is past it. */
    HALT: 3,
    /** A fault before the instruction's effect: `exitValue` is the vector, eip the instruction,
     * and `fault` the access it is for where that is a page's; or a software interrupt, eip past
     * it. */
    FAULT: 4,
    /** An `out` to the trap port retired: `exitValue` is the value written. */
    TRAP: 5,
    /** A store into translated code retired: `exitValue` and `exitSize` are where. */
    CODE_WRITE: 6,
    /** A jump's target was counted hot: eip is the target, `exitValue` its count where it is to be
     * translated, 0 where it waits (`hot_starts.rs`). */
    HOT: 7,
    /** A jump's target has an entry in the hash: eip is the target. */
    ENTRY: 8,
    /** A `popf` or an `iret` that leaves TF set retired: the host steps from the next on. */
    STEP: 9,
});

/** `faultKind`'s of an access that would write: of `run_machine.rs`. */
const FAULT_WRITES = 2;

/** Hot-count slots: a byte for every four bytes of four megabytes of code, wrapping there. A
 * game's level uses some 40 to 130 thousand (Doom 3's demo, System Shock's), 2 % of the one's
 * starts and 8 % of the other's sharing a slot: that such a one ran, which forming goes by
 * (`seenWith`), may be the word of code four megabytes away. */
export const HOT_SLOTS = 1 << 20;
/** Starts the ring of recent ones holds. */
const RING_STARTS = 256;
/** Where a turn's words lie in the area: past the counts, the ring, the ring's next index, what
 * the tier's runs from translated code have retired and the instructions read. */
const TURN_AT = HOT_SLOTS + RING_STARTS * 4 + 16;
/** Where a turn's words lie from their start (`run_turn.rs`): what translated code retired in all
 * and what the counter counted, a double each; what the last turn retired, and whether anything ran
 * between the one before and it; how many turns there were. */
export const Turn = Object.freeze({ TRANSLATED: 0, ALL: 8, LAST: 16, RETIRED: 24, MOVED: 28,
    TURNS: 32 });
/** Why the rounds of a slice stopped (`run_slice.rs`): the budget is spent; a region left, or the
 * interpreter stopped, for what the host answers; the host is to make the next round itself; so
 * much was interpreted that it is to look at the clock; a region left as its budget was spent. */
export const Round = Object.freeze({ SPENT: 0, LEFT: 1, STOPPED: 2, HOST: 3, LOOK: 4, ENDED: 5 });
/** What of a round was the host's, of `Round.HOST`, in the order the rounds look. */
export const HOST_ROUNDS = Object.freeze(['', 'asked to stop', 'stepped', 'stack elsewhere',
    'other code block', 'no table', 'other x87 top', 'no code', 'nothing ran']);
/** The words the two tell each other then, as they lie past the turns' (`Words` there). */
export const Rounds = Object.freeze({ MAP: 0, LEFT: 1, RAN: 2, INTERPRETED: 3, UNITS: 4, JUMPED: 5,
    LOOKED: 6, STACKS: 7, TOLD: 8, UNTIL: 9, HOSTED: 10, ENTRY: 11, ANSWER: 12, WENT_ON: 13,
    WORK: 14, MARK: 15, AT: 16, LAST: 17, STRETCHES: 18, NOTED: 19, DUE: 20, TARGETS: 21,
    MET: 23, MISSES: 25, BARE: 26, SPENT: 27, PUT_OFF: 28, WENT: 29, WORDS: 30 });
/** What a loop of Rust's own that runs slices and the host tell each other of them (`Slices` of
 * `run_slice.rs`). */
export const Slices = Object.freeze({ HOSTS: 0, BEGUN: 1, PENDING: 2, PAGES: 3, COOL: 4, RAN: 5,
    INTERPRETED: 6, STRETCHES: 7, WATCHED: 8, WATCHES: 5, CALLED: 18, TIMED: 19, ENDS: 20,
    TAKEN: 21, MADE: 22, RAN_ALL: 23, WORKED: 24, STRETCHED: 25, TINY: 26, EPOCH: 27,
    RETIRED: 28, GO: 29, BY_RAN: 30, WORDS: 31 });
/** What of a slice is the host's before one begins in wasm, a bit each of `Slices.HOSTS`, which it
 * alone writes: none are let run there; the program's start is to be read; what waits is to be
 * translated; a thread's stack is watched; a tool looks at each. */
export const Hosts = Object.freeze({ CLOSED: 1, START: 2, TRANSLATE: 4, WATCHED: 8, TOOL: 16 });
/** How the last slice asked of `whole_slices` went (`run_slice.rs`): it is the host's from its
 * begin; it ran; the host goes on with it, this thread inside the section of the frames; it ran,
 * and the section is the host's to leave. */
export const WholeSlice = Object.freeze({ NOT_BEGUN: 0, WHOLE: 1, HOSTS_ON: 2, INSIDE: 3 });
/** A slice's end as it is kept (`End` of `run_slice.rs`), and how many are. */
const END_WORDS = 9, KEPT_ENDS = 64, HALTED = 1 << 31;
const SLICES_AT = TURN_AT + 48 + 128;
const ENDS_AT = SLICES_AT + 4 * Slices.WORDS;
/** Where an instruction asked about lies, and what it is (`instructionBy`). */
const INSTRUCTION_AT = ENDS_AT + 4 * END_WORDS * KEPT_ENDS;
/** Where the calls read wait (`call_pairs.rs`): how many, how often they were read, and the row. */
const CALLS_AT = INSTRUCTION_AT + INSTRUCTION_BYTES + 15 & ~15;
const CALLS_BYTES = 8 + 64 * 8;
/** Where the clock is put for it, and till when it makes slices: a double each. */
const CLOCK_AT = CALLS_AT + CALLS_BYTES + 7 & ~7;
/**
 * How the last slices ended, those run whole in wasm and the host's own in one row.
 * @param {ArrayBufferLike} buffer @param {number} at @param {Int32Array} slices
 */
const createSliceEnds = (buffer, at, slices)=>{
    const words = new Int32Array(buffer, at, END_WORDS * KEPT_ENDS);
    const took = new Float32Array(buffer, at, END_WORDS * KEPT_ENDS);
    /** Where the one counted `k` lies. @param {number} k */
    const rowOf = k=>(k & KEPT_ENDS - 1) * END_WORDS;
    /** @param {number} from */
    const address = from=>(words[from] >>> 0) + (words[from + 1] >>> 0) * 2 ** 32;
    return {
        full: ()=>(slices[Slices.ENDS] - slices[Slices.TAKEN] | 0) >= KEPT_ENDS,
        /** Those of wasm the host has not seen, each told once.
         * @param {(entry: number, ran: number, interpreted: number, took: number) => void} tell
         *     `entry`: of the region it ended in, -1 for none; `took`: milliseconds, or 0 */
        take(tell){
            for (; slices[Slices.TAKEN] !== slices[Slices.ENDS]; slices[Slices.TAKEN]++)
            {
                const from = rowOf(slices[Slices.TAKEN]);
                took[from + 3] < 0 || tell(words[from], words[from + 1] >>> 0,
                    words[from + 2] >>> 0, took[from + 3]);
            }
        },
        /** One the host ran, and counted; not where as many wait as are kept.
         * @param {number} began @param {number} ended
         * @param {number} ran @param {number} traps @param {boolean} halted */
        note(began, ended, ran, traps, halted){
            const from = rowOf(slices[Slices.ENDS]);
            // Nothing to take of it: where none waits before it, none does after.
            slices[Slices.TAKEN] += slices[Slices.TAKEN] === slices[Slices.ENDS] ? 1 : 0;
            words[from] = -1;
            words[from + 1] = ran;
            took[from + 3] = -1;
            words[from + 4] = began;
            words[from + 5] = began / 2 ** 32;
            words[from + 6] = ended;
            words[from + 7] = ended / 2 ** 32;
            words[from + 8] = traps | (halted ? HALTED : 0);
            slices[Slices.ENDS]++;
        },
        /** The last ones, newest last: for a report. */
        recent(){
            const ended = slices[Slices.ENDS];
            return Array.from({ length: Math.min(16, ended >>> 0) }, (_, k)=>{
                const from = rowOf(ended - Math.min(16, ended >>> 0) + k);
                const traps = words[from + 8];
                return { at: address(from + 4), end: address(from + 6), retired: words[from + 1],
                    traps: traps & ~HALTED, halted: (traps & HALTED) !== 0 };
            });
        },
        /** Where the last one began. */
        began: ()=>address(rowOf(slices[Slices.ENDS] - 1) + 4),
    };
};
/** Where the starts that wait to be hot again lie, and their bytes (`Waiting` of `hot_starts.rs`:
 * eleven a place, 16,384 places). */
const HOT_STARTS_AT = CLOCK_AT + 16 + 15 & ~15;
const HOT_STARTS_BYTES = 11 << 14;
/** Where in the area an instance keeps what is its own. */
export const TIER_OWN_AT = HOT_STARTS_AT + HOT_STARTS_BYTES;
/** Bytes the tier keeps past the tables. */
export const WASM_INTERPRETER_AREA = TIER_OWN_AT + OWN_BYTES;
/** The transcendentals the module imports: the host's, as the JavaScript
 * interpreter's and translated code's are, so every tier computes the same. */
const HOST_MATH = Object.freeze({
    sin: Math.sin, cos: Math.cos, tan: Math.tan, atan2, expm1: Math.expm1,
    log2: Math.log2, log1p: Math.log1p,
});

/** The word `rdrand` fills. */
const RANDOM = new Uint32Array(1);

/** @typedef {keyof typeof BUILDS} Build */

/** The builds this thread has: loaded, or compiled by a peer, whose text it never needs.
 * @type {Map<Build, { MODULE_BASE64: string | null, SOURCE_SHA256: string }>} */
const loaded = new Map();

/**
 * What decides the build a memory's tier is: a layout's own fields, or a host's before
 * it has one.
 *
 * @typedef {{ bits?: 32 | 64, space?: number, address?: 'i32' | 'i64' }} TierShape
 */

/** @param {TierShape} shape @returns {Build} */
const buildOf = ({ bits, space, address })=>(space !== undefined
    ? address === 'i64' ? 'spaceM64' : 'space'
    : bits === 64 ? '64' : address === 'i64' ? '32m64' : '32');

/**
 * Loads the tier's build for memories of `shape`, or every build for none:
 * `createWasmInterpreter`, which waits for nothing, needs it here. One a peer hands over
 * compiled (`compiled`, taken by `reuse`) is not loaded.
 *
 * @param {TierShape} [shape]
 * @param {import('../../core/src/layers/cpu/engine.js').WasmInterpreterModule | null} [handed]
 */
export async function loadInterpreter(shape, handed = null){
    const only = shape && buildOf(shape);
    // Its key is the build's, with an `s` over a shared memory (`createWasmInterpreter`).
    if (only && handed?.module instanceof WebAssembly.Module
        && (handed.key === only || handed.key === `${only}s`))
    {
        loaded.set(only, { MODULE_BASE64: null, SOURCE_SHA256: handed.source });
        return;
    }
    const wanted = only ? [only] : /** @type {Build[]} */ (Object.keys(BUILDS));
    await Promise.all(wanted.map(async name=>void loaded.set(name, await BUILDS[name]())));
}

/** A build loaded before. @param {Build} build */
function bytesOf(build){
    const bytes = loaded.get(build);
    if (bytes === undefined)
    {
        throw new Error(`cork: the interpreter's build '${build}' is not loaded`
            + ' (loadInterpreter)');
    }
    return bytes;
}

/**
 * The modules compiled so far, each once a process: by build (32-bit code's,
 * long mode's, a space's past 4 GiB) and by whether its memory imports are declared shared.
 *
 * @type {Map<string, WebAssembly.Module>}
 */
const compiled = new Map();

/**
 * The module, compiled once a process: its memory import declared shared for
 * a shared memory, which an import declared otherwise does not link to.
 *
 * @param {string} key @param {boolean} shared @param {Build} build
 */
function wasmModule(key, shared, build){
    let module = compiled.get(key);
    if (module === undefined)
    {
        const { MODULE_BASE64 } = bytesOf(build);
        if (MODULE_BASE64 === null)
        {
            throw new Error(`cork: the interpreter's build '${key}' was handed over compiled`
                + ' and never taken (reuse)');
        }
        const text = atob(MODULE_BASE64);
        const bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++)
        {
            bytes[i] = text.charCodeAt(i);
        }
        module = new WebAssembly.Module(shared
            ? /** @type {Uint8Array<ArrayBuffer>} */ (withSharedMemoryImport(bytes)) : bytes);
        compiled.set(key, module);
    }
    return module;
}

/** @typedef {import('../../core/src/layers/cpu/engine.js').WasmInterpreter} WasmInterpreter */

/**
 * The tier over one memory, or null for a layout it cannot run over: one
 * without an `fs` base, or a memory without room for its areas. A 64-bit
 * layout (`bits` 64) gets long mode's build, one over a space past 4 GiB its
 * SPACE build.
 *
 * @param {{ memory: WebAssembly.Memory,
 *     layout: import('../../core/src/layers/cpu/engine.js').StateLayout,
 *     area: number, hotThreshold: number, trapPort?: number,
 *     parkBase: number, atomic?: boolean, lowHash?: number,
 *     bring?: (frame: number, code: number) => boolean, rdtsc?: (budget: number) => void,
 *     ports?: Pick<NonNullable<import('./ir.js').EvalState['ports']>, 'read' | 'write'>,
 *     playing?: () => number | undefined, table?: () => WebAssembly.Table | null,
 *     warmCode?: boolean, manyRead?: boolean }} options
 *     area: where the tier's `WASM_INTERPRETER_AREA` bytes lie; parkBase: the
 *     park loop's address, whose jumps the ring leaves out;
 *     atomic: the engine's `atomic`, a locked instruction's store made one step with its read;
 *     lowHash: over a space whose code block is past 4 GiB, the entry hash of the
 *     runtime for the block below it (`spaceLayout`), whose code is then counted and entered
 *     too; bring: brings back a frame another thread put out between an access's check and
 *     the access, the frame of the code that makes it staying where it is; false where it
 *     cannot, which it says; rdtsc: puts the count at the layout's `tsc`, as the import of
 *     translated code does (`EngineImports.rdtsc`); ports: the devices', but the trap port's:
 *     all ones read where there are none; playing: the processor `cpuid` names, where it is
 *     not the layout's own
 * @returns {WasmInterpreter | null}
 */
export function createWasmInterpreter({ memory, layout, area, hotThreshold,
    trapPort, parkBase, atomic = false, lowHash = 0, bring = ()=>false,
    rdtsc = ()=>{}, ports, playing = ()=>undefined, table = ()=>null,
    warmCode = false, manyRead = false })
{
    const long = layout.bits === 64;
    const wide = layout.space !== undefined;
    // A memory64's build, every place it is handed an i64 (`up` in the source).
    const m64 = layout.address === 'i64';
    /** @param {number} at */
    const place = at=>(m64 ? BigInt(at) : at);
    /** @param {number} at @param {boolean} [mutable] */
    const pointer = (at, mutable = false)=>new WebAssembly.Global(
        { value: m64 ? 'i64' : 'i32', mutable }, place(at));
    if (layout.fsBase < 0
        || area + WASM_INTERPRETER_AREA > memory.buffer.byteLength)
    {
        return null;
    }
    // The module is decoded, compiled and instantiated at the first run, not here.
    // The exports are taken out once, not looked up on the exports object at
    // every run: a run is a crossing a region's every untranslated exit may make.
    /** @type {((budget: number) => number) | null} */
    let run = null;
    let retired = ()=>0;
    let exitValue = ()=>0;
    let exitHigh = ()=>0;
    let exitSize = ()=>0;
    let faultKind = ()=>0;
    let faultLow = ()=>0;
    let faultHigh = ()=>0;
    let shadowed = ()=>0;
    /** @type {(() => number) | null} */
    let step = null;
    /** @type {import('../../core/src/layers/cpu/engine.js').RegionTurns['enter'] | undefined} */
    let turn;
    /** @type {((words: number, origin: number) => void) | undefined} */
    let configureTurn;
    /** @type {((at: number) => void) | undefined} */
    let configureRange;
    /** @type {((from: any, eip: number, out: any) => number) | undefined} */
    let readInstruction;
    /** @type {((budget: number) => number) | null} */
    let enter = null;
    /** The instance's answers of hot starts, null before it is made. @type {any} */
    let hot = null;
    const shared = typeof SharedArrayBuffer === 'function'
        && memory.buffer instanceof SharedArrayBuffer;
    const build = buildOf(layout);
    const { SOURCE_SHA256: source } = bytesOf(build);
    const key = `${build}${shared ? 's' : ''}`;
    /** @param {number} register @param {number} value */
    const answerIn = (register, value)=>{
        const at = layout.regs + register * (long ? 8 : 4);
        view.setUint32(at, value, true);
        long && view.setUint32(at + 4, 0, true);
    };
    /** `cpuid` of the leaf in eax and the subleaf in ecx, into the registers where they lie. */
    const answerCpuid = ()=>{
        // A program that times itself asks at every reading: no list is made of the answer.
        const answer = cpuidLeaf(view.getUint32(layout.regs, true),
            view.getUint32(layout.regs + (long ? 8 : 4), true), topologyOf(layout, playing()));
        answerIn(0, answer.eax);
        answerIn(1, answer.ecx);
        answerIn(2, answer.edx);
        answerIn(3, answer.ebx);
    };
    const instantiate = ()=>{
        const { data, stack, ...kept } = placesOf(area + TIER_OWN_AT);
        const { records, count } = manyRead
            ? { records: area + WASM_INTERPRETER_AREA + 63 & ~63, count: MOST_RECORDS } : kept;
        const exports = /** @type {any} */ (new WebAssembly.Instance(wasmModule(key, shared, build), {
            env: {
                memory, ...HOST_MATH,
                bring: (/** @type {number} */ frame, /** @type {number} */ code)=>
                    (bring(frame, code) ? 1 : 0),
                rdtsc,
                cpuid: answerCpuid,
                random: ()=>crypto.getRandomValues(RANDOM)[0],
                clock: ()=>{
                    clock[0] = performance.now();
                },
                portIn: (/** @type {number} */ port, /** @type {number} */ size)=>
                    ports?.read(port, size) ?? -1,
                portOut: (/** @type {number} */ port, /** @type {number} */ size,
                    /** @type {number} */ value)=>ports?.write(port, size, value >>> 0),
                __memory_base: pointer(data),
                __stack_pointer: pointer(stack, true),
                __table_base: pointer(0),
                // A wasm64 build's table is a table64, as its memory is.
                __indirect_function_table: (m64 ? null : table()) ?? new WebAssembly.Table(
                    /** @type {any} */ ({ initial: m64 ? 0n : 0, element: 'anyfunc',
                        ...m64 ? { address: 'i64' } : {} })),
            },
        }).exports);
        exports.__wasm_apply_data_relocs?.();
        exports.configure(place(layout.ramBase), place(pageFlagsAt(layout)),
            place(codeRangesAt(layout)), place(layout.tables + Tables.HASH),
            layout.hashShift ?? 16, place(layout.regs), place(layout.eip), place(layout.eflags),
            place(layout.fsBase), place(area), HOT_SLOTS, hotThreshold,
            // Past what a byte or a word can name: every port is the trap port then.
            trapPort ?? 0x10000, parkBase >>> 0, place(mmuAt(layout)));
        if (records !== undefined)
        {
            exports.configureRecords(place(records), count);
        }
        if (long)
        {
            exports.configureLong(place(layout.gsBase));
        }
        if (wide)
        {
            exports.configureSpace(/** @type {number} */ (layout.space) / 4096,
                (layout.codeBase ?? 0) / 2 ** 32);
            exports.configureLowHash(place(lowHash));
            ({ exitHigh } = exports);
        }
        // The one in C, the reference of the tests, decides nothing of starts.
        exports.configureHot?.(place(area + HOT_STARTS_AT), warmCode ? 1 : 0);
        hot = exports;
        exports.configureFloat(place(layout.x87), place(layout.x87Top), place(layout.x87Empty),
            place(layout.x87Control), place(layout.x87Status), place(layout.xmm),
            place(layout.mxcsr));
        exports.configureEntry(place(layout.counter), place(layout.regs + CallStack.WORK));
        // Zero is no place: the block's first word is a register, never the marks.
        exports.configureExact(place(layout.x87Exact ?? 0));
        exports.configureAtomic(atomic ? 1 : 0);
        exports.configureShared(place(layout.tsc), place(Math.max(layout.lockWord ?? 0, 0)));
        ({ retired, exitValue, exitSize, enter, step, faultKind, faultLow, faultHigh,
            shadowed } = exports);
        ({ turn, configureTurn, configureRange, readInstruction } = exports);
        run = /** @type {(budget: number) => number} */ (exports.run);
        return run;
    };
    const buffer = bufferReaching(memory, Math.max(area + WASM_INTERPRETER_AREA
        + (manyRead ? MOST_RECORDS_BYTES : 0),
    layout.regs + stateBlockSize(layout)));
    const slices = new Int32Array(buffer, area + SLICES_AT, Slices.WORDS).fill(0);
    const sliceEnds = createSliceEnds(buffer, area + ENDS_AT, slices);
    const clock = new Float64Array(buffer, area + CLOCK_AT, 2);
    const view = new DataView(buffer);
    /** What the last fault was for: one, told again by the next. */
    const access = { write: false, address: 0.5 };
    const starts = new Uint32Array(buffer, area + HOT_SLOTS, RING_STARTS);
    const index = area + HOT_SLOTS + RING_STARTS * 4;
    return {
        run(budget){
            // The record a region left, folded into the word the tier reads.
            eflagsOf(view, layout);
            return (run ?? instantiate())(budget);
        },
        // One instruction, a repeated string's one round, as a processor steps with TF set.
        step(){
            eflagsOf(view, layout);
            run ?? instantiate();
            return /** @type {() => number} */ (step)();
        },
        // Whether the last instruction loaded SS, after which the next runs before any trap.
        shadowed: ()=>shadowed() !== 0,
        fault(){
            const kind = faultKind();
            access.write = kind === FAULT_WRITES;
            access.address = (faultLow() >>> 0) + (faultHigh() >>> 0) * 2 ** 32;
            return kind === 0 ? null : access;
        },
        retired: ()=>retired(),
        // A store's address in a space is a quadword, its high half beside the value.
        exitValue: ()=>(exitValue() >>> 0) + exitHigh() * 2 ** 32,
        exitSize: ()=>exitSize(),
        entry(){
            if (run === null)
            {
                instantiate();
            }
            return /** @type {(budget: number) => number} */ (enter);
        },
        entered: ()=>view.getUint32(index + 4, true),
        instructionAt(read, address){
            if (run === null)
            {
                instantiate();
            }
            if (readInstruction === undefined)
            {
                throw new Error('cork: this build of the interpreter tells no instruction');
            }
            return instructionBy(readInstruction, place, view, area + INSTRUCTION_AT, read,
                address);
        },
        module(){
            hot ?? instantiate();
            return hot;
        },
        turnsOf(range, interrupt = 0, runsFrom = 0){
            if (run === null)
            {
                instantiate();
            }
            if (turn === undefined || table() === null || layout.origin === undefined)
            {
                return null;
            }
            configureTurn?.(area + TURN_AT, layout.origin);
            range === undefined || configureRange?.(range);
            const { rounds, configureRounds, configureSlices, configureCalls, readCalls } = hot;
            const words = area + TURN_AT + 48;
            const stale = layout.staleSpan === undefined ? layout.tables + Tables.STALE_END
                : layout.staleSpan + 8;
            configureRounds?.(words, Math.max(layout.flagRecord ?? 0, 0), stale,
                layout.staleSpan === undefined ? stale : stale + 4, interrupt,
                layout.stackLo ?? 0, layout.stackHi ?? 0, runsFrom);
            slices[Slices.HOSTS] |= Hosts.CLOSED;
            configureCalls?.(Math.max(layout.callProfile ?? 0, 0), area + CALLS_AT);
            configureSlices?.(area + SLICES_AT, area + ENDS_AT, area + CLOCK_AT, layout.regs,
                stateBlockSize(layout));
            return { enter: turn, at: area + TURN_AT, rounds,
                words: new Int32Array(buffer, words, Rounds.WORDS), slices,
                ends: sliceEnds,
                calls: { read: readCalls, at: area + CALLS_AT + 8,
                    told: new Int32Array(buffer, area + CALLS_AT, 2).fill(0) } };
        },
        sliceEnds,
        slices,
        clock,
        instructionsRead: ()=>view.getUint32(index + 8, true),
        readAgain: ()=>(hot?.readAgain?.() ?? 0) >>> 0,
        useRecords(at){
            hot ?? instantiate();
            const { records = 0, count } = placesOf(area + TIER_OWN_AT);
            hot.configureRecords(place(at === 0 ? records : at), at === 0 ? count : MANY_RECORDS);
        },
        hotCounts: new Uint8Array(buffer, area, HOT_SLOTS),
        hotStarts: {
            still(address){
                hot ?? instantiate();
                return hot.stillHot(address) !== 0;
            },
            // Before the first run nothing has waited.
            entered: address=>void hot?.hotEntered(address),
            next: ()=>void hot?.hotSlice(),
            forget: ()=>void hot?.hotForget(),
            heldBack: ()=>hot?.hotHeldBack() ?? 0,
            room(used, room){
                hot ?? instantiate();
                return hot.hotRoom(used, room);
            },
        },
        codeReckoning: {
            made(bytes, now){
                hot ?? instantiate();
                return hot.codeMade(bytes, now);
            },
            gone: (bytes, born)=>void hot.codeGone(bytes, born),
            held: now=>hot?.codeHeld(now) ?? 0,
        },
        starts,
        startIndex: ()=>view.getUint32(index, true),
        /** Where it counts what it runs (`met_code.rs`): the five places, or five 0 for nowhere. */
        configureMet(/** @type {number[]} */ ...pages){
            hot ?? instantiate();
            hot.configureMet?.(...pages.map(place));
        },
        setStartIndex(value){
            view.setUint32(index, value >>> 0, true);
        },
        // A peer may share code only. Its instance, imported memory
        // offsets, stack and hot counters remain private to that peer.
        compiled(now = false){
            const module = now ? wasmModule(key, shared, build) : compiled.get(key);
            return module ? { source, key, module } : null;
        },
        reuse(seed){
            if (seed.key !== key || seed.source !== source
                || !(seed.module instanceof WebAssembly.Module) || compiled.has(key))
            {
                return false;
            }
            compiled.set(key, seed.module);
            return true;
        },
    };
}
