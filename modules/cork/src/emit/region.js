/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region becomes one wasm function.
 *
 * The function takes the label of the block to enter, the slice's
 * instruction budget and the machine state a transfer carries
 * (`STATE_PARAMS`), and answers how it left. Its shape:
 *
 *     prologue      what the parameters do not carry loaded into locals
 *     block $out
 *       loop $dispatch
 *         block ... block   one nested block per basic block, innermost first
 *           br_table label
 *         end  block 0's code: instructions, then its exit
 *         end  block 1's code ...
 *       end
 *     end
 *     epilogue      locals written back to the state block; the exit kind returned
 *
 * A jump forward to another block of the region is a branch out of that
 * block's wasm block, whose end its code follows. A jump backward sets the
 * label and branches back to the dispatch loop, charging the instructions
 * retired since the last charge against the budget and leaving with `budget`
 * when it is spent: only a backward jump can close a loop. A block that falls
 * through to the block emitted right after it does nothing at all. The
 * blocks are in the order of the control flow rather than of their
 * addresses (`planStructure`), the region's
 * loops are wasm loops a jump back to the head branches to, and the blocks
 * inside a loop are entered from outside through a second function of their
 * copies (`emitCopies`); only other backward jumps take the dispatch. Anything
 * the region cannot continue -- a return, an indirect
 * jump, a call, an instruction the emitter does not translate -- writes the
 * next address into the state and leaves with `untranslated`, for the host
 * to run on the other executor or to dispatch to another region.
 *
 * Arithmetic flags are lazy (`flags.js`): an instruction records its
 * operation and operands, a reader in the same block computes the flag it
 * needs from the record, and the record is folded into the flags word only
 * where a whole word is needed. A dead-flag pass per block skips the record
 * for an instruction whose flags nothing reads before the next writer.
 */

import { CF, DF, PF, ZF, ARITH_FLAGS } from '../decode/table.js';
import { flagsApart, flagsChanged, flagsDefined, flagsRead, flagsUndefined, flagsWritten }
    from '../decode/flag-word.js';
import { Body, EMPTY, LocalTypes, ModuleBuilder, RANGE_GLOBAL, ValType, leb128Length, signedLength,
    tableEnd, tableStart } from '../wasm/encoder.js';
import { localSet } from '../wasm/local-set.js';
import {
    ARITH, CARRY_IN_WORD, I32, I64, Kind, MASKS, RECORD_ABSENT, eagerFlagsOf, emitCondition,
    emitFlag, kindOf, recordOffsets, widthCode,
} from './flags.js';
import { firstSlot, stepSlot } from './hash-slot.js';
import { CallStack, addGuestCall, backToCall, beginAnswer, countReturn, finishAnswer }
    from './calls.js';
import { emitInstruction, keepSwitchIndex, profileCall } from './integer.js';
import { copyLoopOf, emitCopyAtOnce, emitIndexedCopyAtOnce, indexedCopyOf } from './copy-loop.js';
import {
    addUndoHelper, armFixed, describeAccesses, emitGroupChecks, emitStaleExit, emitStreamWindow,
    forgetAligned,
    fixedFrameMiss, isStackPointer, leftUnwritten,
    planLoop, planInTables, WindowPlan, ramAlways, readsWrapped,
    registersChanged,
    stackWindow,
    HOST_OPS, MADE, RARE, FAR, FIXED_FRAME_MISS, FRAME_REACH, STACK_FRAME_MISS, fixedEnd,
} from './memory.js';
import { RegisterValues } from './register-values.js';
import { KeptList, emptyPlaces } from '../kept-list.js';
import { importHelpers } from './helpers.js';
import { LONG_SCRATCH, WIDTH_32, registerLocal, shiftCountMask, widthOf } from './width.js';
import { atState, atTables, baseOf, importBases, intoState, intoTables, memory64Of, mmuAt,
    offsetPast, helperMemory, deltaType,
    pageFlagsAt, usedAt } from './bases.js';
import { Mechanism, NULL_RANGE, STACK_SLACK, Tables, WIDEST, blockProfileAt, blockSlot,
    flatLayout, mechanismAt,
    ENTERED_NOW, mmuAt as mmuFrom, tablesSize, transferTargetAt, usedSlot }
    from '../runtime/layout.js';
import { shutTo } from '../runtime/pages.js';
import { closeTables, f64Table, giveUp, fillWords, i32Table, lastingI32Table, LastingWords, listOf,
    openTables, optionalTables, u16Table, u8Table, wordTable }
    from './workspace.js';
import { FRAME_ENTRY_BITS } from '@bottlify/cellar';
import { ANY_TOP, TransferPath } from '../runtime/entries.js';

/** `i64.add`, the one 64-bit operation a profiling run's counts take. */
const I64_ADD = 0x7c;
const I64_EXTEND_U = 0xad;
const I64_LT_U = 0x54;
const I64_EQ = 0x51;
const I64_NE = 0x52;
const I64_SHR_U = 0x88;
const I64_WRAP = 0xa7;
const I32_REINTERPRET_F32 = 0xbc;
const I32_EXTEND16_S = 0xc1;
const I64_REINTERPRET_F64 = 0xbd;
import { BlockEdges, FLAGS, JUMP, TEST } from './edges.js';
import { owedInto, owesBytes, touch, writesLow } from './low-bytes.js';
import { SITE, callsOut, guestOf, inlineReturns, sited, withBlocks } from '../region.js';
import {
    analyseX87, floatCondition, prepareX87, sameState, x87BlockEnd, x87BlockStart,
    x87Edge, x87EntryCheck, x87Epilogue, x87LoadRegisters, x87Normalise,
    x87Prologue, x87StoreRegisters, x87DropExact, instructionFacts,
} from './x87.js';
import { isX87 } from './x87-stack.js';
import { atan2 } from '../host-math.js';

/** @typedef {import('./workspace.js').Words} Words */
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

/** @typedef {import('../wasm/local-set.js').LocalSet} LocalSet */

/**
 * A guest call a block ends with, made as a wasm call (`callAndReturn`): the block and the locals
 * it wrote before the call. Under `planPaths` also what that code wrote on every way to the call
 * (`must`), what the code after it reads before writing (`after`) and what it reloads
 * (`reloads`); without, whether it empties the record (`emptied`).
 *
 * @typedef {{ number: number, block: number, written: LocalSet, must: LocalSet | undefined,
 *     previous: CallSite | undefined, exposed: LocalSet | undefined,
 *     after: LocalSet | undefined, reloads: LocalSet | undefined, emptied: boolean }} CallSite
 */

/**
 * A block or the stretch after a call shares exposed reads with its copies.
 * Only writes no branch skips count towards `must`. The first way out
 * freezes their contribution to the block's kill set.
 *
 * @typedef {{ block: number, exposed: LocalSet, must: LocalSet,
 *     frozen: boolean, after: CallSite | null, entry: boolean }} Segment
 */

/**
 * A place that writes registers back to the state block without a call: a way
 * out through the shared epilogue (`exit`), a `ret` back to its call
 * (`returnOut`), or a trap's whole store. `written` and `must` as a
 * call site's; `stores` what `planPaths` has it store.
 *
 */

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

/**
 * The kinds of way out a region's epilogue stores for (`planPaths`): all it
 * writes, and the sets of locals most of its ways out need. Each kind's stores
 * are written once in the epilogue, the kinds joining after them.
 */
const EXIT_KINDS = 8;

// Only scratch can have several types in one function. Numeric wasm types
// run down from i32 to v128.
const LOCAL_USES = { scratch: 0, second: 5, whole: 10, address: 11, to: 12, from: 13,
    runAt: 14, runEnd: 15, runDelta: 16, stackLimit: 17, stackMissed: 18, frameEntry: 19,
    fixedBits: 20, frameMiss: 21, runAway: 22, crtSize: 23, stackFrom: 24, stackRoom: 25,
    runTop: 26, switchIndex: 27, stackWas: 28, rangeBase: 29,
    stateBase: 30, tablesBase: 31 };

/** The mark of the region's end, before its epilogue (`markBlock`). */
export const BLOCK_MARK_END = 0xfff;
/** The copy a switch's case arm is marked with (`markArm`): one arm runs a turn, not all. */
export const BLOCK_MARK_ARM = 0xf;
/**
 * Where in the state page a block's mark is stored: short of `nanFirst` and in no
 * field, past the 32-bit state block, in the 64-bit one's unused tail.
 */
const BLOCK_MARK_AT = 1020;

/**
 * A block's mark as a diagnostic build stores it (`markBlocks`): a constant no
 * translation otherwise holds, its low twelve bits the block and the four above
 * them its copy.
 *
 * @param {number} index @param {number} copy
 */
const blockMark = (index, copy)=>(0x6b5a0000 | (copy & 0xf) << 12 | index & 0xfff) >>> 0;
/**
 * A region's record fields as the state block keeps them between regions:
 * each local, its offset in the record (`recordOffsets`) and whether long
 * mode's i64.
 *
 * @param {32 | 64} bits
 */
function recordFieldsAt(bits){
    const offsets = recordOffsets({ bits });
    const wide = bits === 64;
    return Object.freeze([
        { local: Local.kind, offset: offsets.kind, wide: false },
        { local: Local.res, offset: offsets.res, wide },
        { local: Local.op1, offset: offsets.op1, wide },
        { local: Local.op2, offset: offsets.op2, wide },
        { local: Local.cin, offset: offsets.cin, wide: false },
    ]);
}
const RECORD_FIELDS = recordFieldsAt(32);
const RECORD_FIELDS_64 = recordFieldsAt(64);

/** The flag locals, in the shape the formulas take. */
const FLAG_LOCALS = Object.freeze({ kind: Local.kind, res: Local.res, op1: Local.op1,
    op2: Local.op2, cin: Local.cin, flags: Local.flags, wide: false });
const FLAG_LOCALS_64 = Object.freeze({ ...FLAG_LOCALS, wide: true });

/** What a flag record holds, one a kind and width code. @type {{ kind: number, width: number }[]} */
const RECORDS = Array.from({ length: 4 * (Kind.FCMP + 1) }, (_, at)=>
    Object.freeze({ kind: at >> 2, width: at & 3 }));

/** @param {number} kind  an unfolded Kind @param {number} width  its width code */
const recordOf = (kind, width)=>RECORDS[kind * 4 + width];

/** What a register's vector is owed besides its low lane (`pendingLows`): nothing, or zeros in
 * its other lanes. */
export const LOW_ALONE = 1, LOW_ZERO = 2;
export const ZERO_VECTOR = new Uint8Array(16);

/**
 * Registers of one file in the order they were put, each with a number: an emitter's own, kept
 * with it and emptied for the next region.
 */
class RegisterTable {
    size = 0;
    registers = new Array(16).fill(0);
    /** By register: its number, and one past its place, 0 for none. */
    numbers = new Array(16).fill(0);
    places = new Array(16).fill(0);

    /** @param {number} register @param {number} [number] */
    set(register, number = 0){
        this.numbers[register] = number;
        if (this.places[register] === 0)
        {
            this.registers[this.size++] = register;
            this.places[register] = this.size;
        }
    }

    /** @param {number} register @returns {number} */
    get(register){
        return this.numbers[register];
    }

    /** @param {number} register */
    has(register){
        return this.places[register] !== 0;
    }

    /** The others keep their order. @param {number} register */
    delete(register){
        const place = this.places[register];
        if (place === 0)
        {
            return;
        }
        this.places[register] = 0;
        this.size--;
        for (let k = place - 1; k < this.size; k++)
        {
            this.registers[k] = this.registers[k + 1];
            this.places[this.registers[k]] = k + 1;
        }
    }

    clear(){
        this.size = 0;
        this.places.fill(0);
    }
}

/** The controls an emitter has open, innermost last: for each its id (`controlId`) and what
 * `OPEN_AT` and `OPEN_BY` held for that id before it. */
export class Controls {
    length = 0;
    rows = new LastingWords();

    clear(){
        this.length = 0;
        this.rows.clear();
    }

    /** @param {number} id @param {number} at @param {number} by */
    push(id, at, by){
        const { rows } = this;
        const row = 3 * this.length++;
        rows.reserve(row + 3);
        rows.set(row, id);
        rows.set(row + 1, at);
        rows.set(row + 2, by);
    }
}

/** A space's locals as the body asks for them (`Body.space`). */
class SpaceAccess {
    /** @param {RegionEmitter} emitter @param {number} frameMask */
    constructor(emitter, frameMask){
        this.emitter = emitter;
        this.frameMask = frameMask;
        /** Flat code of a run: an address past 4 GiB leaves before anything is found by it. */
        this.flat = emitter.context.flat === true;
        this.low = this.flat;
    }

    get whole(){
        return this.emitter.lazyLocal(ValType.i64, 'whole');
    }
}

/** The frame table and the locals of an access through it (`Body.frames`). */
class FrameAccess {
    /** @param {RegionEmitter} emitter  one of its own, which it is of from region to region */
    constructor(emitter){
        this.emitter = emitter;
        this.at = mmuAt(emitter.layout);
        this.base = 0;
        /** The local holding the next access's delta, or -1. */
        this.armed = -1;
    }

    /** Of the region its emitter begins. */
    begin(){
        this.at = mmuAt(this.emitter.layout);
        this.base = this.emitter.layout.ramBase;
        this.armed = -1;
        return this;
    }

    address(){
        return this.emitter.lazyLocal(ValType.i32, 'address');
    }

    /** @param {number} type @param {number} [second] */
    scratch(type, second = 0){
        return this.emitter.lazyLocal(type, second ? 'second' : 'scratch');
    }
}

/** The blocks whose windows start anew: loops' heads and the x87's cuts.
 * @param {Map<number, number>} loops @param {Set<number> | undefined} cut
 * @param {Set<number>} into */
function headsOf(loops, cut, into){
    if (loops.size === 0 && (cut === undefined || cut.size === 0))
    {
        return undefined;
    }
    for (const head of loops.keys())
    {
        into.add(head);
    }
    for (const at of cut ?? NO_BLOCKS)
    {
        into.add(at);
    }
    return into;
}

/** Maps and sets no emitter holds, all empty: a region uses a few of its emitter's twenty.
 * Enough for one emitter in another (`emitCopies`). */
const SPARE = 40;
/** @type {Map<any, any>[]} */
const MAPS = [];
/** @type {Set<any>[]} */
const SETS = [];
const spareMap = ()=>MAPS.pop() ?? new Map();
const spareSet = ()=>SETS.pop() ?? new Set();

/** One that is no part of a region's answer. @param {Map<any, any>} map */
function emptyMap(map){
    map.size > 0 && map.clear();
    keepMap(map);
}

/** @param {Map<any, any>} map */
function keepMap(map){
    if (map.size === 0 && MAPS.length < SPARE)
    {
        MAPS.push(map);
    }
}

/** @param {Set<any>} set */
function keepSet(set){
    if (set.size === 0 && SETS.length < SPARE)
    {
        SETS.push(set);
    }
}

/** What a translation answers where it has none. */
/** @type {ReadonlyMap<string, number>} */
const NO_COUNTS = new Map();
/** @type {ReadonlySet<number>} */
const NO_LABELS = new Set();
/** @type {number[]} */
const NO_BLOCKS = [];
/** @type {import('../decode/decoder.js').Instruction[]} */
const NO_INSTRUCTIONS = [];

/**
 * What a diagnostic run is told of each instruction emitted: the instruction,
 * the bytes of wasm it and the checks its memory plan placed before it took in
 * the region's body (its exits' code, written at the region's end, apart), and
 * whether it had a lowering.
 *
 * @callback ExpansionNote
 * @param {import('../decode/decoder.js').Instruction} instruction
 * @param {number} bytes
 * @param {boolean} lowered
 * @returns {void}
 */

