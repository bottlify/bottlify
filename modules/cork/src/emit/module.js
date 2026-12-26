/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * module - a region module's own parts, whatever emits its regions: its imports and globals
 * (`prepareModule`), the transfer between regions and the way back to the interpreter
 * (`finishModule`), and what the host and a region's code agree on: the exits, the parameters and
 * how one is entered (`enterRegion`).
 */

import { atan2 } from '../host-math.js';
import { ModuleBuilder, ValType, Body, EMPTY } from '../wasm/encoder.js';
import { importBases, helperMemory, intoTables, atState, atTables, pageFlagsAt, intoState, mmuAt }
    from './bases.js';
import { importHelpers } from './helper-imports.js';
import { flatLayout, mmuAt as mmuFrom, Tables, tablesSize, mechanismAt, Mechanism,
    transferTargetAt } from '../runtime/layout.js';
import { widthOf, WIDTH_32 } from './width.js';
import { shutTo } from '../runtime/pages.js';
import { addUndoHelper } from './undo-helper.js';
import { addGuestCall, backToCall, CallStack, beginAnswer, finishAnswer } from './calls.js';
import { I32, I64, recordOffsets } from './flags.js';
import { firstSlot, stepSlot } from './hash-slot.js';
import { ANY_TOP, TransferPath } from '../runtime/entries.js';
import { FRAME_ENTRY_BITS } from '@bottlify/cellar';

/** @typedef {import('./region.js').ModuleContext} ModuleContext */
/** @typedef {import('./region.js').ExpansionNote} ExpansionNote */

/** `i64.add`, the one 64-bit operation a profiling run's counts take. */
const I64_ADD = 0x7c;
const I64_EXTEND_U = 0xad;
const I64_EQ = 0x51;
const I64_SHR_U = 0x88;

/**
 * The host functions a module imports for the transcendentals, by name; an
 * instantiation supplies each (`mathImports()`), from `Math`.
 */
const MATH_IMPORTS = Object.freeze([
    'sin', 'cos', 'tan', 'atan2', 'exp2m1', 'log2', 'log1p', 'libm',
]);

/**
 * Enters a region function from the host: the registers a transfer between
 * regions carries in its parameters, read from the state block, and the budget
 * written there as the one the run started with.
 *
 * @param {Function} fn  the region's function
 * @param {number} label @param {number} budget
 * @param {DataView} view  over the memory the state block is in
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {number | bigint} [range]  where the process's range lies, for regions whose last
 *     parameter carries it (`Width.range`) in place of ebx: a memory64's an i64
 * @param {((label: number, budget: number, index: number) => number) | null} [doorstep]  the
 *     way in with no object made of a register (`buildHelpersModule`)
 * @param {number} [index]  the function's place in the table it goes by, or -1
 * @returns {number} the exit code
 */
export function enterRegion(fn, label, budget, view, layout, range = undefined, doorstep = null,
    index = -1)
{
    // The reads are written out rather than put in helpers: a helper's
    // closures would be most of the garbage a call into a page left to the
    // interpreter makes, entered again once per call.
    const { regs } = layout;
    if ((layout.origin ?? -1) >= 0)
    {
        view.setInt32(/** @type {number} */ (layout.origin), budget, true);
    }
    if (doorstep !== null && index >= 0)
    {
        return doorstep(label, budget, index);
    }
    if (layout.bits === 64)
    {
        // Long mode's carried registers: rcx, rdx, r8, r9 (`WIDTH_64`).
        return fn(label, budget,
            view.getBigInt64(regs + 8, true), view.getBigInt64(regs + 16, true),
            view.getBigInt64(regs + 64, true), view.getBigInt64(regs + 72, true));
    }
    return fn(label, budget,
        view.getInt32(regs, true), view.getInt32(regs + 4, true),
        view.getInt32(regs + 8, true), range ?? view.getInt32(regs + 12, true));
}

/**
 * A region's mark in the code a way out answers, above its kind and its vector of 8 bits: its
 * entry folded to 15 bits, never 0. Two entries alike in it are told apart by the instruction
 * they left at.
 *
 * @param {number} entry
 */
export const regionMark = entry=>((entry ^ entry >>> 15) & 0x7fff) || 1;

/** Where the mark begins. */
export const MARK_SHIFT = 16;

/** The import object entries for `MATH_IMPORTS`. */
export function mathImports(){
    return {
        sin: Math.sin, cos: Math.cos, tan: Math.tan, atan2,
        /** @param {number} x */
        exp2m1: x=>Math.expm1(x * Math.LN2),
        log2: Math.log2, log1p: Math.log1p, libm: libm(),
    };
}

/** `Math`'s functions `libm` calls, in `LIBM`'s order. */
const LIBM_MATHS = ['sin', 'cos', 'tan', 'atan', 'asin', 'acos', 'log', 'log10', 'exp', 'pow'];

/** This thread's `libm`, made when first asked for. @type {WebAssembly.ExportValue | null} */
let libmHere = null;

/**
 * The C runtime's transcendentals a call to one is formed as (`emit/crt.js`): one import
 * for them all, `(kind, x, y)`, as every module imports each. A wasm function that calls
 * `Math`'s own: a JS one had each double boxed on its way in and out, 48 bytes a call
 * and four times its time (Node 24.22.3).
 */
