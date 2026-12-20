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
import { Body, EMPTY, ValType } from '../wasm/encoder.js';
import { LocalSet } from '../wasm/local-set.js';
import {
    ARITH, CARRY_IN_WORD, I32, I64, Kind, MASKS, RECORD_ABSENT, eagerFlagsOf, emitCondition,
    emitFlag, kindOf, recordOffsets, widthCode,
} from './flags.js';
import { addSlowCall, emitInstruction, profileCall } from './integer.js';
import { copyLoopOf, emitCopyAtOnce, emitIndexedCopyAtOnce, indexedCopyOf } from './copy-loop.js';
import {
    addUndoHelper, armFixed, describeAccesses, emitGroupChecks, emitStaleExit, emitStreamWindow,
    fixedFrameMiss, isStackPointer,
    planLoop, planRegion, ramAlways, readsWrapped, registersChanged, stackWindow,
    HOST_OPS, MADE, RARE, FAR, FIXED_FRAME_MISS, FRAME_REACH, STACK_FRAME_MISS,
} from './memory.js';
import { importHelpers } from './helpers.js';
import { LONG_SCRATCH, WIDTH_32, registerLocal, shiftCountMask, widthOf } from './width.js';
import { atState, atTables, baseOf, importBases, intoState, intoTables, memory64Of, mmuAt,
    offsetPast, scratchLocals, deltaType,
    pageFlagsAt, usedAt } from './bases.js';
import { Mechanism, STACK_SLACK, Tables, blockProfileAt, blockSlot, hashSlotsOf, mechanismAt,
    mmuAt as mmuFrom, tablesSize, transferTargetAt, usedSlot }
    from '../runtime/layout.js';
import { PageFlag } from '../runtime/pages.js';
import { closeTables, i32Table, lastingI32Table, openTables, u8Table } from './workspace.js';
import { FRAME_ENTRY_BITS } from '@bottlify/cellar';
import { ANY_TOP } from '../runtime/entries.js';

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
import { SITE, blockIndex, callsOut, guestOf, inlineReturns, sited } from '../region.js';
import {
    analyseX87, floatCondition, prepareX87, sameState, x87BlockEnd, x87BlockStart,
    x87Edge, x87EntryCheck, x87Epilogue, x87LoadRegisters, x87Normalise,
    x87Prologue, x87StoreRegisters, x87DropExact, regionHasMmx,
} from './x87.js';
import { isX87 } from './x87-stack.js';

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
 * @returns {number} the exit code
 */