/**
 * What a module carries that every region function in it uses.
 *
 * @typedef {Object} ModuleContext
 * @property {import('../wasm/encoder.js').ModuleBuilder} m
 * @property {import('./width.js').Width} width  the registers' (`width.js`)
 * @property {number} regionType       the function type (`STATE_PARAMS` × i32) -> i32
 * @property {number} entered          the global every region function sets as it is
 *     entered, exported as `entered`, which the host clears as it reads it
 * @property {number} materialise      the flag helper's function index
 * @property {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @property {number} [stateBase]  under the process's shared layout, the global holding where
 *     the executor's state block is (`bases.js`)
 * @property {number} [tablesBase]  and the one holding where its tables are
 * @property {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @property {number} [undo]           the undo helper's function index, in a differential build
 * @property {boolean} [callReturn] a call out of a region is a wasm call the matching `ret`
 *     returns from (`CallStack`), where the region goes on after it
 * @property {number} [guestCall]  with `callReturn`, the module's function a call out of a region
 *     goes by (`addGuestCall`)
 * @property {number} [sampledCall]  with a call profile, an indirect call's
 * @property {boolean} [crossTailCalls] false: a transfer to a region of another module leaves
 *     for the host's loop rather than tail-calling into the other instance (`finishModule`)
 * @property {boolean} [countTransfers] each transfer through the hash adds one to the
 *     tables' transfer count (a diagnostic run)
 * @property {boolean} [blockProfile] each block counts its executions in the block
 *     profile past the tables (a diagnostic run, in a memory sized for it)
 * @property {ExpansionNote} [expansion] told each instruction's wasm bytes as it is
 *     emitted, the checks of its memory plan with it (a diagnostic run)
 * @property {boolean} [markUnwritten] a test's: each scratch local left unwritten is marked
 *     where it was (`leftUnwritten`)
 * @property {boolean} [markBlocks] each block's code opens with a store of `blockMark`, which
 *     finds it in the machine code a compiler makes (`tools/translator/cork-asm.mjs`; a diagnostic
 *     build that is never run)
 * @property {boolean} [profileCalls] an indirect call notes its address and target in the
 *     layout's call profile while the host has it on
 * @property {boolean} [wide]  compiled for the wide precision controls (double, extended):
 *     no rounding to single, and a block leaves with `PRECISION` if it finds single set
 * @property {boolean} [narrow]  compiled for single precision: every rounding instruction
 *     rounds to single with no test of its own, and a block leaves with `PRECISION` if it
 *     finds another precision set
 * @property {boolean} [atomic]  locked instructions as wasm atomics (`locked.js`)
 * @property {boolean} [watchWrites]  Test each store at its own EIP.
 * @property {boolean} [checkReads]  an instruction that only reads tests its pages too
 * @property {number} shut  the page flags that close a page to this code (`shutTo`)
 * @property {import('../../../core/src/layers/cpu/engine.js').StateLayout} given  the layout
 *     asked for, which `layout` is but for flat code's RAM (`flatLayout`)
 * @property {boolean} [flat]  guest memory addressed flat, the address its place in the RAM
 *     with no frame table read (`Body.frames` null): while the table is the identity
 * @property {boolean} [precise]  every relaxation off (the runtime's `precise`): the x87
 *     exception flags, the signalling-NaN tests, the underflow test and C1 kept as the processor
 *     keeps them, the flags an instruction leaves undefined keeping the values the
 *     instruction model (`ir.js`) gives them, which costs the record before it, and single
 *     precision rounded in the double's bits (`roundSingle` in `x87.js`); without it the x87
 *     bookkeeping is not
 *     computed, an undefined flag is as the cheapest code leaves it, which no program can
 *     rely on (real processors differ there), single is rounded by Veltkamp's split, and an
 *     instruction that only reads memory is not tested against the page flags (`checkAccess`)
 * @property {boolean} [looseStacks]  a store through esp alone tests no page: no translated
 *     code lies on a thread's stack (`prepareModule`)
 * @property {number} codeHit         the helper telling whether a byte lies in translated code
 * @property {number} spanHit         whether a store to a span of bytes reaches translated code
 * @property {number} windowHit       an access group's window test (`emitGroupChecks`)
 * @property {number} frameEntry      the delta of a frame whose entry has CHECK (`settleEntry`)
 * @property {number} rdtsc            the host's time-stamp counter, imported by every region
 * @property {number} f80ToF64         the extended-precision readers
 * @property {number} f64ToF80
 * @property {number} round            the rounding-control helper
 * @property {number} f64ToBcd         the `fbstp` packed-BCD store
 * @property {number} x87Invalid       an x87 NaN result's IE (`addInvalidHelper`)
 * @property {number} remainder        `fprem`'s and `fprem1`'s (`addRemainderHelper`)
 * @property {Record<string, number>} math  the transcendentals imported from the host
 * @property {boolean} hash            an untranslated exit probes the entry hash and
 *                                     tail-calls the region found, through the host's table
 * @property {{ hook: number, caller: number }} [check]  The diagnostic import and the
 *     region that called the shared transfer helper.
 * @property {number} [transfer]       with hash, the module's transfer function
 *     (`finishModule`), which an untranslated exit tail-calls with its EIP for the label
 * @property {number} [resume]         with a transfer, the module's
 *     function a miss of the hash tail-calls to run the interpreter tier in wasm through the
 *     table's `TIER_SLOT` (`addResume`)
 * @property {{ base: number, arms: number, crossings: number, crossedTo: number }} [placed]
 *     the globals of the module's range of the table (`base`, `arms` long, job i's function
 *     at `base + i` -- the host's `placeModule`), and of what left the range: a count and
 *     the last index
 * @property {number} [trapPort]       the port a write to which is the host's call channel
 * @property {Set<string>} leaveOut    instruction classes (x87, mmx, sse) a region exits before
 * @property {number} [trap]           the host's trap import, called from inside a region
 */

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
export function prepareModule(m, given, features, memory = {},
    { undoLog = false, hash = false, trapPort, leaveOut = new Set(), countTransfers = false,
        wide = false, narrow = false, blockProfile = false, precise = false,
        place = 0, profileCalls = false, resume = false, callReturn = false,
        looseStacks = false, atomic = false,
        checkReads = false, watchWrites = false, flat = false, expansion = null,
        markBlocks = false, crossTailCalls = true, checkTransfers = false } = {})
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
    const hasTrap = trapPort !== undefined;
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
    const context = {
        shut: shutTo(layout, flat), given,
        m, width, regionType, entered, layout, features, math, hash: hashed, rdtsc,
        leaveOut, ...bases, ...helpers,
    };
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && hashed && checkTransfers)
    {
        const { i32, i64 } = ValType;
        const hook = m.importFunction('env', 'checkTransfer',
            m.type({ params: [i32, i32, i32, i32, i32, i64], results: [] }));
        context.check = { hook, caller: m.global(i32, true, 0) };
    }
    if (trapPort !== undefined)
    {
        context.trapPort = trapPort;
        context.trap = trap;
    }
    if (undoLog)
    {
        context.undo = addUndoHelper(m, layout);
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
    if (hashed)
    {
        // The transfer's index is taken before any region's, which call it;
        // its body waits for the module's last region (`finishModule`).
        context.transfer = m.reserveFunction(regionType);
        if (resume)
        {
            context.resume = addResume(m, layout, bases, materialise, context.transfer, width,
                looseInRun(context, !flat));
        }
    }
    if (hashed && !crossTailCalls)
    {
        context.crossTailCalls = false;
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
function storeIp(context, b, eip){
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
function offStack(b, bases, layout){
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
 * @typedef {Object} Translation
 * @property {number} functionIndex
 * @property {number} copiesIndex   the function of the copies of a structured region's blocks
 *     inside its loops (`emitCopies`), which the region's own calls, or -1
 * @property {number[]} labels     each block's start eip and its label, one after another
 * @property {number[]} [privateLabels]  so a copy's label and its guest address, for predictions
 * @property {ReadonlyMap<string, number>} unsupported  opcode -> instructions the emitter left out
 * @property {ReadonlyMap<string, number>} refusals
 *     `opcode (reason; entry kinds; entry x87)` -> count
 * @property {ReadonlyMap<string, number>} relaxedReads
 *     by opcode, the instructions that read a flag an
 *     instruction before them in their block left undefined, outside `precise`: what a program
 *     sees there is the fast default's (`relaxedFlagReads`)
 * @property {number} instructions
 * @property {ReadonlySet<number>} cut      labels of blocks with no entry of their own: ones that
 *     leave at once (an x87 state conflict, nothing decoded, the first instruction left out),
 *     ones compiled for the x87 stack in another shape than the entry's, and the `closed`
 * @property {ReadonlySet<number>} closed   the starts of the blocks inside a structured region's
 *     loops that have no entry, the region emitted without copies (`emitRegion`)
 * @property {number} entryTop      the x87 top the function was compiled for
 * @property {number} loops         blocks emitted as wasm loops onto themselves
 * @property {number} x87Guards     x87 stack-fault checks left to run time
 * @property {number} fusedCompares  branches that compared a float compare's operands
 *     themselves, the flags never made (`fusesCompare`)
 * @property {number} x87RelaxedReads  status-word reads that may see what a module that is
 *     not `precise` does not keep (`readsRelaxed` in `x87.js`)
 * @property {number} folds         calls of the flag helper the function makes
 * @property {number} stackProofs   blocks whose start proves esp's window again, one proof
 *     bringing esp there at two offsets (`boundedStack`); -1 where the stack takes no delta
 */

/**
 * What a region may no longer take for granted of the frames, one bit each: the stack in one
 * run of them, the frames its code addresses fixed, its memory in the space's one run
 * (`inRun`), whose region reads the frame table, or no closed page in a frame it reads there.
 */
export const FrameFallback = Object.freeze({ STACK: 1, FIXED: 2, TABLE: 4, CLOSED: 8 });

/** Each flat module's context for the regions of it that read the frame table.
 * @type {WeakMap<ModuleContext, ModuleContext>} */
const tabledOf = new WeakMap();
/** @param {ModuleContext} context @returns {ModuleContext} */
const tabled = context=>{
    let made = tabledOf.get(context);
    if (made === undefined)
    {
        made = { ...context, flat: false, layout: context.given,
            shut: shutTo(context.given, false) };
        tabledOf.set(context, made);
    }
    return made;
};

/**
 * Another emitter: `ask` answers null for a region it leaves, whose time here `left` is told.
 * @typedef {{ ask(context: ModuleContext, region: import('../region.js').Region, options: any):
 *         Translation | null,
 *     left(region: import('../region.js').Region, ms: number): void }} Emitter
 */
/** The one this thread asks first. @type {Emitter | null} */
let askedFirst = null;

/** @param {Emitter | null} emitter */
export function emitFirstBy(emitter){
    askedFirst = emitter;
}

/**
 * Adds a region's function to the module.
 *
 * @param {ModuleContext} context
 * @param {import('../region.js').Region} region
 * @param {{ entryTop?: number, checked?: boolean, frameFallback?: number,
 *     ownWindows?: boolean, copies?: boolean,
 *     precision?: X87Precision, floats?: boolean }} [options]  the x87 top the entry is
 *     compiled for; checked: the entries test nothing of the x87 stack's shape (`planStack`);
 *     copies: a structured region's blocks inside its loops are entered through copies of
 *     them (`emitCopies`) -- false, they have no entry (`closed`); precision: the precision
 *     control its x87 is compiled for, the module's (`prepareModule`'s wide and narrow) by
 *     default; floats: compiled for single, its arithmetic on floats in f32 (`Singles` in
 *     x87.js)
 * @returns {Translation}
 */
export function emitRegion(context, region, options = {}){
    const asked = askedFirst;
    const made = asked === null ? null : asked.ask(context, region, options);
    if (made !== null)
    {
        return made;
    }
    const began = asked === null ? 0 : performance.now();
    openTables();
    try
    {
        return new RegionEmitter(context, region, options).emit();
    }
    finally
    {
        closeTables();
        asked?.left(region, performance.now() - began);
    }
}

/**
 * Both functions borrow the same plan until the emission scope closes.
 * Locals, writes and access use belong to the function that emits them.
 * @typedef {Object} RegionPlanning
 * @property {Map<number, number[]>} returns  by ret block, the return addresses it jumps to
 * @property {ReturnType<typeof layoutBlocks>} structure
 * @property {import('../region.js').Region} sited  the region with its callees' copies (`sited`)
 * @property {import('../region.js').Region} region  the same in its emitting order
 * @property {import('./x87.js').X87Analysis} x87
 * @property {ReturnType<typeof planFlags>} flags
 * @property {ReturnType<typeof instructionFacts>} use
 * @property {typeof RECORD_FIELDS} recordFields
 * @property {LocalSet} recordLocals
 * @property {Int32Array} copyIndex
 * @property {ReturnType<typeof describeAccesses>} sources  the instruction descriptors
 * @property {WindowPlan | null} memoryPlan  the access groups
 */

/**
 * The precision control a region's x87 arithmetic is compiled for: `wide` (double or
 * extended, nothing rounded; a block leaves at its first rounding instruction when single is
 * set), `narrow` (single, every result rounded; leaves when another is set) or `mixed` (a
 * test at every rounding instruction).
 *
 * @typedef {'wide' | 'narrow' | 'mixed'} X87Precision
 */

/** The state the emitter keeps while writing one function. */
/**
 * Whether a long-mode instruction may move rsp anywhere: a write of the whole
 * register other than a push, a pop of another register, a call, a return, or
 * a constant added, subtracted or masked - those keep a stack in the window
 * where it was. `leave` takes rsp from rbp. A constant is one of less than 64 KiB, a mask
 * one that keeps the high half.
 *
 * @param {import('../decode/decoder.js').Instruction} instruction
 */
function movesStackAnywhere(instruction){
    const { op, operands } = instruction;
    if (op === 'leave')
    {
        return true;
    }
    if (op === 'push' || op === 'call' || op === 'ret' || op === 'enter' || op === 'pushf'
        || op === 'popf')
    {
        return false;
    }
    // esp or sp written whole or in part.
    if (op === 'xchg' || op === 'xadd')
    {
        return isStackPointer(operands[0]) || isStackPointer(operands[1]);
    }
    if (!isStackPointer(operands[0]))
    {
        return false;
    }
    const { kind, value = 0 } = operands[1] ?? {};
    return kind !== 'imm' || !(op === 'and' ? value >> 16 === -1
        : (op === 'add' || op === 'sub') && Math.abs(value | 0) < NULL_RANGE);
}

/**
 * Whether an instruction that moves esp anywhere takes it from ebp, as a function lets its
 * frame go: `leave`, `mov esp, ebp`, `lea esp, [ebp - 12]`.
 *
 * @param {import('../decode/decoder.js').Instruction} instruction
 */
function letsFrameGo({ op, operands }){
    if (op === 'leave')
    {
        return true;
    }
    const [to, from] = operands;
    return from !== undefined && to.kind === 'reg' && to.size !== 2 && (op === 'mov'
        ? from.kind === 'reg' && from.reg === 5
        : op === 'lea' && from.kind === 'mem' && from.base === 5 && (from.index ?? -1) < 0);
}

/**
 * Whether accesses through esp are plain ones in a space's one run (`flatLayout`): esp is held
 * to what the run's memory reaches wherever it is moved anywhere, not at each access.
 *
 * @param {ModuleContext} context @param {boolean} framed  the frame table is read
 */
const looseInRun = (context, framed)=>!framed && context.looseStacks === true
    && context.layout.runBase !== undefined;

/** In copyIndex, positive entries are one-based copies, zero or absent an ordinary block. */
const ENTERED = -2;
const REACHED = -1;
const CLOSED = -3;

/** @param {number} index */
const interior = index=>index > 0 || index === CLOSED;

/** The kinds of an item of a range (`ranges`): a block, a loop, a copy, a pair's second turn. */
const ITEM_LOOP = 1;
const ITEM_COPY = 2;
const ITEM_PAIR = 3;

/** By prefix, the control names of a prefix and an index, each made once: made at each
 * use, a name was a new string for every branch to it. @type {Map<string, string[]>} */
const INDEXED_NAMES = new Map();

/**
 * The control name of `prefix` and `index` (`b` a block, `c` its copy, `p` and `q` past
 * their entry tests, `d` and `e` those of a pair's second turn, `L` a loop, `self` a block's
 * own loop...).
 *
 * @param {string} prefix @param {number} index
 * @returns {string}
 */
export function controlName(prefix, index){
    let names = INDEXED_NAMES.get(prefix);
    if (names === undefined)
    {
        names = [];
        INDEXED_NAMES.set(prefix, names);
    }
    return names[index] ??= prefix + index;
}

/** Each control name met, by its id for the run. @type {Map<string, number>} */
const CONTROL_IDS = new Map();
/**
 * By control id, where in its emitter's `controls` the innermost control of that name is
 * open, and the emitter's `serial`: two tables for the run, where each emitter kept a map
 * of a list for every name. An emitter nested in another (`emitCopies`) puts back what it
 * found as it closes; one that threw ends its whole translation, and the next has a new
 * serial, so nothing it left is read.
 */
let OPEN_AT = new Int32Array(256);
let OPEN_BY = new Int32Array(256);
let serials = 0;

/** @param {string} name */
function controlId(name){
    let id = CONTROL_IDS.get(name);
    if (id === undefined)
    {
        id = CONTROL_IDS.size;
        CONTROL_IDS.set(name, id);
        if (id >= OPEN_AT.length)
        {
            const at = new Int32Array(2 * OPEN_AT.length);
            const by = new Int32Array(2 * OPEN_BY.length);
            at.set(OPEN_AT);
            by.set(OPEN_BY);
            OPEN_AT = at;
            OPEN_BY = by;
        }
    }
    return id;
}

/**
 * The bytes that differ between the two switches. Each case opens a block and
 * writes end, const and br. Zero in the input table denotes the default.
 * @param {Int32Array} table @param {Words} low @param {Words | null} high
 * @param {number} count
 */
function switchSize(table, low, high, count){
    for (let i = 0; i < table.length; i++)
    {
        table[i] = table[i] ? table[i] - 1 : count;
    }
    const end = tableEnd(table, count);
    const first = tableStart(table, count, end);
    let size = leb128Length(end - first) + leb128Length(count)
        + (first > 0 ? 2 + signedLength(first) : 0);
    for (let i = first; i < end; i++)
    {
        size += leb128Length(table[i]);
    }
    for (let i = 0; i < count; i++)
    {
        size += 5 + signedLength(low[i], high?.[i]) + leb128Length(count - i);
    }
    return size;
}

/** Whether each of a table's words is a signed 16-bit number.
 * @param {Words} table @param {number} count */
function allShort(table, count){
    let short = true;
    for (let i = 0; i < count && short; i++)
    {
        short = table[i] === (table[i] << 16) >> 16;
    }
    return short;
}

/** A label's delta, zero past the last. @param {Int32Array} table @param {Words} deltas
 * @param {number} at */
const laneOf = (table, deltas, at)=>(at < table.length ? deltas[table[at]] : 0);

/**
 * Select the delta by entry label. Four signed 16-bit lanes per word save cases
 * when they repay the shift of the label and the extraction of the lane. The word of `deltas`
 * past its `count` is the default's, zero.
 * @param {Body} b @param {Int32Array} table @param {Words} deltas @param {number} count
 */
export function entrySwitch(b, table, deltas, count){
    const plain = switchSize(table, deltas, null, count);
    /** @type {Words | null} */
    let high = null;
    if (plain > 15 && allShort(deltas, count))
    {
        const words = Math.ceil(table.length / 4);
        const lows = wordTable(words), highs = wordTable(words), cases = i32Table(words);
        let kept = 0;
        for (let i = 0; i < words; i++)
        {
            const at = i * 4;
            const lo = laneOf(table, deltas, at) & 0xffff | laneOf(table, deltas, at + 1) << 16;
            const hi = laneOf(table, deltas, at + 2) & 0xffff
                | laneOf(table, deltas, at + 3) << 16;
            if (lo === 0 && hi === 0)
            {
                continue;
            }
            let k = 0;
            while (k < kept && (lows[k] !== lo || highs[k] !== hi))
            {
                k++;
            }
            if (k === kept)
            {
                lows[k] = lo;
                highs[k] = hi;
                kept++;
            }
            cases[i] = k + 1;
        }
        // Three bytes to divide the label by four and twelve to extract the lane.
        if (switchSize(cases, lows, highs, kept) + 15 < plain)
        {
            high = highs;
            deltas = lows;
            count = kept;
            table = cases;
        }
    }
    b.block(high ? ValType.i64 : ValType.i32);
    for (let i = 0; i <= count; i++)
    {
        b.block(EMPTY);
    }
    b.localGet(Local.label);
    if (high)
    {
        b.i32const(2).op(I32.shrU);
    }
    b.brTable(table, count);
    for (let i = 0; i < count; i++)
    {
        b.end();
        if (high)
        {
            b.i64Parts(deltas[i], high[i]);
        }
        else
        {
            b.i32const(deltas[i]);
        }
        b.br(count - i);
    }
    if (high)
    {
        b.end().i64const(0n).end();
        b.localGet(Local.label).i32const(3).op(I32.and).i32const(4).op(I32.shl)
            .op(I64_EXTEND_U).op(I64_SHR_U).op(I64_WRAP).op(I32_EXTEND16_S);
    }
    else
    {
        b.end().i32const(0).end();
    }
}

/** No addresses, read, never written. @type {readonly number[]} */
const NO_ADDRESSES = Object.freeze([]);

// A numeric fixup names a row in the workspace. Its last word holds the
// dirty mask during planning, then a link between exits sharing a tail,
// then the tail's branch depth.
const AT = 0, DEPTH = 1, CODE = 2, EMPTY_RECORD = 3, POINT = 4, LINK = 5, EXIT_WORDS = 6;
const DYNAMIC = -1;
const SOURCE = 0, SNAPSHOT = 1, STORES = 2, POINT_WORDS = 3;
const RETURN_STORE = -1, FULL_STORE = -2;
/** The columns of a tail's row (`exitTails`): the ways out alike, chained through `LINK`. */
const TAIL_CODE = 0, TAIL_EMPTIED = 1, TAIL_ENTRY = 2, TAIL_HEAD = 3, TAIL_WAYS = 4;
const TAIL_WORDS = 5;

/** The columns of a fixup's row (`Fixups`): where in the body, its kind, how (the bits
 * below), its point in `points` or -1, the block whose window a stack check asks or -1, and
 * its call site's number + 1 or 0. A way out's (`FIX_EXIT`) place is its row in `exits`. */
const FIX_AT = 0, FIX_KIND = 1, FIX_HOW = 2, FIX_POINT = 3, FIX_BLOCK = 4, FIX_SITE = 5;
const FIX_WORDS = 6;
const FIX_EXIT = 0, FIX_LOAD = 1, FIX_STORE = 2, FIX_OPEN = 3, FIX_KINDS = 4, FIX_RECORD = 5;
const FIX_FRAMES = 6, FIX_FIXED = 7, FIX_STACK = 8, FIX_DELTA = 9, FIX_BASES = 10;
/** All the registers, or those the parameters do not carry; the x87's; the record's fields and
 * the flags word; past the kinds' own stores (`storeCarriedState`); a stack check's window
 * at the function's entry, at a proof, or back from a guest call. */
const ALL_REGS = 1, UNCARRIED = 2, X87_REGS = 4, WITH_RECORD = 8, CHAINED = 16;
const AT_ENTRY = 32, AT_PROOF = 64, AFTER_CALL = 128;

/** A region's call sites in the order they are made. Their objects stay with the emitter, for the
 * next region's. */
class CallSites {
    count = 0;
    /** @type {CallSite[]} */
    kept = [];
    /** By block, the last made of it. @type {(CallSite | undefined)[]} */
    last = [];

    /** @param {number} block @param {LocalSet} written */
    take(block, written){
        const number = this.count++;
        const previous = this.last[block];
        const site = this.kept[number] ??= { number, block, written, must: undefined, previous,
            exposed: undefined, after: undefined, reloads: undefined, emptied: false };
        site.block = block;
        site.written = written;
        site.previous = previous;
        site.must = site.exposed = site.after = site.reloads = undefined;
        site.emptied = false;
        this.last[block] = site;
        return site;
    }

    clear(){
        this.count = 0;
        emptyPlaces(this.last);
    }
}

/** The code written into a body once the whole of it is known (`fillDeferred`), in the body's
 * order: rows of the workspace, where an object each was garbage at every call and way out. */
class Fixups {
    count = 0;
    rows = new LastingWords();

    clear(){
        this.count = 0;
        this.rows.clear();
    }

    /**
     * @param {number} at @param {number} kind @param {number} [how]
     * @param {CallSite} [site] @param {number} [point] @param {number} [block]
     */
    push(at, kind, how = 0, site = undefined, point = -1, block = -1){
        const { rows } = this;
        const row = FIX_WORDS * this.count++;
        rows.reserve(row + FIX_WORDS);
        rows.set(row + FIX_AT, at);
        rows.set(row + FIX_KIND, kind);
        rows.set(row + FIX_HOW, how);
        rows.set(row + FIX_POINT, point);
        rows.set(row + FIX_BLOCK, block);
        rows.set(row + FIX_SITE, site === undefined ? 0 : site.number + 1);
    }
}

// In a placed 32-bit layout the range takes ebx's parameter and ebx
// moves past local 31. The snapshot keeps ebx in its usual bit.
const EBX_BIT = WIDTH_32.regLocal[3];

/** @param {number} local */
const storeBit = local=>1 << (local >= 32 ? EBX_BIT : local);

/** The record's fields as `storeBit`s. */
const RECORD_BITS = RECORD_FIELDS.reduce((bits, { local })=>bits | storeBit(local), 0);

/** The `storeBit`s of the locals of `stored` a mask names, bit k its k-th.
 * @param {Int32Array} stored @param {number} mask */
function storesOf(stored, mask){
    let bits = 0;
    for (let k = 0; k < stored.length; k++)
    {
        bits |= mask & 1 << k ? storeBit(stored[k]) : 0;
    }
    return bits;
}

/** @param {number} mask */
function bitsIn(mask){
    let count = 0;
    for (; mask !== 0; mask &= mask - 1)
    {
        count++;
    }
    return count;
}

/** @type {LocalSet[]} */
const NO_SETS = [];
const NO_WORDS = new Int32Array(0);
/** The conditions, by half their code, that a `cmp`'s operands alone answer, as bits. */
const OPERANDS_ANSWER = 1 << 1 | 1 << 2 | 1 << 3 | 1 << 6 | 1 << 7;

/** An empty set for each of `count` blocks, in a list kept for them.
 * @param {number} count @param {LocalSet[]} sets */
function setsFor(count, sets){
    for (let i = 0; i < count; i++)
    {
        sets[i] = localSet();
    }
    return sets;
}

/** @typedef {{ below: Words, above: Words, labels: Int32Array,
 *     count: number, reach: number }} StackWindows */

/**
 * A row belongs to two lists: the proofs that reached its block and
 * the pending visits in depth-first order. A retry reuses both lists.
 */
/** The words of each table of a region's ways out, past which each writes the state itself: so
 * many leave the rest of the emitting its room in a worker's. */
const WAYS_WORDS = 32768;

/** The blocks a stack's proofs may reach, a block once for each that does (`StackWalk`): past
 * them the stack is not bounded. A callee of many callers has each one's go on past it. */
const STACK_REACHES = 4096;

class StackWalk {
    // Of words: a double read out of a table is an object at each call it is handed to.
    count = 0;
    /** @type {Words} */
    reached = NO_WORDS;
    /** @type {Words} */
    offsets = NO_WORDS;
    /** @type {Int32Array} */
    rows = NO_WORDS;
    pending = 0;
    used = 1;

    /** @param {Words} reached @param {Words} offsets @param {number} count  the blocks */
    over(reached, offsets, count){
        this.count = count;
        this.reached = reached;
        this.offsets = offsets;
        this.rows = i32Table(1 + 5 * count);
        this.pending = 0;
        this.used = 1;
        return this;
    }

    clear(){
        this.reached = this.offsets = this.rows = NO_WORDS;
    }

    reset(){
        fillWords(this.reached, 0, 0, this.count);
        this.pending = 0;
        this.used = 1;
    }

    /** @param {number} block @param {number} proof @param {number} offset */
    add(block, proof, offset){
        const head = this.reached[block];
        for (let at = head; at; at = this.rows[at + 3])
        {
            if (this.rows[at + 1] === proof)
            {
                return this.rows[at + 2] === offset;
            }
        }
        if (!head)
        {
            this.offsets[block] = offset;
        }
        if (this.used > 5 * STACK_REACHES)
        {
            giveUp();
        }
        if (this.used === this.rows.length)
        {
            const more = i32Table(Math.min(this.used * 2, 5 * STACK_REACHES + 2) - 1);
            more.set(this.rows);
            this.rows = more;
        }
        const at = this.used;
        this.used += 5;
        this.rows[at] = block;
        this.rows[at + 1] = proof;
        this.rows[at + 2] = offset;
        this.rows[at + 3] = head;
        this.rows[at + 4] = this.pending;
        this.reached[block] = this.pending = at;
        return true;
    }
}

/** The exit of the vector in an i32 local. @param {RegionEmitter} e @param {number} local */
function pushVectorOf({ b }, local){
    b.localGet(local).i32const(8).op(I32.shl).i32const(Exit.UNTRANSLATED).op(I32.or);
}

/** The exit of the 4 GiB block an i64 local's address lies in (`FAR`).
 * @param {RegionEmitter} e @param {number} local */
function pushFarOf({ b }, local){
    b.localGet(local).i64const(32n).op(I64_SHR_U).op(I64_WRAP).i32const(FAR).op(I32.add)
        .i32const(8).op(I32.shl).i32const(Exit.UNTRANSLATED).op(I32.or);
}

/** The ranges being emitted, innermost last (`emitRange`), in records of the ones before them. */
class Ranges {
    /** @type {{ lo: number, hi: number, loop: boolean, items: ArrayLike<number> }[]} */
    items = [];
    length = 0;

    /** @param {number} lo @param {number} hi @param {boolean} loop @param {ArrayLike<number>} items */
    push(lo, hi, loop, items){
        const range = this.items[this.length] ??= { lo, hi, loop, items };
        this.length++;
        range.lo = lo;
        range.hi = hi;
        range.loop = loop;
        range.items = items;
        return range;
    }

    pop(){
        this.items[--this.length].items = NO_BLOCKS;
    }

    clear(){
        while (this.length > 0)
        {
            this.pop();
        }
    }
}

/** The lists of a region's emitting, which its emitter keeps for the next one's: each region had
 * them anew. Emptied they hold neither a region nor a table of the run's memory. */
class KeptLists {
    controls = new Controls();
    callSites = new CallSites();
    deferred = new Fixups();
    points = new LastingWords();
    exits = new LastingWords();
    /** @type {({ kind: number, width: number } | null)[]} */
    ends = [];
    /** @type {(LocalSet | undefined)[]} */
    blockWrites = [];
    /** @type {(LocalSet | undefined)[]} */
    blockExposed = [];
    /** @type {(LocalSet | undefined)[]} */
    blockKill = [];
    /** Only exposed reads escape to a call site. The next stretch reuses the rest.
     * @type {Segment | undefined} */
    segmentRow = undefined;
    xmmLocals = new RegisterTable();
    mmLocals = new RegisterTable();
    xmmWritten = new RegisterTable();
    mmWritten = new RegisterTable();
    /** @type {LocalSet[]} */
    live = [];
    /** @type {LocalSet[]} */
    into = [];
    ranges = new Ranges();
    /** The entries of a switch fused with its test (`emitFusedSwitch`).
     * @type {KeptList<number>} */
    arms = new KeptList();
    localTypes = new LocalTypes();
    lows = new RegisterTable();
    pendingLows = new RegisterTable();
    layout = new Layout();
    /** @type {FrameAccess | null} */
    frames = null;
    options = { entryTop: 0, checked: false, precision: /** @type {X87Precision} */ ('mixed'),
        floats: false, frameFallback: 0, ownWindows: false };
    /** What the access planner is asked (`planInTables`).
     * @type {NonNullable<Parameters<typeof planInTables>[1]>} */
    planning = {};
    /** @type {Set<number>} */
    heads = new Set();
    walk = new StackWalk();
    /** @type {StackWindows} */
    windows = { below: NO_WORDS, above: NO_WORDS, labels: NO_WORDS, count: 0, reach: 0 };
    flags = noFlags();
    /** @type {NonNullable<RegionEmitter['emitting']>} */
    emitting = { instructions: NO_INSTRUCTIONS, plan: null };

    clear(){
        this.layout.clear();
        this.planning.sources = this.planning.edges = this.planning.returns = undefined;
        this.heads.size > 0 && this.heads.clear();
        this.walk.clear();
        this.windows.below = this.windows.above = this.windows.labels = NO_WORDS;
        this.flags.liveIn = this.flags.out = NO_WORDS;
        this.flags.after = NO_AFTER;
        this.emitting.instructions = NO_INSTRUCTIONS;
        this.emitting.plan = null;
        this.controls.clear();
        this.callSites.clear();
        this.deferred.clear();
        this.points.clear();
        this.exits.clear();
        this.ends.fill(null);
        emptyPlaces(this.blockWrites);
        emptyPlaces(this.blockExposed);
        emptyPlaces(this.blockKill);
        this.xmmLocals.clear();
        this.mmLocals.clear();
        this.xmmWritten.clear();
        this.mmWritten.clear();
        this.lows.clear();
        this.pendingLows.clear();
        this.ranges.clear();
        this.localTypes.clear();
    }
}

/** Whether a loop stores through one of its streams.
 * @param {import('./memory.js').Stream[]} streams */
function storesAny(streams){
    for (let k = 0; k < streams.length; k++)
    {
        if (streams[k].store)
        {
            return true;
        }
    }
    return false;
}

/** Whether instructions are all of those a loop that only reads may have (`readsOnlyLoop`).
 * @param {import('../decode/decoder.js').Instruction[]} instructions */
function readsAlone(instructions){
    for (let i = 0; i < instructions.length; i++)
    {
        const { op, prefixes, operands } = instructions[i];
        if (!READ_LOOP_OPS.has(op) || prefixes.lock || prefixes.rep || prefixes.repne
            || prefixes.address)
        {
            return false;
        }
        for (let k = 0; k < operands.length; k++)
        {
            const { kind, segment } = operands[k];
            if (kind !== 'reg' && kind !== 'imm' && kind !== 'rel'
                && (kind !== 'mem' || segment === 4 || segment === 5))
            {
                return false;
            }
        }
    }
    return true;
}

/** How a load names guest memory, for the one asked for at once. */
const IN_RAM = { guest: true, offset: 0 };
/** @param {{ ramBase: number }} layout */
function inRam(layout){
    IN_RAM.offset = layout.ramBase;
    return IN_RAM;
}

/** Emitters done with, for the next region's to be: one emits in another (`emitCopies`).
 * @type {RegionEmitter[]} */
const EMITTERS = [];
const SPARE_EMITTERS = 2;

/** A region's blocks in the order they are emitted. @param {import('../region.js').Region} region
 * @param {Words} order */
function inOrder(region, order){
    const { blocks } = region;
    /** @type {import('../region.js').Block[]} */
    const ordered = new Array(blocks.length);
    for (let i = 0; i < blocks.length; i++)
    {
        ordered[i] = blocks[order[i]];
    }
    return withBlocks(region, ordered);
}

/** @param {RegionEmitter} e */
const wideMemoryOf = e=>memory64Of(e.layout,
    (type, second = 0)=>e.lazyLocal(type, second ? 'second' : 'scratch'));

/** The registers followed to bound a stack (`boundedStack`). */
const STACK_VALUES = new RegisterValues();

/** Whether the stack's accesses are found bounded, where there is room to ask.
 * @param {RegionEmitter} e */
const stackBounded = e=>optionalTables(boundedStackOf, e);
/** @param {RegionEmitter} e */
const boundedStackOf = e=>e.boundedStack();

/** By a sited block's start, its block's place in the region as formed.
 * @param {import('../region.js').Region} region @param {import('../region.js').Region} formed */
const formedIndexOf = (region, formed)=>new Map(region.blocks.map(block=>[block.start,
    formed.blocks.findIndex(one=>one.start === guestOf(block.start))]));

/** @param {import('../decode/decoder.js').Instruction} instruction */
const looksAtBudget = ({ op })=>CARRY_STOPS.has(op);

/** Whether a block looks at the budget itself, asked of it once (`asked`).
 * @param {readonly import('../region.js').Block[]} blocks @param {Uint8Array} asked
 * @param {number} i */
function stopsCarry(blocks, asked, i){
    asked[i] ||= blocks[i].instructions.some(looksAtBudget) ? 2 : 1;
    return asked[i] === 2;
}

/**
 * Gives the constructor below an emitter done with as its `this`, every field of which it then
 * sets anew: an object of 150 fields is a kilobyte a region. Of a class itself, for only a
 * derived constructor may answer before an object is made for it.
 */
class Reused extends Object {
    constructor(){
        const spare = EMITTERS.pop();
        if (spare !== undefined)
        {
            return spare;
        }
        super();
    }
}

export class RegionEmitter extends Reused {
    /**
     * @param {ModuleContext} context
     * @param {import('../region.js').Region} formed  the region as formed
     * @param {{ entryTop?: number, checked?: boolean, frameFallback?: number,
     *     ownWindows?: boolean, copies?: boolean,
     *     precision?: X87Precision, floats?: boolean, copyFunction?: boolean,
     *     planned?: RegionPlanning | null, rejoin?: number, copied?: number[] }} [options]
     *     copies, precision and floats: as `emitRegion` takes them; copyFunction: this is the
     *     function of a structured region's copies (`emitCopies`); planned: what the region's
     *     own function planned of it, which the function of its copies takes rather than plan
     *     it again; rejoin: the region's own function, which the copies call to go back to a
     *     loop's head (`rejoinAt`) -- -1, they go back through the entry hash; copied: the
     *     blocks the region's own function chose to copy, which the copies' function emits
     */
    constructor(context, formed,
        { entryTop = 0, checked = false, copies = true, copyFunction = false,
            planned = null, precision = context.wide === true ? 'wide'
                : context.narrow === true ? 'narrow' : 'mixed', floats = false,
            frameFallback = 0, ownWindows = false, rejoin = -1, copied = undefined } = {})
    {
        super();
        /** What stays with the emitter from region to region. @type {KeptLists} */
        this.kept = this.kept ?? new KeptLists();
        // An arbitrary stack switch breaks every offset relative to the entry stack pointer.
        this.frameFallback = frameFallback;
        this.stackRebased = (frameFallback & FrameFallback.STACK) !== 0;
        this.framesClosed = (frameFallback & FrameFallback.CLOSED) !== 0
            || context.precise === true;
        if (context.flat === true && frameFallback & FrameFallback.TABLE)
        {
            // Its accesses kept missing the run: this one reads the table, in the same module.
            context = tabled(context);
        }
        this.context = context;
        /** The region as formed, and the options, for the function of its copies. */
        this.formed = formed;
        /** The region its functions are made of: a callee formed in copied for each call of
         * it past the first (`sited`). The blocks' starts are keys from here on: a guest
         * address only through `guestOf`. */
        const region = planned?.sited ?? sited(formed);
        this.sited = region;
        this.options = this.kept.options;
        this.options.entryTop = entryTop;
        this.options.checked = checked;
        this.options.precision = precision;
        this.options.floats = floats;
        this.options.frameFallback = frameFallback;
        this.options.ownWindows = ownWindows;
        /** Its x87 compiled for the wide precision controls, or for single (`X87Precision`). */
        this.wide = precision === 'wide';
        this.narrow = precision === 'narrow';
        /** Compiled for single with its arithmetic on floats in f32 (`Singles` in x87.js). */
        this.floats = this.narrow && floats;
        this.copyFunction = copyFunction;
        this.layout = context.layout;
        /** The registers' width (`width.js`). */
        this.width = context.width ?? WIDTH_32;
        /** Where the layout keeps the flag record between regions (`prepareModule` asks one). */
        this.flagRecord = /** @type {number} */ (context.layout.flagRecord);
        /** The record's fields there. */
        this.recordFields = context.layout.bits === 64 ? RECORD_FIELDS_64 : RECORD_FIELDS;
        /** Their locals (`isRecordField`). */
        this.recordLocals = planned?.recordLocals ?? localSet().add(Local.kind)
            .add(Local.res).add(Local.op1).add(Local.op2).add(Local.cin);
        /** This function's index, handed out before its copies are written (`emitCopies`). */
        this.selfIndex = -1;
        /** The region's own function, in the function of its copies (`rejoinAt`). */
        this.rejoin = rejoin;
        /** `shapeCut`, once asked. @type {Set<number> | undefined} */
        this.shapeCutBlocks = undefined;
        /** In the function of the copies, by address: the loop heads it goes back to, by the
         * label the region's own function enters each with (`rejoinAt`).
         * @type {Map<number, number>} */
        this.rejoins = spareMap();
        /** By ret block: the return addresses it jumps to rather than leaves by. */
        this.returns = planned?.returns ?? inlineReturns(region);
        /** A call out of this region is a wasm call it goes on after: no MMX state
         * to carry across one (the x87 stack goes through the state block). */
        this.use = planned?.use ?? instructionFacts(region, context.leaveOut);
        this.callReturn = context.callReturn === true && !this.use.hasMmx;
        /** Whether the block's call returned here and went on. */
        this.returned = false;
        /** The emitting order and its loops, in a structured region (`planStructure`). */
        this.structure = planned !== null ? planned.structure
            : layoutBlocks(region, this.returns, this.callReturn, this.kept.layout);
        // A structured region's blocks in the order they are emitted, which
        // is their labels' order too.
        this.region = planned?.region ?? (!this.structure.reordered
            ? region : inOrder(region, this.structure.order));
        /** The planning of the region's x87 (`analyseX87`). */
        this.x87Plan = planned !== null ? planned.x87
            : analyseX87(this.region, context.leaveOut, entryTop, checked, this.callReturn,
                this.use, this.structure.edges);
        // Both functions borrow the same access slots and entry windows.
        this.labels = this.structure.edges;
        this.sources = planned?.sources
            ?? describeAccesses(this.region.blocks, this.width.bits === 64);
        // A grouped test can leave several instructions before the store, and at a seam of the
        // frames leaves for accesses that lie on either side of it.
        this.memoryPlan = context.watchWrites || ownWindows ? null
            : planned !== null ? planned.memoryPlan : this.planAccesses();
        /** By block, the low bytes owed as it starts, as bits (`low-bytes.js`); null for none. */
        this.owedIn = this.width.bits === 32 && context.undo === undefined
            ? owedInto(this.region.blocks, this.labels) : null;
        /** The registers whose low byte is owed here, and those it is right in both of. */
        this.owedBytes = 0;
        this.heldBytes = 0;
        /** Whether a byte the current instruction writes may be owed. */
        this.owing = false;
        /** The locals of the low bytes of eax to ebx, -1 until made. */
        this.byteLocals = wordTable(4, -1);
        // Room for what a region's code comes to, a good sixteen bytes of wasm
        // for each of its bytes, rather than doubling up to it.
        this.b = context.m.draft(Math.min(1 << 16, 2 ** Math.ceil(Math.log2(Math.max(64,
            (region.bytes ?? 0) * 16)))), lastingI32Table);
        /**
         * A space past 4 GiB (`Body.space`): the local holding an access's whole
         * address, made at its first use, its frame table's mask, and whether the
         * code made now takes only addresses below 4 GiB. Null in 4 GiB.
         */
        this.space = this.layout.space === undefined ? null : new SpaceAccess(this,
            // An entry's byte offset: 4 bytes, a memory64's 8.
            (this.layout.space / 0x10000 - 1) * (this.layout.entryBytes ?? 4));
        this.b.space = this.space;
        /**
         * The frame table every access goes through (`Body.frames`,
         * `roadmap/mmu.md`): where it lies, and the locals an access's address
         * and a store's value are held in while it is looked up.
         */
        // Null where the module is flat (`ModuleContext.flat`): each access site's own way.
        this.frames = context.flat === true ? null
            : (this.kept.frames ??= new FrameAccess(this)).begin();
        this.b.frames = this.frames;
        this.b.range = this.width.range ?? -1;
        this.b.bases = this;
        /** A memory64's (`Body.memory64`): a store's values held in the frames' scratch. */
        this.memory64 = this.layout.address !== 'i64' ? null : wideMemoryOf(this);
        this.b.memory64 = this.memory64;
        /** Each access group's frame delta local (`frameDelta`).
         * @type {Map<object | number, number>} */
        this.frameDeltas = spareMap();
        /** The stack's delta local (`stackDelta`), -1 until made. */
        this.stackDeltaLocal = -1;
        this.usesStackDelta = false;
        /** Whether the function holds its stack's bounds (`holdStackBounds`). */
        this.holdsBounds = false;
        /** The next access is through esp (`armStack`). */
        this.stackNext = false;
        /** The next access's address where the code fixes it, else -1 (`armFixed`). */
        this.fixedNext = -1;
        /**
         * The operand prepared last, where its accesses go off its registers' sum (`sharesBase`
         * in integer.js): one whose address an instruction computes itself is not it.
         * @type {import('../decode/decoder.js').Operand | null}
         */
        this.shared = null;
        /** By frame, the delta local of a frame the code addresses fixed (`fixedFrameDelta`). @type {Map<number, number>} */
        this.fixedFrames = spareMap();
        /** By frame, the pages its fixed accesses reach (`fixedFrameMiss`). @type {Map<number, Set<number>>} */
        this.fixedPages = spareMap();
        /** Whether the locals of the places the instance is given are set (`heldBase`). */
        this.basesHeld = false;
        this.lazyLocals = wordTable(LOCAL_USES.tablesBase + 1, -1);
        /** Flat over a run, the end of what the code reads at addresses of its own, looked
         * at once as the function is entered (`reaches`): 0 where it looks at each. */
        this.fixedReach = 0;
        this.hasFixedOperands = !(frameFallback & 2) && (this.frames !== null ? this.use.fixed
            : this.layout.runBase !== undefined && this.use.fixedReads >= FIXED_READS
                && readsWrapped(context));
        this.stackLowOffset = 0;
        this.stackHighOffset = 0;
        this.stackProofs = u8Table(this.region.blocks.length);
        this.proofCount = 0;
        /**
         * By block, whether a proof reached it, and esp's offset from the first that did
         * (`stackOffsets`). That offset suffices at dispatch because the window covers
         * every continuation from every proof.
         */
        /** @type {Words} */
        this.stackReached = NO_WORDS;
        /** @type {Words} */
        this.stackOffsetOf = NO_WORDS;
        if (this.frames !== null && !this.stackRebased)
        {
            this.stackRebased = !stackBounded(this);
        }
        if (this.stackRebased && context.looseStacks === true)
        {
            this.context = { ...this.context, looseStacks: false };
        }
        /** By block start, its index in the region as formed, for a diagnostic build's marks. */
        this.formedIndex = import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.markBlocks
            ? formedIndexOf(region, formed) : null;
        this.controls = this.kept.controls;
        this.serial = ++serials;
        /** Where in `controls` the outermost open guard is (`openGuard`), -1 for none. */
        this.guardAt = -1;
        /** The outermost loop open within the block's code followed (`closeLoop`): its place among
         * the controls or -1, and where the points stood at its start. */
        this.loopAt = -1;
        this.loopPoints = 0;
        /**
         * What the flag record holds at this point of the block, when known:
         * the unfolded kind and width code, or null when the block was
         * entered from elsewhere and the record is whatever the last
         * instruction anywhere left in it.
         *
         * @type {{ kind: number, width: number } | null}
         */
        this.pending = null;
        /** The record at each emitted block's end, and the guess for this one's start.
         * @type {({ kind: number, width: number } | null)[]} */
        this.ends = this.kept.ends;
        /** The guess for this block's start once worked out (`blockHint`).
         * @type {{ kind: number, width: number } | null | undefined} */
        this.hint = undefined;
        /** @type {Map<string, number>} */
        this.unsupported = spareMap();
        /**
         * Why each left-out instruction was left out and the shape of the
         * block it sat in: `opcode (reason; entry kinds; entry x87)`. What
         * `unsupported` counts by opcode, split by cause, for the diagnostics.
         * @type {Map<string, number>}
         */
        this.refusals = spareMap();
        /** @type {Map<string, number>} */
        this.relaxedReads = spareMap();
        /** The x87 emitter's reason for the current instruction being left out.
         * @type {string | null} */
        this.x87RefusalReason = null;
        /**
         * Blocks that leave before retiring anything (nothing decoded, or
         * the first instruction left out): no entry is made for them, since
         * a transfer into one would come straight back to the same address.
         * @type {Set<number>}
         */
        this.leaving = spareSet();
        this.blockIndex = 0;
        /**
         * By block, the locals its code writes, every copy of it in this function
         * together: what a path through it leaves out of step with the state block.
         * @type {(LocalSet | undefined)[]}
         */
        this.blockWrites = this.kept.blockWrites;
        /** The calls ending the blocks, each copy of a block its own. @type {CallSites} */
        this.callSites = this.kept.callSites;
        /**
         * Whether the ways out store what a way to them wrote and a call's return
         * reloads what is read after it (`planPaths`): the 32-bit translator's
         * calls as wasm calls.
         */
        this.pathStores = context.callReturn === true && context.hash === true
            && this.width.bits === 32 && this.callReturn;
        /**
         * Whether the record may stay in the state block until something reads
         * it (`recordHere`): where a region would load its fields - at its
         * start, after a call's return or a trap's - its kind local is set to
         * `RECORD_ABSENT` instead, and a read of a record not known here takes
         * the fields from the block when it finds that kind. Five loads at every
         * entry, for a record the code nearly always writes before it reads.
         * Only in a function every store of whose record comes after the code
         * of its own block wrote the record on every way (`recordMixed`, which
         * `planPaths` works out): there no store reads a field a way left in
         * the block. Where one does, the fields are loaded as before and the
         * function's code is what it was - a test of the kind before such a
         * store had V8 make each field up, and move it, at every join of a way
         * that had the record with one that had not: ten moves a call in the PE
         * benchmark's spread, more than the loads.
         */
        this.absentRecord = this.pathStores;
        /** Whether some store of the record may follow a way that did not write
         * it (`planPaths`): then its fields are loaded, not left in the block. */
        this.recordMixed = false;
        // Only i386 uses path stores. Its registers and flags fit in the
        // low sixteen local bits, so two snapshots share a word.
        this.points = this.kept.points;
        this.pointWords = 0;
        /** The code being emitted, as `planPaths` follows it. @type {Segment | null} */
        this.segment = null;
        /** By block, what its code reads before writing it. @type {(LocalSet | undefined)[]} */
        this.blockExposed = this.kept.blockExposed;
        /** By block, what every copy of it writes before its first way to another
         * block. @type {(LocalSet | undefined)[]} */
        this.blockKill = this.kept.blockKill;
        /** Whether a block's code has been emitted yet. */
        this.segmentsBegun = false;
        /** Whether a store was made outside every block's code after one: then
         * every return reloads all it names. */
        this.storesOutside = false;
        /** Whether the current block is a wasm loop onto itself (see `emitBlock`). */
        this.selfLoop = false;
        /**
         * The current instruction's place in the access groups (`planRegion`,
         * `checkedPlan` in a loop's checked copy), or null.
         * @type {import('./memory.js').AccessSlots | null}
         */
        this.memPlan = null;
        // Only one block emits at a time. A repeated turn must prove its uses anew.
        this.accessUsed = u8Table(this.sources.longest);
        /**
         * By block, the local that says its entry test passed for what the
         * registers it tests from hold now (`planTestedOnce`).
         * @type {Map<number, number>}
         */
        this.testedOnce = spareMap();
        /** Whether the block's port write called the host from here and went on. */
        this.trapped = false;
        /** Blocks emitted as loops onto themselves. */
        this.loops = 0;
        /** Calls of the flag helper emitted. */
        this.folds = 0;
        this.flags = planned?.flags ?? planFlags(this.region.blocks, this.labels,
            this.sources.startOf, context.precise === true, this.kept.flags);
        /** The instruction of the block being emitted, by its place in the block; -1 between. */
        this.at = -1;
        /** The instruction `flagsAfter` is of. @type {import('../decode/decoder.js').Instruction | null} */
        this.flagsAfterOf = null;
        /** The flags live after the instruction being emitted. */
        this.flagsAfter = ARITH_FLAGS | DF;
        /**
         * A float compare of the current block whose flags only its final
         * branch reads (`fusesCompare`): the branch compares the operands, held
         * in these locals, and the flags are never made.
         * @type {import('./x87.js').FloatCompare | null}
         */
        this.fcmp = null;
        /**
         * The local a `bt` whose carry only the block's final branch reads
         * left its bit in (`fuseBitTest`): the branch tests it, and the flags
         * are never made. -1 when none.
         */
        this.carryBit = -1;
        /**
         * Whether the instruction being emitted is a `cmp` the block's final
         * conditional branch alone reads (`oweResult`).
         */
        this.owesResult = false;
        /**
         * The width of a `cmp` whose record has its kind and operands and not
         * yet its result (`oweResult`), null when the record is whole.
         * @type {number | null}
         */
        this.resultOwed = null;
        /** Branches that compared a float compare's operands themselves, for the tests. */
        this.fusedCompares = 0;
        /** Each loop head's last block (`planStructure`). @type {Map<number, number>} */
        this.loopEnds = this.structure.loops;
        /**
         * The blocks inside a loop other than a loop's head, in order, each
         * emitted twice: in its loop, and as a copy in a function of the
         * copies that the runtime enters it by (`emitCopies`).
         * @type {number[]}
         */
        this.copies = NO_BLOCKS;
        /** A loop head with an inner entry is ENTERED. An interior block is CLOSED
         * until assigned its one-based copy index. Ordinary blocks stay zero. */
        this.copyIndex = planned?.copyIndex
            ?? i32Table(this.loopEnds.size ? this.region.blocks.length : 0);
        /** Those with no entry when emitted without copies. @type {number[]} */
        this.closed = NO_BLOCKS;
        if (copied !== undefined)
        {
            this.copies = copied;
        }
        else if (this.loopEnds.size > 0)
        {
            const index = this.copyIndex;
            for (let lo = 0; lo < index.length; lo++)
            {
                const hi = this.loopEnds.get(lo) ?? lo;
                for (let at = lo + 1; at <= hi; at++)
                {
                    if (this.loopEnds.has(at))
                    {
                        index[lo] = ENTERED;
                    }
                    else
                    {
                        index[at] = CLOSED;
                    }
                }
            }
            if (!copies)
            {
                openTables();
                try
                {
                    this.reachedInLoops();
                }
                finally
                {
                    closeTables();
                }
            }
            let twice = 0;
            let left = 0;
            for (let at = 0; at < index.length; at++)
            {
                const taken = index[at] === REACHED || (copies && index[at] === CLOSED);
                twice += taken ? 1 : 0;
                left += !taken && index[at] === CLOSED ? 1 : 0;
            }
            this.copies = twice === 0 ? NO_BLOCKS : new Array(twice);
            this.closed = left === 0 ? NO_BLOCKS : new Array(left);
            twice = left = 0;
            for (let at = 0; at < index.length; at++)
            {
                if (index[at] === REACHED || (copies && index[at] === CLOSED))
                {
                    this.copies[twice++] = at;
                    index[at] = twice;
                }
                else if (index[at] === CLOSED)
                {
                    this.closed[left++] = at;
                }
            }
        }
        /** The function of the copies, once emitted (`emitCopies`). */
        this.copiesIndex = -1;
        /** Whether the block being emitted is a copy, and which. */
        this.copying = false;
        this.copyAt = -1;
        /** The block emitted before this one, whose record's kind a guess may take. */
        this.lastEmitted = -1;
        /** The ranges being emitted, innermost last (`emitRange`); `items` three numbers
         * an item: its first block, its last and its kind (`ITEM_LOOP`...). @type {Ranges} */
        this.ranges = this.kept.ranges;
        /** The loop being emitted two turns a wasm turn, and which turn (`emitPairedRange`).
         * @type {{ lo: number, hi: number, turn: number } | null} */
        this.pairing = null;
        /** Whether the current block's remaining instructions are unreachable. */
        this.dead = false;
        /** Whether a jump goes back to the function's dispatch, which is no loop otherwise. */
        this.dispatchedAgain = false;
        /**
         * The block whose instructions are being emitted and their access
         * plan, which a run of pushes or pops looks along (`stackRun` in
         * integer.js).
         * @type {{ instructions: import('../decode/decoder.js').Instruction[],
         *     plan: WindowPlan | null } | null}
         */
        this.emitting = null;
        /**
         * The run of pushes or pops the block's instructions are in
         * (`stackRun`), or null.
         * @type {{ instructions: object[], kind: 'push' | 'pop', from: number,
         *     length: number, base: number } | null}
         */
        this.stackRun = null;
        /** The i32 local a run of pushes keeps esp in, -1 until made. */
        this.runLocal = -1;
        /** Instructions retired in the current block so far, to charge at its end. */
        this.blockRetired = 0;
        /**
         * Of `blockRetired`, the instructions of the blocks before that the block
         * charges for them (`planCounts`), until its first charge.
         */
        this.blockCarried = 0;
        /** By block, the count of the blocks before it that it charges with its own
         * (`planCounts`). @type {Int32Array} */
        this.countIn = lastingI32Table(this.region.blocks.length).fill(0);
        /** Each block's marks made so far, in a build that marks them (`markBlock`).
         * @type {Map<number, number> | null} */
        this.marksMade = null;
        this.instructions = 0;
        // The vector registers the region touches, found by a scan, each given
        // a local: loaded in the prologue, and written back when written.
        /** By xmm index, its local. @type {RegisterTable} */
        this.xmmLocals = this.kept.xmmLocals;
        /** By mm index, its local. @type {RegisterTable} */
        this.mmLocals = this.kept.mmLocals;
        /** @type {RegisterTable} */
        this.xmmWritten = this.kept.xmmWritten;
        /**
         * The xmm registers whose low lane a scalar float form left in a local
         * of its own as well (`setLow` in simd.js), for the next scalar form
         * to read with no lane taken out of the vector: held within a block's
         * straight line, forgotten at any other write of the register. By register, twice the
         * local and one for a double.
         */
        this.lows = this.kept.lows;
        /** Those locals, a register's for a single and for a double; -1 until made. */
        this.lowLocals = wordTable(32, -1);
        /**
         * The locals a fused float compare keeps its operands in while
         * instructions stand between it and its branch (`compareLocal`), by
         * operand and width. @type {Map<string, number>}
         */
        this.compareLocals = spareMap();
        /** The i32 local a fused `bt` keeps its bit in (`fuseBitTest`), -1 until made. */
        this.bitLocal = -1;
        /**
         * The xmm registers whose low lane only their `lows` local holds yet,
         * the vector's own lane behind it: put back (`settleLows`) where the
         * vector is read, at the block's end and on every way out. `LOW_ZERO`: the
         * other lanes are zero too (a scalar load wrote the register).
         */
        this.pendingLows = this.kept.pendingLows;
        /** @type {RegisterTable} */
        this.mmWritten = this.kept.mmWritten;
        /** The instruction being emitted. @type {import('../decode/decoder.js').Instruction} */
        this.current = region.blocks[0].instructions[0];
        /** The store whose code note `checkAccess` already made: `noteStore` for it only keeps
         * the undo log. @type {import('../decode/decoder.js').Instruction | null} */
        this.noted = null;
        /** A store was emitted for the current instruction: check `stale` after it. */
        this.staleCheck = false;
        /** The control depth at the start of the block being emitted. */
        this.blockDepth = 0;
        /** @type {LocalTypes} */
        this.localTypes = this.kept.localTypes;
        for (let k = 0; k < this.width.locals.length; k++)
        {
            this.localTypes.push(this.width.locals[k]);
        }
        /** The v128 scratch locals the code names, as bits (`vecTempLocal`). */
        this.vecTemps = 0;
        this.entryTop = entryTop;
        if (context.features.simd)
        {
            for (let k = 0; k < 3; k++)
            {
                this.localTypes.push(ValType.v128);
            }
            for (let k = 0; k < this.width.upper.length; k++)
            {
                this.localTypes.push(this.width.upper[k]);
            }
            const { xmm, mm } = this.use;
            for (let k = 0; k < xmm.length; k++)
            {
                this.xmmLocals.set(xmm[k], this.localTypes.length + STATE_PARAMS);
                this.localTypes.push(ValType.v128);
            }
            // Mixed code can reach any mantissa through the x87 stack.
            const mixed = this.x87Plan?.hasMmx === true;
            for (let k = 0; k < (mixed ? 8 : mm.length); k++)
            {
                this.mmLocals.set(mixed ? k : mm[k], this.localTypes.length + STATE_PARAMS);
                this.localTypes.push(ValType.i64);
            }
        }
        /** The x87 emission state: the tracker's states per block and the locals. */
        this.x87 = prepareX87(this, entryTop, checked, this.x87Plan);
        this.exits = this.kept.exits;
        this.exitWords = 0;
        this.inlineExits = false;
        this.deferred = this.kept.deferred;
        /** What the ways out store and each kind's part of it, as bits (`planPaths`).
         * @type {Int32Array} */
        this.storedLocals = NO_WORDS;
        /** @type {Words} */
        this.kindMasks = NO_WORDS;
        /** The codes several ways out share (`exitTails`). @type {Words} */
        this.tails = NO_WORDS;
    }

    /** The groups the region's accesses are tested in, null where there is no room to plan. */
    planAccesses(){
        const { context, region } = this;
        const { planning } = this.kept;
        planning.entry = region.entry;
        planning.sources = this.sources;
        planning.edges = this.labels;
        planning.returns = this.returns;
        planning.masked = readsWrapped(context);
        planning.heads = headsOf(this.structure.loops, this.x87Plan?.cut, this.kept.heads);
        planning.long = this.width.bits === 64;
        planning.readsTested = context.flat !== true || this.layout.runBase !== undefined;
        planning.codeBase = this.layout.codeBase ?? 0;
        return planInTables(region.blocks, planning);
    }

    /** Its maps and sets nothing was put in go to the next emitter; what is left in the
     * others is this region's answer, or garbage. */
    giveBack(){
        // The function of its copies has the region's own plan, given back once by that.
        this.copyFunction || this.memoryPlan?.giveBack();
        emptyMap(this.rejoins);
        emptyMap(this.frameDeltas);
        emptyMap(this.fixedFrames);
        keepMap(this.fixedPages);
        keepMap(this.unsupported);
        keepMap(this.refusals);
        keepMap(this.relaxedReads);
        emptyMap(this.testedOnce);
        emptyMap(this.compareLocals);
        keepSet(this.leaving);
        if (EMITTERS.length < SPARE_EMITTERS)
        {
            // With nothing it was for, held until the next one: neither the region and the module
            // nor a table, which is a view of the run's memory and would keep all of it. Its
            // lists stay, emptied.
            this.kept.clear();
            const held = /** @type {any} */ (this);
            for (const field in held)
            {
                if (typeof held[field] === 'object' && held[field] !== this.kept)
                {
                    held[field] = null;
                }
            }
            EMITTERS.push(this);
        }
    }

    /** The local an xmm register lives in. @param {number} index @param {boolean} [write] */
    xmmLocal(index, write = false){
        if (this.pendingLows.has(index))
        {
            // The vector read or written as a whole: its lane put back first.
            // Inside a branch only that way has it, so the lane stays owed.
            if (write && this.controls.length !== this.blockDepth)
            {
                throw new Error(`xmm${index} written in a branch while its low lane is owed`);
            }
            this.settleLow(index, this.controls.length === this.blockDepth);
        }
        if (write)
        {
            this.xmmWritten.set(index);
            this.lows.delete(index);
        }
        return this.xmmLocals.get(index);
    }

    /** The local a register's low lane is in at a width, -1 where none has it.
     * @param {number} index @param {boolean} double */
    heldLow(index, double){
        const low = this.lows.has(index) ? this.lows.get(index) : -1;
        return low >= 0 && (low & 1) === (double ? 1 : 0) ? low >> 1 : -1;
    }

    /**
     * Puts the owed low lanes (`pendingLows`) back into their vectors, here; `clear`: where
     * every later way through has them (the block's straight line), so they are no longer owed.
     *
     * @param {boolean} clear
     */
    settleLows(clear){
        for (let k = 0; k < this.pendingLows.size;)
        {
            const index = this.pendingLows.registers[k];
            this.settleLow(index, clear);
            k += this.pendingLows.has(index) ? 1 : 0;
        }
    }

    /** `settleLows` of one register, where its lane is owed. @param {number} index
     * @param {boolean} clear */
    settleLow(index, clear){
        if (!this.pendingLows.has(index) || !this.lows.has(index))
        {
            return;
        }
        const { b } = this;
        const low = this.lows.get(index);
        const vector = this.xmmLocals.get(index);
        if (this.pendingLows.get(index) === LOW_ZERO)
        {
            b.v128const(ZERO_VECTOR);
        }
        else
        {
            b.localGet(vector);
        }
        // f64x2.replace_lane / f32x4.replace_lane
        b.localGet(low >> 1).simdLane(low & 1 ? 0x22 : 0x20, 0).localSet(vector);
        if (clear)
        {
            this.pendingLows.delete(index);
        }
    }

    /** The local a register's low byte lies in, zero-extended. @param {number} r */
    byteLocal(r){
        if (this.byteLocals[r] < 0)
        {
            this.byteLocals[r] = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(ValType.i32);
        }
        return this.byteLocals[r];
    }

    /** Whether that local has the byte as it is. @param {number} r */
    hasByte(r){
        return ((this.owedBytes | this.heldBytes) >> r & 1) !== 0;
    }

    /** Its byte is in the local alone. @param {number} r */
    oweByte(r){
        this.owedBytes |= 1 << r;
        this.heldBytes &= ~(1 << r);
    }

    /** The register is written whole: nothing is owed to it. @param {number} r */
    dropByte(r){
        this.owedBytes &= ~(1 << r);
        this.heldBytes &= ~(1 << r);
    }

    /**
     * An owed low byte put into its register. In a branch only that way has it, so it stays
     * owed: paid twice it is the same.
     *
     * @param {number} r
     */
    payByte(r){
        const local = this.width.regLocal[r];
        this.b.localGet(local).i32const(0xffffff00 | 0).op(I32.and).localGet(this.byteLocal(r))
            .op(I32.or).localSet(local);
        if (this.controls.length === this.blockDepth)
        {
            this.owedBytes &= ~(1 << r);
            this.heldBytes |= 1 << r;
        }
    }

    /** Every low byte owed, paid. */
    payBytes(){
        for (let r = 0; r < 4; r++)
        {
            if ((this.owedBytes >> r & 1) !== 0)
            {
                this.payByte(r);
            }
        }
    }

    /** Takes a register's low byte out into its local. @param {number} r */
    takeByte(r){
        this.b.localGet(this.width.regLocal[r]).i32const(0xff).op(I32.and)
            .localSet(this.byteLocal(r));
        if (this.controls.length === this.blockDepth)
        {
            this.heldBytes |= 1 << r;
        }
    }

    /**
     * The low bytes as the block at `label` takes them, before a way into it: those it
     * starts with owed in their locals, the others in their registers.
     *
     * @param {number} label
     */
    bringBytes(label){
        const wanted = this.owedIn?.[label] ?? 0;
        for (let r = 0; r < 4; r++)
        {
            const bit = 1 << r;
            if ((wanted & bit) !== 0 && !this.hasByte(r))
            {
                this.takeByte(r);
            }
            else if ((wanted & bit) === 0 && (this.owedBytes & bit) !== 0)
            {
                this.payByte(r);
            }
        }
    }

    /** The low bytes as block `index` starts with them. @param {number} index */
    startBytes(index){
        this.owedBytes = this.owedIn?.[index] ?? 0;
        this.heldBytes = 0;
    }

    /** The i32 local a run of pushes keeps esp as it is after the run in (`stackRun`). */
    stackRunLocal(){
        if (this.runLocal < 0)
        {
            this.runLocal = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(ValType.i32);
        }
        return this.runLocal;
    }

    /**
     * A local of `type` for `use`, made at its first use: a space's i64
     * whole of an access's address (`space`), an address looked up in the frame
     * table (`frames`), or the value a store holds meanwhile.
     *
     * @param {number} type @param {keyof typeof LOCAL_USES} use
     */
    lazyLocal(type, use){
        const key = LOCAL_USES[use] + (use === 'scratch' || use === 'second'
            ? ValType.i32 - type : 0);
        let local = this.lazyLocals[key];
        if (local < 0)
        {
            local = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(type);
            this.lazyLocals[key] = local;
        }
        return local;
    }

    /**
     * The local the delta of frame `frame` is kept in, for accesses whose address
     * the code fixes (`armFixed`): loaded where the registers are (`loadState`).
     *
     * @param {number} frame @param {number} from  the first page the access reaches
     * @param {number} to  the last
     */
    fixedFrameDelta(frame, from, to){
        const reached = this.fixedPages.get(frame) ?? new Set();
        reached.add(from).add(to);
        this.fixedPages.set(frame, reached);
        let local = this.fixedFrames.get(frame);
        if (local === undefined)
        {
            local = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(deltaType(this.layout));
            this.fixedFrames.set(frame, local);
        }
        return local;
    }

    /** The local the stack's frame delta is kept in (`loadStackDelta`, `armStack`). */
    stackDelta(){
        if (this.stackDeltaLocal < 0)
        {
            this.stackDeltaLocal = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(deltaType(this.layout));
        }
        return this.stackDeltaLocal;
    }

    /**
     * The stack's frame delta into its local, from esp as it is: a stack lies in
     * one run of frames (`roadmap/mmu.md`), so the delta holds for every access
     * through esp until esp is moved anywhere (`movesStackAnywhere`) or a call
     * comes back (`loadState`).
     */
    loadStackDelta(){
        if (!this.stackRebased)
        {
            this.deferred.push(this.b.length, FIX_DELTA);
            // Written by the fixup, as the body's account of its locals has it.
            this.b.touch(this.stackDelta(), 3);
        }
    }

    /** What `loadStackDelta` stands for, in a function that takes the delta. */
    fillStackDelta(){
        if (!this.usesStackDelta)
        {
            return;
        }
        const { b } = this;
        b.localGet(registerLocal(this, 4));
        if (this.width.bits === 64)
        {
            b.op(I64.wrap);
        }
        // The frame of the byte below esp: esp at its stack's top lies on the frame past
        // the stack's run, another region's or the null frame.
        b.i32const(1).op(I32.sub).i32const(16).op(I32.shrU);
        if (this.layout.entryBytes === 8)
        {
            // A memory64's 8-byte delta, of the whole address: the stack below 4 GiB, as a
            // loose stack's is (`looseStacks`).
            b.i32const(3).op(I32.shl).loadAt('i64', /** @type {any} */ (this.frames).at)
                .i64const(BigInt(~FRAME_ENTRY_BITS)).op(I64.and).localSet(this.stackDelta());
            return;
        }
        b.i32const(2).op(I32.shl)
            .loadAt('i32', /** @type {any} */ (this.frames).at)
            .i32const(~FRAME_ENTRY_BITS).op(I32.and).localSet(this.stackDelta());
    }

    /**
     * The local a group's frame delta is kept in from its check to its accesses
     * (`emitGroupChecks`, `planned` in `memory.js`), or a pointer's, a local, whose frame
     * was taken for a run (`takeFrame`).
     *
     * @param {object | number} group
     */
    frameDelta(group){
        let local = this.frameDeltas.get(group);
        if (local === undefined)
        {
            local = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(deltaType(this.layout));
            this.frameDeltas.set(group, local);
        }
        return local;
    }

    /**
     * The scalar local an xmm register's low lane is held in (`lows`).
     *
     * @param {number} index @param {boolean} double
     */
    lowLocal(index, double){
        const at = 2 * index + (double ? 1 : 0);
        let local = this.lowLocals[at];
        if (local < 0)
        {
            local = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(double ? ValType.f64 : ValType.f32);
            this.lowLocals[at] = local;
        }
        return local;
    }

    /**
     * A local a fused float compare's operand is kept in across the
     * instructions between it and its branch, which may use the scratch
     * floats it was compared in (`fusesCompare`).
     *
     * @param {0 | 1} operand @param {boolean} double
     */
    compareLocal(operand, double){
        const key = `${operand}${double ? 'd' : 's'}`;
        let local = this.compareLocals.get(key);
        if (local === undefined)
        {
            local = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(double ? ValType.f64 : ValType.f32);
            this.compareLocals.set(key, local);
        }
        return local;
    }

    /** The local an mm register lives in. @param {number} index @param {boolean} [write] */
    mmLocal(index, write = false){
        if (write)
        {
            this.mmWritten.set(index);
        }
        return this.mmLocals.get(index);
    }

    mmxTouchedLocal(){
        return Local.mmxTouched;
    }

    /** Without an x87 tracker the reset stays in the MMX mark until exit. */
    mmxTopReset(){
        this.b.localGet(Local.mmxTouched).i32const(MMX_TOP).op(I32.and);
    }

    /** One of the three v128 scratch locals. @param {number} which */
    vecTempLocal(which){
        this.vecTemps |= 1 << which;
        return Local.vec + which;
    }

    get flagLocals(){
        return this.width.bits === 64 ? FLAG_LOCALS_64 : FLAG_LOCALS;
    }

    /** @param {number} start */
    returnsAt(start){
        return this.returns.get(start) ?? NO_ADDRESSES;
    }

    /** @returns {Translation} */
    emit(){
        const functionIndex = this.emitFunction();
        const { blocks } = this.region;
        /** @type {number[] | undefined} */
        let privateLabels;
        // Of its length from the start: one pushed onto takes room past what it comes to hold.
        let own = 0;
        for (let at = 0; at < blocks.length; at++)
        {
            own += blocks[at].start < SITE ? 1 : 0;
        }
        /** @type {number[]} */
        const labels = new Array(2 * own);
        let given = 0;
        for (let at = 0; at < blocks.length; at++)
        {
            // Several copies can share an address. Only the original can own an entry.
            const { start } = blocks[at];
            if (start < SITE)
            {
                labels[given++] = start;
                labels[given++] = this.entryLabel(at);
            }
            else if (this.context.check)
            {
                (privateLabels ??= []).push(this.entryLabel(at), guestOf(start));
            }
        }
        let cut = this.labelsOf(this.unknownBlocks(), null);
        cut = this.labelsOf(this.shapedBlocks(), cut);
        cut = this.labelsOf(this.closed, cut);
        cut = this.x87.cut.size > 0 ? this.labelsOf([...this.x87.cut], cut) : cut;
        cut = this.leaving.size > 0 ? this.labelsOf([...this.leaving], cut) : cut;
        /** @type {Set<number> | null} */
        let closed = null;
        for (let k = 0; k < this.closed.length; k++)
        {
            const { start } = blocks[this.closed[k]];
            closed = start < SITE ? (closed ?? new Set()).add(start) : closed;
        }
        const made = {
            functionIndex, copiesIndex: this.copiesIndex, labels,
            ...privateLabels ? { privateLabels } : {},
            unsupported: this.unsupported.size > 0 ? this.unsupported : NO_COUNTS,
            refusals: this.refusals.size > 0 ? this.refusals : NO_COUNTS,
            relaxedReads: this.relaxedReads.size > 0 ? this.relaxedReads : NO_COUNTS,
            instructions: this.instructions,
            cut: cut ?? NO_LABELS, closed: closed ?? NO_LABELS,
            entryTop: this.entryTop, loops: this.loops, x87Guards: this.x87.guards,
            x87RelaxedReads: this.x87.relaxedReads, fusedCompares: this.fusedCompares,
            folds: this.folds, stackProofs: this.stackRebased ? -1 : this.proofCount,
        };
        this.giveBack();
        return made;
    }

    /** The entry labels of `blocks` added to a set, made at the first.
     * @param {number[]} blocks @param {Set<number> | null} labels */
    labelsOf(blocks, labels){
        for (let k = 0; k < blocks.length; k++)
        {
            labels = (labels ?? new Set()).add(this.entryLabel(blocks[k]));
        }
        return labels;
    }

    /** A copy needs only the function index. Entry metadata belongs to the region. */
    emitFunction(){
        const { b } = this;
        const blocks = this.region.blocks;
        const memoryPlan = this.memoryPlan;
        if (this.copies.length > 0 && !this.copyFunction)
        {
            // The copies go back to their loops' heads by a call of this
            // function (`rejoinAt`), whose index they need before it is written.
            if (this.context.hash && this.context.features.tailCalls)
            {
                this.selfIndex = this.context.m.reserveFunction(this.context.regionType);
            }
            this.emitCopies(memoryPlan);
            memoryPlan?.resetLocals();
        }
        this.deferred.push(b.length, FIX_BASES);
        this.prologue();
        this.deferred.push(b.length, FIX_OPEN);
        this.open('out', EMPTY);
        // The ways out that hand on an empty record (`exitWithKind`) empty it
        // here, once: each emptied it on its own, and the zeros were moves
        // into the epilogue's registers at every one of them.
        this.open('emptied', EMPTY);
        if (this.x87.active)
        {
            x87EntryCheck(this);
        }
        this.checkFrameAssumptions();
        const dispatch = b.length;
        this.openLoop('dispatch');
        if (memoryPlan !== null && !this.copyFunction)
        {
            openTables();
            try
            {
                this.planTestedOnce(memoryPlan);
            }
            finally
            {
                closeTables();
            }
        }
        if (!this.copyFunction)
        {
            this.planCounts();
        }
        this.ranges = this.kept.ranges;
        this.open('lost', EMPTY);
        this.emitRange(0, blocks.length - 1, false);
        this.close(); // lost
        // Neither a label the function is not entered with nor falling out of the last block,
        // which ends with explicit control, can happen: said aloud if it did, by the region's
        // address (`runSlice` of the host reads it), not run as another block. Only a way out
        // before the dispatch (`exitFrameEntry`) takes such a label for the region's start.
        atState(this.context, b).i32const(guestOf(this.region.entry))
            .storeAt('i32', this.layout.eip);
        b.unreachable();
        this.close(); // dispatch
        if (!this.dispatchedAgain)
        {
            b.loopAsBlock(dispatch);
        }
        this.close(); // emptied
        this.clearRecord();
        this.close(); // out
        this.deferred.push(b.length, FIX_KINDS);
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.markBlocks)
        {
            this.markBlock(BLOCK_MARK_END);
        }
        this.epilogue();
        this.fillDeferred();
        this.dropVecTemps();
        return this.context.m.function(
            this.context.regionType, this.localTypes, this.b,
            this.selfIndex >= 0 ? { at: this.selfIndex } : undefined);
    }

    /**
     * The v128 scratch locals the code never named are declared i32, each in its place. WebKit
     * compiles a function with a v128 anywhere ahead of its first run, used or not: 4.9 bytes
     * of a tab a byte of it, where one its interpreter takes costs 1.2.
     */
    dropVecTemps(){
        for (let which = 0; this.context.features.simd && which < 3; which++)
        {
            if ((this.vecTemps & 1 << which) === 0)
            {
                this.localTypes.set(Local.vec + which - STATE_PARAMS, ValType.i32);
            }
        }
    }

    // --- control structure bookkeeping ---

    /**
     * A control onto the stack of open ones, and its place as its name's innermost
     * (`OPEN_AT`): a region of a hundred blocks keeps a hundred open, and a branch's
     * depth by a search of the names was a quadratic share of emitting.
     *
     * @param {string} name
     */
    push(name){
        const id = controlId(name);
        const { controls } = this;
        controls.push(id, OPEN_AT[id], OPEN_BY[id]);
        OPEN_AT[id] = controls.length - 1;
        OPEN_BY[id] = this.serial;
    }

    /** @param {string} name @param {number} type */
    open(name, type){
        this.push(name);
        this.b.block(type);
    }

    /** @param {string} name */
    openLoop(name){
        if (this.segment && this.loopAt < 0)
        {
            this.loopAt = this.controls.length;
            this.loopPoints = this.pointWords;
        }
        this.push(name);
        this.b.loop(EMPTY);
    }

    /** @param {string} name @param {number} type */
    openIf(name, type = EMPTY){
        this.push(name);
        this.b.if(type);
    }

    /**
     * An `if` whose body is a slow path rarely taken (a spent budget, a fault, a
     * transfer's way out). Not hinted: V8 keeps each hint, ~69 bytes, for the
     * module's life, and the stand ran no slower without them. A branch that data
     * decides (`zero` in `bsf`, `taken`) is an `openIf`.
     *
     * @param {string} name @param {number} type
     */
    openGuard(name, type = EMPTY){
        if (this.guardAt < 0)
        {
            this.guardAt = this.controls.length;
        }
        this.push(name);
        this.b.if(type);
    }

    /**
     * The guard of a guest access's page test, marked unlikely for the engine, so
     * the slow path goes out of line and its spills with it, off the path a loop's
     * accesses take: without it the stand ran 7 % slower (fmath-x87 1.3x). Inside
     * another guard it is out of line already, and goes unmarked.
     *
     * @param {string} name @param {number} type
     */
    openAccessGuard(name, type = EMPTY){
        if (this.guardAt < 0)
        {
            this.b.unlikely();
        }
        this.openGuard(name, type);
    }

    close(){
        const { controls } = this;
        if (controls.length > 0)
        {
            const row = 3 * --controls.length;
            OPEN_AT[controls.rows.get(row)] = controls.rows.get(row + 1);
            OPEN_BY[controls.rows.get(row)] = controls.rows.get(row + 2);
        }
        if (controls.length === this.guardAt)
        {
            this.guardAt = -1;
        }
        if (controls.length === this.loopAt)
        {
            this.closeLoop();
        }
        this.b.end();
    }

    /** The branch depth of an open control by name. @param {string} name */
    depthOf(name){
        const id = CONTROL_IDS.get(name);
        if (id === undefined || OPEN_BY[id] !== this.serial)
        {
            throw new Error(`emit: no open control "${name}"`);
        }
        return this.controls.length - 1 - OPEN_AT[id];
    }

    // --- state block access ---

    /** Pushes the guest address of a layout field. @param {number} offset */
    stateAddress(offset){
        this.b.i32const(offset);
    }

    prologue(){
        // The region entered: the store keeps only the regions a run entered
        // (`Tables.USED`), and lets go what none enters (`entered.js`). Read first, so a hot
        // entry writes once a window.
        const used = offsetPast(usedAt(this.layout), usedSlot(this.region.entry));
        const { b } = this;
        b.loadAt('i32_8u', baseOf(b, used)).i32const(ENTERED_NOW).op(0x71 /* i32.and */)
            .op(0x45 /* i32.eqz */).if(EMPTY);
        const at = baseOf(b, used);
        b.loadAt('i32_8u', baseOf(b, used)).i32const(ENTERED_NOW).op(0x72 /* i32.or */)
            .storeAt('i32_8', at).end();
        this.b.i32const(1).globalSet(this.context.entered);
        this.loadState(true);
        this.resetRun(true);
        // Any block may be the one entered: the bytes one of them starts with owed.
        let owed = 0;
        for (let i = this.owedIn === null ? -1 : this.owedIn.length - 1; i >= 0; i--)
        {
            owed |= /** @type {Uint8Array} */ (this.owedIn)[i];
        }
        for (let r = 0; r < 4; r++)
        {
            if ((owed >> r & 1) !== 0)
            {
                this.takeByte(r);
            }
        }
    }

    /**
     * The stack's window proven at esp as it is now, after an instruction that
     * moved it anywhere; a miss leaves for the variant without the stack's delta,
     * at `next`.
     *
     * @param {number} next
     */
    checkStack(next){
        if (this.stackLowOffset === 0 && this.stackHighOffset === 0)
        {
            return;
        }
        // esp is the proof's own here: its window is the offsets as they are.
        this.deferred.push(this.b.length, FIX_STACK, AT_PROOF);
        this.openGuard('stackFrameMiss', EMPTY);
        this.exitAt(next, Exit.UNTRANSLATED, STACK_FRAME_MISS);
        this.close();
    }

    /**
     * Whether a read that ends at `end`, an address the code itself gives, is left to the look
     * at the function's entry: flat over a run, whose end only rises.
     * @param {number} end
     */
    reaches(end){
        if (!this.hasFixedOperands || this.frames !== null
            || end > /** @type {number} */ (this.layout.runSize))
        {
            return false;
        }
        this.fixedReach = Math.max(this.fixedReach, end);
        return true;
    }

    /** @param {number} [next] Guest PC when resuming inside the region.
     * @param {boolean} [called]  back from a guest call, this function's frame kept */
    checkFrameAssumptions(next, called = false){
        const { b } = this;
        const stack = this.frames !== null && !this.stackRebased
            && (this.stackLowOffset !== 0 || this.stackHighOffset !== 0);
        if (next === undefined && stack && this.hasFixedOperands)
        {
            // Both at the function's entry: one way out, its vector the first that
            // missed, so the block entered is looked up once.
            const vector = this.lazyLocal(ValType.i32, 'frameMiss');
            b.i32const(STACK_FRAME_MISS).i32const(FIXED_FRAME_MISS).i32const(0);
            this.deferred.push(b.length, FIX_FIXED);
            b.op(0x1b /* select */);
            this.deferred.push(b.length, FIX_STACK, AT_ENTRY);
            b.op(0x1b /* select */).localTee(vector);
            this.openGuard('frameMiss', EMPTY);
            this.exitFrameEntry(vector);
            this.close();
            return;
        }
        if (stack)
        {
            // Before the dispatch, the window of the block entered: of the label, or of
            // the block resumed at.
            const how = next === undefined ? AT_ENTRY : called ? AFTER_CALL : 0;
            this.deferred.push(b.length, FIX_STACK, how, undefined, -1,
                next === undefined ? -1 : this.labels.get(next) ?? -1);
            this.openGuard('stackFrameMiss', EMPTY);
            this.missFrames(next, STACK_FRAME_MISS);
            this.close();
        }
        if (this.hasFixedOperands && (this.frames !== null || next === undefined))
        {
            this.deferred.push(b.length, FIX_FIXED);
            this.openGuard('fixedFrameMiss', EMPTY);
            this.missFrames(next, FIXED_FRAME_MISS);
            this.close();
        }
    }

    /** Leaves for a missed assumption of `checkFrameAssumptions`.
     * @param {number | undefined} next @param {number} vector */
    missFrames(next, vector){
        if (next === undefined)
        {
            this.exitFrameEntry(-1, vector);
        }
        else
        {
            this.exitAt(next, Exit.UNTRANSLATED, vector);
        }
    }

    /**
     * By the label this function is entered with, what `of` says of its block, and zero for a
     * label it is never entered with (`entered`).
     * @param {import('./workspace.js').Words} of  by block
     */
    byLabel(of){
        const count = this.region.blocks.length;
        const { copies } = this;
        const table = i32Table(this.copyFunction ? 2 * count + copies.length : count);
        for (let i = 0; i < copies.length && this.copyFunction; i++)
        {
            table[2 * count + i] = of[copies[i]];
        }
        for (let i = 0; i < count && !this.copyFunction; i++)
        {
            table[i] = this.entered(i) ? of[i] : 0;
        }
        return table;
    }

    /**
     * An assumption failed before dispatch. Preserve the PC of the block that
     * was actually entered, including a copied interior entry.
     * @param {number} local  the i32 local holding the vector, or -1 for `vector`
     * @param {number} [vector]
     */
    exitFrameEntry(local, vector = 0){
        const { b } = this;
        openTables();
        try
        {
            const blocks = this.region.blocks;
            const count = blocks.length;
            const { entry } = this.region;
            const caseOf = wordTable(count);
            const deltas = wordTable(count + 1);
            const cases = wordTable(count);
            let used = 0;
            for (let i = 0; i < count; i++)
            {
                const { start } = blocks[i];
                if (start !== entry)
                {
                    const index = /** @type {number} */ (this.labels.get(start));
                    if (!cases[index])
                    {
                        deltas[used++] = guestOf(start) - entry;
                        cases[index] = used;
                    }
                    caseOf[i] = cases[index];
                }
            }
            entrySwitch(b, this.byLabel(caseOf), deltas, used);
            b.i32const(entry).op(I32.add).localSet(Local.eip);
        }
        finally
        {
            closeTables();
        }
        this.charge();
        this.exitWithKind(Exit.UNTRANSLATED, vector, ARITH_FLAGS,
            local < 0 ? undefined : pushVectorOf, local);
    }

    /**
     * The registers, the flags, the vector registers and the x87 block into the
     * locals. `fromParams`: eax to ebx came in as parameters (on entry), so
     * only the other registers are loaded. `site`: back from that guest call's
     * wasm call, whose return reloads what `planPaths` says.
     *
     * @param {boolean} [fromParams] @param {CallSite} [site]
     */
    loadState(fromParams = false, site = undefined){
        const { b, layout, context } = this;
        // The record the last region left, as it left it: its kind is not
        // known here, and a read folds it only when it must. Left in the
        // state block where that is safe (`absentRecord`), else, like the
        // registers, each field loaded only where the body reads it; the
        // flags word so in both (`fillDeferred`).
        this.deferred.push(b.length, FIX_LOAD, WITH_RECORD, site);
        this.pending = null;
        for (let k = 0; k < this.xmmLocals.size; k++)
        {
            const index = this.xmmLocals.registers[k];
            atState(context, b).loadV128At(layout.xmm + index * 16)
                .localSet(this.xmmLocals.get(index));
        }
        for (let k = 0; k < this.mmLocals.size; k++)
        {
            const index = this.mmLocals.registers[k];
            atState(context, b).loadAt('i64', layout.x87 + index * 16)
                .localSet(this.mmLocals.get(index));
        }
        if (this.x87.active)
        {
            x87Prologue(this);
        }
        // The registers, after the x87 empty mask they are loaded under: on
        // entry the ones the parameters did not bring.
        this.deferred.push(b.length, FIX_LOAD, (fromParams ? UNCARRIED : ALL_REGS) | X87_REGS,
            site);
        if (this.frames !== null)
        {
            if (site === undefined)
            {
                // Back from a guest call the function's own is as good: a stack is one
                // run of frames, pinned as its thread is made.
                this.loadStackDelta();
            }
            // The fixed addresses' frames, known once the body is written.
            this.deferred.push(b.length, FIX_FRAMES);
        }
    }

    /**
     * The run's own locals at their start: no record, nothing retired, nothing
     * touched. `fromParams`: the budget the run started with came in as a
     * parameter and goes on.
     *
     * @param {boolean} [fromParams]
     */
    resetRun(fromParams = false){
        const { b } = this;
        if (!fromParams)
        {
            b.localGet(Local.budget).localSet(Local.origin);
            atState(this.context, b).localGet(Local.budget)
                .storeAt('i32', /** @type {number} */ (this.layout.origin));
        }
        b.i32const(0).localSet(Local.mmxTouched);
        b.i32const(0).localSet(Local.stale);
    }

    /**
     * Writes every local back and returns the kind in `t0`. A transfer to
     * another region passes the registers, the record, the flags word and the
     * count as its parameters, so only what lives in the state block alone is
     * written before it, and the rest only when the run leaves for the host.
     */
    epilogue(){
        if (this.pendingLows.size > 0)
        {
            // Every way here put its lanes back; one put back here would be any way's.
            throw new Error('low lanes owed at the epilogue');
        }
        if (this.context.hash)
        {
            // Under `planPaths` the registers, the record and the flags word went
            // in before this, each way out storing what it needs (`kinds`); else
            // here, before the transfer, and past it only what the parameters carry.
            this.storeMemoryState();
            this.storeUncarriedState(undefined, this.pathStores);
            this.transfer();
            this.storeCarriedState(true);
        }
        else
        {
            this.storeState();
            if (this.context.hash)
            {
                this.transfer();
            }
        }
        this.b.localGet(Local.t0);
    }

    /**
     * Every local back into the state block: the registers, the flags made
     * whole, EIP, the count added to the counter word, the vector registers
     * written, the x87 block. The state block is then the truth, as the
     * host reads it and as `loadState` takes it back.
     */
    storeState(){
        this.storeCarriedState(false, this.pathStores ? this.notePoint('full') : undefined);
        this.storeMemoryState();
    }

    /**
     * What a transfer carries in its parameters, into the state block: the
     * registers (all eight, whose unwritten ones came in as parameters and are
     * not in the block), the record, EIP and the count. `chained`: the
     * registers the parameters do not carry, the record and the flags word in
     * already (`kinds`, `storeUncarriedState`); `point`: a trap's, which
     * `planPaths` knows stores them all.
     *
     * @param {boolean} [chained] @param {number} [point]
     */
    storeCarriedState(chained = false, point = undefined){
        const { b, layout, context } = this;
        // The record goes as it is: the helper at every exit would be a
        // fifth of a call-heavy loop, and the next region mostly writes the
        // flags before it reads them. Whoever reads the word folds it.
        this.deferred.push(b.length, FIX_STORE,
            ALL_REGS | WITH_RECORD | (chained ? CHAINED : 0), undefined, point);
        storeIp(context, b, Local.eip);
        atState(context, b);
        atState(context, b).loadAt('i32', layout.counter);
        this.pushOrigin();
        b.op(I32.add).localGet(Local.budget).op(I32.sub);
        b.storeAt('i32', layout.counter);
    }

    /**
     * Ends the run here: no budget left, so no transfer goes on and the next
     * back edge or call leaves. The budget is the count too -- what the run
     * took off it since `origin` -- so the origin goes down by what is left,
     * and the exit charges what ran: zeroing the budget alone charged the
     * rest of the quantum as retired, at every call that ended a turn.
     */
    endBudget(){
        const { b, context } = this;
        atState(context, b);
        this.pushOrigin();
        b.localGet(Local.budget).op(I32.sub)
            .storeAt('i32', /** @type {number} */ (this.layout.origin));
        b.i32const(0).localSet(Local.budget);
    }

    /**
     * Charges the turn for work one instruction does by the length of its operand: `units` of
     * the budget, each about the time an instruction takes. They are not instructions, so the
     * origin goes down with the budget and the count of what retired stays.
     *
     * @param {number} units  the local that holds them
     */
    chargeWork(units){
        const { b, context, layout } = this;
        const origin = /** @type {number} */ (layout.origin);
        const work = layout.regs + CallStack.WORK;
        b.localGet(Local.budget).localGet(units).op(I32.sub).localSet(Local.budget);
        atState(context, b);
        this.pushOrigin();
        b.localGet(units).op(I32.sub).storeAt('i32', origin);
        atState(context, b);
        atState(context, b).loadAt('i32', work).localGet(units).op(I32.add)
            .storeAt('i32', work);
    }

    /** The budget the run started with, which the state block keeps. */
    pushOrigin(){
        atState(this.context, this.b)
            .loadAt('i32', /** @type {number} */ (this.layout.origin));
    }

    /**
     * What a transfer leaves in the state block for its
     * callee rather than in its parameters: esp to edi as far as written, the
     * record and the flags word. All three wait for the whole body
     * (`fillDeferred`): what the body never writes is there already, and at a
     * guest call (`site`) so is what no path to the call wrote since the state
     * block last held it.
     *
     * @param {CallSite} [site] @param {boolean} [chained]  the epilogue's under
     *     `planPaths`, which each kind's stores before it do instead
     */
    storeUncarriedState(site, chained = false){
        const { b } = this;
        this.deferred.push(b.length, FIX_STORE,
            UNCARRIED | WITH_RECORD | (chained ? CHAINED : 0), site);
    }

    /** Whether a local is one of the record's fields. @param {number} local */
    isRecordField(local){
        return this.recordLocals.has(local);
    }

    /**
     * Whether a store of the record takes `local`, where the code of the
     * store's own block wrote the record's kind on every way to it (`must`):
     * the fields that code wrote (`written`). The kind's last write there wrote
     * every field its kind reads, so one the block did not write is an older
     * record's, which nothing reads again. Every local where the kind was not
     * so written, or with no account of the block (no `must`).
     *
     * @param {LocalSet | undefined} must @param {LocalSet} written @param {number} local
     */
    recordTakes(must, written, local){
        return must?.has(Local.kind) !== true || !this.isRecordField(local) || written.has(local);
    }

    /**
     * Before a read of a record whose kind is not known here: where the record
     * is still in the state block (`absentRecord`), its fields taken from there.
     * Not counted as written: the block holds what the locals now do. Written
     * once the function is known to leave its record there (`fillDeferred`): one
     * that loads it has nothing here, and its code is what it was.
     */
    recordHere(){
        if (!this.absentRecord)
        {
            return;
        }
        this.b.touch(Local.kind, 1);
        this.deferred.push(this.b.length, FIX_RECORD);
    }

    /**
     * A `ret` out of the region, `eip` its target: the module's transfer, which looks first at
     * the call waiting for it (`backToCall`). At 32 bits its stores are its own, not the shared
     * epilogue's, through which switch-x87 ran 7-11 % slower on the stand; long mode's go
     * there, as inline they cost a hot loop its registers (vm-x64 2.2x slower).
     */
    returnOut(){
        countReturn(this.context, this.b);
        if (this.context.callReturn !== true || this.width.bits === 64)
        {
            this.exitDynamic(Exit.UNTRANSLATED);
            return;
        }
        this.charge();
        if (this.x87.active)
        {
            // As at any exit: the registers back in their own locals and the
            // top and the mask the plain forms keep in locals written.
            x87Normalise(this);
        }
        this.storeMemoryState();
        // Under `planPaths`, of what the parameters do not carry, what a way
        // here wrote since the state block last held it.
        this.deferred.push(this.b.length, FIX_STORE, UNCARRIED | WITH_RECORD, undefined,
            this.pathStores ? this.notePoint('ret') : -1);
        this.passOn();
    }

    /**
     * What lives in the state block alone, a transfer's callee loading it from
     * there: the vector registers written and the x87 block. At a guest call
     * (`site`) the vector registers wait for the whole body, as
     * `storeUncarriedState`'s do.
     *
     * @param {CallSite} [site]
     */
    storeMemoryState(site){
        const { b, layout } = this;
        this.deferred.push(b.length, FIX_STORE, X87_REGS, site);
        if (site === undefined && this.xmmWritten.size)
        {
            for (let k = 0; k < this.xmmWritten.size; k++)
            {
                const index = this.xmmWritten.registers[k];
                atState(this.context, b).localGet(this.xmmLocal(index))
                    .storeV128At(layout.xmm + index * 16);
            }
        }
        if (this.x87.active && this.x87.hasMmx)
        {
            // A region of both classes: the eight registers are one set with two
            // views, reconciled at every write. `x87Epilogue` writes the words
            // (the top, the masks, the status and control); the registers go
            // back from the mantissas the mm locals hold, each in the form --
            // MMX or relaxed double -- its last write left it, which the form
            // mask names. The run's MMX mark is not consulted: the locals the
            // instructions kept are the truth, an `emms` among them.
            x87Epilogue(this);
            this.storeMixedRegisters();
            return;
        }
        if (this.mmWritten.size > 0)
        {
            // What this run wrote, of the registers the region writes.
            x87DropExact(this, false, true);
            for (let k = 0; k < this.mmWritten.size; k++)
            {
                const index = this.mmWritten.registers[k];
                // A register written on another path still holds its incoming bytes.
                atState(this.context, b).localGet(this.mmLocal(index))
                    .storeAt('i64', layout.x87 + index * 16);
            }
        }
        if (this.x87.active)
        {
            x87Epilogue(this);
        }
        if (this.mmLocals.size > 0)
        {
            // An MMX instruction ran: the x87 stack's top is zero and every
            // register is held, as on the processor. The two are written
            // apart, because an `emms` after them releases the hold -- it
            // wrote the empty mask itself -- and leaves the top at the zero
            // the first of them set.
            this.mmxTopReset();
            b.if(EMPTY);
            atState(this.context, b).i32const(0).storeAt('i32_8', layout.x87Top);
            b.end();
            b.localGet(Local.mmxTouched).i32const(MMX_HELD).op(I32.and);
            b.if(EMPTY);
            atState(this.context, b).i32const(0).storeAt('i32_8', layout.x87Empty);
            b.end();
        }
    }

    /** Stack windows at dispatch, by label.
     * @returns {StackWindows}
     */
    entryWindows(){
        const { blocks } = this.region;
        const n = blocks.length;
        const windowOf = wordTable(n);
        const below = wordTable(n), above = wordTable(n);
        const span = this.stackHighOffset - this.stackLowOffset;
        let count = 0, reach = 0;
        for (let i = 0; i < n; i++)
        {
            const own = /** @type {number} */ (this.labels.get(blocks[i].start));
            const offset = this.stackOffsetOf[own];
            const known = this.stackReached[own] !== 0;
            const low = known ? offset - this.stackLowOffset : span;
            const high = known ? this.stackHighOffset - offset : span;
            let k = 0;
            while (k < count && (below[k] !== low || above[k] !== high))
            {
                k++;
            }
            if (k === count)
            {
                below[k] = low;
                above[k] = high;
                reach = Math.max(reach, low, high);
                count++;
            }
            windowOf[i] = k;
        }
        const { windows } = this.kept;
        windows.below = below;
        windows.above = above;
        windows.labels = this.byLabel(windowOf);
        windows.count = count;
        windows.reach = reach;
        return windows;
    }

    /** Keep scratch indices stable in cached functions. The epilogue's
     * memory64 stores take their scratch first, then the checks from the last
     * one back to the entry switch.
     */
    planFixupLocals(){
        if (this.memory64 && this.x87.active && !this.x87.hasMmx)
        {
            for (let k = 0; k < 8; k++)
            {
                if (this.b.writes(this.x87.base + k))
                {
                    this.memory64.scratch(ValType.f64);
                    break;
                }
            }
            if (this.x87.dyn >= 0 && (this.layout.x87Exact ?? -1) >= 0)
            {
                this.memory64.scratch(ValType.i64);
            }
        }
        /** @type {StackWindows | undefined} */
        let windows;
        const { count, rows } = this.deferred;
        for (let k = count - 1; k >= 0; k--)
        {
            const row = k * FIX_WORDS;
            const kind = rows.get(row + FIX_KIND);
            if (kind === FIX_FRAMES || (kind === FIX_FIXED && this.fixedFrames.size))
            {
                this.lazyLocal(ValType.i32, 'fixedBits');
            }
            if (kind === FIX_STACK && this.usesStackDelta
                && this.layout.stackLo !== undefined && this.layout.stackHi !== undefined)
            {
                if (rows.get(row + FIX_HOW) & AT_ENTRY)
                {
                    windows = this.entryWindows();
                    if (windows.count > 1)
                    {
                        this.lazyLocal(ValType.i32, 'stackMissed');
                    }
                }
                this.lazyLocal(ValType.i32, 'stackLimit');
                this.holdsBounds ||= (rows.get(row + FIX_HOW) & AFTER_CALL) !== 0;
            }
        }
        return windows;
    }

    /**
     * Read spans and local usage from the finished instruction stream. Write
     * each fixup between its spans directly into the module's function storage.
     */
    fillDeferred(){
        const main = this.b;
        const { deferred, exits } = this;
        const onEntry = this.pathStores || this.callSites.count > 0 ? this.writtenOnEntry()
            : NO_SETS;
        const kinds = this.pathStores ? this.planPaths(onEntry) : 0;
        const tails = this.exitTails();
        /** The blocks between `$out` and the kinds', the tails' and the one past them. */
        const tailBlocks = tails > 0 ? tails + 1 : 0;
        const entryWindows = this.planFixupLocals();
        const b = this.b = this.context.m.layout(main);
        b.space = this.space;
        b.frames = this.frames;
        b.range = this.width.range ?? -1;
        b.bases = this;
        b.memory64 = this.memory64;
        const { rows } = deferred;
        const sites = this.callSites.kept;
        for (let k = 0; k < deferred.count; k++)
        {
            const row = k * FIX_WORDS;
            const at = rows.get(row + FIX_AT);
            const kind = rows.get(row + FIX_KIND);
            const how = rows.get(row + FIX_HOW);
            if (kind === FIX_EXIT)
            {
                b.span(main, exits.get(at + AT));
                const depth = exits.get(at + DEPTH);
                const tail = exits.get(at + LINK);
                if (tail)
                {
                    b.br(depth + tail);
                    continue;
                }
                const code = exits.get(at + CODE);
                const emptied = exits.get(at + EMPTY_RECORD) !== 0;
                if (code !== DYNAMIC)
                {
                    this.exitCode(code, emptied && this.pathStores);
                }
                const entry = this.exitEntry(at);
                b.br(!this.pathStores && emptied ? depth - 1
                    : entry === 0 ? depth : depth + tailBlocks + entry);
                continue;
            }
            b.span(main, at);
            switch (kind)
            {
                case FIX_STACK:
                    this.fillStackCheck(how, rows.get(row + FIX_BLOCK), entryWindows);
                    break;
                case FIX_FIXED:
                    // Their entries' CHECK, kept when they were loaded (`fillFrames`).
                    if (this.fixedReach > 0)
                    {
                        b.i32const(Math.max(0, this.fixedReach - WIDEST - NULL_RANGE));
                        atState(this.context, b).loadAt('i32',
                            /** @type {number} */ (this.layout.runTop));
                        b.op(I32.geU);
                    }
                    else if (this.fixedFrames.size > 0)
                    {
                        b.localGet(this.lazyLocal(ValType.i32, 'fixedBits'));
                    }
                    else
                    {
                        b.i32const(0);
                    }
                    break;
                case FIX_FRAMES:
                    this.fillFrames();
                    break;
                case FIX_RECORD:
                    this.fillRecord();
                    break;
                case FIX_BASES:
                    this.fillBases();
                    break;
                case FIX_DELTA:
                    this.fillStackDelta();
                    break;
                case FIX_OPEN:
                    if (this.lazyLocals[LOCAL_USES.runTop] >= 0)
                    {
                        atState(this.context, b).loadAt('i32',
                            /** @type {number} */ (this.layout.runTop));
                        if (this.width.bits === 64)
                        {
                            b.op(I64_EXTEND_U);
                        }
                        b.localSet(this.lazyLocal(this.width.bits === 64 ? ValType.i64
                            : ValType.i32, 'runTop'));
                    }
                    // Raw: the blocks open before `$out`, a tail's and one a kind of
                    // way out but the first, and close after it: each kind's stores
                    // after its block's end, then on to the tail (`fillKinds`).
                    for (let j = (kinds > 1 ? kinds : 0) + tailBlocks; j > 0; j--)
                    {
                        b.byte(0x02).byte(EMPTY);
                    }
                    break;
                case FIX_KINDS:
                    this.fillKinds(tails, kinds);
                    break;
                default:
                {
                    const site = rows.get(row + FIX_SITE) > 0 ? sites[rows.get(row + FIX_SITE) - 1]
                        : undefined;
                    if (kind === FIX_LOAD)
                    {
                        this.fillLoad(main, how, site);
                    }
                    else
                    {
                        this.fillStore(main, how, site, rows.get(row + FIX_POINT), onEntry);
                    }
                }
            }
        }
        this.context.m.finishLayout(main, b);
    }

    /** Pushes whether esp's window leaves the stack.
     * @param {number} how @param {number} block  the block resumed at, or -1
     * @param {StackWindows | undefined} entryWindows */
    fillStackCheck(how, block, entryWindows){
        const { b, layout } = this;
        if (!this.usesStackDelta || layout.stackLo === undefined || layout.stackHi === undefined)
        {
            b.i32const(this.usesStackDelta ? 1 : 0);
            return;
        }
        if (how & AFTER_CALL && this.stackReached[block] !== 0)
        {
            this.fillReturnCheck(this.stackOffsetOf[block]);
            return;
        }
        if (this.holdsBounds && !(how & (AT_PROOF | AFTER_CALL)))
        {
            this.holdStackBounds();
        }
        // At a proof use the offsets as they are. At a block subtract
        // esp's offset there, or allow the whole span if unknown.
        const windows = how & AT_ENTRY ? entryWindows : undefined;
        const span = this.stackHighOffset - this.stackLowOffset;
        const known = (how & AT_PROOF) !== 0 || block >= 0 && this.stackReached[block] !== 0;
        const offset = how & AT_PROOF || !known ? 0 : this.stackOffsetOf[block];
        const low = known ? offset - this.stackLowOffset : span;
        const high = known ? this.stackHighOffset - offset : span;
        const reach = windows?.reach ?? Math.max(low, high);
        if (reach <= STACK_SLACK && layout.stackSafe !== undefined
            && layout.stackRoom !== undefined)
        {
            // Within the slack: esp in the safe range is enough, one compare; out
            // of it (a stack's ends, a small stack) the bounds decide.
            this.pushStackLow();
            atState(this.context, b).loadAt('i32', layout.stackSafe).op(I32.sub);
            atState(this.context, b).loadAt('i32', layout.stackRoom).op(I32.gtU);
            b.if(ValType.i32);
            this.stackBounds(windows, low, high);
            b.else().i32const(0).end();
        }
        else
        {
            this.stackBounds(windows, low, high);
        }
        if (this.width.bits === 64)
        {
            // rsp past 4 GiB is no stack a delta of its low half holds.
            b.localGet(registerLocal(this, 4)).i64const(32n).op(I64.shrU).op(I64.wrap).op(I32.or);
        }
    }

    /**
     * Where the region's window fits the stack, into two locals the function keeps across
     * its guest calls: the least esp at offset 0 and the room above it. They go with the
     * delta it holds: a call that comes back on a fiber's stack is out of them, whatever the
     * thread's bounds say by then.
     */
    holdStackBounds(){
        const { b, context, layout } = this;
        const wide = this.width.bits === 64;
        const type = wide ? ValType.i64 : ValType.i32;
        const stackLo = /** @type {number} */ (layout.stackLo);
        atState(context, b).loadAt('i32', stackLo).i32const(-this.stackLowOffset).op(I32.add);
        if (wide)
        {
            b.op(I64_EXTEND_U);
        }
        b.localSet(this.lazyLocal(type, 'stackFrom'));
        atState(context, b).loadAt('i32', /** @type {number} */ (layout.stackHi));
        atState(context, b).loadAt('i32', stackLo).op(I32.sub)
            .i32const(this.stackHighOffset - this.stackLowOffset).op(I32.sub);
        if (wide)
        {
            b.op(I64_EXTEND_U);
        }
        b.localSet(this.lazyLocal(type, 'stackRoom'));
    }

    /**
     * Pushes whether esp, as a guest call left it, takes the window out of the stack: what
     * `leavesStack` answers, from the bounds the function holds (`holdStackBounds`), whose
     * room is not negative past the entry's own check. The whole of rsp, so one past 4 GiB
     * is out too.
     * @param {number} offset  the offset from the proof of the block after the call
     */
    fillReturnCheck(offset){
        const { b } = this;
        const wide = this.width.bits === 64;
        const type = wide ? ValType.i64 : ValType.i32;
        b.localGet(registerLocal(this, 4)).localGet(this.lazyLocal(type, 'stackFrom'))
            .op(wide ? I64.sub : I32.sub);
        if (offset !== 0 && wide)
        {
            b.i64const(offset).op(I64.sub);
        }
        else if (offset !== 0)
        {
            b.i32const(offset).op(I32.sub);
        }
        b.localGet(this.lazyLocal(type, 'stackRoom')).op(wide ? I64.gtU : I32.gtU);
    }

    /** The local that keeps esp as it was before an instruction lets a frame go. */
    stackWas(){
        return this.lazyLocal(this.width.bits === 64 ? ValType.i64 : ValType.i32, 'stackWas');
    }

    /** Pushes whether esp may lie off the thread's stack, the whole of rsp.
     * @param {boolean} frameGone  it was moved off ebp (`letsFrameGo`): up by less than 64 KiB it
     *     is where an `add esp` of a constant brings it, which nothing looks at; past that the
     *     host looks, a frame so large being rare */
    offStack(frameGone){
        const { b } = this;
        if (frameGone)
        {
            const wide = this.width.bits === 64;
            b.localGet(registerLocal(this, 4)).localGet(this.stackWas())
                .op(wide ? I64.sub : I32.sub);
            wide ? b.i64const(NULL_RANGE).op(I64.geU) : b.i32const(NULL_RANGE).op(I32.geU);
            return;
        }
        this.pushStackLow();
        offStack(b, this.context, this.layout);
        if (this.width.bits === 64)
        {
            b.localGet(registerLocal(this, 4)).i64const(32n).op(I64.shrU).op(I64.wrap).op(I32.or);
        }
    }

    /** Pushes esp's low half. */
    pushStackLow(){
        this.b.localGet(registerLocal(this, 4));
        if (this.width.bits === 64)
        {
            this.b.op(I64.wrap);
        }
    }

    /** Pushes whether a window leaves the stack's bounds: the label's own at the entry,
     * `low` below esp and `high` above it elsewhere.
     * @param {StackWindows | undefined} windows @param {number} low @param {number} high */
    stackBounds(windows, low, high){
        const { b } = this;
        if (!windows || windows.count === 1)
        {
            this.leavesStack(windows?.below[0] ?? low, windows?.above[0] ?? high);
            return;
        }
        const missed = this.lazyLocal(ValType.i32, 'stackMissed');
        for (let i = 0; i <= windows.count; i++)
        {
            b.block(EMPTY);
        }
        b.localGet(Local.label).brTable(windows.labels, 0);
        for (let i = 0; i < windows.count; i++)
        {
            b.end();
            this.leavesStack(windows.below[i], windows.above[i]);
            b.localSet(missed).br(windows.count - 1 - i);
        }
        b.end().localGet(missed);
    }

    /** Pushes whether `[esp - below, esp + above)` leaves the stack's bounds.
     * @param {number} below @param {number} above */
    leavesStack(below, above){
        const { b, context, layout } = this;
        const stackLo = /** @type {number} */ (layout.stackLo);
        // `limit` the room the window leaves, negative where none.
        const limit = this.lazyLocal(ValType.i32, 'stackLimit');
        atState(context, b).loadAt('i32', /** @type {number} */ (layout.stackHi));
        atState(context, b).loadAt('i32', stackLo).op(I32.sub).i32const(below + above).op(I32.sub)
            .localTee(limit).i32const(0).op(I32.ltS);
        this.pushStackLow();
        b.i32const(below).op(I32.sub);
        atState(context, b).loadAt('i32', stackLo).op(I32.sub).localGet(limit).op(I32.gtU)
            .op(I32.or);
    }

    /**
     * The local that holds one of the places the instance is given, set as the function is
     * entered (`fillBases`): V8's first compiler loads a global from memory at each of the
     * hundred reads of a function, twice for a load; the optimising one makes the same code.
     * What only the fixups read, none before them, is read where it is.
     * @param {number} global  its index
     */
    heldBase(global){
        const { stateBase, tablesBase } = this.context;
        const use = global === stateBase ? 'stateBase' : global === tablesBase ? 'tablesBase'
            : 'rangeBase';
        return this.basesHeld ? this.lazyLocals[LOCAL_USES[use]] : this.lazyLocal(
            use === 'rangeBase' && this.layout.address === 'i64' ? ValType.i64 : ValType.i32, use);
    }

    /** Sets the locals of the places read so far, before all else. */
    fillBases(){
        const { b, context, lazyLocals } = this;
        this.basesHeld = true;
        const { stateBase = -1, tablesBase = -1 } = context;
        const range = lazyLocals[LOCAL_USES.rangeBase];
        const state = lazyLocals[LOCAL_USES.stateBase];
        const tables = lazyLocals[LOCAL_USES.tablesBase];
        if (range >= 0)
        {
            b.ranged = true;
            b.globalGet(RANGE_GLOBAL).localSet(range);
        }
        if (state >= 0)
        {
            b.globalGet(stateBase).localSet(state);
        }
        if (tables >= 0)
        {
            b.globalGet(tablesBase).localSet(tables);
        }
    }

    /** Each fixed frame's delta without its entry's bits; whether one may not be taken,
     * gathered for the check of them (`FIX_FIXED`). */
    fillFrames(){
        const { b } = this;
        const bits = this.lazyLocal(ValType.i32, 'fixedBits');
        b.i32const(0).localSet(bits);
        const wide = this.layout.entryBytes === 8;
        const table = /** @type {any} */ (this.frames).at;
        if (this.fixedFrames.size === 0)
        {
            return;
        }
        for (const [frame, local] of this.fixedFrames)
        {
            b.i32const(frame * (wide ? 8 : 4)).loadAt(wide ? 'i64' : 'i32', table)
                .localSet(local);
            fixedFrameMiss(this, local, this.fixedPages.get(frame) ?? []);
            b.localGet(bits).op(I32.or).localSet(bits);
            b.localGet(local);
            if (wide)
            {
                // A memory64's: the whole delta, its frame's high half added.
                b.i64const(~FRAME_ENTRY_BITS).op(I64.and)
                    .i64const(Math.floor(frame / 0x10000) * 2 ** 32).op(I64.add);
            }
            else
            {
                b.i32const(~FRAME_ENTRY_BITS).op(I32.and);
            }
            b.localSet(local);
        }
    }

    /** The record's fields from the state block, where they are still there (`recordHere`). */
    fillRecord(){
        const { b } = this;
        if (this.recordMixed)
        {
            return;
        }
        b.localGet(Local.kind).i32const(RECORD_ABSENT).op(I32.eq);
        b.unlikely();
        b.if(EMPTY);
        for (let f = 0; f < this.recordFields.length; f++)
        {
            const { local, offset, wide } = this.recordFields[f];
            atState(this.context, b).loadAt(wide ? 'i64' : 'i32', this.flagRecord + offset)
                .localSet(local);
        }
        b.end();
    }

    /** `$out` past the tails; each tail's code, then on to its kind's stores (the first's:
     * past the tails' blocks); each kind's stores after its block's end.
     * @param {number} tails @param {number} kinds */
    fillKinds(tails, kinds){
        const { b, storedLocals, kindMasks } = this;
        if (tails > 0)
        {
            b.br(tails);
        }
        for (let k = 0; k < tails; k++)
        {
            const at = k * TAIL_WORDS;
            const entry = this.tails[at + TAIL_ENTRY];
            b.byte(0x0b);
            this.exitCode(this.tails[at + TAIL_CODE], this.tails[at + TAIL_EMPTIED] !== 0);
            if (k < tails - 1 || entry > 0)
            {
                b.br(tails - 1 - k + entry);
            }
        }
        if (tails > 0)
        {
            b.byte(0x0b);
        }
        for (let j = 0; j < kinds; j++)
        {
            if (j > 0)
            {
                b.byte(0x0b);
            }
            for (let k = 0; k < storedLocals.length; k++)
            {
                if (kindMasks[j] & 1 << k)
                {
                    this.storeLocal(b, storedLocals[k]);
                }
            }
            if (j < kinds - 1)
            {
                b.br(kinds - 1 - j);
            }
        }
        if (kinds > 1)
        {
            b.byte(0x0b);
        }
    }

    /**
     * The registers the parameters carry are not in the block between
     * regions: each is stored when the run leaves for the host, and a
     * reload (after a trap's handler) takes each back -- the next transfer
     * passes them whether the region names them or not. The others are.
     *
     * @param {Body} main  the body as emitted @param {number} how
     * @param {CallSite | undefined} site
     */
    fillLoad(main, how, site){
        const { b, context, layout, width } = this;
        const reloads = site?.reloads;
        const regs = how & (ALL_REGS | UNCARRIED) ? width.regs : 0;
        for (let r = 0; r < regs; r++)
        {
            const local = width.regLocal[r];
            const carried = width.carried.includes(r);
            if (carried ? !(how & ALL_REGS) : !main.uses(local))
            {
                continue;
            }
            if (reloads === undefined || reloads.has(local))
            {
                atState(context, b).loadAt(width.bits === 64 ? 'i64' : 'i32',
                    layout.regs + r * width.slot).localSet(local);
            }
            else
            {
                leftUnwritten(this, local);
            }
        }
        if (how & X87_REGS && this.x87.active && !this.x87.hasMmx)
        {
            let used = 0;
            for (let k = 0; k < 8; k++)
            {
                used |= main.uses(this.x87.base + k) ? 1 << k : 0;
            }
            x87LoadRegisters(this, used);
        }
        if (!(how & WITH_RECORD))
        {
            return;
        }
        // The record's fields and the flags word as the registers: one the
        // body never names is not loaded (`uses` counts writes too: a path that leaves
        // before the write stores the value it came in with).
        if (this.absentRecord && !this.recordMixed)
        {
            // Not loaded: marked as still in the block, where a read that
            // needs it finds it (`recordHere`). Wherever any field would
            // have been loaded - a read of it follows on some way - so
            // the kind is never a stale one there.
            let any = false;
            for (let f = 0; f < this.recordFields.length; f++)
            {
                const { local } = this.recordFields[f];
                any ||= main.uses(local) && (reloads === undefined || reloads.has(local));
            }
            if (any)
            {
                b.i32const(RECORD_ABSENT).localSet(Local.kind);
            }
        }
        else if (site?.emptied === true)
        {
            this.clearRecord(main);
        }
        else
        {
            for (let f = 0; f < this.recordFields.length; f++)
            {
                const { local, offset, wide } = this.recordFields[f];
                if (!main.uses(local))
                {
                    continue;
                }
                if (reloads === undefined || reloads.has(local))
                {
                    atState(context, b).loadAt(wide ? 'i64' : 'i32', this.flagRecord + offset)
                        .localSet(local);
                }
                else
                {
                    leftUnwritten(this, local);
                }
            }
        }
        if (main.uses(Local.flags) && (reloads === undefined || reloads.has(Local.flags)))
        {
            atState(context, b).loadAt('i32', layout.eflags).localSet(Local.flags);
        }
    }

    /**
     * Whether a store of `local` is due at a piece: of a `ret` back to its call what
     * its point stores; chained, what the state block does not hold between
     * regions; at a guest call what some way to it wrote; elsewhere all.
     *
     * @param {number} local @param {number} stores  the point's, or -1 @param {boolean} chained
     * @param {CallSite | undefined} site @param {LocalSet | undefined} entered
     */
    storeDue(local, stores, chained, site, entered){
        if (stores >= 0)
        {
            return (stores & storeBit(local)) !== 0;
        }
        return chained ? !this.pathStored(local)
            : site === undefined || site.written.has(local) || entered?.has(local) === true;
    }

    /**
     * At a guest call, what the state block holds already stays: only
     * what some way to the call wrote since it last held it is stored.
     * A `ret` back to its call the same (`planPaths`), and the epilogue's
     * stores leave out what its kinds stored.
     *
     * @param {Body} main  the body as emitted @param {number} how
     * @param {CallSite | undefined} site @param {number} point
     * @param {ArrayLike<LocalSet>} onEntry
     */
    fillStore(main, how, site, point, onEntry){
        const { b, context, layout, width } = this;
        const chained = (how & CHAINED) !== 0;
        const entered = site === undefined ? undefined : onEntry[site.block];
        const stores = point >= 0 && this.points.get(point + STORES) !== FULL_STORE
            ? this.points.get(point + STORES) : -1;
        const regs = how & (ALL_REGS | UNCARRIED) ? width.regs : 0;
        for (let r = 0; r < regs; r++)
        {
            const local = width.regLocal[r];
            const carried = width.carried.includes(r);
            if ((carried ? how & ALL_REGS : main.writes(local))
                && this.storeDue(local, stores, chained, site, entered))
            {
                atState(context, b).localGet(local)
                    .storeAt(width.bits === 64 ? 'i64' : 'i32', layout.regs + r * width.slot);
            }
        }
        if (how & X87_REGS && this.x87.active && !this.x87.hasMmx)
        {
            let written = 0;
            for (let k = 0; k < 8; k++)
            {
                written |= main.writes(this.x87.base + k) ? 1 << k : 0;
            }
            x87StoreRegisters(this, written);
        }
        if (site !== undefined && how & X87_REGS && this.xmmWritten.size > 0)
        {
            // `storeMemoryState`'s vector registers.
            for (let k = 0; k < this.xmmWritten.size; k++)
            {
                const index = this.xmmWritten.registers[k];
                const local = this.xmmLocal(index);
                if (this.storeDue(local, stores, chained, site, entered))
                {
                    atState(context, b).localGet(local)
                        .storeV128At(layout.xmm + index * 16);
                }
            }
        }
        if (!(how & WITH_RECORD))
        {
            return;
        }
        // One the body never writes is what the state block holds all along: its value on
        // entry, or a callee's after a wasm call. Of a record the block's own code wrote on
        // every way here, the fields that code wrote (`recordTakes`).
        const must = stores < 0 ? site?.must : undefined;
        for (let f = 0; f < this.recordFields.length; f++)
        {
            const { local, offset, wide } = this.recordFields[f];
            if (main.writes(local) && this.storeDue(local, stores, chained, site, entered)
                && (site === undefined || this.recordTakes(must, site.written, local)))
            {
                atState(context, b).localGet(local)
                    .storeAt(wide ? 'i64' : 'i32', this.flagRecord + offset);
            }
        }
        if (main.writes(Local.flags)
            && this.storeDue(Local.flags, stores, chained, site, entered))
        {
            atState(context, b).localGet(Local.flags).storeAt('i32', layout.eflags);
        }
    }

    /**
     * The stack's window over the region: each block's esp as an offset from a proof
     * (the region's entry, after an instruction that moved it anywhere, `checkStack`,
     * or a call's return), one offset from each proof that reaches the block. False
     * where a loop moves esp by a turn, or one proof brings it to a block at two offsets.
     */
    boundedStack(){
        const count = this.region.blocks.length;
        this.stackReached = wordTable(count);
        this.stackOffsetOf = wordTable(count);
        openTables();
        try
        {
            const windows = f64Table(6 * count);
            const values = STACK_VALUES.of(this.width.bits === 64 ? 16 : 8);
            const order = wordTable(count);
            const work = this.kept.walk.over(this.stackReached, this.stackOffsetOf, count);
            // Each conflict adds one proof. Its block's window stays the same.
            for (;;)
            {
                const conflict = this.stackOffsets(windows, values, work, order);
                if (conflict === null)
                {
                    return true;
                }
                if (conflict < 0 || this.stackProofs[conflict])
                {
                    return false;
                }
                this.stackProofs[conflict] = 1;
                order[this.proofCount++] = conflict;
            }
        }
        finally
        {
            closeTables();
        }
    }

    /**
     * Each proof reaching a block contributes its own offset to the
     * bounds. Two offsets from the same proof force a new proof there.
     * @param {Float64Array} windows @param {import('./register-values.js').Values} values
     * @param {StackWalk} work @param {Words} order
     */
    stackOffsets(windows, values, work, order){
        const blocks = this.region.blocks;
        const count = blocks.length;
        let lowest = 0;
        let highest = 0;
        work.reset();
        const entry = this.labels.get(this.region.entry) ?? -1;
        if (entry < 0)
        {
            return -1;
        }
        // Entry, an arbitrary reset, a checked block and a call return
        // have disjoint proof numbers, even for code near address zero.
        if (!this.stackProofs[entry])
        {
            work.add(entry, -1, 0);
        }
        for (let k = 0; k < this.proofCount; k++)
        {
            work.add(order[k], count + order[k], 0);
        }
        while (work.pending)
        {
            const { pending, rows } = work;
            work.pending = rows[pending + 4];
            const at = rows[pending];
            const fromIn = rows[pending + 1];
            const offsetIn = rows[pending + 2];
            const block = blocks[at];
            const row = 6 * at;
            if (!windows[row + 5] && !stackWindow(block, this.width.bits === 64 ? 8 : 4,
                movesStackAnywhere, windows, row, values))
            {
                return -1;
            }
            // Kept here until the walk ends: a double a field is given is a number made anew.
            const low = Math.min(offsetIn + windows[row], windows[row + 2]);
            const high = Math.max(offsetIn + windows[row + 1], windows[row + 3]);
            lowest = Math.min(lowest, low);
            highest = Math.max(highest, high);
            const reset = windows[row + 5] === 2;
            const origin = reset ? at : fromIn;
            const moved = (reset ? 0 : offsetIn) + windows[row + 4];
            const delta = moved | 0;
            if (delta !== moved)
            {
                return -1;
            }
            // A call returning to this region has already checked the callee's
            // final stack pointer in checkFrameAssumptions, including ret n.
            const returned = this.callReturn && callsOut(block, this.labels)
                ? block.exit.next : undefined;
            const list = this.structure.successors;
            for (let m = list.first[at]; m < list.first[at + 1]; m++)
            {
                const index = list.to[m];
                const target = blocks[index].start;
                if (this.stackProofs[index])
                {
                    // A proof's block takes esp as it comes.
                    continue;
                }
                const from = target === returned ? -2 - at : origin;
                const offset = target === returned ? 0 : delta;
                if (!work.add(index, from, offset))
                {
                    return index;
                }
            }
        }
        this.stackLowOffset = lowest;
        this.stackHighOffset = highest;
        return null;
    }

    /** The locals the ways out store that the body writes: the registers the parameters do
     * not carry, the record's fields and the flags word. @param {Body} main */
    storedOf(main){
        const { recordFields, width } = this;
        const { regLocal } = width;
        const all = i32Table(regLocal.length + recordFields.length + 1);
        let count = 0;
        for (let k = 0; k < all.length; k++)
        {
            const local = k < regLocal.length ? regLocal[k]
                : recordFields[k - regLocal.length]?.local ?? Local.flags;
            if (this.pathStored(local) && main.writes(local))
            {
                all[count++] = local;
            }
        }
        const stored = i32Table(count);
        for (let k = 0; k < count; k++)
        {
            stored[k] = all[k];
        }
        return stored;
    }

    /**
     * What a point must store, as bits of `storedLocals`.
     * @param {number} point @param {boolean} returning @param {ArrayLike<LocalSet>} onEntry
     */
    dirtyAt(point, returning, onEntry){
        const { points, storedLocals: stored } = this;
        const source = points.get(point + SOURCE);
        const entered = source > 0 ? onEntry[source - 1] : null;
        const written = points.get(point + SNAPSHOT) & 0xffff;
        const must = points.get(point + SNAPSHOT) >>> 16;
        // Exit tails share their stores. Only a return can omit fields
        // of a record its own block wrote on every path.
        const mine = returning && (must & 1 << Local.kind) !== 0;
        let due = 0;
        for (let k = 0; k < stored.length; k++)
        {
            const local = stored[k];
            if ((written & storeBit(local)) || ((entered === null || entered.has(local))
                && (!mine || !this.isRecordField(local))))
            {
                due |= 1 << k;
            }
        }
        return due;
    }

    /** A store's read of `local`, which its stretch of code exposes unless it wrote it.
     * @param {LocalSet | undefined} exposed @param {number} local @param {number} must */
    noteRead(exposed, local, must){
        this.recordMixed ||= this.isRecordField(local) && !(must & 1 << Local.kind);
        if (!(must & storeBit(local)))
        {
            exposed?.add(local);
        }
    }

    /**
     * What each way out of the region and each `ret` to its call store, and what
     * each call's return reloads (`pathStores`). A way out stores what some way
     * to it wrote since the state block last held it -- the run's start, or a
     * call's return, after which the block holds everything -- of what lives in
     * the state block between regions: the registers the parameters do not
     * carry, the record's fields and the flags word. The ways out share one
     * epilogue: its stores are of a few kinds (`EXIT_KINDS`), all the region
     * writes and the sets most ways out need, each in a block of its own after
     * `$out` that joins the rest after its stores, and a way out branches to the
     * least kind that holds what it needs. A chain of stores, each way out
     * entering it at the first link it needs, cost V8 a move of every local
     * still to store at each link's join: forty on str's hottest way out, +1.9 %.
     * A return then reloads only what is
     * read before it is written on a way on from it -- by the code, by a way
     * out's or a call's stores, as a transfer's or a call's parameters -- and
     * every other local keeps what it held before the call, which nothing
     * reads. Before, every way out stored all the region writes, and so every
     * return reloaded all it names: the record above all, which the code after
     * a call nearly always writes before it leaves.
     *
     * @param {LocalSet[]} onEntry  `writtenOnEntry`
     * @returns {number}  how many kinds (`kindMasks`), all the region writes first
     */
    planPaths(onEntry){
        const main = this.b;
        const { width } = this;
        const stored = this.storedOf(main);
        this.storedLocals = stored;
        let carried = 0;
        for (let k = 0; k < width.carried.length; k++)
        {
            carried |= 1 << width.regLocal[width.carried[k]];
        }
        // A set of `stored` as bits, bit k its k-th: a way out's need
        // is one number, where a list was made for each.
        const all = 2 ** stored.length - 1;
        const { exits, points } = this;
        const { kept: sites, count: calls } = this.callSites;
        // Only i386 plans these paths. At most five non-carried registers,
        // five record fields and the flags word give 2048 possible masks.
        const ways = wordTable(all + 1);
        for (let row = 0; row < this.exitWords; row += EXIT_WORDS)
        {
            const need = this.dirtyAt(exits.get(row + POINT), false, onEntry);
            exits.set(row + LINK, need);
            ways[need]++;
        }
        // Keep the most frequent masks in stable order. A negative count
        // marks a mask already considered, including the mandatory first one.
        const masks = wordTable(EXIT_KINDS);
        this.kindMasks = masks;
        masks[0] = all;
        let kinds = 1;
        ways[all] = -ways[all];
        for (let row = 0; row < this.exitWords; row += EXIT_WORDS)
        {
            const need = exits.get(row + LINK);
            const count = ways[need];
            if (count <= 0)
            {
                continue;
            }
            ways[need] = -count;
            let at = kinds;
            while (at > 1 && count > -ways[masks[at - 1]])
            {
                if (at < EXIT_KINDS)
                {
                    masks[at] = masks[at - 1];
                }
                at--;
            }
            if (at < EXIT_KINDS)
            {
                masks[at] = need;
            }
            kinds = Math.min(kinds + 1, EXIT_KINDS);
        }
        const kindStores = wordTable(kinds);
        for (let j = 0; j < kinds; j++)
        {
            kindStores[j] = carried | storesOf(stored, masks[j]);
        }
        for (let row = 0; row < this.exitWords; row += EXIT_WORDS)
        {
            // The least of the kinds that stores all this way out needs (none needs a
            // carried one: `stored` has none).
            const need = exits.get(row + LINK);
            exits.set(row + LINK, 0);
            let entry = 0;
            for (let j = 1; j < kinds; j++)
            {
                if (bitsIn(masks[j]) < bitsIn(masks[entry]) && (need & ~masks[j]) === 0)
                {
                    entry = j;
                }
            }
            points.set(exits.get(row + POINT) + STORES, kindStores[entry]);
            exits.set(row + POINT, entry);
        }
        for (let point = 0; point < this.pointWords; point += POINT_WORDS)
        {
            const source = points.get(point + SOURCE);
            const exposed = source < 0 ? sites[~source].after : this.blockExposed[source - 1];
            let stores = points.get(point + STORES);
            if (stores === RETURN_STORE)
            {
                stores = carried | storesOf(stored, this.dirtyAt(point, true, onEntry));
                points.set(point + STORES, stores);
            }
            else if (stores === FULL_STORE)
            {
                stores = kindStores[0];
            }
            for (; stores; stores &= stores - 1)
            {
                const bit = 31 - Math.clz32(stores & -stores);
                this.noteRead(exposed, bit === EBX_BIT ? width.regLocal[3] : bit,
                    points.get(point + SNAPSHOT) >>> 16);
            }
        }
        for (let k = 0; k < calls; k++)
        {
            const site = sites[k];
            const entered = onEntry[site.block];
            const must = /** @type {LocalSet} */ (site.must);
            for (let n = 0; n < stored.length; n++)
            {
                const local = stored[n];
                if ((site.written.has(local) || entered.has(local))
                    && this.recordTakes(must, site.written, local))
                {
                    this.noteRead(site.exposed, local, this.snapshot(must));
                }
            }
        }
        // What is read before written from the start of each block on, the way a
        // call's return goes on into its block after the call, its reloads.
        const blocks = this.region.blocks;
        const next = this.structure.successors;
        const live = setsFor(blocks.length, this.kept.live);
        for (let changed = true; changed;)
        {
            changed = false;
            for (let i = blocks.length - 1; i >= 0; i--)
            {
                const exposed = this.blockExposed[i];
                if (exposed === undefined)
                {
                    continue;
                }
                const last = this.callSites.last[i];
                const after = this.labels.get(blocks[i].exit.next);
                for (let site = last; site; site = site.previous)
                {
                    const reloads = site.reloads ??= localSet();
                    if (after !== undefined)
                    {
                        reloads.addAll(live[after]);
                    }
                    reloads.addAll(/** @type {LocalSet} */ (site.after));
                }
                if (live[i].addAll(exposed))
                {
                    changed = true;
                }
                // Past a call nothing goes on with the block's own locals: a return reloads.
                if (last === undefined)
                {
                    for (let k = next.first[i]; k < next.first[i + 1]; k++)
                    {
                        if (live[i].addAllBut(live[next.to[k]], this.blockKill[i]))
                        {
                            changed = true;
                        }
                    }
                }
            }
        }
        if (this.storesOutside)
        {
            // A store no block's code holds: whatever any reads.
            for (let n = 0; n < calls; n++)
            {
                const site = sites[n];
                const reloads = localSet().add(Local.flags);
                for (let r = 0; r < width.regLocal.length; r++)
                {
                    reloads.add(width.regLocal[r]);
                }
                reloads.addAll(this.recordLocals);
                site.reloads = reloads;
            }
        }
        return kinds;
    }

    /**
     * Whether a local lives in the state block between regions, which a way out
     * stores only where a way to it wrote (`planPaths`): a register the
     * parameters do not carry, a record field, the flags word.
     *
     * @param {number} local
     */
    pathStored(local){
        const { width } = this;
        const r = width.regLocal.indexOf(local);
        return r >= 0 ? !width.carried.includes(r)
            : local === Local.flags || this.recordLocals.has(local);
    }

    /**
     * A register, a record field or the flags word into its place in the state
     * block.
     *
     * @param {Body} b @param {number} local
     */
    storeLocal(b, local){
        const { layout, width } = this;
        const r = width.regLocal.indexOf(local);
        atState(this.context, b).localGet(local);
        if (r >= 0)
        {
            b.storeAt(width.bits === 64 ? 'i64' : 'i32', layout.regs + r * width.slot);
            return;
        }
        for (let f = 0; f < this.recordFields.length; f++)
        {
            const field = this.recordFields[f];
            if (field.local === local)
            {
                b.storeAt(field.wide ? 'i64' : 'i32', this.flagRecord + field.offset);
                return;
            }
        }
        b.storeAt('i32', layout.eflags);
    }

    /**
     * What each block may start with written and not yet back in the state
     * block, for a guest call's stores (`fillDeferred`): the union over its
     * ways in of what each wrote since the state block was last the truth --
     * the run's start, which loads what the region names, or a wasm call's
     * return, after which everything is loaded back. A call that leaves the
     * region starts what follows anew, as an entry does. A block not emitted in
     * this function runs nothing here.
     *
     * @returns {LocalSet[]}  by block, the locals
     */
    writtenOnEntry(){
        const blocks = this.region.blocks;
        const into = setsFor(blocks.length, this.kept.into);
        const ways = this.structure.successors;
        /** The blocks to look at: each in `work` once (`queued`). */
        const work = wordTable(blocks.length);
        const queued = u8Table(blocks.length).fill(1);
        let left = blocks.length;
        for (let i = 0; i < left; i++)
        {
            work[i] = i;
        }
        while (left > 0)
        {
            const i = work[--left];
            queued[i] = 0;
            const written = this.blockWrites[i];
            if (written === undefined || this.callSites.last[i] !== undefined
                || callsOut(blocks[i], this.labels))
            {
                continue;
            }
            for (let k = ways.first[i]; k < ways.first[i + 1]; k++)
            {
                const j = ways.to[k];
                const grew = j !== i && into[j].addAll(into[i]);
                if ((into[j].addAll(written) || grew) && queued[j] === 0)
                {
                    queued[j] = 1;
                    work[left++] = j;
                }
            }
        }
        return into;
    }

    /**
     * The eight registers of a region that translated both classes, back into
     * the state block from the mantissas the mm locals hold. A register written
     * by either class is stored. The mantissa is the mm local's whichever class
     * wrote it: an x87 write kept the mm local equal to the double's bits, an
     * MMX write to the value it stored.
     */
    storeMixedRegisters(){
        const { b, layout } = this;
        x87DropExact(this, true, true);
        for (let p = 0; p < 8; p++)
        {
            const at = layout.x87 + p * 16;
            const mm = this.mmLocals.get(p);
            // Stored where the run wrote it, by either class: an MMX write marks
            // the run's MMX mark (its local is the mantissa), an x87 one the
            // dirty mask.
            b.localGet(Local.x87Dirty);
            if (this.mmWritten.has(p))
            {
                b.localGet(Local.mmxTouched).i32const(MMX_WRITTEN_SHIFT).op(I32.shrU)
                    .op(I32.or);
            }
            b.i32const(1 << p).op(I32.and);
            this.openIf(controlName('mixed', p), EMPTY);
            atState(this.context, b).localGet(mm).storeAt('i64', at);
            this.close();
        }
    }


    /**
     * An untranslated exit with budget left tail-calls the module's transfer
     * function (`finishModule`) with its EIP and the state a transfer carries:
     * the entry hash names the region to go on in, or the transfer leaves as
     * this epilogue would have. The state block is complete but for what the
     * parameters carry, so the callee's prologue reads what this epilogue wrote.
     */
    transfer(){
        const { b } = this;
        b.localGet(Local.t0).i32const(Exit.UNTRANSLATED).op(I32.eq)
            .localGet(Local.budget).i32const(0).op(I32.gtS).op(I32.and);
        this.openIf('transfer');
        this.rejoinAt();
        this.passOn();
        this.close();
    }

    /** The module's transfer tail-called for `eip`, all but the parameters' in the state block. */
    passOn(){
        const { b } = this;
        if (this.context.check)
        {
            b.i32const(this.region.entry).globalSet(this.context.check.caller);
        }
        b.localGet(Local.eip);
        for (let local = Local.budget; local < STATE_PARAMS; local++)
        {
            b.localGet(local);
        }
        b.returnCall(/** @type {number} */ (this.context.transfer));
    }

    /** Mark on insertion so the walk holds at most one entry per interior block. */
    reachedInLoops(){
        const { reentered, successors } = this.structure;
        const index = this.copyIndex;
        const work = wordTable(index.length);
        let count = 0;
        for (let i = -1; i < reentered.length; i++)
        {
            const at = i < 0 ? this.labels.get(this.region.entry)
                : this.labels.placed[reentered.items[i]];
            if (at !== undefined && index[at] === CLOSED)
            {
                index[at] = REACHED;
                work[count++] = at;
            }
        }
        for (let i = 0; i < count; i++)
        {
            const at = work[i];
            for (let k = successors.first[at]; k < successors.first[at + 1]; k++)
            {
                const to = successors.to[k];
                if (index[to] === CLOSED)
                {
                    index[to] = REACHED;
                    work[count++] = to;
                }
            }
        }
    }

    /**
     * The blocks the region's function has no entry for whatever the stack:
     * compiled for the x87 stack in another shape than the entry's, or for none
     * known. A copy leaving for one goes through the hash, which finds the region
     * compiled for the stack the machine has there.
     *
     * @returns {Set<number>}
     */
    shapeCut(){
        this.shapeCutBlocks ??= new Set([...this.x87.cut, ...this.unknownBlocks(),
            ...this.shapedBlocks()]);
        return this.shapeCutBlocks;
    }

    /**
     * In the function of a region's copies, the way back to a loop's head the
     * copy left for (`jumpTo`): a call of the region's own function, entered
     * with the head's label as the entry hash would enter it, without the
     * hash's look. A copy runs from a return come back from outside the
     * region to the first jump back, and a region whose calls' returns came
     * back so (a ret to another call than the one waiting, a callee not yet
     * translated) went through the hash on every such turn. With the x87 stack at
     * another top than the function is compiled for, the hash is asked, as its key has the top.
     */
    rejoinAt(){
        const { b, rejoin } = this;
        for (const [address, label] of this.rejoins)
        {
            b.localGet(Local.eip).i32const(address).op(I32.eq);
            if (this.x87.active)
            {
                b.localGet(Local.x87Top).i32const(this.entryTop).op(I32.eq).op(I32.and);
            }
            this.openIf('rejoin');
            if (this.context.check)
            {
                b.i32const(TransferPath.back).i32const(this.region.entry).localGet(Local.eip);
                this.x87.active ? b.localGet(Local.x87Top) : b.i32const(-1);
                // With the label its own top: a module may hold the region at several.
                b.i32const(address).i64const(BigInt(this.entryLabel(label))
                    | BigInt(this.entryTop) << 32n).call(this.context.check.hook);
            }
            b.i32const(label);
            for (let local = Local.budget; local < STATE_PARAMS; local++)
            {
                b.localGet(local);
            }
            b.returnCall(rejoin);
            this.close();
        }
    }

    // --- flags ---

    /**
     * Folds the record into the flags word, unless the word is known to be
     * whole already. Afterwards the record is EAGER.
     */
    materialise(){
        if (this.pending && this.pending.kind === Kind.EAGER)
        {
            return;
        }
        const { b } = this;
        // Where the record is not known here (a block's or the epilogue's
        // start) it is often whole already: then no call.
        const unknown = this.pending === null;
        if (unknown)
        {
            b.localGet(Local.kind);
            this.openIf('lazyFlags');
            this.recordHere();
        }
        b.localGet(Local.kind).localGet(Local.res).localGet(Local.op1).localGet(Local.op2)
            .localGet(Local.cin).localGet(Local.flags);
        b.call(this.context.materialise);
        this.folds++;
        b.localSet(Local.flags);
        b.i32const(0).localSet(Local.kind);
        if (unknown)
        {
            this.close();
        }
        this.pending = recordOf(Kind.EAGER, 2);
    }

    /**
     * Makes the word own CF, which is all an `inc` or `dec` keeps of the
     * flags before it: a known record's CF is computed inline into the word
     * (a `dec ecx` after an `add` or `xor` in a loop called the helper each
     * turn for five flags the `dec` overwrites); an unknown one is folded
     * only when its kind does not leave CF in the word already -- a counting
     * loop's head meets its own `dec`'s record there -- and first tried as
     * the record the block is expected to be entered with (`blockHint`), whose
     * carry is one compare: a `dec` after the `test` or the `cmp` of the
     * block before. The record stays as it was otherwise, its word agreeing
     * with it.
     */
    carryIntoWord(){
        const { b } = this;
        const pending = this.pending;
        if (pending === null)
        {
            const hint = this.blockHint();
            if (hint !== null && (eagerFlagsOf(hint.kind) & CF) === 0)
            {
                b.localGet(Local.kind).i32const(hint.kind * 4 + hint.width).op(I32.eq);
                this.openIf('carryHint', EMPTY);
                b.localGet(Local.flags).i32const(~CF).op(I32.and);
                emitFlag(b, this.flagLocals, hint.kind, hint.width, CF);
                b.op(I32.or).localSet(Local.flags);
                b.else();
                this.unknownCarryIntoWord();
                this.close();
                return;
            }
            this.unknownCarryIntoWord();
            return;
        }
        if ((eagerFlagsOf(pending.kind) & CF) !== 0)
        {
            return;
        }
        b.localGet(Local.flags).i32const(~CF).op(I32.and);
        emitFlag(b, this.flagLocals, pending.kind, pending.width, CF);
        b.op(I32.or).localSet(Local.flags);
    }

    /**
     * `carryIntoWord` of a record whose kind is not known here: the word left
     * as it is where the kind keeps CF there, and CF computed into it
     * otherwise -- from the operands, or by the helper for a float compare's.
     */
    unknownCarryIntoWord(){
        const { b } = this;
        // The unfolded kind in t2; CF of a kind that does not keep it in
        // the word, without the helper: the operands are masked to their
        // width, so an unsigned compare is the carry at every width.
        const k = Local.t2;
        b.localGet(Local.kind).i32const(2).op(I32.shrU).localSet(k);
        b.i32const(CARRY_IN_WORD).localGet(k).op(I32.shrU).i32const(1).op(I32.and).op(I32.eqz);
        this.openIf('carry', EMPTY);
        // A float compare's carry is a compare of floats: the helper makes
        // it with the rest of the word, and the record is then the word's.
        // A record still in the state block (`RECORD_ABSENT`, the kind past
        // FCMP) is taken from there and folded the same way, whatever it is.
        b.localGet(k).i32const(Kind.FCMP).op(this.absentRecord ? I32.geU : I32.eq);
        this.openIf('floatCarry', EMPTY);
        this.recordHere();
        b.localGet(Local.kind).localGet(Local.res).localGet(Local.op1).localGet(Local.op2)
            .localGet(Local.cin).localGet(Local.flags);
        b.call(this.context.materialise);
        this.folds++;
        b.localSet(Local.flags);
        b.i32const(0).localSet(Local.kind);
        b.else();
        b.localGet(Local.flags).i32const(~CF).op(I32.and);
        // SUB/SBB: op1 < op2, or equal with a borrow in (SBB).
        // Long mode's record is i64, its operands zero-extended: the same compares.
        const wide = this.width.bits === 64;
        const ltU = wide ? I64_LT_U : I32.ltU;
        const eq = wide ? I64_EQ : I32.eq;
        b.localGet(k).i32const(Kind.SUB).op(I32.sub).i32const(2).op(I32.ltU);
        b.localGet(Local.op1).localGet(Local.op2).op(ltU);
        b.localGet(Local.op1).localGet(Local.op2).op(eq).localGet(Local.cin).op(I32.and)
            .localGet(k).i32const(Kind.SBB).op(I32.eq).op(I32.and);
        b.op(I32.or).op(I32.and);
        // ADD/ADC: the sum wrapped below op1, or equal with a carry in (ADC).
        b.localGet(k).i32const(Kind.ADD).op(I32.sub).i32const(2).op(I32.ltU);
        b.localGet(Local.res).localGet(Local.op1).op(ltU);
        b.localGet(Local.res).localGet(Local.op1).op(eq).localGet(Local.cin).op(I32.and)
            .localGet(k).i32const(Kind.ADC).op(I32.eq).op(I32.and);
        b.op(I32.or).op(I32.and);
        b.op(I32.or);
        // NEG: op2 was not zero. LOGIC: none of the three, 0.
        b.localGet(k).i32const(Kind.NEG).op(I32.eq);
        b.localGet(Local.op2);
        if (wide)
        {
            b.i64const(0n).op(I64_NE);
        }
        else
        {
            b.i32const(0).op(I32.ne);
        }
        b.op(I32.and);
        b.op(I32.or);
        b.op(I32.or).localSet(Local.flags);
        this.close();
        this.close();
    }

    /**
     * The guess at the record the current block is entered with, worked out
     * at its first read: what an earlier block that goes on here left, or else
     * what a later one that jumps back here is expected to leave -- a loop's
     * head reading the flags its latch set. Only a guess -- the block is
     * entered from elsewhere too -- so a read checks it.
     *
     * @returns {{ kind: number, width: number } | null}
     */
    blockHint(){
        if (this.hint !== undefined)
        {
            return this.hint;
        }
        const index = this.blockIndex;
        const blocks = this.region.blocks;
        const { first, to } = this.labels.hints();
        this.hint = null;
        for (let k = first[index]; k < first[index + 1]; k++)
        {
            const i = to[k];
            const end = this.ends[i];
            if (i < index && end && end.kind !== Kind.EAGER)
            {
                this.hint = end;
                return end;
            }
        }
        for (let k = first[index]; k < first[index + 1]; k++)
        {
            const i = to[k];
            if (i >= index)
            {
                this.hint = recordAtEnd(blocks[i]);
                if (this.hint !== null)
                {
                    return this.hint;
                }
            }
        }
        return null;
    }

    /**
     * Pushes 0/1 for a flag, from the record when its kind is known here and
     * from the word otherwise.
     *
     * @param {number} flag
     */
    pushFlag(flag){
        this.pushRead(flag, false);
    }

    /** Pushes 0/1 for a condition code. @param {number} cc */
    pushCondition(cc){
        if (this.resultOwed !== null && this.pending?.kind === Kind.SUB && cc >> 1 === 2)
        {
            // je/jne of a compare: its operands equal or not, the result unmade.
            // Long mode's narrower operands compared as the i32s they were: an
            // i64 compare of the zero-extended pair costs V8 a move to extend.
            if (this.width.bits === 64 && this.resultOwed === 8)
            {
                this.b.localGet(Local.op1).localGet(Local.op2)
                    .op((cc & 1) === 0 ? I64.eq : I64.ne);
                return;
            }
            for (let k = 0; k < 2; k++)
            {
                this.b.localGet(k === 0 ? Local.op1 : Local.op2);
                if (this.width.bits === 64)
                {
                    this.b.op(I64.wrap);
                }
            }
            this.b.op((cc & 1) === 0 ? I32.eq : I32.ne);
            return;
        }
        if (this.carryBit >= 0)
        {
            // jb/jae of a fused `bt`: the bit itself.
            this.b.localGet(this.carryBit);
            if ((cc & 1) === 1)
            {
                this.b.op(I32.eqz);
            }
            this.carryBit = -1;
            this.fusedCompares++;
            return;
        }
        if (this.fcmp !== null)
        {
            // Read once, by the branch; a loop's second copy compares again.
            floatCondition(this.b, this.fcmp, cc);
            this.fcmp = null;
            this.fusedCompares++;
            return;
        }
        this.pushRead(cc, true);
    }

    /**
     * Whether the flags of the instruction at `at` in the current block are
     * read by the block's final conditional branch alone: nothing after the
     * branch reads them (the flags' liveness over the region), and nothing
     * between the two touches the flags or can leave (`between` names what
     * may stand there). Such a float compare need not make the flags at all;
     * the branch compares its operands itself.
     *
     * @param {number} at
     * @param {(instruction: import('../decode/decoder.js').Instruction) => boolean} between
     */
    fusesCompare(at, between){
        return this.branchReads(at, between)
            && (this.flags.out[this.blockIndex] & ARITH_FLAGS) === 0;
    }

    /**
     * Whether the block's final conditional branch reads the flags of the
     * instruction at `at` as that instruction left them: nothing between the
     * two touches the flags or can leave (`between` names what may stand
     * there). The branch of such a float compare compares its operands
     * itself, whoever else reads the flags after it.
     *
     * @param {number} at
     * @param {(instruction: import('../decode/decoder.js').Instruction) => boolean} between
     */
    branchReads(at, between){
        const block = this.region.blocks[this.blockIndex];
        const last = block.instructions.length - 1;
        if (block.exit.kind !== 'jcc' || at < 0 || at >= last)
        {
            return false;
        }
        for (let k = at + 1; k < last; k++)
        {
            if (!between(block.instructions[k]))
            {
                return false;
            }
        }
        return true;
    }

    /**
     * A read of the flags: from the record when its kind is known here; where
     * it is not (a block's start), from the record when it is of the kind the
     * block before left -- the second `jcc` of a `cmp; je; jl` chain, the
     * test after a loop's head -- and through the helper otherwise.
     *
     * @param {number} what  a flag, or a condition code (`condition`)
     * @param {boolean} condition
     */
    pushRead(what, condition){
        const emitRead = condition ? emitCondition : emitFlag;
        const hint = this.pending === null ? this.blockHint() : null;
        if (hint !== null)
        {
            const { b } = this;
            b.localGet(Local.kind).i32const(hint.kind * 4 + hint.width).op(I32.eq);
            this.openIf('flagHint', ValType.i32);
            emitRead(b, this.flagLocals, hint.kind, hint.width, what);
            b.else();
            this.recordHere();
            b.localGet(Local.kind).localGet(Local.res).localGet(Local.op1).localGet(Local.op2)
                .localGet(Local.cin).localGet(Local.flags);
            b.call(this.context.materialise);
            this.folds++;
            b.localSet(Local.flags);
            b.i32const(0).localSet(Local.kind);
            emitRead(b, this.flagLocals, Kind.EAGER, 2, what);
            this.close();
            return;
        }
        if (this.pending === null)
        {
            this.materialise();
        }
        const { kind, width } = /** @type {{ kind: number, width: number }} */ (this.pending);
        emitRead(this.b, this.flagLocals, kind, width, what);
    }

    /**
     * Records a lazy write: the result is on the stack and is left there,
     * op1 and op2 were set by the caller.
     *
     * @param {number} kind  an unfolded Kind
     * @param {number} size
     */
    record(kind, size){
        if (this.width.bits === 64 && size < 8)
        {
            // A narrower result goes on as the i32 it is, into the i64 record
            // zero-extended.
            this.b.localTee(LONG_SCRATCH).localGet(LONG_SCRATCH).op(I64_EXTEND_U)
                .localSet(Local.res);
        }
        else
        {
            this.b.localTee(Local.res);
        }
        this.b.i32const(kindOf(kind, size)).localSet(Local.kind);
        this.pending = recordOf(kind, widthCode(size));
    }

    /**
     * Records a float compare (`Kind.FCMP`): its two operands' bits, from the
     * f32 or f64 locals they are in, for whoever reads a flag later to compare
     * again. All six flags are the compare's, so nothing of the record before
     * it survives. A double's bits take the 32-bit record's four fields.
     *
     * @param {number} a  the first operand's local @param {number} c  the second's
     * @param {boolean} double
     */
    recordFloatCompare(a, c, double){
        const { b } = this;
        const wide = this.width.bits === 64;
        for (let k = 0; k < 2; k++)
        {
            const from = k === 0 ? a : c;
            const low = k === 0 ? Local.op1 : Local.op2;
            if (!double)
            {
                b.localGet(from).op(I32_REINTERPRET_F32);
                if (wide)
                {
                    b.op(I64_EXTEND_U);
                }
                b.localSet(low);
                continue;
            }
            b.localGet(from).op(I64_REINTERPRET_F64);
            if (!wide)
            {
                b.op(I64.wrap);
            }
            b.localSet(low);
            if (!wide)
            {
                b.localGet(from).op(I64_REINTERPRET_F64).i64const(32n).op(I64_SHR_U).op(I64.wrap)
                    .localSet(k === 0 ? Local.res : Local.cin);
            }
        }
        b.i32const(kindOf(Kind.FCMP, double ? 8 : 4)).localSet(Local.kind);
        this.pending = recordOf(Kind.FCMP, double ? 3 : 2);
    }

    /**
     * Prepares for an eager write of some flags: the word is made whole and
     * the bits named are cleared, so the caller ors its values in. Whole only
     * where a flag the instruction leaves as it was is read later: a `bt`
     * before a `jc` folds no record. (No shift by cl nor repeated compare,
     * which may write no flag at all, comes here.)
     *
     * @param {number} mask
     */
    eagerWrite(mask){
        // Outside precise, an undefined flag is the emitter's to leave as it will.
        const left = ARITH & ~mask
            & (this.context.precise === true ? ARITH : ~flagsUndefined(this.current));
        if ((mask & ARITH) === ARITH || (left & this.flagsAfter) === 0)
        {
            // All six are written, or the ones not are not read: nothing of
            // the record survives to fold.
            this.b.i32const(0).localSet(Local.kind);
            this.pending = recordOf(Kind.EAGER, 2);
        }
        else
        {
            this.materialise();
        }
        this.b.localGet(Local.flags).i32const(~mask).op(I32.and).localSet(Local.flags);
    }

    /** @param {number} row */
    exitEntry(row){
        return this.pathStores ? this.exits.get(row + POINT) : 0;
    }

    /** Group equal constant exits in encounter order. The most frequent tails
     * get the shallowest branches. Sharing on returns to a call costs lua-x64
     * an eighth of its speed (cork-bench, 3 runs of 5 rounds).
     * @returns {number}  how many `tails` are shared
     */
    exitTails(){
        // Long mode's `ret` leaves through the epilogue too (`returnOut`).
        if (this.context.callReturn === true && this.width.bits === 64 && this.use.ret)
        {
            return 0;
        }
        const { exits } = this;
        let groups = i32Table(16 * TAIL_WORDS);
        let count = 0;
        for (let row = 0; row < this.exitWords; row += EXIT_WORDS)
        {
            const code = exits.get(row + CODE);
            if (code === DYNAMIC)
            {
                continue;
            }
            const emptied = exits.get(row + EMPTY_RECORD);
            const entry = this.exitEntry(row);
            let at = 0;
            while (at < count * TAIL_WORDS && (groups[at + TAIL_CODE] !== code
                || groups[at + TAIL_EMPTIED] !== emptied || groups[at + TAIL_ENTRY] !== entry))
            {
                at += TAIL_WORDS;
            }
            if (at === count * TAIL_WORDS)
            {
                if (at === groups.length)
                {
                    const more = i32Table(2 * at);
                    more.set(groups);
                    groups = more;
                }
                count++;
                groups[at + TAIL_CODE] = code;
                groups[at + TAIL_EMPTIED] = emptied;
                groups[at + TAIL_ENTRY] = entry;
                groups[at + TAIL_HEAD] = -1;
            }
            exits.set(row + LINK, groups[at + TAIL_HEAD]);
            groups[at + TAIL_HEAD] = row;
            groups[at + TAIL_WAYS]++;
        }
        const tails = wordTable(count * TAIL_WORDS);
        const recordBytes = this.recordFields.length * 2 + 1;
        let kept = 0;
        // The most ways first, equal ones as met: the most left is taken each time.
        for (let k = 0; k < count; k++)
        {
            let at = 0;
            for (let other = TAIL_WORDS; other < count * TAIL_WORDS; other += TAIL_WORDS)
            {
                at = groups[other + TAIL_WAYS] > groups[at + TAIL_WAYS] ? other : at;
            }
            const ways = groups[at + TAIL_WAYS];
            const own = (groups[at + TAIL_CODE] < 64 ? 2 : 3) + 2
                + (groups[at + TAIL_EMPTIED] ? recordBytes : 0);
            const share = (ways - 1) * own - 6 >= 10;
            if (share)
            {
                for (let word = 0; word < TAIL_WORDS; word++)
                {
                    tails[kept * TAIL_WORDS + word] = groups[at + word];
                }
                kept++;
            }
            groups[at + TAIL_WAYS] = -1;
            for (let row = groups[at + TAIL_HEAD]; row >= 0;)
            {
                const next = exits.get(row + LINK);
                exits.set(row + LINK, share ? kept : 0);
                row = next;
            }
        }
        this.tails = tails;
        return kept;
    }

    /**
     * A way out's code into `t0`, the record emptied first where it hands on an
     * empty one past `$emptied`.
     *
     * @param {number} code @param {boolean} emptied
     */
    exitCode(code, emptied){
        if (emptied)
        {
            this.clearRecord();
        }
        this.b.i32const(code).localSet(Local.t0);
    }

    /**
     * The record's locals emptied: all of them, or those a finished body names.
     * @param {Body} [used]
     */
    clearRecord(used = undefined){
        const { b } = this;
        // By type, so each zero after the first is the one before teed (`teesConstant`).
        for (let turn = 0; turn < 2; turn++)
        {
            const wide = turn === 1;
            for (let n = 0; n < this.recordFields.length; n++)
            {
                const field = this.recordFields[n];
                if (field.wide === wide && (used === undefined || used.uses(field.local)))
                {
                    (wide ? b.i64const(0n) : b.i32const(0)).localSet(field.local);
                }
            }
        }
    }

    /**
     * Whether a `cmp` just before the block's final conditional branch may
     * leave its record's result unmade (`oweResult`): a branch whose
     * condition the operands alone answer, in a block that ends in it.
     *
     * @param {import('../region.js').Block} block
     */
    owesTo(block){
        const last = block.instructions.at(-1);
        return block.exit.kind === 'jcc' && last?.cc !== undefined
            && (OPERANDS_ANSWER >> (last.cc >> 1) & 1) !== 0;
    }

    /**
     * The record of a `cmp` the block's final branch alone reads, but for its
     * result: the branch compares the operands, and the result is made only on
     * a way on whose code reads the flags (`payResultFor`) and on a way out that
     * hands them on (`exitWithKind`). Made where it was read, it was made every
     * turn of a loop whose exit reads it once -- the engine computes a value
     * where it is defined, not on the edge that uses it.
     *
     * @param {number} size
     */
    oweResult(size){
        this.b.i32const(kindOf(Kind.SUB, size)).localSet(Local.kind);
        this.pending = recordOf(Kind.SUB, widthCode(size));
        this.resultOwed = size;
    }

    /**
     * The flags of a fused float compare (`fcmp`) made into the word, on a way
     * out of an instruction between it and its branch: the code it leaves for
     * reads them as the compare left them -- ZF, PF and CF from its operands,
     * OF, SF and AF clear, the record empty. Not the emitter's state: the way
     * on still has the branch compare the operands.
     */
    payFloatCompare(){
        const { b } = this;
        const fcmp = /** @type {import('./x87.js').FloatCompare} */ (this.fcmp);
        const { a, c, double } = fcmp;
        const [eq, ne, lt] = double ? [0x61, 0x62, 0x63] : [0x5b, 0x5c, 0x5d];
        const unordered = ()=>b.localGet(a).localGet(a).op(ne).localGet(c).localGet(c).op(ne)
            .op(I32.or);
        b.i32const(0).localSet(Local.kind);
        b.localGet(Local.flags).i32const(~ARITH_FLAGS).op(I32.and).localSet(Local.flags);
        unordered();
        this.orFlag(PF);
        unordered();
        b.localGet(a).localGet(c).op(eq).op(I32.or);
        this.orFlag(ZF);
        unordered();
        b.localGet(a).localGet(c).op(lt).op(I32.or);
        this.orFlag(CF);
    }

    /**
     * Whether a `bt` at `at` in the current block may leave its carry to the
     * block's final branch alone (`carryBit`): a `jb` or `jae`, the flags
     * read by nothing else (`fusesCompare`), and what stands between leaving
     * them be. Then the bit goes into a local of its own, which this answers.
     *
     * @param {number} at
     * @param {(instruction: import('../decode/decoder.js').Instruction) => boolean} between
     * @returns {number} the local, or -1
     */
    fuseBitTest(at, between){
        const block = this.region.blocks[this.blockIndex];
        const last = block.instructions.at(-1);
        if (last?.cc === undefined || last.cc >> 1 !== 1 || !this.fusesCompare(at, between))
        {
            return -1;
        }
        if (this.bitLocal < 0)
        {
            this.bitLocal = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(ValType.i32);
        }
        return this.bitLocal;
    }

    /**
     * The flags of a fused `bt` (`carryBit`) made into the word, on a way out
     * of an instruction between it and its branch: the record folded as a
     * read of a flag folds it, the carry the bit. Not the emitter's state, as
     * `payFloatCompare`.
     */
    payBitTest(){
        const { b } = this;
        if (this.pending === null)
        {
            this.recordHere();
        }
        b.localGet(Local.kind).localGet(Local.res).localGet(Local.op1).localGet(Local.op2)
            .localGet(Local.cin).localGet(Local.flags);
        b.call(this.context.materialise);
        b.i32const(~CF).op(I32.and).localGet(this.carryBit).op(I32.or).localSet(Local.flags);
        b.i32const(0).localSet(Local.kind);
    }

    /** The owed result made (`oweResult`), on the way being emitted. */
    payResult(){
        const size = this.resultOwed;
        if (size === null)
        {
            return;
        }
        // As `record` leaves it: long mode's narrower result zero-extended.
        const wide = this.width.bits === 64;
        if (wide && size === 8)
        {
            this.b.localGet(Local.op1).localGet(Local.op2).op(I64.sub).localSet(Local.res);
            return;
        }
        this.b.localGet(Local.op1);
        if (wide)
        {
            this.b.op(I64.wrap);
        }
        this.b.localGet(Local.op2);
        if (wide)
        {
            this.b.op(I64.wrap);
        }
        this.b.op(I32.sub);
        if (size < 4)
        {
            this.b.i32const(MASKS[widthCode(size)]).op(I32.and);
        }
        if (wide)
        {
            this.b.op(I64_EXTEND_U);
        }
        this.b.localSet(Local.res);
    }

    /**
     * The owed result made on the way to `eip`, where the code there reads a
     * flag before it writes it.
     *
     * @param {number} eip
     */
    payResultFor(eip){
        if ((this.flagsLiveAt(eip) & ARITH_FLAGS) !== 0)
        {
            this.payResult();
        }
    }

    /** Ors a 0/1 on the stack into the word as `flag`. @param {number} flag */
    orFlag(flag){
        this.b.i32const(flag).op(0x6c).localGet(Local.flags).op(I32.or).localSet(Local.flags);
    }

    // --- blocks and exits ---

    /**
     * The ways control arrives at a block, for the refusal diagnostics: the
     * entry of the region, the fall-through of a preceding block, a branch's
     * target, a call's return address, or (no in-region edge at all) an
     * address only the runtime enters -- an indirect target.
     *
     * @param {number} index
     */
    entryKinds(index){
        const { region } = this;
        const block = region.blocks[index];
        const kinds = [];
        if (block.start === region.entry)
        {
            kinds.push('region-entry');
        }
        let returns = false;
        let falls = false;
        let branch = false;
        for (let i = 0; i < region.blocks.length; i++)
        {
            if (i === index)
            {
                continue;
            }
            const exit = region.blocks[i].exit;
            if (exit.next === block.start && (exit.kind === 'call' || exit.kind === 'trap'))
            {
                returns = true;
            }
            else if (exit.next === block.start
                && (exit.kind === 'fallthrough' || exit.kind === 'jcc' || exit.kind === 'loop'))
            {
                falls = true;
            }
            if (exit.targets.includes(block.start))
            {
                branch = true;
            }
        }
        if (returns)
        {
            kinds.push('call-return');
        }
        if (falls)
        {
            kinds.push('fall-through');
        }
        if (branch)
        {
            kinds.push('branch-target');
        }
        if (kinds.length === 0)
        {
            kinds.push('indirect-target');
        }
        return kinds.join('+');
    }

    /** Whether the region's entry block had a known x87 state. */
    entryBlockKnown(){
        if (!this.x87.active)
        {
            return true;
        }
        const at = this.region.blocks.findIndex(block=>block.start === this.region.entry);
        return at >= 0 && this.x87.states[at] !== null;
    }

    /**
     * Records one left-out instruction, why and the shape of its block.
     *
     * @param {import('../decode/decoder.js').Instruction} instruction
     * @param {string} reason
     * @param {number} index
     */
    noteRefusal(instruction, reason, index){
        const key = `${instruction.opcode} (${reason}; ${this.entryKinds(index)}; `
            + `entry-${this.entryBlockKnown() ? 'known' : 'unknown'})`;
        this.refusals.set(key, (this.refusals.get(key) ?? 0) + 1);
    }

    /**
     * Whether a block's own branch comes back to its start as a wasm loop
     * onto itself -- the shape of most inner loops -- rather than a jump:
     * with x87 in play, only when the block ends in the state it starts in,
     * so the edge needs no moves.
     *
     * @param {number} index
     */
    loopsOntoItself(index){
        const block = this.region.blocks[index];
        const x = this.x87;
        return (block.exit.kind === 'jcc' || block.exit.kind === 'loop')
            && block.exit.targets[0] === block.start && block.instructions.length > 0
            && (!x.active || (x.states[index] !== null && x.ends[index] !== null
                && sameState(x.states[index], x.ends[index])));
    }

    /**
     * The label the runtime enters a block by: its own, or, for a block inside
     * a loop other than the head, its copy's past the labels of the blocks
     * and of their entry tests.
     *
     * @param {number} index
     */
    entryLabel(index){
        const at = this.copyIndex[index];
        return at > 0 ? 2 * this.region.blocks.length + at - 1 : index;
    }

    /**
     * Whether this function is entered at a block, by its label: the copies' function at its
     * copies alone, the region's own at every block but those inside its loops.
     * @param {number} index
     */
    entered(index){
        return this.copyFunction ? this.copyIndex[index] > 0 : !interior(this.copyIndex[index]);
    }

    /**
     * Whether the loop of blocks `lo` to `hi` runs two turns a wasm turn
     * (`emitPairedRange`): a loop of plain blocks - none a loop of its own,
     * each leaving by a jump, a branch or falling through, none jumping back
     * but to the head, which has no entry test - of no more than `PAIRED_MAX`
     * instructions, in the region's own function.
     *
     * @param {number} lo @param {number} hi
     */
    pairs(lo, hi){
        if (this.copyFunction || this.copying || hi <= lo || this.copyIndex[lo] === ENTERED
            || this.entryTested(lo))
        {
            return false;
        }
        let instructions = 0;
        for (let i = lo; i <= hi; i++)
        {
            const block = this.region.blocks[i];
            instructions += block.instructions.length;
            if (i > lo && this.loopEnds.has(i)
                || !PAIRED_EXITS.has(block.exit.kind) || this.loopsOntoItself(i))
            {
                return false;
            }
            for (let u = 0; u < block.exit.targets.length; u++)
            {
                const target = block.exit.targets[u];
                const at = this.labels.get(target);
                if (at !== undefined && at >= lo && at <= hi && at <= i && at !== lo)
                {
                    return false;
                }
            }
        }
        return instructions <= PAIRED_MAX;
    }

    /**
     * A loop of plain blocks (`pairs`) emitted twice in its wasm loop: the
     * first turn's jump back to the head goes on into the second turn's head,
     * forward, with no look at the budget and no wasm loop head (the host's
     * stack check), and the second's jumps back as any loop's. Each block
     * charges as it always does, so every way out counts exactly; the budget
     * is looked at every other turn, and a slice may run a turn past its
     * budget, as a hoisted self-loop's paired turns do.
     *
     * @param {number} lo @param {number} hi
     */
    emitPairedRange(lo, hi){
        const blocks = this.region.blocks;
        /** The items of the first turn, and of the second (`ranges`). @type {number[]} */
        const first = new Array(3 * (hi - lo));
        /** @type {number[]} */
        const second = new Array(3 * (hi - lo + 1));
        for (let i = lo; i <= hi; i++)
        {
            const at = 3 * (i - lo);
            second[at] = second[at + 1] = i;
            second[at + 2] = ITEM_PAIR;
            if (i > lo)
            {
                first[at - 3] = first[at - 2] = i;
                first[at - 1] = 0;
            }
        }
        const range = this.ranges.push(lo, hi, true, first);
        for (let i = hi; i >= lo; i--)
        {
            this.openPaired('d', 'e', i);
        }
        for (let i = hi; i > lo; i--)
        {
            this.openPaired('b', 'p', i);
        }
        this.pairing = { lo, hi, turn: 1 };
        this.emitBlock(blocks[lo], lo);
        for (let i = lo + 1; i <= hi; i++)
        {
            this.emitPaired(blocks[i], i);
        }
        this.pairing.turn = 2;
        range.items = second;
        for (let i = lo; i <= hi; i++)
        {
            this.emitPaired(blocks[i], i);
        }
        this.pairing = null;
        this.ranges.pop();
    }

    /**
     * The labels of a block of a paired loop's turn: `past` its entry test, and before it
     * where it has one (`emitRange`).
     *
     * @param {string} past @param {string} before @param {number} index
     */
    openPaired(past, before, index){
        this.open(controlName(past, index), EMPTY);
        if (this.entryTested(index))
        {
            this.open(controlName(before, index), EMPTY);
        }
    }

    /** That block, at its labels. @param {import('../region.js').Block} block @param {number} index */
    emitPaired(block, index){
        this.close();
        if (this.entryTested(index))
        {
            this.emitEntryTests(index);
            this.close();
        }
        this.emitBlock(block, index);
    }

    /**
     * The items of a range (`ranges`), three numbers each.
     * @param {number} lo @param {number} hi @param {boolean} loop
     */
    itemsOf(lo, hi, loop){
        const { copies, loopEnds } = this;
        const from = loop ? lo + 1 : lo;
        let count = this.copyFunction ? copies.length : 0;
        for (let i = from; i <= hi && !this.copyFunction; count++)
        {
            const end = loopEnds.get(i) ?? i;
            i = end <= hi ? end + 1 : i + 1;
        }
        const items = lastingI32Table(3 * count);
        for (let k = 0, i = from; k < count; k++)
        {
            const at = this.copyFunction ? copies[k] : i;
            const end = this.copyFunction ? undefined : loopEnds.get(at);
            const whole = end !== undefined && end <= hi;
            items[3 * k] = at;
            items[3 * k + 1] = whole ? end : at;
            items[3 * k + 2] = this.copyFunction ? ITEM_COPY : whole ? ITEM_LOOP : 0;
            i = items[3 * k + 1] + 1;
        }
        return items;
    }

    /**
     * The blocks `lo` to `hi` as the region's structure has them: each a wasm
     * block the code after its end follows, a loop among them as one item
     * whose blocks are a range of their own inside a wasm loop. A branch
     * forward is a branch out of its target's item; a branch back to the head
     * of a loop around it is a branch to that loop, the only way into the
     * loop but its head's own, so a turn tests no label and a block inside it
     * joins no way in from the dispatch -- the runtime enters such a block
     * (after an exit in the middle of the loop, or from another region) through
     * its copy (`emitCopies`). A loop's head inside another loop is entered from
     * the dispatch through the outer loop's head, which tests the label.
     * The function's own range opens with the dispatch; in the function of the
     * copies, it holds the copies alone.
     *
     * @param {number} lo @param {number} hi
     * @param {boolean} loop  the range is a loop's, `lo` its head
     */
    emitRange(lo, hi, loop){
        const { b } = this;
        const blocks = this.region.blocks;
        const items = this.itemsOf(lo, hi, loop);
        this.ranges.push(lo, hi, loop, items);
        for (let k = items.length - 3; k >= 0; k -= 3)
        {
            const start = items[k];
            const copy = items[k + 2] === ITEM_COPY;
            this.open(controlName(copy ? 'c' : 'b', start), EMPTY);
            if (items[k + 2] !== ITEM_LOOP && this.entryTested(start))
            {
                // The block's own entry, before its test of the windows it
                // takes from the block before (`emitEntryTests`).
                this.open(controlName(copy ? 'q' : 'p', start), EMPTY);
            }
        }
        if (loop)
        {
            if (this.copyIndex[lo] === ENTERED)
            {
                // A way into a loop inside this one, from the dispatch: a turn
                // comes back with the head's own label.
                b.localGet(Local.label).i32const(lo).op(I32.ne);
                this.openGuard(controlName('enter', lo));
                b.localGet(Local.label);
                const table = lastingI32Table(blocks.length).fill(0);
                for (let k = 0; k < items.length; k += 3)
                {
                    for (let t = items[k]; items[k + 2] === ITEM_LOOP && t <= items[k + 1]; t++)
                    {
                        table[t] = this.entered(t) ? this.depthOf(controlName('b', items[k])) : 0;
                    }
                }
                b.brTable(table, 0);
                this.close();
            }
            this.emitBlock(blocks[lo], lo);
        }
        else
        {
            b.localGet(Local.label);
            openTables();
            try
            {
                b.brTable(this.dispatchTable(items), this.depthOf('lost'));
            }
            finally
            {
                closeTables();
            }
        }
        for (let k = 0; k < items.length; k += 3)
        {
            const start = items[k];
            const end = items[k + 1];
            this.close();
            if (items[k + 2] === ITEM_LOOP)
            {
                // A loop of one block that is its own loop onto itself needs
                // no second one around it, nor the stack check at its head.
                if (start === end && this.loopsOntoItself(start))
                {
                    this.open(controlName('L', start), EMPTY);
                }
                else
                {
                    this.openLoop(controlName('L', start));
                }
                if (this.pairs(start, end))
                {
                    this.emitPairedRange(start, end);
                }
                else
                {
                    this.emitRange(start, end, true);
                }
                this.close();
                continue;
            }
            this.copying = items[k + 2] === ITEM_COPY;
            this.copyAt = this.copying ? this.copyIndex[start] - 1 : -1;
            if (this.entryTested(start))
            {
                this.emitEntryTests(start);
                this.close();
            }
            this.emitBlock(blocks[start], start);
            this.copying = false;
            this.copyAt = -1;
        }
        this.ranges.pop();
    }

    /**
     * The function's dispatch over its labels: a block's own label to the item
     * holding it, past its entry test to the block, a copy's to the copy; in the
     * copies' function the copies' alone. Any other is lost: the run stops at it.
     *
     * @param {ArrayLike<number>} items  three numbers an item (`ranges`)
     */
    dispatchTable(items){
        const n = this.region.blocks.length;
        const { copies } = this;
        let past = this.copyFunction ? 2 * n + copies.length : n;
        for (let t = 0; t < n && !this.copyFunction; t++)
        {
            past = this.entered(t) && this.entryTested(t) ? n + t + 1 : past;
        }
        const table = i32Table(past).fill(this.depthOf('lost'));
        for (let i = 0; i < copies.length && this.copyFunction; i++)
        {
            table[2 * n + i] = this.depthOf(
                controlName(this.entryTested(copies[i]) ? 'q' : 'c', copies[i]));
        }
        for (let k = 0; k < items.length && !this.copyFunction; k += 3)
        {
            const start = items[k];
            const depth = this.depthOf(controlName('b', start));
            for (let t = start; t <= items[k + 1]; t++)
            {
                if (!this.entered(t))
                {
                    continue;
                }
                table[t] = this.entryTested(t) && t === start && items[k + 2] !== ITEM_LOOP
                    ? this.depthOf(controlName('p', t)) : depth;
                // Past a test the block has not is the block: V8 moves less than for a trap there.
                if (n + t < past)
                {
                    table[n + t] = depth;
                }
            }
        }
        return table;
    }

    /**
     * Cold entries into a loop use a separate dispatch so the loop keeps
     * its registers. A copy rejoins the main function at a loop head or
     * when it reaches a block without a copy.
     * @param {WindowPlan | null} memoryPlan  the access groups
     */
    emitCopies(memoryPlan){
        const copies = new RegionEmitter(this.context, this.formed, { ...this.options,
            copyFunction: true, copied: this.copies,
            planned: { returns: this.returns, structure: this.structure, sited: this.sited,
                region: this.region, x87: this.x87Plan, flags: this.flags, memoryPlan,
                use: this.use,
                recordFields: this.recordFields, recordLocals: this.recordLocals,
                copyIndex: this.copyIndex,
                sources: this.sources },
            rejoin: this.selfIndex });
        const functionIndex = copies.emitFunction();
        copies.giveBack();
        this.copiesIndex = functionIndex;
        const { b } = this;
        b.localGet(Local.label).i32const(2 * this.region.blocks.length).op(I32.geU);
        this.openGuard('copy');
        for (let local = 0; local < STATE_PARAMS; local++)
        {
            b.localGet(local);
        }
        if (this.context.features.tailCalls)
        {
            b.returnCall(functionIndex);
        }
        else
        {
            b.call(functionIndex).return();
        }
        this.close();
    }

    /**
     * Whether a block tests, when entered from anywhere but the block it
     * takes windows from, the windows that block tested for it.
     *
     * @param {number} index
     */
    entryTested(index){
        return this.memoryPlan !== null && this.memoryPlan.entry[index] !== 0;
    }

    /**
     * Whether the current block goes on into `index` with the windows that
     * block takes from it tested: then past that block's entry test.
     *
     * @param {number} index
     */
    takesFrom(index){
        if (!this.entryTested(index))
        {
            return false;
        }
        const plan = /** @type {WindowPlan} */ (this.memoryPlan);
        return plan.inherit[index] === this.blockIndex
            || plan.takes(index, this.blockIndex);
    }

    /**
     * The blocks whose entry test a jump back may pass by. A test that passed
     * passes again for the same values of the registers its windows are
     * placed from, and the pages' flags change only through the host: a
     * local set at the block's start says the test passed, where every way
     * from the block back to a jump into its test leaves those registers as
     * they are and reaches the host nowhere (a call, a port write). A block
     * one such way changes them in has none: what cleared it would run where
     * the jumps do -- a sort whose swap calls cleared its outer loop's local
     * every inner turn ran cork-bench 4.6 % slower. And only a jump back, to
     * an address no higher than its own, passes by: the locals for jumps
     * forward into a block, a way past a turn's first part, saved no test a
     * turn and V8 spilled for them (cork-bench sort +2.2 %). As the hoisted
     * loop's window (`emitStreamWindow`), what another executor does to the
     * flags meanwhile goes unseen until the function is left.
     *
     * @param {WindowPlan} plan
     */
    planTestedOnce(plan){
        // Most regions have no block whose entry tests anything: nothing to plan.
        if (!plan.entry.some(Boolean))
        {
            return;
        }
        const blocks = this.region.blocks;
        const word = this.width.bits === 64 ? 8 : 4;
        // By block, the registers it changes, all of them where it may reach
        // the host and go on: worked out for the blocks asked about.
        const changed = wordTable(blocks.length, -2);
        const ways = this.labels.lists(TEST);
        const from = this.labels.lists(TEST, true);
        const work = wordTable(blocks.length);
        const seen = u8Table(blocks.length);
        for (let t = 0; t < blocks.length && this.testedOnce.size < TESTED_ONCE_MAX; t++)
        {
            if (!plan.entry[t])
            {
                continue;
            }
            const regs = plan.registers(t);
            seen.fill(0);
            let back = false;
            let count = 0;
            for (let k = from.first[t]; k < from.first[t + 1]; k++)
            {
                const s = from.to[k];
                if (s !== plan.inherit[t] && s !== t)
                {
                    work[count++] = s;
                    seen[s] = 1;
                    back ||= blocks[s].start >= blocks[t].start
                        && keeps(blocks[s], changed, s, regs, word);
                }
            }
            if (!back)
            {
                continue;
            }
            reaching(work, count, from, seen, 1, t);
            work[0] = t;
            seen[t] |= 2;
            const total = reaching(work, 1, ways, seen, 2, -1);
            let safe = true;
            for (let k = 0; k < total && safe; k++)
            {
                const s = work[k];
                safe = seen[s] !== 3 || keeps(blocks[s], changed, s, regs, word);
            }
            if (safe)
            {
                this.testedOnce.set(t, this.localTypes.length + STATE_PARAMS);
                this.localTypes.push(ValType.i32);
            }
        }
    }

    /**
     * Before a way into a block's entry test from inside the function: past it,
     * to the block, where it passed for what the registers hold.
     *
     * @param {number} index
     */
    passTested(index){
        const own = this.testedOnce.get(index);
        if (own !== undefined && !this.copying && this.pairing === null)
        {
            this.b.localGet(own).brIf(this.depthOf(controlName('b', index)));
        }
    }

    /**
     * What each block's ways in leave uncharged for it to charge with its own (`countIn`), so
     * a turn of a loop down its common path takes one `sub` off the budget where it took one a
     * block. That is what the likeliest way brings - the block falling into it, else the first
     * to jump there - and any other way pays the difference (`bringCount`), so every count
     * stays exact. Only for a block inside a loop, not a loop's head - the dispatch never
     * enters it - none of whose instructions looks at the budget before charging it (a string
     * instruction's turns, a port's call to the host).
     */
    planCounts(){
        const blocks = this.region.blocks;
        if (!this.copies.length && !this.closed.length)
        {
            return;
        }
        const { first, to } = this.labels.lists(FLAGS, true);
        /** By block, whether it looks at the budget itself: 0 not asked yet, 1 no, 2 yes. */
        const asked = u8Table(blocks.length);
        for (let t = 0; t < blocks.length; t++)
        {
            // A block emitted twice (a hoisted loop's copies) starts at no count of one way.
            if (!interior(this.copyIndex[t]) || this.loopEnds.has(t) || this.loopsOntoItself(t)
                || stopsCarry(blocks, asked, t))
            {
                continue;
            }
            let likeliest = -1;
            for (let k = first[t]; k < first[t + 1]; k++)
            {
                const s = to[k];
                if (s < t && (likeliest < 0 || s === t - 1 && blocks[s].exit.kind !== 'jump')
                    && !this.loopsOntoItself(s) && !stopsCarry(blocks, asked, s))
                {
                    likeliest = s;
                }
            }
            if (likeliest >= 0)
            {
                this.countIn[t] = this.countIn[likeliest] + blocks[likeliest].instructions.length;
            }
        }
    }

    /** The count the block at `target` takes over from a way into it. @param {number} target */
    countInto(target){
        return this.copying ? 0 : this.countIn[this.labels.get(target) ?? -1] ?? 0;
    }

    /**
     * Charges what the block has not, but for the `left` that the block gone to charges: a
     * way that brings less pays the difference back.
     *
     * @param {number} left
     */
    bringCount(left){
        this.blockRetired -= left;
        this.charge();
        this.blockRetired = left;
        this.blockCarried = Math.min(this.blockCarried, left);
    }

    /** On to the block at `target`: falling into it, where it is `falls`, else by a jump.
     * @param {number} target @param {number} falls  the block emitted next, or -1 */
    goOn(target, falls){
        if (falls >= 0)
        {
            this.fallThrough(falls, target);
            return;
        }
        this.jumpTo(target);
    }

    /**
     * A block's entry test: the windows it takes from the block before it,
     * tested where it is entered otherwise -- by the dispatch, from another
     * region, from the host -- and left untranslated at its start when one is
     * not clean, with nothing of it run.
     *
     * @param {number} index
     */
    emitEntryTests(index){
        const block = this.region.blocks[index];
        // The test runs where the block is entered: what came into it.
        this.openSegment(index, null, true);
        this.blockRetired = this.copying ? 0 : this.countIn[index];
        this.blockCarried = this.blockRetired;
        this.staleCheck = false;
        this.startBytes(index);
        this.current = block.instructions[0];
        if (this.x87.active)
        {
            // Its way out leaves the stack as the block's own start has it.
            x87BlockStart(this, index);
        }
        emitGroupChecks(this, /** @type {WindowPlan} */ (this.memoryPlan), index, block.start);
    }

    /**
     * The block whose code follows the current block's in the function, or -1:
     * the next in the order, or the next copy while emitting the copies (the
     * last one's way on is a branch).
     *
     * @param {number} index  the current block
     */
    following(index){
        if (this.copying)
        {
            return this.copies[this.copyAt + 1] ?? -1;
        }
        if (this.pairing?.turn === 1 && index === this.pairing.hi)
        {
            // The second turn's head follows, not the block after the loop.
            return -1;
        }
        return index + 1 < this.region.blocks.length ? index + 1 : -1;
    }

    /**
     * Into the block after this one, as a jump there is taken: the x87
     * registers moved to the locals that block is compiled for, or, where it
     * is compiled for another top than the one arriving (a region's own entry,
     * a block compiled for a guessed top), a leave before it. The edge of a
     * conditional branch that is not taken is such an edge too: the block
     * after it may have been reached first, by another way, with the registers
     * exchanged otherwise.
     *
     * @param {number} index  the block fallen into @param {number} start  its address
     */
    fallThrough(index, start){
        this.freezeKill();
        if (this.x87.active && !x87Edge(this, index))
        {
            this.exitAt(start, Exit.UNTRANSLATED);
            return;
        }
        this.fallInto(index);
    }

    /**
     * Before falling through into the block after this one: a block that
     * takes windows from this one past its entry test.
     *
     * @param {number} index  the block fallen into
     */
    fallInto(index){
        this.bringBytes(index);
        this.bringCount(this.copying ? 0 : this.countIn[index]);
        if (this.takesFrom(index))
        {
            this.b.br(this.depthOf(controlName(this.copying ? 'c'
                : this.pairing?.turn === 2 && index <= this.pairing.hi ? 'd' : 'b', index)));
        }
        else if (this.entryTested(index))
        {
            this.passTested(index);
        }
    }

    /**
     * @param {import('../region.js').Block} block
     * @param {number} index
     */
    emitBlock(block, index){
        this.openSegment(index);
        this.emitBlockCode(block, index);
        this.closeSegment();
    }

    /**
     * Starts following a block's code for `planPaths`: from its start, or with
     * `after`, from its call's return; `entry`, its entry test, which runs
     * before it where it is entered and is no way on of its own.
     *
     * @param {number} index @param {CallSite | null} [after] @param {boolean} [entry]
     */
    openSegment(index, after = null, entry = false){
        if (!this.pathStores)
        {
            return;
        }
        this.closeSegment();
        const exposed = after?.after ?? (this.blockExposed[index] ??= localSet());
        const segment = this.kept.segmentRow ??= {
            block: index, exposed, must: localSet(), frozen: false, after, entry,
        };
        segment.block = index;
        segment.exposed = exposed;
        // The row may be an earlier region's, whose set is not this translation's.
        segment.must = this.segmentsBegun ? segment.must.clear() : localSet();
        this.segmentsBegun = true;
        segment.frozen = false;
        segment.after = after;
        segment.entry = entry;
        this.loopAt = -1;
        this.segment = segment;
        this.b.exposed = exposed;
        this.b.must = segment.must;
        this.b.mustDepth = this.b.depth;
    }

    /** The block's code at an end: what it wrote before its ways on noted. */
    closeSegment(){
        const segment = this.segment;
        if (segment === null)
        {
            return;
        }
        this.freezeKill();
        this.segment = null;
        this.b.exposed = null;
        this.b.must = null;
        this.b.mustDepth = -1;
    }

    /**
     * What the block's code wrote on every way so far is what it writes before
     * its ways to other blocks: called where the first of them may be taken, the
     * block's last instruction (a jump, a call, a `ret`) or its fall-through.
     * Writes from here on still count for the stores after them (`must`).
     */
    freezeKill(){
        const segment = this.segment;
        if (segment && !segment.frozen && !segment.entry && segment.after === null)
        {
            const { block, must } = segment;
            const before = this.blockKill[block];
            this.blockKill[block] = before === undefined ? must.copy() : before.retainAll(must);
            segment.frozen = true;
        }
    }

    /** @param {LocalSet | null | undefined} set */
    snapshot(set){
        if (!set)
        {
            return 0;
        }
        const ebx = this.width.regLocal[3];
        const bits = set.lowWord();
        return ebx === EBX_BIT ? bits : bits & ~(1 << EBX_BIT) | (set.has(ebx) ? 1 << EBX_BIT : 0);
    }

    /** A way out without a fixup takes the full epilogue. A call
     * returning to it must reload every field that epilogue can read.
     * @param {LastingWords} rows @param {number} end */
    moreFixups(rows, end){
        if (end <= WAYS_WORDS)
        {
            rows.reserve(end);
        }
        else
        {
            this.inlineExits = true;
            this.storesOutside = true;
            this.recordMixed = true;
        }
    }

    /**
     * A store of the registers outside a call, noted for `planPaths` with what
     * the code before it wrote. One that empties the record writes its fields first, in
     * a guard, where `must` counts no write: it read as a use of them after every call.
     *
     * @param {'exit' | 'ret' | 'full'} kind @param {boolean} [emptied]
     * @returns {number | undefined}
     */
    notePoint(kind, emptied = false){
        const { segment } = this;
        if (segment === null && this.segmentsBegun)
        {
            this.storesOutside = true;
        }
        const at = this.pointWords;
        if (!this.inlineExits && at + POINT_WORDS > this.points.room)
        {
            this.moreFixups(this.points, at + POINT_WORDS);
        }
        if (this.inlineExits)
        {
            return undefined;
        }
        this.pointWords += POINT_WORDS;
        // A return starts a segment whose exposed reads belong to the
        // call site, independently of other copies of its block.
        const written = !segment || segment.entry ? 0 : this.snapshot(this.b.written);
        this.points.set(at + SOURCE, !segment ? 0 : segment.after === null
            ? segment.block + 1 : ~segment.after.number);
        const zeroed = emptied ? RECORD_BITS : 0;
        this.points.set(at + SNAPSHOT, (written & 0xffff)
            | (this.snapshot(segment?.must) | zeroed) << 16);
        this.points.set(at + STORES,
            kind === 'ret' ? RETURN_STORE : kind === 'full' ? FULL_STORE : 0);
        return at;
    }

    /**
     * A loop within a block's code ends: a way out noted in it may be come to after a turn that
     * wrote what the code writes past it.
     */
    closeLoop(){
        const { points, segment } = this;
        this.loopAt = -1;
        if (segment === null || segment.entry)
        {
            return;
        }
        const written = this.snapshot(this.b.written) & 0xffff;
        for (let at = this.loopPoints; at < this.pointWords; at += POINT_WORDS)
        {
            points.set(at + SNAPSHOT, points.get(at + SNAPSHOT) | written);
        }
    }

    /**
     * @param {import('../region.js').Block} block
     * @param {number} index
     */
    emitBlockCode(block, index){
        // The record's kind at the end of the block before, which a later
        // block's read at its start may take as its guess (`blockHint`).
        if (this.lastEmitted >= 0)
        {
            this.ends[this.lastEmitted] = this.pending;
        }
        this.lastEmitted = index;
        // A block every way into which tested the control word tests it no more
        // (`planPrecision`); its copy, entered otherwise, does.
        this.x87.checkedPrecision = !this.copying && this.x87.precisionIn?.[index] === true
            ? index : -1;
        this.hint = undefined;
        this.pending = null;
        this.fcmp = null;
        this.carryBit = -1;
        this.dead = false;
        this.blockRetired = this.copying ? 0 : this.countIn[index];
        this.blockCarried = this.blockRetired;
        this.blockDepth = this.controls.length;
        this.blockIndex = index;
        this.startBytes(index);
        this.at = -1;
        forgetAligned();
        // Until the next block starts, what is written is this block's: its
        // instructions and its ways out.
        this.b.written = this.blockWrites[index] ??= localSet();
        const tested = this.testedOnce.get(index);
        if (tested !== undefined && !this.copying)
        {
            // Here past its entry test, or with the windows its test covers
            // tested before it (`planTestedOnce`).
            this.b.i32const(1).localSet(tested);
        }
        if (block.instructions.length === 0)
        {
            this.leaving.add(index);
        }
        if (this.x87.active && !x87BlockStart(this, index))
        {
            // Reached with two different x87 tops: the other executor runs it.
            const first = block.instructions.find(isX87)
                ?? block.instructions[0];
            if (first)
            {
                this.noteRefusal(first, 'cut-second-top', index);
            }
            this.exitAt(block.start, Exit.UNTRANSLATED);
            return;
        }
        // A block whose conditional branch comes back to its own start -- the
        // shape of most inner loops -- is a wasm loop with a direct branch
        // on the back edge, sparing the dispatcher's round trip each time.
        // With x87 in play, only when the block ends in the state it starts
        // in, so the edge needs no moves.
        const x = this.x87;
        this.selfLoop = this.loopsOntoItself(index);
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.precise !== true)
        {
            relaxedFlagReads(block, this.relaxedReads);
        }
        // A loop that only reads, where reads go untested, is hoisted only as
        // one (`emitReadLoop`): the hoisted loop's unchecked copy saved one
        // wrapping `and` a read and cost a turn counter and the window's test,
        // which a short loop (a strlen, a hash of a name) never paid back:
        // cork-bench sort -3.1 %, str -1.8 %, crc's long table walk +0.3 %.
        const { startOf, descriptors } = this.sources;
        const planned = this.selfLoop && !x.active && !this.context.watchWrites
            ? planLoop(block.instructions, this.width.bits === 64, this.layout.codeBase ?? 0,
                descriptors.subarray(startOf[index], startOf[index + 1]))
            : null;
        const reads = planned !== null && this.readsOnlyLoop(block, planned);
        const streams = planned !== null && (reads || storesAny(planned.streams)
            || !readsWrapped(this.context)) ? planned : null;
        if (streams !== null && reads)
        {
            this.emitReadLoop(block, index, streams);
            return;
        }
        if (streams !== null)
        {
            this.emitHoistedLoop(block, index, streams);
            return;
        }
        if (this.selfLoop)
        {
            this.openLoop(controlName('self', index));
            this.loops++;
            // The loop is the block's own level: a charge at it settles the
            // block's count, so the budget exit inside it charges nothing twice.
            this.blockDepth = this.controls.length;
            if (this.segment !== null)
            {
                // Every turn runs what the loop's body writes at its level.
                this.b.mustDepth = this.b.depth;
            }
        }
        const plan = this.memoryPlan;
        if (!this.emitInstructions(block, index, plan))
        {
            this.closeSelfLoop();
            return;
        }
        if (this.x87.active)
        {
            // The stack words the block's plain x87 left stale, written
            // before every way out of it -- the fall-through and the loop's
            // own back edge too.
            x87BlockEnd(this);
        }
        this.emitExit(block, index);
        this.resultOwed = null;
        this.closeSelfLoop();
    }

    /**
     * A loop's checked copy groups just this block, including reads; none of `ownWindows`.
     * @param {import('../region.js').Block} block @param {number} index
     */
    checkedPlan(block, index){
        if (this.options.ownWindows)
        {
            return null;
        }
        const { startOf, descriptors } = this.sources;
        const blocks = [block];
        const sources = describeAccesses(blocks, false,
            descriptors.subarray(startOf[index], startOf[index + 1]));
        return planInTables(blocks, { reach: false, sources });
    }

    /**
     * The end of a hoisted loop's turn that goes back, the budget looked at: what comes next is
     * the branch to where it does, and `turnEnd`, the way out of a loop that ends.
     * @param {import('../region.js').Block} block
     * @param {import('../decode/decoder.js').Instruction} last
     */
    turnBack(block, last){
        this.charge();
        this.pushBranchCondition(last);
        this.openIf('taken');
        this.spentTest();
        this.openGuard('spent');
        this.exitAt(block.start, Exit.BUDGET);
        this.close();
        this.payResultFor(block.start);
    }

    /** @param {import('../region.js').Block} block @param {number} index */
    turnEnd(block, index){
        this.close();
        this.payResultFor(block.exit.targets[1]);
        this.resultOwed = null;
        this.b.br(this.depthOf(controlName('selfDone', index)));
    }

    /** A loop's checked copy by the plan of its own (`checkedPlan`), given back after it.
     * @param {import('../region.js').Block} block @param {number} index
     * @param {WindowPlan | null} plan */
    emitChecked(block, index, plan){
        const whole = this.emitInstructions(block, index, plan);
        plan?.giveBack();
        return whole;
    }

    /**
     * A self-looping block whose accesses move by fixed strides
     * (`planLoop`), in two copies: turns whose streams' pages were tested
     * once before them run a copy with no test on those accesses, and when a
     * test finds a page not clean the checked copy runs to the loop's end.
     * The unchecked copy goes back to the test when the turns it was cleared
     * for are spent. Both copies charge, look at the budget and leave as the
     * one loop did; the checked copy is emitted first, so a block that ends
     * early (an instruction with no lowering) ends before a second copy.
     *
     * @param {import('../region.js').Block} block @param {number} index
     * @param {{ plan: import('./memory.js').AccessSlots,
     *     streams: import('./memory.js').Stream[],
     *     turns: number, forward: boolean, ranges: import('./memory.js').Range[] }} streams
     */
    emitHoistedLoop(block, index, streams){
        const { b } = this;
        const last = block.instructions[block.instructions.length - 1];
        const turns = this.localTypes.length + STATE_PARAMS;
        this.localTypes.push(ValType.i32);
        const depth = this.controls.length;
        this.loops++;
        this.open(controlName('selfDone', index), EMPTY);
        const copy = this.width.bits === 32 && this.context.undo === undefined
            ? copyLoopOf(block) : null;
        const indexed = this.width.bits === 64 && this.context.undo === undefined
            ? indexedCopyOf(block) : null;
        if (copy !== null || indexed !== null)
        {
            const pending = this.pending;
            const at = indexed?.compare ?? 1;
            const emitCompare = ()=>{
                this.current = block.instructions[at];
                this.flagsAfter = this.flags.after[this.sources.startOf[index] + at] & ~LIVE;
                this.memPlan = null;
                emitInstruction(this, block.instructions[at],
                    !!(this.flags.after[this.sources.startOf[index] + at] & LIVE));
            };
            const profile = import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.blockProfile
                ? (/** @type {number} */ times)=>this.countBlock(block.start, times) : null;
            if (copy !== null)
            {
                emitCopyAtOnce(this, block, copy, controlName('selfDone', index), emitCompare,
                    profile);
            }
            else if (indexed !== null)
            {
                emitIndexedCopyAtOnce(this, block, indexed, controlName('selfDone', index),
                    emitCompare, profile);
            }
            this.pending = pending;
        }
        this.openLoop(controlName('self', index));
        emitStreamWindow(this, streams.streams, streams.turns, streams.forward, streams.ranges);
        b.op(I32.eqz);
        this.openGuard('streamsFlagged');
        // The checked copy, to the loop's end.
        this.openLoop(controlName('checked', index));
        this.blockDepth = this.controls.length;
        this.blockRetired = 0;
        // Long mode's accesses are tested one by one outside the streams (no groups yet).
        if (!this.emitChecked(block, index,
            this.width.bits === 64 ? null : this.checkedPlan(block, index)))
        {
            while (this.controls.length > depth)
            {
                this.close();
            }
            // The block ends at an instruction with no lowering, inside the checked
            // copy; a run whose streams' pages were clean skipped that copy, and
            // runs the block plainly to the same way out.
            this.selfLoop = false;
            this.blockRetired = 0;
            this.blockDepth = this.controls.length;
            this.pending = null;
            this.fcmp = null;
            this.carryBit = -1;
            this.resultOwed = null;
            this.dead = false;
            const counted = this.instructions;
            this.emitInstructions(block, index, this.memoryPlan);
            this.instructions = counted;
            return;
        }
        this.turnBack(block, last);
        b.br(this.depthOf(controlName('checked', index)));
        this.turnEnd(block, index);
        this.close(); // checked
        this.close(); // streamsFlagged
        // The unchecked copy, for as many turns as the test cleared. With no
        // other executor to answer (no interrupt word) the turns are counted
        // on the budget itself: the copy runs while the budget is above what
        // those turns leave of it, or above zero if they would spend it, so a
        // turn charges and looks once, where a count of its own and the
        // budget's test were two looks. Where the bound is met, the budget
        // spent leaves as before and a budget left goes back to the test.
        // And two turns a wasm turn, for an even number of the turns
        // cleared: the first turn's back edge goes on into the second
        // with no charge and no look, its count owed into the second's ways
        // out, and the second charges both and looks once -- the budget's
        // subtraction, compare and branch and V8's stack check at the loop's
        // head paid every other turn.
        const shared = this.layout.interrupt !== undefined;
        const paired = !shared && streams.turns >= 2 && this.context.precise !== true
            && block.instructions.length <= PAIRED_MAX;
        const cleared = paired ? streams.turns & ~1 : streams.turns;
        if (shared)
        {
            b.i32const(cleared).localSet(turns);
        }
        else
        {
            b.localGet(Local.budget).i32const(cleared * block.instructions.length)
                .op(I32.sub).localTee(turns).i32const(0)
                .localGet(turns).i32const(0).op(I32.gtS).select().localSet(turns);
        }
        this.openLoop(controlName('unchecked', index));
        this.blockDepth = this.controls.length;
        this.blockRetired = 0;
        this.pending = null;
        this.dead = false;
        const counted = this.instructions;
        this.emitInstructions(block, index, streams.plan);
        this.instructions = counted;
        if (shared)
        {
            this.turnBack(block, last);
            b.localGet(turns).i32const(1).op(I32.sub).localTee(turns);
            b.brIf(this.depthOf(controlName('unchecked', index)));
            b.br(this.depthOf(controlName('self', index)));
            this.turnEnd(block, index);
        }
        else
        {
            if (this.blockRetired !== block.instructions.length)
            {
                // A turn charged less than its bound was made for would run
                // past the pages the test cleared.
                throw new Error(`emit: block ${index}'s unchecked turn charges`
                    + ` ${this.blockRetired}, not ${block.instructions.length}`);
            }
            const turn = this.blockRetired;
            if (paired)
            {
                // The first turn's back edge into the second, its count owed
                // into it; its fall-through charges it below.
                this.pushBranchCondition(last);
                this.openIf('taken');
                this.payResultFor(block.start);
                this.resultOwed = null;
                this.pending = null;
                this.fcmp = null;
                this.carryBit = -1;
                this.emitInstructions(block, index, streams.plan);
                this.instructions = counted;
                if (this.blockRetired !== 2 * turn)
                {
                    throw new Error(`emit: block ${index}'s unchecked turns charge`
                        + ` ${this.blockRetired}, not ${2 * turn}`);
                }
                this.charge();
                this.blockRetired = 0;
            }
            else
            {
                this.charge();
            }
            this.pushBranchCondition(last);
            this.openIf('taken');
            b.localGet(Local.budget).localGet(turns).op(I32.leS);
            this.openGuard('turnsDone');
            this.spentTest();
            this.openGuard('spent');
            this.exitAt(block.start, Exit.BUDGET);
            this.close();
            this.payResultFor(block.start);
            b.br(this.depthOf(controlName('self', index)));
            this.close();
            this.payResultFor(block.start);
            b.br(this.depthOf(controlName('unchecked', index)));
            this.close();
            this.payResultFor(block.exit.targets[1]);
            b.br(this.depthOf(controlName('selfDone', index)));
            if (paired)
            {
                this.close(); // taken
                this.dead = false;
                this.blockRetired = turn;
                this.charge();
                this.payResultFor(block.exit.targets[1]);
                b.br(this.depthOf(controlName('selfDone', index)));
            }
            this.resultOwed = null;
        }
        this.close(); // unchecked
        this.close(); // self
        this.close(); // selfDone
        this.selfLoop = false;
        const notTaken = block.exit.targets[1];
        const after = this.following(index);
        const next = after < 0 ? undefined : this.region.blocks[after];
        if (next && next.start === notTaken)
        {
            this.fallInto(after);
            return;
        }
        this.jumpTo(notTaken);
    }

    /**
     * Whether a hoisted self-loop goes the way of a loop that only reads
     * (`emitReadLoop`): reads left untested, no stream that stores, no other
     * executor to answer (no interrupt word), and every instruction one that
     * lowers inline and leaves only at the block's end -- so its unchecked
     * copy, emitted first, never ends early.
     *
     * @param {import('../region.js').Block} block
     * @param {{ streams: import('./memory.js').Stream[], forward: boolean }} streams
     */
    readsOnlyLoop(block, streams){
        return this.width.bits === 32 && this.layout.interrupt === undefined
            && readsWrapped(this.context) && this.context.precise !== true
            && !storesAny(streams.streams) && readsAlone(block.instructions);
    }

    /**
     * A self-loop that only reads, its streams moved by fixed strides
     * (`readsOnlyLoop`): the streams' reach for many turns tested once against
     * RAM itself (a read there is the one wrapped into RAM), then a copy whose
     * reads go unwrapped for as many turns as that cleared, then the test again
     * where those turns are spent with the loop still going, and where it fails
     * the checked copy to the loop's end. A test clears up to 64 Ki turns, no
     * further than a frame where a frame table is (`FRAME_REACH`). The loop back
     * to the test cost the short scans nothing measured (cork-bench str, crc,
     * sort, load, 32 and 64 bit, within their noise); a scan of 1 MiB ran a third
     * faster than one that went checked past its first reach.
     *
     * @param {import('../region.js').Block} block @param {number} index
     * @param {{ plan: import('./memory.js').AccessSlots,
     *     streams: import('./memory.js').Stream[],
     *     turns: number, forward: boolean, ranges: import('./memory.js').Range[] }} streams
     */
    emitReadLoop(block, index, streams){
        const { b } = this;
        const last = block.instructions[block.instructions.length - 1];
        const turns = this.localTypes.length + STATE_PARAMS;
        this.localTypes.push(ValType.i32);
        // Only a stream whose every read wraps is tested against RAM alone; a
        // string instruction's is tested by its pages' flags, for the turns a
        // page's reach allows.
        let ranged = true;
        let widest = -Infinity;
        let reach = -Infinity;
        for (let k = 0; k < streams.streams.length; k++)
        {
            const { stride, lo, hi, tested } = streams.streams[k];
            ranged &&= tested !== true;
            widest = Math.max(widest, Math.abs(stride));
            reach = Math.max(reach, hi - lo);
        }
        // Within the RAM always held: a window past a growing memory's floor is one
        // its test cannot answer for. Through a frame table, within a frame: its first
        // frame's entry says only whether the next one follows (`streamFrame`).
        const room = this.frames !== null ? FRAME_REACH : ramAlways(this.layout) / 4;
        const many = ranged ? Math.max(streams.turns, Math.min(1 << 16, Math.floor(
            (room - reach) / Math.max(1, widest)))) : streams.turns;
        this.loops++;
        this.open(controlName('selfDone', index), EMPTY);
        this.open(controlName('toChecked', index), EMPTY);
        // Tested again where the turns it cleared are spent: a scan longer than a
        // frame goes on unchecked a frame at a time.
        this.openLoop(controlName('retest', index));
        emitStreamWindow(this, streams.streams, many, streams.forward, streams.ranges);
        b.op(I32.eqz);
        b.brIf(this.depthOf(controlName('toChecked', index)));
        const paired = many >= 2 && block.instructions.length <= PAIRED_MAX;
        const cleared = paired ? many & ~1 : many;
        b.localGet(Local.budget).i32const(cleared * block.instructions.length)
            .op(I32.sub).localTee(turns).i32const(0)
            .localGet(turns).i32const(0).op(I32.gtS).select().localSet(turns);
        this.openLoop(controlName('unchecked', index));
        this.blockDepth = this.controls.length;
        this.blockRetired = 0;
        const counted = this.instructions;
        if (!this.emitInstructions(block, index, streams.plan))
        {
            throw new Error(`emit: block ${index}'s read loop ended early`);
        }
        this.instructions = counted;
        if (this.blockRetired !== block.instructions.length)
        {
            // A turn charged less than its bound was made for would run past
            // the reach the test cleared.
            throw new Error(`emit: block ${index}'s unchecked turn charges`
                + ` ${this.blockRetired}, not ${block.instructions.length}`);
        }
        const turn = this.blockRetired;
        if (paired)
        {
            // The first turn's back edge into the second, its count owed into
            // it; its fall-through charges it below.
            this.pushBranchCondition(last);
            this.openIf('taken');
            this.payResultFor(block.start);
            this.resultOwed = null;
            this.pending = null;
            this.fcmp = null;
            this.emitInstructions(block, index, streams.plan);
            this.instructions = counted;
            if (this.blockRetired !== 2 * turn)
            {
                throw new Error(`emit: block ${index}'s unchecked turns charge`
                    + ` ${this.blockRetired}, not ${2 * turn}`);
            }
            this.charge();
            this.blockRetired = 0;
        }
        else
        {
            this.charge();
        }
        this.pushBranchCondition(last);
        this.openIf('taken');
        b.localGet(Local.budget).localGet(turns).op(I32.leS);
        this.openGuard('turnsDone');
        this.spentTest();
        this.openGuard('spent');
        this.exitAt(block.start, Exit.BUDGET);
        this.close();
        this.payResultFor(block.start);
        b.br(this.depthOf(controlName('retest', index)));
        this.close();
        this.payResultFor(block.start);
        b.br(this.depthOf(controlName('unchecked', index)));
        this.close();
        this.payResultFor(block.exit.targets[1]);
        b.br(this.depthOf(controlName('selfDone', index)));
        if (paired)
        {
            this.close(); // taken
            this.dead = false;
            this.blockRetired = turn;
            this.charge();
            this.payResultFor(block.exit.targets[1]);
            b.br(this.depthOf(controlName('selfDone', index)));
        }
        this.resultOwed = null;
        this.close(); // unchecked
        this.close(); // retest
        this.close(); // toChecked
        // The checked copy, to the loop's end.
        this.openLoop(controlName('checked', index));
        this.blockDepth = this.controls.length;
        this.blockRetired = 0;
        this.pending = null;
        this.fcmp = null;
        this.dead = false;
        this.emitChecked(block, index, this.checkedPlan(block, index));
        this.instructions = counted;
        this.charge();
        this.pushBranchCondition(last);
        this.openIf('taken');
        this.spentTest();
        this.openGuard('spent');
        this.exitAt(block.start, Exit.BUDGET);
        this.close();
        this.payResultFor(block.start);
        b.br(this.depthOf(controlName('checked', index)));
        this.close();
        this.payResultFor(block.exit.targets[1]);
        this.resultOwed = null;
        b.br(this.depthOf(controlName('selfDone', index)));
        this.close(); // checked
        this.close(); // selfDone
        this.selfLoop = false;
        const notTaken = block.exit.targets[1];
        const after = this.following(index);
        const next = after < 0 ? undefined : this.region.blocks[after];
        if (next && next.start === notTaken)
        {
            this.fallInto(after);
            return;
        }
        this.jumpTo(notTaken);
    }

    /**
     * One more execution of the block at `start` in its profile slot: the count,
     * and the address when the slot is another block's (then marked shared).
     *
     * @param {number} key  the block's
     * @param {number} [times]  a local holding how many executions, one unless given
     */
    countBlock(key, times = -1){
        const { b } = this;
        const start = guestOf(key);
        const at = this.layout.tables + blockProfileAt(this.layout)
            + blockSlot(start) * Tables.BLOCK_SLOT;
        const { context } = this;
        atTables(context, atTables(context, b)).loadAt('i32', at + 4);
        if (times < 0)
        {
            b.i32const(1);
        }
        else
        {
            b.localGet(times);
        }
        b.op(I32.add).storeAt('i32', at + 4);
        atTables(context, b).loadAt('i32', at).i32const(start | 0).op(I32.ne);
        this.openIf('profileSlot');
        atTables(context, atTables(context, b)).loadAt('i32', at + 8);
        atTables(context, b).loadAt('i32', at).i32const(0).op(I32.ne).op(I32.or)
            .storeAt('i32', at + 8);
        atTables(context, b).i32const(start | 0).storeAt('i32', at);
        this.close();
    }

    /**
     * A store of the block's mark (`blockMark`): which code a compiler made of
     * which block, read back from its machine code. A block emitted twice (a
     * hoisted loop's checked and unchecked copies) is marked with its copy.
     *
     * @param {number} index  the block, or `BLOCK_MARK_END` before the epilogue
     */
    markBlock(index){
        this.marksMade ??= new Map();
        const copy = this.marksMade.get(index) ?? 0;
        this.marksMade.set(index, copy + 1);
        atState(this.context, this.b).i32const(blockMark(index, copy))
            .storeAt('i32', this.layout.regs + BLOCK_MARK_AT);
    }

    /**
     * In a build that marks blocks, a mark at the start of one of the current
     * block's switch arms (`BLOCK_MARK_ARM`): a run of the block runs one
     * arm, and its reader weighs the block as its code before the arms and
     * its cheapest arm.
     */
    markArm(){
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.markBlocks)
        {
            const index = this.formedIndex?.get(this.region.blocks[this.blockIndex].start)
                ?? this.blockIndex;
            atState(this.context, this.b).i32const(blockMark(index, BLOCK_MARK_ARM))
                .storeAt('i32', this.layout.regs + BLOCK_MARK_AT);
        }
    }

    /**
     * One more of `mechanism` in a profiling run's counts (`blockProfile`);
     * nothing in any other.
     *
     * @param {number} mechanism  a `Mechanism`
     */
    countMechanism(mechanism){
        if (import.meta.BOTTLIFY_DIAGNOSTICS === false || !this.context.blockProfile)
        {
            return;
        }
        const at = this.layout.tables + mechanismAt(this.layout, mechanism);
        atTables(this.context, atTables(this.context, this.b)).loadAt('i64', at)
            .i64const(1n).op(I64_ADD).storeAt('i64', at);
    }

    /**
     * The block's instructions, each under its access plan. Answers false
     * when the block ended early -- an instruction with no lowering, or one
     * that leaves unconditionally -- and nothing after it is reached.
     *
     * @param {import('../region.js').Block} block @param {number} index
     * @param {import('./memory.js').AccessSlots | null} plan
     */
    emitInstructions(block, index, plan){
        const windows = plan instanceof WindowPlan ? plan : null;
        windows?.begin(index);
        this.emitting = this.kept.emitting;
        this.emitting.instructions = block.instructions;
        this.emitting.plan = windows;
        this.stackRun = null;
        if (this.pendingLows.size > 0)
        {
            throw new Error(`block ${index}: low lanes owed from the block before`);
        }
        if (this.resultOwed !== null)
        {
            throw new Error(`block ${index}: a compare's result owed from the block before`);
        }
        if (this.lows.size)
        {
            this.lows.clear();
        }
        // Another copy of the block, in a loop hoisted, starts as the first did.
        this.startBytes(index);
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.markBlocks)
        {
            // By the block's place in the region as formed, which its reader
            // (`tools/translator/cork-asm.mjs`) knows: a structured region emits them in
            // another order.
            this.markBlock(this.formedIndex?.get(block.start) ?? index);
        }
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.blockProfile)
        {
            this.countBlock(block.start);
        }
        if (this.stackProofs[index] && !this.stackRebased)
        {
            // Ways in with esp from different proofs (`boundedStack`): proven here.
            this.loadStackDelta();
            this.checkStack(block.start);
        }
        for (let i = 0; i < block.instructions.length; i++)
        {
            const instruction = block.instructions[i];
            const flags = this.flags.after[this.sources.startOf[index] + i];
            const flagsLive = !!(flags & LIVE);
            this.flagsAfter = flags & ~LIVE;
            this.flagsAfterOf = instruction;
            this.current = instruction;
            this.at = i;
            this.owesResult = i === block.instructions.length - 2 && this.owesTo(block);
            this.staleCheck = false;
            this.x87RefusalReason = null;
            // Counted before it is emitted, so an exit *after* it (a halt, a
            // call) has it charged; an exit *before* it uncounts it.
            this.blockRetired++;
            this.instructions++;
            this.memPlan = plan?.select(i) ?? null;
            this.accessUsed[i] = 0;
            if (i === block.instructions.length - 1 && block.exit.kind !== 'fallthrough')
            {
                // The block's way on: its vectors whole before any of it.
                this.settleLows(true);
                this.freezeKill();
            }
            const bodyAt = this.b.length;
            if (windows?.hasChecks(i))
            {
                emitGroupChecks(this, windows);
            }
            // With no byte apart and none written there is nothing to owe or to pay.
            this.owing = this.width.bits === 32 && this.context.undo === undefined
                && ((this.owedBytes | this.heldBytes) !== 0 || writesLow(instruction))
                && owesBytes(instruction);
            if (!this.owing && this.owedBytes !== 0)
            {
                this.payBytes();
                this.owedBytes = 0;
            }
            keepSwitchIndex(this, instruction);
            const looseMove = movesStackAnywhere(instruction)
                && looseInRun(this.context, this.frames !== null);
            const frameGone = looseMove && letsFrameGo(instruction);
            if (frameGone)
            {
                this.b.localGet(registerLocal(this, 4)).localSet(this.stackWas());
            }
            const done = emitInstruction(this, instruction, flagsLive);
            if (this.owing)
            {
                // Paid by the instruction as it read the register, or written whole.
                const { changed } = touch(instruction);
                this.owedBytes &= ~changed;
                this.heldBytes &= ~changed;
                this.owing = false;
            }
            else
            {
                this.heldBytes = 0;
            }
            if (this.frames !== null)
            {
                this.frames.armed = -1;
                if (movesStackAnywhere(instruction) && !this.stackRebased)
                {
                    // esp is somewhere else: its delta and its window proven again.
                    this.loadStackDelta();
                    this.checkStack(instruction.eip + instruction.length);
                }
            }
            this.owesResult = false;
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.expansion)
            {
                this.context.expansion(instruction, this.b.length - bodyAt, done);
            }
            if (done && this.memPlan !== null && this.memPlan.access !== null
                && this.accessUsed[i] === 0)
            {
                throw new Error(`memory plan: ${instruction.op} at ${instruction.eip.toString(16)}`
                    + ' made no access');
            }
            this.memPlan = null;
            if (!done)
            {
                this.unsupported.set(instruction.opcode,
                    (this.unsupported.get(instruction.opcode) ?? 0) + 1);
                this.noteRefusal(instruction, this.x87RefusalReason ?? 'no-lowering', index);
                this.instructions--;
                this.exitBefore(instruction.eip, Exit.UNTRANSLATED);
                this.dead = true;
                // Nothing after the way out runs: it paid what was owed.
                if (this.pendingLows.size)
                {
                    this.pendingLows.clear();
                }
                return false;
            }
            if (this.dead)
            {
                if (this.pendingLows.size)
                {
                    this.pendingLows.clear();
                }
                return false;
            }
            if (this.staleCheck)
            {
                // A store into a code page: leave now, before running what it
                // may have changed, with EIP at the next instruction.
                this.staleCheck = false;
                emitStaleExit(this, instruction.eip + instruction.length);
            }
            if (looseMove)
            {
                // Stores through esp are plain ones, seen neither by a closed page nor by the
                // code they write over: off the thread's stack the host has them tested.
                this.offStack(frameGone);
                this.openGuard('stackFar', EMPTY);
                this.exitAt(instruction.eip + instruction.length, Exit.UNTRANSLATED, RARE);
                this.close();
            }
            else if (this.layout.space !== undefined && this.context.looseStacks === true
                && movesStackAnywhere(instruction))
            {
                // A space past 4 GiB: accesses through rsp go untested, the stack's
                // delta taken off its low half, only while the stack is below 4 GiB. One
                // moved past it leaves here, and the runtime tests stacks from then on
                // (`stackFar`) before it enters translated code again.
                this.b.localGet(registerLocal(this, 4)).i64const(32n).op(I64.shrU)
                    .op(I64.wrap);
                this.openGuard('stackFar', EMPTY);
                this.exitAt(instruction.eip + instruction.length, Exit.UNTRANSLATED, RARE);
                this.close();
            }
        }
        this.settleLows(true);
        if (this.loopsOntoItself(index))
        {
            // Its way back may be a branch of the loop's own making.
            this.bringBytes(index);
        }
        return true;
    }

    /**
     * Blocks the x87 tracker reached with no known state: reached only from
     * outside the region (a call return, or a runtime entry) or from a block
     * where tracking had already stopped. Their x87 forms cannot be emitted
     * for a top the region does not know, so they get no entry of their own
     * and the runtime forms a region for them at the top the machine has.
     */
    unknownBlocks(){
        const states = this.x87.active ? this.x87.states : NO_BLOCKS;
        /** @type {number[] | null} */
        let out = null;
        for (let at = 0; at < states.length; at++)
        {
            if (states[at] === null)
            {
                (out ??= []).push(at);
            }
        }
        return out ?? NO_BLOCKS;
    }

    /**
     * Blocks compiled for the x87 stack in another shape than the region's
     * entry: another top, or registers exchanged. Reached from inside the
     * region the edge brings the stack into that shape; entered from outside
     * the machine's stack is the entry's, and the block would push, pop and
     * write the top back for a stack it does not have. No entry for them.
     */
    shapedBlocks(){
        const { states } = this.x87;
        const { blocks, entry } = this.region;
        if (!this.x87.active)
        {
            return NO_BLOCKS;
        }
        // The entry's block by its address: it is the first in address order
        // only when nothing the region reaches lies below it.
        let from = -1;
        for (let at = 0; at < blocks.length && from < 0; at++)
        {
            from = blocks[at].start === entry ? at : -1;
        }
        const known = from < 0 ? undefined : states[from];
        if (known === undefined)
        {
            return NO_BLOCKS;
        }
        /** @type {number[] | null} */
        let out = null;
        for (let at = 0; at < states.length; at++)
        {
            const state = states[at];
            if (at !== from && state !== null && (known === null || !sameState(state, known)))
            {
                (out ??= []).push(at);
            }
        }
        return out ?? NO_BLOCKS;
    }

    /** Closes the block's loop onto itself, when it is one. */
    closeSelfLoop(){
        if (this.selfLoop)
        {
            this.close();
            this.selfLoop = false;
        }
    }

    /**
     * Whether a back edge leaves for the host: the budget spent -- at or under
     * zero, or, where other executors run beside this one, under the word they
     * store when they need its answer (`layout.interrupt`), all ones but the
     * sign then. A plain load: with the atomic one the loops of a process of
     * several executors ran 3-12 % slower than one executor's in Chrome 141
     * (cork-bench), with the plain one 0-3 %, and on ARM it is an `ldar`.
     * Neither V8 12 nor 14 takes the load out of a loop that stores nothing
     * (the cork host's test); one that did would leave such a loop when its
     * budget runs out, as a run with no word does.
     */
    spentTest(){
        this.b.localGet(Local.budget);
        this.spentLimit();
        this.b.op(I32.leS);
    }

    /** What `spentTest` compares the budget with: 0, or the interrupt word. */
    spentLimit(){
        const { b } = this;
        if (this.layout.interrupt === undefined)
        {
            b.i32const(0);
        }
        else
        {
            atState(this.context, b).loadAt('i32', this.layout.interrupt);
        }
    }

    /**
     * Charges the block's instructions so far to the budget, which is the
     * count too (`origin`). On a conditional path (inside an `if` the block
     * opened) the count stays owed: the path that falls through charges it at
     * its own exit.
     */
    charge(){
        if (this.blockRetired === 0)
        {
            return;
        }
        const { b } = this;
        b.localGet(Local.budget).i32const(this.blockRetired).op(I32.sub).localSet(Local.budget);
        if (this.controls.length === this.blockDepth)
        {
            this.blockRetired = 0;
            this.blockCarried = 0;
        }
    }

    /**
     * Whether a block's `cmp index, N; ja default` is a switch's bound test
     * that the switch's own `br_table` can take (`emitFusedSwitch`): the block
     * after it, its fall-through, is the switch's jump alone through a table
     * of N + 1 entries off that index, read untested (`casesByEntry` in
     * integer.js) and lying in RAM; no x87 in play, whose edges the switch's
     * own block settles.
     *
     * @param {import('../region.js').Block} block
     * @param {import('../region.js').Block} next
     */
    fusesSwitch(block, next){
        const table = next.exit.table;
        const { instructions } = block;
        const branch = instructions[instructions.length - 1];
        const compare = instructions[instructions.length - 2];
        if (table === undefined || next.instructions.length !== 1 || this.width.bits !== 32
            || this.x87.active || this.context.precise === true || !readsWrapped(this.context)
            || branch?.op !== 'ja' || compare?.op !== 'cmp'
            || table.address + 4 * table.entries.length > fixedEnd(this)
        || this.layout.space !== undefined)
        {
            return false;
        }
        const into = compare.operands[0], by = compare.operands[1];
        return into.kind === 'reg' && into.size === 4 && into.reg === table.index
            && by.kind === 'imm' && (/** @type {number} */ (by.value) >>> 0) + 1
                === table.entries.length
            && startsAt(this.labels, table.entries);
    }

    /**
     * A switch's bound test and its jump as one `br_table` on the index
     * (`fusesSwitch`): an index past the bound takes the test's branch, one
     * within it picks its table entry, read at its own address and compared
     * with the case it named when the region was formed -- the jump's
     * instruction charged there -- and anything else (an entry written
     * since, one naming no case) goes on into the switch's own block, which
     * reads and jumps as it does for any other way in. Where the test was a
     * compare and a branch, and then the `br_table`'s own bound test.
     *
     * @param {import('../region.js').Block} block @param {number} after
     * @param {import('../region.js').Block} next  the switch's block, `after`
     */
    emitFusedSwitch(block, after, next){
        const { b } = this;
        const taken = block.exit.targets[0], notTaken = block.exit.targets[1];
        const table = /** @type {NonNullable<typeof next.exit.table>} */ (next.exit.table);
        // Those of its entries with a block here.
        const arms = this.kept.arms;
        const { items: entryOf } = arms;
        arms.clear();
        for (let i = 0; i < table.entries.length; i++)
        {
            this.labels.has(table.entries[i]) && arms.push(i);
        }
        this.open('switchOn', EMPTY);
        this.open('switchPast', EMPTY);
        for (let k = arms.length - 1; k >= 0; k--)
        {
            this.open(controlName('entry', k), EMPTY);
        }
        b.localGet(registerLocal(this, table.index));
        const depths = i32Table(table.entries.length).fill(this.depthOf('switchOn'));
        for (let k = 0; k < arms.length; k++)
        {
            depths[entryOf[k]] = this.depthOf(controlName('entry', k));
        }
        b.brTable(depths, this.depthOf('switchPast'));
        for (let k = 0; k < arms.length; k++)
        {
            this.close();
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.markBlocks)
            {
                // An arm runs the switch's jump: its code is the switch block's,
                // each arm a copy of it, not more of the bound test's.
                this.markBlock(this.formedIndex?.get(next.start) ?? after);
            }
            const target = table.entries[entryOf[k]];
            armFixed(this, table.address + 4 * entryOf[k], 4);
            b.i32const(table.address + 4 * entryOf[k])
                .load('i32', inRam(this.layout)).i32const(target | 0).op(I32.eq);
            this.openIf('case');
            // The switch's jump, retired here.
            b.localGet(Local.budget).i32const(1).op(I32.sub).localSet(Local.budget);
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.blockProfile)
            {
                this.countBlock(next.start);
            }
            this.payResultFor(target);
            this.jumpTo(target);
            this.close();
            b.br(this.depthOf('switchOn'));
        }
        this.close(); // switchPast
        this.payResultFor(taken);
        this.jumpTo(taken);
        this.close(); // switchOn
        this.payResultFor(notTaken);
        this.fallThrough(after, notTaken);
    }

    /**
     * @param {import('../region.js').Block} block
     * @param {number} index
     */
    emitExit(block, index){
        this.freezeKill();
        const { exit } = block;
        const after = this.following(index);
        const next = after < 0 ? undefined : this.region.blocks[after];
        switch (exit.kind)
        {
            case 'fallthrough':
            case 'jump':
            {
                const target = exit.targets[0];
                const falls = exit.kind === 'fallthrough' && next?.start === target ? after : -1;
                this.goOn(target, falls);
                return;
            }
            case 'jcc':
            case 'loop':
            {
                const taken = exit.targets[0], notTaken = exit.targets[1];
                const last = block.instructions[block.instructions.length - 1];
                if (this.selfLoop)
                {
                    this.charge();
                    // The back edge directly: on the taken edge, and only
                    // there, the budget looked at as any jump does -- a
                    // leave before the decision would have the next run
                    // repeat the body past a fall-through it never took.
                    this.pushBranchCondition(last);
                    this.openIf('taken');
                    this.spentTest();
                    this.openGuard('spent');
                    this.exitAt(block.start, Exit.BUDGET);
                    this.close();
                    this.payResultFor(block.start);
                    this.b.br(this.depthOf(controlName('self', index)));
                    this.close();
                    this.closeSelfLoop();
                    this.payResultFor(notTaken);
                    if (next && next.start === notTaken)
                    {
                        this.fallThrough(after, notTaken);
                        return;
                    }
                    this.jumpTo(notTaken);
                    return;
                }
                if (next && next.start === notTaken && this.fusesSwitch(block, next))
                {
                    this.charge();
                    this.emitFusedSwitch(block, after, next);
                    return;
                }
                if (this.countInto(taken) === 0 && this.countInto(notTaken) === 0)
                {
                    // Neither block charges any of it: once, for both ways.
                    this.charge();
                }
                this.pushBranchCondition(last);
                this.openIf('taken');
                this.payResultFor(taken);
                this.jumpTo(taken);
                this.close();
                this.payResultFor(notTaken);
                this.goOn(notTaken, next?.start === notTaken ? after : -1);
                return;
            }
            case 'cut':
            case 'refused':
                this.charge();
                this.exitAt(exit.next, Exit.UNTRANSLATED);
                return;
            case 'trap':
                if (this.trapped)
                {
                    // The call channel was called from here and the program
                    // went on: the block after the port write follows.
                    this.trapped = false;
                    this.charge();
                    this.jumpTo(exit.next);
                    return;
                }
                if (!this.dead)
                {
                    this.charge();
                    this.exitAt(exit.next, Exit.UNTRANSLATED);
                }
                return;
            case 'call':
                if (this.returned)
                {
                    // Called as a wasm call and returned to: the block after it.
                    this.returned = false;
                    this.charge();
                    this.jumpTo(exit.next);
                    return;
                }
                // A direct call to a block of the region: the push is done
                // and the jump is the block's. Any other left by itself.
                if (!this.dead)
                {
                    this.charge();
                    this.jumpTo(exit.targets[0]);
                }
                return;
            default:
                if (this.returned)
                {
                    this.returned = false;
                    this.charge();
                    this.jumpTo(exit.next);
                    return;
                }
                // ret, indirect, call, hlt, fault: the instruction's own
                // emission already left the function.
                if (!this.dead)
                {
                    this.charge();
                    this.exitAt(exit.next, Exit.UNTRANSLATED);
                }
        }
    }

    /**
     * Pushes 0/1: whether the block's last instruction branches.
     *
     * @param {import('../decode/decoder.js').Instruction} instruction
     */
    pushBranchCondition(instruction){
        const { b } = this;
        const { op } = instruction;
        if (instruction.cc !== undefined)
        {
            this.pushCondition(instruction.cc);
            return;
        }
        // loop / loope / loopne / jecxz on ecx (cx under an address-size prefix);
        // in long mode on rcx (ecx under the prefix: jrcxz is jecxz there)
        const wide = !instruction.prefixes.address;
        const long = this.width.bits === 64;
        const quad = long && wide;
        b.localGet(registerLocal(this, 1));
        if (long && !wide)
        {
            b.op(I64.wrap);
        }
        else if (!wide)
        {
            b.i32const(0xffff).op(I32.and);
        }
        if (op === 'jecxz')
        {
            b.op(quad ? I64.eqz : I32.eqz);
            return;
        }
        // The decrement happened in the instruction's own emission.
        if (quad)
        {
            b.op(I64.eqz).op(I32.eqz);
        }
        else
        {
            b.i32const(0).op(I32.ne);
        }
        if (op === 'loope' || op === 'loopne')
        {
            this.pushFlag(0x40);
            if (op === 'loopne')
            {
                b.op(I32.eqz);
            }
            b.op(I32.and);
        }
    }

    /** Whether the code being emitted is inside the loop whose head is `label`.
     * @param {number} label */
    inLoopAt(label){
        for (let k = 0; k < this.ranges.length; k++)
        {
            if (this.ranges.items[k].loop && this.ranges.items[k].lo === label)
            {
                return true;
            }
        }
        return false;
    }

    /**
     * Continues at another address: through the dispatch loop when the
     * address starts a block of this region, out of the function otherwise.
     *
     * @param {number} target
     */
    jumpTo(target){
        // In a branch the count stays the block's for the way on.
        const retired = this.blockRetired;
        /** @type {number} */
        const carried = this.blockCarried;
        this.leaveFor(target);
        if (this.controls.length !== this.blockDepth)
        {
            this.blockRetired = retired;
            this.blockCarried = carried;
        }
    }

    /** `jumpTo`'s way, whose own exits charge what is left of the count. @param {number} target */
    leaveFor(target){
        this.freezeKill();
        const { b } = this;
        const label = this.labels.get(target);
        if (label === undefined)
        {
            // A callee's branch left as cold notes where it went, as an indirect call
            // does: taken often, the region is formed again with it followed (`coldBranch`).
            const block = this.region.blocks[this.blockIndex];
            if (block.exit.cold?.includes(target) === true)
            {
                profileCall(this, block.instructions[block.instructions.length - 1].eip, target);
            }
            this.exitAt(target, Exit.UNTRANSLATED);
            return;
        }
        this.bringBytes(label);
        if (this.x87.active && !x87Edge(this, label))
        {
            // The target block is compiled for another top than the one
            // arriving here (a region's own entry, reached from a path with
            // a different top): leave, and the runtime enters it at the top
            // the machine has.
            this.exitAt(target, Exit.UNTRANSLATED);
            return;
        }
        if (this.copying && this.jumpFromCopy(label))
        {
            return;
        }
        if (this.pairing?.turn === 1 && label === this.pairing.lo)
        {
            this.bringCount(0);
            // The first turn's jump back: on into the second turn's head.
            this.countMechanism(Mechanism.JUMP_LOOP);
            b.br(this.depthOf(controlName('d', label)));
            return;
        }
        if (!this.copying && label > this.blockIndex)
        {
            // A forward edge cannot close a loop: a branch out of the item that
            // holds the target, in the innermost range holding it, which is
            // still open here -- with no budget test and no trip through a
            // dispatch. A loop is entered at its head, falling into it.
            for (let k = this.ranges.length - 1; k >= 0; k--)
            {
                const { items } = this.ranges.items[k];
                let at = 0;
                while (at < items.length && (items[at + 2] === ITEM_COPY || items[at] > label
                    || label > items[at + 1]))
                {
                    at += 3;
                }
                const range = this.ranges.items[k];
                const start = items[at];
                const kind = items[at + 2];
                if (label >= range.lo && label <= range.hi && at < items.length
                    && (kind !== ITEM_LOOP || start === label))
                {
                    this.bringCount(this.countIn[label]);
                    if (kind === 0 && !this.takesFrom(label) && this.entryTested(label))
                    {
                        this.passTested(label);
                    }
                    const past = kind === ITEM_LOOP || this.takesFrom(label)
                        || !this.entryTested(label);
                    b.br(this.depthOf(kind === ITEM_PAIR ? controlName(past ? 'd' : 'e', start)
                        : past ? controlName('b', start) : controlName('p', label)));
                    return;
                }
            }
        }
        // A backward edge is looked at against the budget: only it can close
        // a loop. To the head of a loop around this block it is a branch to
        // that loop; any other goes through the function's dispatch -- or,
        // to a block the dispatch does not hold, out through the entry hash:
        // a copy's (`emitCopies`), or, from a copy, the region's own.
        const around = !this.copying && this.inLoopAt(label);
        this.bringCount(0);
        this.spentTest();
        this.openGuard('spent');
        this.exitAfterEdge(target, Exit.BUDGET);
        this.close();
        if (this.copyFunction ? this.copyIndex[label] <= 0 : interior(this.copyIndex[label]))
        {
            this.countMechanism(Mechanism.JUMP_OUT);
            if (this.copyFunction && this.rejoin >= 0 && !this.shapeCut().has(label))
            {
                this.rejoins.set(target, label);
            }
            this.exitAfterEdge(target, Exit.UNTRANSLATED);
            return;
        }
        this.countMechanism(around ? Mechanism.JUMP_LOOP : Mechanism.JUMP_DISPATCH);
        if (!around || this.copyIndex[label] === ENTERED)
        {
            b.i32const(this.labelFor(label)).localSet(Local.label);
        }
        this.dispatchedAgain ||= !around;
        b.br(this.depthOf(around ? controlName('L', label) : 'dispatch'));
    }

    /**
     * A jump forward from a copy (`emitCopies`) to a later copy: a branch.
     * Answers false for any other, which is looked at against the budget.
     *
     * @param {number} label  the target block
     */
    jumpFromCopy(label){
        const at = this.copyIndex[label] - 1;
        if (at <= this.copyAt)
        {
            return false;
        }
        this.bringCount(0);
        this.b.br(this.depthOf(controlName(this.takesFrom(label) || !this.entryTested(label)
            ? 'c' : 'q', label)));
        return true;
    }

    /**
     * The label a jump from the current block into `index` goes through a
     * dispatch with: a block inside a loop, its copy's (entered with its test);
     * past the block's entry test when the block takes its windows from this
     * one (the labels past the blocks); its own otherwise.
     *
     * @param {number} index
     */
    labelFor(index){
        if (this.copyIndex[index] > 0)
        {
            return this.entryLabel(index);
        }
        return this.takesFrom(index) ? index + this.region.blocks.length : index;
    }

    /**
     * Leaves the function with the state block complete: EIP as given, the
     * kind as given. The epilogue after `$out` does the writing back.
     *
     * @param {number} eip
     * @param {number} kind
     * @param {number} [vector]
     */
    exitAt(eip, kind, vector = 0){
        this.charge();
        this.b.i32const(guestOf(eip)).localSet(Local.eip);
        this.exitWithKind(kind, vector, this.flagsLiveAt(eip));
    }

    /**
     * An address as the block being emitted goes there: the key of its own
     * start, of a way on of its exit or of a return of its `ret` that is a
     * copy of the block at that address (`sited`), else the address.
     *
     * @param {number} address
     */
    wayAt(address){
        const block = this.sited === this.formed || address >= SITE ? undefined
            : this.region.blocks[this.blockIndex];
        if (block === undefined)
        {
            return address;
        }
        const { exit } = block;
        const returns = this.returnsAt(block.start);
        // Each key the block's ways go by, in that order: its start, its way on, its
        // targets and its returns.
        for (let k = -2; k < exit.targets.length + returns.length; k++)
        {
            const key = k === -2 ? block.start : k === -1 ? exit.next
                : k < exit.targets.length ? exit.targets[k] : returns[k - exit.targets.length];
            if (key >= SITE && key % SITE === address)
            {
                return key;
            }
        }
        return address;
    }

    /**
     * The flags the code at `eip` reads before it writes them, as far as the
     * region knows it: a block's start, or the instruction being emitted or the
     * one after it; anywhere else all of them.
     *
     * @param {number} eip
     */
    flagsLiveAt(eip){
        const at = this.labels.get(eip);
        // From a callee's copy an address that is no way of the block's is another
        // copy's block, whose ways on are not this one's.
        const mine = eip >= SITE || this.wayAt(eip) !== eip
            || !(this.region.blocks[this.blockIndex]?.start >= SITE);
        if (mine && at !== undefined && this.region.blocks.length > at)
        {
            return this.flags.liveIn[at];
        }
        const of = this.flagsAfterOf;
        if (of !== null && of === this.current)
        {
            if (eip === of.eip)
            {
                return liveBefore(of, this.flagsAfter, this.context.precise === true);
            }
            if (eip === of.eip + of.length)
            {
                return this.flagsAfter;
            }
        }
        return ARITH_FLAGS | DF;
    }

    /**
     * `exitAt` from a jump whose x87 edge has already moved the registers
     * where the target reads them: the exit writes them back from there.
     *
     * @param {number} eip @param {number} kind
     */
    exitAfterEdge(eip, kind){
        const x = this.x87;
        const held = x.current;
        x.current = x.active ? x.landed : held;
        this.exitAt(eip, kind);
        x.current = held;
    }

    /**
     * Leaves before the current instruction runs: it is uncounted, EIP is
     * its own address, the state is as it was before it.
     *
     * @param {number} eip @param {number} kind @param {number} [vector]
     */
    exitBefore(eip, kind, vector = 0){
        if (kind === Exit.UNTRANSLATED && vector !== MADE && vector !== RARE
            && this.blockRetired - this.blockCarried === 1)
        {
            // The block's first instruction is the other executor's: the
            // block retires nothing, so it must not be an entry (see
            // `leaving`). So also where the exit is conditional, as an `out`
            // to a port other than the trap port's is: entered at such an
            // `out`, the block would leave through the hash for its own
            // start and tail-call itself forever. A fault's exit is not
            // counted here: a block that may fault first still runs when it
            // does not. Nor a call left to be made as it was (`MADE`) or an
            // instruction's rare case (`RARE`), which go to the host and not
            // through the hash: the host runs the instruction.
            this.leaving.add(this.blockIndex);
        }
        this.blockRetired--;
        this.exitAt(eip, kind, vector);
        this.blockRetired++;
    }

    /**
     * As `exitAt`, with EIP already in the `eip` local.
     * @param {number} kind @param {number} [vector]
     */
    exitDynamic(kind, vector = 0){
        this.charge();
        this.exitWithKind(kind, vector);
    }

    /**
     * Leaves, the instruction done, for the target in the i64 local `local`,
     * which lies in another 4 GiB block of a space: its low half in the
     * `eip` local, its high half in the exit's vector (`FAR`).
     *
     * @param {number} local
     */
    exitFar(local){
        this.b.localGet(local).op(I64_WRAP).localSet(Local.eip);
        this.charge();
        this.exitWithKind(Exit.UNTRANSLATED, 0, ARITH_FLAGS, pushFarOf, local);
    }

    /**
     * @param {number} kind @param {number} vector
     * @param {number} [live]  the flags the code it leaves for reads before it writes them
     * @param {(e: RegionEmitter, of: number) => void} [pushCode]  pushes the exit's code,
     *     where it is known only as the code runs (`exitFar`), in place of `kind` and `vector`;
     *     a function of the module's, as a closure would cost an object at every access
     * @param {number} [of]  what it is given
     */
    exitWithKind(kind, vector, live = ARITH_FLAGS, pushCode = undefined, of = 0){
        if (this.x87.active)
        {
            x87Normalise(this);
        }
        // Whoever runs next writes the six before reading one: the record
        // goes on empty, so the epilogue's read of it at every way out keeps
        // no field of it alive, nor its computation, across the loop the
        // way out sits in -- a jump back's spent budget, a store's page check.
        const emptied = (live & ARITH_FLAGS) === 0;
        if (!emptied)
        {
            this.payResult();
            if (this.fcmp !== null && this.fcmp.recorded !== true)
            {
                this.payFloatCompare();
            }
            if (this.carryBit >= 0)
            {
                this.payBitTest();
            }
        }
        // A constant code is set where the way out is filled in, in a tail it
        // shares with others where that is shorter (`exitTails`).
        const code = this.staleCheck || pushCode !== undefined ? undefined : kind | vector << 8;
        if (emptied && this.pathStores && code === undefined)
        {
            // Its kind of way out stores the record's fields from the locals
            // (`planPaths`): emptied here, as `emptied` cannot come before them.
            this.clearRecord();
        }
        // This way out has the owed lanes; the block's way on still owes them.
        this.settleLows(false);
        this.payBytes();
        if (this.staleCheck)
        {
            // The instruction stored and leaves in the same breath (a call):
            // a store into a code page turns the exit into `stale`, the EIP
            // being the one the exit set.
            // Its vector kept: a far exit's says where the RIP lies.
            if (pushCode)
            {
                pushCode(this, of);
                this.b.localTee(Local.t0).i32const(~0xff).op(I32.and)
                    .i32const(Exit.STALE).op(I32.or).localGet(Local.t0).localGet(Local.stale)
                    .op(0x1b).localSet(Local.t0);
            }
            else
            {
                this.b.i32const(Exit.STALE).i32const(kind | vector << 8).localGet(Local.stale)
                    .op(0x1b).localSet(Local.t0);
            }
        }
        else if (pushCode)
        {
            pushCode(this, of);
            this.b.localSet(Local.t0);
        }
        if (code !== undefined)
        {
            // What the code written later writes, as the body's account of its locals has it.
            if (emptied && this.pathStores)
            {
                for (let m = 0; m < this.recordFields.length; m++)
                {
                    const { local } = this.recordFields[m];
                    this.b.touch(local, 3);
                }
            }
            this.b.touch(Local.t0, 3);
        }
        if (this.pathStores || code !== undefined)
        {
            // Into the shared epilogue past the stores this way needs no part of:
            // which, once every way out is known (`planPaths`).
            const row = this.exitWords;
            if (!this.inlineExits && row + EXIT_WORDS > this.exits.room)
            {
                this.moreFixups(this.exits, row + EXIT_WORDS);
            }
            const point = this.pathStores ? this.notePoint('exit', emptied) : -1;
            if (this.inlineExits)
            {
                if (code !== undefined)
                {
                    this.exitCode(code, emptied && this.pathStores);
                }
                this.b.br(this.depthOf(emptied && !this.pathStores ? 'emptied' : 'out'));
                return;
            }
            this.exitWords += EXIT_WORDS;
            const { exits } = this;
            exits.set(row + AT, this.b.length);
            exits.set(row + DEPTH, this.depthOf('out'));
            exits.set(row + CODE, code ?? DYNAMIC);
            exits.set(row + EMPTY_RECORD, +emptied);
            exits.set(row + POINT, point ?? -1);
            exits.set(row + LINK, 0);
            this.deferred.push(row, FIX_EXIT);
            return;
        }
        this.b.br(this.depthOf(emptied ? 'emptied' : 'out'));
    }
}