function libm(){
    if (libmHere === null)
    {
        const m = new ModuleBuilder();
        const f64 = ValType.f64;
        const imports = LIBM_MATHS.map(name=>m.importFunction('Math', name,
            m.type({ params: name === 'pow' ? [f64, f64] : [f64], results: [f64] })));
        const b = new Body();
        for (let kind = 0; kind <= imports.length; kind++)
        {
            b.block(EMPTY);
        }
        b.localGet(0).brTable(imports.map((_, kind)=>kind), imports.length);
        for (let kind = 0; kind < imports.length; kind++)
        {
            b.end();
            if (LIBM_MATHS[kind] === 'pow')
            {
                b.localGet(2);
            }
            b.localGet(1).call(imports[kind]).return();
        }
        b.end().unreachable();
        m.function(m.type({ params: [ValType.i32, f64, f64], results: [f64] }), [], b,
            { exportAs: 'libm' });
        libmHere = new WebAssembly.Instance(new WebAssembly.Module(
            /** @type {Uint8Array<ArrayBuffer>} */ (m.toBytes())),
        { Math: /** @type {any} */ (Math) }).exports.libm;
    }
    return libmHere;
}

/** `libm`'s kinds: the `crt` operations, in order; pow's base is `y`. */
export const LIBM = Object.freeze(['cisin', 'cicos', 'citan', 'ciatan', 'ciasin', 'ciacos',
    'cilog', 'cilog10', 'ciexp', 'cipow']);

/** How a run of translated code came back, as the low byte of the result. */
export const Exit = Object.freeze({
    UNTRANSLATED: 0, BUDGET: 1, TRAP: 2, HALT: 3, FAULT: 4, STALE: 5, INTERPRETED: 6,
    // A `ret` to the address a call made as a wasm call (`callReturn`) is waiting at:
    // the caller goes on there. The host never sees it.
    RETURNED: 7, WATCH: 8,
});

/**
 * The function table's index a module with `resume` calls the interpreter tier
 * in wasm through (`Runtime.interpretWith`): until the host puts the tier's
 * entry there, a function answering 0, which leaves as a miss always did.
 */
export const TIER_SLOT = 0;

/** The tier's answer at a start with an entry (`WasmExit.ENTRY` in `interp-wasm.js`). */
export const TIER_ENTRY = 8;

/**
 * The bits of a run's MMX mark (`Local.mmxTouched`). The first MMX
 * instruction of a run sets both; an `emms` clears the hold and leaves
 * the top, so the region's exit writes the one and not the other.
 */
export const MMX_HELD = 1;
export const MMX_TOP = 2;

/**
 * Past them, from this bit, the mm registers the run wrote, one bit each:
 * what its exit stores as MMX's -- a register a region writes on another path
 * than the one taken keeps its x87 view, its exact quadword included.
 */
export const MMX_WRITTEN_SHIFT = 8;

/** Local indices every region function shares. */
export const Local = Object.freeze({
    label: 0, budget: 1,
    // 2..9: eax ecx edx ebx esp ebp esi edi
    reg: 2,
    kind: 10, res: 11, op1: 12, op2: 13, cin: 14, flags: 15,
    origin: 16, eip: 17, t0: 18, t1: 19, t2: 20, addr: 21, t64: 22, t64b: 23,
    count: 24, f0: 25, f1: 26, d0: 27, d1: 28, mmxTouched: 29,
    // the page flags of the current access, and whether a store hit a code page
    pflags: 30, stale: 31,
    // the x87 top, empty mask, status and control words, and the dirty mask
    x87Top: 32, x87Empty: 33, x87Status: 34, x87Control: 35, x87Dirty: 36,
    // 37, 38, 39: three v128 scratch locals when SIMD is available; the xmm
    // and mm locals a region uses follow, then the x87 locals, per region.
    vec: 37,
});

/**
 * The function's parameters, locals 0..5: the label and the budget, then the
 * registers a transfer between regions carries rather than writing them to the
 * state block and reading them back -- eax, ecx, edx and ebx. As many as V8
 * passes in machine registers: a seventh parameter went through the stack on
 * every call and transfer, and with seventeen a direct call and its return took
 * twice what they take with six. The other four registers, the flag record and
 * the flags word stay in the state block across a transfer, a region loading
 * the registers it names and storing the ones it writes; the budget the run
 * started with is there too (`layout.origin`), the instructions retired being
 * what the run took off the budget since, added to the counter word once, when
 * it leaves for the host.
 */
export const STATE_PARAMS = 6;

/** Only the declarations and indices survive preparation. Keep room for alternating
 * table and trap imports without retaining every memory limit ever seen.
 * @type {Map<string, ReturnType<typeof declareImports>>} */
const signatures = new Map();

/** @param {ModuleContext['layout']} layout @param {ModuleContext['width']} width
 * @param {number} min @param {number | undefined} max @param {boolean} shared
 * @param {boolean} hashed @param {boolean} hasTrap */