export function enterRegion(fn, label, budget, view, layout, range = undefined){
    // The reads are written out rather than put in helpers: a helper's
    // closures would be most of the garbage a call into a page left to the
    // interpreter makes, entered again once per call.
    const { regs } = layout;
    if ((layout.origin ?? -1) >= 0)
    {
        view.setInt32(/** @type {number} */ (layout.origin), budget, true);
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

/** The import object entries for `MATH_IMPORTS`. */
export function mathImports(){
    return {
        sin: Math.sin, cos: Math.cos, tan: Math.tan, atan2: Math.atan2,
        /** @param {number} x */
        exp2m1: x=>Math.expm1(x * Math.LN2),
        log2: Math.log2, log1p: Math.log1p, libm,
    };
}

/**
 * The C runtime's transcendentals a call to one is formed as (`emit/crt.js`), by
 * its place in `LIBM`: one import for them all, as every module imports each.
 *
 * @param {number} kind @param {number} x @param {number} y
 */
function libm(kind, x, y){
    switch (kind)
    {
        case 0: return Math.sin(x);
        case 1: return Math.cos(x);
        case 2: return Math.tan(x);
        case 3: return Math.atan(x);
        case 4: return Math.asin(x);
        case 5: return Math.acos(x);
        case 6: return Math.log(x);
        case 7: return Math.log10(x);
        case 8: return Math.exp(x);
        default: return y ** x;
    }
}

/** `libm`'s kinds: the `crt` operations, in order; pow's base is `y`. */
export const LIBM = Object.freeze(['cisin', 'cicos', 'citan', 'ciatan', 'ciasin', 'ciacos',
    'cilog', 'cilog10', 'ciexp', 'cipow']);

/** How a run of translated code came back, as the low byte of the result. */
export const Exit = Object.freeze({
    UNTRANSLATED: 0, BUDGET: 1, TRAP: 2, HALT: 3, FAULT: 4, STALE: 5, INTERPRETED: 6,
    // A `ret` to the address a call made as a wasm call (`callReturn`) is waiting at:
    // the caller goes on there. The host never sees it.
    RETURNED: 7,
});

/**
 * Where a module with `callReturn` keeps the return addresses its wasm calls
 * wait at, in the executor's state page from its start (`layout.regs`), past
 * the interrupt word: a depth, then a stack of addresses. There every load and
 * store of a call and its `ret` holds its address in the instruction; in the
 * tables, a megabyte past guest RAM, arm64 built each in a register first:
 * 4 % of what Crysis's rendering code ran. Past the state block,
 * so a thread's context does not carry it: no wasm call waits when one is
 * switched.
 */
export const CallStack = Object.freeze({
    DEPTH: 2560,
    // What a returning call left of the budget, for its caller to go on with.
    BUDGET: 2564,
    // How many calls fewer than `LIMIT` this thread's native stack holds, written by
    // its runtime (`callDepth`): read, not compiled in, so a translation is the same
    // on every executor whatever stack its thread has.
    SHORT: 2568,
    STACK: 2576,
    // Deeper calls leave as any call does, so the wasm stack stays bounded: the
    // most the stack holds, less `SHORT`.
    LIMIT: 256,
});

/**
 * A guest call a block ends with, made as a wasm call (`callAndReturn`): the
 * block and the locals it wrote before the call. Under `planPaths` also the
 * block's code the call is in, what that code wrote on every way to the call
 * (`must`), the locals the code after the call reads before writing (`after`),
 * and what the return reloads (`reloads`).
 *
 * @typedef {{ block: number, written: LocalSet, must?: LocalSet,
 *     segment?: Segment | null, after?: LocalSet, reloads?: LocalSet }} CallSite
 */

/**
 * A stretch of one block's code as `planPaths` follows it: the block's own
 * code (`after` null) or what follows its call's return, the locals it reads
 * before writing them (`exposed`, every copy of the block together), the
 * locals written so far where no branch skips the write (`must`), and those
 * written before its first way to another block (`kill`).
 *
 * @typedef {{ block: number, exposed: LocalSet, must: LocalSet,
 *     kill: LocalSet | null, after: CallSite | null, entry: boolean }} Segment
 */

/**
 * A place that writes registers back to the state block without a call: a way
 * out through the shared epilogue (`exit`), a `ret` back to its call
 * (`returnedEpilogue`), or a trap's whole store. `written` and `must` as a
 * call site's; `stores` what `planPaths` has it store.
 *
 * @typedef {{ kind: 'exit' | 'ret' | 'full', segment: Segment | null,
 *     written: LocalSet, must: LocalSet, stores?: LocalSet,
 *     entry?: number }} StorePoint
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
 * @param {{ bits?: 32 | 64 }} layout
 */
const recordFieldsOf = layout=>{
    const offsets = recordOffsets(layout);
    const wide = layout.bits === 64;
    return [
        { local: Local.kind, offset: offsets.kind, wide: false },
        { local: Local.res, offset: offsets.res, wide },
        { local: Local.op1, offset: offsets.op1, wide },
        { local: Local.op2, offset: offsets.op2, wide },
        { local: Local.cin, offset: offsets.cin, wide: false },
    ];
};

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
 * @property {boolean} [linkedCalls] with `callReturn`, a direct call reads its target's first
 *     slot of the entry hash and calls the function there itself where the transfer would
 *     at its first look (`linkedCall`); false: through the transfer
 * @property {number} [slowCall]  with linked calls, the module's function a linked call
 *     goes to when the slot does not hold its target for any top (`addSlowCall`)
 * @property {boolean} [crossTailCalls] false: a transfer to a region of another module leaves
 *     for the host's loop rather than tail-calling into the other instance (`finishModule`)
 * @property {boolean} [countTransfers] each transfer through the hash adds one to the
 *     tables' transfer count (a diagnostic run)
 * @property {boolean} [blockProfile] each block counts its executions in the block
 *     profile past the tables (a diagnostic run, in a memory sized for it)
 * @property {ExpansionNote} [expansion] told each instruction's wasm bytes as it is
 *     emitted, the checks of its memory plan with it (a diagnostic run)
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
 * @property {boolean} [checkReads]  an instruction that only reads tests its pages too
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
 * @property {number} frameHit        an access's frame entry with CHECK or SEAM (`takeFrameEntry`)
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

/**
 * Prepares a module for region functions: the memory import, the flag
 * helper, the region function type.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {{ shared?: boolean, maxPages?: number }} [memory]
 * @param {{ undoLog?: boolean, hash?: boolean, trapPort?: number, leaveOut?: Set<string>,
 *     countTransfers?: boolean, wide?: boolean, narrow?: boolean, blockProfile?: boolean,
 *     precise?: boolean, place?: number, profileCalls?: boolean,
 *     resume?: boolean, callReturn?: boolean, linkedCalls?: boolean,
 *     looseStacks?: boolean, atomic?: boolean, checkReads?: boolean, flat?: boolean,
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
export function prepareModule(m, layout, features, memory = {},
    { undoLog = false, hash = false, trapPort, leaveOut = new Set(), countTransfers = false,
        wide = false, narrow = false, blockProfile = false, precise = false,
        place = 0, profileCalls = false, resume = false, callReturn = false,
        linkedCalls = true, looseStacks = false, atomic = false,
        checkReads = false, flat = false, expansion = null, markBlocks = false,
        crossTailCalls = true } = {})
{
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
    m.importMemory('env', 'memory', {
        min: Math.max(1, Math.min(heldPages, memory.maxPages ?? heldPages)),
        ...(memory.maxPages === undefined ? {} : { max: memory.maxPages }),
        shared: memory.shared ?? false,
        index64: layout.address === 'i64',
    });
    const bases = importBases(m, layout);
    const hashed = hash && features.tailCalls;
    if (hashed)
    {
        m.importTable('env', 'table', 0);
    }
    // The host's call channel, when the layout has a port for it: called
    // from inside a region with the state block written back, it answers
    // whether the handler moved EIP.
    const trap = trapPort === undefined
        ? undefined
        : m.importFunction('env', 'trap',
            m.type({ params: [ValType.i32], results: [ValType.i32] }));
    // Imports come before the helpers, which are functions. The time-stamp
    // counter is the host's clock, so `rdtsc` needs no crossing and the
    // interpreter and translated code read one counter. Its count comes as a
    // double, whole and below 2^53: an i64 result would be a BigInt the host
    // makes for every rdtsc, and a program reading the counter in every frame's
    // timing made the collector the engine thread's largest cost.
    const rdtsc = m.importFunction('env', 'rdtsc',
        m.type({ params: [], results: [ValType.f64] }));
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
    const regionType = m.type({
        params: [ValType.i32, ValType.i32, ...width.carried.map(()=>width.regType),
            ...width.range === undefined ? [] : [layout.address === 'i64' ? ValType.i64
                : ValType.i32]],
        results: [ValType.i32],
    });
    // The helpers are one shared module every region imports, rather than a
    // copy in each; the host instantiates it once with the same memory (they
    // are defined in `./helpers.js`).
    const {
        materialise, f80ToF64, f64ToF80, round, codeHit, f64ToBcd, x87Invalid, remainder, spanHit,
        windowHit, frameHit,
    } = importHelpers(m, width.bits === 64, layout.space !== undefined,
        layout.address === 'i64');
    // Whether the module ran since the host last looked, whoever entered it: the
    // host's loop or a tail call from another module, which the host never sees.
    const entered = m.global(ValType.i32, true, 0);
    m.exportGlobal('entered', entered);
    /** @type {ModuleContext} */
    const context = {
        m, width, regionType, entered, materialise, layout, features, f80ToF64, f64ToF80, round,
        math, hash: hashed, codeHit, spanHit, windowHit, frameHit, f64ToBcd, x87Invalid, remainder,
        rdtsc,
        leaveOut, ...bases,
    };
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
        if (!linkedCalls)
        {
            context.linkedCalls = false;
        }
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
    if (checkReads)
    {
        context.checkReads = true;
    }
    if (flat)
    {
        if (layout.address === 'i64' || layout.space !== undefined)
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
            context.resume = addResume(m, layout, bases, materialise, context.transfer, width);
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
    if (context.callReturn && context.linkedCalls !== false && context.placed === undefined)
    {
        context.slowCall = addSlowCall(context);
    }
    return context;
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
    const hashBase = layout.tables + Tables.HASH;
    const b = new Body();
    b.range = context.width.range ?? -1;
    /** The function's locals past the five, scratch a memory64's stores take. */
    const locals = [ValType.i32, ValType.i32, ValType.i32, ValType.i32, ValType.i32];
    b.memory64 = memory64Of(layout, scratchLocals(locals, STATE_PARAMS));
    const pass = ()=>{
        for (let local = 0; local < STATE_PARAMS; local++)
        {
            b.localGet(local);
        }
    };
    b.block(EMPTY); // miss
    b.block(EMPTY); // found
    // An empty slot's key is 0, so EIP 0 -- a call through a null pointer --
    // would take the first empty slot it met for an entry.
    b.localGet(eip).op(I32.eqz).brIf(1);
    b.localGet(eip).i32const(0x9e3779b1 | 0).op(I32.mul).i32const(layout.hashShift ?? 16)
        .op(I32.shrU)
        .localSet(index);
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
    b.localGet(index).i32const(1).op(I32.add).i32const(hashSlotsOf(layout) - 1).op(I32.and)
        .localSet(index);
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
    /** The registers, EIP and count written back as the region's epilogue writes them. */
    const writeBack = ()=>{
        // As the region's epilogue writes it (`storeCarriedState`): the
        // registers the parameters carry -- the rest, the record and the flags
        // word the region left in the block -- EIP and the count, the run's
        // budget restarting from here for a resume that goes on.
        const origin = /** @type {number} */ (layout.origin);
        const { width } = context;
        width.carried.forEach((r, i)=>{
            atState(context, b).localGet(Local.reg + i)
                .storeAt(width.bits === 64 ? 'i64' : 'i32', layout.regs + r * width.slot);
        });
        storeIp(context, b, ()=>b.localGet(eip));
        atState(context, b);
        atState(context, b).loadAt('i32', layout.counter);
        atState(context, b).loadAt('i32', origin).op(I32.add)
            .localGet(Local.budget).op(I32.sub);
        b.storeAt('i32', layout.counter);
        atState(context, b).localGet(Local.budget).storeAt('i32', origin);
    };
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
        writeBack();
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
    b.localGet(slotAt).loadAt('i32_16u', 8).localSet(eip);
    if (placed !== undefined)
    {
        // V8's indirect tail call costs several times a direct one, and more
        // the more modules there are.
        const { arms } = placed;
        b.localGet(slotAt).loadAt('i32', 4).globalGet(placed.base).op(I32.sub)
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
    pass();
    b.localGet(slotAt).loadAt('i32', 4);
    b.returnCallIndirect(regionType, 0);
    b.end(); // miss
    writeBack();
    if (context.resume !== undefined)
    {
        b.localGet(Local.budget).returnCall(context.resume);
    }
    else
    {
        b.i32const(Exit.UNTRANSLATED);
    }
    m.function(regionType, locals, b, { hints: b.hints, at: transfer });
}

/**
 * EIP into the state block, and as the previous one where the layout keeps
 * it: long mode's RIP a quadword, the window's address zero-extended.
 *
 * @param {ModuleContext} context @param {Body} b @param {() => void} pushEip
 */
function storeIp(context, b, pushEip){
    const { layout } = context;
    const long = context.width.bits === 64;
    for (const offset of layout.previousIp >= 0 ? [layout.eip, layout.previousIp] : [layout.eip])
    {
        atState(context, b);
        pushEip();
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
 * call waits at. Then as `returnToCall` and `returnToCaller` leave it: the call taken off the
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
    b.op(I32.or).i32const(PageFlag.INACCESSIBLE).op(I32.and).op(I32.eqz);
    // A return address spanning two frames needs the ordinary return path.
    b.localGet(esp).i32const(0xffff).op(I32.and).i32const(0xfffc).op(I32.leU)
        .op(I32.and);
    b.if(EMPTY);
    b.localGet(depth).i32const(2).op(I32.shl);
    intoState(context, b).loadAt('i32', layout.regs + CallStack.STACK - 4);
    // Both pages were checked above, including the readable page of a mixed frame.
    if (layout.entryBytes === 8)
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
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.blockProfile)
    {
        const at = layout.tables + mechanismAt(layout, Mechanism.EMPTY_RETURN);
        atTables(context, atTables(context, b)).loadAt('i64', at).i64const(1n)
            .op(I64_ADD).storeAt('i64', at);
    }
    atState(context, b).localGet(depth).i32const(1).op(I32.sub)
        .storeAt('i32', layout.regs + CallStack.DEPTH);
    // The low six bits are the dwords popped plus one: the return address's and the rest.
    atState(context, b).localGet(esp).localGet(code).i32const(63).op(I32.and).i32const(2)
        .op(I32.shl).op(I32.add).storeAt('i32', layout.regs + 16);
    context.width.carried.forEach((r, i)=>{
        atState(context, b).localGet(Local.reg + i).storeAt('i32', layout.regs + r * 4);
    });
    atState(context, b).localGet(Local.budget).localGet(code).i32const(6).op(I32.shrU)
        .i32const(1).op(I32.add).op(I32.sub)
        .storeAt('i32', layout.regs + CallStack.BUDGET);
    b.i32const(Exit.RETURNED).return();
    b.end();
    b.end();
    b.end();
    b.end();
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
 * @returns {number} the function's index
 */
function addResume(m, layout, bases, materialise, transfer, width = WIDTH_32){
    const record = /** @type {number} */ (layout.flagRecord);
    const budget = 0, code = 1, left = 2;
    const tierType = m.type({ params: [ValType.i32], results: [ValType.i32] });
    const b = new Body();
    const locals = [ValType.i32, ValType.i32];
    b.memory64 = memory64Of(layout, scratchLocals(locals, 1));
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
        .store('i32', { offset: /** @type {number} */ (layout.origin) });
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
 * @property {Map<number, number>} labels     block start eip -> label
 * @property {Map<string, number>} unsupported  opcode -> instructions the emitter left out
 * @property {Map<string, number>} refusals  `opcode (reason; entry kinds; entry x87)` -> count
 * @property {Map<string, number>} relaxedReads  by opcode, the instructions that read a flag an
 *     instruction before them in their block left undefined, outside `precise`: what a program
 *     sees there is the fast default's (`relaxedFlagReads`)
 * @property {number} instructions
 * @property {Set<number>} cut      labels of blocks with no entry of their own: ones that
 *     leave at once (an x87 state conflict, nothing decoded, the first instruction left out),
 *     ones compiled for the x87 stack in another shape than the entry's, and the `closed`
 * @property {Set<number>} closed   the starts of the blocks inside a structured region's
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
    openTables();
    try
    {
        return new RegionEmitter(context, region, options).emit();
    }
    finally
    {
        closeTables();
    }
}

/**
 * What a region's function plans of the region before it emits, a pure
 * function of the formed region, the module's options and the x87 top and
 * `checked` it is compiled for -- so the same for the function of its copies,
 * which takes it (`emitCopies`). Each function tracks its own access use.
 *
 * @typedef {Object} RegionPlanning
 * @property {Map<number, number[]>} returns  by ret block, the return addresses it jumps to
 * @property {ReturnType<typeof planStructure>} structure
 * @property {import('../region.js').Region} sited  the region with its callees' copies (`sited`)
 * @property {import('../region.js').Region} region  the same in its emitting order
 * @property {import('./x87.js').X87Analysis} x87
 * @property {number[]} flagsOut  the flags live at each block's end
 * @property {ReturnType<typeof describeAccesses>} sources  the instruction descriptors
 * @property {import('./memory.js').RegionPlan | null} memoryPlan  the access groups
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
 * where it was. `leave` takes rsp from rbp.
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
    return !((op === 'add' || op === 'sub' || op === 'and') && operands[1]?.kind === 'imm');
}

/** @param {import('../decode/decoder.js').Instruction} instruction */
function hasFixedOperand(instruction){
    for (const operand of instruction.operands)
    {
        if (operand.kind === 'mem' && (operand.base ?? -1) < 0 && (operand.index ?? -1) < 0)
        {
            return true;
        }
    }
    return false;
}

/** The kinds of an item of a range (`ranges`): a block, a loop, a copy, a pair's second turn. */
const ITEM_LOOP = 1;
const ITEM_COPY = 2;
const ITEM_PAIR = 3;

/** Whether `items` (`ranges`) hold the block `t` as an item of its own, not a loop's.
 * @param {number[]} items @param {number} t */
function ownItem(items, t){
    for (let k = 0; k < items.length; k += 3)
    {
        if (items[k] === t && items[k + 2] !== ITEM_LOOP)
        {
            return true;
        }
    }
    return false;
}

/** By prefix, the control names of a prefix and an index, each made once: made at each
 * use, a name was a new string for every branch to it. @type {Map<string, string[]>} */
const INDEXED_NAMES = new Map();

/**
 * The control name of `prefix` and `index` (`b` a block, `c` its copy, `p` and `q` past
 * their entry tests, `d` a pair's second turn, `L` a loop, `self` a block's own loop...).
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

/** No addresses, read, never written. @type {readonly number[]} */
const NO_ADDRESSES = Object.freeze([]);

export class RegionEmitter {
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
        // An arbitrary stack switch breaks every offset relative to the entry stack pointer.
        this.frameFallback = frameFallback;
        this.stackRebased = (frameFallback & 1) !== 0;
        this.context = context;
        /** The region as formed, and the options, for the function of its copies. */
        this.formed = formed;
        /** The region its functions are made of: a callee formed in copied for each call of
         * it past the first (`sited`). The blocks' starts are keys from here on: a guest
         * address only through `guestOf`. */
        const region = planned?.sited ?? sited(formed);
        this.sited = region;
        this.options = { entryTop, checked, precision, floats, frameFallback, ownWindows };
        /** Each block tests its own windows: none is taken from the block before. */
        this.ownWindows = ownWindows;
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
        this.recordFields = recordFieldsOf(context.layout);
        /** Their locals (`isRecordField`). */
        this.recordLocals = new LocalSet(this.recordFields.map(field=>field.local));
        /** What the function of the region's copies takes of this one's planning. */
        this.planned = planned;
        /** This function's index, handed out before its copies are written (`emitCopies`). */
        this.selfIndex = -1;
        /** The region's own function, in the function of its copies (`rejoinAt`). */
        this.rejoin = rejoin;
        /** `shapeCut`, once asked. @type {Set<number> | undefined} */
        this.shapeCutBlocks = undefined;
        /** In the function of the copies, by address: the loop heads it goes back to, by the
         * label the region's own function enters each with (`rejoinAt`).
         * @type {Map<number, number>} */
        this.rejoins = new Map();
        /** By ret block: the return addresses it jumps to rather than leaves by. */
        this.returns = planned?.returns ?? inlineReturns(region);
        /** A call out of this region is a wasm call it goes on after: no MMX state
         * to carry across one (the x87 stack goes through the state block). */
        this.callReturn = context.callReturn === true
            && !regionHasMmx(region, context.leaveOut ?? new Set());
        /** Whether the block's call returned here and went on. */
        this.returned = false;
        /** Whether a `ret` returns to a waiting call through the shared epilogue. */
        this.returnsToCall = false;
        /** The emitting order and its loops, in a structured region (`planStructure`). */
        this.structure = planned !== null ? planned.structure
            : planStructure(region, this.returns, this.callReturn);
        // A structured region's blocks in the order they are emitted, which
        // is their labels' order too.
        this.region = planned?.region ?? (this.structure.order.every((at, k)=>at === k)
            ? region : { ...region, blocks: this.structure.order.map(at=>region.blocks[at]) });
        /** The planning of the region's x87 (`analyseX87`). */
        this.x87Plan = planned !== null ? planned.x87
            : analyseX87(this.region, context.leaveOut, entryTop, checked, this.callReturn);
        // Room for what a region's code comes to, a good sixteen bytes of wasm
        // for each of its bytes, rather than doubling up to it.
        this.b = new Body(Math.min(1 << 16, 2 ** Math.ceil(Math.log2(Math.max(64,
            (region.bytes ?? 0) * 16)))));
        /**
         * A space past 4 GiB (`Body.space`): the local holding an access's whole
         * address, made at its first use, its frame table's mask, and whether the
         * code made now takes only addresses below 4 GiB. Null in 4 GiB.
         */
        const emitter = this;
        this.space = this.layout.space === undefined ? null : {
            get whole(){
                return emitter.lazyLocal(ValType.i64, 'whole');
            },
            // An entry's byte offset: 4 bytes, a memory64's 8.
            frameMask: (this.layout.space / 0x10000 - 1) * (this.layout.entryBytes ?? 4),
            low: false,
        };
        this.b.space = this.space;
        /**
         * The frame table every access goes through (`Body.frames`,
         * `roadmap/mmu.md`): where it lies, and the locals an access's address
         * and a store's value are held in while it is looked up.
         */
        /** @param {number} type @param {number} [second] */
        const scratch = (type, second = 0)=>emitter.lazyLocal(type, second ? 'second' : 'scratch');
        // Null where the module is flat (`ModuleContext.flat`): each access site's own way.
        this.frames = context.flat === true ? null : { at: mmuAt(this.layout),
            base: this.layout.ramBase,
            address: ()=>emitter.lazyLocal(ValType.i32, 'address'),
            scratch,
            armed: -1 };
        this.b.frames = this.frames;
        this.b.range = this.width.range ?? -1;
        /** A memory64's (`Body.memory64`): a store's values held in the frames' scratch. */
        this.memory64 = memory64Of(this.layout, scratch);
        this.b.memory64 = this.memory64;
        /** Each access group's frame delta local (`frameDelta`). @type {Map<object, number>} */
        this.frameDeltas = new Map();
        /** The stack's delta local (`stackDelta`), -1 until made. */
        this.stackDeltaLocal = -1;
        this.usesStackDelta = false;
        /** The next access is through esp (`armStack`). */
        this.stackNext = false;
        /** The next access's address where the code fixes it, else -1 (`armFixed`). */
        this.fixedNext = -1;
        /** By frame, the delta local of a frame the code addresses fixed (`fixedFrameDelta`). @type {Map<number, number>} */
        this.fixedFrames = new Map();
        /** By frame, the pages its fixed accesses reach (`fixedFrameMiss`). @type {Map<number, Set<number>>} */
        this.fixedPages = new Map();
        /** Locals made at their first use, by use and type (`lazyLocal`). @type {Map<string, number>} */
        this.lazyLocals = new Map();
        /** @type {Map<number, number>} */
        this.labels = blockIndex(this.region.blocks);
        /** `successorsOf`, once asked. @type {number[][] | null} */
        this.successors = null;
        /** By block, `jumpsOf` it, once asked (`jumpsAt`). @type {(readonly number[])[]} */
        this.jumps = [];
        this.hasFixedOperands = this.frames !== null && !(frameFallback & 2)
            && region.blocks.some(block=>block.instructions.some(hasFixedOperand));
        this.stackLowOffset = 0;
        this.stackHighOffset = 0;
        /** Blocks the stack's window is proven again at (`boundedStack`). @type {Set<number>} */
        this.stackProofs = new Set();
        /** By block, `stackWindow` of it, once asked. @type {ReturnType<typeof stackWindow>[]} */
        this.stackWindows = [];
        /**
         * By block, whether a proof reached it, and esp's offset from the first that did
         * (`stackOffsets`). That offset suffices at dispatch because the window covers
         * every continuation from every proof.
         */
        /** @type {Int32Array<ArrayBufferLike>} */
        this.stackReached = new Int32Array(0);
        /** @type {Int32Array<ArrayBufferLike>} */
        this.stackOffsetOf = new Int32Array(0);
        if (this.frames !== null && !this.stackRebased)
        {
            this.stackRebased = !this.boundedStack();
        }
        if (this.stackRebased && context.looseStacks === true)
        {
            this.context = { ...context, looseStacks: false };
        }
        /** By block start, its index in the region as formed, for a diagnostic build's marks. */
        this.formedIndex = import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.markBlocks
            ? new Map(region.blocks.map(block=>[block.start,
                formed.blocks.findIndex(one=>one.start === guestOf(block.start))])) : null;
        /** @type {number[]} the open controls' ids (`controlId`), innermost last */
        this.controls = [];
        /** By place in `controls`, what `OPEN_AT` and `OPEN_BY` held for its id before it.
         * @type {number[]} */
        this.below = [];
        /** @type {number[]} */
        this.belowBy = [];
        this.serial = ++serials;
        /** Where in `controls` the outermost open guard is (`openGuard`), -1 for none. */
        this.guardAt = -1;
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
        this.ends = [];
        /** The guess for this block's start once worked out (`blockHint`).
         * @type {{ kind: number, width: number } | null | undefined} */
        this.hint = undefined;
        /** @type {Map<string, number>} */
        this.unsupported = new Map();
        /**
         * Why each left-out instruction was left out and the shape of the
         * block it sat in: `opcode (reason; entry kinds; entry x87)`. What
         * `unsupported` counts by opcode, split by cause, for the diagnostics.
         * @type {Map<string, number>}
         */
        this.refusals = new Map();
        /** @type {Map<string, number>} */
        this.relaxedReads = new Map();
        /** The x87 emitter's reason for the current instruction being left out.
         * @type {string | null} */
        this.x87RefusalReason = null;
        /**
         * Blocks that leave before retiring anything (nothing decoded, or
         * the first instruction left out): no entry is made for them, since
         * a transfer into one would come straight back to the same address.
         * @type {Set<number>}
         */
        this.leaving = new Set();
        this.blockIndex = 0;
        /**
         * By block, the locals its code writes, every copy of it in this function
         * together: what a path through it leaves out of step with the state block.
         * @type {(LocalSet | undefined)[]}
         */
        this.blockWrites = [];
        /**
         * By block, the guest call it ends with as a wasm call (`callAndReturn`):
         * the locals the block wrote before the call, and whether the call may go
         * on past the target without the transfer -- a function that does nothing,
         * returned from in place -- carrying them on unstored.
         * @type {Map<number, CallSite>}
         */
        this.callSites = new Map();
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
        /** Every call site's record, each copy of a block its own. @type {CallSite[]} */
        this.sites = [];
        /** The ways out and the other stores `planPaths` decides. @type {StorePoint[]} */
        this.points = [];
        /** The code being emitted, as `planPaths` follows it. @type {Segment | null} */
        this.segment = null;
        /** By block, what its code reads before writing it. @type {(LocalSet | undefined)[]} */
        this.blockExposed = [];
        /** By block, what every copy of it writes before its first way to another
         * block. @type {(LocalSet | undefined)[]} */
        this.blockKill = [];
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
         * @type {import('./memory.js').Planned | null}
         */
        this.memPlan = null;
        // Only one block emits at a time. A repeated turn must prove its uses anew.
        this.sources = planned?.sources
            ?? describeAccesses(this.region.blocks, this.width.bits === 64);
        this.accessUsed = u8Table(this.sources.longest);
        /**
         * The region's access groups (`planRegion`), once `emit` has planned them.
         * @type {import('./memory.js').RegionPlan | null}
         */
        this.memoryPlan = null;
        /**
         * By block, the local that says its entry test passed for what the
         * registers it tests from hold now (`planTestedOnce`).
         * @type {Map<number, number>}
         */
        this.testedOnce = new Map();
        /** Whether the block's port write called the host from here and went on. */
        this.trapped = false;
        /** Blocks emitted as loops onto themselves. */
        this.loops = 0;
        /** Calls of the flag helper emitted. */
        this.folds = 0;
        /** The flags live at each block's end (`liveFlagsOut`), which the dead-flag pass
         * takes and which decides a fused compare. @type {number[]} */
        this.flagsOut = [];
        /** The flags live at each block's start, what a way out to it hands on. @type {number[]} */
        this.flagsIn = [];
        /** The flags live after each instruction of the block being emitted, and 1 where
         * its own written flags are (`deadFlagPass`): tables of the translation, taken for
         * the longest block once. @type {Int32Array<ArrayBufferLike>} */
        this.flagsAfterEach = new Int32Array(0);
        /** @type {Int32Array<ArrayBufferLike>} */
        this.liveEach = new Int32Array(0);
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
        /** By block, the blocks whose way on goes there, in order, once a guess needs them.
         * @type {number[][] | null} */
        this.flowsInto = null;
        /** Each loop head's last block (`planStructure`). @type {Map<number, number>} */
        this.loopEnds = this.structure.loops;
        /**
         * The blocks inside a loop other than a loop's head, in order, each
         * emitted twice: in its loop, and as a copy in a function of the
         * copies that the runtime enters it by (`emitCopies`).
         * @type {number[]}
         */
        this.copies = [];
        /** The heads of the loops that hold loops, whose head takes an entry into one. @type {Set<number>} */
        this.entered = new Set();
        for (const [lo, hi] of this.loopEnds)
        {
            for (let at = lo + 1; at <= hi; at++)
            {
                if (this.loopEnds.has(at))
                {
                    this.entered.add(lo);
                }
                else
                {
                    this.copies.push(at);
                }
            }
        }
        this.copies = [...new Set(this.copies)].sort((a, b)=>a - b);
        /** Every block inside a loop but a loop's head, copied or not. */
        this.interior = new Set(this.copies);
        /** Those with no entry, the region emitted without copies. @type {number[]} */
        this.closed = [];
        // A predicted call's return inside a loop comes back from outside
        // whenever the call goes elsewhere: such a region has its copies from
        // the start.
        const reentered = new Set(this.structure.reentered
            .map(at=>this.region.blocks.indexOf(region.blocks[at])));
        if (copied !== undefined)
        {
            this.copies = copied;
        }
        else if (!copies)
        {
            // Copies of the blocks a way in from outside reaches before a loop's
            // head, and only those: from a copy every other one is past a head,
            // which the region's function is entered at. The rest have no entry.
            // The region's entry is a way in from outside too, wherever its loops put it.
            const kept = this.reachedInLoops([...reentered,
                this.region.blocks.findIndex(block=>block.start === this.region.entry)]);
            this.closed = this.copies.filter(at=>!kept.has(at));
            this.copies = this.copies.filter(at=>kept.has(at));
        }
        /** Each copied block's place among the copies. @type {Map<number, number>} */
        this.copyIndex = new Map(this.copies.map((at, k)=>[at, k]));
        /** The function of the copies, once emitted (`emitCopies`). */
        this.copiesIndex = -1;
        /** Whether the block being emitted is a copy, and which. */
        this.copying = false;
        this.copyAt = -1;
        /** The block emitted before this one, whose record's kind a guess may take. */
        this.lastEmitted = -1;
        /** The ranges being emitted, innermost last (`emitRange`); `items` three numbers
         * an item: its first block, its last and its kind (`ITEM_LOOP`...).
         * @type {{ lo: number, hi: number, loop: boolean, items: number[] }[]} */
        this.ranges = [];
        /** The loop being emitted two turns a wasm turn, and which turn (`emitPairedRange`).
         * @type {{ lo: number, hi: number, turn: number } | null} */
        this.pairing = null;
        /** Whether the current block's remaining instructions are unreachable. */
        this.dead = false;
        /**
         * The block whose instructions are being emitted and their access
         * plan, which a run of pushes or pops looks along (`stackRun` in
         * integer.js).
         * @type {{ instructions: import('../decode/decoder.js').Instruction[],
         *     plan: Map<number, any> } | null}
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
         * Of `blockRetired`, the instructions of the block before that the block
         * charges for it (`planCarries`), until its first charge.
         */
        this.blockCarried = 0;
        const count = this.region.blocks.length;
        /** By block, the one block whose count it charges with its own (`planCarries`), -1
         * for none; what the way into it left uncharged (`carryInto`), -1 for nothing; the
         * ways into it emitted so far (`wayInto`). For the whole translation, as their
         * emitter is (`lastingI32Table`). */
        this.carries = lastingI32Table(count).fill(-1);
        this.owed = lastingI32Table(count).fill(-1);
        this.waysIn = lastingI32Table(count).fill(0);
        /** The block the way being made carries the count into (`carryInto`), or -1. */
        this.carrying = -1;
        /** Each block's marks made so far, in a build that marks them (`markBlock`).
         * @type {Map<number, number> | null} */
        this.marksMade = null;
        this.instructions = 0;
        // The vector registers the region touches, found by a scan, each given
        // a local: loaded in the prologue, and written back when written.
        /** @type {Map<number, number>} xmm index -> local */
        this.xmmLocals = new Map();
        /** @type {Map<number, number>} mm index -> local */
        this.mmLocals = new Map();
        /** @type {Set<number>} */
        this.xmmWritten = new Set();
        /**
         * The xmm registers whose low lane a scalar float form left in a local
         * of its own as well (`setLow` in simd.js), for the next scalar form
         * to read with no lane taken out of the vector: held within a block's
         * straight line, forgotten at any other write of the register.
         * @type {Map<number, { local: number, double: boolean }>}
         */
        this.lows = new Map();
        /** Those locals, one an xmm register and width. @type {Map<string, number>} */
        this.lowLocals = new Map();
        /**
         * The locals a fused float compare keeps its operands in while
         * instructions stand between it and its branch (`compareLocal`), by
         * operand and width. @type {Map<string, number>}
         */
        this.compareLocals = new Map();
        /** The i32 local a fused `bt` keeps its bit in (`fuseBitTest`), -1 until made. */
        this.bitLocal = -1;
        /**
         * The xmm registers whose low lane only their `lows` local holds yet,
         * the vector's own lane behind it: put back (`settleLows`) where the
         * vector is read, at the block's end and on every way out. 'zero': the
         * other lanes are zero too (a scalar load wrote the register).
         * @type {Map<number, 'replace' | 'zero'>}
         */
        this.pendingLows = new Map();
        /** @type {Set<number>} */
        this.mmWritten = new Set();
        /** The instruction being emitted. @type {import('../decode/decoder.js').Instruction} */
        this.current = region.blocks[0].instructions[0];
        /** A store was emitted for the current instruction: check `stale` after it. */
        this.staleCheck = false;
        /** The control depth at the start of the block being emitted. */
        this.blockDepth = 0;
        /** @type {number[]} */
        this.localTypes = [...this.width.locals];
        this.entryTop = entryTop;
        // A region that translates both classes keeps the eight registers as one
        // set with two views, so every register needs an mm local (the mantissa)
        // beside its x87 local (the value): an exchange or a write of either
        // class moves the other's, and a register only one class touches is
        // still written back in the form the other left it. Allocate all eight
        // mm locals there; elsewhere only the operands'.
        const mixed = context.features.simd && this.x87Plan !== null && this.x87Plan.hasMmx;
        if (context.features.simd)
        {
            this.localTypes.push(ValType.v128, ValType.v128, ValType.v128, ...this.width.upper);
            // The operands' registers, in one pass of index loops: this constructor runs
            // once a region, much of it before V8 optimizes it, and unoptimized a `for...of`
            // makes an iterator and a result for every element it steps over.
            /** @type {number[]} */
            const mms = [];
            for (let k = 0; k < region.blocks.length; k++)
            {
                const { instructions } = region.blocks[k];
                for (let i = 0; i < instructions.length; i++)
                {
                    const { operands } = instructions[i];
                    for (let o = 0; o < operands.length; o++)
                    {
                        const { kind, reg } = operands[o];
                        if (kind === 'xmm' && !this.xmmLocals.has(/** @type {number} */ (reg)))
                        {
                            this.xmmLocals.set(/** @type {number} */ (reg),
                                this.localTypes.length + STATE_PARAMS);
                            this.localTypes.push(ValType.v128);
                        }
                        else if (kind === 'mm' && !mixed)
                        {
                            mms.push(/** @type {number} */ (reg));
                        }
                    }
                }
            }
            // The mm locals after every xmm one.
            for (let p = 0; p < (mixed ? 8 : 0); p++)
            {
                this.mmLocals.set(p, this.localTypes.length + STATE_PARAMS);
                this.localTypes.push(ValType.i64);
            }
            for (const reg of mms)
            {
                if (!this.mmLocals.has(reg))
                {
                    this.mmLocals.set(reg, this.localTypes.length + STATE_PARAMS);
                    this.localTypes.push(ValType.i64);
                }
            }
        }
        /** The x87 emission state: the tracker's states per block and the locals. */
        this.x87 = prepareX87(this, entryTop, checked, this.x87Plan);
        /**
         * Where the registers' loads and stores go, filled once the body is
         * written and the locals it uses are known (`fillDeferred`): the
         * integer registers, the x87 ones, or both. `regs`: every register the
         * body names (`all`), only the ones the parameters do not carry
         * (`uncarried`), or none. `site`: a guest call's stores, which leave out
         * what the state block already holds (`fillDeferred`). `record`: the flag
         * record's fields and the flags word too. Under `planPaths`
         * also the blocks a way out's stores are entered by and those stores; a
         * `point`'s stores are what it decides, and `chained` ones leave out what
         * the kinds stored. A way out's code and branch (`exit`, `depth` its branch
         * to `$out`, `code` its kind where it is a constant, `emptied` whether it
         * hands on an empty record), which ways out of one code share as a tail
         * where that is shorter (`exitTails`), and the blocks the tails and the
         * kinds are entered by (`open`) and their code (`kinds`). And a read's
         * taking of a record left in the state block (`record`, `recordHere`).
         * @type {{ at: number,
         *     kind: 'load' | 'store' | 'exit' | 'open' | 'kinds' | 'record' | 'frames'
         *         | 'fixedCheck' | 'stackCheck',
         *     regs: 'all' | 'uncarried' | 'none', x87: boolean, site?: CallSite,
         *     record?: true, depth?: number, point?: StorePoint, code?: number,
         *     emptied?: boolean, tail?: number,
         *     chained?: boolean, window?: 'exact' | 'entry', stackAt?: number }[]}
         */
        this.deferred = [];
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
            this.settleLows([index], this.controls.length === this.blockDepth);
        }
        if (write)
        {
            this.xmmWritten.add(index);
            this.lows.delete(index);
        }
        return /** @type {number} */ (this.xmmLocals.get(index));
    }

    /**
     * Puts the owed low lanes (`pendingLows`) of these registers back into
     * their vectors, here; `clear`: where every later way through has them
     * (the block's straight line), so they are no longer owed. Null: all of them.
     *
     * @param {Iterable<number> | null} indices @param {boolean} clear
     */
    settleLows(indices, clear){
        if (this.pendingLows.size === 0)
        {
            return;
        }
        const { b } = this;
        for (const index of [...indices ?? this.pendingLows.keys()])
        {
            const how = this.pendingLows.get(index);
            const low = this.lows.get(index);
            if (how === undefined || low === undefined)
            {
                continue;
            }
            const vector = /** @type {number} */ (this.xmmLocals.get(index));
            if (how === 'zero')
            {
                b.v128const(new Array(16).fill(0));
            }
            else
            {
                b.localGet(vector);
            }
            // f64x2.replace_lane / f32x4.replace_lane
            b.localGet(low.local).op(0xfd, [low.double ? 0x22 : 0x20, 0]).localSet(vector);
            if (clear)
            {
                this.pendingLows.delete(index);
            }
        }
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
     * @param {number} type @param {'whole' | 'scratch' | 'second' | 'address' | 'to' | 'from'
     *     | 'runAt' | 'runEnd' | 'runDelta' | 'stackLimit' | 'stackMissed' | 'frameEntry'
     *     | 'fixedBits' | 'frameMiss' | 'frameCode' | 'pageLow' | 'pageHigh' | 'openPage'
     *     | 'pagesShut'} use
     */
    lazyLocal(type, use){
        const key = `${use}${type}`;
        let local = this.lazyLocals.get(key);
        if (local === undefined)
        {
            local = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(type);
            this.lazyLocals.set(key, local);
        }
        return local;
    }

    /**
     * The local the delta of frame `frame` is kept in, for accesses whose address
     * the code fixes (`armFixed`): loaded where the registers are (`loadState`).
     *
     * @param {number} frame @param {number[]} pages  the pages the access reaches
     */
    fixedFrameDelta(frame, pages){
        const reached = this.fixedPages.get(frame) ?? new Set();
        pages.forEach(page=>reached.add(page));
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
        if (this.stackRebased)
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
            b.i32const(3).op(I32.shl).load('i64', { offset: /** @type {any} */ (this.frames).at })
                .i64const(BigInt(~FRAME_ENTRY_BITS)).op(I64.and).localSet(this.stackDelta());
            return;
        }
        b.i32const(2).op(I32.shl)
            .load('i32', { offset: /** @type {any} */ (this.frames).at })
            .i32const(~FRAME_ENTRY_BITS).op(I32.and).localSet(this.stackDelta());
    }

    /**
     * The local a group's frame delta is kept in from its check to its accesses
     * (`emitGroupChecks`, `planned` in `memory.js`).
     *
     * @param {object} group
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
        const key = `${index}${double ? 'd' : 's'}`;
        let local = this.lowLocals.get(key);
        if (local === undefined)
        {
            local = this.localTypes.length + STATE_PARAMS;
            this.localTypes.push(double ? ValType.f64 : ValType.f32);
            this.lowLocals.set(key, local);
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
            this.mmWritten.add(index);
        }
        return /** @type {number} */ (this.mmLocals.get(index));
    }

    mmxTouchedLocal(){
        return Local.mmxTouched;
    }

    /** One of the three v128 scratch locals. @param {number} which */
    vecTempLocal(which){
        return Local.vec + which;
    }

    /** The flag locals, in the shape the formulas take. */
    get flagLocals(){
        return {
            kind: Local.kind, res: Local.res, op1: Local.op1, op2: Local.op2, cin: Local.cin,
            flags: Local.flags, ...this.width.bits === 64 ? { wide: true } : {},
        };
    }

    /** @returns {Translation} */
    emit(){
        const { b } = this;
        const blocks = this.region.blocks;
        const { planned } = this;
        const flagsOut = planned?.flagsOut
            ?? liveFlagsOut(blocks, this.labels, this.context.precise === true);
        // A block the x87 plan cuts runs nothing to take windows for.
        const memoryPlan = planned !== null ? planned.memoryPlan
            : planRegion(blocks, { entry: this.region.entry, sources: this.sources,
                heads: new Set([...this.loopEnds.keys(), ...this.x87.cut]),
                returns: this.returns, masked: readsWrapped(this.context),
                long: this.width.bits === 64, reach: !this.ownWindows,
                frames: this.frames !== null, codeBase: this.layout.codeBase ?? 0 });
        this.flagsIn = blocks.map((block, i)=>block.instructions.reduceRight((live, instruction)=>
            liveBefore(instruction, live, this.context.precise === true), flagsOut[i]));
        if (this.copies.length > 0 && !this.copyFunction)
        {
            // The copies go back to their loops' heads by a call of this
            // function (`rejoinAt`), whose index they need before it is written.
            if (this.context.hash && this.context.features.tailCalls)
            {
                this.selfIndex = this.context.m.reserveFunction(this.context.regionType);
            }
            this.emitCopies(flagsOut, memoryPlan);
        }
        this.prologue();
        // Long mode's `ret` back to the call waiting for it leaves through the epilogue
        // every other exit shares (`returnToCaller`): inline at every `ret`, its stores
        // cost a hot loop its registers (vm-x64 2.2x slower). 32-bit code keeps them
        // inline: through the shared one, switch-x87 ran 7-11 % slower on the stand.
        this.returnsToCall = this.context.callReturn === true && this.width.bits === 64
            && blocks.some(block=>block.instructions.at(-1)?.op === 'ret');
        this.deferred.push({ at: b.length, kind: 'open', regs: 'none', x87: false });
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
        this.openLoop('dispatch');
        this.flowsInto = null;
        this.flagsOut = flagsOut;
        this.memoryPlan = memoryPlan;
        if (memoryPlan !== null && !this.copyFunction)
        {
            this.planTestedOnce(memoryPlan);
        }
        if (!this.copyFunction)
        {
            this.planCarries();
        }
        this.ranges = [];
        this.emitRange(0, blocks.length - 1, false);
        // Falling out of the last block cannot happen: every block ends with
        // explicit control. If it did, the dispatch would loop on the same
        // label forever, so leave instead.
        b.unreachable();
        this.close(); // dispatch
        this.close(); // emptied
        this.clearRecord();
        this.close(); // out
        this.deferred.push({ at: b.length, kind: 'kinds', regs: 'none', x87: false });
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.markBlocks)
        {
            this.markBlock(BLOCK_MARK_END);
        }
        this.epilogue();
        this.fillDeferred();
        const functionIndex = this.context.m.function(
            this.context.regionType, this.localTypes, this.b,
            { hints: this.b.hints, ...this.selfIndex >= 0 ? { at: this.selfIndex } : {} });
        return {
            functionIndex, copiesIndex: this.copiesIndex,
            // A callee's copy has no entry: its blocks are no labels of the region's.
            labels: new Map([...this.labels].filter(([start])=>start < SITE)
                .map(([start, at])=>[start, this.entryLabel(at)])),
            unsupported: this.unsupported, refusals: this.refusals, relaxedReads: this.relaxedReads,
            instructions: this.instructions,
            cut: new Set([...this.x87.cut, ...this.unknownBlocks(), ...this.leaving,
                ...this.shapedBlocks(), ...this.closed].map(at=>this.entryLabel(at))),
            closed: new Set(this.closed.map(at=>this.region.blocks[at].start)
                .filter(start=>start < SITE)),
            entryTop: this.entryTop, loops: this.loops, x87Guards: this.x87.guards,
            x87RelaxedReads: this.x87.relaxedReads, fusedCompares: this.fusedCompares,
            folds: this.folds, stackProofs: this.stackRebased ? -1 : this.stackProofs.size,
        };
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
        this.below.push(OPEN_AT[id]);
        this.belowBy.push(OPEN_BY[id]);
        OPEN_AT[id] = this.controls.length;
        OPEN_BY[id] = this.serial;
        this.controls.push(id);
    }

    /** @param {string} name @param {number} type */
    open(name, type){
        this.push(name);
        this.b.block(type);
    }

    /** @param {string} name */
    openLoop(name){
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
        const id = this.controls.pop();
        if (id !== undefined)
        {
            OPEN_AT[id] = /** @type {number} */ (this.below.pop());
            OPEN_BY[id] = /** @type {number} */ (this.belowBy.pop());
        }
        if (this.controls.length === this.guardAt)
        {
            this.guardAt = -1;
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
        // (`Tables.USED`). Read first, so a hot entry writes nothing.
        const used = offsetPast(usedAt(this.layout), usedSlot(this.region.entry));
        const { b } = this;
        b.loadAt('i32_8u', baseOf(b, used)).op(0x45 /* i32.eqz */).if(EMPTY);
        const at = baseOf(b, used);
        b.i32const(1).storeAt('i32_8', at).end();
        this.b.i32const(1).globalSet(this.context.entered);
        this.loadState(true);
        this.resetRun(true);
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
        this.deferred.push({ at: this.b.length, kind: 'stackCheck', regs: 'none', x87: false,
            window: 'exact' });
        this.openGuard('stackFrameMiss', EMPTY);
        this.exitAt(next, Exit.UNTRANSLATED, STACK_FRAME_MISS);
        this.close();
    }

    /** @param {number} [next] Guest PC when resuming inside the region. */
    checkFrameAssumptions(next){
        const { b } = this;
        const stack = this.frames !== null && !this.stackRebased
            && (this.stackLowOffset !== 0 || this.stackHighOffset !== 0);
        // Before the dispatch, the window of the block entered: of the label, or of
        // the block resumed at.
        const stackCheck = ()=>this.deferred.push({ at: b.length, kind: 'stackCheck',
            regs: 'none', x87: false, ...next === undefined
                ? { window: /** @type {const} */ ('entry') } : { stackAt: next } });
        const fixedCheck = ()=>this.deferred.push({ at: b.length, kind: 'fixedCheck',
            regs: 'none', x87: false });
        if (next === undefined && stack && this.hasFixedOperands)
        {
            // Both at the function's entry: one way out, its vector the first that
            // missed, so the block entered is looked up once.
            const vector = this.lazyLocal(ValType.i32, 'frameMiss');
            b.i32const(STACK_FRAME_MISS).i32const(FIXED_FRAME_MISS).i32const(0);
            fixedCheck();
            b.op(0x1b /* select */);
            stackCheck();
            b.op(0x1b /* select */).localTee(vector);
            this.openGuard('frameMiss', EMPTY);
            this.exitFrameEntry(vector);
            this.close();
            return;
        }
        /** @param {number} vector */
        const miss = vector=>{
            if (next === undefined)
            {
                this.exitFrameEntry(-1, vector);
            }
            else
            {
                this.exitAt(next, Exit.UNTRANSLATED, vector);
            }
        };
        if (stack)
        {
            stackCheck();
            this.openGuard('stackFrameMiss', EMPTY);
            miss(STACK_FRAME_MISS);
            this.close();
        }
        if (this.hasFixedOperands)
        {
            fixedCheck();
            this.openGuard('fixedFrameMiss', EMPTY);
            miss(FIXED_FRAME_MISS);
            this.close();
        }
    }

    /**
     * An assumption failed before dispatch. Preserve the PC of the block that
     * was actually entered, including a copied interior entry.
     * @param {number} local  the i32 local holding the vector, or -1 for `vector`
     * @param {number} [vector]
     */
    exitFrameEntry(local, vector = 0){
        const { b } = this;
        const blocks = this.region.blocks;
        const count = blocks.length;
        // By start, the labels entering there: one case each in a `br_table` on the
        // label, the region's entry the default. A compare and `if` a label was twice
        // the bytes, and this runs once a function, at most twice, on no hot path.
        /** @type {Map<number, number[]>} */
        const cases = new Map();
        for (let entry = 0; entry < count + this.copies.length; entry++)
        {
            const index = entry < count ? entry : this.copies[entry - count];
            const { start } = blocks[index];
            if (start !== this.region.entry)
            {
                // Copied entries follow the internal labels that skip entry checks.
                const label = entry < count ? entry : entry + count;
                const labels = cases.get(start);
                if (labels === undefined)
                {
                    cases.set(start, [label]);
                }
                else
                {
                    labels.push(label);
                }
            }
        }
        const starts = [...cases.keys()];
        const table = new Array(this.copies.length > 0 ? 2 * count + this.copies.length : count)
            .fill(starts.length);
        for (let k = 0; k < starts.length; k++)
        {
            const labels = /** @type {number[]} */ (cases.get(starts[k]));
            for (let n = 0; n < labels.length; n++)
            {
                table[labels[n]] = k;
            }
        }
        // Each start as its distance from the entry: two bytes where an address is four.
        const { entry } = this.region;
        const deltas = starts.map(start=>guestOf(start) - entry | 0);
        const byCase = new Body();
        byCase.block(ValType.i32);
        for (let k = 0; k <= starts.length; k++)
        {
            byCase.block(EMPTY);
        }
        byCase.localGet(Local.label).brTable(table, starts.length);
        deltas.forEach((delta, k)=>byCase.end().i32const(delta).br(starts.length - k));
        byCase.end().i32const(0).end();
        // A big region's distances four to an i64 by label, where each fits 16 bits: a case
        // of four labels, not one of each start.
        const packed = deltas.every(delta=>delta === (delta << 16) >> 16) ? new Body() : null;
        if (packed !== null)
        {
            // Each word as its two halves, two lanes each: a bigint made only for the
            // words kept, where each lane's shift and or made one.
            const words = Math.ceil(table.length / 4);
            const lows = i32Table(words);
            const highs = i32Table(words);
            for (let at = 0; at < table.length; at++)
            {
                const delta = (deltas[table[at]] ?? 0) & 0xffff;
                const lane = at & 3;
                if (lane < 2)
                {
                    lows[at >> 2] |= delta << 16 * lane;
                }
                else
                {
                    highs[at >> 2] |= delta << 16 * (lane - 2);
                }
            }
            /** The words other than zero, each once, in the order met. @type {number[]} */
            const kept = [];
            /** By word, its case: its place in `kept`, or `kept.length` for zero. */
            const caseOf = new Array(words);
            for (let w = 0; w < words; w++)
            {
                let k = 0;
                while (k < kept.length
                    && (lows[kept[k]] !== lows[w] || highs[kept[k]] !== highs[w]))
                {
                    k++;
                }
                if (lows[w] === 0 && highs[w] === 0)
                {
                    caseOf[w] = -1;
                    continue;
                }
                if (k === kept.length)
                {
                    kept.push(w);
                }
                caseOf[w] = k;
            }
            for (let w = 0; w < words; w++)
            {
                caseOf[w] = caseOf[w] < 0 ? kept.length : caseOf[w];
            }
            packed.block(ValType.i64);
            for (let k = 0; k <= kept.length; k++)
            {
                packed.block(EMPTY);
            }
            packed.localGet(Local.label).i32const(2).op(I32.shrU).brTable(caseOf, kept.length);
            for (let k = 0; k < kept.length; k++)
            {
                const word = BigInt.asIntN(64, BigInt(highs[kept[k]] >>> 0) << 32n
                    | BigInt(lows[kept[k]] >>> 0));
                packed.end().i64const(word).br(kept.length - k);
            }
            packed.end().i64const(0n).end();
            packed.localGet(Local.label).i32const(3).op(I32.and).i32const(4).op(I32.shl)
                .op(I64_EXTEND_U).op(I64_SHR_U).op(I64_WRAP).op(I32_EXTEND16_S);
        }
        const shorter = packed !== null && packed.length < byCase.length ? packed : byCase;
        b.touch(Local.label, 1);
        b.insert(b.length, shorter);
        byCase.release();
        packed?.release();
        b.i32const(entry).op(I32.add).localSet(Local.eip);
        this.charge();
        this.exitWithKind(Exit.UNTRANSLATED, vector, ARITH_FLAGS, local < 0 ? undefined : ()=>{
            b.localGet(local).i32const(8).op(I32.shl).i32const(Exit.UNTRANSLATED).op(I32.or);
        });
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
        this.deferred.push({ at: b.length, kind: 'load', regs: 'none', x87: false,
            record: true, site });
        this.pending = null;
        for (const [index, local] of this.xmmLocals)
        {
            atState(context, b).loadV128({ offset: layout.xmm + index * 16 }).localSet(local);
        }
        for (const [index, local] of this.mmLocals)
        {
            atState(context, b).loadAt('i64', layout.x87 + index * 16).localSet(local);
        }
        if (this.x87.active)
        {
            x87Prologue(this);
        }
        // The registers, after the x87 empty mask they are loaded under: on
        // entry the ones the parameters did not bring.
        this.deferred.push({ at: b.length, kind: 'load', regs: fromParams ? 'uncarried' : 'all',
            x87: true, site });
        if (this.frames !== null)
        {
            this.loadStackDelta();
            // The fixed addresses' frames, known once the body is written.
            this.deferred.push({ at: b.length, kind: 'frames', regs: 'none', x87: false });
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
                .store('i32', { offset: /** @type {number} */ (this.layout.origin) });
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
            if (this.returnsToCall)
            {
                // A `ret` back to its call (`returnToCaller`): what the parameters
                // carry, the budget left beside the calls waiting, and back to it.
                const { b, layout } = this;
                b.localGet(Local.t0).i32const(Exit.RETURNED).op(I32.eq);
                this.openIf('returned');
                this.deferred.push({ at: b.length, kind: 'store', regs: 'all', x87: false,
                    record: true, chained: true });
                atState(this.context, b).localGet(Local.budget)
                    .storeAt('i32', layout.regs + CallStack.BUDGET);
                b.i32const(Exit.RETURNED).return();
                this.close();
            }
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
     * @param {boolean} [chained] @param {StorePoint} [point]
     */
    storeCarriedState(chained = false, point = undefined){
        const { b, layout, context } = this;
        // The record goes as it is: the helper at every exit would be a
        // fifth of a call-heavy loop, and the next region mostly writes the
        // flags before it reads them. Whoever reads the word folds it.
        this.deferred.push({ at: b.length, kind: 'store', regs: 'all', x87: false,
            record: true, chained, ...point === undefined ? {} : { point } });
        storeIp(context, b, ()=>b.localGet(Local.eip));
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
            .store('i32', { offset: /** @type {number} */ (this.layout.origin) });
        b.i32const(0).localSet(Local.budget);
    }

    /** The budget the run started with, which the state block keeps. */
    pushOrigin(){
        atState(this.context, this.b)
            .load('i32', { offset: /** @type {number} */ (this.layout.origin) });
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
        this.deferred.push({ at: b.length, kind: 'store', regs: 'uncarried', x87: false, site,
            record: true, chained });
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
        this.deferred.push({ at: this.b.length, kind: 'record', regs: 'none', x87: false });
    }

    /**
     * A `ret` back to a call that made this run a wasm call (`callReturn`):
     * the registers, the record, the flags word and the vector registers
     * written into the state block, the count left alone, what is left of the
     * budget beside the calls waiting (`CallStack.BUDGET`), and the function
     * returning `RETURNED`.
     */
    returnToCaller(){
        this.charge();
        if (this.x87.active)
        {
            // As at any exit: the registers back in their own locals and the
            // top and the mask the plain forms keep in locals written.
            x87Normalise(this);
        }
        if (this.returnsToCall)
        {
            // A way out like any other, its code `RETURNED` (`epilogue`).
            this.b.i32const(Exit.RETURNED).localSet(Local.t0);
            this.b.br(this.depthOf('out'));
            return;
        }
        this.returnedEpilogue();
    }

    /** What a 32-bit `returnToCaller` leaves through, its stores its own. */
    returnedEpilogue(){
        const { b, layout } = this;
        this.storeMemoryState();
        // Under `planPaths`, of what the parameters do not carry, what a way
        // here wrote since the state block last held it.
        this.deferred.push({ at: b.length, kind: 'store', regs: 'all', x87: false,
            record: true, point: this.pathStores ? this.notePoint('ret') : undefined });
        atState(this.context, b).localGet(Local.budget)
            .storeAt('i32', layout.regs + CallStack.BUDGET);
        b.i32const(Exit.RETURNED).return();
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
        this.deferred.push({ at: b.length, kind: 'store', regs: 'none', x87: true, site });
        for (const index of site === undefined ? this.xmmWritten : [])
        {
            atState(this.context, b).localGet(this.xmmLocal(index))
                .storeV128({ offset: layout.xmm + index * 16 });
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
            x87DropExact(this, ()=>this.b.localGet(Local.mmxTouched)
                .i32const(MMX_WRITTEN_SHIFT).op(I32.shrU));
        }
        for (const index of this.mmWritten)
        {
            // A register the region writes on another path than the one this run
            // took holds what it was given: its bytes go back as they came.
            atState(this.context, b).localGet(this.mmLocal(index))
                .storeAt('i64', layout.x87 + index * 16);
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
            b.localGet(Local.mmxTouched).i32const(MMX_TOP).op(I32.and);
            b.if(EMPTY);
            atState(this.context, b).i32const(0).storeAt('i32_8', layout.x87Top);
            b.end();
            b.localGet(Local.mmxTouched).i32const(MMX_HELD).op(I32.and);
            b.if(EMPTY);
            atState(this.context, b).i32const(0).storeAt('i32_8', layout.x87Empty);
            b.end();
        }
    }

    /**
     * The register loads and stores `loadState` and `storeState` left a place
     * for, now that the whole body is written: a register the region never
     * names is neither loaded nor stored, and one it only reads is not
     * stored. A transfer between regions is a store and a load of the state
     * block, so what a region leaves alone costs it nothing there. A
     * register written is also loaded: a path that leaves before its write
     * stores the value it came in with. The same for the x87 registers
     * outside a region with MMX (whose two views need all eight).
     */
    fillDeferred(){
        const main = this.b;
        const { layout } = this;
        // The registers the parameters carry are not in the block between
        // regions: each is stored when the run leaves for the host, and a
        // reload (after a trap's handler) takes each back -- the next transfer
        // passes them whether the region names them or not. The others are.
        const { width } = this;
        const carried = width.carried;
        const kind64 = width.bits === 64 ? 'i64' : 'i32';
        const onEntry = this.pathStores || this.deferred.some(one=>one.site !== undefined)
            ? this.writtenOnEntry() : [];
        const kinds = this.pathStores ? this.planPaths(onEntry) : [];
        const tails = this.exitTails();
        /** The blocks between `$out` and the kinds', the tails' and the one past them. */
        const tailBlocks = tails.length > 0 ? tails.length + 1 : 0;
        // Every piece written into one body, the last place's first, each one's place and
        // span in it noted from the end of `places`, which is then by place.
        const b = this.b = new Body(1024);
        b.space = this.space;
        b.frames = this.frames;
        b.range = this.width.range ?? -1;
        b.memory64 = this.memory64;
        const places = new Array(this.deferred.length * 3);
        /**
         * Whether a store of `local` is due at a piece: of a `ret` back to its call what
         * its point stores; chained, what the state block does not hold between
         * regions; at a guest call what some way to it wrote; elsewhere all.
         * @param {number} local @param {LocalSet | undefined} stores
         * @param {boolean | undefined} chained @param {CallSite | undefined} site
         * @param {LocalSet | undefined} entered
         */
        const dueAt = (local, stores, chained, site, entered)=>(stores !== undefined
            ? stores.has(local) : chained === true ? !this.pathStored(local)
                : site === undefined || site.written.has(local) || entered?.has(local) === true);
        /** Whether a call's return reloads `local`. @param {number} local
         *  @param {CallSite | undefined} site */
        const reloadedAt = (local, site)=>site?.reloads === undefined || site.reloads.has(local);
        /** @param {number} k */
        const x87Used = k=>main.uses(this.x87.base + k);
        /** @param {number} k */
        const x87Written = k=>main.writes(this.x87.base + k);
        let placed = places.length;
        /** @param {number} at @param {number} start */
        const piece = (at, start)=>{
            places[--placed] = b.length;
            places[--placed] = start;
            places[--placed] = at;
        };
        for (let next = this.deferred.length - 1; next >= 0; next--)
        {
            const one = this.deferred[next];
            const { at, kind, regs, x87, site, record, point, chained } = one;
            const start = b.length;
            if (kind === 'exit')
            {
                const depth = /** @type {number} */ (one.depth);
                if (one.tail !== undefined)
                {
                    b.br(depth + one.tail);
                }
                else
                {
                    if (one.code !== undefined)
                    {
                        this.exitCode(one.code, one.emptied === true && this.pathStores);
                    }
                    const entry = point?.entry ?? 0;
                    b.br(point === undefined && one.emptied ? depth - 1
                        : entry === 0 ? depth : depth + tailBlocks + entry);
                }
                piece(at, start);
                continue;
            }
            if (kind === 'stackCheck')
            {
                const { window, stackAt } = one;
                if (!this.usesStackDelta || layout.stackLo === undefined
                    || layout.stackHi === undefined)
                {
                    b.i32const(this.usesStackDelta ? 1 : 0);
                }
                else
                {
                    // The window below esp and above it: at a proof the offsets as they are;
                    // at a block, less esp's offset there from its proof (`stackOffsetOf`);
                    // the span both ways where that is not known. The thread's stack is one
                    // run, readable, of one delta (decisions B13): its bounds are all to check;
                    // a thread starts at its stack's top, where only its own window fits.
                    const span = this.stackHighOffset - this.stackLowOffset;
                    /** @param {number | undefined} address @returns {[number, number]} */
                    const windowAt = address=>{
                        const block = address === undefined ? undefined
                            : this.labels.get(address);
                        return block === undefined || this.stackReached[block] === 0
                            ? [span, span] : [this.stackOffsetOf[block] - this.stackLowOffset,
                                this.stackHighOffset - this.stackOffsetOf[block]];
                    };
                    /** The windows, and by window the labels the dispatch enters with it.
                     * @type {[number, number][]} */
                    const windows = [];
                    /** @type {number[][]} */
                    const labelsOf = [];
                    if (window === 'entry')
                    {
                        const blocks = this.region.blocks;
                        const count = blocks.length;
                        for (let entry = 0; entry < count + this.copies.length; entry++)
                        {
                            const index = entry < count ? entry : this.copies[entry - count];
                            const label = entry < count ? entry : entry + count;
                            const own = /** @type {number} */ (
                                this.labels.get(blocks[index].start));
                            const offset = this.stackOffsetOf[own];
                            const known = this.stackReached[own] === 1;
                            const below = known ? offset - this.stackLowOffset : span;
                            const above = known ? this.stackHighOffset - offset : span;
                            let k = 0;
                            while (k < windows.length
                                && (windows[k][0] !== below || windows[k][1] !== above))
                            {
                                k++;
                            }
                            if (k === windows.length)
                            {
                                windows.push([below, above]);
                                labelsOf.push([]);
                            }
                            labelsOf[k].push(label);
                        }
                    }
                    else
                    {
                        windows.push(window === 'exact'
                            ? [-this.stackLowOffset, this.stackHighOffset] : windowAt(stackAt));
                    }
                    const esp32 = ()=>{
                        b.localGet(registerLocal(this, 4));
                        if (this.width.bits === 64)
                        {
                            b.op(I64.wrap);
                        }
                    };
                    /**
                     * Whether `[esp - below, esp + above)` leaves the stack's bounds.
                     * @param {number} below @param {number} above
                     */
                    const leaves = (below, above)=>{
                        // `limit` the room the window leaves, negative where none.
                        const limit = this.lazyLocal(ValType.i32, 'stackLimit');
                        atState(this.context, b).loadAt('i32', layout.stackHi);
                        atState(this.context, b).loadAt('i32', layout.stackLo)
                            .op(I32.sub).i32const(below + above).op(I32.sub).localTee(limit)
                            .i32const(0).op(I32.ltS);
                        esp32();
                        b.i32const(below).op(I32.sub);
                        atState(this.context, b).loadAt('i32', layout.stackLo)
                            .op(I32.sub).localGet(limit).op(I32.gtU).op(I32.or);
                    };
                    const bounds = ()=>{
                        if (windows.length === 1)
                        {
                            leaves(windows[0][0], windows[0][1]);
                            return;
                        }
                        // A switch on the label entered, each window its own case.
                        const missed = this.lazyLocal(ValType.i32, 'stackMissed');
                        const labels = labelsOf;
                        const depthOf = new Map(labels.flatMap((list, k)=>
                            list.map(label=>[label, k])));
                        const top = Math.max(...depthOf.keys());
                        b.block(EMPTY);
                        labels.forEach(()=>b.block(EMPTY));
                        b.localGet(Local.label).brTable(Array.from({ length: top + 1 },
                            (_, label)=>depthOf.get(label) ?? 0), 0);
                        windows.forEach(([below, above], k)=>{
                            b.end();
                            leaves(below, above);
                            b.localSet(missed).br(windows.length - 1 - k);
                        });
                        b.end();
                        b.localGet(missed);
                    };
                    const reach = Math.max(...windows.flat());
                    if (reach <= STACK_SLACK && layout.stackSafe !== undefined
                        && layout.stackRoom !== undefined)
                    {
                        // Within the slack: esp in the safe range is enough, one compare; out
                        // of it (a stack's ends, a small stack) the bounds decide.
                        esp32();
                        atState(this.context, b).loadAt('i32', layout.stackSafe)
                            .op(I32.sub);
                        atState(this.context, b).loadAt('i32', layout.stackRoom)
                            .op(I32.gtU);
                        b.if(ValType.i32);
                        bounds();
                        b.else().i32const(0).end();
                    }
                    else
                    {
                        bounds();
                    }
                    if (this.width.bits === 64)
                    {
                        // rsp past 4 GiB is no stack a delta of its low half holds.
                        b.localGet(registerLocal(this, 4)).i64const(32n).op(I64.shrU)
                            .op(I64.wrap).op(I32.or);
                    }
                }
                piece(at, start);
                continue;
            }
            if (kind === 'fixedCheck')
            {
                // Their entries' CHECK, kept when they were loaded (`frames`).
                if (this.fixedFrames.size > 0)
                {
                    b.localGet(this.lazyLocal(ValType.i32, 'fixedBits'));
                }
                else
                {
                    b.i32const(0);
                }
                piece(at, start);
                continue;
            }
            if (kind === 'frames')
            {
                // A page known open holds no longer than to here (`closedUnder`).
                const open = this.lazyLocals.get(`openPage${ValType.i32}`);
                if (open !== undefined)
                {
                    b.i32const(0).localSet(open);
                }
                // Each delta without the entry's bits; whether one may not be taken, gathered
                // for `fixedCheck`.
                const bits = this.lazyLocal(ValType.i32, 'fixedBits');
                b.i32const(0).localSet(bits);
                for (const [frame, local] of this.fixedFrames)
                {
                    if (this.layout.entryBytes === 8)
                    {
                        // A memory64's: the whole delta, its frame's high half added.
                        b.i32const(frame * 8).load('i64', { offset: /** @type {any} */ (this.frames).at })
                            .localSet(local);
                        fixedFrameMiss(this, local, this.fixedPages.get(frame) ?? []);
                        b.localGet(bits).op(I32.or).localSet(bits);
                        b.localGet(local).i64const(BigInt(~FRAME_ENTRY_BITS)).op(I64.and)
                            .i64const(BigInt(Math.floor(frame / 0x10000) * 2 ** 32)).op(I64.add)
                            .localSet(local);
                        continue;
                    }
                    b.i32const(frame * 4).load('i32', { offset: /** @type {any} */ (this.frames).at })
                        .localSet(local);
                    fixedFrameMiss(this, local, this.fixedPages.get(frame) ?? []);
                    b.localGet(bits).op(I32.or).localSet(bits);
                    b.localGet(local).i32const(~FRAME_ENTRY_BITS).op(I32.and).localSet(local);
                }
                piece(at, start);
                continue;
            }
            if (kind === 'record')
            {
                if (!this.recordMixed)
                {
                    b.localGet(Local.kind).i32const(RECORD_ABSENT).op(I32.eq);
                    b.unlikely();
                    b.if(EMPTY);
                    for (let f = 0; f < this.recordFields.length; f++)
                    {
                        const { local, offset, wide } = this.recordFields[f];
                        atState(this.context, b).load(wide ? 'i64' : 'i32',
                            { offset: this.flagRecord + offset }).localSet(local);
                    }
                    b.end();
                }
                piece(at, start);
                continue;
            }
            if (kind === 'open' || kind === 'kinds')
            {
                // Raw: the blocks open before `$out`, a tail's and one a kind of
                // way out but the first, and close after it: each kind's stores
                // after its block's end, then on to the tail.
                const last = kinds.length - 1;
                if (kind === 'open')
                {
                    for (let j = (last > 0 ? last + 1 : 0) + tailBlocks; j > 0; j--)
                    {
                        b.byte(0x02).byte(EMPTY);
                    }
                }
                else
                {
                    // `$out` past the tails; each tail's code, then on to its kind's
                    // stores (the first's: past the tails' blocks).
                    if (tails.length > 0)
                    {
                        b.br(tails.length);
                    }
                    tails.forEach(({ code, emptied, entry }, k)=>{
                        b.byte(0x0b);
                        this.exitCode(code, emptied);
                        if (k < tails.length - 1 || entry > 0)
                        {
                            b.br(tails.length - 1 - k + entry);
                        }
                    });
                    if (tails.length > 0)
                    {
                        b.byte(0x0b);
                    }
                    kinds.forEach((locals, j)=>{
                        if (j > 0)
                        {
                            b.byte(0x0b);
                        }
                        for (let k = 0; k < locals.length; k++)
                        {
                            this.storeLocal(b, locals[k]);
                        }
                        if (j < last)
                        {
                            b.br(last - j);
                        }
                    });
                    if (last > 0)
                    {
                        b.byte(0x0b);
                    }
                }
                piece(at, start);
                continue;
            }
            // At a guest call, what the state block holds already stays: only
            // what some way to the call wrote since it last held it is stored.
            // A `ret` back to its call the same (`planPaths`), and the epilogue's
            // stores leave out what its kinds stored.
            const entered = site === undefined ? undefined : onEntry[site.block];
            const stores = kind === 'store' && point?.kind === 'ret' ? point.stores : undefined;
            for (let r = 0; r < (regs === 'none' ? 0 : width.regs); r++)
            {
                const offset = layout.regs + r * width.slot;
                const local = width.regLocal[r];
                const always = carried.includes(r) && regs === 'all';
                if (regs === 'uncarried' && carried.includes(r))
                {
                    continue;
                }
                if (kind === 'load' && (always || main.uses(local)) && reloadedAt(local, site))
                {
                    atState(this.context, b).loadAt(kind64, offset).localSet(local);
                }
                if (kind === 'store' && (always || main.writes(local))
                    && dueAt(local, stores, chained, site, entered))
                {
                    atState(this.context, b).localGet(local).storeAt(kind64, offset);
                }
            }
            if (x87 && this.x87.active && !this.x87.hasMmx)
            {
                if (kind === 'load')
                {
                    x87LoadRegisters(this, x87Used);
                }
                else
                {
                    x87StoreRegisters(this, x87Written);
                }
            }
            if (kind === 'store' && site !== undefined && x87)
            {
                // `storeMemoryState`'s vector registers.
                for (const index of this.xmmWritten)
                {
                    const local = this.xmmLocal(index);
                    if (dueAt(local, stores, chained, site, entered))
                    {
                        atState(this.context, b).localGet(local)
                            .storeV128({ offset: layout.xmm + index * 16 });
                    }
                }
            }
            if (record !== undefined)
            {
                // The record's fields and the flags word as the registers: one the
                // body never writes is what the state block holds all along -- its
                // value on entry, or a callee's after a wasm call -- and one it never
                // names is not loaded (`uses` counts writes too: a path that leaves
                // before the write stores the value it came in with).
                if (kind === 'load' && this.absentRecord && !this.recordMixed)
                {
                    // Not loaded: marked as still in the block, where a read that
                    // needs it finds it (`recordHere`). Wherever any field would
                    // have been loaded - a read of it follows on some way - so
                    // the kind is never a stale one there.
                    let any = false;
                    const fields = record === true ? this.recordFields.length : 0;
                    for (let f = 0; f < fields; f++)
                    {
                        const { local } = this.recordFields[f];
                        any ||= main.uses(local) && reloadedAt(local, site);
                    }
                    if (any)
                    {
                        b.i32const(RECORD_ABSENT).localSet(Local.kind);
                    }
                }
                else if (kind === 'load')
                {
                    for (let f = 0; f < this.recordFields.length; f++)
                    {
                        const { local, offset, wide } = this.recordFields[f];
                        if (record === true && main.uses(local) && reloadedAt(local, site))
                        {
                            atState(this.context, b)
                                .loadAt(wide ? 'i64' : 'i32', this.flagRecord + offset)
                                .localSet(local);
                        }
                    }
                }
                if (kind === 'load')
                {
                    if (main.uses(Local.flags) && reloadedAt(Local.flags, site))
                    {
                        atState(this.context, b).loadAt('i32', layout.eflags)
                            .localSet(Local.flags);
                    }
                }
                else
                {
                    // Of a record the block's own code wrote on every way here,
                    // the fields that code wrote (`recordTakes`).
                    const must = stores === undefined ? site?.must : undefined;
                    const fields = record === true ? this.recordFields.length : 0;
                    for (let f = 0; f < fields; f++)
                    {
                        const { local, offset, wide } = this.recordFields[f];
                        if (main.writes(local) && dueAt(local, stores, chained, site, entered)
                            && (site === undefined
                                || this.recordTakes(must, site.written, local)))
                        {
                            atState(this.context, b).localGet(local)
                                .storeAt(wide ? 'i64' : 'i32', this.flagRecord + offset);
                        }
                    }
                    if (main.writes(Local.flags)
                        && dueAt(Local.flags, stores, chained, site, entered))
                    {
                        atState(this.context, b).localGet(Local.flags)
                            .storeAt('i32', layout.eflags);
                    }
                }
            }
            piece(at, start);
        }
        main.insertFrom(b, places);
        b.release();
        this.b = main;
    }

    /**
     * By block, the blocks of this function its jumps reach (`jumpsOf`), worked out
     * once: the store and live passes walk the same edges.
     *
     * @returns {number[][]}
     */
    successorsOf(){
        if (this.successors === null)
        {
            this.successors = this.region.blocks.map((block, s)=>{
                /** @type {number[]} */
                const reached = [];
                const items = this.jumpsAt(s);
                for (let q = 0; q < items.length; q++)
                {
                    const target = items[q];
                    const at = this.labels.get(target);
                    if (at !== undefined)
                    {
                        reached.push(at);
                    }
                }
                return reached;
            });
        }
        return this.successors;
    }

    /**
     * The stack's window over the region: each block's esp as an offset from a proof
     * (the region's entry, after an instruction that moved it anywhere, `checkStack`,
     * or a call's return), one offset from each proof that reaches the block. False
     * where a loop moves esp by a turn, or one proof brings it to a block at two offsets.
     */
    boundedStack(){
        // A block one proof reaches at two offsets is proven itself (`stackProofs`), and
        // the walk starts again; each round adds one, so it ends.
        for (;;)
        {
            const conflict = this.stackOffsets();
            if (conflict === null)
            {
                return true;
            }
            if (conflict < 0 || this.stackProofs.has(conflict))
            {
                return false;
            }
            this.stackProofs.add(conflict);
        }
    }

    /**
     * One walk of `boundedStack`: null where every block's esp is known, the start
     * of a block one proof brings at two offsets, or -1 where esp changes in a way no
     * proof follows. A block several proofs reach takes each one's offset: the window
     * every proof checks covers the block's accesses from each, so the join is no
     * proof of its own.
     */
    stackOffsets(){
        const blocks = this.region.blocks;
        const count = blocks.length;
        this.stackLowOffset = 0;
        this.stackHighOffset = 0;
        // By block, the first proof that reached it and esp's offset from it there.
        // Entry, a reset inside a block, a checked block start and a call return must
        // have disjoint identities (`from`), even for code near address 0.
        const reached = lastingI32Table(count);
        const fromOf = lastingI32Table(count);
        const offsetOf = lastingI32Table(count);
        reached.fill(0);
        this.stackReached = reached;
        this.stackOffsetOf = offsetOf;
        const entry = this.labels.get(this.region.entry) ?? -1;
        // A single proof is the common case. Allocate a second table only
        // at a join, and queue each (block, proof) at most once per walk.
        /** @type {Map<number, Map<number, number>> | undefined} */
        let extra;
        /** The walk's queue: block, proof and offset, three numbers each. @type {number[]} */
        const pending = [];
        if (!this.stackProofs.has(this.region.entry))
        {
            if (entry < 0)
            {
                return -1;
            }
            reached[entry] = 1;
            fromOf[entry] = -1;
            offsetOf[entry] = 0;
            pending.push(entry, -1, 0);
        }
        for (const start of this.stackProofs)
        {
            const at = this.labels.get(start);
            if (at === undefined)
            {
                return -1;
            }
            reached[at] = 1;
            fromOf[at] = count + at;
            offsetOf[at] = 0;
            pending.push(at, count + at, 0);
        }
        while (pending.length > 0)
        {
            const offsetIn = /** @type {number} */ (pending.pop());
            const fromIn = /** @type {number} */ (pending.pop());
            const at = /** @type {number} */ (pending.pop());
            const block = blocks[at];
            // Each round of `boundedStack` walks the blocks again; a block's window is its own.
            const segments = this.stackWindows[at] ??= stackWindow(block,
                this.width.bits === 64 ? 8 : 4, movesStackAnywhere);
            if (segments === null)
            {
                return -1;
            }
            for (let k = 0; k < segments.length; k++)
            {
                const base = k === 0 ? offsetIn : 0;
                this.stackLowOffset = Math.min(this.stackLowOffset, base + segments[k].low);
                this.stackHighOffset = Math.max(this.stackHighOffset, base + segments[k].high);
            }
            const last = segments.length - 1;
            const origin = last === 0 ? fromIn : at;
            const delta = last === 0 ? offsetIn + segments[0].delta : segments[last].delta;
            // A call returning to this region has already checked the callee's
            // final stack pointer in checkFrameAssumptions, including ret n.
            const returned = this.callReturn && callsOut(block, this.labels)
                ? block.exit.next : undefined;
            const list = this.jumpsAt(at);
            for (let m = 0; m < list.length; m++)
            {
                const target = list[m];
                const index = this.labels.get(target);
                if (index === undefined || this.stackProofs.has(target))
                {
                    // A proof's block takes esp as it comes.
                    continue;
                }
                const from = target === returned ? -2 - at : origin;
                const offset = target === returned ? 0 : delta;
                if (reached[index] === 0)
                {
                    reached[index] = 1;
                    fromOf[index] = from;
                    offsetOf[index] = offset;
                    pending.push(index, from, offset);
                    continue;
                }
                if (fromOf[index] === from)
                {
                    if (offsetOf[index] !== offset)
                    {
                        return target;
                    }
                    continue;
                }
                extra ??= new Map();
                let others = extra.get(target);
                if (!others)
                {
                    others = new Map();
                    extra.set(target, others);
                }
                const prior = others.get(from);
                if (prior === undefined)
                {
                    others.set(from, offset);
                    pending.push(index, from, offset);
                }
                else if (prior !== offset)
                {
                    return target;
                }
            }
        }
        return null;
    }

    /**
     * `jumpsOf` the block at `at`, worked out once: the passes over the function walk the
     * same edges, and each walk made the lists again.
     *
     * @param {number} at  of the block in the emitting order
     * @returns {readonly number[]}
     */
    jumpsAt(at){
        return this.jumps[at] ??= jumpsOf(this.region.blocks[at], this.returns, this.callReturn,
            this.labels);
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
     * @returns {number[][]}  the kinds' locals, all the region writes first
     */
    planPaths(onEntry){
        const main = this.b;
        const { width } = this;
        const stored = [...width.regLocal, ...this.recordFields.map(field=>field.local),
            Local.flags].filter(local=>this.pathStored(local) && main.writes(local));
        const carried = new LocalSet(width.carried.map(r=>width.regLocal[r]));
        // A set of `stored` (22 locals at most) as bits, bit k its k-th: a way out's need
        // is one number, where a list was made for each.
        const all = 2 ** stored.length - 1;
        /** @param {number} mask @returns {number[]} */
        const localsOf = mask=>{
            /** @type {number[]} */
            const locals = [];
            for (let k = 0; k < stored.length; k++)
            {
                if ((mask & 1 << k) !== 0)
                {
                    locals.push(stored[k]);
                }
            }
            return locals;
        };
        /** @param {StorePoint} point @returns {number} */
        const dirty = point=>{
            const { segment, must, written } = point;
            const entered = segment === null || segment.after !== null ? null
                : onEntry[segment.block];
            // A way out's fields are not narrowed to its block's own: the ways
            // out share a few sets of stores (`kinds`), and narrower sets
            // reshuffled which set each took - on a loop of calls formed in
            // (cork-bench vcall) V8 then moved seven registers at the back edge,
            // +3 % on x64 and +1.3 % on arm64, for stores no round of it runs.
            const mine = point.kind !== 'exit' && must.has(Local.kind);
            if (entered === null && !mine)
            {
                return all;
            }
            let due = 0;
            for (let k = 0; k < stored.length; k++)
            {
                const local = stored[k];
                if ((entered === null || written.has(local) || entered.has(local))
                    && (!mine || this.recordTakes(must, written, local)))
                {
                    due |= 1 << k;
                }
            }
            return due;
        };
        const exits = this.points.filter(point=>point.kind === 'exit');
        const needs = exits.map(dirty);
        // The sets most ways out need, besides all of them, by how many need each.
        /** @type {Map<number, { mask: number, ways: number }>} */
        const sets = new Map();
        for (let k = 0; k < needs.length; k++)
        {
            const need = needs[k];
            if (need === all)
            {
                // All of them: the first kind, whatever the rest.
                continue;
            }
            const set = sets.get(need) ?? { mask: need, ways: 0 };
            set.ways++;
            sets.set(need, set);
        }
        const masks = [all, ...[...sets.values()]
            .sort((one, other)=>other.ways - one.ways).slice(0, EXIT_KINDS - 1)
            .map(set=>set.mask)];
        const kinds = masks.map(mask=>(mask === all ? stored : localsOf(mask)));
        /** Each kind's locals with the carried ones, which every way out stores too: one
         * set for all the ways out of that kind. */
        const kindStores = kinds.map(locals=>{
            const stores = new LocalSet(locals);
            stores.addAll(carried);
            return stores;
        });
        for (let k = 0; k < exits.length; k++)
        {
            // The least of the kinds that stores all this way out needs (none needs a
            // carried one: `stored` has none).
            const need = needs[k];
            let entry = 0;
            for (let j = 1; j < kinds.length; j++)
            {
                if (kinds[j].length < kinds[entry].length && (need & ~masks[j]) === 0)
                {
                    entry = j;
                }
            }
            exits[k].entry = entry;
            exits[k].stores = kindStores[entry];
        }
        const { points, sites } = this;
        for (let k = 0; k < points.length; k++)
        {
            const point = points[k];
            if (point.kind === 'ret')
            {
                const stores = new LocalSet(localsOf(dirty(point)));
                stores.addAll(carried);
                point.stores = stores;
            }
            else if (point.kind !== 'exit')
            {
                point.stores = kindStores[0];
            }
        }
        // What the stores read, where the code before them did not write it.
        /** @param {Segment | null | undefined} segment @param {number} local
         *  @param {LocalSet} must */
        const read = (segment, local, must)=>{
            // A store of the record on a way that may not have written it:
            // its fields are loaded then, not left in the block.
            this.recordMixed ||= this.isRecordField(local) && !must.has(Local.kind);
            if (!must.has(local))
            {
                segment?.exposed.add(local);
            }
        };
        for (let k = 0; k < points.length; k++)
        {
            const point = points[k];
            const stores = /** @type {LocalSet} */ (point.stores);
            for (let local = stores.after(0); local >= 0; local = stores.after(local + 1))
            {
                read(point.segment, local, point.must);
            }
        }
        for (let k = 0; k < sites.length; k++)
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
                    read(site.segment, local, must);
                }
            }
        }
        // What is read before written from the start of each block on, the way a
        // call's return goes on into its block after the call, its reloads.
        const blocks = this.region.blocks;
        const next = this.successorsOf();
        /** @type {Map<number, CallSite[]>} */
        const sitesOf = new Map();
        for (let k = 0; k < sites.length; k++)
        {
            const site = sites[k];
            const here = sitesOf.get(site.block);
            if (here === undefined)
            {
                sitesOf.set(site.block, [site]);
            }
            else
            {
                here.push(site);
            }
        }
        const live = blocks.map(()=>new LocalSet());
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
                const calls = sitesOf.get(i);
                const after = this.labels.get(blocks[i].exit.next);
                for (let k = 0; k < (calls?.length ?? 0); k++)
                {
                    const site = /** @type {CallSite[]} */ (calls)[k];
                    const reloads = site.reloads ??= new LocalSet();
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
                if (calls === undefined)
                {
                    const ways = next[i];
                    for (let k = 0; k < ways.length; k++)
                    {
                        if (live[i].addAllBut(live[ways[k]], this.blockKill[i]))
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
            for (let n = 0; n < sites.length; n++)
            {
                const site = sites[n];
                site.reloads = new LocalSet([...width.regLocal,
                    ...this.recordFields.map(field=>field.local), Local.flags]);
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
            : local === Local.flags || this.recordFields.some(field=>field.local === local);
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
        const field = this.recordFields.find(one=>one.local === local);
        atState(this.context, b).localGet(local);
        if (r >= 0)
        {
            b.storeAt(width.bits === 64 ? 'i64' : 'i32', layout.regs + r * width.slot);
        }
        else if (field !== undefined)
        {
            b.storeAt(field.wide ? 'i64' : 'i32', this.flagRecord + field.offset);
        }
        else
        {
            b.storeAt('i32', layout.eflags);
        }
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
        const into = blocks.map(()=>new LocalSet());
        const ways = this.successorsOf();
        const work = blocks.map((_, i)=>i);
        /** By block, whether it is in `work`: a byte, not a set's entry made each time. */
        const queued = new Uint8Array(blocks.length).fill(1);
        while (work.length > 0)
        {
            const i = /** @type {number} */ (work.pop());
            queued[i] = 0;
            const written = this.blockWrites[i];
            if (written === undefined || this.callSites.has(i)
                || callsOut(blocks[i], this.labels))
            {
                continue;
            }
            const out = ways[i];
            for (let k = 0; k < out.length; k++)
            {
                const j = out[k];
                const grew = j !== i && into[j].addAll(into[i]);
                if ((into[j].addAll(written) || grew) && queued[j] === 0)
                {
                    queued[j] = 1;
                    work.push(j);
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
        x87DropExact(this, ()=>b.localGet(Local.x87Dirty).localGet(Local.mmxTouched)
            .i32const(MMX_WRITTEN_SHIFT).op(I32.shrU).op(I32.or));
        for (let p = 0; p < 8; p++)
        {
            const at = layout.x87 + p * 16;
            const mm = /** @type {number} */ (this.mmLocals.get(p));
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
        b.localGet(Local.eip);
        b.localGet(Local.budget);
        for (let local = Local.budget + 1; local < STATE_PARAMS; local++)
        {
            b.localGet(local);
        }
        b.returnCall(/** @type {number} */ (this.context.transfer));
        this.close();
    }

    /**
     * The blocks inside loops that a way in at `starts` reaches before it comes
     * to a loop's head or leaves the loops, `starts` among them where inside.
     *
     * @param {number[]} starts  by place in the emitting order
     * @returns {Set<number>}
     */
    reachedInLoops(starts){
        const index = this.labels;
        const seen = new Set();
        const work = starts.filter(at=>this.interior.has(at));
        while (work.length > 0)
        {
            const at = /** @type {number} */ (work.pop());
            if (seen.has(at))
            {
                continue;
            }
            seen.add(at);
            const list = this.jumpsAt(at);
            for (let k = 0; k < list.length; k++)
            {
                const target = list[k];
                const to = index.get(target);
                if (to !== undefined && this.interior.has(to))
                {
                    work.push(to);
                }
            }
        }
        return seen;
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
     * translated) went through the hash on every such turn.
     */
    rejoinAt(){
        const { b, rejoin } = this;
        for (const [address, label] of this.rejoins)
        {
            b.localGet(Local.eip).i32const(address).op(I32.eq);
            this.openIf('rejoin');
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
        this.pending = { kind: Kind.EAGER, width: 2 };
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
        this.flowsInto ??= flowsInto(blocks, this.labels);
        const from = this.flowsInto[index];
        this.hint = null;
        for (const i of from)
        {
            const end = this.ends[i];
            if (i < index && end && end.kind !== Kind.EAGER)
            {
                this.hint = end;
                return end;
            }
        }
        for (const i of from)
        {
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
        this.pushRead((kind, width)=>emitFlag(this.b, this.flagLocals, kind, width, flag));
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
            for (const operand of [Local.op1, Local.op2])
            {
                this.b.localGet(operand);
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
        this.pushRead((kind, width)=>emitCondition(this.b, this.flagLocals, kind, width, cc));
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
            && (this.flagsOut[this.blockIndex] & ARITH_FLAGS) === 0;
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
     * @param {(kind: number, width: number) => void} read
     */
    pushRead(read){
        const hint = this.pending === null ? this.blockHint() : null;
        if (hint !== null)
        {
            const { b } = this;
            b.localGet(Local.kind).i32const(hint.kind * 4 + hint.width).op(I32.eq);
            this.openIf('flagHint', ValType.i32);
            read(hint.kind, hint.width);
            b.else();
            this.recordHere();
            b.localGet(Local.kind).localGet(Local.res).localGet(Local.op1).localGet(Local.op2)
                .localGet(Local.cin).localGet(Local.flags);
            b.call(this.context.materialise);
            this.folds++;
            b.localSet(Local.flags);
            b.i32const(0).localSet(Local.kind);
            read(Kind.EAGER, 2);
            this.close();
            return;
        }
        if (this.pending === null)
        {
            this.materialise();
        }
        const { kind, width } = /** @type {{ kind: number, width: number }} */ (this.pending);
        read(kind, width);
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
        this.pending = { kind, width: widthCode(size) };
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
        /** @type {(from: number, low: number, high: number) => void} */
        const bits = (from, low, high)=>{
            if (!double)
            {
                b.localGet(from).op(I32_REINTERPRET_F32);
                if (wide)
                {
                    b.op(I64_EXTEND_U);
                }
                b.localSet(low);
            }
            else if (wide)
            {
                b.localGet(from).op(I64_REINTERPRET_F64).localSet(low);
            }
            else
            {
                b.localGet(from).op(I64_REINTERPRET_F64).op(I64.wrap).localSet(low);
                b.localGet(from).op(I64_REINTERPRET_F64).i64const(32n).op(I64_SHR_U).op(I64.wrap)
                    .localSet(high);
            }
        };
        bits(a, Local.op1, Local.res);
        bits(c, Local.op2, Local.cin);
        b.i32const(kindOf(Kind.FCMP, double ? 8 : 4)).localSet(Local.kind);
        this.pending = { kind: Kind.FCMP, width: double ? 3 : 2 };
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
            & (this.context.precise === true ? ARITH : ~this.current.flagsUndefined);
        if ((mask & ARITH) === ARITH || (left & this.flagsAfter) === 0)
        {
            // All six are written, or the ones not are not read: nothing of
            // the record survives to fold.
            this.b.i32const(0).localSet(Local.kind);
            this.pending = { kind: Kind.EAGER, width: 2 };
        }
        else
        {
            this.materialise();
        }
        this.b.localGet(Local.flags).i32const(~mask).op(I32.and).localSet(Local.flags);
    }

    /**
     * An empty record, the six flags taken as the word's: on a way out whose
     * next code writes them before it reads them, which then are no one's.
     */
    /**
     * The ways out of one constant code, one emptying of the record and one kind
     * of stores that share a tail: its code set once, after `$out`, and each
     * of them a branch there. Taken where that is shorter than each setting
     * it itself: ten bytes or more saved. Each way out that takes one is given
     * its place among them (`tail`).
     *
     * @returns {{ code: number, emptied: boolean, entry: number }[]}
     */
    exitTails(){
        /** @typedef {{ code: number, emptied: boolean, entry: number,
         *     ways: { tail?: number }[] }} Tail */
        /** By code, its groups, a few; and every group in the order met.
         * @type {Map<number, Tail[]>} */
        const byCode = new Map();
        /** @type {Tail[]} */
        const groups = [];
        // A region that returns to its call keeps its ways out apart: tails there
        // cost lua-x64 an eighth of its speed (cork-bench, 3 runs of 5 rounds).
        if (this.returnsToCall)
        {
            return [];
        }
        for (let m = 0; m < this.deferred.length; m++)
        {
            const one = this.deferred[m];
            if (one.kind !== 'exit' || one.code === undefined)
            {
                continue;
            }
            // Emptied after `$out` in the tail: a way out to `$emptied` takes its tail too.
            const emptied = one.emptied === true;
            const entry = one.point?.entry ?? 0;
            let same = byCode.get(one.code);
            if (same === undefined)
            {
                same = [];
                byCode.set(one.code, same);
            }
            let k = 0;
            while (k < same.length && (same[k].emptied !== emptied || same[k].entry !== entry))
            {
                k++;
            }
            if (k === same.length)
            {
                same.push({ code: one.code, emptied, entry, ways: [] });
                groups.push(same[k]);
            }
            same[k].ways.push(one);
        }
        const recordBytes = this.recordFields.length * 2 + 1;
        const tails = groups.filter(({ code, emptied, ways })=>{
            const own = (code < 64 ? 2 : 3) + 2 + (emptied ? recordBytes : 0);
            return (ways.length - 1) * own - 6 >= 10;
        }).sort((x, y)=>y.ways.length - x.ways.length);
        for (let k = 0; k < tails.length; k++)
        {
            const { ways } = tails[k];
            for (let w = 0; w < ways.length; w++)
            {
                ways[w].tail = k + 1;
            }
        }
        return tails;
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

    clearRecord(){
        const { b } = this;
        // By type, so each zero after the first is the one before teed (`teesConstant`).
        for (const wide of [false, true])
        {
            for (let n = 0; n < this.recordFields.length; n++)
            {
                const field = this.recordFields[n];
                if (field.wide === wide)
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
            && [1, 2, 3, 6, 7].includes(last.cc >> 1);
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
        this.pending = { kind: Kind.SUB, width: widthCode(size) };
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
        const at = this.copyIndex.get(index);
        return at === undefined ? index : 2 * this.region.blocks.length + at;
    }

    /**
     * By label, the block the dispatch enters with it, or -1 for a label past
     * a block's entry test (a jump's inside the region, never an entry).
     *
     * @returns {number[]}
     */
    labelBlocks(){
        const count = this.region.blocks.length;
        if (this.copies.length === 0)
        {
            return this.region.blocks.map((_, index)=>index);
        }
        return [...this.region.blocks.map((_, index)=>index), ...new Array(count).fill(-1),
            ...this.copies];
    }

    /**
     * Whether the loop of blocks `lo` to `hi` runs two turns a wasm turn
     * (`emitPairedRange`): a loop of plain blocks -- none a loop of its own,
     * none with an entry test, each leaving by a jump, a branch or falling
     * through, none jumping back but to the head -- of no more than
     * `PAIRED_MAX` instructions, in the region's own function.
     *
     * @param {number} lo @param {number} hi
     */
    pairs(lo, hi){
        if (this.copyFunction || this.copying || hi <= lo || this.entered.has(lo))
        {
            return false;
        }
        let instructions = 0;
        for (let i = lo; i <= hi; i++)
        {
            const block = this.region.blocks[i];
            instructions += block.instructions.length;
            if (i > lo && this.loopEnds.has(i) || this.entryTested(i)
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
        const first = [];
        /** @type {number[]} */
        const second = [];
        for (let i = lo; i <= hi; i++)
        {
            if (i > lo)
            {
                first.push(i, i, 0);
            }
            second.push(i, i, ITEM_PAIR);
        }
        const range = { lo, hi, loop: true, items: first };
        this.ranges.push(range);
        for (let i = hi; i >= lo; i--)
        {
            this.open(controlName('d', i), EMPTY);
        }
        for (let i = hi; i > lo; i--)
        {
            this.open(controlName('b', i), EMPTY);
        }
        this.pairing = { lo, hi, turn: 1 };
        this.emitBlock(blocks[lo], lo);
        for (let i = lo + 1; i <= hi; i++)
        {
            this.close();
            this.emitBlock(blocks[i], i);
        }
        this.pairing.turn = 2;
        range.items = second;
        for (let i = lo; i <= hi; i++)
        {
            this.close();
            this.emitBlock(blocks[i], i);
        }
        this.pairing = null;
        this.ranges.pop();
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
        /** @type {number[]} three numbers an item (`ranges`) */
        const items = [];
        for (let k = 0; this.copyFunction && k < this.copies.length; k++)
        {
            items.push(this.copies[k], this.copies[k], ITEM_COPY);
        }
        for (let i = loop ? lo + 1 : lo; i <= hi && !this.copyFunction;)
        {
            const end = this.loopEnds.get(i);
            if (end !== undefined && end <= hi)
            {
                items.push(i, end, ITEM_LOOP);
                i = end + 1;
            }
            else
            {
                items.push(i, i, 0);
                i++;
            }
        }
        const range = { lo, hi, loop, items };
        this.ranges.push(range);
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
            if (this.entered.has(lo))
            {
                // A way into a loop inside this one, from the dispatch: a turn
                // comes back with the head's own label.
                b.localGet(Local.label).i32const(lo).op(I32.ne);
                this.openGuard(controlName('enter', lo));
                b.localGet(Local.label);
                const table = new Array(blocks.length).fill(0);
                for (let k = 0; k < items.length; k += 3)
                {
                    for (let t = items[k]; items[k + 2] === ITEM_LOOP && t <= items[k + 1]; t++)
                    {
                        table[t] = this.depthOf(controlName('b', items[k]));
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
            b.brTable(this.dispatchTable(items), 0);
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
            this.copyAt = this.copying ? /** @type {number} */ (this.copyIndex.get(start)) : -1;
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
     * The function's dispatch over its labels (`labelBlocks`): a block's own
     * label to the item holding it, past its entry test to the block, a copy's
     * to the copy. Without entry tests or copies, only the blocks' own.
     *
     * @param {number[]} items  three numbers an item (`ranges`)
     * @returns {number[]}
     */
    dispatchTable(items){
        const blocks = this.region.blocks;
        /** @param {number} t */
        const copyDepth = t=>this.depthOf(controlName(this.entryTested(t) ? 'q' : 'c', t));
        const past = blocks.map((block, t)=>{
            if (this.copyFunction)
            {
                return this.copyIndex.has(t) ? copyDepth(t) : 0;
            }
            for (let k = 0; k < items.length; k += 3)
            {
                if (items[k] <= t && t <= items[k + 1])
                {
                    return this.depthOf(controlName('b', items[k]));
                }
            }
            return 0;
        });
        const tested = this.memoryPlan !== null
            && this.memoryPlan.entry.some(tests=>tests.length > 0);
        if (!tested && !this.copyFunction)
        {
            return past;
        }
        // A label past the blocks is the block's from the one it takes
        // windows from: past their test (`takesFrom`).
        const own = past.map((depth, t)=>(this.entryTested(t)
            && ownItem(items, t)
            ? this.depthOf(controlName(this.copyFunction ? 'q' : 'p', t)) : depth));
        return this.copyFunction ? [...own, ...past, ...this.copies.map(copyDepth)]
            : [...own, ...past];
    }

    /**
     * The function of a structured region's copies: the blocks inside its
     * loops but the heads (`copies`), each as a block of a flat dispatch, which
     * go on among themselves and leave by the entry hash at the first jump to
     * a block that has no copy -- a loop's head, or a block after the loops --
     * where the region's own function takes over. A copy's label sends the
     * region's function there before anything of it runs, with the state as
     * it came in. Kept out of the region's function, whose loops then join no
     * way in but their heads': cold copies inside it make TurboFan keep less of
     * a loop in registers. The same region's plans -- its order and loops, its
     * returns, its x87, its flags' liveness and its access groups -- are this
     * function's, taken rather than made again.
     *
     * @param {number[]} flagsOut  the flags live at each block's end (`liveFlagsOut`)
     * @param {import('./memory.js').RegionPlan | null} memoryPlan  the access groups
     */
    emitCopies(flagsOut, memoryPlan){
        const copies = new RegionEmitter(this.context, this.formed, { ...this.options,
            copyFunction: true, copied: this.copies,
            planned: { returns: this.returns, structure: this.structure, sited: this.sited,
                region: this.region, x87: this.x87Plan, flagsOut, memoryPlan,
                sources: this.sources },
            rejoin: this.selfIndex });
        const { functionIndex } = copies.emit();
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
        return this.memoryPlan !== null && this.memoryPlan.entry[index].length > 0;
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
        const plan = /** @type {import('./memory.js').RegionPlan} */ (this.memoryPlan);
        return plan.inherit[index] === this.blockIndex
            || plan.skips[index]?.has(this.blockIndex) === true;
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
     * @param {import('./memory.js').RegionPlan} plan
     */
    planTestedOnce(plan){
        // Most regions have no block whose entry tests anything: nothing to plan.
        if (plan.entry.every(windows=>windows.length === 0))
        {
            return;
        }
        const blocks = this.region.blocks;
        const word = this.width.bits === 64 ? 8 : 4;
        // By block, the registers it changes, all of them where it may reach
        // the host and go on: worked out for the blocks asked about.
        /** @type {(number | undefined)[]} */
        const changedOf = [];
        const changed = (/** @type {number} */ s)=>changedOf[s] ??= blocks[s].instructions
            .some(ins=>HOST_OPS.has(ins.op)) ? -1 : registersChanged(blocks[s].instructions, word);
        const index = this.labels;
        /** @type {number[][]} by block, the blocks its ways out reach, calls and returns too */
        const ways = [];
        for (let s = 0; s < blocks.length; s++)
        {
            /** @type {number[]} */
            const reached = [];
            const items = this.jumpsAt(s);
            const { targets, next } = blocks[s].exit;
            for (let q = 0; q <= items.length + targets.length; q++)
            {
                const target = q < items.length ? items[q]
                    : q < items.length + targets.length ? targets[q - items.length] : next;
                const t = index.get(target ?? -1);
                if (t !== undefined)
                {
                    reached.push(t);
                }
            }
            ways.push(reached);
        }
        /** @type {number[][]} */
        const from = blocks.map(()=>[]);
        ways.forEach((targets, s)=>targets.forEach(t=>from[t].push(s)));
        plan.entry.forEach((windows, t)=>{
            if (windows.length === 0 || this.testedOnce.size >= TESTED_ONCE_MAX)
            {
                return;
            }
            let regs = 0;
            for (const { base, index: by } of windows)
            {
                regs |= (base >= 0 ? 1 << base : 0) | (by >= 0 ? 1 << by : 0);
            }
            const keeps = (/** @type {number} */ s)=>{
                const mask = changed(s);
                return mask !== -1 && (mask & regs) === 0;
            };
            const past = [...new Set(from[t])].filter(s=>s !== plan.inherit[t] && s !== t);
            if (!past.some(s=>keeps(s) && blocks[s].start >= blocks[t].start))
            {
                return;
            }
            // The blocks on a way from the block back to a jump into its test.
            const after = reaching([t], ways, -1);
            const before = reaching(past, from, t);
            if ([...after].every(s=>keeps(s) || !before.has(s)))
            {
                this.testedOnce.set(t, this.localTypes.length + STATE_PARAMS);
                this.localTypes.push(ValType.i32);
            }
        });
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
     * The blocks that charge the count of the one block before them with
     * their own: a block inside a loop, not a loop's head -- the dispatch
     * never enters it -- whose one way in is from a block emitted before it,
     * and none of whose instructions looks at the budget before charging it
     * (a string instruction's turns, a port's call to the host). The way in
     * leaves its count uncharged (`carryInto`), so a straight run of blocks,
     * a turn of a loop's body down its common path, takes one `sub` off the
     * budget where it took one a block; every way out of the block charges
     * the count it carries as its own, and a jump back or a call charges
     * before it looks at the budget, so every count stays exact.
     */
    planCarries(){
        const blocks = this.region.blocks;
        const index = this.labels;
        /** @type {number[][]} by block, the blocks whose ways reach it, once a way */
        const from = blocks.map(()=>[]);
        for (let s = 0; s < blocks.length; s++)
        {
            const { kind, targets, next } = blocks[s].exit;
            const list = this.jumpsAt(s);
            const ways = list.length + targets.length + (CARRY_NEXT.has(kind) ? 1 : 0);
            for (let n = 0; n < ways; n++)
            {
                const target = n < list.length ? list[n]
                    : n < list.length + targets.length ? targets[n - list.length] : next;
                // Each block reached once: a way to it is pushed unless this block's is
                // there already, the last pushed, as `from` is filled block by block.
                const t = index.get(target ?? -1);
                if (t !== undefined && from[t][from[t].length - 1] !== s)
                {
                    from[t].push(s);
                }
            }
        }
        for (const t of this.interior)
        {
            const s = from[t][0];
            // A block emitted twice (a hoisted loop's copies) has two ways out.
            if (from[t].length === 1 && s < t && !this.loopEnds.has(t)
                && !this.loopsOntoItself(t) && !this.loopsOntoItself(s)
                && blocks[t].instructions.every(ins=>!CARRY_STOPS.has(ins.op)
                    && !ins.prefixes.rep && !ins.prefixes.repne))
            {
                this.carries[t] = s;
            }
        }
    }

    /**
     * Whether the current block's way into the block at `target` leaves its
     * count for that block to charge (`planCarries`).
     *
     * @param {number} target
     */
    carriesInto(target){
        const at = this.labels.get(target);
        // A loop run two turns a wasm turn has two ways out to each block after it.
        return at !== undefined && this.carries[at] === this.blockIndex && !this.copying
            && this.controls.length === this.blockDepth
            && (this.pairing === null || at >= this.pairing.lo && at <= this.pairing.hi);
    }

    /**
     * The way into `target` (`carriesInto`), made by `way`, leaving the
     * block's count owed to it where the way gets there: an x87 edge that
     * leaves instead charges it on its way out.
     *
     * @param {number} target @param {() => void} way
     */
    carryInto(target, way){
        this.carrying = /** @type {number} */ (this.labels.get(target));
        way();
        this.carrying = -1;
    }

    /**
     * A way into block `index` from inside the function, counted: a block
     * that carries a count must have one (`planCarries`), as a way the plan
     * did not see would come in with the count charged.
     *
     * @param {number} index
     */
    wayInto(index){
        if (!this.copying)
        {
            this.waysIn[index]++;
        }
        if (this.carrying === index)
        {
            this.owed[index] = this.blockRetired;
            this.carrying = -1;
        }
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
        this.blockRetired = this.copying ? 0 : Math.max(this.owed[index], 0);
        this.blockCarried = this.blockRetired;
        this.staleCheck = false;
        this.current = block.instructions[0];
        if (this.x87.active)
        {
            // Its way out leaves the stack as the block's own start has it.
            x87BlockStart(this, index);
        }
        emitGroupChecks(this, /** @type {import('./memory.js').RegionPlan} */ (this.memoryPlan)
            .entry[index], block.start);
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
        this.wayInto(index);
        this.fallInto(index);
    }

    /**
     * Before falling through into the block after this one: a block that
     * takes windows from this one past its entry test.
     *
     * @param {number} index  the block fallen into
     */
    fallInto(index){
        if (this.takesFrom(index))
        {
            this.b.br(this.depthOf(controlName(this.copying ? 'c' : 'b', index)));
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
        this.segmentsBegun = true;
        const exposed = after?.after ?? (this.blockExposed[index] ??= new LocalSet());
        const segment = { block: index, exposed, must: new LocalSet(), kill: null, after, entry };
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
        if (segment.after === null && !segment.entry)
        {
            const kill = /** @type {LocalSet} */ (segment.kill);
            const before = this.blockKill[segment.block];
            this.blockKill[segment.block] = before === undefined ? kill : before.retainAll(kill);
        }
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
        if (this.segment !== null && this.segment.kill === null)
        {
            this.segment.kill = this.segment.must.copy();
        }
    }

    /**
     * A store of the registers outside a call, noted for `planPaths` with what
     * the code before it wrote.
     *
     * @param {'exit' | 'ret' | 'full'} kind
     * @returns {StorePoint}
     */
    notePoint(kind){
        const { segment } = this;
        if (segment === null && this.segmentsBegun)
        {
            this.storesOutside = true;
        }
        /** @type {StorePoint} */
        const point = { kind, segment,
            written: segment?.entry === true || this.b.written === null ? new LocalSet()
                : this.b.written.copy(),
            must: segment?.must.copy() ?? new LocalSet() };
        this.points.push(point);
        return point;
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
        this.blockRetired = this.copying ? 0 : Math.max(this.owed[index], 0);
        this.blockCarried = this.blockRetired;
        if (this.owed[index] >= 0 && this.waysIn[index] !== 1)
        {
            throw new Error(`block ${index}: its count carried, ${this.waysIn[index]} ways in`);
        }
        this.owed[index] = -1;
        this.waysIn[index] = 0;
        this.blockDepth = this.controls.length;
        this.blockIndex = index;
        this.at = -1;
        // Until the next block starts, what is written is this block's: its
        // instructions and its ways out.
        this.b.written = this.blockWrites[index] ??= new LocalSet();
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
            const first = block.instructions.find(instruction=>isX87(instruction))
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
        if (this.flagsAfterEach.length < block.instructions.length)
        {
            const most = this.sources.longest;
            this.flagsAfterEach = lastingI32Table(most);
            this.liveEach = lastingI32Table(most);
        }
        const live = deadFlagPass(block, this.flagsOut[index], this.flagsAfterEach,
            this.context.precise === true, this.liveEach);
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
        const planned = this.selfLoop && !x.active
            ? planLoop(block.instructions, this.width.bits === 64, this.layout.codeBase ?? 0,
                descriptors.subarray(startOf[index], startOf[index + 1]))
            : null;
        const reads = planned !== null && this.readsOnlyLoop(block, planned);
        const streams = planned !== null && (reads || planned.streams.some(stream=>stream.store)
            || !readsWrapped(this.context)) ? planned : null;
        if (streams !== null && reads)
        {
            this.emitReadLoop(block, index, live, streams);
            return;
        }
        if (streams !== null)
        {
            this.emitHoistedLoop(block, index, live, streams);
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
        const plan = this.memoryPlan?.blocks[index] ?? new Map();
        if (!this.emitInstructions(block, index, live, plan))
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
     * A loop's checked copy groups just this block, including reads.
     * @param {import('../region.js').Block} block @param {number} index
     */
    checkedPlan(block, index){
        const { startOf, descriptors } = this.sources;
        const blocks = [block];
        const sources = describeAccesses(blocks, false,
            descriptors.subarray(startOf[index], startOf[index + 1]));
        return planRegion(blocks, { reach: false, sources }).blocks[0];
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
     * @param {Int32Array} live
     * @param {{ plan: Map<number, any>, streams: import('./memory.js').Stream[],
     *     turns: number, forward: boolean, ranges: import('./memory.js').Range[] }} streams
     */
    emitHoistedLoop(block, index, live, streams){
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
                this.flagsAfter = this.flagsAfterEach[at];
                this.memPlan = null;
                emitInstruction(this, block.instructions[at], live[at] === 1);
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
        if (!this.emitInstructions(block, index, live,
            this.width.bits === 64 ? new Map() : this.checkedPlan(block, index)))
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
            this.emitInstructions(block, index, live, this.memoryPlan?.blocks[index] ?? new Map());
            this.instructions = counted;
            return;
        }
        const backEdge = (/** @type {() => void} */ taken)=>{
            this.charge();
            this.pushBranchCondition(last);
            this.openIf('taken');
            this.spentTest();
            this.openGuard('spent');
            this.exitAt(block.start, Exit.BUDGET);
            this.close();
            this.payResultFor(block.start);
            taken();
            this.close();
            this.payResultFor(block.exit.targets[1]);
            this.resultOwed = null;
            b.br(this.depthOf(controlName('selfDone', index)));
        };
        backEdge(()=>b.br(this.depthOf(controlName('checked', index))));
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
        this.emitInstructions(block, index, live, streams.plan);
        this.instructions = counted;
        if (shared)
        {
            backEdge(()=>{
                b.localGet(turns).i32const(1).op(I32.sub).localTee(turns);
                b.brIf(this.depthOf(controlName('unchecked', index)));
                b.br(this.depthOf(controlName('self', index)));
            });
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
                this.emitInstructions(block, index, live, streams.plan);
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
            && streams.streams.every(stream=>!stream.store)
            && block.instructions.every(ins=>READ_LOOP_OPS.has(ins.op) && !ins.prefixes.lock
                && !ins.prefixes.rep && !ins.prefixes.repne && !ins.prefixes.address
                && ins.operands.every(operand=>operand.kind === 'reg' || operand.kind === 'imm'
                    || operand.kind === 'rel'
                    || operand.kind === 'mem' && operand.segment !== 4 && operand.segment !== 5));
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
     * @param {Int32Array} live
     * @param {{ plan: Map<number, any>, streams: import('./memory.js').Stream[],
     *     turns: number, forward: boolean, ranges: import('./memory.js').Range[] }} streams
     */
    emitReadLoop(block, index, live, streams){
        const { b } = this;
        const last = block.instructions[block.instructions.length - 1];
        const turns = this.localTypes.length + STATE_PARAMS;
        this.localTypes.push(ValType.i32);
        const widest = Math.max(...streams.streams.map(stream=>Math.abs(stream.stride)));
        const reach = Math.max(...streams.streams.map(stream=>stream.hi - stream.lo));
        // Only a stream whose every read wraps is tested against RAM alone; a
        // string instruction's is tested by its pages' flags, for the turns a
        // page's reach allows.
        const ranged = streams.streams.every(stream=>stream.tested !== true);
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
        if (!this.emitInstructions(block, index, live, streams.plan))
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
            this.emitInstructions(block, index, live, streams.plan);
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
        this.emitInstructions(block, index, live, this.checkedPlan(block, index));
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
     * @param {Int32Array} live @param {Map<number, any>} plan
     */
    emitInstructions(block, index, live, plan){
        this.emitting = { instructions: block.instructions, plan };
        this.stackRun = null;
        if (this.pendingLows.size > 0)
        {
            throw new Error(`block ${index}: low lanes owed from the block before`);
        }
        if (this.resultOwed !== null)
        {
            throw new Error(`block ${index}: a compare's result owed from the block before`);
        }
        this.lows.clear();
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
        if (this.stackProofs.has(block.start) && !this.stackRebased)
        {
            // Ways in with esp from different proofs (`boundedStack`): proven here.
            this.loadStackDelta();
            this.checkStack(block.start);
        }
        for (let i = 0; i < block.instructions.length; i++)
        {
            const instruction = block.instructions[i];
            const flagsLive = live[i] === 1;
            this.flagsAfter = this.flagsAfterEach[i];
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
            this.memPlan = plan.get(i) ?? null;
            this.accessUsed[i] = 0;
            if (i === block.instructions.length - 1 && block.exit.kind !== 'fallthrough')
            {
                // The block's way on: its vectors whole before any of it.
                this.settleLows(null, true);
                this.freezeKill();
            }
            const bodyAt = this.b.length;
            if (this.memPlan !== null && this.memPlan.checks.length > 0)
            {
                emitGroupChecks(this, this.memPlan.checks);
            }
            const done = emitInstruction(this, instruction, flagsLive);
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
                this.pendingLows.clear();
                return false;
            }
            if (this.dead)
            {
                this.pendingLows.clear();
                return false;
            }
            if (this.staleCheck)
            {
                // A store into a code page: leave now, before running what it
                // may have changed, with EIP at the next instruction.
                this.staleCheck = false;
                emitStaleExit(this, instruction.eip + instruction.length);
            }
            if (this.layout.space !== undefined && this.context.looseStacks === true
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
        this.settleLows(null, true);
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
        const x = this.x87;
        if (!x.active)
        {
            return [];
        }
        return x.states.flatMap((state, index)=>state === null ? [index] : []);
    }

    /**
     * Blocks compiled for the x87 stack in another shape than the region's
     * entry: another top, or registers exchanged. Reached from inside the
     * region the edge brings the stack into that shape; entered from outside
     * the machine's stack is the entry's, and the block would push, pop and
     * write the top back for a stack it does not have. No entry for them.
     */
    shapedBlocks(){
        const x = this.x87;
        if (!x.active)
        {
            return [];
        }
        // The entry's block by its address: it is the first in address order
        // only when nothing the region reaches lies below it.
        const at = this.region.blocks.findIndex(block=>block.start === this.region.entry);
        const entry = x.states[at];
        if (entry === undefined)
        {
            return [];
        }
        return x.states.flatMap((state, index)=>
            index !== at && state !== null
                && (entry === null || !sameState(state, entry)) ? [index] : []);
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
        const [compare, branch] = instructions.slice(-2);
        if (table === undefined || next.instructions.length !== 1 || this.width.bits !== 32
            || this.x87.active || this.context.precise === true || !readsWrapped(this.context)
            || branch?.op !== 'ja' || compare?.op !== 'cmp'
            || table.address + 4 * table.entries.length > this.layout.ramSize
        || this.layout.space !== undefined)
        {
            return false;
        }
        const into = compare.operands[0], by = compare.operands[1];
        return into.kind === 'reg' && into.size === 4 && into.reg === table.index
            && by.kind === 'imm' && (/** @type {number} */ (by.value) >>> 0) + 1
                === table.entries.length
            && table.entries.some(target=>this.labels.has(target));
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
        const arms = table.entries.map((_, i)=>i).filter(i=>this.labels.has(table.entries[i]));
        this.open('switchOn', EMPTY);
        this.open('switchPast', EMPTY);
        for (let k = arms.length - 1; k >= 0; k--)
        {
            this.open(controlName('entry', k), EMPTY);
        }
        b.localGet(this.width.regLocal[table.index]);
        b.brTable(table.entries.map((_, i)=>{
            const k = arms.indexOf(i);
            return k < 0 ? this.depthOf('switchOn') : this.depthOf(controlName('entry', k));
        }), this.depthOf('switchPast'));
        for (let k = 0; k < arms.length; k++)
        {
            this.close();
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && this.context.markBlocks)
            {
                // An arm runs the switch's jump: its code is the switch block's,
                // each arm a copy of it, not more of the bound test's.
                this.markBlock(this.formedIndex?.get(next.start) ?? after);
            }
            const target = table.entries[arms[k]];
            armFixed(this, table.address + 4 * arms[k], 4);
            b.i32const(table.address + 4 * arms[k])
                .load('i32', { guest: true, offset: this.layout.ramBase })
                .i32const(target | 0).op(I32.eq);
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
                const way = exit.kind === 'fallthrough' && next && next.start === target
                    ? ()=>this.fallThrough(after, target) : ()=>this.jumpTo(target);
                if (this.carriesInto(target))
                {
                    this.carryInto(target, way);
                    return;
                }
                this.charge();
                way();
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
                // A way that carries the count (`planCarries`) leaves it owed;
                // the other charges it on its own path.
                const intoTaken = taken !== notTaken && this.carriesInto(taken);
                const intoNext = taken !== notTaken && this.carriesInto(notTaken);
                if (!intoTaken && !intoNext)
                {
                    this.charge();
                }
                this.pushBranchCondition(last);
                this.openIf('taken');
                this.payResultFor(taken);
                if (intoTaken)
                {
                    this.carryInto(taken, ()=>this.jumpTo(taken));
                }
                else
                {
                    // Charged inside the `if`, the count stays the block's for
                    // the way on; the jump's own exits charge nothing more.
                    const retired = this.blockRetired;
                    this.charge();
                    this.blockRetired = 0;
                    this.jumpTo(taken);
                    this.blockRetired = retired;
                }
                this.close();
                this.payResultFor(notTaken);
                const way = next && next.start === notTaken
                    ? ()=>this.fallThrough(after, notTaken) : ()=>this.jumpTo(notTaken);
                if (intoNext)
                {
                    this.carryInto(notTaken, way);
                    return;
                }
                this.charge();
                way();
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
        const pushCount = ()=>{
            b.localGet(this.width.regLocal[1]);
            if (long && !wide)
            {
                b.op(I64.wrap);
            }
            else if (!wide)
            {
                b.i32const(0xffff).op(I32.and);
            }
        };
        const quad = long && wide;
        if (op === 'jecxz')
        {
            pushCount();
            b.op(quad ? I64.eqz : I32.eqz);
            return;
        }
        // The decrement happened in the instruction's own emission.
        pushCount();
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

    /**
     * Continues at another address: through the dispatch loop when the
     * address starts a block of this region, out of the function otherwise.
     *
     * @param {number} target
     */
    jumpTo(target){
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
                const { items } = this.ranges[k];
                let at = 0;
                while (at < items.length && (items[at + 2] === ITEM_COPY || items[at] > label
                    || label > items[at + 1]))
                {
                    at += 3;
                }
                const range = this.ranges[k];
                const start = items[at];
                const kind = items[at + 2];
                if (label >= range.lo && label <= range.hi && at < items.length
                    && (kind !== ITEM_LOOP || start === label))
                {
                    this.wayInto(label);
                    if (kind === 0 && !this.takesFrom(label) && this.entryTested(label))
                    {
                        this.passTested(label);
                    }
                    b.br(this.depthOf(kind === ITEM_PAIR ? controlName('d', start)
                        : kind === ITEM_LOOP || this.takesFrom(label) || !this.entryTested(label)
                            ? controlName('b', start) : controlName('p', label)));
                    return;
                }
            }
        }
        // A backward edge is looked at against the budget: only it can close
        // a loop. To the head of a loop around this block it is a branch to
        // that loop; any other goes through the function's dispatch -- or,
        // to a block the dispatch does not hold, out through the entry hash:
        // a copy's (`emitCopies`), or, from a copy, the region's own.
        const around = !this.copying && this.ranges.some(range=>range.loop && range.lo === label);
        this.spentTest();
        this.openGuard('spent');
        this.exitAfterEdge(target, Exit.BUDGET);
        this.close();
        if (this.copyFunction ? !this.copyIndex.has(label) : this.interior.has(label))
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
        if (!around || this.entered.has(label))
        {
            b.i32const(this.labelFor(label)).localSet(Local.label);
        }
        b.br(this.depthOf(around ? controlName('L', label) : 'dispatch'));
    }

    /**
     * A jump forward from a copy (`emitCopies`) to a later copy: a branch.
     * Answers false for any other, which is looked at against the budget.
     *
     * @param {number} label  the target block
     */
    jumpFromCopy(label){
        const at = this.copyIndex.get(label);
        if (at === undefined || at <= this.copyAt)
        {
            return false;
        }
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
        if (this.copyIndex.has(index))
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
        const returns = this.returns.get(block.start) ?? NO_ADDRESSES;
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
        if (mine && at !== undefined && this.flagsIn.length > at)
        {
            return this.flagsIn[at];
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
        const { b } = this;
        b.localGet(local).op(I64_WRAP).localSet(Local.eip);
        this.charge();
        this.exitWithKind(Exit.UNTRANSLATED, 0, ARITH_FLAGS, ()=>{
            b.localGet(local).i64const(32n).op(I64_SHR_U).op(I64_WRAP).i32const(FAR).op(I32.add)
                .i32const(8).op(I32.shl).i32const(Exit.UNTRANSLATED).op(I32.or);
        });
    }

    /**
     * @param {number} kind @param {number} vector
     * @param {number} [live]  the flags the code it leaves for reads before it writes them
     * @param {() => void} [pushCode]  pushes the exit's code, where it is known only as the
     *     code runs (`exitFar`), in place of `kind` and `vector`
     */
    exitWithKind(kind, vector, live = ARITH_FLAGS, pushCode = undefined){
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
        this.settleLows(null, false);
        if (this.staleCheck)
        {
            // The instruction stored and leaves in the same breath (a call):
            // a store into a code page turns the exit into `stale`, the EIP
            // being the one the exit set.
            // Its vector kept: a far exit's says where the RIP lies.
            if (pushCode)
            {
                pushCode();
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
            pushCode();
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
            this.deferred.push({ at: this.b.length, kind: 'exit', regs: 'none', x87: false,
                depth: this.depthOf('out'), code, emptied,
                point: this.pathStores ? this.notePoint('exit') : undefined });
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
    return ((instruction.flagsRead | instruction.flagsWritten | instruction.flagsUndefined)
        & ARITH_FLAGS) === 0;
}

/**
 * The flags live at each block's end, over the region: the union of what its
 * successors inside the region read before they write, and all of them where
 * a way out of the block leaves the region -- the host, or another region,
 * reads the whole word. A block's own exits before its end continue the same
 * code the analysis followed, or leave at an instruction the host runs from:
 * a jump back that finds the budget spent leaves at its target, which reads
 * what it reads when the jump is taken.
 *
 * @param {import('../region.js').Block[]} blocks
 * @param {Map<number, number>} labels  the region's block starts, to their indices
 * @param {boolean} [precise]  undefined flags as the instruction model leaves them (`killedBy`)
 * @returns {number[]}
 */
export function liveFlagsOut(blocks, labels, precise = true){
    const ALL = ARITH_FLAGS | DF;
    /** @type {(number[] | null)[]} the successors inside the region, null when one leaves */
    const successors = blocks.map(block=>{
        const { kind, targets, next } = block.exit;
        if (kind !== 'jump' && kind !== 'jcc' && kind !== 'loop' && kind !== 'fallthrough')
        {
            return null;
        }
        /** @type {number[]} */
        const to = [];
        for (let n = 0; n < targets.length; n++)
        {
            const target = targets[n];
            const label = labels.get(target);
            if (label === undefined)
            {
                return null;
            }
            to.push(label);
        }
        if (kind !== 'jump')
        {
            const label = labels.get(next);
            if (label === undefined)
            {
                return null;
            }
            to.push(label);
        }
        return to;
    });
    // A block's live-in is (out & ~killed) | read, what it kills and what it reads
    // before it writes taken once over its instructions -- the pass's own walk.
    const killed = blocks.map(()=>0);
    const read = blocks.map(()=>0);
    blocks.forEach((block, i)=>{
        for (let k = block.instructions.length - 1; k >= 0; k--)
        {
            const instruction = block.instructions[k];
            const count = shiftCount(instruction);
            if (count === 0)
            {
                continue;
            }
            const kills = killedBy(instruction, precise, count);
            killed[i] |= kills;
            read[i] = (read[i] & ~kills) | flagsReadBy(instruction);
        }
    });
    const liveIn = blocks.map(()=>0);
    const out = blocks.map(()=>ALL);
    for (let changed = true; changed;)
    {
        changed = false;
        for (let i = blocks.length - 1; i >= 0; i--)
        {
            const next = successors[i];
            out[i] = next === null ? ALL : next.reduce((flags, j)=>flags | liveIn[j], 0);
            const flags = (out[i] & ~killed[i]) | read[i];
            if (flags !== liveIn[i])
            {
                liveIn[i] = flags;
                changed = true;
            }
        }
    }
    return out;
}

/** The exits that go on into the block after theirs. */
const FALLS_THROUGH = new Set(['fallthrough', 'jcc', 'loop']);

/**
 * The blocks of a region in the order a structured function emits them, and
 * the loops that order holds as wasm loops.
 *
 * Address order is the compiler's layout, not the program's control flow: a
 * switch's cases laid after the loop's latch jump back to it, a callee laid
 * below its caller is reached by a jump back, and a loop entered at its test
 * at the bottom is jumped into from above -- each of those a jump back that
 * closes no loop, which as a wasm loop would widen the real ones into a nest
 * the code does not have. So the loops are the control flow's own: a jump to
 * a block that dominates it -- every way into the region reaches the jumper
 * through the target -- closes a natural loop, whose blocks are those that
 * reach the jump without passing its head. The ways in are the region's entry
 * and the return addresses of the calls that leave it, where the callee's
 * return comes back from outside: a loop with such a return inside it is
 * entered in its middle every turn -- through a copy of its blocks and the
 * entry hash back to its head (`emitCopies`), dearer than the flat dispatch's
 * one branch -- so it is no natural loop and its jumps back go through the
 * function's dispatch. Under `callReturn` a call that leaves is a wasm call
 * whose return comes back in place: its return address is no way in but a
 * block the runtime enters when the call went otherwise (`reentered`), and a
 * loop around it stays a loop. The blocks are then emitted in a
 * topological order of the jumps that close no loop, a loop's blocks together
 * after its head, so that every other jump is a branch forward; ties go to
 * the block the last one falls through to, then to the lowest address.
 *
 * @param {import('../region.js').Region} region
 * @param {Map<number, number[]>} returns  by ret block, the return addresses it jumps to
 *     (`inlineReturns`)
 * @returns {{ order: number[], loops: Map<number, number>, reentered: number[] }}  order: the
 *     blocks as they are emitted, each by its index in `region.blocks`; loops: by the place
 *     in `order` of each loop's head, the place of its last block (a loop of one block only
 *     inside another: elsewhere the block's own loop onto itself, `selfLoop`, is all it
 *     needs); reentered: by index in `region.blocks`, blocks the runtime enters that may be
 *     inside a loop: the return addresses of the predicted indirect calls, which a call to
 *     another target comes back to from outside, and under `callReturn` of the calls that
 *     leave (`comesBackAt`)
 */
export function planStructure(region, returns, callReturn = false){
    const { blocks } = region;
    const index = blockIndex(blocks);
    /** @type {number[]} the blocks entered from outside the region besides its entry */
    const roots = [index.get(region.entry) ?? 0];
    /** @type {number[]} the return addresses of calls that leave only when they go elsewhere */
    const reentered = [];
    /** @type {number[][]} the blocks each jumps to inside the region, once each */
    const successors = blocks.map(block=>{
        /** @type {number[]} */
        const out = [];
        const list = jumpsOf(block, returns, callReturn, index);
        for (let k = 0; k < list.length; k++)
        {
            const target = list[k];
            const at = index.get(target);
            if (at !== undefined && !out.includes(at))
            {
                out.push(at);
            }
        }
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
        if (back !== undefined && !roots.includes(back))
        {
            roots.push(back);
        }
        const again = copied ? index.get(guestOf(block.exit.next))
            : block.start >= SITE ? undefined : comesBackAt(block, index, callReturn);
        if (again !== undefined && !reentered.includes(again))
        {
            reentered.push(again);
        }
        return out;
    });
    /** @param {number} at */
    const fallOf = at=>(FALLS_THROUGH.has(blocks[at].exit.kind)
        ? index.get(blocks[at].exit.next) : undefined);
    return { ...structureOf(successors, roots, fallOf), reentered };
}

/**
 * The order and the loops of `planStructure` from the region's graph alone,
 * at either width: the loops are the natural loops of the jumps from the
 * roots, and the blocks are in a topological order of the jumps that close
 * no loop, a loop's blocks together after its head, ties going to the block
 * the last one falls through to, then to the lowest index.
 *
 * @param {number[][]} successors  by block, the blocks it jumps to inside the region, once each
 * @param {number[]} roots  the blocks entered from outside, the region's entry first
 * @param {(at: number) => number | undefined} fallOf  the block `at` falls through into, if any
 * @returns {{ order: number[], loops: Map<number, number> }}  as `planStructure`'s
 */
function structureOf(successors, roots, fallOf){
    const count = successors.length;
    // With no jump back in address order but a block's onto itself there is
    // no loop of more than one block, and the address order is one the jumps
    // all go forward in: most regions, whose search below cost more than their
    // emitting.
    let forward = true;
    for (let from = 0; from < count && forward; from++)
    {
        const to = successors[from];
        for (let k = 0; k < to.length && forward; k++)
        {
            forward = to[k] >= from;
        }
    }
    if (forward)
    {
        return { order: successors.map((_, at)=>at), loops: new Map() };
    }
    const entry = roots[0];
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
    const around = found.bodies.get(entry);
    if (around !== undefined && found.predecessors[entry].every(p=>around.has(p))
        && [...found.bodies].some(([head, body])=>head !== entry
            && found.predecessors[entry].every(p=>body.has(p))))
    {
        virtual = count;
        graph = [...successors, successors[entry]];
        found = naturalLoops(graph, [virtual, ...roots.slice(1)]);
    }
    const { number, bodies } = found;
    const nodes = graph.length;
    // Each block's loops, innermost first: natural loops nest or are apart.
    /** @type {number[][]} */
    const loopsOf = graph.map(()=>[]);
    const heads = [...bodies.keys()].sort((a, b)=>(bodies.get(a)?.size ?? 0)
        - (bodies.get(b)?.size ?? 0));
    for (let n = 0; n < heads.length; n++)
    {
        const head = heads[n];
        for (const at of /** @type {Set<number>} */ (bodies.get(head)))
        {
            loopsOf[at].push(head);
        }
    }
    // The order: a block is ready once every block that jumps to it forward
    // is placed, and while a loop is open only its own blocks are taken.
    const waiting = new Int32Array(nodes);
    for (let from = 0; from < nodes; from++)
    {
        const to = graph[from];
        for (let k = 0; k < to.length; k++)
        {
            if (number[to[k]] > number[from])
            {
                waiting[to[k]]++;
            }
        }
    }
    /** By block, whether it is ready: the lowest ready is the one taken. */
    const ready = new Uint8Array(nodes);
    for (let at = 0; at < nodes; at++)
    {
        ready[at] = waiting[at] === 0 ? 1 : 0;
    }
    /** @type {{ head: number, left: number }[]} */
    const open = [];
    /** @type {Set<number>} loops whose blocks the order could not keep together */
    const broken = new Set();
    /** @type {number[]} */
    const order = [];
    let last = -1;
    while (order.length < nodes)
    {
        const inner = open.length > 0 ? open[open.length - 1].head : -1;
        const fall = last >= 0 && last !== virtual ? fallOf(last) : undefined;
        let pick = -1;
        if (fall !== undefined && ready[fall] === 1
            && (inner < 0 || loopsOf[fall].includes(inner)))
        {
            pick = fall;
        }
        else
        {
            for (let at = 0; at < nodes && pick < 0; at++)
            {
                if (ready[at] === 1 && (inner < 0 || loopsOf[at].includes(inner)))
                {
                    pick = at;
                }
            }
        }
        if (pick < 0)
        {
            // Not met with natural loops; so that an order is always made.
            const loop = open.pop();
            if (loop === undefined)
            {
                throw new Error('emit: the blocks have no order');
            }
            broken.add(loop.head);
            continue;
        }
        ready[pick] = 0;
        order.push(pick);
        last = pick;
        const body = bodies.get(pick);
        if (body !== undefined)
        {
            open.push({ head: pick, left: body.size });
        }
        for (let m = 0; m < open.length; m++)
        {
            const one = open[m];
            if (loopsOf[pick].includes(one.head))
            {
                one.left--;
            }
        }
        while (open.length > 0 && open[open.length - 1].left === 0)
        {
            open.pop();
        }
        const next = graph[pick];
        for (let k = 0; k < next.length; k++)
        {
            if (number[next[k]] > number[pick] && --waiting[next[k]] === 0)
            {
                ready[next[k]] = 1;
            }
        }
    }
    const blockOrder = order.filter(at=>at !== virtual);
    const placed = new Int32Array(count).fill(-1);
    blockOrder.forEach((at, k)=>{
        placed[at] = k;
    });
    /** @type {Map<number, number>} */
    const loops = new Map();
    /** @type {number[]} */
    const ontoItself = [];
    for (const [head, body] of bodies)
    {
        if (broken.has(head) || head === virtual)
        {
            continue;
        }
        if (body.size < 2)
        {
            ontoItself.push(placed[head]);
            continue;
        }
        const first = placed[head];
        const end = first + body.size - 1;
        if ([...body].every(at=>placed[at] >= first && placed[at] <= end))
        {
            loops.set(first, end);
        }
    }
    // A loop of one block is the block's own loop onto itself (`selfLoop`),
    // and a loop here only inside another: there it is entered through that
    // loop's head, where as one of its blocks it would have no entry and the
    // machine, found standing in it when the region comes, would run it
    // interpreted to its end.
    for (let n = 0; n < ontoItself.length; n++)
    {
        const at = ontoItself[n];
        if ([...loops].some(([lo, hi])=>lo < at && at <= hi))
        {
            loops.set(at, at);
        }
    }
    return { order: blockOrder, loops };
}

/**
 * The natural loops of a region's jumps (`planStructure`): a depth-first
 * search from the ways in, then from any block only the runtime enters, each
 * in address order, whose reverse finishing order numbers the blocks so that
 * only a jump to an ancestor goes back; the dominators under a root above
 * every way in -- a block a search starts from is one, dominated by nothing
 * of the region; and for each jump to a block that dominates the jumper, the
 * blocks that reach the jump without passing that head.
 *
 * @param {number[][]} successors  by block, the blocks it jumps to
 * @param {number[]} roots  the ways in
 * @returns {{ number: Int32Array, predecessors: number[][], bodies: Map<number, Set<number>> }}
 */
function naturalLoops(successors, roots){
    const count = successors.length;
    /** @type {number[]} */
    const finished = [];
    const state = new Uint8Array(count);
    const isRoot = new Uint8Array(count);
    for (let u = 0; u < roots.length; u++)
    {
        const root = roots[u];
        isRoot[root] = 1;
    }
    // The depth-first walk's stack as two typed columns, the block and how many of its
    // successors it went to: no pair made for every block it enters.
    const stackAt = new Int32Array(count);
    const stackNext = new Int32Array(count);
    for (let k = 0; k < roots.length + count; k++)
    {
        const start = k < roots.length ? roots[k] : k - roots.length;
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
            const next = stackNext[depth];
            if (next < successors[at].length)
            {
                stackNext[depth]++;
                const to = successors[at][next];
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
            finished.push(at);
            depth--;
        }
    }
    const rpo = finished.reverse();
    const number = new Int32Array(count);
    rpo.forEach((at, k)=>{
        number[at] = k;
    });
    /** @type {number[][]} */
    const predecessors = successors.map(()=>[]);
    for (let from = 0; from < count; from++)
    {
        const to = successors[from];
        for (let k = 0; k < to.length; k++)
        {
            predecessors[to[k]].push(from);
        }
    }
    // The iterative algorithm over that numbering; -1 is the root above the ways in.
    const idom = new Int32Array(count).fill(-2);
    /** @param {number} a @param {number} b */
    const meet = (a, b)=>{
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
    };
    for (let q = 0; q < rpo.length; q++)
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
        for (let m = 0; m < rpo.length; m++)
        {
            const at = rpo[m];
            if (isRoot[at] === 1)
            {
                continue;
            }
            let dom = -2;
            for (let n = 0; n < predecessors[at].length; n++)
            {
                const p = predecessors[at][n];
                if (idom[p] !== -2)
                {
                    dom = dom === -2 ? p : meet(p, dom);
                }
            }
            if (dom !== idom[at])
            {
                idom[at] = dom;
                changed = true;
            }
        }
    }
    /** @param {number} a @param {number} b  whether a dominates b */
    const dominates = (a, b)=>{
        for (let at = b; at >= 0; at = idom[at])
        {
            if (at === a)
            {
                return true;
            }
        }
        return false;
    };
    /** @type {Map<number, Set<number>>} */
    const bodies = new Map();
    successors.forEach((to, from)=>{
        for (const head of to)
        {
            if (number[head] > number[from] || !dominates(head, from))
            {
                continue;
            }
            const body = bodies.get(head) ?? new Set([head]);
            bodies.set(head, body);
            const work = [from];
            while (work.length > 0)
            {
                const at = /** @type {number} */ (work.pop());
                if (body.has(at))
                {
                    continue;
                }
                body.add(at);
                work.push(...predecessors[at]);
            }
        }
    });
    return { number, predecessors, bodies };
}

/**
 * Where a block's way on goes inside its region, as the emitter jumps there:
 * its branches' targets, a switch's cases, a call's formed-in callee or a
 * predicted call's, the return addresses of a formed-in callee's `ret`, and
 * past a port write the host's call channel answers from inside the region.
 *
 * @param {import('../region.js').Block} block @param {Map<number, number[]>} returns
 * @param {boolean} [callReturn]  a call that leaves the region is a wasm call, its return
 *     address its way on
 * @param {Map<number, number>} [index]  the region's blocks by start, with `callReturn`
 * @returns {readonly number[]} addresses, some perhaps outside the region
 */
function jumpsOf(block, returns, callReturn = false, index = NO_INDEX){
    const { kind, targets, next, table, predicted } = block.exit;
    // A call whose callee is formed in jumps there and its `ret` jumps back
    // (`returns`): its return address is no way on of its own, and an edge to
    // it could make the callee's first block one inside a loop, with no entry
    // for the callers in other regions.
    if (callReturn && callsOut(block, index))
    {
        return targets.concat(next);
    }
    if (kind === 'fallthrough' || kind === 'jump' || kind === 'call'
        || kind === 'indirect' && (table !== undefined || predicted))
    {
        return targets;
    }
    if (kind === 'jcc' || kind === 'loop')
    {
        return targets.concat(next);
    }
    if (kind === 'trap')
    {
        return [next];
    }
    return kind === 'ret' ? returns.get(block.start) ?? NO_ADDRESSES : NO_ADDRESSES;
}

/** No blocks by start, read, never written. @type {Map<number, number>} */
const NO_INDEX = new Map();

/**
 * The blocks reached from `starts`, themselves among them, along `edges`,
 * never through `barrier`.
 *
 * @param {number[]} starts @param {number[][]} edges @param {number} barrier
 * @returns {Set<number>}
 */
function reaching(starts, edges, barrier){
    const seen = new Set();
    const stack = [...starts];
    while (stack.length > 0)
    {
        const t = /** @type {number} */ (stack.pop());
        if (!seen.has(t))
        {
            seen.add(t);
            if (t !== barrier)
            {
                stack.push(...edges[t]);
            }
        }
    }
    return seen;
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
 * @param {import('../region.js').Block} block @param {Map<number, number>} index
 * @param {boolean} callReturn
 * @returns {number | undefined}  the block's index
 */
function comesBackTo(block, index, callReturn){
    const { kind, targets, next, predicted } = block.exit;
    const last = block.instructions[block.instructions.length - 1];
    const leaves = !(callReturn && callsOut(block, index)) && (kind === 'call'
        ? !index.has(targets[0])
        : kind === 'trap' || kind === 'indirect' && last?.op === 'call'
            && !(predicted === true && targets.some(target=>index.has(target))));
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
 * @param {import('../region.js').Block} block @param {Map<number, number>} index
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
 * Which instructions of a block need their flag record: an instruction's
 * flags are needed when some flag it writes is read before the next
 * instruction that writes it -- or by whatever follows the block, which is
 * assumed to read everything.
 *
 * @param {import('../region.js').Block} block
 * @param {number} [liveOut]  the flags live after the block: all of them unless the
 *     region's own analysis (`liveFlagsOut`) says fewer
 * @param {Int32Array} [after]  filled with the flags live after each instruction
 * @param {boolean} [precise]  undefined flags as the instruction model leaves them (`killedBy`)
 * @param {Int32Array} [live]  filled, per instruction, with 1 where its written flags are live
 * @returns {Int32Array}  `live`
 */
export function deadFlagPass(block, liveOut = ARITH_FLAGS | DF,
    after = new Int32Array(block.instructions.length), precise = true,
    live = new Int32Array(block.instructions.length))
{
    let liveAfter = liveOut;
    for (let i = block.instructions.length - 1; i >= 0; i--)
    {
        const instruction = block.instructions[i];
        // A shift or rotate by a count of zero writes no flag at all; by a
        // count in cl it may or may not, so it kills nothing an earlier
        // record holds, though its own writes are live when read later.
        const count = shiftCount(instruction);
        after[i] = liveAfter;
        if (count === 0)
        {
            live[i] = 0;
            continue;
        }
        live[i] = ((instruction.flagsWritten | instruction.flagsUndefined) & liveAfter) !== 0
            ? 1 : 0;
        liveAfter = liveBefore(instruction, liveAfter, precise);
    }
    return live;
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
    ? instruction.flagsRead | ARITH_FLAGS : instruction.flagsRead);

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
    return precise ? instruction.flagsWritten & ~instruction.flagsUndefined
        : instruction.flagsWritten | instruction.flagsUndefined;
}

/**
 * By block, the blocks that go on to it -- falling through, by a conditional
 * branch or a jump -- in address order: where a guess at the record it is
 * entered with comes from.
 *
 * @param {import('../region.js').Block[]} blocks @param {Map<number, number>} labels
 * @returns {number[][]}
 */
function flowsInto(blocks, labels){
    /** @type {number[][]} */
    const into = blocks.map(()=>[]);
    blocks.forEach((block, i)=>{
        const { kind, next, targets } = block.exit;
        const to = kind === 'fallthrough' || kind === 'jcc' || kind === 'loop' ? [next, ...targets]
            : kind === 'jump' ? [targets[0]] : [];
        for (let m = 0; m < to.length; m++)
        {
            const target = to[m];
            const label = labels.get(target);
            const list = label === undefined ? null : into[label];
            if (list !== null && list[list.length - 1] !== i)
            {
                list.push(i);
            }
        }
    });
    return into;
}

/** What a loop that only reads may be made of (`readsOnlyLoop`): forms that lower inline. */
const READ_LOOP_OPS = new Set(['mov', 'movzx', 'movsx', 'add', 'sub', 'adc', 'sbb', 'and', 'or',
    'xor', 'cmp', 'test', 'inc', 'dec', 'neg', 'not', 'lea', 'shl', 'shr', 'sar', 'rol', 'ror',
    'imul', 'jo', 'jno', 'jb', 'jae', 'je', 'jne', 'jbe', 'ja', 'js', 'jns', 'jp', 'jnp', 'jl',
    'jge', 'jle', 'jg', 'lods', 'scas', 'cmps']);

/** How a block of a loop run two turns a wasm turn may leave (`pairs`). */
const PAIRED_EXITS = new Set(['fallthrough', 'jump', 'jcc', 'loop']);

/**
 * The exits after which the code at the next address may run in the region:
 * a way in that `jumpsOf` leaves out where the call is not formed in.
 */
const CARRY_NEXT = new Set(['fallthrough', 'jcc', 'loop', 'call', 'trap']);

/** Instructions that look at the budget before they charge it (`planCarries`). */
const CARRY_STOPS = new Set(['movs', 'stos', 'lods', 'cmps', 'scas', 'ins', 'outs', 'in', 'out',
    'int', 'int1', 'int3', 'into', 'syscall', 'sysenter', 'hlt']);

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
        if ((instruction.flagsWritten | instruction.flagsUndefined) !== 0)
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
        if ((instruction.flagsRead & undefinedNow) !== 0)
        {
            into.set(instruction.opcode, (into.get(instruction.opcode) ?? 0) + 1);
        }
        const count = shiftCount(instruction);
        if (count === 0 || count === -1 || repeatedCompare(instruction))
        {
            continue;
        }
        undefinedNow = (undefinedNow & ~instruction.flagsWritten) | instruction.flagsUndefined;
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