/**
 * Whether an instruction may stand between a compare whose flags only the
 * block's final branch reads and that branch (`fusesCompare`): it neither
 * reads nor writes an arithmetic flag.
 *
 * @param {import('../decode/decoder.js').Instruction} instruction
 */
export function keepsFlags(instruction){
    return flagsApart(instruction, ARITH_FLAGS);
}

/** @type {Words} */
const NO_AFTER = new Uint16Array(0);
/** By block the flags live into it and out of it, and by instruction those after it. */
const noFlags = ()=>({ liveIn: /** @type {Words} */ (NO_WORDS),
    out: /** @type {Words} */ (NO_WORDS), after: NO_AFTER });

// All flags tracked here are below bit 15.
const LIVE = 0x8000;

/**
 * Only direct branches with every successor inside can discard flags.
 * Once exits converge, walk backwards to store only the resolved mask
 * and whether this instruction writes a live flag, shared by both functions.
 * @param {import('../region.js').Block[]} blocks @param {BlockEdges} edges
 * @param {Words} startOf @param {boolean} precise
 * @param {ReturnType<typeof noFlags>} [into]
 */
export function planFlags(blocks, edges, startOf, precise, into = noFlags()){
    const count = blocks.length;
    const size = startOf[count];
    const after = u16Table(size);
    const killed = wordTable(count);
    const read = wordTable(count);
    for (let i = 0; i < count; i++)
    {
        const { instructions } = blocks[i];
        let kills = 0;
        let reads = 0;
        for (let k = instructions.length - 1; k >= 0; k--)
        {
            const instruction = instructions[k];
            const shift = shiftCount(instruction);
            if (shift !== 0)
            {
                const kill = killedBy(instruction, precise, shift);
                kills |= kill;
                reads = (reads & ~kill) | flagsReadBy(instruction);
            }
        }
        killed[i] = kills;
        read[i] = reads;
    }
    const liveIn = wordTable(count);
    const out = wordTable(count);
    const { first, order, to, placed, use, exposed } = edges;
    for (let changed = true; changed;)
    {
        changed = false;
        for (let i = count - 1; i >= 0; i--)
        {
            const from = order[i];
            let flags = 0;
            if (exposed[from])
            {
                flags = ARITH_FLAGS | DF;
            }
            else
            {
                for (let e = first[from]; e < first[from + 1]; e++)
                {
                    if (use[e] & FLAGS)
                    {
                        flags |= liveIn[placed[to[e]]];
                    }
                }
            }
            out[i] = flags;
            flags = (flags & ~killed[i]) | read[i];
            if (flags !== liveIn[i])
            {
                liveIn[i] = flags;
                changed = true;
            }
        }
    }
    for (let i = 0; i < count; i++)
    {
        let flags = out[i];
        const { instructions } = blocks[i];
        for (let k = instructions.length - 1; k >= 0; k--)
        {
            const ins = instructions[k];
            const writes = flagsChanged(ins) & flags;
            after[startOf[i] + k] = flags | (writes && shiftCount(ins) !== 0 ? LIVE : 0);
            flags = liveBefore(ins, flags, precise);
        }
    }
    into.liveIn = liveIn;
    into.out = out;
    into.after = after;
    return into;
}