function declareImports(layout, width, min, max, shared, hashed, hasTrap){
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', {
        min, max, shared, index64: layout.address === 'i64',
    });
    const bases = importBases(m, layout);
    if (hashed)
    {
        m.importTable('env', 'table', 0);
    }
    // The host's call channel, when the layout has a port for it: called
    // from inside a region with the state block written back, it answers
    // whether the handler moved EIP.
    const trap = !hasTrap
        ? undefined
        : m.importFunction('env', 'trap',
            m.type({ params: [ValType.i32], results: [ValType.i32] }));
    // The count is left in the state page (`layout.tsc`), as a double, exact below 2^53: one
    // given back, as a BigInt, would be an object made at every read.
    const rdtsc = m.importFunction('env', 'rdtsc',
        m.type({ params: [ValType.i32], results: [] }));
    // The transcendentals wasm has no operation for, as the host's Math.
    const unary = m.type({ params: [ValType.f64], results: [ValType.f64] });
    /** @type {Record<string, number>} the others' types, by name */
    const types = {
        atan2: m.type({ params: [ValType.f64, ValType.f64], results: [ValType.f64] }),
        libm: m.type({ params: [ValType.i32, ValType.f64, ValType.f64],
            results: [ValType.f64] }),
    };
    /** @type {Record<string, number>} */
    const math = {};
    for (const name of MATH_IMPORTS)
    {
        math[name] = m.importFunction('env', name, types[name] ?? unary);
    }
    const regionType = m.type({ params: regionParams(layout, width), results: [ValType.i32] });
    const helpers = importHelpers(m, width.bits === 64, layout.space !== undefined,
        layout.address === 'i64');
    return { prefix: m.preparedImports(), bases, trap, rdtsc, math: Object.freeze(math),
        regionType, helpers };
}

/**
 * What a region function takes: its label, the budget, the registers a transfer carries and,
 * where the process's range is placed, where.
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {import('./width.js').Width} width
 */
export const regionParams = (layout, width)=>[ValType.i32, ValType.i32,
    ...width.carried.map(()=>width.regType),
    ...width.range === undefined ? [] : [layout.address === 'i64' ? ValType.i64 : ValType.i32]];

/**
 * Prepares a module for region functions: the memory import, the flag
 * helper, the region function type.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} given  the process's
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {{ shared?: boolean, maxPages?: number }} [memory]
 * @param {{ undoLog?: boolean, hash?: boolean, trapPort?: number, leaveOut?: Set<string>,
 *     checkTransfers?: boolean, countTransfers?: boolean, wide?: boolean, narrow?: boolean,
 *     blockProfile?: boolean, precise?: boolean, place?: number, profileCalls?: boolean,
 *     resume?: boolean, callReturn?: boolean,
 *     looseStacks?: boolean, atomic?: boolean, checkReads?: boolean, flat?: boolean,
 *     watchWrites?: boolean,
 *     expansion?: ExpansionNote | null, markBlocks?: boolean, crossTailCalls?: boolean }}
 *     [options]  expansion: told every instruction's wasm bytes as it is emitted
 *     (`tools/translator/cork-asm.mjs --expansion`), in a diagnostic build only; markBlocks: each block
 *     marked for the machine code (`blockMark`), likewise; checkReads: an
 *     instruction that only reads tests its pages too, so a page the program cannot read
 *     faults (a reservation not committed, PAGE_NOACCESS) rather than reading RAM; flat:
 *     every access at its address in the RAM, no frame's entry read, which only the
 *     runtime's own variant knows to hold (the table the identity);
 *     atomic: locked instructions as wasm atomics (`locked.js`), for a process
 *     whose threads run on more than one executor; looseStacks: a store through esp alone
 *     tests no page (`emitGroupChecks`), which holds while no translated code lies on a
 *     thread's stack (the runtime's
 *     `noteStack`); undoLog:
 *     record every store's old bytes (differential builds only; part of the cache key);
 *     hash: import the host's function table and transfer through the entry hash (needs
 *     tail calls); trapPort: `out dx, eax` to it leaves with a trap exit; place: with
 *     hash, the number of regions the module will hold, which the host places in a range
 *     of the table: a transfer into the range is a direct tail call, and one out of it is
 *     counted (`finishModule`); profileCalls: indirect calls note their targets in the
 *     layout's call profile, when it has one (`callProfile`); resume: with hash, a miss
 *     of the hash runs the interpreter tier in wasm through the table's `TIER_SLOT`
 *     (`finishModule`); crossTailCalls: false
 *     for an engine whose tail call into another instance faults, a transfer out of the
 *     module (all of them where it is not placed) leaving for the host's loop
 * @returns {ModuleContext}
 */
export function prepareModule(m, given, features, memory = {}, options = {}){
    const { undoLog = false, resume = false, place = 0 } = options;
    const { context: under, limits } = moduleUnder(given, features, memory, options);
    const { layout, width, hash: hashed } = under;
    const { min, max, shared } = limits;
    const hasTrap = under.trapPort !== undefined;
    const key = `${min}/${max}/${shared}/${hashed}/${hasTrap}/${width.bits}/${width.range}`
        + `/${layout.placed === true}/${layout.shared === true}/${layout.address === 'i64'}`
        + `/${layout.space !== undefined}`;
    let signature = signatures.get(key);
    if (!signature)
    {
        signature = declareImports(layout, width, min, max, shared, hashed, hasTrap);
        if (signatures.size === 4)
        {
            signatures.delete(/** @type {string} */ (signatures.keys().next().value));
        }
        signatures.set(key, signature);
    }
    m.useImports(signature.prefix);
    const { bases, trap, rdtsc, math, regionType, helpers } = signature;
    const { materialise } = helpers;
    // Whether the module ran since the host last looked, whoever entered it: the
    // host's loop or a tail call from another module, which the host never sees.
    const entered = m.global(ValType.i32, true, 0);
    m.exportGlobal('entered', entered);
    /** @type {ModuleContext} */
    const context = { ...under, m, regionType, entered, math, rdtsc, ...bases, ...helpers };
    if (under.checkTransfers)
    {
        const { i32, i64 } = ValType;
        const hook = m.importFunction('env', 'checkTransfer',
            m.type({ params: [i32, i32, i32, i32, i32, i64], results: [] }));
        context.check = { hook, caller: m.global(i32, true, 0) };
    }
    if (hasTrap)
    {
        context.trap = trap;
    }
    if (undoLog)
    {
        context.undo = addUndoHelper(m, layout);
    }
    if (hashed)
    {
        // The transfer's index is taken before any region's, which call it;
        // its body waits for the module's last region (`finishModule`).
        context.transfer = m.reserveFunction(regionType);
        if (resume)
        {
            context.resume = addResume(m, layout, bases, materialise, context.transfer, width,
                looseInRun(context, context.flat !== true));
        }
    }
    if (hashed && place > 0)
    {
        // The base starts where no table index minus it lands in the range,
        // so the module transfers through the table until the host places it.
        const base = m.global(ValType.i32, true, 0x80000000 | 0);
        m.exportGlobal('base', base).exportGlobal('arms', m.global(ValType.i32, false, place));
        // What left the module through the table, for the host to gather a
        // module and the one it keeps transferring into (the runtime's merges).
        const crossings = m.global(ValType.i32, true, 0);
        const crossedTo = m.global(ValType.i32, true, -1);
        m.exportGlobal('crossings', crossings).exportGlobal('crossedTo', crossedTo);
        context.placed = { base, arms: place, crossings, crossedTo };
    }
    if (context.callReturn)
    {
        context.guestCall = addGuestCall(context, false);
        if (context.profileCalls)
        {
            context.sampledCall = addGuestCall(context, true);
        }
    }
    return context;
}

