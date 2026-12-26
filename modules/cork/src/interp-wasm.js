/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter tier in wasm, over cork's own memory: `interp-wasm.c`, built
 * by `scripts/build-interp-wasm.mjs` into `interp-wasm.bytes.js`.
 *
 * It runs instructions straight from guest memory, decoded as they are met, with the flags kept
 * lazy, x87 and SSE as `ir-x87.js` and `ir-simd.js` model them. Records and closures made of code
 * run a handful of times, and their garbage, were most of what it cost in JavaScript (`interp.js`,
 * the reference it is tested against). What it has no code for `run` answers as
 * `WasmExit.UNSUPPORTED`, eip at the instruction, nothing of it run.
 *
 * It keeps the counts of hot starts and the ring of recent ones past the tables
 * (`WASM_INTERPRETER_AREA` bytes), and looks a jump's target up in the entry hash translated code
 * probes: a start with a region leaves the run.
 *
 * Over a 64-bit layout it is the same source built with LONG defined, whose reference is `ir64.js`.
 * Over a space past 4 GiB (`spaceLayout`) SPACE is defined too: an address is a quadword whole, its
 * frame found by it, and code is known to the hash, the counts and the ring by its offset in the
 * code block, as the translator knows it.
 */

import { bufferReaching } from '@bottlify/cellar';
import { eflagsOf } from './emit/flags.js';
import { atan2 } from './host-math.js';
import { Tables, codeRangesAt, mmuAt, pageFlagsAt, stateBlockSize } from './runtime/layout.js';
import { cpuidLeaf, topologyOf } from './cpuid.js';
import { withSharedMemoryImport } from './wasm/shared-import.js';
import { CallStack } from './runtime/state-places.js';
import { INSTRUCTION_READER_BYTES, loadInstructionReader } from './instruction-reader.js';

/** How a run of the tier ended. `interp-wasm.c` has the same numbers. */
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
    /** A jump's target reached the hot threshold or a power of two past it: eip is the
     * target, `exitValue` its count. */
    HOT: 7,
    /** A jump's target has an entry in the hash: eip is the target. */
    ENTRY: 8,
    /** A `popf` or an `iret` that leaves TF set retired: the host steps from the next on. */
    STEP: 9,
});

/** `faultKind`'s of an access that would write: FAULT_WRITES in `interp-wasm.c`. */
const FAULT_WRITES = 2;

/** Hot-count slots: a byte for every four bytes of four megabytes of code, wrapping there. A
 * game's level uses some 40 to 130 thousand (Doom 3's demo, System Shock's), 2 % of the one's
 * starts and 8 % of the other's sharing a slot: that such a one ran, which forming goes by
 * (`seenWith`), may be the word of code four megabytes away. */
export const HOT_SLOTS = 1 << 20;
/** Starts the ring of recent ones holds. */
const RING_STARTS = 256;
/** Where the instruction reader's bytes lie in the area: past the counts, the ring, the ring's
 * next index and what the tier's runs from translated code have retired. */
export const INSTRUCTION_READER_AT = HOT_SLOTS + RING_STARTS * 4 + 16;
/** Bytes the tier keeps past the tables. */
export const WASM_INTERPRETER_AREA = INSTRUCTION_READER_AT + INSTRUCTION_READER_BYTES;
/** The sizes of table `interpretedMisses` counts for, in places, and the bytes it takes past the
 * area: `Counted` in `interp-wasm.c`. */
const COUNTED_PLACES = [14, 15, 16, 17].map(shift=>1 << shift);
const COUNTED_HEAD = 64;
export const INTERPRETED_MISSES_BYTES = COUNTED_HEAD
    + 4 * (COUNTED_PLACES.reduce((all, places)=>all + places, 0) + (1 << 20));
/** Bytes an executor keeps for an instance's data and stack, its statics: the module is
 * position-independent, so each executor's instance has its own (the build fails past it). */
export const WASM_INTERPRETER_STATICS = 12288;
/** Where they lie from an executor's state block: in the page it keeps below guest RAM. */
export const WASM_INTERPRETER_STATICS_AT = 4096;
/** Of them, the stack's, below the top. */
export const WASM_INTERPRETER_STACK = 8192;

/** The transcendentals the module imports: the host's, as the JavaScript
 * interpreter's and translated code's are, so every tier computes the same. */
const HOST_MATH = Object.freeze({
    sin: Math.sin, cos: Math.cos, tan: Math.tan, atan2, expm1: Math.expm1,
    log2: Math.log2, log1p: Math.log1p,
});

/** The word `rdrand` fills. */
const RANDOM = new Uint32Array(1);