/** The exits that go on into the block after theirs. */
const FALLS_THROUGH = new Set(['fallthrough', 'jcc', 'loop']);

/**
 * An external return enters the loop in its middle and breaks dominance.
 * A wasm call returns in place, so only an unexpected return needs a copy.
 * Order and reentry use original indices. Loop bounds use emitted positions.
 * @param {import('../region.js').Region} region
 * @param {Map<number, number[]>} returns
 * @param {boolean} [callReturn]
 * @returns {{ order: number[], loops: Map<number, number>, reentered: number[] }}
 */
export function planStructure(region, returns, callReturn = false){
    openTables();
    try
    {
        const { order, loops, reentered } = layoutBlocks(region, returns, callReturn,
            new Layout());
        return { order: listOf(order, region.blocks.length), loops,
            reentered: listOf(reentered.items, reentered.length) };
    }
    finally
    {
        closeTables();
    }
}

/** Of no block. @type {import('./edges.js').Paths} */
const NO_PATHS = { count: 0, first: NO_WORDS, to: NO_WORDS };
/** No loops: of most regions. @type {Map<number, number>} */
const NO_LOOPS = new Map();

/** How a region's blocks are laid out, one region's after another's. */
class Layout {
    edges = new BlockEdges();
    /** The blocks by where they are emitted. @type {Words} */
    order = NO_WORDS;
    /** Each loop's head, by its last block (`planStructure`), in `held` where there are any. */
    loops = NO_LOOPS;
    /** @type {Map<number, number>} */
    held = new Map();
    /** The blocks entered from outside, the region's entry first. @type {KeptList<number>} */
    roots = new KeptList();
    /** The return addresses of calls that leave only when they go elsewhere.
     * @type {KeptList<number>} */
    reentered = new KeptList();
    reordered = false;
    /** @type {import('./edges.js').Paths} */
    successors = NO_PATHS;