/**
 * What a module's regions are emitted under but for where in the module things are, which
 * whoever builds it adds (`prepareModule`, `emit-rust-module.js`); and its memory's bounds.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} given
 * @param {Parameters<typeof prepareModule>[2]} features
 * @param {{ shared?: boolean, maxPages?: number }} memory
 * @param {NonNullable<Parameters<typeof prepareModule>[4]>} options
 */
export function moduleUnder(given, features, memory,
    { undoLog = false, hash = false, trapPort, leaveOut = new Set(), countTransfers = false,
        wide = false, narrow = false, blockProfile = false, precise = false,
        profileCalls = false, callReturn = false, looseStacks = false, atomic = false,
        checkReads = false, watchWrites = false, flat = false, expansion = null,
        markBlocks = false, crossTailCalls = true, checkTransfers = false })
{
    const layout = flat ? flatLayout(given) : given;
    const width = widthOf(layout, features);
    // A region keeps the record between regions and takes the registers a
    // transfer carries as parameters: a layout with no place for the record
    // has none of the state a region leaves in the block.
    if ((layout.flagRecord ?? -1) < 0)
    {
        throw new Error('emit: a layout needs a flag record');
    }
    // Long mode's emitter keeps the vector scratch before its upper registers.
    if (width.bits === 64 && !features.simd)
    {
        throw new Error('emit: a 64-bit layout needs SIMD');
    }
    // At least the guest's RAM (a growing layout's floor), which every memory a
    // module is given holds: the host's compiler then knows a constant address
    // inside it in bounds, and compares a word there in place, where with one
    // page it loaded the word as well (a switch's table entry, x64).
    const ramPages = layout.space !== undefined ? 1
        : Math.ceil(((layout.ramBase ?? 0) + (layout.ramFloor ?? layout.ramSize)) / 65536);
    // No more than the tables' end where they lie inside the RAM (`stateAt`): such a
    // memory grows with the frames given, and holds only its tables when a module is
    // made. Elsewhere the RAM is the bound (a growing memory's floor).
    const tablesEnd = layout.shared === true ? mmuFrom(layout) + Tables.MMU_SIZE
        : layout.tables + tablesSize(layout);
    const heldPages = layout.ramFloor !== undefined ? ramPages
        : Math.min(ramPages, Math.ceil(tablesEnd / 65536));
    const max = memory.maxPages;
    const min = Math.max(1, Math.min(heldPages, max ?? heldPages));
    const shared = memory.shared ?? false;
    const hashed = hash && features.tailCalls;
    /** @type {Omit<ModuleContext, 'm' | 'regionType' | 'entered' | 'math' | 'rdtsc'
     *     | keyof ReturnType<typeof importHelpers>> & { checkTransfers?: boolean }} */
    const context = { shut: shutTo(layout, flat), given, width, layout, features, hash: hashed,
        leaveOut };
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && hashed && checkTransfers)
    {
        context.checkTransfers = true;
    }
    if (trapPort !== undefined)
    {
        context.trapPort = trapPort;
    }
    // A production bundle emits no diagnostic count, whatever it is asked.
    if (callReturn && hashed && !undoLog)
    {
        context.callReturn = true;
    }
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && countTransfers)
    {
        context.countTransfers = true;
    }
    if (wide)
    {
        context.wide = true;
    }
    else if (narrow)
    {
        context.narrow = true;
    }
    if (precise)
    {
        context.precise = true;
    }
    // A loose stack's access takes rsp's low half for its address and, in a space
    // past 4 GiB, rsp's high half with it (`stackLow`).
    else if (looseStacks && undoLog !== true)
    {
        context.looseStacks = true;
    }
    if (watchWrites)
    {
        context.watchWrites = true;
    }
    if (checkReads)
    {
        context.checkReads = true;
    }
    if (flat)
    {
        if (layout.address === 'i64' || layout.space !== undefined && layout.runBase === undefined)
        {
            throw new Error('emit: flat addressing over a memory64 or a space, whose table is'
                + ' never the identity');
        }
        context.flat = true;
    }
    if (atomic)
    {
        context.atomic = true;
    }
    if (profileCalls && (layout.callProfile ?? -1) >= 0)
    {
        context.profileCalls = true;
    }
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && blockProfile)
    {
        context.blockProfile = true;
    }
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && expansion !== null)
    {
        context.expansion = expansion;
    }
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && markBlocks)
    {
        context.markBlocks = true;
    }
    if (hashed && !crossTailCalls)
    {
        context.crossTailCalls = false;
    }
    return { context, limits: { min, max, shared } };
}