/** The builds, by name, each in a file of its own: a process runs one of them. */
const BUILDS = {
    '32': ()=>import('./interp-wasm.bytes.js'), '64': ()=>import('./interp-wasm64.bytes.js'),
    space: ()=>import('./interp-wasm-space.bytes.js'),
    // A memory64's (MEMORY64, wasm64): its places i64.
    '32m64': ()=>import('./interp-wasm-m64.bytes.js'),
    spaceM64: ()=>import('./interp-wasm-space-m64.bytes.js'),
};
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
    await (shape ? loadInstructionReader(shape.address)
        : Promise.all([loadInstructionReader('i32'), loadInstructionReader('i64')]));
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
 *     area: number, statics: number, hotThreshold: number, trapPort?: number,
 *     parkBase: number, atomic?: boolean, counted?: number, lowHash?: number,
 *     bring?: (frame: number, code: number) => boolean, rdtsc?: (budget: number) => void,
 *     ports?: Pick<NonNullable<import('./ir.js').EvalState['ports']>, 'read' | 'write'>,
 *     playing?: () => number | undefined }} options
 *     area: where the tier's `WASM_INTERPRETER_AREA` bytes lie; statics: where the
 *     instance's `WASM_INTERPRETER_STATICS` bytes, its data and stack, lie; parkBase: the
 *     park loop's address, whose jumps the ring leaves out;
 *     counted: where `INTERPRETED_MISSES_BYTES`, zeroed, are for the diagnostic;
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
export function createWasmInterpreter({ memory, layout, area, statics, hotThreshold,
    trapPort, parkBase, atomic = false, counted = -1, lowHash = 0, bring = ()=>false,
    rdtsc = ()=>{}, ports, playing = ()=>undefined })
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
        || area + WASM_INTERPRETER_AREA > memory.buffer.byteLength
        || statics + WASM_INTERPRETER_STATICS > memory.buffer.byteLength)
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
    /** @type {((budget: number) => number) | null} */
    let enter = null;
    const shared = typeof SharedArrayBuffer === 'function'
        && memory.buffer instanceof SharedArrayBuffer;
    const build = buildOf(layout);
    const { SOURCE_SHA256: source } = bytesOf(build);
    const key = `${build}${shared ? 's' : ''}`;
    /** `cpuid` of the leaf in eax and the subleaf in ecx, into the registers where they lie. */
    const answerCpuid = ()=>{
        const width = long ? 8 : 4;
        const at = (/** @type {number} */ r)=>layout.regs + r * width;
        const { eax, ebx, ecx, edx } = cpuidLeaf(view.getUint32(at(0), true),
            view.getUint32(at(1), true), topologyOf(layout, playing()));
        for (const [r, value] of [[0, eax], [1, ecx], [2, edx], [3, ebx]])
        {
            view.setUint32(at(r), value, true);
            long && view.setUint32(at(r) + 4, 0, true);
        }
    };
    const instantiate = ()=>{
        const exports = /** @type {any} */ (new WebAssembly.Instance(wasmModule(key, shared, build), {
            env: {
                memory, ...HOST_MATH,
                bring: (/** @type {number} */ frame, /** @type {number} */ code)=>
                    (bring(frame, code) ? 1 : 0),
                rdtsc,
                cpuid: answerCpuid,
                random: ()=>crypto.getRandomValues(RANDOM)[0],
                portIn: (/** @type {number} */ port, /** @type {number} */ size)=>
                    ports?.read(port, size) ?? -1,
                portOut: (/** @type {number} */ port, /** @type {number} */ size,
                    /** @type {number} */ value)=>ports?.write(port, size, value >>> 0),
                __memory_base: pointer(statics),
                __stack_pointer: pointer(statics + WASM_INTERPRETER_STATICS, true),
                __table_base: pointer(0),
                // A wasm64 build's table is a table64, as its memory is.
                __indirect_function_table: new WebAssembly.Table(/** @type {any} */ ({
                    initial: m64 ? 0n : 0, element: 'anyfunc',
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
        exports.configureFloat(place(layout.x87), place(layout.x87Top), place(layout.x87Empty),
            place(layout.x87Control), place(layout.x87Status), place(layout.xmm),
            place(layout.mxcsr));
        exports.configureEntry(place(layout.counter), place(layout.regs + CallStack.WORK));
        // Zero is no place: the block's first word is a register, never the marks.
        exports.configureExact(place(layout.x87Exact ?? 0));
        exports.configureAtomic(atomic ? 1 : 0);
        exports.configureCount(place(Math.max(counted, 0)));
        exports.configureShared(place(layout.tsc), place(Math.max(layout.lockWord ?? 0, 0)));
        ({ retired, exitValue, exitSize, enter, step, faultKind, faultLow, faultHigh,
            shadowed } = exports);
        run = /** @type {(budget: number) => number} */ (exports.run);
        return run;
    };
    const buffer = bufferReaching(memory, Math.max(area + WASM_INTERPRETER_AREA,
        counted < 0 ? 0 : counted + INTERPRETED_MISSES_BYTES,
        layout.regs + stateBlockSize(layout)));
    const view = new DataView(buffer);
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
        fault: ()=>(faultKind() === 0 ? null : { write: faultKind() === FAULT_WRITES,
            address: (faultLow() >>> 0) + (faultHigh() >>> 0) * 2 ** 32 }),
        retired: ()=>retired(),
        misses(){
            const word = (/** @type {number} */ k)=>Number(
                view.getBigUint64(counted + 8 * k, true));
            return { steps: word(0), first: word(1), addresses: view.getUint32(counted + 48, true),
                missed: Object.fromEntries(COUNTED_PLACES.map((places, k)=>
                    [places, word(2 + k)])) };
        },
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
        hotCounts: new Uint8Array(buffer, area, HOT_SLOTS),
        starts,
        startIndex: ()=>view.getUint32(index, true),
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