    /** Done with (`BlockEdges.clear`). */
    clear(){
        this.edges.clear();
        this.order = NO_WORDS;
        this.loops = NO_LOOPS;
        this.held.size > 0 && this.held.clear();
        this.roots.clear();
        this.reentered.clear();
        this.successors = NO_PATHS;
    }
}

/** Whether a list has a number. @param {KeptList<number>} list @param {number} value */
function holds(list, value){
    for (let k = 0; k < list.length; k++)
    {
        if (list.items[k] === value)
        {
            return true;
        }
    }
    return false;
}

/**
 * @param {import('../region.js').Region} region
 * @param {Map<number, number[]>} returns @param {boolean} callReturn
 * @param {Layout} into
 */
function layoutBlocks(region, returns, callReturn, into){
    const { blocks } = region;
    const { roots, reentered } = into;
    const edges = into.edges.over(blocks, returns, callReturn);
    const index = /** @type {import('../region.js').BlockIndex} */ (edges.original);
    roots.push(index.get(region.entry) ?? 0);
    const successors = edges.lists(JUMP);
    for (let i = 0; i < blocks.length; i++)
    {
        const block = blocks[i];
        // A callee's copy has no entry (`sited`): what leaves it comes back at the address,
        // into the callee's own blocks, whose `ret` then leaves for the return address of
        // the call the copy was made for -- from outside, like a call that went elsewhere.
        let copied = false;
        for (let k = 0; k < block.exit.targets.length; k++)
        {
            copied ||= block.exit.targets[k] >= SITE;
        }
        copied &&= block.exit.kind !== 'jcc' && block.exit.kind !== 'jump'
            && block.exit.kind !== 'fallthrough' && block.exit.kind !== 'loop';
        const back = block.start >= SITE ? undefined : comesBackTo(block, index, callReturn);
        if (back !== undefined && !holds(roots, back))
        {
            roots.push(back);
        }
        const again = copied ? index.get(guestOf(block.exit.next))
            : block.start >= SITE ? undefined : comesBackAt(block, index, callReturn);
        if (again !== undefined && !holds(reentered, again))
        {
            reentered.push(again);
        }
    }
    // Dominators and traversal stacks have no use after placing the blocks.
    openTables();
    try
    {
        structureOf(successors, into, blocks, edges.order, edges.placed);
    }
    finally
    {
        closeTables();
    }
    const { order } = into;
    edges.order = order;
    let reordered = false;
    for (let i = 0; i < blocks.length; i++)
    {
        reordered ||= order[i] !== i;
    }
    into.reordered = reordered;
    into.successors = reordered ? edges.lists(JUMP) : successors;
    return into;
}