/**
 * Keep the slot address and the actual packed load so a later read cannot hide a change.
 * @param {NonNullable<ModuleContext['check']>} check @param {Body} b
 * @param {number} path @param {number} eip @param {number} slot @param {number} [packed]
 */
export function checkSlot(check, b, path, eip, slot, packed){
    b.i32const(path).globalGet(check.caller).localGet(eip).i32const(-1).localGet(slot);
    if (packed === undefined)
    {
        b.localGet(slot).load('i64', { offset: 4, align: 2 });
    }
    else
    {
        b.localGet(packed);
    }
    b.call(check.hook);
}

/**
 * Writes the module's transfer function, once every region is in it: what an
 * untranslated exit with budget left tail-calls, with its EIP in the label's
 * place and the state the regions carry. It probes the entry hash for the EIP
 * and, on a slot compiled for this x87 top or for any, tail-calls that
 * region's function with the slot's label and the budget that remains: a
 * return, an indirect jump or a call into translated code costs no crossing.
 * A miss (an empty slot met) leaves as the region would have, the carried
 * state written back. In a placed module, job i's function is at the range's
 * start plus i, and a slot naming an index of the range is a direct tail call
 * of that job's function; one outside it goes through the table, counted.
 *
 * One function a module rather than the probe in every region: the regions
 * are the smaller -- a loading phase compiles thousands of them -- and the
 * hop into it is a direct tail call, a fraction of the indirect one.
 *
 * With `resume`, a miss tail-calls the module's resume function (`addResume`)
 * once the carried state is written back, rather than leave.
 *
 * @param {ModuleContext} context
 * @param {(number | null)[]} functions  each job's function index, null for one not emitted
 */