/**
 * The most blocks a wasm loop holds besides its head. A larger one - an interpreter's, whose
 * every turn goes to another case - holds no registers from turn to turn, while each of its
 * blocks entered from outside needs a copy: its jumps back take the dispatch, and the loops
 * inside it stay loops. At 16 SQLite's hot loops were past it (up to 1.25 of the machine
 * instructions), at 64 its interpreter's was not.
 */
const LOOP_BLOCKS = 32;

/**
 * Keep a loop together and break ties in favour of fallthrough, then address order.
 * @param {import('./edges.js').Paths} successors  each internal target once
 * @param {Layout} into  its order and loops, as `planStructure`'s; its `roots` given
 * @param {import('../region.js').Block[]} blocks @param {Words} original @param {Words} placed
 */
function structureOf(successors, into, blocks, original, placed){
    const { roots } = into;
    const { count } = successors;
    // With no jump back in address order but a block's onto itself there is
    // no loop of more than one block, and the address order is one the jumps
    // all go forward in: most regions, whose search below cost more than their
    // emitting.
    let forward = true;
    for (let from = 0; from < count && forward; from++)
    {
        for (let k = successors.first[from]; k < successors.first[from + 1] && forward; k++)
        {
            forward = successors.to[k] >= from;
        }
    }
    if (forward)
    {
        into.order = original;
        into.loops = NO_LOOPS;
        return;
    }
    const entry = roots.items[0];
    let graph = successors;
    let found = naturalLoops(graph, roots);
    // A region formed at a block in the middle of a loop -- a jump's target
    // that got hot first -- sees that loop begin at its entry, a loop around
    // the one the code has whenever every way back to the entry comes from
    // inside a loop of the region: the two, one of the code, turn by turn
    // through both heads. The entry is then taken as a block of that loop,
    // its way in a root above it (`virtual`) that goes where the entry goes,
    // and the loop has one head -- where the machine, running on from the
    // entry, comes into the region, as it does from any block of a loop
    // that has no copy.
    let virtual = -1;
    let nested = false;
    if (found.sizes[entry] && surrounds(found, entry, entry))
    {
        for (let k = 0; k < found.heads && !nested; k++)
        {
            const head = found.order[k];
            nested = head !== entry && surrounds(found, head, entry);
        }
    }
    if (nested)
    {
        virtual = count;
        const start = successors.first[entry];
        const end = successors.first[entry + 1];
        const used = successors.first[count];
        const first = wordTable(count + 2);
        const to = wordTable(used + end - start);
        for (let at = 0; at <= count; at++)
        {
            first[at] = successors.first[at];
        }
        first[count + 1] = used + end - start;
        for (let k = 0; k < first[count + 1]; k++)
        {
            to[k] = successors.to[k < used ? k : start + k - used];
        }
        graph = { count: count + 1, first, to };
        roots.items[0] = virtual;
        found = naturalLoops(graph, roots);
    }
    const { number, sizes } = found;
    const nodes = graph.count;
    // The order: a block is ready once every block that jumps to it forward
    // is placed, and while a loop is open only its own blocks are taken.
    const waiting = wordTable(nodes);
    for (let from = 0; from < nodes; from++)
    {
        const to = graph.to;
        for (let k = graph.first[from]; k < graph.first[from + 1]; k++)
        {
            if (number[to[k]] > number[from])
            {
                waiting[to[k]]++;
            }
        }
    }
    /** By block, whether it is ready: the lowest ready is the one taken. */
    const ready = u8Table(nodes);
    for (let at = 0; at < nodes; at++)
    {
        ready[at] = waiting[at] === 0 ? 1 : 0;
    }
    const heads = wordTable(nodes);
    const left = wordTable(nodes);
    const broken = u8Table(nodes);
    let depth = 0;
    let used = 0;
    const blockOrder = original;
    let last = -1;
    while (used < count)
    {
        const inner = depth > 0 ? heads[depth - 1] : -1;
        const fall = last >= 0 && last !== virtual && FALLS_THROUGH.has(blocks[last].exit.kind)
            ? into.edges.indexOf(blocks[last].exit.next) : undefined;
        let pick = -1;
        if (fall !== undefined && ready[fall] === 1
            && (inner < 0 || contains(found, inner, fall)))
        {
            pick = fall;
        }
        else
        {
            for (let at = 0; at < nodes && pick < 0; at++)
            {
                if (ready[at] === 1 && (inner < 0 || contains(found, inner, at)))
                {
                    pick = at;
                }
            }
        }
        if (pick < 0)
        {
            // Not met with natural loops; so that an order is always made.
            if (!depth)
            {
                throw new Error('emit: the blocks have no order');
            }
            broken[heads[--depth]] = 1;
            continue;
        }
        ready[pick] = 0;
        if (pick !== virtual)
        {
            placed[pick] = used;
            blockOrder[used++] = pick;
        }
        last = pick;
        if (sizes[pick])
        {
            heads[depth] = pick;
            left[depth++] = sizes[pick];
        }
        for (let m = 0; m < depth; m++)
        {
            if (contains(found, heads[m], pick))
            {
                left[m]--;
            }
        }
        while (depth > 0 && left[depth - 1] === 0)
        {
            depth--;
        }
        const next = graph.to;
        for (let k = graph.first[pick]; k < graph.first[pick + 1]; k++)
        {
            if (number[next[k]] > number[pick] && --waiting[next[k]] === 0)
            {
                ready[next[k]] = 1;
            }
        }
    }
    const loops = into.held;
    // Reuse the open stack for self-loops and the dependency counts
    // to mark interiors after placement.
    let singles = 0;
    fillWords(waiting, 0, 0, nodes);
    for (let k = 0; k < found.heads; k++)
    {
        const head = found.order[k];
        if (broken[head] || head === virtual)
        {
            continue;
        }
        const first = placed[head];
        if (sizes[head] < 2)
        {
            heads[singles++] = first;
            continue;
        }
        const end = first + sizes[head] - 1;
        let at = first;
        while (at <= end && at < count && contains(found, head, blockOrder[at]))
        {
            at++;
        }
        if (at > end && end - first <= LOOP_BLOCKS)
        {
            loops.set(first, end);
            fillWords(waiting, 1, first + 1, end + 1);
        }
    }
    // A loop of one block is the block's own loop onto itself (`selfLoop`),
    // and a loop here only inside another: there it is entered through that
    // loop's head, where as one of its blocks it would have no entry and the
    // machine, found standing in it when the region comes, would run it
    // interpreted to its end.
    for (let n = 0; n < singles; n++)
    {
        const at = heads[n];
        if (waiting[at])
        {
            loops.set(at, at);
        }
    }
    into.order = blockOrder;
    into.loops = loops;
    clearFound();
}