export function finishModule(context, functions){
    const { transfer, placed, m, regionType, layout } = context;
    if (transfer === undefined)
    {
        return;
    }
    if (placed !== undefined && functions.length !== placed.arms)
    {
        throw new Error(`emit: ${functions.length} functions for ${placed.arms} arms`);
    }
    const eip = 0; // the label's parameter, the label once the slot is found
    const index = STATE_PARAMS; // the slot's index, then the arm
    const slotAt = STATE_PARAMS + 1;
    const key = STATE_PARAMS + 2;
    const looks = STATE_PARAMS + 3; // lent by the ways round the search
    const hashBase = layout.tables + Tables.HASH;
    const b = new Body();
    b.range = context.width.range ?? -1;
    /** Scratch locals for memory64 stores follow the five i32 locals. @type {number[]} */
    const locals = [ValType.i32, ValType.i32, ValType.i32, ValType.i32, ValType.i32];
    b.memory64 = helperMemory(layout, locals, STATE_PARAMS);
    const pass = ()=>{
        for (let local = 0; local < STATE_PARAMS; local++)
        {
            b.localGet(local);
        }
    };
    if (context.callReturn === true)
    {
        backToCall(context, b, eip, index);
    }
    b.block(EMPTY); // miss
    b.block(EMPTY); // found
    // An empty slot's key is 0, so EIP 0 -- a call through a null pointer --
    // would take the first empty slot it met for an entry.
    b.localGet(eip).op(I32.eqz).brIf(1);
    if (context.callReturn === true)
    {
        // A `ret` no call waited for comes here with its budget spent, too: the slice ends at
        // the return address, not in what the caller calls next.
        b.localGet(Local.budget).i32const(0).op(I32.leS).brIf(1);
    }
    firstSlot(b, eip, layout).localSet(index).i32const(0).localSet(looks);
    // The first slot before the probe's loop, which only a collision enters:
    // V8 checks the stack at every loop's head.
    const slot = (/** @type {number} */ depth)=>{
        b.localGet(index).i32const(Tables.HASH_SLOT).op(I32.mul).i32const(hashBase).op(I32.add);
        intoTables(context, b).localSet(slotAt);
        b.localGet(slotAt).load('i32').localTee(key).localGet(eip).op(I32.eq);
        b.if(EMPTY);
        // Compiled for any top, or for the one the machine has.
        b.localGet(slotAt).loadAt('i32_8u', 10).localTee(key)
            .i32const(ANY_TOP).op(I32.eq);
        b.if(ValType.i32);
        b.i32const(1);
        b.else();
        b.localGet(key);
        atState(context, b).loadAt('i32_8u', layout.x87Top).op(I32.eq);
        b.end();
        b.brIf(depth + 1);
        b.localGet(eip).localSet(key);
        b.end();
        b.localGet(key).op(I32.eqz);
        b.brIf(depth + 1);
    };
    slot(0);
    b.loop(EMPTY);
    stepSlot(b, index, looks, layout);
    slot(1);
    b.br(0);
    b.end(); // loop
    b.end(); // found
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.blockProfile)
    {
        const at = layout.tables + mechanismAt(layout, Mechanism.TRANSFER);
        atTables(context, atTables(context, b)).loadAt('i64', at).i64const(1n)
            .op(I64_ADD).storeAt('i64', at);
        // And where to, by the target's slot (`blockSlot`, computed here): the
        // address, which a collision overwrites, and the count.
        b.localGet(eip).i32const(0x9e3779b1 | 0).op(I32.mul).i32const(12).op(I32.shrU)
            .i32const(Tables.TRANSFER_SLOT).op(I32.mul);
        intoTables(context, b).localTee(key);
        b.localGet(eip).storeAt('i32', layout.tables + transferTargetAt(layout, 0));
        b.localGet(key).localGet(key)
            .loadAt('i32', layout.tables + transferTargetAt(layout, 0) + 4)
            .i32const(1).op(I32.add)
            .storeAt('i32', layout.tables + transferTargetAt(layout, 0) + 4);
    }
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.countTransfers)
    {
        const at = layout.tables + Tables.TRANSFERS;
        atTables(context, atTables(context, b)).loadAt('i32', at).i32const(1)
            .op(I32.add).storeAt('i32', at);
    }
    /** What left the module through the table, for the runtime's merges. */
    const crossed = ()=>{
        if (placed !== undefined)
        {
            b.globalGet(placed.crossings).i32const(1).op(I32.add).globalSet(placed.crossings);
            b.localGet(slotAt).loadAt('i32', 4).globalSet(placed.crossedTo);
        }
    };
    if (context.crossTailCalls === false)
    {
        // HACK until iOS ships https://github.com/WebKit/WebKit/pull/76671:
        // an engine whose tail call into another instance faults (iOS 27's
        // JavaScriptCore, WebKit bug 325447) has a region of another module
        // entered by the host's loop, as a miss is -- only not through the
        // tier's resume, which would find the region and come straight back.
        // A region of this module, placed, is still a direct tail call below.
        if (placed !== undefined)
        {
            b.localGet(slotAt).loadAt('i32', 4).globalGet(placed.base).op(I32.sub)
                .i32const(placed.arms).op(I32.geU);
            b.if(EMPTY);
        }
        crossed();
        writeCarried(context, b, eip);
        b.i32const(Exit.UNTRANSLATED).return();
        if (placed !== undefined)
        {
            b.end();
        }
    }
    // Long mode's empty functions are entered as any other: their `ret` pops a
    // quadword, which `emptyReturn` does not read.
    if (context.callReturn === true && context.width.bits === 32)
    {
        emptyReturn(context, b, slotAt, key);
    }
    // When checked, dispatch with the very index and label the observer saw.
    const word = STATE_PARAMS + locals.length;
    if (context.check)
    {
        locals.push(ValType.i64);
        b.localGet(slotAt).load('i64', { offset: 4, align: 2 }).localSet(word);
        checkSlot(context.check, b, TransferPath.tail, eip, slotAt, word);
        b.localGet(word).i64const(32n).op(I64.shrU).op(I64.wrap).i32const(0xffff).op(I32.and);
    }
    else
    {
        b.localGet(slotAt).loadAt('i32_16u', 8);
    }
    b.localSet(eip);
    const tableIndex = ()=>context.check ? b.localGet(word).op(I64.wrap)
        : b.localGet(slotAt).loadAt('i32', 4);
    if (placed !== undefined)
    {
        // V8's indirect tail call costs several times a direct one, and more
        // the more modules there are.
        const { arms } = placed;
        tableIndex().globalGet(placed.base).op(I32.sub)
            .localTee(index).i32const(arms).op(I32.ltU);
        b.if(EMPTY);
        b.block(EMPTY); // the table's way, for a job not emitted
        for (let i = 0; i < arms; i++)
        {
            b.block(EMPTY);
        }
        b.localGet(index);
        b.brTable(functions.map((fn, i)=>(fn === null ? arms : i)), arms);
        for (let i = 0; i < arms; i++)
        {
            b.end();
            const fn = functions[i];
            if (fn !== null)
            {
                pass();
                b.returnCall(fn);
            }
        }
        b.end(); // the table's way
        b.else();
        crossed();
        b.end();
    }
    if (context.crossTailCalls === false)
    {
        // Only a job of this module not emitted comes here: what is at its index may be
        // another instance's. `eip` holds the label by now.
        b.localGet(slotAt).load('i32').localSet(eip);
        writeCarried(context, b, eip);
        b.i32const(Exit.UNTRANSLATED).return();
    }
    else
    {
        pass();
        tableIndex();
        b.returnCallIndirect(regionType, 0);
    }
    b.end(); // miss
    writeCarried(context, b, eip);
    if (context.resume !== undefined)
    {
        b.localGet(Local.budget).returnCall(context.resume);
    }
    else
    {
        b.i32const(Exit.UNTRANSLATED);
    }
    m.function(regionType, locals, b, { at: transfer });
}

/**
 * What a region's parameters carry, into the state block as its epilogue writes it
 * (`storeCarriedState`): the registers - the rest, the record and the flags word the region
 * left there - EIP and the count, the run's budget restarting from here for a resume that
 * goes on.
 *
 * @param {ModuleContext} context @param {Body} b @param {number} eip  the i32 local
 */
export function writeCarried(context, b, eip){
    const { layout, width } = context;
    const origin = /** @type {number} */ (layout.origin);
    width.carried.forEach((r, i)=>{
        atState(context, b).localGet(Local.reg + i)
            .storeAt(width.bits === 64 ? 'i64' : 'i32', layout.regs + r * width.slot);
    });
    storeIp(context, b, eip);
    atState(context, b);
    atState(context, b).loadAt('i32', layout.counter);
    atState(context, b).loadAt('i32', origin).op(I32.add)
        .localGet(Local.budget).op(I32.sub);
    b.storeAt('i32', layout.counter);
    atState(context, b).localGet(Local.budget).storeAt('i32', origin);
}

/**
 * EIP into the state block, and as the previous one where the layout keeps
 * it: long mode's RIP a quadword, the window's address zero-extended.
 *
 * @param {ModuleContext} context @param {Body} b @param {number} eip  the i32 local
 */
export function storeIp(context, b, eip){
    const { layout } = context;
    const long = context.width.bits === 64;
    for (let k = 0; k < (layout.previousIp >= 0 ? 2 : 1); k++)
    {
        const offset = k === 0 ? layout.eip : layout.previousIp;
        atState(context, b).localGet(eip);
        if (long)
        {
            // A code block's offset into RIP (`codeBase`).
            b.op(I64_EXTEND_U);
            if (layout.codeBase)
            {
                b.i64const(BigInt(layout.codeBase)).op(0x84);
            }
            b.storeAt('i64', offset);
        }
        else
        {
            b.storeAt('i32', offset);
        }
    }
}

/**
 * In the transfer, at a slot whose entry is a function that does nothing (`emptyCode`, the
 * slot's byte 11): that function's `ret`, done here when it returns to the wasm call waiting
 * at the top of the call stack (`callAndReturn`) -- the return address the call pushed read
 * back from the guest's stack, on pages the program can read, and found to be the one the
 * call waits at. Then as `finishAnswer` leaves it: the call taken off the
 * stack, `esp` past the address and the bytes the `ret` pops, the registers the parameters
 * carry in the state block beside the rest the caller left there, and the budget less the
 * instructions run (the jumps and the `ret`) where the caller reads it. The flags, the x87
 * and the memory are as the call left them, as the function would leave them. A `ret` to
 * anywhere else -- a jump into the function, a return address rewritten -- enters the region
 * as before.
 *
 * @param {ModuleContext} context @param {Body} b @param {number} slotAt @param {number} code
 */
function emptyReturn(context, b, slotAt, code){
    const { layout } = context;
    const esp = STATE_PARAMS + 3;
    const depth = STATE_PARAMS + 4;
    const flags = pageFlagsAt(layout);
    b.localGet(slotAt).loadAt('i32_8u', 11).localTee(code);
    b.if(EMPTY);
    atState(context, b).loadAt('i32', layout.regs + CallStack.DEPTH).localTee(depth);
    b.if(EMPTY);
    atState(context, b).loadAt('i32', layout.regs + 16).localTee(esp);
    b.i32const(12).op(I32.shrU).loadAt('i32_8u', flags);
    b.localGet(esp).i32const(3).op(I32.add).i32const(12).op(I32.shrU)
        .loadAt('i32_8u', flags);
    b.op(I32.or).i32const(context.shut).op(I32.and).op(I32.eqz);
    // A return address spanning two frames needs the ordinary return path.
    b.localGet(esp).i32const(0xffff).op(I32.and).i32const(0xfffc).op(I32.leU)
        .op(I32.and);
    b.if(EMPTY);
    b.localGet(depth).i32const(2).op(I32.shl);
    intoState(context, b).loadAt('i32', layout.regs + CallStack.STACK - 4);
    // Both pages were checked above, including the readable page of a mixed frame.
    if (context.flat === true)
    {
        b.localGet(esp).loadAt('i32', layout.ramBase);
    }
    else if (layout.entryBytes === 8)
    {
        // A memory64's place: esp widened, its frame's 8-byte delta added.
        b.localGet(esp).op(I64_EXTEND_U).localGet(esp).i32const(16).op(I32.shrU).i32const(3)
            .op(I32.shl).loadAt('i64', mmuAt(layout)).i64const(BigInt(~FRAME_ENTRY_BITS))
            .op(I64.and).op(I64.add).load('i32', { offset: layout.ramBase, place: true });
    }
    else
    {
        b.localGet(esp).localGet(esp).i32const(16).op(I32.shrU).i32const(2).op(I32.shl)
            .loadAt('i32', mmuAt(layout)).i32const(~FRAME_ENTRY_BITS).op(I32.and)
            .op(I32.add).loadAt('i32', layout.ramBase);
    }
    b.op(I32.eq);
    b.if(EMPTY);
    if (context.check)
    {
        checkSlot(context.check, b, TransferPath.empty, Local.label, slotAt);
    }
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.blockProfile)
    {
        const at = layout.tables + mechanismAt(layout, Mechanism.EMPTY_RETURN);
        atTables(context, atTables(context, b)).loadAt('i64', at).i64const(1n)
            .op(I64_ADD).storeAt('i64', at);
    }
    // The low six bits are the dwords popped plus one: the return address's and the rest.
    atState(context, b).localGet(esp).localGet(code).i32const(63).op(I32.and).i32const(2)
        .op(I32.shl).op(I32.add).storeAt('i32', layout.regs + 16);
    beginAnswer(context, b, depth);
    b.localGet(Local.budget).localGet(code).i32const(6).op(I32.shrU).i32const(1).op(I32.add)
        .op(I32.sub);
    finishAnswer(context, b);
    b.end();
    b.end();
    b.end();
    b.end();
}

/**
 * Whether the esp pushed lies off the thread's stack as `writeStackBounds` names it, its top
 * still on it, in its place.
 *
 * @param {Body} b @param {import('./bases.js').Bases} bases
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
export function offStack(b, bases, layout){
    const stackLo = /** @type {number} */ (layout.stackLo);
    atState(bases, b).loadAt('i32', stackLo).op(I32.sub);
    atState(bases, b).loadAt('i32', /** @type {number} */ (layout.stackHi));
    atState(bases, b).loadAt('i32', stackLo).op(I32.sub).op(I32.gtU);
}