/**
 * Only a jump to a dominator closes a natural loop. Treat every entry
 * and every disconnected component as a child of the same virtual root.
 * @param {import('./edges.js').Paths} successors  by block, the blocks it jumps to
 * @param {KeptList<number>} roots  the ways in
 */
function naturalLoops(successors, roots){
    const { count } = successors;
    const rpo = wordTable(count);
    let left = count;
    const state = u8Table(count);
    const isRoot = u8Table(count);
    for (let u = 0; u < roots.length; u++)
    {
        const root = roots.items[u];
        isRoot[root] = 1;
    }
    // The depth-first walk's stack as two typed columns, the block and how many of its
    // successors it went to: no pair made for every block it enters.
    const stackAt = wordTable(count);
    const stackNext = wordTable(count);
    for (let k = 0; k < roots.length + count; k++)
    {
        const start = k < roots.length ? roots.items[k] : k - roots.length;
        if (state[start] !== 0)
        {
            continue;
        }
        isRoot[start] = 1;
        let depth = 0;
        stackAt[0] = start;
        stackNext[0] = 0;
        state[start] = 1;
        while (depth >= 0)
        {
            const at = stackAt[depth];
            const next = successors.first[at] + stackNext[depth];
            if (next < successors.first[at + 1])
            {
                stackNext[depth]++;
                const to = successors.to[next];
                if (state[to] === 0)
                {
                    state[to] = 1;
                    depth++;
                    stackAt[depth] = to;
                    stackNext[depth] = 0;
                }
                continue;
            }
            state[at] = 2;
            rpo[--left] = at;
            depth--;
        }
    }
    const number = wordTable(count);
    const first = wordTable(count + 1);
    for (let i = 0; i < count; i++)
    {
        number[rpo[i]] = i;
        const to = successors.to;
        for (let k = successors.first[i]; k < successors.first[i + 1]; k++)
        {
            first[to[k] + 1]++;
        }
    }
    for (let i = 0; i < count; i++)
    {
        first[i + 1] += first[i];
    }
    const before = wordTable(first[count]);
    const cursor = stackNext;
    for (let i = 0; i < count; i++)
    {
        cursor[i] = first[i];
    }
    for (let from = 0; from < count; from++)
    {
        const to = successors.to;
        for (let k = successors.first[from]; k < successors.first[from + 1]; k++)
        {
            before[cursor[to[k]]++] = from;
        }
    }
    // The iterative algorithm over that numbering; -1 is the root above the ways in.
    const idom = wordTable(count, -2);
    for (let q = 0; q < count; q++)
    {
        const at = rpo[q];
        if (isRoot[at] === 1)
        {
            idom[at] = -1;
        }
    }
    for (let changed = true; changed;)
    {
        changed = false;
        for (let m = 0; m < count; m++)
        {
            const at = rpo[m];
            if (isRoot[at] === 1)
            {
                continue;
            }
            let dom = -2;
            for (let n = first[at]; n < first[at + 1]; n++)
            {
                const p = before[n];
                if (idom[p] !== -2)
                {
                    dom = dom === -2 ? p : meet(idom, number, p, dom);
                }
            }
            if (dom !== idom[at])
            {
                idom[at] = dom;
                changed = true;
            }
        }
    }
    // Only a head needs a row of membership bits. Number heads in
    // encounter order and reuse the traversal stacks for the closure.
    const index = isRoot.fill(0);
    let heads = 0;
    for (let from = 0; from < count; from++)
    {
        for (let e = successors.first[from]; e < successors.first[from + 1]; e++)
        {
            const head = successors.to[e];
            if (!index[head] && number[head] <= number[from] && dominates(idom, head, from))
            {
                index[head] = 1;
                stackNext[heads++] = head;
            }
        }
    }
    const words = Math.ceil(count / 32);
    const bits = wordTable(words * heads);
    const sizes = wordTable(count);
    const row = rpo;
    for (let k = 0; k < heads; k++)
    {
        const head = stackNext[k];
        row[head] = k * words;
        let used = 1;
        stackAt[0] = head;
        bits[row[head] + (head >>> 5)] |= 1 << (head & 31);
        for (let i = 0; i < used; i++)
        {
            const at = stackAt[i];
            for (let e = first[at]; e < first[at + 1]; e++)
            {
                const from = before[e];
                if (i === 0 && (number[from] < number[head] || !dominates(idom, head, from)))
                {
                    continue;
                }
                const word = row[head] + (from >>> 5);
                const bit = 1 << (from & 31);
                if (!(bits[word] & bit))
                {
                    bits[word] |= bit;
                    stackAt[used++] = from;
                }
            }
        }
        sizes[head] = used;
    }
    FOUND.number = number;
    FOUND.first = first;
    FOUND.before = before;
    FOUND.heads = heads;
    FOUND.order = stackNext;
    FOUND.sizes = sizes;
    FOUND.row = row;
    FOUND.bits = bits;
    return FOUND;
}