/**
 * The function a module's transfer tail-calls on a miss of the hash, with the
 * budget left, the state written back into the block: it runs the interpreter
 * tier in wasm in place of leaving, through the table's `TIER_SLOT` -- the flag
 * record folded into the word the tier reads, the tier run from EIP -- and where
 * the tier stops at a start with an entry it tail-calls the transfer with the
 * state the block holds, charged what the tier retired, to probe for it.
 * Anything else the tier stops for -- a hot start, a trap, a fault, a store into
 * code, an instruction it leaves, the budget -- leaves with `INTERPRETED` and the
 * tier's code, for the host to answer as it answers the tier's own runs; the
 * slot's function before the host installs the tier answers 0, a miss as
 * before. A function of its own rather than code in the transfer, which every
 * transfer runs through: a call there, taken or not, slowed the transfers of
 * cork-bench's calls workloads.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {import('./bases.js').Bases} bases
 * @param {number} materialise @param {number} transfer
 * @param {import('./width.js').Width} [width]
 * @param {boolean} [inRun]  its regions' accesses through esp are plain (`looseInRun`)
 * @returns {number} the function's index
 */
function addResume(m, layout, bases, materialise, transfer, width = WIDTH_32, inRun = false){
    const record = /** @type {number} */ (layout.flagRecord);
    const budget = 0, code = 1, left = 2;
    const tierType = m.type({ params: [ValType.i32], results: [ValType.i32] });
    const b = new Body();
    const locals = [ValType.i32, ValType.i32];
    b.memory64 = helperMemory(layout, locals, 1);
    // The record folded into the word, as `eflagsOf` folds it for the tier's own runs:
    // the kind, the result, the operands and the carry in, long mode's quadwords.
    const at = recordOffsets(layout);
    const value = width.bits === 64 ? 'i64' : 'i32';
    atState(bases, b).loadAt('i32', record + at.kind).localTee(code);
    b.if(EMPTY);
    atState(bases, b).localGet(code);
    for (const field of [at.res, at.op1, at.op2])
    {
        atState(bases, b).loadAt(value, record + field);
    }
    atState(bases, b).loadAt('i32', record + at.cin);
    atState(bases, b).loadAt('i32', layout.eflags);
    b.call(materialise).storeAt('i32', layout.eflags);
    atState(bases, b).i32const(0).storeAt('i32', record);
    b.end();
    b.localGet(budget).i32const(TIER_SLOT).callIndirect(tierType, 0).localTee(code);
    b.op(I32.eqz);
    b.if(EMPTY);
    b.i32const(Exit.UNTRANSLATED).return();
    b.end();
    // What remains of the budget, where the tier stopped at an entry.
    b.localGet(budget).localGet(code).i32const(8).op(I32.shrU).op(I32.sub).localSet(left);
    b.localGet(code).i32const(0xff).op(I32.and).i32const(TIER_ENTRY).op(I32.eq)
        .localGet(left).i32const(0).op(I32.gtS).op(I32.and);
    if (inRun)
    {
        // The tier may have moved esp off the thread's stack, where a region's plain stores
        // are not to go.
        const esp = layout.regs + 4 * width.slot;
        atState(bases, b).loadAt('i32', esp);
        offStack(b, bases, layout);
        if (width.bits === 64)
        {
            atState(bases, b).loadAt('i32', esp + 4).op(I32.or);
        }
        b.op(I32.eqz).op(I32.and);
    }
    if (layout.space !== undefined)
    {
        // A space's tier runs both code blocks (`spaceLayout`): an entry
        // in the other block is its runtime's, which the host goes to.
        atState(bases, b).loadAt('i64', layout.eip).i64const(32n).op(I64_SHR_U)
            .i64const(BigInt(layout.codeBase ?? 0) >> 32n).op(I64_EQ).op(I32.and);
    }
    b.if(EMPTY);
    // The run goes on from what is left, counted from here.
    atState(bases, b).localGet(left)
        .storeAt('i32', /** @type {number} */ (layout.origin));
    atState(bases, b).loadAt('i32', layout.eip);
    b.localGet(left);
    for (const r of width.carried)
    {
        atState(bases, b).loadAt(value, layout.regs + r * width.slot);
    }
    if (width.range !== undefined)
    {
        b.rangePlace();
    }
    b.returnCall(transfer);
    b.end();
    b.localGet(code).i32const(0xff).op(I32.and).i32const(8).op(I32.shl)
        .i32const(Exit.INTERPRETED).op(I32.or);
    return m.function(tierType, locals, b);
}

/**
 * What a region may no longer take for granted of the frames, one bit each: the stack in one
 * run of them, the frames its code addresses fixed, its memory in the space's one run
 * (`inRun`), whose region reads the frame table, or no closed page in a frame it reads there.
 */
export const FrameFallback = Object.freeze({ STACK: 1, FIXED: 2, TABLE: 4, CLOSED: 8 });

/**
 * Whether accesses through esp are plain ones in a space's one run (`flatLayout`): esp is held
 * to what the run's memory reaches wherever it is moved anywhere, not at each access.
 *
 * @param {ModuleContext} context @param {boolean} framed  the frame table is read
 */
export const looseInRun = (context, framed)=>!framed && context.looseStacks === true
    && context.layout.runBase !== undefined;