/** What `naturalLoops` answers, the next search's too: by block its number, the blocks it is
 * jumped to from (`before`, from `first` on), and of the `heads` of `order` a row of `bits` each.
 * @type {{ number: Words, first: Words, before: Words, heads: number, order: Words, sizes: Words,
 *     row: Words, bits: Words }} */
const FOUND = { number: NO_WORDS, first: NO_WORDS, before: NO_WORDS, heads: 0, order: NO_WORDS,
    sizes: NO_WORDS, row: NO_WORDS, bits: NO_WORDS };

/** Its tables let go of: they are views of the run's memory. */
function clearFound(){
    FOUND.number = FOUND.first = FOUND.before = FOUND.order = NO_WORDS;
    FOUND.sizes = FOUND.row = FOUND.bits = NO_WORDS;
}

/** The nearest block both `a` and `b` are reached through, -1 the root above the ways in.
 * @param {Words} idom @param {Words} number @param {number} a @param {number} b */
function meet(idom, number, a, b){
    let x = a;
    let y = b;
    while (x !== y)
    {
        if (x === -1 || y === -1)
        {
            return -1;
        }
        if (number[x] > number[y])
        {
            x = idom[x];
        }
        else
        {
            y = idom[y];
        }
    }
    return x;
}

/** Whether `a` dominates `b`. @param {Words} idom @param {number} a @param {number} b */
function dominates(idom, a, b){
    for (let at = b; at >= 0; at = idom[at])
    {
        if (at === a)
        {
            return true;
        }
    }
    return false;
}

/** @param {ReturnType<typeof naturalLoops>} loops @param {number} head @param {number} at */
function contains(loops, head, at){
    return !!(loops.bits[loops.row[head] + (at >>> 5)] & 1 << (at & 31));
}

/** @param {ReturnType<typeof naturalLoops>} loops @param {number} head @param {number} entry */
function surrounds(loops, head, entry){
    for (let k = loops.first[entry]; k < loops.first[entry + 1]; k++)
    {
        if (!contains(loops, head, loops.before[k]))
        {
            return false;
        }
    }
    return true;
}

/** @param {import('../region.js').Block} block @param {Words} changed
 * @param {number} s @param {number} regs @param {4 | 8} word */
function keeps(block, changed, s, regs, word){
    if (changed[s] === -2)
    {
        changed[s] = block.instructions.some(reachesHost)
            ? -1 : registersChanged(block.instructions, word);
    }
    return changed[s] !== -1 && (changed[s] & regs) === 0;
}

/** @param {import('../decode/decoder.js').Instruction} ins */
const reachesHost = ins=>HOST_OPS.has(ins.op);

/** Mark on insertion so the queue needs only one slot per block.
 * @param {Words} work @param {number} count @param {import('./edges.js').Paths} edges
 * @param {Uint8Array} seen @param {number} bit @param {number} barrier */
function reaching(work, count, edges, seen, bit, barrier){
    for (let i = 0; i < count; i++)
    {
        const t = work[i];
        if (t !== barrier)
        {
            for (let k = edges.first[t]; k < edges.first[t + 1]; k++)
            {
                const s = edges.to[k];
                if (!(seen[s] & bit))
                {
                    seen[s] |= bit;
                    work[count++] = s;
                }
            }
        }
    }
    return count;
}

/** Whether a block starts at one of `targets`.
 * @param {{ has(start: number): boolean }} index @param {number[]} targets */
function startsAt(index, targets){
    for (let k = 0; k < targets.length; k++)
    {
        if (index.has(targets[k]))
        {
            return true;
        }
    }
    return false;
}

/**
 * The block a way out of this one comes back to from outside the region on
 * every turn, if any: the return address of a call that always leaves it -- a
 * direct call whose callee is not formed in, an indirect one no prediction
 * formed a callee of in -- and the address after a port write, where the host
 * resumes a program whose handler it did not run from inside the region. A
 * predicted call's return comes back from outside only when the call went
 * elsewhere, which its copy takes (`emitCopies`), and so does a call that
 * leaves under `callReturn` (`comesBackAt`).
 *
 * @param {import('../region.js').Block} block @param {import('../region.js').BlockIndex} index
 * @param {boolean} callReturn
 * @returns {number | undefined}  the block's index
 */
function comesBackTo(block, index, callReturn){
    const { kind, targets, next, predicted } = block.exit;
    const last = block.instructions[block.instructions.length - 1];
    const leaves = !(callReturn && callsOut(block, index)) && (kind === 'call'
        ? !index.has(targets[0])
        : kind === 'trap' || kind === 'indirect' && last?.op === 'call'
            && !(predicted === true && startsAt(index, targets)));
    return leaves ? index.get(next) : undefined;
}

/**
 * The block a call's return comes back to from outside the region only when
 * the call went otherwise than its code assumed, if any: a predicted indirect
 * call that went elsewhere, and under `callReturn` a call that leaves
 * (`callsOut`) -- a wasm call whose return comes back in place unless a slice
 * ended inside its callee, the callee was let go or returned elsewhere, or
 * the call went plain, the call stack full. A slice ends inside a hot loop's
 * callees as often as the loop runs them, so such a block inside a loop has
 * its copy from the start (`emitCopies`): closed, it was missed until the
 * region was formed again with copies all the same.
 *
 * @param {import('../region.js').Block} block @param {import('../region.js').BlockIndex} index
 * @param {boolean} callReturn
 * @returns {number | undefined}  the block's index
 */
function comesBackAt(block, index, callReturn){
    const { kind, next, predicted } = block.exit;
    const last = block.instructions[block.instructions.length - 1];
    return kind === 'indirect' && last?.op === 'call' && predicted === true
        || callReturn && callsOut(block, index) ? index.get(next) : undefined;
}

/**
 * The flags live before an instruction, from those live after it.
 *
 * @param {import('../decode/decoder.js').Instruction} instruction
 * @param {number} after @param {boolean} precise
 */
function liveBefore(instruction, after, precise){
    const count = shiftCount(instruction);
    return count === 0 ? after
        : (after & ~killedBy(instruction, precise, count)) | flagsReadBy(instruction);
}

/**
 * The flags an instruction reads, as the liveness passes take them: a divide
 * reads them all, as the divide fault it may raise hands the handler the
 * flags word whole -- a handler that does not resume the same code, so a
 * record the code after it overwrites is not the translator's to drop.
 *
 * @param {import('../decode/decoder.js').Instruction} instruction
 */
const flagsReadBy = instruction=>(instruction.faults === 'divide'
    ? flagsRead(instruction) | ARITH_FLAGS : flagsRead(instruction));

/**
 * The flags an instruction leaves no earlier record's value in. A shift or
 * rotate by cl may write none, and so may a repeated compare or scan, which
 * with ecx zero runs no iteration and leaves the flags as they were: the
 * `je` after a `repe cmpsb` of no bytes reads the flags of what came before.
 * Precisely, only a defined write: the instruction model (`ir.js`)
 * leaves an undefined flag as it was, and the emitter with it, so an earlier
 * record may still be what a later reader sees. Otherwise an undefined flag is
 * killed as well -- whatever the code left there, no program can rely on it,
 * and an `imul` in a hash loop no longer keeps the `xor` before it alive and
 * folds it every turn to leave SF, ZF, AF and PF untouched.
 *
 * @param {import('../decode/decoder.js').Instruction} instruction
 * @param {boolean} precise @param {number | null} count  its `shiftCount`
 */
function killedBy(instruction, precise, count){
    if (count === -1 || repeatedCompare(instruction))
    {
        return 0;
    }
    return precise ? flagsDefined(instruction) : flagsChanged(instruction);
}

/** What a loop that only reads may be made of (`readsOnlyLoop`): forms that lower inline. */
const READ_LOOP_OPS = new Set(['mov', 'movzx', 'movsx', 'add', 'sub', 'adc', 'sbb', 'and', 'or',
    'xor', 'cmp', 'test', 'inc', 'dec', 'neg', 'not', 'lea', 'shl', 'shr', 'sar', 'rol', 'ror',
    'imul', 'jo', 'jno', 'jb', 'jae', 'je', 'jne', 'jbe', 'ja', 'js', 'jns', 'jp', 'jnp', 'jl',
    'jge', 'jle', 'jg', 'lods', 'scas', 'cmps']);

/** How a block of a loop run two turns a wasm turn may leave (`pairs`). */
const PAIRED_EXITS = new Set(['fallthrough', 'jump', 'jcc', 'loop']);

/** Instructions that look at the budget before they charge it (`planCounts`). */
const CARRY_STOPS = new Set(['ins', 'outs', 'in', 'out', 'int', 'int1', 'int3', 'into',
    'syscall', 'sysenter', 'hlt']);

/** The reads at fixed addresses that pay for one look at the function's entry (`reaches`): its
 * way out is some three looks long. */
const FIXED_READS = 3;

/** The entry tests a region's function keeps a local for, at most (`planTestedOnce`). */
const TESTED_ONCE_MAX = 16;

/** The longest block a hoisted loop's unchecked copy runs two turns a wasm turn. */
const PAIRED_MAX = 32;

/** The kinds the instructions that leave a record of their own record, by op. */
const RECORDED = new Map([
    ['add', Kind.ADD], ['xadd', Kind.ADD], ['adc', Kind.ADC], ['sub', Kind.SUB], ['cmp', Kind.SUB],
    ['sbb', Kind.SBB], ['and', Kind.LOGIC], ['or', Kind.LOGIC], ['xor', Kind.LOGIC],
    ['test', Kind.LOGIC], ['inc', Kind.INC], ['dec', Kind.DEC], ['neg', Kind.NEG],
]);

/**
 * The record a block is expected to end with, before it is emitted: that of its
 * last instruction to write a flag, when that one leaves a record of its own.
 *
 * @param {import('../region.js').Block} block
 * @returns {{ kind: number, width: number } | null}
 */
function recordAtEnd(block){
    for (let k = block.instructions.length - 1; k >= 0; k--)
    {
        const instruction = block.instructions[k];
        if (flagsChanged(instruction) !== 0)
        {
            const kind = RECORDED.get(instruction.op);
            return kind === undefined ? null : { kind, width: widthCode(instruction.size) };
        }
    }
    return null;
}

/**
 * Counts, by opcode, the instructions of a block that read a flag an earlier
 * one of the block left undefined: where the fast default's value of it is
 * what the program sees. A static count, of reads within a block only.
 *
 * @param {import('../region.js').Block} block @param {Map<string, number>} into
 */
function relaxedFlagReads(block, into){
    let undefinedNow = 0;
    for (let n = 0; n < block.instructions.length; n++)
    {
        const instruction = block.instructions[n];
        if ((flagsRead(instruction) & undefinedNow) !== 0)
        {
            into.set(instruction.opcode, (into.get(instruction.opcode) ?? 0) + 1);
        }
        const count = shiftCount(instruction);
        if (count === 0 || count === -1 || repeatedCompare(instruction))
        {
            continue;
        }
        undefinedNow = (undefinedNow & ~flagsWritten(instruction))
            | flagsUndefined(instruction);
    }
}

const SHIFT_OPS = new Set(['rol', 'ror', 'rcl', 'rcr', 'shl', 'shr', 'sal', 'sar', 'shld', 'shrd']);

/**
 * A `rep` or `repne` compare or scan: whether it writes the flags is ecx's to say.
 *
 * @param {import('../decode/decoder.js').Instruction} instruction
 */
const repeatedCompare = instruction=>(instruction.op === 'cmps' || instruction.op === 'scas')
    && (instruction.prefixes.rep === true || instruction.prefixes.repne === true);

/**
 * The count of a shift or rotate masked to five bits, six for a 64-bit
 * operand, -1 when it is in cl, null for any other instruction. `rcl` and
 * `rcr` of a byte or a word by 9 or 17 still write flags: the processor
 * leaves them only when the masked count is zero.
 *
 * @param {import('../decode/decoder.js').Instruction} instruction
 */
function shiftCount(instruction){
    if (!SHIFT_OPS.has(instruction.op))
    {
        return null;
    }
    const count = instruction.operands[instruction.operands.length - 1];
    if (count.kind !== 'imm')
    {
        return -1;
    }
    return /** @type {number} */ (count.value) & shiftCountMask(instruction.size);
}
