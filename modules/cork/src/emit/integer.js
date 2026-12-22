/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The general-purpose instructions, each as a few wasm operations on the
 * region's locals.
 *
 * An operand is read with `readOp` (pushing its zero-extended value) and
 * written with `writeOp` (taking a callback that pushes the new value), so
 * an instruction reads as it does in the manual. A memory operand's address
 * is computed once into the `addr` local by `prepare`, so a read-modify-
 * write like `add [mem], reg` addresses memory once. Narrow registers are
 * merged into their dword on write. Arithmetic flags go through the region
 * emitter's record; the widths' masks are applied where the architecture
 * would truncate.
 *
 * An instruction this file has no case for -- x87, SIMD, the rare forms --
 * is answered `false`, and the region emitter leaves the function at it for
 * the other executor to run.
 */

import { emitCrt } from './crt.js';
import { LONG_WIDE, registerLocal, shiftCountMask } from './width.js';

export { translatesLong } from './long-ops.js';
import { AF, ARITH_FLAGS, CF, DF, OF, PF, SF, ZF } from '../decode/table.js';
import { guestOf } from '../region.js';
import { SYSTEM_TABLES, cpuidLeaves, topologyOf } from '../cpuid.js';
import { Body, EMPTY, ValType } from '../wasm/encoder.js';
import { localSet } from '../wasm/local-set.js';
import { I32, I64, Kind, MASKS, SIGN_BITS, widthCode } from './flags.js';
import { CallStack, Exit, Local, STATE_PARAMS, checkSlot, controlName, keepsFlags }
    from './region.js';
import {
    addressUnasked, armsKnown, belowFourGiB, checkAccess,
    emitStaleExit, leftUnwritten, looseStackStore, noteStore, plannedDelta, stackAccess,
    stackLow, windowAddress, placedAddress, placedPointer, takeFrame, inFrame, fixedEnd,
    isMm, isXmm, wrapsRead, ram, ramAt, registersChanged, RARE,
} from './memory.js';
import { CALL_HASH, CALL_STRIDE, Mechanism, Tables, mechanismAt } from '../runtime/layout.js';
import { PageFlag, STORE_FLAGS } from '../runtime/pages.js';
import { emitSimd } from './simd.js';
import { SIMD } from '../wasm/simd.js';
import { atState, atTables, intoState, intoTables, pageFlagsAt, helperMemory }
    from './bases.js';
import { ANY_TOP, TransferPath, slotOf } from '../runtime/entries.js';
import { emitLocked, emitLockedLong, isLocked, lockHeld } from './locked.js';
import { emitX87, topAfterCall, x87AfterCall, x87Normalise, x87Reloaded } from './x87.js';
import { isX87 } from './x87-stack.js';

const I32_EXTRA = Object.freeze({
    clz: 0x67, ctz: 0x68, mul: 0x6c, divS: 0x6d, divU: 0x6e, remS: 0x6f, remU: 0x70,
    rotl: 0x77, rotr: 0x78, extend8s: 0xc0, extend16s: 0xc1,
});

/** Every arithmetic flag. */
const ARITH_ALL = CF | PF | AF | ZF | SF | OF;

/**
 * Whether the region is long mode's: its registers i64 locals, its record's
 * result and operands i64 (`width.js`).
 *
 * @param {E} e
 */
const isLong = e=>e.width.bits === 64;

/** The opcodes of an operation of `size` bytes: a quadword's i64, the rest i32. @param {number} size */
const opsOf = size=>(size === 8 ? I64 : I32);

/**
 * Sets a record operand from the value on the stack, of an operation of
 * `size` bytes: in long mode's i64 record a narrower one zero-extended.
 *
 * @param {E} e @param {number} local @param {number} size
 */
function setOperand(e, local, size){
    if (isLong(e) && size < 8)
    {
        e.b.op(I64.extendU);
    }
    e.b.localSet(local);
}

/**
 * Pushes a record operand as an operation of `size` bytes reads it.
 *
 * @param {E} e @param {number} local @param {number} size
 */
function getOperand(e, local, size){
    e.b.localGet(local);
    if (isLong(e) && size < 8)
    {
        e.b.op(I64.wrap);
    }
}

/**
 * Moves the stack pointer by `delta` bytes.
 *
 * @param {E} e @param {number} delta
 */
function addStack(e, delta){
    const esp = registerLocal(e, 4);
    if (isLong(e))
    {
        e.b.localGet(esp).i64const(delta).op(I64.add).localSet(esp);
        return;
    }
    e.b.localGet(esp).i32const(delta).op(I32.add).localSet(esp);
}

/**
 * Pushes a register's low dword as an i32: long mode's register wrapped.
 *
 * @param {E} e @param {number} reg
 */
function getReg32(e, reg){
    e.b.localGet(registerLocal(e, reg));
    if (isLong(e))
    {
        e.b.op(I64.wrap);
    }
}

/** The selector values the flat segments carry, by segment index. */
const SELECTORS = [0x10, 0x08, 0x10, 0x10, 0x18, 0x10];

/**
 * @typedef {import('./region.js').RegionEmitter} E
 * @typedef {import('../decode/decoder.js').Instruction} Instruction
 * @typedef {import('../decode/decoder.js').Operand} Operand
 */

/**
 * After the host's handler, which answered 2 (`TRAP_END_TURN`): the region
 * leaves for the host's loop rather than going on in the region a transfer
 * would find for EIP. The handler asked for the turn to end -- a thread of
 * higher priority made ready, the machine halted -- and only the loop can
 * give the processor to anyone else; with budget left, an untranslated exit
 * tail-calls the next region and the thread runs out its quantum instead.
 * The budget given up is not charged as retired (`endBudget`). The answer is
 * in `t1`.
 *
 * @param {any} e
 */
function endTurnIfAsked(e){
    const { b } = e;
    b.localGet(Local.t1).i32const(TRAP_END_TURN).op(I32.eq);
    e.openIf('endTurn');
    e.endBudget();
    e.close();
}

/** What the trap import answers when the turn is to end there. */
export const TRAP_END_TURN = 2;

/**
 * The class a run may leave out: x87, MMX (an mm operand) or SSE (an xmm operand),
 * or '' for the integer core.
 *
 * @param {import('../decode/decoder.js').Instruction} instruction
 */
function classOf(instruction){
    if (isX87(instruction))
    {
        return 'x87';
    }
    if (instruction.operands.some(isMm))
    {
        return 'mmx';
    }
    if (instruction.operands.some(isXmm))
    {
        return 'sse';
    }
    return '';
}

/**
 * An indirect call's address and target into the layout's call profile while
 * the runtime has it on (`callProfile`: a flag, a count, and sixteen calls as
 * pairs), which is how the runtime learns the callees to form into the caller
 * (`callTargets`). About one call in `CALL_STRIDE` is kept, so the sixteen are
 * spread over the last thousand calls rather than the last sixteen: those are
 * the calls just before the slice left for the host, the same few sites every
 * time, and a site deep in the frame was sampled a hundred thousand times
 * less often than one beside a `Present`. Which calls is the count's golden
 * ratio hash, not every n-th: a loop over sixteen objects sampled every
 * sixty-fourth call would see one object only. Off, one load and a branch,
 * at every call: a `quiet` call, sampled enough to know there is nothing to
 * form in, has none. The call's target is in `count`, or given: a callee's far branch
 * left as cold notes the same pair where it leaves (`jumpTo`, `coldBranch`).
 *
 * @param {E} e @param {number} site @param {number} [target]
 */
export function profileCall(e, site, target = undefined){
    if (e.context.profileCalls !== true || e.region.blocks[e.blockIndex].exit.quiet === true)
    {
        return;
    }
    const at = /** @type {number} */ (e.layout.callProfile);
    const { b, context } = e;
    atState(context, b).loadAt('i32', at);
    e.openIf('profile');
    atState(context, atState(context, b)).loadAt('i32', at + 4).localTee(Local.t1)
        .i32const(1).op(I32.add).storeAt('i32', at + 4);
    b.localGet(Local.t1).i32const(CALL_HASH | 0).op(I32.mul)
        .i32const(32 - Math.log2(CALL_STRIDE)).op(I32.shrU).op(I32.eqz);
    e.openIf('sampled');
    b.localGet(Local.t1).i32const(Math.log2(CALL_STRIDE)).op(I32.shrU).i32const(15).op(I32.and)
        .i32const(3).op(I32.shl);
    intoState(context, b).localTee(Local.t1)
        .i32const(site | 0).storeAt('i32', at + 8);
    b.localGet(Local.t1);
    if (target === undefined)
    {
        b.localGet(Local.count);
    }
    else
    {
        b.i32const(target | 0);
    }
    b.storeAt('i32', at + 12);
    e.close();
    e.close();
}

/** The options of an access only written, `noteStore` after it (`checkAccess`): one object for all. */
export const STORE_ONLY = Object.freeze({ store: true, through: true });
/** Of an operand whose every access goes by `accessAddress`, as `readOp`'s and `writeOp`'s do. */
export const THROUGH = Object.freeze({ through: true });

/** The `Mechanism` a call out of its region counts by why its callee stayed apart. */
const APART = Object.freeze({
    blocks: Mechanism.APART_BLOCKS, bytes: Mechanism.APART_BYTES, shape: Mechanism.APART_SHAPE,
    nested: Mechanism.APART_NESTED, unpredicted: Mechanism.APART_UNPREDICTED,
    translated: Mechanism.APART_TRANSLATED,
});

/**
 * A call out of the block's region, counted by why its callee was not formed
 * in: a predicted call's target none of the callees formed in, or else a
 * callee that would have been, the region full.
 *
 * @param {E} e
 */
function countApart(e){
    const { apart, predicted } = e.region.blocks[e.blockIndex].exit;
    e.countMechanism(apart !== undefined ? APART[apart]
        : predicted === true ? Mechanism.APART_MISSED : Mechanism.APART_FULL);
}

/**
 * A call out of the region as a wasm call (`callReturn`): the return address
 * on the call stack, what the parameters do not carry written back, the
 * module's transfer called -- not tail-called -- with the target, and the
 * region going on after the call, on the budget the `ret` that pops that
 * address left (`CallStack.BUDGET`) when it answers `RETURNED`. The transfer then
 * ran every region in between inside the call, and the host's return stack
 * predicts the way back where the entry hash and its indirect jump did not.
 * Any other answer is an exit the state block already holds: it goes up as it
 * came, this call's entry taken off the stack. Past the thread's depth
 * (`CallStack.LIMIT` less its `SHORT`), or with the budget spent, the call
 * leaves as any call does: every call waiting below it comes back through the
 * entry hash, and the host's stack holds no more than that many calls' frames.
 *
 * Every call reads the first slot of the entry hash its target's address takes
 * -- a direct call's known here (`slotOf`), an indirect one's hashed as the
 * transfer hashes it: where that slot holds the target for the machine's top
 * and not a function that does nothing -- what the transfer would take at its
 * first look and call the same way -- its function is called from here, with
 * the slot's label, and the transfer's own call, probe and checks are not run
 * (`linkedCall`, unless `linkedCalls` is off). Anything else goes through the
 * transfer as before.
 *
 * @param {import('./region.js').RegionEmitter} e
 * @param {number} next  the return address, a block of the region
 * @param {number | null} target  a direct call's callee, null for one held in `count`
 * @param {number} mechanism  what a profiling run counts it as (`Mechanism`)
 */
function callAndReturn(e, next, target, mechanism){
    const { b, layout, context } = e;
    const depth = layout.regs + CallStack.DEPTH;
    e.countMechanism(mechanism);
    countApart(e);
    e.charge();
    if (target === null)
    {
        b.localGet(Local.count);
    }
    else
    {
        b.i32const(target | 0);
    }
    b.localSet(Local.eip);
    if (e.staleCheck)
    {
        // The push stored into a page holding code: leave at the callee, as a
        // call that leaves by itself does.
        e.staleCheck = false;
        b.localGet(Local.stale);
        e.openGuard('stale');
        e.exitDynamic(Exit.STALE);
        e.close();
    }
    // Two branches to one way out, not one condition: V8 makes a flag of each
    // comparison it ors.
    e.open('callable', EMPTY);
    e.open('plain', EMPTY);
    atState(context, b).loadAt('i32', depth).localTee(Local.t1);
    atState(context, b).loadAt('i32', layout.regs + CallStack.SHORT).op(I32.add)
        .i32const(CallStack.LIMIT).op(I32.geU)
        .brIf(e.depthOf('plain'));
    b.localGet(Local.budget).i32const(0).op(I32.gtS).brIf(e.depthOf('callable'));
    e.close();
    e.exitDynamic(Exit.UNTRANSLATED);
    e.close();
    b.localGet(Local.t1).i32const(2).op(I32.shl);
    intoState(context, b).i32const(next)
        .storeAt('i32', layout.regs + CallStack.STACK);
    atState(context, b).localGet(Local.t1).i32const(1).op(I32.add)
        .storeAt('i32', depth);
    // What the callee does not take in its parameters goes through the state
    // block; the count is left alone, the callee answering what is left of
    // the budget when it returns.
    // The top the return address's block was compiled for, where the plan has
    // one: the test after the call and that block's code are of one mind.
    const after = /** @type {number} */ (e.labels.get(e.wayAt(next)));
    const top = e.x87.states[after]?.top
        ?? topAfterCall(e.region.blocks[after], e.x87.current?.top ?? 0);
    if (e.x87.active)
    {
        x87Normalise(e);
    }
    // What the block wrote so far: the stores wait for the whole body, and a
    // local no way to this call wrote since the state block last held it is
    // left out (`fillDeferred`).
    /** @type {import('./region.js').CallSite | undefined} */
    const call = e.b.written === null ? undefined
        : { block: e.blockIndex, written: e.b.written.copy() };
    if (call !== undefined)
    {
        call.previous = e.callSites[e.blockIndex];
        // Without path stores no flow says which of the record's fields are read past
        // the return; that no flag is says none is, as at a way out (`exitWithKind`).
        call.emptied = !e.pathStores && (e.flagsLiveAt(next) & ARITH_FLAGS) === 0;
        e.callSites[e.blockIndex] = call;
        if (e.pathStores)
        {
            call.must = e.segment?.must.copy() ?? localSet();
            call.exposed = e.segment?.exposed;
            call.after = localSet();
            e.sites.push(call);
        }
    }
    e.storeMemoryState(call);
    e.storeUncarriedState(call);
    if (context.check)
    {
        b.i32const(e.region.entry).globalSet(context.check.caller);
    }
    // An empty slot's key is 0 and a removed one's all ones: a call to either
    // address would take such a slot for its own.
    if (target !== 0 && (target ?? 0) >>> 0 !== 0xffffffff
        && context.placed === undefined && context.linkedCalls !== false)
    {
        linkedCall(e, target);
    }
    else
    {
        b.localGet(Local.eip);
        for (let local = Local.budget; local < STATE_PARAMS; local++)
        {
            b.localGet(local);
        }
        b.call(/** @type {number} */ (e.context.transfer));
    }
    b.localTee(Local.t0).i32const(Exit.RETURNED).op(I32.ne);
    e.openGuard('elsewhere');
    e.countMechanism(Mechanism.CALL_ELSEWHERE);
    // Left for the host somewhere inside: the state block holds it all.
    atState(context, b).localGet(Local.t1).storeAt('i32', depth);
    b.localGet(Local.t0).return();
    e.close();
    atState(context, b).loadAt('i32', layout.regs + CallStack.BUDGET)
        .localSet(Local.budget);
    e.loadState(false, call);
    if (call?.after !== undefined)
    {
        // What follows the return reads what the return reloads (`planPaths`).
        e.openSegment(e.blockIndex, call);
    }
    if (e.x87.active)
    {
        x87AfterCall(e, next, top);
    }
    e.checkFrameAssumptions(next, true);
    // Every way on writes its own `eip`.
    leftUnwritten(e, Local.eip);
    e.returned = true;
}

/**
 * A call's wasm call, the parameters and the state block as the transfer takes
 * them: where the first slot of the target's address (a direct call's known
 * here, an indirect one's hashed from `eip`) holds the target compiled for any
 * top, as a function that does something, that function called through the
 * table with the slot's label, as the transfer would at its first look; else
 * the module's `slowCall` (`addSlowCall`). Leaves the call's answer.
 *
 * @param {E} e @param {number | null} target  a direct call's, null for the one in `eip`
 */
function linkedCall(e, target){
    const { b, layout, context } = e;
    const hash = layout.tables + Tables.HASH;
    if (target === null)
    {
        // The slot the transfer looks at first, as it hashes the address.
        b.localGet(Local.eip).i32const(0x9e3779b1 | 0).op(I32.mul)
            .i32const(layout.hashShift ?? 16).op(I32.shrU).i32const(Tables.HASH_SLOT).op(I32.mul)
            .i32const(hash).op(I32.add);
    }
    else
    {
        b.i32const(hash + slotOf(target, layout.hashShift ?? 16) * Tables.HASH_SLOT);
    }
    intoTables(context, b).localSet(Local.t2);
    // Its top and empty code read as one halfword are `ANY_TOP` only for an
    // entry compiled for any top that does something. An empty slot's halfword
    // is 0 and a removed one's has the top 0xff (`entries.js`), so neither
    // passes for a call to address 0 or all ones. On an arm64 host the index,
    // the label and that halfword come in one load: a direct call's slot is a
    // constant address past what an arm64 load's offset holds, which V8 moves
    // into a register, two instructions, for each load from it. And there the
    // two tests are one condition, which V8 makes a compare and a conditional
    // compare before one branch. An x64 load takes the address as its offset
    // for nothing, and the fields taken out of one quadword cost more than
    // their own loads (cork-bench calls512-scatter +1.3 % at 64 bits,
    // calls512-order +0.3 % at 32); an x64 host has no conditional compare
    // either, and V8 makes a flag of each comparison it ors, so there the two
    // are two branches.
    const oneTest = context.features?.armHost === true;
    e.open('linked', ValType.i32);
    e.open('slow', EMPTY);
    if (oneTest)
    {
        b.localGet(Local.t2).load('i64', { offset: 4, align: 2 }).localTee(Local.t64);
    }
    // `eip` holds the target either way.
    b.localGet(Local.t2).load('i32').localGet(Local.eip).op(I32.ne);
    if (!oneTest)
    {
        b.brIf(e.depthOf('slow'));
        b.localGet(Local.t2).loadAt('i32_16u', 10);
    }
    else
    {
        b.localGet(Local.t64).i64const(48n).op(I64.shrU).op(I64.wrap);
    }
    b.i32const(ANY_TOP).op(I32.ne);
    if (oneTest)
    {
        b.op(I32.or);
    }
    b.brIf(e.depthOf('slow'));
    if (context.check)
    {
        if (!oneTest)
        {
            b.localGet(Local.t2).load('i64', { offset: 4, align: 2 }).localSet(Local.t64);
        }
        checkSlot(context.check, b, TransferPath.linked, Local.eip, Local.t2, Local.t64);
    }
    countLinked(context, b, e.countMechanism.bind(e));
    if (oneTest || context.check)
    {
        // Masked as a quadword: V8 takes the shift and the mask as one `ubfx`.
        b.localGet(Local.t64).i64const(32n).op(I64.shrU).i64const(0xffffn).op(I64.and)
            .op(I64.wrap);
    }
    else
    {
        b.localGet(Local.t2).loadAt('i32_16u', 8);
    }
    for (let local = Local.budget; local < STATE_PARAMS; local++)
    {
        b.localGet(local);
    }
    if (oneTest || context.check)
    {
        b.localGet(Local.t64).op(I64.wrap);
    }
    else
    {
        b.localGet(Local.t2).loadAt('i32', 4);
    }
    b.callIndirect(context.regionType, 0);
    b.br(e.depthOf('linked'));
    e.close();
    b.localGet(Local.eip);
    for (let local = Local.budget; local < STATE_PARAMS; local++)
    {
        b.localGet(local);
    }
    b.call(/** @type {number} */ (context.slowCall));
    e.close();
}

/**
 * Writes the module's way a linked call goes when the first slot does not hold
 * its target for any top (`linkedCall`): the slot's entry compiled for the
 * machine's top tail-called as the linked call would call it, anything else
 * (another address or none, a function that does nothing, address 0 or all
 * ones) the transfer tail-called. One function a module, not this at each call.
 *
 * @param {import('./region.js').ModuleContext} context
 * @returns {number} its function index
 */
export function addSlowCall(context){
    const { m, layout } = context;
    const slot = STATE_PARAMS;
    const word = STATE_PARAMS + 1;
    /** @type {number[]} */
    const locals = [ValType.i32, ValType.i64];
    const b = new Body();
    b.range = context.width.range ?? -1;
    b.memory64 = helperMemory(layout, locals, STATE_PARAMS);
    const pass = ()=>{
        for (let local = Local.budget; local < STATE_PARAMS; local++)
        {
            b.localGet(local);
        }
    };
    b.localGet(Local.label).i32const(0x9e3779b1 | 0).op(I32.mul)
        .i32const(layout.hashShift ?? 16).op(I32.shrU).i32const(Tables.HASH_SLOT).op(I32.mul)
        .i32const(layout.tables + Tables.HASH).op(I32.add);
    intoTables(context, b).localSet(slot);
    b.block(EMPTY); // through
    b.localGet(slot).load('i32').localGet(Local.label).op(I32.ne).brIf(0);
    // With an empty code of 0 the halfword is the top.
    b.localGet(slot).load('i64', { offset: 4, align: 2 }).localTee(word)
        .i64const(48n).op(I64.shrU).op(I64.wrap);
    atState(context, b).loadAt('i32_8u', layout.x87Top);
    b.op(I32.eq);
    // An empty slot's key is 0 and a removed one's all ones: a call to either
    // address goes through the transfer, which faults it.
    b.localGet(Local.label).i32const(1).op(I32.add).i32const(1).op(I32.gtU).op(I32.and);
    b.op(I32.eqz).brIf(0);
    if (context.check)
    {
        checkSlot(context.check, b, TransferPath.slow, Local.label, slot, word);
    }
    countLinked(context, b, mechanism=>{
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.blockProfile)
        {
            const at = layout.tables + mechanismAt(layout, mechanism);
            atTables(context, atTables(context, b)).loadAt('i64', at).i64const(1n)
                .op(I64.add).storeAt('i64', at);
        }
    });
    b.localGet(word).i64const(32n).op(I64.shrU).i64const(0xffffn).op(I64.and).op(I64.wrap);
    pass();
    b.localGet(word).op(I64.wrap);
    b.returnCallIndirect(context.regionType, 0);
    b.end(); // through
    b.localGet(Local.label);
    pass();
    b.returnCall(/** @type {number} */ (context.transfer));
    return m.function(context.regionType, locals, b, { hints: b.hints });
}

/**
 * A call `linkedCall` or the slow call makes itself, counted in a profiling
 * run, and as the transfer it stands in for where transfers are counted.
 *
 * @param {import('./region.js').ModuleContext} context @param {Body} b
 * @param {(mechanism: number) => void} count  a profiling run's count of a mechanism
 */
function countLinked(context, b, count){
    count(Mechanism.CALL_LINKED);
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.countTransfers)
    {
        const at = context.layout.tables + Tables.TRANSFERS;
        atTables(context, atTables(context, b)).loadAt('i32', at).i32const(1)
            .op(I32.add).storeAt('i32', at);
    }
}

/**
 * A `ret` whose address is the one the innermost call made as a wasm call
 * waits at: that entry off the stack, and the region answers `RETURNED` and
 * what is left of the budget, the registers back in the state block, for the
 * caller to go on.
 *
 * Looked at before the calls the region formed in: a callee entered by a wasm
 * call can return to an address its region also formed a call to it at (the
 * caller formed into that region too). Taken as a jump there, the `ret` left
 * the call waiting -- its entry on the stack and its frame on the host's --
 * so every `ret` below it in the guest missed the stack's top and went
 * through the transfer, and a few hundred such made the stack full, every
 * later call a plain transfer: a third of the returns in ngen's compile of
 * mscorlib went that way.
 *
 * @param {import('./region.js').RegionEmitter} e
 * @param {number} [popped]  long mode's: what the `ret` moves rsp by on this way alone
 *     (`returnLong`)
 */
function returnToCall(e, popped = 0){
    const { b, layout, context } = e;
    const depth = layout.regs + CallStack.DEPTH;
    atState(context, b).loadAt('i32', depth).localTee(Local.t1);
    e.openIf('called');
    b.localGet(Local.t1).i32const(2).op(I32.shl);
    intoState(context, b).loadAt('i32', layout.regs + CallStack.STACK - 4);
    if (isLong(e))
    {
        // Long mode's whole return address (`returnLong`), which matching the
        // call's says lies inside the window.
        b.op(I64.extendU);
        if (e.layout.codeBase)
        {
            b.i64const(e.layout.codeBase).op(I64.or);
        }
        b.localGet(Local.t64b).op(I64.eq);
    }
    else
    {
        b.localGet(Local.eip).op(I32.eq);
    }
    e.openIf('returns');
    if (popped > 0)
    {
        addStack(e, popped);
    }
    e.countMechanism(Mechanism.RET_TO_CALL);
    atState(context, b).localGet(Local.t1).i32const(1).op(I32.sub)
        .storeAt('i32', depth);
    e.returnToCaller();
    e.close();
    e.close();
}

/** The callees an indirect call compares its target with one after another
 * (`predictCall`): more are halved first. Eight, since up to there a chain
 * costs what halving does (calls8 of the micro workloads, counted exactly:
 * halved to chains of three 0 to 1.2 % more, 32 and 64 bits), and two dozen
 * methods halved to chains of six cost 3.5 % less of the whole loop than the
 * chain of them (the PE bench's entities, 4.242 -> 4.094 machine instructions
 * a guest one). */
const PREDICT_CHAIN = 8;

/**
 * An indirect call whose callees the runtime predicted, with the ones formed
 * into the region: the target compared with each (`PREDICT_CHAIN` of them
 * at most, found among more by halving), a match a jump to the callee's
 * block -- the return address is pushed, and the callee's `ret`
 * comes back to the block after the call as a direct call's does
 * (`inlineReturns`). Anything else leaves as before. Charged once here, at
 * the block's depth, for every way out below; a push into a code page leaves
 * `stale` before any of it.
 *
 * @param {E} e
 */
function predictCall(e){
    const { exit } = e.region.blocks[e.blockIndex];
    const callees = exit.kind === 'indirect' && exit.predicted
        ? exit.targets.filter(target=>e.labels.has(target)) : [];
    const whole = farPastPrediction(e);
    if (callees.length === 0)
    {
        return;
    }
    const { b } = e;
    e.charge();
    if (e.staleCheck)
    {
        b.localGet(Local.stale).op(I32.eqz);
        e.openIf('clean');
    }
    // By address, whatever order the runtime named them in: the code is the
    // same for the same callees. More than `PREDICT_CHAIN` are halved until
    // that many are left - two dozen methods take two halvings and three
    // compares where a chain took twelve. A chain goes from the highest
    // address down: from the lowest up, the same eight callees cost 3 to 4 %
    // more of the loop in V8's code, for no reason found in what is emitted.
    const sorted = [...callees].sort((one, two)=>one - two);
    comparePredicted(e, sorted, 0, sorted.length, whole);
    if (e.staleCheck)
    {
        e.close();
    }
}

/**
 * The target compared with `sorted` from `from` to `to`, halved while longer than a chain.
 * @param {E} e @param {number[]} sorted @param {number} from @param {number} to
 * @param {boolean} whole  whether the target is the quadword in `LONG_WIDE`
 */
function comparePredicted(e, sorted, from, to, whole){
    const { b } = e;
    if (to - from > PREDICT_CHAIN)
    {
        const middle = from + to >> 1;
        if (whole)
        {
            b.localGet(LONG_WIDE).i64const(codeAddress(e, sorted[middle])).op(I64.ltU);
        }
        else
        {
            b.localGet(Local.count).i32const(sorted[middle] | 0).op(I32.ltU);
        }
        e.openIf('below');
        comparePredicted(e, sorted, from, middle, whole);
        b.else();
        comparePredicted(e, sorted, middle, to, whole);
        e.close();
        return;
    }
    for (const callee of sorted.slice(from, to).reverse())
    {
        if (whole)
        {
            b.localGet(LONG_WIDE).i64const(codeAddress(e, callee)).op(I64.eq);
        }
        else
        {
            b.localGet(Local.count).i32const(callee | 0).op(I32.eq);
        }
        e.openIf('predicted');
        if (e.context.check)
        {
            b.i32const(TransferPath.predicted).i32const(e.region.entry);
            if (whole)
            {
                b.localGet(LONG_WIDE).op(I64.wrap);
            }
            else
            {
                b.localGet(Local.count);
            }
            if (!e.x87.active && e.mmLocals.size > 0)
            {
                b.i32const(0).i32const(-1);
                e.mmxTopReset();
                b.select();
            }
            else
            {
                b.i32const(e.x87.current?.top ?? -1);
            }
            b.i32const(guestOf(callee))
                .i64const(e.entryLabel(/** @type {number} */ (e.labels.get(callee))))
                .call(e.context.check.hook);
        }
        e.countMechanism(Mechanism.CALL_PREDICTED);
        e.jumpTo(callee);
        e.close();
    }
}

/**
 * Whether an indirect call's target is tested against the code block after its
 * push rather than before (`nearTarget`): in a space past 4 GiB, whose other
 * block it may call into, the call made (`leaveFarCall`).
 *
 * @param {E} e
 */
const farCall = e=>isLong(e) && e.layout.space !== undefined;

/**
 * Whether a long-mode indirect call's target is tested against the window
 * past its predictions (`predictCall`), not before its push: a predicted
 * callee matches the whole quadword, so a call that takes one pays no test.
 * The target is in `LONG_WIDE` as well as `count`.
 *
 * @param {E} e
 */
function farPastPrediction(e){
    const { exit } = e.region.blocks[e.blockIndex];
    return isLong(e) && exit.kind === 'indirect' && exit.predicted === true;
}

/** The address after an instruction, worked out where it is read: past the small integers
 * it is a number made anew. @param {Instruction} instruction */
const nextOf = instruction=>(instruction.eip + instruction.length) >>> 0;

/**
 * Emits one instruction. Answers false when it is not one this file
 * translates; nothing is emitted then.
 *
 * @param {E} e
 * @param {Instruction} instruction
 * @param {boolean} flagsLive  whether the flags it writes are read afterwards
 * @returns {boolean}
 */
export function emitInstruction(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], src = operands[1];
    if (e.context.leaveOut.size > 0 && e.context.leaveOut.has(classOf(instruction)))
    {
        // Left to the other executor by the run's configuration.
        return false;
    }
    if (instruction.prefixes.address && instruction.memory && !instruction.op.startsWith('lea'))
    {
        // 16-bit addressing outside `lea` is rare in 32-bit code and not worth
        // a wrapped address path here.
        return false;
    }
    if (e.context.atomic === true && isLocked(instruction) && op !== 'cmpxchg16b')
    {
        return isLong(e) ? emitLockedLong(e, instruction, flagsLive)
            : emitLocked(e, instruction, flagsLive);
    }
    switch (op)
    {
        case 'nop': case 'fwait': case 'fnop': case 'prefetch': case 'prefetchw':
        case 'prefetchnta': case 'prefetcht0': case 'prefetcht1': case 'prefetcht2':
        case 'lfence': case 'mfence': case 'sfence': case 'pause': case 'clflush':
            return true;
        // BOUND neither checks the bounds nor raises #BR, here as in the
        // interpreter (`ir.js`): a guest that runs data (a return into the
        // entry vector) reaches it and must go on.
        case 'bound':
            return true;
        case 'hlt':
            e.exitAt(nextOf(instruction), Exit.HALT);
            e.dead = true;
            return true;
        case 'crt':
            return emitCrt(e, instruction);
        case 'xlat':
        {
            // AL = [EBX + AL], through DS unless an fs: override says
            // otherwise (the address-size form is refused above, as every
            // 16-bit memory form is).
            b.localGet(registerLocal(e, 3));
            b.localGet(registerLocal(e, 0)).i32const(0xff).op(I32.and).op(I32.add);
            if (instruction.operands[0].segment === 4)
            {
                atState(e.context, b).loadAt('i32', e.layout.fsBase).op(I32.add);
            }
            b.localSet(Local.addr);
            checkAccess(e, 1);
            b.localGet(registerLocal(e, 0)).i32const(0xffffff00).op(I32.and);
            b.localGet(Local.addr).load('i32_8u', ram(e)).op(I32.or);
            b.localSet(registerLocal(e, 0));
            return true;
        }
        case 'cpuid':
        {
            // Under the shared layout one translation runs on every executor,
            // and each is a processor of its own; one of its own layout plays
            // another's while the host trades them. The one field that tells
            // processors apart, leaf 1's APIC id, is read from the executor's
            // state page (`layout.apic`, there with several processors), and
            // the rest is the same on all of them. A shared layout without
            // the word leaves the instruction to the interpreter.
            const apic = e.layout.apic;
            if (e.context.stateBase !== undefined && apic === undefined)
            {
                return false;
            }
            // The leaves `cpuid.js` lists, as constants -- with the
            // processors of the executor the code is translated for, whose
            // layout it is -- and a leaf with no entry answers four zeros. The
            // leaf in eax and the subleaf in ecx are saved before the four
            // registers are cleared and the known ones set.
            b.localGet(registerLocal(e, 0)).localSet(Local.t1);
            b.localGet(registerLocal(e, 1)).localSet(Local.t2);
            for (let index = 0; index < 4; index++)
            {
                b.i32const(0).localSet(registerLocal(e, index));
            }
            for (const [leaf, entry] of Object.entries(cpuidLeaves(topologyOf(e.layout))))
            {
                /** @type {[string | null, import('../cpuid.js').CpuidAnswer][]} */
                const answers = 'eax' in entry
                    ? [[null, /** @type {import('../cpuid.js').CpuidAnswer} */ (entry)]]
                    : Object.entries(entry);
                for (const [subleaf, answer] of answers)
                {
                    b.localGet(Local.t1).i32const(Number(leaf)).op(I32.eq);
                    if (subleaf !== null)
                    {
                        b.localGet(Local.t2).i32const(Number(subleaf)).op(I32.eq).op(I32.and);
                    }
                    e.openIf('cpuid', EMPTY);
                    b.i32const(answer.eax).localSet(registerLocal(e, 0));
                    b.i32const(answer.ecx).localSet(registerLocal(e, 1));
                    b.i32const(answer.edx).localSet(registerLocal(e, 2));
                    if (apic !== undefined && Number(leaf) === 1)
                    {
                        b.i32const(answer.ebx & 0x00ffffff);
                        atState(e.context, b).loadAt('i32', apic);
                        b.op(I32.or);
                    }
                    else
                    {
                        b.i32const(answer.ebx);
                    }
                    b.localSet(registerLocal(e, 3));
                    e.close();
                }
            }
            return true;
        }
        case 'sgdt':
        case 'sidt':
        {
            // Six bytes: the limit, then the base.
            const table = instruction.op === 'sgdt' ? SYSTEM_TABLES.gdt : SYSTEM_TABLES.idt;
            prepare(e, dst);
            noteStore(e, 6);
            b.localGet(Local.addr).i32const(table.limit)
                .store('i32_16', ram(e));
            b.localGet(Local.addr).i32const(table.base | 0)
                .store('i32', ram(e, 2));
            return true;
        }
        case 'rdtsc':
            // The time-stamp counter, read through the host's import (the
            // host's clock): the low word to eax, the high word to edx. The host is
            // told what is left of the budget: what ran between two reads.
            e.countMechanism(Mechanism.RDTSC);
            // i64.trunc_sat_f64_u: the host's count is a whole double.
            b.localGet(Local.budget).call(e.context.rdtsc).op(0xfc, [0x07]).localSet(Local.t64);
            b.localGet(Local.t64).op(I64.wrap);
            writeReg(e, 0, 4, false);
            b.localGet(Local.t64).i64const(32n).op(I64.shrU).op(I64.wrap);
            writeReg(e, 2, 4, false);
            return true;
        case 'add': case 'adc': case 'sub': case 'sbb': case 'cmp': case 'xadd':
            arithmetic(e, instruction, flagsLive);
            return true;
        case 'and': case 'or': case 'xor': case 'test':
            logic(e, instruction, flagsLive);
            return true;
        case 'shl': case 'sal': case 'shr': case 'sar':
            return shift(e, instruction, flagsLive);
        case 'rol': case 'ror':
            return rotate(e, instruction, flagsLive);
        case 'rcl': case 'rcr':
            return rotateCarry(e, instruction, flagsLive);
        case 'shld': case 'shrd':
            return shiftDouble(e, instruction, flagsLive);
        case 'popcnt':
            prepare(e, src, THROUGH);
            readOp(e, src);
            if (size === 8)
            {
                b.op(I64.popcnt).op(I64.wrap);
            }
            else
            {
                b.op(I32.popcnt);
            }
            b.localSet(Local.t1);
            b.localGet(Local.t1);
            if (size === 8)
            {
                b.op(I64.extendU);
            }
            writeReg(e, /** @type {number} */ (dst.reg), size, false);
            if (flagsLive)
            {
                e.eagerWrite(ARITH_ALL);
                b.localGet(Local.t1).op(I32.eqz);
                e.orFlag(ZF);
            }
            return true;
        case 'imul':
            return imul(e, instruction, flagsLive);
        case 'mul':
            return mul(e, instruction, flagsLive);
        case 'div': case 'idiv':
            return divide(e, instruction);
        case 'cwde':
            // cbw, cwde and long mode's cdqe: the accumulator's lower half widened.
            if (size === 8)
            {
                getReg32(e, 0);
                b.op(I64.extendS);
                writeReg(e, 0, 8, false);
            }
            else if (size === 2)
            {
                getReg32(e, 0);
                b.op(I32_EXTRA.extend8s).i32const(0xffff).op(I32.and);
                writeReg(e, 0, 2, false);
            }
            else
            {
                getReg32(e, 0);
                b.op(I32_EXTRA.extend16s);
                writeReg(e, 0, 4, false);
            }
            return true;
        case 'cdq':
            // cwd, cdq and long mode's cqo: the accumulator's sign into the data register.
            if (size === 8)
            {
                b.localGet(registerLocal(e, 0)).i64const(63n).op(I64.shrS);
                writeReg(e, 2, 8, false);
            }
            else if (size === 2)
            {
                getReg32(e, 0);
                b.op(I32_EXTRA.extend16s).i32const(31).op(I32.shrS).i32const(0xffff).op(I32.and);
                writeReg(e, 2, 2, false);
            }
            else
            {
                getReg32(e, 0);
                b.i32const(31).op(I32.shrS);
                writeReg(e, 2, 4, false);
            }
            return true;
        case 'popad':
            // The whole span checked once: a fault leaves nothing popped.
            stackAccess(e, 8 * size);
            for (let r = 7; r >= 0; r--)
            {
                b.localGet(registerLocal(e, 4))
                    .load(size === 2 ? 'i32_16u' : 'i32', ram(e));
                if (r === 4)
                {
                    b.drop();
                }
                else if (size === 2)
                {
                    writeReg(e, r, 2, false);
                }
                else
                {
                    b.localSet(registerLocal(e, r));
                }
                b.localGet(registerLocal(e, 4)).i32const(size).op(I32.add)
                    .localSet(registerLocal(e, 4));
            }
            return true;
        case 'popf':
        {
            // As the model's: NT, AC and ID too, which the 386, 486 and CPUID
            // probes flip; the word form writes the low sixteen bits alone.
            const writable = (0xcd5 | DF | 1 << 11 | 1 << 14 | 1 << 18 | 1 << 21)
                & (size === 2 ? 0xffff : -1);
            e.materialise();
            stackAccess(e, size);
            b.localGet(Local.addr)
                .load(size === 2 ? 'i32_16u' : 'i32', ram(e))
                .i32const(writable).op(I32.and);
            b.localGet(Local.flags).i32const(~writable).op(I32.and).op(I32.or)
                .i32const(2).op(I32.or);
            b.localSet(Local.flags);
            addStack(e, size);
            return true;
        }
        case 'lahf':
            e.materialise();
            b.localGet(Local.flags).i32const(0xd5).op(I32.and).i32const(2).op(I32.or);
            writeReg(e, 0, 1, true);
            return true;
        // The four below write flags and nothing else, so with none of theirs read
        // they emit nothing: a write of some flags folds the record into the word first.
        case 'sahf':
            if (!flagsLive)
            {
                return true;
            }
            e.eagerWrite(0xd5);
            getReg32(e, 0);
            b.i32const(8).op(I32.shrU).i32const(0xd5).op(I32.and)
                .localGet(Local.flags).op(I32.or).localSet(Local.flags);
            return true;
        case 'clc':
            if (flagsLive)
            {
                e.eagerWrite(CF);
            }
            return true;
        case 'stc':
            if (!flagsLive)
            {
                return true;
            }
            e.eagerWrite(CF);
            b.i32const(1);
            e.orFlag(CF);
            return true;
        case 'cmc':
            if (!flagsLive)
            {
                return true;
            }
            e.materialise();
            b.localGet(Local.flags).i32const(CF).op(I32.xor).localSet(Local.flags);
            return true;
        case 'cld': case 'std':
            b.localGet(Local.flags).i32const(op === 'cld' ? ~DF : DF)
                .op(op === 'cld' ? I32.and : I32.or).localSet(Local.flags);
            return true;
        case 'jmp':
            if (dst.kind === 'rel')
            {
                return true; // the block's exit does the jump
            }
            if (casesByEntry(e))
            {
                // The way out of the cases: the target read as before.
                prepare(e, dst, THROUGH);
                readOp(e, dst);
                b.localSet(Local.eip);
                e.exitDynamic(Exit.UNTRANSLATED);
                e.dead = true;
                return true;
            }
            prepare(e, dst, THROUGH);
            readOp(e, dst);
            if (isLong(e) && e.region.blocks[e.blockIndex].exit.table !== undefined)
            {
                // The cases matched on the whole target: one that names a case
                // is near, so only a jump out pays the far test.
                b.localSet(LONG_WIDE);
                switchCases(e);
                b.localGet(LONG_WIDE);
                nearTarget(e, instruction);
                b.localSet(Local.eip);
            }
            else
            {
                nearTarget(e, instruction);
                b.localSet(Local.eip);
                switchCases(e);
            }
            e.exitDynamic(Exit.UNTRANSLATED);
            e.dead = true;
            return true;
        case 'ret':
        {
            if (isLong(e))
            {
                returnLong(e, instruction);
                return true;
            }
            stackAccess(e, 4);
            b.localGet(Local.addr).load('i32', ram(e))
                .localSet(Local.eip);
            b.localGet(registerLocal(e, 4))
                .i32const(4 + (dst ? /** @type {number} */ (dst.value) : 0))
                .op(I32.add).localSet(registerLocal(e, 4));
            // Charged once, here at the block's depth, for every way out below:
            // a charge inside the `if` left the block's count standing, and the
            // jump's own budget or untranslated exit charged it a second time
            // (+2 a spent budget for `inc edx; ret`).
            e.charge();
            // To the wasm call waiting for it first (`returnToCall`), then back
            // to a call of this region whose callee it formed in: a jump.
            if (e.context.callReturn)
            {
                returnToCall(e);
            }
            const returns = e.returnsAt(e.region.blocks[e.blockIndex].start);
            for (let i = 0; i < returns.length; i++)
            {
                const at = returns[i];
                b.localGet(Local.eip).i32const(guestOf(at)).op(I32.eq);
                e.openIf('return');
                e.countMechanism(Mechanism.RET_FORMED);
                e.jumpTo(at);
                e.close();
            }
            e.countMechanism(Mechanism.RET_LEFT);
            e.exitDynamic(Exit.UNTRANSLATED);
            e.dead = true;
            return true;
        }
        case 'leave':
            // esp <- ebp, then bp or ebp popped: a word pop merges into ebp.
            // The pop's access is checked before esp moves.
            if (isLong(e))
            {
                leaveLong(e, size === 2 ? 2 : 8);
                return true;
            }
            b.localGet(registerLocal(e, 5)).localSet(Local.addr);
            checkAccess(e, size);
            b.localGet(Local.addr).i32const(size).op(I32.add).localSet(registerLocal(e, 4));
            b.localGet(Local.addr)
                .load(size === 2 ? 'i32_16u' : 'i32', ram(e));
            writeReg(e, 5, size, false);
            return true;
        case 'loop': case 'loope': case 'loopne':
            if (isLong(e) && !instruction.prefixes.address)
            {
                b.localGet(registerLocal(e, 1)).i64const(1n).op(I64.sub)
                    .localSet(registerLocal(e, 1));
            }
            else if (isLong(e))
            {
                // ecx under the address-size prefix, rcx's high half cleared.
                getReg32(e, 1);
                b.i32const(1).op(I32.sub);
                writeReg(e, 1, 4, false);
            }
            else if (instruction.prefixes.address)
            {
                b.localGet(registerLocal(e, 1)).i32const(1).op(I32.sub).i32const(0xffff)
                    .op(I32.and);
                writeReg(e, 1, 2, false);
            }
            else
            {
                b.localGet(registerLocal(e, 1)).i32const(1).op(I32.sub)
                    .localSet(registerLocal(e, 1));
            }
            return true;
        case 'jecxz':
            return true;
        case 'bt': case 'bts': case 'btr': case 'btc':
            return bitTest(e, instruction, flagsLive);
        case 'crc32':
        {
            // CRC-32C of the source's bytes, low first, over the destination as
            // it stands (the SDM's CRC32), a bit at a time: the polynomial
            // 0x82F63B78 reflected, xored in where the bit shifted out is set.
            if (isLong(e) && (dst.size === 8 || src.size === 8))
            {
                return false;
            }
            prepare(e, src, THROUGH);
            readOp(e, src);
            b.localSet(Local.t2);
            getReg32(e, /** @type {number} */ (dst.reg));
            b.localSet(Local.t1);
            for (let i = 0; i < src.size; i++)
            {
                b.localGet(Local.t1).localGet(Local.t2);
                if (i > 0)
                {
                    b.i32const(i * 8).op(I32.shrU);
                }
                b.i32const(0xff).op(I32.and).op(I32.xor).localSet(Local.t1);
                for (let bit = 0; bit < 8; bit++)
                {
                    b.localGet(Local.t1).i32const(1).op(I32.shrU);
                    b.i32const(0).localGet(Local.t1).i32const(1).op(I32.and).op(I32.sub)
                        .i32const(0x82f63b78 | 0).op(I32.and);
                    b.op(I32.xor).localSet(Local.t1);
                }
            }
            b.localGet(Local.t1);
            writeReg(e, /** @type {number} */ (dst.reg), 4, false);
            return true;
        }
        case 'bswap':
            if (size === 8)
            {
                swapQuad(e, /** @type {number} */ (dst.reg));
                return true;
            }
            getReg32(e, /** @type {number} */ (dst.reg));
            b.localSet(Local.t1);
            b.localGet(Local.t1).i32const(24).op(I32.shrU);
            b.localGet(Local.t1).i32const(8).op(I32.shrU).i32const(0xff00).op(I32.and).op(I32.or);
            b.localGet(Local.t1).i32const(8).op(I32.shl).i32const(0xff0000).op(I32.and).op(I32.or);
            b.localGet(Local.t1).i32const(24).op(I32.shl).op(I32.or);
            writeReg(e, /** @type {number} */ (dst.reg), 4, false);
            return true;
        case 'movs': case 'stos': case 'lods': case 'cmps': case 'scas':
            return stringInstruction(e, instruction);
        case 'out':
            if (instruction.opcode === 'ef' && src.size === 4 && e.context.trapPort !== undefined)
            {
                // To the trap port: the host's own call channel. The state
                // block is written back complete by the exit, the host runs
                // the handler the port write would have reached, and the
                // program resumes past the instruction -- or wherever the
                // handler put EIP. Any other port is the other executor's.
                getReg32(e, 2);
                b.i32const(0xffff).op(I32.and).i32const(e.context.trapPort).op(I32.ne);
                e.openIf('port');
                e.exitBefore(instruction.eip, Exit.UNTRANSLATED);
                e.close();
                // Without the import, or in a region where the x87 and MMX
                // views of the registers meet, the exit past the instruction,
                // which the host answers the same.
                if (e.context.trap === undefined || e.x87.hasMmx)
                {
                    e.exitAt(nextOf(instruction), Exit.TRAP);
                    e.dead = true;
                    return true;
                }
                if (e.x87.active)
                {
                    // The x87 registers back in their own locals and written
                    // back with the rest, the handler run, everything taken
                    // back -- and the region leaves for wherever EIP is, past
                    // the write or where the handler moved it: the handler may
                    // have popped or pushed (a double handed back in ST0), and
                    // the code after the write is compiled for the top the
                    // tracker followed. The transfer finds the code for the top
                    // the machine has, where the exit to the host's loop cost
                    // a round of it for every call.
                    e.charge();
                    b.i32const(nextOf(instruction)).localSet(Local.eip);
                    x87Normalise(e);
                    e.storeState();
                    e.resetRun();
                    getReg32(e, 0);
                    b.call(e.context.trap).localSet(Local.t1);
                    e.loadState();
                    x87Reloaded(e);
                    atState(e.context, b).loadAt('i32', e.layout.eip).localSet(Local.eip);
                    endTurnIfAsked(e);
                    e.exitDynamic(Exit.UNTRANSLATED);
                    e.dead = true;
                    return true;
                }
                // From here: the state block written back with EIP past the
                // instruction and the count charged, the host's handler run,
                // the state taken back -- the handler's answer is in it --
                // and the program going on after the write unless the
                // handler moved EIP, in which case the region leaves there.
                e.charge();
                b.i32const(nextOf(instruction)).localSet(Local.eip);
                e.storeState();
                e.resetRun();
                getReg32(e, 0);
                // The state taken back once, before the test: both ways need it.
                b.call(e.context.trap).localSet(Local.t1);
                e.loadState();
                b.localGet(Local.t1);
                e.openGuard('moved');
                atState(e.context, b).loadAt('i32', e.layout.eip).localSet(Local.eip);
                endTurnIfAsked(e);
                e.exitDynamic(Exit.UNTRANSLATED);
                e.close();
                e.checkFrameAssumptions(nextOf(instruction));
                e.trapped = true;
                return true;
            }
            return false;
        case 'cmpxchg8b':
            return cmpxchg8b(e, instruction, flagsLive);
        case 'cmpxchg16b':
            return cmpxchg16b(e, instruction, flagsLive);
        case 'daa': case 'das': case 'aaa': case 'aas': case 'aam': case 'aad':
            return decimal(e, instruction);
        case 'int3': case 'int': case 'into':
            // Left to the interpreter, before the instruction: a trap taken
            // past it would be skipped by a host that re-executes the
            // instruction to raise it, and the interpreter raises the
            // software interrupt as the fault the host delivers.
            e.exitBefore(instruction.eip, Exit.UNTRANSLATED);
            e.dead = true;
            return true;
        case 'ud2': case 'ud1':
            e.exitBefore(instruction.eip, Exit.FAULT, 6);
            e.dead = true;
            return true;
        case 'salc':
            e.pushFlag(CF);
            b.localSet(Local.t1);
            b.i32const(0).localGet(Local.t1).op(I32.sub).i32const(0xff).op(I32.and);
            writeReg(e, 0, 1, false);
            return true;
        case 'mov':
            if (dst.kind === 'seg')
            {
                // Flat segments: a load of a segment register changes no base
                // this engine keeps (fs's is the thread block's, set by the
                // host), and the selector reads back as the constant below.
                return true;
            }
            if (src.kind === 'seg')
            {
                // A segment register read into a register clears the upper half
                // unless the operand-size prefix asks for a word; into memory it
                // writes its word.
                const target = dst.kind === 'reg' && !instruction.prefixes.operand
                    ? { ...dst, size: 4 } : dst;
                prepare(e, dst, THROUGH);
                writeOp(e, target, SELECTORS[/** @type {number} */ (src.reg)]);
                return true;
            }
            if (dst.kind === 'mem')
            {
                prepare(e, dst, STORE_ONLY);
            }
            else
            {
                prepare(e, src, THROUGH);
            }
            writeOp(e, dst, src, src.kind === 'reg' || src.kind === 'mem');
            return true;
        case 'push':
            if (dst.kind === 'mem')
            {
                prepare(e, dst, THROUGH);
            }
            if (dst.kind === 'seg')
            {
                b.i32const(SELECTORS[/** @type {number} */ (dst.reg)]);
            }
            else
            {
                readOp(e, dst);
            }
            push(e, dst.kind === 'seg' ? size : dst.size);
            return true;
        case 'movnti':
            // A non-temporal store is a store.
            prepare(e, dst, THROUGH);
            writeOp(e, dst, src);
            return true;
        default:
            return emitValueCase(e, instruction, flagsLive);
    }
}

/**
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 * @returns {boolean}
 */
function emitValueCase(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], src = operands[1];
    switch (op)
    {
        case 'sldt':
        case 'str':
        case 'smsw':
        {
            const value = instruction.op === 'sldt' ? SYSTEM_TABLES.ldt
                : instruction.op === 'str' ? SYSTEM_TABLES.tr : SYSTEM_TABLES.cr0 & 0xffff;
            prepare(e, dst, THROUGH);
            writeOp(e, dst, value);
            return true;
        }
        case 'movzx':
        {
            prepare(e, src, THROUGH);
            const offset = beginWrite(e, dst);
            readOp(e, src);
            if (dst.size === 8)
            {
                b.op(I64.extendU);
            }
            finishWrite(e, dst, offset, true);
            return true;
        }
        case 'movsx':
        {
            prepare(e, src, THROUGH);
            const offset = beginWrite(e, dst);
            readOp(e, src);
            b.op(src.size === 1 ? I32_EXTRA.extend8s : I32_EXTRA.extend16s);
            if (dst.size === 8)
            {
                b.op(I64.extendS);
            }
            finishWrite(e, dst, offset);
            return true;
        }
        case 'movsxd':
        {
            // A dword sign-extended into a quadword; into a dword (no REX.W) a move.
            prepare(e, src, THROUGH);
            const offset = beginWrite(e, dst);
            readOp(e, src);
            if (dst.size === 8)
            {
                b.op(I64.extendS);
            }
            finishWrite(e, dst, offset, true);
            return true;
        }
        case 'lea':
        {
            const offset = beginWrite(e, dst);
            if (dst.size === 8)
            {
                emitAddress64(e, src, false);
            }
            else
            {
                emitAddress(e, src, false);
            }
            finishWrite(e, dst, offset);
            return true;
        }
        case 'xchg':
        {
            const held = size === 8 ? Local.t64b : Local.t1;
            prepare(e, dst.kind === 'mem' ? dst : src, THROUGH);
            readOp(e, dst);
            b.localSet(held);
            writeOp(e, dst, src, true);
            writeOp(e, src, size === 8 ? HELD_64 : HELD_32, true);
            return true;
        }
        case 'inc': case 'dec':
        {
            // CF stays: with the flags live the word takes the CF of the record
            // before (the rest the record replaces) and the record takes op1 --
            // nothing between the two leaves; with them dead a pending record
            // (whose CF a later reader may still fold) must keep its operands,
            // so the value goes through a scratch local instead.
            const value = flagsLive ? Local.op1 : Local.t1;
            // Only when CF itself is read before something writes it again.
            if (flagsLive && (e.flagsAfter & CF) !== 0)
            {
                e.carryIntoWord();
            }
            prepare(e, dst, THROUGH);
            readOp(e, dst);
            if (value === Local.op1)
            {
                setOperand(e, value, size);
            }
            else if (size === 8)
            {
                b.localSet(Local.t64b);
            }
            else
            {
                b.localSet(value);
            }
            const offset = beginWrite(e, dst);
            if (value === Local.op1)
            {
                getOperand(e, value, size);
            }
            else
            {
                b.localGet(size === 8 ? Local.t64b : value);
            }
            if (size === 8)
            {
                b.i64const(1n).op(op === 'inc' ? I64.add : I64.sub);
            }
            else
            {
                b.i32const(1).op(op === 'inc' ? I32.add : I32.sub);
            }
            mask(e, size);
            if (flagsLive)
            {
                e.record(op === 'inc' ? Kind.INC : Kind.DEC, size);
            }
            finishWrite(e, dst, offset);
            return true;
        }
        case 'neg':
        {
            prepare(e, dst, THROUGH);
            readOp(e, dst);
            setOperand(e, Local.op2, size);
            const offset = beginWrite(e, dst);
            if (size === 8)
            {
                b.i64const(0n).localGet(Local.op2).op(I64.sub);
            }
            else
            {
                b.i32const(0);
                getOperand(e, Local.op2, size);
                b.op(I32.sub);
            }
            mask(e, size);
            if (flagsLive)
            {
                e.record(Kind.NEG, size);
            }
            finishWrite(e, dst, offset);
            return true;
        }
        case 'not':
        {
            prepare(e, dst, THROUGH);
            const offset = beginWrite(e, dst);
            readOp(e, dst);
            if (size === 8)
            {
                b.i64const(-1n).op(I64.xor);
            }
            else
            {
                b.i32const(-1).op(I32.xor);
            }
            mask(e, size);
            finishWrite(e, dst, offset);
            return true;
        }
        case 'pop':
            if (dst.kind === 'seg')
            {
                // As `mov` to a segment register: the value goes nowhere.
                b.localGet(registerLocal(e, 4)).i32const(size).op(I32.add)
                    .localSet(registerLocal(e, 4));
                return true;
            }
            // The value is read before the increment, and the write comes
            // after it: `pop esp` then holds the value, `pop [esp+x]`
            // addresses with the incremented esp -- folded into the
            // displacement, so the destination is checked before esp moves
            // and a fault on it leaves the pop undone.
            stackAccess(e, dst.size);
            {
                const popped = dst.size === 8 ? Local.t64b : Local.t1;
                const value = dst.size === 8 ? HELD_64 : HELD_32;
                const run = stackRun(e, 'pop');
                if (run !== null)
                {
                    // A run of pops reads each off esp as the run found it,
                    // which moves once, at the last (`stackRun`).
                    b.localGet(registerLocal(e, 4))
                        .load('i32', ram(e, run.offset)).localSet(popped);
                    if (run.last)
                    {
                        addStack(e, run.moves);
                    }
                    writeOp(e, dst, value);
                    return true;
                }
                b.localGet(Local.addr).load(dst.size === 8 ? 'i64'
                    : dst.size === 2 ? 'i32_16u' : 'i32', ram(e))
                    .localSet(popped);
                if (dst.kind === 'mem')
                {
                    // The same operand to both: its address, the incremented
                    // esp's, is the one the store goes to however it is taken.
                    const moved = dst.base === 4
                        ? { ...dst, disp: ((dst.disp ?? 0) + dst.size) | 0 } : dst;
                    prepare(e, moved, STORE_ONLY);
                    writeOp(e, moved, value);
                    addStack(e, dst.size);
                    return true;
                }
                addStack(e, dst.size);
                writeOp(e, dst, value);
            }
            return true;
        case 'pushad':
        {
            // The original esp is pushed in its slot; `push` scratches t2, so it
            // is kept in t1. With a 66 prefix the eight are words. The whole
            // span is checked first so a fault leaves nothing pushed.
            b.localGet(registerLocal(e, 4)).localSet(Local.t1);
            b.localGet(registerLocal(e, 4)).i32const(8 * size).op(I32.sub).localSet(Local.addr);
            checkAccess(e, 8 * size);
            for (let r = 0; r < 8; r++)
            {
                b.localGet(r === 4 ? Local.t1 : registerLocal(e, r));
                push(e, size);
            }
            return true;
        }
        case 'pushf':
            e.materialise();
            b.localGet(Local.flags).i32const(2).op(I32.or);
            if (size === 8)
            {
                b.op(I64.extendU);
            }
            push(e, size);
            return true;
        case 'call':
        {
            const next = nextOf(instruction);
            if (dst.kind !== 'rel')
            {
                // The target is read before the push moves esp (`call [esp+8]`
                // names the caller's frame) and held in a local the push does
                // not use: `count` is a shift's or a string instruction's own
                // and free between instructions; t2 is the push's scratch.
                prepare(e, dst, THROUGH);
                readOp(e, dst);
                if (farPastPrediction(e) || farCall(e))
                {
                    b.localTee(LONG_WIDE).op(I64.wrap);
                    if (farPastPrediction(e) && e.blockRetired - e.blockCarried === 1)
                    {
                        // Its far exit leaves at the block's start, which then
                        // must not be an entry (`exitBefore`).
                        e.leaving.add(e.blockIndex);
                    }
                }
                else
                {
                    nearTarget(e, instruction);
                }
                b.localSet(Local.count);
            }
            if (isLong(e))
            {
                b.i64const(codeAddress(e, next));
                push(e, 8);
            }
            else
            {
                b.i32const(next);
                push(e, 4);
            }
            if (instruction.thunk !== undefined)
            {
                // A call to an import thunk, formed as the call through its slot
                // (`thunkCall` in region.js): the thunk's jump has run too, for
                // every way on from here; a slot read or a push that faults
                // left before the call.
                e.blockRetired++;
            }
            if (dst.kind !== 'rel' && farCall(e) && !farPastPrediction(e))
            {
                // Pushed: a target in the other block leaves for it, the call made.
                b.localGet(LONG_WIDE);
                outsideBlock(e);
                e.openGuard('far', EMPTY);
                leaveFarCall(e, instruction);
                e.close();
            }
            if (dst.kind === 'rel' && dst.target === next && !instruction.prefixes.operand)
            {
                // `call $+5`: the push, and the block goes on (`exitOf`).
                return true;
            }
            if (dst.kind === 'rel'
                && e.labels.has(e.wayAt(/** @type {number} */ (dst.target))))
            {
                // The callee is a block of this region: the block's exit jumps
                // there. A push into code leaves first, at the callee.
                e.countMechanism(Mechanism.CALL_FORMED);
                if (e.staleCheck)
                {
                    e.staleCheck = false;
                    emitStaleExit(e, /** @type {number} */ (dst.target));
                }
                return true;
            }
            if (e.callReturn && e.labels.has(e.wayAt(next))
                && !(dst.kind !== 'rel' && e.region.blocks[e.blockIndex].exit.predicted)
                && (!e.x87.active || e.x87.current !== null))
            {
                if (dst.kind !== 'rel')
                {
                    profileCall(e, instruction.eip);
                }
                callAndReturn(e, next,
                    dst.kind === 'rel' ? /** @type {number} */ (dst.target) : null,
                    dst.kind === 'rel' ? Mechanism.CALL_REL : Mechanism.CALL_INDIRECT);
                return true;
            }
            if (dst.kind === 'rel')
            {
                e.countMechanism(Mechanism.CALL_LEFT);
                countApart(e);
                e.exitAt(/** @type {number} */ (dst.target), Exit.UNTRANSLATED);
            }
            else
            {
                // Sampled past the prediction: a call it takes costs nothing more,
                // and the samples are the calls that still leave.
                predictCall(e);
                if (farPastPrediction(e))
                {
                    // Pushed already: a far target leaves with rsp put back,
                    // the slot below it written as the interpreter writes it.
                    b.localGet(LONG_WIDE);
                    outsideBlock(e);
                    e.openGuard('far', EMPTY);
                    leaveFarCall(e, instruction);
                    e.close();
                }
                profileCall(e, instruction.eip);
                e.countMechanism(Mechanism.CALL_LEFT);
                countApart(e);
                b.localGet(Local.count).localSet(Local.eip);
                e.exitDynamic(Exit.UNTRANSLATED);
            }
            e.dead = true;
            return true;
        }
        case 'enter':
        {
            if (/** @type {number} */ (src.value) !== 0)
            {
                return false;
            }
            // With a 66 prefix: bp is pushed as a word and only bp is written.
            // (The instruction's own size is its imm16's; the prefix decides.)
            const width = instruction.prefixes.operand ? 2 : 4;
            b.localGet(registerLocal(e, 5));
            push(e, width);
            b.localGet(registerLocal(e, 4));
            writeReg(e, 5, width, false);
            b.localGet(registerLocal(e, 4)).i32const(/** @type {number} */ (dst.value)).op(I32.sub)
                .localSet(registerLocal(e, 4));
            return true;
        }
        case 'bsf': case 'bsr':
        {
            if (size === 8)
            {
                return bitScanQuad(e, instruction, flagsLive);
            }
            prepare(e, src, THROUGH);
            readOp(e, src);
            b.localSet(Local.t1);
            if (flagsLive)
            {
                e.eagerWrite(ZF);
                b.localGet(Local.t1).op(I32.eqz);
                e.openIf('zero', EMPTY);
                b.localGet(Local.flags).i32const(ZF).op(I32.or).localSet(Local.flags);
                b.op(0x05); // else
            }
            else
            {
                // A zero source leaves the destination as it was.
                b.localGet(Local.t1);
                e.openIf('nonzero', EMPTY);
            }
            const offset = beginWrite(e, dst);
            b.localGet(Local.t1);
            if (op === 'bsf')
            {
                b.op(I32_EXTRA.ctz);
            }
            else
            {
                b.op(I32_EXTRA.clz).i32const(31).op(I32.xor);
            }
            finishWrite(e, dst, offset);
            e.close();
            return true;
        }
        case 'movbe':
        {
            // A load or a store with its bytes reversed.
            if (isLong(e) && size === 8)
            {
                return false;
            }
            prepare(e, src);
            if (dst.kind === 'mem')
            {
                prepare(e, dst, STORE_ONLY);
            }
            const offset = beginWrite(e, dst);
            readOp(e, src);
            b.localSet(Local.t1);
            if (size === 2)
            {
                b.localGet(Local.t1).i32const(8).op(I32.shrU).i32const(0xff).op(I32.and);
                b.localGet(Local.t1).i32const(8).op(I32.shl).i32const(0xff00).op(I32.and)
                    .op(I32.or);
            }
            else
            {
                b.localGet(Local.t1).i32const(24).op(I32.shrU);
                b.localGet(Local.t1).i32const(8).op(I32.shrU).i32const(0xff00).op(I32.and)
                    .op(I32.or);
                b.localGet(Local.t1).i32const(8).op(I32.shl).i32const(0xff0000).op(I32.and)
                    .op(I32.or);
                b.localGet(Local.t1).i32const(24).op(I32.shl).op(I32.or);
            }
            finishWrite(e, dst, offset);
            return true;
        }
        case 'cmpxchg':
            prepare(e, dst, THROUGH);
            readOp(e, /** @type {Operand} */ ({ kind: 'reg', reg: 0, size }));
            setOperand(e, Local.op1, size);
            readOp(e, dst);
            setOperand(e, Local.op2, size);
            getOperand(e, Local.op1, size);
            getOperand(e, Local.op2, size);
            b.op(opsOf(size).sub);
            mask(e, size);
            e.record(Kind.SUB, size);
            b.op(size === 8 ? I64.eqz : I32.eqz);
            e.openIf('equal', EMPTY);
            writeOp(e, dst, src, true);
            b.op(0x05);
            // Unequal, the accumulator takes the operand; in long mode a dword
            // one clears rax's high half, and the destination is not written.
            getOperand(e, Local.op2, size);
            writeReg(e, 0, size, false, true);
            e.close();
            return true;
        case 'arpl':
        {
            // If the destination selector's RPL is below the source's, it is
            // raised to it and ZF is set; otherwise ZF is clear.
            prepare(e, dst, THROUGH);
            readOp(e, dst);
            b.localSet(Local.t1);
            readOp(e, src);
            b.i32const(3).op(I32.and).localSet(Local.t2);
            e.eagerWrite(ZF);
            b.localGet(Local.t1).i32const(3).op(I32.and).localGet(Local.t2).op(I32.ltU);
            e.openIf('raise', EMPTY);
            const offset = beginWrite(e, dst);
            b.localGet(Local.t1).i32const(~3).op(I32.and).localGet(Local.t2).op(I32.or);
            finishWrite(e, dst, offset);
            b.localGet(Local.flags).i32const(ZF).op(I32.or).localSet(Local.flags);
            e.close();
            return true;
        }
        default:
            if (instruction.cc !== undefined)
            {
                if (op.startsWith('set'))
                {
                    prepare(e, dst);
                    const offset = beginWrite(e, dst);
                    e.pushCondition(/** @type {number} */ (instruction.cc));
                    finishWrite(e, dst, offset);
                    return true;
                }
                if (op.startsWith('cmov'))
                {
                    if (isLong(e))
                    {
                        moveIfLong(e, instruction);
                        return true;
                    }
                    prepare(e, src, THROUGH);
                    readOp(e, src);
                    b.localSet(Local.t1);
                    if (src.kind === 'mem')
                    {
                        // A select of what the read loaded anyway: the host makes
                        // a conditional move of it, where a branch over the write
                        // left two paths whose register merges a loop paid on
                        // both (cork-bench tree -1.7 %). From a register it stays
                        // a branch: the host holds the source live for its move
                        // across the loop, a clamp's constant too, and spilled
                        // others for it (game +4.3 %).
                        const offset = beginWrite(e, dst);
                        b.localGet(Local.t1);
                        readOp(e, dst);
                        e.pushCondition(/** @type {number} */ (instruction.cc));
                        b.select();
                        finishWrite(e, dst, offset);
                        return true;
                    }
                    e.pushCondition(/** @type {number} */ (instruction.cc));
                    e.openIf('move', EMPTY);
                    writeOp(e, dst, HELD_32);
                    e.close();
                    return true;
                }
                if (op.startsWith('j'))
                {
                    return true; // the block's exit branches
                }
            }
            if (isX87(instruction))
            {
                return emitX87(e, instruction, flagsLive);
            }
            return emitSimd(e, instruction, flagsLive);
    }
}

/** @param {E} e @param {Instruction} instruction */
function leaveFarCall(e, instruction){
    openBeyond(e, LONG_WIDE);
    addStack(e, 8);
    e.exitBefore(instruction.eip, Exit.UNTRANSLATED, RARE);
    if (closeBeyond(e))
    {
        e.exitFar(LONG_WIDE);
    }
}

/**
 * A code address as RIP holds it: the translator's, an offset in the code
 * block, from the block's start (`codeBase`, 0 in 4 GiB).
 *
 * @param {E} e @param {number} at
 */
const codeAddress = (e, at)=>at + (e.layout.codeBase ?? 0);

/**
 * Pushes, as an i32, whether the i64 code address on the stack lies outside
 * the code block (`codeBase`): its high half not the block's.
 *
 * @param {E} e
 */
const outsideBlock = e=>e.b.i64const(32n).op(I64.shrU)
    .i64const(Math.floor((e.layout.codeBase ?? 0) / 2 ** 32)).op(I64.ne);

/**
 * Inside the guard of a target outside the code block, in the i64 local
 * `local`: what follows, up to `closeBeyond`, leaves before the instruction for
 * a target past the space, or any target in long mode's 4 GiB, which has no
 * other block.
 *
 * @param {E} e @param {number} local
 */
function openBeyond(e, local){
    if (e.layout.space !== undefined)
    {
        e.b.localGet(local).i64const(e.layout.space).op(I64.geU);
        e.openIf('beyond');
    }
}

/**
 * Whether the space has another block the target may lie in: the instruction is then
 * finished and left by a far exit (`exitFar`), which the host takes into that block's
 * runtime.
 *
 * @param {E} e
 */
function closeBeyond(e){
    if (e.layout.space === undefined)
    {
        return false;
    }
    e.close();
    return true;
}

/**
 * An indirect jump's or call's target, read, as the dword EIP the region
 * keeps: in long mode one past the window leaves before the instruction,
 * for the interpreter to take it where it goes.
 *
 * @param {E} e @param {Instruction} instruction
 */
function nearTarget(e, instruction){
    if (!isLong(e))
    {
        return;
    }
    const { b } = e;
    b.localTee(LONG_WIDE);
    outsideBlock(e);
    e.openGuard('far', EMPTY);
    openBeyond(e, LONG_WIDE);
    e.exitBefore(instruction.eip, Exit.UNTRANSLATED, RARE);
    if (closeBeyond(e))
    {
        e.exitFar(LONG_WIDE);
    }
    e.close();
    b.localGet(LONG_WIDE).op(I64.wrap);
}

/**
 * Long mode's ret. A return to a call of this region whose callee it formed
 * in, or to the call a wasm call waits at (`returnToCall`), is the quadword
 * compared with the call's own address, which says too that it lies inside
 * the 4 GiB window: each such way moves rsp and charges the block itself, and
 * only a return that matches none is tested against the window, before
 * either, faulting past it where the interpreter takes it.
 *
 * @param {E} e @param {Instruction} instruction
 */
function returnLong(e, instruction){
    const { b } = e;
    const dst = instruction.operands[0];
    const popped = 8 + (dst ? /** @type {number} */ (dst.value) : 0);
    stackAccess(e, 8);
    b.localGet(Local.addr).load('i64', ram(e)).localTee(Local.t64b)
        .op(I64.wrap).localSet(Local.eip);
    // The wasm call waiting for it first, as `ret`'s 32-bit form does.
    if (e.context.callReturn)
    {
        returnToCall(e, popped);
    }
    const returns = e.returnsAt(e.region.blocks[e.blockIndex].start);
    for (let i = 0; i < returns.length; i++)
    {
        const at = returns[i];
        b.localGet(Local.t64b).i64const(codeAddress(e, guestOf(at))).op(I64.eq);
        e.openIf('return');
        addStack(e, popped);
        // Charged here for the jump, which charges what is left again.
        e.charge();
        const retired = e.blockRetired;
        e.blockRetired = 0;
        e.countMechanism(Mechanism.RET_FORMED);
        e.jumpTo(at);
        e.blockRetired = retired;
        e.close();
    }
    b.localGet(Local.t64b);
    outsideBlock(e);
    e.openGuard('farReturn', EMPTY);
    // Past the space, #GP, or in a space past 4 GiB the interpreter's to fault; in
    // its other code block, the return made and a far exit there.
    openBeyond(e, Local.t64b);
    e.exitBefore(instruction.eip, e.layout.codeBase === undefined ? Exit.FAULT
        : Exit.UNTRANSLATED, e.layout.codeBase === undefined ? 13 : 0);
    if (closeBeyond(e))
    {
        addStack(e, popped);
        e.exitFar(Local.t64b);
    }
    e.close();
    addStack(e, popped);
    e.charge();
    e.countMechanism(Mechanism.RET_LEFT);
    e.exitDynamic(Exit.UNTRANSLATED);
    e.dead = true;
}

/**
 * Long mode's leave: rsp from rbp, then rbp (or bp) popped, the pop's access
 * checked before rsp moves.
 *
 * @param {E} e @param {number} size
 */
function leaveLong(e, size){
    const { b } = e;
    b.localGet(registerLocal(e, 5));
    windowAddress(e);
    checkAccess(e, size, { window: true });
    b.localGet(registerLocal(e, 5)).i64const(size).op(I64.add)
        .localSet(registerLocal(e, 4));
    b.localGet(Local.addr);
    if (size === 2)
    {
        b.load('i32_16u', ram(e));
    }
    else
    {
        b.load('i64', ram(e));
    }
    writeReg(e, 5, size, false, true);
}

/**
 * Long mode's cmovcc: the source read whether or not it moves, and a dword
 * destination written either way -- its own low half when the condition
 * fails -- so its high half is cleared as the processor clears it.
 *
 * @param {E} e @param {Instruction} instruction
 */
function moveIfLong(e, instruction){
    const { b } = e;
    const dst = instruction.operands[0], src = instruction.operands[1];
    const held = instruction.size === 8 ? Local.t64b : Local.t1;
    prepare(e, src, THROUGH);
    readOp(e, src);
    b.localSet(held);
    if (instruction.size === 4)
    {
        const offset = beginWrite(e, dst);
        b.localGet(held);
        readOp(e, dst);
        e.pushCondition(/** @type {number} */ (instruction.cc));
        b.select();
        finishWrite(e, dst, offset, true);
        return;
    }
    e.pushCondition(/** @type {number} */ (instruction.cc));
    e.openIf('move', EMPTY);
    const offset = beginWrite(e, dst);
    b.localGet(held);
    finishWrite(e, dst, offset, true);
    e.close();
}

/**
 * bsf/bsr of a quadword: a zero source sets ZF and leaves the destination
 * whole; otherwise the index of its lowest or highest set bit.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function bitScanQuad(e, instruction, flagsLive){
    const { b } = e;
    const dst = instruction.operands[0], src = instruction.operands[1];
    prepare(e, src, THROUGH);
    readOp(e, src);
    b.localSet(Local.t64b);
    if (flagsLive)
    {
        e.eagerWrite(ZF);
        b.localGet(Local.t64b).op(I64.eqz);
        e.openIf('zero', EMPTY);
        b.localGet(Local.flags).i32const(ZF).op(I32.or).localSet(Local.flags);
        b.op(0x05); // else
    }
    else
    {
        b.localGet(Local.t64b).i64const(0n).op(I64.ne);
        e.openIf('nonzero', EMPTY);
    }
    const offset = beginWrite(e, dst);
    b.localGet(Local.t64b);
    if (instruction.op === 'bsf')
    {
        b.op(I64.ctz);
    }
    else
    {
        b.op(I64.clz).i64const(63n).op(I64.xor);
    }
    finishWrite(e, dst, offset, true);
    e.close();
    return true;
}

/**
 * bswap of a quadword: the two dwords swapped, each byte-swapped.
 *
 * @param {E} e @param {number} reg
 */
function swapQuad(e, reg){
    const { b } = e;
    const local = registerLocal(e, reg);
    /** Pushes one half byte-swapped, as an i32. @param {bigint} from */
    const swapped = from=>{
        b.localGet(local).i64const(from).op(I64.shrU).op(I64.wrap).localTee(Local.t1)
            .i32const(24).op(I32.shrU);
        b.localGet(Local.t1).i32const(8).op(I32.shrU).i32const(0xff00).op(I32.and).op(I32.or);
        b.localGet(Local.t1).i32const(8).op(I32.shl).i32const(0xff0000).op(I32.and).op(I32.or);
        b.localGet(Local.t1).i32const(24).op(I32.shl).op(I32.or);
        b.op(I64.extendU);
    };
    swapped(0n);
    b.i64const(32n).op(I64.shl);
    swapped(32n);
    b.op(I64.or).localSet(local);
}

// --- operands ---

/**
 * The address of a memory operand the code fixes - no register in it, no
 * segment base - or -1.
 *
 * @param {E} e @param {Operand} operand
 */
function fixedAddress(e, operand){
    if ((operand.base ?? -1) >= 0 || (operand.index ?? -1) >= 0 || operand.addressSize === 16
        || operand.segment === 4 || operand.segment === 5)
    {
        return -1;
    }
    const address = (operand.disp ?? 0) + (operand.rip ? e.layout.codeBase ?? 0 : 0);
    if (address >= 0 && address < 2 ** 32)
    {
        return address;
    }
    return address < 0 && !isLong(e) ? address >>> 0 : -1;
}

/**
 * Computes a memory operand's address into the `addr` local, once. Only the call knows
 * whether the code after it asks for that local: `through` where it does not, every
 * access going by `accessAddress`, and then an address off esp that no test asks for
 * either (`addressUnasked`) is not computed.
 *
 * @param {E} e @param {Operand} operand
 * @param {{ store?: boolean, through?: boolean }} [options]  `store` when the operand is
 *     only written and its `writeOp` follows with no exit between
 */
export function prepare(e, operand, options){
    if (operand.kind === 'mem')
    {
        // Through esp, the stack's delta (`armStack`); at an address the code fixes,
        // its frame's (`armFixed`).
        e.stackNext = operand.base === 4 && (operand.index ?? -1) < 0
            && operand.segment !== 4 && operand.segment !== 5
            && operand.addressSize !== (isLong(e) ? 32 : 16);
        e.fixedNext = fixedAddress(e, operand);
        if (!isLong(e))
        {
            if (options?.through !== true || stackOffset(e, operand) === null
                || !addressUnasked(e, operand.size, options.store === true))
            {
                emitAddress(e, operand, true);
                e.b.localSet(Local.addr);
            }
            else
            {
                leftUnwritten(e, Local.addr);
            }
        }
        else
        {
            const held = windowed(e, operand, options?.store === true);
            HELD_ACCESS.store = options?.store === true;
            HELD_ACCESS.window = held === 'window';
            HELD_ACCESS.whole = held !== 'low';
            checkAccess(e, operand.size, HELD_ACCESS);
            return;
        }
        checkAccess(e, operand.size, options);
    }
}

/** `prepare`'s options of a long-mode access, which `checkAccess` reads as it starts. */
const HELD_ACCESS = { store: false, window: false, whole: false };

/**
 * Pushes the address an access of `operand`, its address in `addr`, loads or
 * stores at and answers the offset the access takes: off esp alone, where the
 * plan's window test covered it (`stackOffset`), esp itself and the
 * displacement as the access's own offset; `addr` otherwise.
 *
 * @param {E} e @param {Operand} operand
 * @returns {number}
 */
export function accessAddress(e, operand){
    const disp = stackOffset(e, operand);
    if (disp === null)
    {
        e.b.localGet(Local.addr);
        return e.layout.ramBase;
    }
    e.b.localGet(registerLocal(e, 4));
    return e.layout.ramBase + disp;
}

/**
 * The displacement an access off esp alone takes as its own offset, or null:
 * one the memory plan took (`planned`), whose address is the sum `prepare`
 * left in `addr` and nothing more, its displacement under 64 KiB and not
 * negative. Every such access then adds its displacement to one address the
 * host's compiler makes of esp for all of them -- an arm64 load or store
 * takes a register and a small offset, not two registers and an offset --
 * where each added it to esp first, an instruction an access. The sum is not
 * wrapped at 4 GiB: it differs from the processor's only with esp in the top
 * 64 KiB, which no thread's stack is. Off another register it would differ
 * for a pointer in the top 64 KiB too, where a read finds the null page
 * through a wrapped sum and this one would trap.
 *
 * @param {E} e @param {Operand} operand
 * @returns {number | null}
 */
function stackOffset(e, operand){
    const disp = operand.disp ?? 0;
    return operand.kind === 'mem' && operand.base === 4 && (operand.index ?? -1) < 0
        && operand.addressSize !== 16 && operand.segment !== 4 && operand.segment !== 5
        && !isLong(e) && e.memPlan?.access != null && disp >= 0 && disp < 0x10000
        ? disp : null;
}

/**
 * Long mode's address of a memory operand into `addr`: one no register moves
 * (a RIP-relative one, an absolute one) decided here -- past the 4 GiB window
 * the access faults, inside it the address is a constant -- and any other
 * computed in i64 and tested against the window (`windowAddress`).
 *
 * A read left untested (`wrapsRead`) takes the address's low 32 bits as it is,
 * wrapped into RAM as a 32-bit one is, with no test of the window.
 *
 * @param {E} e @param {Operand} operand @param {boolean} store
 * @returns {'window' | 'whole' | 'low'}  `window` where its `checkAccess` tests the window
 *     too; `whole` where, in a space, `whole` holds the address and `addr` its low half;
 *     `low` where `addr` alone does (`checkAccess`'s `window` and `whole`)
 */
function windowed(e, operand, store){
    const { b } = e;
    const size = Math.max(operand.size, 1);
    // A space's whole address finds a frame and pages: a read left untested asks neither
    // where its delta is known.
    const unasked = wrapsRead(e, store) && armsKnown(e, size);
    const moved = (operand.base ?? -1) >= 0 || (operand.index ?? -1) >= 0
        || operand.segment === 4 || operand.segment === 5;
    if (!moved)
    {
        const disp = (operand.disp ?? 0) + (operand.rip ? e.layout.codeBase ?? 0 : 0);
        if (disp < 0 || disp + size > (e.layout.space ?? 2 ** 32))
        {
            e.exitBefore(e.current.eip, Exit.FAULT, 13);
        }
        b.i32const(disp | 0).localSet(Local.addr);
        if (e.space !== null)
        {
            if (unasked)
            {
                leftUnwritten(e, e.space.whole);
            }
            else
            {
                // A space's: the constant whole, past 4 GiB for an image there.
                b.i64const(disp).localSet(e.space.whole);
            }
            return 'whole';
        }
        return 'low';
    }
    if (e.space !== null && plannedDelta(e, store) < 0
        && (e.memPlan?.access != null || wrapsRead(e, store)))
    {
        // A space's access a window test covered whose group found no frame, or a read
        // left untested: its whole address, where its frame and pages are found, any
        // past the space inside their tables (`pageIndex`) as a 4 GiB one's 32-bit sum
        // is inside RAM; its low half that 32-bit sum, which the host folds into the
        // access where a cut of the whole took an instruction of its own.
        if (unasked)
        {
            leftUnwritten(e, e.space.whole);
        }
        else
        {
            emitAddress64(e, operand);
            b.localSet(e.space.whole);
        }
        emitAddress(e, operand, true);
        b.localSet(Local.addr);
        return 'whole';
    }
    if (wrapsRead(e, store) || e.memPlan?.access != null)
    {
        // Untested, or a stream's window test covered it, the window included:
        // the low half alone, summed in i32, which the host's 32-bit `lea`
        // takes off the registers as they are where the quadword sum needed a
        // move to cut it. In a space too where its group's frame delta is armed,
        // which the low half adds (`planned`).
        emitAddress(e, operand, true);
        b.localSet(Local.addr);
        return 'low';
    }
    emitAddress64(e, operand);
    windowAddress(e);
    return 'window';
}

/**
 * Pushes long mode's full address of a memory operand, an i64: the
 * registers', the displacement and the segment's base, wrapped to 32 bits
 * under an address-size prefix (the base past it).
 *
 * @param {E} e @param {Operand} operand @param {boolean} [withSegment]
 */
export function emitAddress64(e, operand, withSegment = true){
    const { b } = e;
    let pushed = false;
    if ((operand.base ?? -1) >= 0)
    {
        b.localGet(registerLocal(e, /** @type {number} */ (operand.base)));
        pushed = true;
    }
    if ((operand.index ?? -1) >= 0)
    {
        b.localGet(registerLocal(e, /** @type {number} */ (operand.index)));
        const scale = operand.scale ?? 1;
        if (scale > 1)
        {
            b.i64const(Math.log2(scale)).op(I64.shl);
        }
        if (pushed)
        {
            b.op(I64.add);
        }
        pushed = true;
    }
    const disp = (operand.disp ?? 0) + (operand.rip ? e.layout.codeBase ?? 0 : 0);
    if (disp !== 0 || !pushed)
    {
        b.i64const(disp);
        if (pushed)
        {
            b.op(I64.add);
        }
    }
    if (operand.addressSize === 32)
    {
        b.i64const(0xffffffffn).op(I64.and);
    }
    if (withSegment && (operand.segment === 4 || operand.segment === 5))
    {
        atState(e.context, b).load('i64',
            { offset: operand.segment === 4 ? e.layout.fsBase : /** @type {number} */ (e.layout.gsBase) })
            .op(I64.add);
    }
}

/**
 * Pushes the guest address of a memory operand.
 *
 * @param {E} e @param {Operand} operand
 * @param {boolean} withSegment  add the fs base for an `fs:` operand
 */
export function emitAddress(e, operand, withSegment){
    const { b } = e;
    let pushed = false;
    const wrap = isLong(e);
    if ((operand.base ?? -1) >= 0)
    {
        b.localGet(registerLocal(e, /** @type {number} */ (operand.base)));
        if (wrap)
        {
            b.op(I64.wrap);
        }
        pushed = true;
    }
    if ((operand.index ?? -1) >= 0)
    {
        b.localGet(registerLocal(e, /** @type {number} */ (operand.index)));
        if (wrap)
        {
            b.op(I64.wrap);
        }
        const scale = operand.scale ?? 1;
        if (scale > 1)
        {
            b.i32const(Math.log2(scale)).op(I32.shl);
        }
        if (pushed)
        {
            b.op(I32.add);
        }
        pushed = true;
    }
    const disp = operand.disp ?? 0;
    if (disp !== 0 || !pushed)
    {
        b.i32const(disp);
        if (pushed)
        {
            b.op(I32.add);
        }
    }
    if (operand.addressSize === 16)
    {
        b.i32const(0xffff).op(I32.and);
    }
    // Only fs has a base, the thread block's; gs adds none, as in the
    // interpreter: nothing here gives it one. Long mode's gs is the thread
    // block's there.
    if (withSegment && operand.segment === 4)
    {
        atState(e.context, b).loadAt('i32', e.layout.fsBase).op(I32.add);
    }
    else if (withSegment && wrap && operand.segment === 5)
    {
        atState(e.context, b).load('i32', { offset: /** @type {number} */ (e.layout.gsBase) })
            .op(I32.add);
    }
}

/** The load kind for a zero-extended read of `size` bytes. @param {number} size */
const loadKind = size=>(size === 1 ? 'i32_8u' : size === 2 ? 'i32_16u' : 'i32');
/** The store kind for `size` bytes. @param {number} size */
const storeKind = size=>(size === 1 ? 'i32_8' : size === 2 ? 'i32_16' : 'i32');

/**
 * Pushes an operand's value, zero-extended to i32.
 *
 * @param {E} e @param {Operand} operand
 */
export function readOp(e, operand){
    const { b } = e;
    switch (operand.kind)
    {
        case 'reg':
        {
            const reg = /** @type {number} */ (operand.reg);
            b.localGet(registerLocal(e, reg));
            if (isLong(e))
            {
                if (operand.size === 8)
                {
                    return;
                }
                b.op(I64.wrap);
            }
            if (operand.size === 1)
            {
                if (operand.high)
                {
                    b.i32const(8).op(I32.shrU);
                }
                b.i32const(0xff).op(I32.and);
            }
            else if (operand.size === 2)
            {
                b.i32const(0xffff).op(I32.and);
            }
            return;
        }
        case 'imm':
            if (operand.size === 8)
            {
                b.i64Of(/** @type {number} */ (operand.value) | 0, (operand.upper ?? 0) | 0);
                return;
            }
            b.i32const(/** @type {number} */ (operand.value));
            return;
        case 'mem':
            if (operand.size === 8)
            {
                b.localGet(Local.addr).load('i64', ram(e));
                return;
            }
            b.load(loadKind(operand.size), ramAt(accessAddress(e, operand)));
            return;
        default:
            throw new Error(`emit: cannot read a ${operand.kind} operand`);
    }
}

/**
 * A value as `writeOp` takes it: pushed by a function, read from an operand, or
 * a constant - the last two with no function made for them, as a `mov` or a `push` of
 * a register would make one for every instruction.
 *
 * @typedef {((e: E) => void) | Operand | number} Value
 */

/** A value held across a write, by width. */
const HELD_32 = (/** @type {E} */ e)=>e.b.localGet(Local.t1);
const HELD_64 = (/** @type {E} */ e)=>e.b.localGet(Local.t64b);

/** Pushes a `Value`. @param {E} e @param {Value} value */
function pushOf(e, value){
    if (typeof value === 'function')
    {
        value(e);
    }
    else if (typeof value === 'number')
    {
        e.b.i32const(value);
    }
    else
    {
        readOp(e, value);
    }
}

/**
 * Writes an operand: `pushValue` pushes the new value (any high bits are
 * masked here, unless `exact` says it has none: a load of the operand's size,
 * or a register's bytes, read as they are).
 *
 * @param {E} e @param {Operand} operand @param {Value} pushValue
 */
export function writeOp(e, operand, pushValue, exact = false){
    const offset = beginWrite(e, operand);
    pushOf(e, pushValue);
    finishWrite(e, operand, offset, exact);
}

/**
 * A store needs its address below the result. Keep only the displacement
 * across the computation so multi-step values need no closure.
 * @param {E} e @param {Operand} operand
 */
function beginWrite(e, operand){
    if (operand.kind !== 'mem')
    {
        return 0;
    }
    noteStore(e, operand.size);
    if (operand.size === 8)
    {
        e.b.localGet(Local.addr);
        return e.layout.ramBase;
    }
    return accessAddress(e, operand);
}

/** @param {E} e @param {Operand} operand @param {number} offset @param {boolean} [exact] */
function finishWrite(e, operand, offset, exact = false){
    switch (operand.kind)
    {
        case 'reg':
            writeReg(e, /** @type {number} */ (operand.reg), operand.size, operand.high === true,
                exact);
            return;
        case 'mem':
            e.b.store(operand.size === 8 ? 'i64' : storeKind(operand.size), ramAt(offset));
            return;
        default:
            throw new Error(`emit: cannot write a ${operand.kind} operand`);
    }
}

/**
 * Writes the value on the stack into a register, merging a narrow write
 * into the dword. A value `exact` has no bits past `size` bytes -- a load of
 * them, zero-extended -- and is merged as it is: the compiler does not know a
 * narrow load's range and would keep the mask.
 *
 * @param {E} e @param {number} reg @param {number} size @param {boolean} high
 * @param {boolean} [exact]
 */
export function writeReg(e, reg, size, high, exact = false){
    const { b } = e;
    const local = registerLocal(e, reg);
    if (isLong(e))
    {
        writeLongReg(e, local, size, high, exact);
        return;
    }
    if (size === 4 || !high && widenedNext(e, reg, size))
    {
        b.localSet(local);
        return;
    }
    b.localSet(Local.t0);
    b.localGet(local);
    b.i32const(size === 2 ? 0xffff0000 | 0 : high ? 0xffff00ff | 0 : 0xffffff00 | 0).op(I32.and);
    b.localGet(Local.t0);
    if (!exact)
    {
        b.i32const(size === 2 ? 0xffff : 0xff).op(I32.and);
    }
    if (size === 1 && high)
    {
        b.i32const(8).op(I32.shl);
    }
    b.op(I32.or).localSet(local);
}

/**
 * Whether an instruction soon after the current one in its block widens the
 * register's low `size` bytes into the whole register (`movzx`/`movsx` of it
 * into itself, as `setl al; movzx eax, al` or `xor dl, al; shr eax, 8;
 * movzx edx, dl`), with only plain register and immediate operations between
 * that neither name the register nor can leave: then nothing reads the bits a
 * narrow write keeps above it before they are overwritten, and the write
 * leaves them as they come -- no mask and merge, three or four machine
 * instructions a time. Not under `precise`. What is given up: a context taken
 * in between (a store into code's exit after the write) shows those bits as
 * the value left them; the widening, run anywhere, overwrites them.
 *
 * @param {E} e @param {number} reg @param {number} size
 */
function widenedNext(e, reg, size){
    const instructions = e.region.blocks[e.blockIndex]?.instructions;
    if (e.context.precise === true || e.at < 0 || instructions?.[e.at] !== e.current)
    {
        return false;
    }
    for (let k = e.at + 1; k < instructions.length && k <= e.at + WIDEN_REACH; k++)
    {
        const next = instructions[k];
        const to = next.operands[0], from = next.operands[1];
        if ((next.op === 'movzx' || next.op === 'movsx') && next.operands.length === 2
            && to.kind === 'reg' && to.size === 4 && to.reg === reg
            && from.kind === 'reg' && from.size === size && from.reg === reg && from.high !== true)
        {
            return true;
        }
        // Between them only what neither names the register nor can leave
        // (no memory, no fault, nothing it reads or writes unnamed).
        if (!PASSED_OVER.has(next.op) || next.faults !== 'none' || next.prefixes.rep
            || next.op === 'imul' && next.operands.length < 2
            || next.operands.some(operand=>operand.kind === 'reg' ? operand.reg === reg
                : operand.kind === 'mem' ? next.op !== 'lea' || operand.base === reg
                    || operand.index === reg : operand.kind !== 'imm'))
        {
            return false;
        }
    }
    return false;
}

/** How far `widenedNext` looks for the widening. */
const WIDEN_REACH = 4;
/** Instructions `widenedNext` looks past: their operands are all they touch. */
const PASSED_OVER = new Set(['mov', 'add', 'sub', 'and', 'or', 'xor', 'cmp', 'test', 'inc',
    'dec', 'not', 'neg', 'shl', 'shr', 'sar', 'lea', 'movzx', 'movsx', 'imul']);

/**
 * `writeReg` over long mode's i64 register: a quadword as it is, a dword
 * zero-extended (the processor clears the high half), a word or a byte
 * merged into the quadword.
 *
 * @param {E} e @param {number} local @param {number} size @param {boolean} high
 * @param {boolean} exact
 */
function writeLongReg(e, local, size, high, exact){
    const { b } = e;
    if (size === 8)
    {
        b.localSet(local);
        return;
    }
    if (size === 4)
    {
        b.op(I64.extendU).localSet(local);
        return;
    }
    b.localSet(Local.t0);
    b.localGet(local);
    b.i64const(size === 2 ? ~0xffffn : high ? ~0xff00n : ~0xffn).op(I64.and);
    b.localGet(Local.t0);
    if (!exact)
    {
        b.i32const(size === 2 ? 0xffff : 0xff).op(I32.and);
    }
    if (size === 1 && high)
    {
        b.i32const(8).op(I32.shl);
    }
    b.op(I64.extendU).op(I64.or).localSet(local);
}

/**
 * Masks the value on the stack to `size` bytes (nothing for a dword).
 * @param {E} e @param {number} size
 */
export function mask(e, size){
    if (size < 4)
    {
        e.b.i32const(MASKS[widthCode(size)]).op(I32.and);
    }
}

/**
 * Pushes the value already on the wasm stack. A push of esp reads it before
 * the decrement, which waits for the access check so a fault leaves esp as it was.
 *
 * @param {E} e @param {number} size
 */
function push(e, size){
    const { b } = e;
    if (isLong(e))
    {
        const rsp = registerLocal(e, 4);
        b.localSet(size === 8 ? Local.t64b : Local.t2);
        if (e.context.looseStacks === true)
        {
            // Untested as esp's pushes are (`stackAccess`).
            stackLow(e, size);
        }
        else
        {
            b.localGet(rsp).i64const(size).op(I64.sub);
            windowAddress(e);
        }
        if (!looseStackStore(e, size))
        {
            // Not loose: the window `windowAddress` left to the test.
            checkAccess(e, size, { store: true, window: true });
            noteStore(e, size);
        }
        b.localGet(Local.addr).localGet(size === 8 ? Local.t64b : Local.t2)
            .store(size === 8 ? 'i64' : storeKind(size), ram(e));
        addStack(e, -size);
        return;
    }
    b.localSet(Local.t2);
    const run = stackRun(e, 'push');
    if (run !== null && looseStackStore(e, size))
    {
        // A run of pushes stores each below esp as the run found it, which
        // moves once, at the last (`stackRun`).
        b.localGet(run.base).localGet(Local.t2)
            .store(storeKind(size), ram(e, run.offset));
        if (run.last)
        {
            b.localGet(run.base).localSet(registerLocal(e, 4));
        }
        return;
    }
    b.localGet(registerLocal(e, 4)).i32const(size).op(I32.sub).localSet(Local.addr);
    if (!looseStackStore(e, size))
    {
        checkAccess(e, size, STORE_ONLY);
        noteStore(e, size);
    }
    b.localGet(Local.addr).localGet(Local.t2)
        .store(storeKind(size), ram(e));
    b.localGet(Local.addr).localSet(registerLocal(e, 4));
}

/** The shortest run of pushes or of pops `stackRun` moves esp once for. */
const STACK_RUN = 3;

/**
 * Where the push or the pop being emitted stores or loads when it is one of a
 * run of them that moves esp once: dword pushes of a register other than esp
 * or of an immediate, ended by a direct call's push of its return address, or
 * dword pops into a register other than esp, one instruction after another in
 * the block, under loose stacks, none of them with a window test of the plan
 * before it. Nothing in such a run can leave the region -- its accesses go
 * untested, its values are registers and constants -- nor read esp, so esp
 * between them is never seen: a push's store goes to its own offset off esp
 * as it is after the run, taken once (`base`), and a pop's load to its own
 * offset off esp as it was before it, which stays until the last moves it by
 * the whole run (`moves`). Each access then adds its offset to one address
 * the host's compiler makes for them all -- an arm64 store or load takes a
 * register and a small offset -- where each moved esp first, an instruction
 * an access. Null for any other push or pop.
 *
 * @param {E} e @param {'push' | 'pop'} kind
 */
function stackRun(e, kind){
    const { emitting } = e;
    if (e.context.looseStacks !== true || isLong(e) || emitting === null)
    {
        return null;
    }
    let run = e.stackRun;
    if (run === null || run.instructions !== emitting.instructions || run.kind !== kind
        || e.at <= run.from || e.at >= run.from + run.length)
    {
        const length = stackRunLength(emitting.instructions, emitting.plan, e.at, kind);
        if (length < STACK_RUN)
        {
            return null;
        }
        run = { instructions: emitting.instructions, kind, from: e.at, length,
            base: kind === 'push' ? e.stackRunLocal() : registerLocal(e, 4) };
        e.stackRun = run;
        if (kind === 'push')
        {
            e.b.localGet(registerLocal(e, 4)).i32const(4 * length).op(I32.sub).localSet(run.base);
        }
    }
    const j = e.at - run.from;
    RUN_ACCESS.base = run.base;
    RUN_ACCESS.offset = 4 * (kind === 'push' ? run.length - 1 - j : j);
    RUN_ACCESS.last = j === run.length - 1;
    RUN_ACCESS.moves = 4 * run.length;
    return RUN_ACCESS;
}

/** What `stackRun` answers, read before it is asked again. */
const RUN_ACCESS = { base: 0, offset: 0, last: false, moves: 0 };

/**
 * How many instructions from `from` on make a run of `kind` (`stackRun`).
 *
 * @param {Instruction[]} instructions @param {import('./memory.js').WindowPlan | null} plan
 * @param {number} from @param {'push' | 'pop'} kind
 */
function stackRunLength(instructions, plan, from, kind){
    let j = from;
    for (; j < instructions.length; j++)
    {
        const { op, operands: [operand] } = instructions[j];
        if (j > from && plan?.hasChecks(j))
        {
            break;
        }
        if (kind === 'push' && op === 'call' && operand?.kind === 'rel')
        {
            j++;
            break;
        }
        const plain = operand?.kind === 'reg' ? operand.reg !== 4
            : kind === 'push' && operand?.kind === 'imm';
        if (op !== kind || operand?.size !== 4 || !plain)
        {
            break;
        }
    }
    return j - from;
}

// --- arithmetic ---

/**
 * add/adc/sub/sbb/cmp/xadd.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function arithmetic(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], src = operands[1];
    const withCarry = op === 'adc' || op === 'sbb';
    const ops = opsOf(size);
    if (!flagsLive && (op === 'add' || op === 'sub'))
    {
        // No flag read: the operands need no place in the record, as `logic`'s.
        prepare(e, dst.kind === 'mem' ? dst : src, THROUGH);
        const offset = beginWrite(e, dst);
        readOp(e, dst);
        readOp(e, src);
        b.op(op === 'add' ? ops.add : ops.sub);
        mask(e, size);
        finishWrite(e, dst, offset);
        return;
    }
    if (withCarry)
    {
        e.pushFlag(CF);
        b.localSet(Local.cin);
    }
    prepare(e, dst.kind === 'mem' ? dst : src, THROUGH);
    readOp(e, dst);
    setOperand(e, Local.op1, size);
    readOp(e, src);
    setOperand(e, Local.op2, size);
    if (op === 'cmp' && e.owesResult && flagsLive)
    {
        e.oweResult(size);
        return;
    }
    if (op === 'xadd')
    {
        const offset = beginWrite(e, src);
        getOperand(e, Local.op1, size);
        finishWrite(e, src, offset);
    }
    const offset = op === 'cmp' ? 0 : beginWrite(e, dst);
    getOperand(e, Local.op1, size);
    getOperand(e, Local.op2, size);
    b.op(op === 'add' || op === 'adc' || op === 'xadd' ? ops.add : ops.sub);
    if (withCarry)
    {
        b.localGet(Local.cin);
        if (size === 8)
        {
            b.op(I64.extendU);
        }
        b.op(op === 'adc' ? ops.add : ops.sub);
    }
    mask(e, size);
    if (flagsLive || op === 'cmp')
    {
        const kind = op === 'add' || op === 'xadd' ? Kind.ADD : op === 'adc' ? Kind.ADC
            : op === 'sbb' ? Kind.SBB : Kind.SUB;
        e.record(kind, size);
    }
    if (op === 'cmp')
    {
        b.drop();
        return;
    }
    finishWrite(e, dst, offset);
}

/**
 * and/or/xor/test.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function logic(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], src = operands[1];
    prepare(e, dst.kind === 'mem' ? dst : src, THROUGH);
    const offset = op === 'test' ? 0 : beginWrite(e, dst);
    readOp(e, dst);
    readOp(e, src);
    const ops = opsOf(size);
    b.op(op === 'and' || op === 'test' ? ops.and : op === 'or' ? ops.or : ops.xor);
    if (flagsLive || op === 'test')
    {
        e.record(Kind.LOGIC, size);
    }
    if (op === 'test')
    {
        b.drop();
        return;
    }
    finishWrite(e, dst, offset);
}

/**
 * shl/shr/sar by an immediate or by cl. Flags: ZF/SF/PF lazily from the
 * result, CF and OF eagerly in the word; a count of zero changes nothing,
 * which for `cl` is a branch.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function shift(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], count = operands[1];
    const bits = size * 8;
    const countMask = shiftCountMask(size);
    const staticCount = count.kind === 'imm' ? (/** @type {number} */ (count.value) & countMask)
        : -1;
    // Long mode's dword register is written by a shift of nothing too: its
    // high half cleared, as every dword write clears it.
    const writesAnyway = isLong(e) && size === 4 && dst.kind === 'reg';
    if (staticCount === 0)
    {
        if (writesAnyway)
        {
            writeOp(e, dst, dst, true);
        }
        return true;
    }
    prepare(e, dst);
    const arith = op === 'sar';
    const ops = opsOf(size);
    if (staticCount < 0 && flagsLive)
    {
        // A count of zero at run time leaves the pending record to be folded
        // later, so its operands must survive: the word is made whole first.
        // With the flags dead, the record is left alone and the value kept
        // apart from it.
        e.materialise();
    }
    const value = flagsLive ? Local.op1 : size === 8 ? Local.t64b : Local.t1;
    readOp(e, dst);
    if (arith && size < 4)
    {
        b.op(size === 1 ? I32_EXTRA.extend8s : I32_EXTRA.extend16s);
    }
    if (value === Local.op1)
    {
        setOperand(e, value, size);
    }
    else
    {
        b.localSet(value);
    }
    if (staticCount < 0)
    {
        readOp(e, count);
        b.i32const(countMask).op(I32.and).localSet(Local.count);
        b.localGet(Local.count).i32const(0).op(I32.ne);
        e.openIf('shifting', EMPTY);
    }
    else
    {
        b.i32const(staticCount).localSet(Local.count);
    }
    const offset = beginWrite(e, dst);
    shiftedValue(e, value, size);
    b.localGet(Local.count);
    if (size === 8)
    {
        b.op(I64.extendU);
    }
    if (op === 'shl' || op === 'sal')
    {
        b.op(ops.shl);
        // A count of the width or more leaves zero (i32.shl wraps the count).
        if (size < 4)
        {
            // select(val1, val2, cond): the mask is 0 when the count reaches the width.
            b.i32const(0);
            b.i32const(-1);
            b.localGet(Local.count);
            b.i32const(bits).op(I32.geU);
            b.op(0x1b);
            b.op(I32.and);
        }
    }
    else
    {
        b.op(arith ? ops.shrS : ops.shrU);
    }
    mask(e, size);
    if (flagsLive)
    {
        e.record(Kind.SHIFT, size);
    }
    finishWrite(e, dst, offset);
    if (flagsLive)
    {
        // CF: the last bit shifted out. OF: shl -> msb(result) ^ CF; shr -> msb(original);
        // sar -> 0.
        b.localGet(Local.flags).i32const(~(CF | OF)).op(I32.and).localSet(Local.flags);
        if (size === 8)
        {
            if (op === 'shl' || op === 'sal')
            {
                b.localGet(Local.op1).i64const(64n).localGet(Local.count).op(I64.extendU)
                    .op(I64.sub).op(I64.shrU);
            }
            else
            {
                b.localGet(Local.op1).localGet(Local.count).i32const(1).op(I32.sub)
                    .op(I64.extendU).op(arith ? I64.shrS : I64.shrU);
            }
            b.op(I64.wrap).i32const(1).op(I32.and);
        }
        else if (op === 'shl' || op === 'sal')
        {
            getOperand(e, Local.op1, size);
            b.i32const(bits).localGet(Local.count).op(I32.sub).op(I32.shrU)
                .i32const(1).op(I32.and);
        }
        else
        {
            getOperand(e, Local.op1, size);
            b.localGet(Local.count).i32const(1).op(I32.sub)
                .op(arith ? I32.shrS : I32.shrU).i32const(1).op(I32.and);
        }
        b.localSet(Local.t1);
        b.localGet(Local.t1);
        e.orFlag(CF);
        if (op === 'shl' || op === 'sal')
        {
            msbOf(e, Local.res, size);
            b.localGet(Local.t1).op(I32.xor);
            e.orFlag(OF);
        }
        else if (op === 'shr')
        {
            msbOf(e, Local.op1, size);
            e.orFlag(OF);
        }
    }
    if (staticCount < 0)
    {
        if (writesAnyway)
        {
            b.else();
            const unshifted = beginWrite(e, dst);
            shiftedValue(e, value, size);
            finishWrite(e, dst, unshifted, true);
        }
        e.close();
        if (flagsLive)
        {
            // Whether the shift happened is dynamic: the record is unknown here.
            e.pending = null;
        }
    }
    return true;
}

/** The value a shift read, sign-extended for sar, from the record or from beside it.
 * @param {E} e @param {number} local @param {number} size */
function shiftedValue(e, local, size){
    if (local === Local.op1)
    {
        getOperand(e, local, size);
    }
    else
    {
        e.b.localGet(local);
    }
}

/**
 * Pushes 0/1, the top bit of a record operand of `size` bytes.
 *
 * @param {E} e @param {number} local @param {number} size
 */
function msbOf(e, local, size){
    const { b } = e;
    if (size === 8)
    {
        b.localGet(local).i64const(0n).op(I64.ltS);
        return;
    }
    getOperand(e, local, size);
    b.i32const(SIGN_BITS[widthCode(size)]).op(I32.and).i32const(0).op(I32.ne);
}

/**
 * rol/ror: CF and OF eagerly, the rest untouched.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function rotate(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], count = operands[1];
    const bits = size * 8;
    prepare(e, dst);
    if (!rotationCount(e, count, size))
    {
        unrotated(e, dst);
        return true;
    }
    if (flagsLive)
    {
        e.materialise();
    }
    if (size === 8)
    {
        // A quadword's: the result kept in an i64 local, its flags read from it.
        const offset = beginWrite(e, dst);
        readOp(e, dst);
        b.localGet(Local.count).op(I64.extendU).op(op === 'rol' ? I64.rotl : I64.rotr)
            .localTee(Local.t64b);
        finishWrite(e, dst, offset);
        if (flagsLive)
        {
            b.localGet(Local.count).i32const(0).op(I32.ne);
            e.openIf('rotated', EMPTY);
            b.localGet(Local.flags).i32const(~(CF | OF)).op(I32.and).localSet(Local.flags);
            // CF: rol's bit 0, ror's bit 63; OF: rol's msb ^ CF, ror's two top bits'.
            b.localGet(Local.t64b);
            if (op === 'ror')
            {
                b.i64const(63n).op(I64.shrU);
            }
            b.op(I64.wrap).i32const(1).op(I32.and);
            e.orFlag(CF);
            b.localGet(Local.t64b);
            if (op === 'rol')
            {
                b.localGet(Local.t64b).i64const(63n).op(I64.shl);
            }
            else
            {
                b.localGet(Local.t64b).i64const(1n).op(I64.shl);
            }
            b.op(I64.xor).i64const(0n).op(I64.ltS);
            e.orFlag(OF);
            e.close();
        }
        return true;
    }
    const sign = SIGN_BITS[widthCode(size)];
    // The rotation is by the count modulo the width -- none at all for a
    // count of the width, though the flags are still written from the value.
    const pushN = ()=>{
        b.localGet(Local.count);
        if (size < 4)
        {
            b.i32const(bits).op(I32_EXTRA.remU);
        }
    };
    const offset = beginWrite(e, dst);
    readOp(e, dst);
    if (size === 4)
    {
        pushN();
        b.op(op === 'rol' ? I32_EXTRA.rotl : I32_EXTRA.rotr);
    }
    else
    {
        b.localSet(Local.t2);
        b.localGet(Local.t2);
        pushN();
        b.op(op === 'rol' ? I32.shl : I32.shrU);
        b.localGet(Local.t2).i32const(bits);
        pushN();
        b.op(I32.sub).op(op === 'rol' ? I32.shrU : I32.shl);
        b.op(I32.or);
        mask(e, size);
    }
    b.localSet(Local.t1);
    b.localGet(Local.t1);
    finishWrite(e, dst, offset);
    if (flagsLive)
    {
        b.localGet(Local.count).i32const(0).op(I32.ne);
        e.openIf('rotated', EMPTY);
        b.localGet(Local.flags).i32const(~(CF | OF)).op(I32.and).localSet(Local.flags);
        if (op === 'rol')
        {
            b.localGet(Local.t1).i32const(1).op(I32.and);
            e.orFlag(CF);
            b.localGet(Local.t1).i32const(sign).op(I32.and).i32const(0).op(I32.ne)
                .localGet(Local.t1).i32const(1).op(I32.and).op(I32.xor);
            e.orFlag(OF);
        }
        else
        {
            b.localGet(Local.t1).i32const(sign).op(I32.and).i32const(0).op(I32.ne);
            e.orFlag(CF);
            b.localGet(Local.t1).i32const(sign).op(I32.and).i32const(0).op(I32.ne)
                .localGet(Local.t1).i32const(sign >>> 1).op(I32.and).i32const(0).op(I32.ne)
                .op(I32.xor);
            e.orFlag(OF);
        }
        e.close();
    }
    return true;
}

/**
 * Leaves the rotation count masked to five bits in `count`, a quadword's to
 * six; answers false when it is a constant zero, which leaves everything as
 * it is.
 *
 * @param {E} e @param {Operand} count @param {number} size
 */
function rotationCount(e, count, size){
    const { b } = e;
    const countMask = shiftCountMask(size);
    if (count.kind === 'imm')
    {
        const raw = /** @type {number} */ (count.value) & countMask;
        if (raw === 0)
        {
            return false;
        }
        b.i32const(raw).localSet(Local.count);
        return true;
    }
    readOp(e, count);
    b.i32const(countMask).op(I32.and).localSet(Local.count);
    return true;
}

/**
 * A rotation by a constant zero: nothing, but in long mode a dword register
 * is written all the same, its high half cleared.
 *
 * @param {E} e @param {Operand} dst
 */
function unrotated(e, dst){
    if (isLong(e) && dst.kind === 'reg' && dst.size === 4)
    {
        writeOp(e, dst, dst, true);
    }
}

/**
 * rcl/rcr: a rotation of the value with the carry as its top bit, one bit
 * wider than the operand, done in i64 for every width below a quadword's.
 * The count is taken modulo the width plus one; a nonzero count that comes
 * to zero still writes CF (unchanged) and OF.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function rotateCarry(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], count = operands[1];
    const bits = size * 8;
    const sign = SIGN_BITS[widthCode(size)];
    const left = op === 'rcl';
    prepare(e, dst);
    if (!rotationCount(e, count, size))
    {
        unrotated(e, dst);
        return true;
    }
    e.pushFlag(CF);
    b.localSet(Local.t2);
    if (flagsLive)
    {
        e.materialise();
    }
    if (size === 8)
    {
        if (count.kind !== 'imm')
        {
            // A count of zero leaves the quadword and the flags as they are.
            b.localGet(Local.count).i32const(0).op(I32.ne);
            e.openIf('rotated', EMPTY);
            rotateCarry64(e, dst, left, flagsLive);
            e.close();
        }
        else
        {
            rotateCarry64(e, dst, left, flagsLive);
        }
        return true;
    }
    // n, as an i64 shift count
    b.localGet(Local.count).i32const(bits + 1).op(I32_EXTRA.remU).op(I64.extendU)
        .localSet(Local.t64b);
    const offset = beginWrite(e, dst);
    // V = carry:value
    readOp(e, dst);
    b.op(I64.extendU).localGet(Local.t2).op(I64.extendU).i64const(bits).op(I64.shl)
        .op(I64.or).localSet(Local.t64);
    if (!left)
    {
        // rcr's OF is from the value before: msb(value) ^ carry in.
        b.localGet(Local.t64).op(I64.wrap).i32const(sign).op(I32.and).i32const(0).op(I32.ne)
            .localGet(Local.t2).op(I32.xor).localSet(Local.t2);
    }
    b.localGet(Local.t64).localGet(Local.t64b).op(left ? I64.shl : I64.shrU);
    b.localGet(Local.t64).i64const(bits + 1).localGet(Local.t64b).op(I64.sub)
        .op(left ? I64.shrU : I64.shl);
    b.op(I64.or).i64const((1n << BigInt(bits + 1)) - 1n).op(I64.and).localSet(Local.t64);
    b.localGet(Local.t64).op(I64.wrap);
    mask(e, size);
    b.localSet(Local.t1);
    b.localGet(Local.t1);
    finishWrite(e, dst, offset);
    if (flagsLive)
    {
        b.localGet(Local.count).i32const(0).op(I32.ne);
        e.openIf('rotated', EMPTY);
        b.localGet(Local.flags).i32const(~(CF | OF)).op(I32.and).localSet(Local.flags);
        b.localGet(Local.t64).i64const(bits).op(I64.shrU).op(I64.wrap).i32const(1)
            .op(I32.and);
        e.orFlag(CF);
        if (left)
        {
            b.localGet(Local.t1).i32const(sign).op(I32.and).i32const(0).op(I32.ne);
            b.localGet(Local.t64).i64const(bits).op(I64.shrU).op(I64.wrap).i32const(1)
                .op(I32.and).op(I32.xor);
        }
        else
        {
            b.localGet(Local.t2);
        }
        e.orFlag(OF);
        e.close();
    }
    return true;
}

/**
 * A quadword's rcl/rcr, 65 bits wide: the count (1..63, never past the width
 * plus one; a zero at run time is the caller's to skip) splits the value in
 * two around the carry, the far part shifted in two steps so a shift of 64
 * comes to nothing rather than wrapping. The carry in is in `t2`, the count
 * in `count`.
 *
 * @param {E} e @param {Operand} dst @param {boolean} left @param {boolean} flagsLive
 */
function rotateCarry64(e, dst, left, flagsLive){
    const { b } = e;
    const n = ()=>b.localGet(Local.count).op(I64.extendU);
    const rest = ()=>b.i64const(64n).localGet(Local.count).op(I64.extendU).op(I64.sub);
    readOp(e, dst);
    b.localSet(Local.t64);
    if (flagsLive)
    {
        // CF out: rcl's bit 64 - n of the value, rcr's bit n - 1.
        b.localGet(Local.t64);
        if (left)
        {
            rest();
        }
        else
        {
            n();
            b.i64const(1n).op(I64.sub);
        }
        b.op(I64.shrU).op(I64.wrap).i32const(1).op(I32.and).localSet(Local.t1);
        if (!left)
        {
            // rcr's OF is from the value before: msb(value) ^ carry in.
            b.localGet(Local.t64).i64const(0n).op(I64.ltS).localGet(Local.t2).op(I32.xor)
                .localSet(Local.t0);
        }
    }
    const offset = beginWrite(e, dst);
    b.localGet(Local.t64);
    n();
    b.op(left ? I64.shl : I64.shrU);
    b.localGet(Local.t2).op(I64.extendU);
    if (left)
    {
        n();
        b.i64const(1n).op(I64.sub);
    }
    else
    {
        rest();
    }
    b.op(I64.shl).op(I64.or);
    b.localGet(Local.t64).i64const(1n).op(left ? I64.shrU : I64.shl);
    rest();
    b.op(left ? I64.shrU : I64.shl).op(I64.or);
    if (flagsLive && left)
    {
        b.localTee(Local.t64b);
    }
    finishWrite(e, dst, offset);
    if (flagsLive)
    {
        b.localGet(Local.flags).i32const(~(CF | OF)).op(I32.and).localSet(Local.flags);
        b.localGet(Local.t1);
        e.orFlag(CF);
        if (left)
        {
            b.localGet(Local.t64b).i64const(0n).op(I64.ltS).localGet(Local.t1).op(I32.xor);
        }
        else
        {
            b.localGet(Local.t0);
        }
        e.orFlag(OF);
    }
}

/**
 * shld/shrd of a dword or a word: the destination shifted with the source's
 * bits coming in. The word form's count may exceed the width; the pair as
 * one 32-bit value shifted by the count gives the processor's answer for
 * every count, carry included.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function shiftDouble(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], src = operands[1], count = operands[2];
    const sign = SIGN_BITS[widthCode(size)];
    const left = op === 'shld';
    prepare(e, dst);
    if (!rotationCount(e, count, size))
    {
        unrotated(e, dst);
        return true;
    }
    const dynamic = count.kind !== 'imm';
    // The value shifted, kept for the flags: a quadword's in an i64.
    const kept = size === 8 ? LONG_WIDE : Local.t2;
    if (dynamic)
    {
        // As in `shift`: whole word before the branch, record unknown after it,
        // unless the flags are dead and the record is left alone.
        if (flagsLive)
        {
            e.materialise();
        }
        b.localGet(Local.count).i32const(0).op(I32.ne);
        e.openIf('shifting', EMPTY);
    }
    const offset = beginWrite(e, dst);
    if (size === 8)
    {
        readOp(e, dst);
        b.localSet(kept);
        b.localGet(kept).localGet(Local.count).op(I64.extendU)
            .op(left ? I64.shl : I64.shrU);
        readOp(e, src);
        b.i64const(64n).localGet(Local.count).op(I64.extendU).op(I64.sub)
            .op(left ? I64.shrU : I64.shl);
        b.op(I64.or);
    }
    else if (size === 4)
    {
        readOp(e, dst);
        b.localSet(Local.t2);
        b.localGet(Local.t2).localGet(Local.count).op(left ? I32.shl : I32.shrU);
        readOp(e, src);
        b.i32const(32).localGet(Local.count).op(I32.sub).op(left ? I32.shrU : I32.shl);
        b.op(I32.or);
    }
    else
    {
        // shld: dst:src, the result in the high half; shrd: src:dst, in the low.
        readOp(e, left ? dst : src);
        b.i32const(16).op(I32.shl);
        readOp(e, left ? src : dst);
        b.op(I32.or).localSet(Local.t2);
        b.localGet(Local.t2).localGet(Local.count).op(left ? I32.shl : I32.shrU);
        if (left)
        {
            b.i32const(16).op(I32.shrU);
        }
        mask(e, size);
    }
    if (flagsLive)
    {
        e.record(Kind.SHIFT, size);
    }
    finishWrite(e, dst, offset);
    if (flagsLive)
    {
        b.localGet(Local.flags).i32const(~(CF | OF)).op(I32.and).localSet(Local.flags);
        if (size === 8)
        {
            b.localGet(kept);
            if (left)
            {
                b.i64const(64n).localGet(Local.count).op(I64.extendU).op(I64.sub);
            }
            else
            {
                b.localGet(Local.count).i32const(1).op(I32.sub).op(I64.extendU);
            }
            b.op(I64.shrU).op(I64.wrap);
        }
        else if (left)
        {
            b.localGet(Local.t2).i32const(32).localGet(Local.count).op(I32.sub).op(I32.shrU);
        }
        else
        {
            b.localGet(Local.t2).localGet(Local.count).i32const(1).op(I32.sub).op(I32.shrU);
        }
        b.i32const(1).op(I32.and);
        e.orFlag(CF);
        // OF: the sign changed.
        if (size === 8)
        {
            b.localGet(kept).i64const(0n).op(I64.ltS);
        }
        else
        {
            b.localGet(Local.t2);
            if (size === 2 && left)
            {
                b.i32const(16).op(I32.shrU);
            }
            b.i32const(sign).op(I32.and).i32const(0).op(I32.ne);
        }
        msbOf(e, Local.res, size);
        b.op(I32.xor);
        e.orFlag(OF);
    }
    if (dynamic)
    {
        if (isLong(e) && size === 4 && dst.kind === 'reg')
        {
            // A count of nothing writes long mode's dword register all the
            // same, its high half cleared.
            b.op(0x05);
            unrotated(e, dst);
        }
        e.close();
        if (flagsLive)
        {
            e.pending = null;
        }
    }
    return true;
}

/** Pushes an operand sign-extended from its width, one below a dword's.
 * @param {E} e @param {Operand} operand @param {number} size */
function readSigned(e, operand, size){
    readOp(e, operand);
    if (size === 1)
    {
        e.b.op(I32_EXTRA.extend8s);
    }
    else if (size === 2)
    {
        e.b.op(I32_EXTRA.extend16s);
    }
}

/**
 * imul in its three forms: CF and OF say whether the signed product fit.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function imul(e, instruction, flagsLive){
    const { b } = e;
    const { operands, size } = instruction;
    const bits = size * 8;
    if (operands.length === 1)
    {
        if (size === 8)
        {
            mulQuad(e, true, operands[0], flagsLive);
            return true;
        }
        if (size !== 4)
        {
            // Signed al * r/m8 -> ax, ax * r/m16 -> dx:ax; CF and OF say the
            // product does not fit its low half.
            prepare(e, operands[0]);
            getReg32(e, 0);
            b.op(size === 1 ? I32_EXTRA.extend8s : I32_EXTRA.extend16s);
            readSigned(e, operands[0], size);
            b.op(I32_EXTRA.mul).localSet(Local.t1);
            wideResult(e, size);
            if (flagsLive)
            {
                e.eagerWrite(CF | OF);
                b.localGet(Local.t1);
                b.op(size === 1 ? I32_EXTRA.extend8s : I32_EXTRA.extend16s);
                b.localGet(Local.t1).op(I32.ne).localSet(Local.t2);
                b.localGet(Local.t2);
                e.orFlag(CF);
                b.localGet(Local.t2);
                e.orFlag(OF);
            }
            return true;
        }
        prepare(e, operands[0]);
        getReg32(e, 0);
        b.op(I64.extendS);
        readSigned(e, operands[0], size);
        b.op(I64.extendS).op(I64.mul).localSet(Local.t64);
        b.localGet(Local.t64).op(I64.wrap);
        writeReg(e, 0, 4, false);
        b.localGet(Local.t64).i64const(32n).op(I64.shrS).op(I64.wrap);
        writeReg(e, 2, 4, false);
        if (flagsLive)
        {
            e.eagerWrite(CF | OF);
            // Fits when the high half is the sign extension of the low half.
            b.localGet(Local.t64);
            getReg32(e, 0);
            b.op(I64.extendS).op(I64.ne);
            b.localSet(Local.t1);
            b.localGet(Local.t1);
            e.orFlag(CF);
            b.localGet(Local.t1);
            e.orFlag(OF);
        }
        return true;
    }
    const dst = operands[0];
    const a = operands.length === 3 ? operands[1] : dst;
    const c = operands[operands.length - 1];
    prepare(e, a.kind === 'mem' ? a : c);
    if (size === 8)
    {
        // The low quadword of the product; the flags from the high one.
        readOp(e, a);
        b.localSet(Local.t64);
        readOp(e, c);
        b.localSet(Local.t64b);
        const offset = beginWrite(e, dst);
        b.localGet(Local.t64).localGet(Local.t64b).op(I64.mul);
        if (flagsLive)
        {
            b.localTee(LONG_WIDE + 2);
        }
        finishWrite(e, dst, offset);
        if (flagsLive)
        {
            productHigh(e, true);
            productFlags(e, true);
        }
        return true;
    }
    if (!flagsLive)
    {
        // With CF and OF dead only the low half is wanted, and the low half
        // of a product is the same signed or not: one i32 multiply, where the
        // widened one cost a hashing loop (str's FNV) a sign extension and a
        // truncation a turn, and long mode's quadword one loaded a memory
        // operand twice.
        readOp(e, a);
        readOp(e, c);
        b.op(I32.mul).localSet(Local.t1);
        const offset = beginWrite(e, dst);
        b.localGet(Local.t1);
        mask(e, size);
        finishWrite(e, dst, offset);
        return true;
    }
    readSigned(e, a, size);
    b.op(I64.extendS);
    readSigned(e, c, size);
    b.op(I64.extendS).op(I64.mul).localSet(Local.t64);
    const offset = beginWrite(e, dst);
    b.localGet(Local.t64).op(I64.wrap);
    mask(e, size);
    finishWrite(e, dst, offset);
    if (flagsLive)
    {
        e.eagerWrite(CF | OF);
        // Fits when the product equals its own truncation, sign-extended back.
        b.localGet(Local.t64).i64const(64 - bits).op(I64.shl).i64const(64 - bits)
            .op(I64.shrS).localGet(Local.t64).op(I64.ne);
        b.localSet(Local.t1);
        b.localGet(Local.t1);
        e.orFlag(CF);
        b.localGet(Local.t1);
        e.orFlag(OF);
    }
    return true;
}

/**
 * mul: the unsigned wide product; CF and OF say whether the high half is nonzero.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function mul(e, instruction, flagsLive){
    const { b } = e;
    const { operands, size } = instruction;
    if (size === 8)
    {
        mulQuad(e, false, operands[0], flagsLive);
        return true;
    }
    if (size !== 4)
    {
        // al * r/m8 -> ax; ax * r/m16 -> dx:ax. The product fits an i32.
        prepare(e, operands[0]);
        getReg32(e, 0);
        b.i32const(MASKS[widthCode(size)]).op(I32.and);
        readOp(e, operands[0]);
        b.op(I32_EXTRA.mul).localSet(Local.t1);
        wideResult(e, size);
        if (flagsLive)
        {
            e.eagerWrite(CF | OF);
            b.localGet(Local.t1).i32const(size * 8).op(I32.shrU).i32const(0).op(I32.ne)
                .localSet(Local.t2);
            b.localGet(Local.t2);
            e.orFlag(CF);
            b.localGet(Local.t2);
            e.orFlag(OF);
        }
        return true;
    }
    prepare(e, operands[0]);
    getReg32(e, 0);
    b.op(I64.extendU);
    readOp(e, operands[0]);
    b.op(I64.extendU).op(I64.mul).localSet(Local.t64);
    b.localGet(Local.t64).op(I64.wrap);
    writeReg(e, 0, 4, false);
    b.localGet(Local.t64).i64const(32n).op(I64.shrU).op(I64.wrap);
    writeReg(e, 2, 4, false);
    if (flagsLive)
    {
        e.eagerWrite(CF | OF);
        getReg32(e, 2);
        b.i32const(0).op(I32.ne).localSet(Local.t1);
        b.localGet(Local.t1);
        e.orFlag(CF);
        b.localGet(Local.t1);
        e.orFlag(OF);
    }
    return true;
}

/**
 * One-operand mul and imul of a quadword: rdx:rax = rax by the operand, the
 * low quadword wasm's i64.mul, the high one from 32-bit pieces.
 *
 * @param {E} e @param {boolean} signed @param {Operand} operand @param {boolean} flagsLive
 */
function mulQuad(e, signed, operand, flagsLive){
    const { b } = e;
    prepare(e, operand);
    b.localGet(registerLocal(e, 0)).localSet(Local.t64);
    readOp(e, operand);
    b.localTee(Local.t64b).localGet(Local.t64).op(I64.mul).localSet(LONG_WIDE + 2);
    productHigh(e, signed);
    b.localGet(LONG_WIDE + 2);
    writeReg(e, 0, 8, false);
    b.localGet(LONG_WIDE + 1);
    writeReg(e, 2, 8, false);
    if (flagsLive)
    {
        productFlags(e, signed);
    }
}

/**
 * The high quadword of the 128-bit product of `t64` and `t64b` into
 * `LONG_WIDE + 1`: the unsigned one from four 32-bit products, then for a
 * signed one each negative factor's other factor taken off.
 *
 * @param {E} e @param {boolean} signed
 */
function productHigh(e, signed){
    const { b } = e;
    const middle = LONG_WIDE;
    const high = LONG_WIDE + 1;
    const lo = (/** @type {number} */ local)=>b.localGet(local).i64const(0xffffffffn).op(I64.and);
    const hi = (/** @type {number} */ local)=>b.localGet(local).i64const(32n).op(I64.shrU);
    // middle = (lo*lo >> 32) + hi(a)*lo(b), below 2^64
    lo(Local.t64); lo(Local.t64b); b.op(I64.mul).i64const(32n).op(I64.shrU);
    hi(Local.t64); lo(Local.t64b); b.op(I64.mul).op(I64.add).localSet(middle);
    // high = hi*hi + middle's high half + (lo(a)*hi(b) + middle's low half)'s high half
    lo(Local.t64); hi(Local.t64b); b.op(I64.mul);
    b.localGet(middle).i64const(0xffffffffn).op(I64.and).op(I64.add).i64const(32n).op(I64.shrU);
    hi(Local.t64); hi(Local.t64b); b.op(I64.mul).op(I64.add);
    b.localGet(middle).i64const(32n).op(I64.shrU).op(I64.add).localSet(high);
    if (signed)
    {
        b.localGet(high).localGet(Local.t64b).i64const(0n).localGet(Local.t64).i64const(0n)
            .op(I64.ltS).select().op(I64.sub);
        b.localGet(Local.t64).i64const(0n).localGet(Local.t64b).i64const(0n).op(I64.ltS)
            .select().op(I64.sub).localSet(high);
    }
}

/**
 * CF and OF of a quadword product: the high quadword (`LONG_WIDE + 1`) is
 * more than the low one's (`LONG_WIDE + 2`) extension.
 *
 * @param {E} e @param {boolean} signed
 */
function productFlags(e, signed){
    const { b } = e;
    e.eagerWrite(CF | OF);
    b.localGet(LONG_WIDE + 1);
    if (signed)
    {
        b.localGet(LONG_WIDE + 2).i64const(63n).op(I64.shrS);
    }
    else
    {
        b.i64const(0n);
    }
    b.op(I64.ne).localSet(Local.t1);
    b.localGet(Local.t1);
    e.orFlag(CF);
    b.localGet(Local.t1);
    e.orFlag(OF);
}

/**
 * div/idiv of a dword: edx:eax by the operand, a divide fault where the
 * processor raises one. Flags are undefined and left alone.
 *
 * @param {E} e @param {Instruction} instruction
 */
function divide(e, instruction){
    const { b } = e;
    const { op, operands, size } = instruction;
    prepare(e, operands[0]);
    if (size === 8)
    {
        return divideQuad(e, instruction);
    }
    readOp(e, operands[0]);
    b.localSet(Local.t1);
    // Divisor zero: the fault is raised at the instruction, state untouched.
    b.localGet(Local.t1).op(I32.eqz);
    e.openGuard('zero', EMPTY);
    e.exitBefore(instruction.eip, Exit.FAULT, 0);
    e.close();
    if (size !== 4)
    {
        return divideNarrow(e, instruction);
    }
    if (widenedJustBefore(e, instruction))
    {
        return divideWord(e, instruction);
    }
    getReg32(e, 2);
    b.op(I64.extendU).i64const(32n).op(I64.shl);
    getReg32(e, 0);
    b.op(I64.extendU).op(I64.or).localSet(Local.t64);
    if (op === 'div')
    {
        b.localGet(Local.t64).localGet(Local.t1).op(I64.extendU).op(I64.divU).localSet(Local.t64b);
        // A quotient past 32 bits is a fault too.
        b.localGet(Local.t64b).i64const(0xffffffffn).op(I64.gtU);
        e.openGuard('overflow', EMPTY);
        e.exitBefore(instruction.eip, Exit.FAULT, 0);
        e.close();
        b.localGet(Local.t64).localGet(Local.t1).op(I64.extendU).op(I64.remU).op(I64.wrap);
        writeReg(e, 2, 4, false);
    }
    else
    {
        // INT64_MIN / -1 would trap in wasm; on the processor it is a fault as well.
        b.localGet(Local.t1).i32const(-1).op(I32.eq);
        b.localGet(Local.t64).i64const(-0x8000000000000000n).op(I64.eq).op(I32.and);
        e.openGuard('overflow', EMPTY);
        e.exitBefore(instruction.eip, Exit.FAULT, 0);
        e.close();
        b.localGet(Local.t64).localGet(Local.t1).op(I64.extendS).op(I64.divS).localSet(Local.t64b);
        // The quotient must fit a signed dword.
        b.localGet(Local.t64b).localGet(Local.t64b).op(I64.wrap).op(I64.extendS).op(I64.ne);
        e.openGuard('overflow', EMPTY);
        e.exitBefore(instruction.eip, Exit.FAULT, 0);
        e.close();
        b.localGet(Local.t64).localGet(Local.t1).op(I64.extendS).op(I64.remS).op(I64.wrap);
        writeReg(e, 2, 4, false);
    }
    b.localGet(Local.t64b).op(I64.wrap);
    writeReg(e, 0, 4, false);
    return true;
}

/**
 * Whether the instruction just before a dword `div` or `idiv` made edx eax's
 * widening: `cdq` before `idiv`, `xor edx, edx` (or `sub edx, edx`) before `div`,
 * the pairs compilers make of a 32-bit division. Its dividend is then eax's
 * value alone.
 *
 * @param {E} e @param {Instruction} instruction
 */
function widenedJustBefore(e, instruction){
    const { instructions } = e.region.blocks[e.blockIndex];
    const before = instructions[instructions.indexOf(instruction) - 1];
    if (before === undefined)
    {
        return false;
    }
    if (instruction.op === 'idiv')
    {
        return before.op === 'cdq' && before.size === 4;
    }
    const a = before.operands[0], c = before.operands[1];
    return (before.op === 'xor' || before.op === 'sub') && a?.kind === 'reg' && c?.kind === 'reg'
        && a.reg === 2 && c.reg === 2 && a.size === 4 && c.size === 4;
}

/**
 * A dword `div` or `idiv` whose dividend is eax widened (`widenedJustBefore`):
 * divided in 32 bits, which gives the quotient and remainder the 64-bit
 * division gives, the divisor already known not to be zero (in t1). Only
 * INT_MIN / -1 does not fit, a fault on the processor.
 *
 * @param {E} e @param {Instruction} instruction
 */
function divideWord(e, instruction){
    const { b } = e;
    const signed = instruction.op === 'idiv';
    if (signed)
    {
        b.localGet(Local.t1).i32const(-1).op(I32.eq);
        getReg32(e, 0);
        b.i32const(-0x80000000).op(I32.eq).op(I32.and);
        e.openGuard('overflow', EMPTY);
        e.exitBefore(instruction.eip, Exit.FAULT, 0);
        e.close();
    }
    getReg32(e, 0);
    b.localSet(Local.t2);
    b.localGet(Local.t2).localGet(Local.t1).op(signed ? I32_EXTRA.remS : I32_EXTRA.remU);
    writeReg(e, 2, 4, false);
    b.localGet(Local.t2).localGet(Local.t1).op(signed ? I32_EXTRA.divS : I32_EXTRA.divU);
    writeReg(e, 0, 4, false);
    return true;
}

/**
 * div/idiv of a quadword: rdx:rax by the operand. A dividend that is rax
 * extended -- rdx zero, or rax's sign -- divides in wasm; a wider one leaves
 * before the instruction for the interpreter, which divides 128 bits by 64
 * or raises the divide fault.
 *
 * @param {E} e @param {Instruction} instruction
 */
function divideQuad(e, instruction){
    const { b } = e;
    const signed = instruction.op === 'idiv';
    const divisor = LONG_WIDE;
    const rax = registerLocal(e, 0);
    readOp(e, instruction.operands[0]);
    b.localTee(divisor).op(I64.eqz);
    e.openGuard('zero', EMPTY);
    e.exitBefore(instruction.eip, Exit.FAULT, 0);
    e.close();
    b.localGet(registerLocal(e, 2));
    if (signed)
    {
        b.localGet(rax).i64const(63n).op(I64.shrS);
    }
    else
    {
        b.i64const(0n);
    }
    b.op(I64.ne);
    e.openGuard('wide', EMPTY);
    e.exitBefore(instruction.eip, Exit.UNTRANSLATED);
    e.close();
    if (signed)
    {
        // INT64_MIN / -1 would trap in wasm; on the processor it is a fault as well.
        b.localGet(divisor).i64const(-1n).op(I64.eq);
        b.localGet(rax).i64const(-0x8000000000000000n).op(I64.eq).op(I32.and);
        e.openGuard('overflow', EMPTY);
        e.exitBefore(instruction.eip, Exit.FAULT, 0);
        e.close();
    }
    b.localGet(rax).localGet(divisor).op(signed ? I64.remS : I64.remU);
    writeReg(e, 2, 8, false);
    b.localGet(rax).localGet(divisor).op(signed ? I64.divS : I64.divU);
    writeReg(e, 0, 8, false);
    return true;
}

/**
 * div/idiv of a byte or a word: ax by r/m8 into al (quotient) and ah
 * (remainder), dx:ax by r/m16 into ax and dx. The dividend fits an i32,
 * so the arithmetic is i32 with the divisor already in `t1` and checked
 * for zero.
 *
 * @param {E} e @param {Instruction} instruction
 */
function divideNarrow(e, instruction){
    const { b } = e;
    const { op, size } = instruction;
    const bits = size * 8;
    const signed = op === 'idiv';
    const extend = size === 1 ? I32_EXTRA.extend8s : I32_EXTRA.extend16s;
    // The dividend.
    if (size === 1)
    {
        getReg32(e, 0);
        b.i32const(0xffff).op(I32.and);
        if (signed)
        {
            b.op(I32_EXTRA.extend16s);
        }
    }
    else
    {
        getReg32(e, 2);
        b.i32const(16).op(I32.shl);
        getReg32(e, 0);
        b.i32const(0xffff).op(I32.and).op(I32.or);
    }
    b.localSet(Local.t2);
    if (signed)
    {
        b.localGet(Local.t1).op(extend).localSet(Local.t1);
        if (size === 2)
        {
            // INT32_MIN / -1 would trap in wasm; the processor faults, as the
            // quotient does not fit either way.
            b.localGet(Local.t1).i32const(-1).op(I32.eq);
            b.localGet(Local.t2).i32const(-0x80000000).op(I32.eq).op(I32.and);
            e.openGuard('overflow', EMPTY);
            e.exitBefore(instruction.eip, Exit.FAULT, 0);
            e.close();
        }
    }
    b.localGet(Local.t2).localGet(Local.t1).op(signed ? I32_EXTRA.divS : I32_EXTRA.divU)
        .localSet(Local.t0);
    // The quotient must fit the width.
    b.localGet(Local.t0);
    if (signed)
    {
        b.op(extend).localGet(Local.t0).op(I32.ne);
    }
    else
    {
        b.i32const(MASKS[widthCode(size)]).op(I32.gtU);
    }
    e.openGuard('overflow', EMPTY);
    e.exitBefore(instruction.eip, Exit.FAULT, 0);
    e.close();
    b.localGet(Local.t2).localGet(Local.t1).op(signed ? I32_EXTRA.remS : I32_EXTRA.remU)
        .localSet(Local.t2);
    // quotient low, remainder high: as one value of twice the width.
    b.localGet(Local.t0).i32const(MASKS[widthCode(size)]).op(I32.and)
        .localGet(Local.t2).i32const(bits).op(I32.shl).op(I32.or).localSet(Local.t1);
    wideResult(e, size);
    return true;
}

/**
 * Writes `t1`, a value twice the width of `size`, where the processor puts it: ax
 * for a byte (al low, ah high), dx:ax for a word.
 *
 * @param {E} e @param {number} size
 */
function wideResult(e, size){
    const { b } = e;
    if (size === 1)
    {
        b.localGet(Local.t1);
        writeReg(e, 0, 2, false);
        return;
    }
    b.localGet(Local.t1);
    writeReg(e, 0, 2, false);
    b.localGet(Local.t1);
    b.i32const(16).op(I32.shrU);
    writeReg(e, 2, 2, false);
}

/**
 * bt/bts/btr/btc with a register destination, or a memory one and an
 * immediate offset. A memory destination with a register offset addresses
 * beyond the operand and is left to the other executor for now.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function bitTest(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], offset = operands[1];
    const bits = size * 8;
    if (isLong(e))
    {
        bitTestLong(e, instruction, flagsLive);
        return true;
    }
    if (dst.kind === 'mem' && offset.kind !== 'imm')
    {
        // A bit string: the register names a bit anywhere from the address,
        // signed, so the operand is the word or dword that holds it.
        emitAddress(e, dst, true);
        readOp(e, offset);
        if (size === 2)
        {
            b.i32const(16).op(I32.shl).i32const(16).op(I32.shrS); // the word offset is signed
        }
        b.localTee(Local.t2);
        b.i32const(size === 2 ? 4 : 5).op(I32.shrS).i32const(size === 2 ? 1 : 2).op(I32.shl);
        b.op(I32.add).localSet(Local.addr);
        checkAccess(e, size);
        b.localGet(Local.t2).i32const(bits - 1).op(I32.and).localSet(Local.count);
    }
    else
    {
        prepare(e, dst);
        readOp(e, offset);
        b.i32const(bits - 1).op(I32.and).localSet(Local.count);
    }
    readOp(e, dst);
    b.localSet(Local.t1);
    const carry = fusedCarry(e, op, flagsLive);
    if (carry >= 0)
    {
        b.localGet(Local.t1).localGet(Local.count).op(I32.shrU).i32const(1).op(I32.and)
            .localSet(carry);
        e.carryBit = carry;
    }
    else if (flagsLive)
    {
        e.eagerWrite(CF);
        b.localGet(Local.t1).localGet(Local.count).op(I32.shrU).i32const(1).op(I32.and);
        e.orFlag(CF);
    }
    if (op !== 'bt')
    {
        const into = beginWrite(e, dst);
        b.localGet(Local.t1);
        b.i32const(1).localGet(Local.count).op(I32.shl);
        if (op === 'bts')
        {
            b.op(I32.or);
        }
        else if (op === 'btr')
        {
            b.i32const(-1).op(I32.xor).op(I32.and);
        }
        else
        {
            b.op(I32.xor);
        }
        finishWrite(e, dst, into);
    }
    return true;
}

/**
 * The local a `bt` leaves its bit in when the block's final branch alone
 * reads its carry (`fuseBitTest`): compilers test a bit with `bt` and a `jb`
 * or `jae`, an x86-64 gcc with work scheduled between. -1 otherwise.
 *
 * @param {E} e @param {string} op @param {boolean} flagsLive
 */
function fusedCarry(e, op, flagsLive){
    if (op !== 'bt' || !flagsLive)
    {
        return -1;
    }
    return e.fuseBitTest(e.region.blocks[e.blockIndex].instructions.indexOf(e.current), keepsFlags);
}

/**
 * Long mode's bt/bts/btr/btc: as `bitTest`, the bit string's address taken in
 * i64 from the offset sign-extended (a quadword's names a bit anywhere in the
 * window) and tested against it, a quadword's value in i64.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function bitTestLong(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], offset = operands[1];
    const bits = size * 8;
    const ops = opsOf(size);
    const value = size === 8 ? Local.t64b : Local.t1;
    if (dst.kind === 'mem' && offset.kind !== 'imm')
    {
        readOp(e, offset);
        if (size === 2)
        {
            b.i32const(16).op(I32.shl).i32const(16).op(I32.shrS); // the word offset is signed
        }
        if (size === 8)
        {
            b.localTee(LONG_WIDE);
            b.op(I64.wrap);
        }
        else
        {
            b.localTee(Local.t2);
            b.op(I64.extendS).localSet(LONG_WIDE);
            b.localGet(Local.t2);
        }
        b.i32const(bits - 1).op(I32.and).localSet(Local.count);
        emitAddress64(e, dst);
        b.localGet(LONG_WIDE).i64const(Math.log2(bits)).op(I64.shrS)
            .i64const(Math.log2(size)).op(I64.shl).op(I64.add);
        windowAddress(e);
        checkAccess(e, size, { window: true });
    }
    else
    {
        prepare(e, dst);
        readOp(e, offset);
        if (size === 8 && offset.kind !== 'imm')
        {
            b.op(I64.wrap);
        }
        b.i32const(bits - 1).op(I32.and).localSet(Local.count);
    }
    readOp(e, dst);
    b.localSet(value);
    /** The single bit at the count, of the operand's type. */
    const pushBit = ()=>{
        if (size === 8)
        {
            b.i64const(1n).localGet(Local.count).op(I64.extendU).op(I64.shl);
        }
        else
        {
            b.i32const(1).localGet(Local.count).op(I32.shl);
        }
    };
    const carry = fusedCarry(e, op, flagsLive);
    if (carry >= 0 || flagsLive)
    {
        if (carry < 0)
        {
            e.eagerWrite(CF);
        }
        b.localGet(value);
        pushBit();
        b.op(ops.and);
        if (size === 8)
        {
            b.i64const(0n).op(I64.ne);
        }
        else
        {
            b.i32const(0).op(I32.ne);
        }
        if (carry >= 0)
        {
            b.localSet(carry);
            e.carryBit = carry;
        }
        else
        {
            e.orFlag(CF);
        }
    }
    if (op !== 'bt')
    {
        const into = beginWrite(e, dst);
        b.localGet(value);
        pushBit();
        if (op === 'bts')
        {
            b.op(ops.or);
        }
        else if (op === 'btr')
        {
            if (size === 8)
            {
                b.i64const(-1n);
            }
            else
            {
                b.i32const(-1);
            }
            b.op(ops.xor).op(ops.and);
        }
        else
        {
            b.op(ops.xor);
        }
        finishWrite(e, dst, into, true);
    }
}

/**
 * cmpxchg8b m64: edx:eax compared with the qword; equal, ecx:ebx is stored
 * and ZF set; otherwise the qword is loaded into edx:eax and ZF cleared.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function cmpxchg8b(e, instruction, flagsLive){
    const { b } = e;
    const dst = instruction.operands[0];
    prepare(e, dst);
    b.localGet(Local.addr).load('i32', ram(e)).localSet(Local.t1);
    b.localGet(Local.addr).load('i32', ram(e, 4)).localSet(Local.t2);
    if (flagsLive)
    {
        e.eagerWrite(ZF);
    }
    b.localGet(Local.t1);
    getReg32(e, 0);
    b.op(I32.eq);
    b.localGet(Local.t2);
    getReg32(e, 2);
    b.op(I32.eq);
    b.op(I32.and);
    e.openIf('equal', EMPTY);
    noteStore(e, 8);
    b.localGet(Local.addr);
    getReg32(e, 3);
    b.store('i32', ram(e));
    b.localGet(Local.addr);
    getReg32(e, 1);
    b.store('i32', ram(e, 4));
    if (flagsLive)
    {
        b.localGet(Local.flags).i32const(ZF).op(I32.or).localSet(Local.flags);
    }
    b.op(0x05); // else
    // In long mode the dwords loaded clear rax's and rdx's high halves.
    b.localGet(Local.t1);
    writeReg(e, 0, 4, false);
    b.localGet(Local.t2);
    writeReg(e, 2, 4, false);
    e.close();
    return true;
}

/**
 * cmpxchg16b m128 (long mode): rdx:rax compared with the oword; equal, rcx:rbx
 * is stored and ZF set; otherwise the oword is loaded into rdx:rax and ZF
 * cleared. An oword not on a 16-byte boundary is #GP.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function cmpxchg16b(e, instruction, flagsLive){
    const { b } = e;
    const dst = instruction.operands[0];
    const low = LONG_WIDE;
    const high = LONG_WIDE + 1;
    prepare(e, dst);
    b.localGet(Local.addr).i32const(15).op(I32.and);
    e.openGuard('misaligned', EMPTY);
    e.exitBefore(e.current.eip, Exit.FAULT, 13);
    e.close();
    if (flagsLive)
    {
        e.eagerWrite(ZF);
    }
    const swap = ()=>{
        b.localGet(Local.addr).load('i64', ram(e)).localSet(low);
        b.localGet(Local.addr).load('i64', ram(e, 8)).localSet(high);
        b.localGet(low).localGet(registerLocal(e, 0)).op(I64.eq);
        b.localGet(high).localGet(registerLocal(e, 2)).op(I64.eq);
        b.op(I32.and);
        e.openIf('equal', EMPTY);
        noteStore(e, 16);
        b.localGet(Local.addr).localGet(registerLocal(e, 3)).store('i64', ram(e));
        b.localGet(Local.addr).localGet(registerLocal(e, 1))
            .store('i64', ram(e, 8));
        if (flagsLive)
        {
            b.localGet(Local.flags).i32const(ZF).op(I32.or).localSet(Local.flags);
        }
        b.op(0x05); // else
        b.localGet(low).localSet(registerLocal(e, 0));
        b.localGet(high).localSet(registerLocal(e, 2));
        e.close();
    };
    // Sixteen bytes no host atomic swaps: locked among several executors, the
    // read, the compare and the write hold the process's lock word.
    if (e.context.atomic === true && instruction.prefixes.lock === true)
    {
        lockHeld(e, swap);
    }
    else
    {
        swap();
    }
    return true;
}

/**
 * The decimal and ASCII adjustments, on AL and AH as the processor keeps
 * them. daa/das define CF, AF and the result flags of AL; aaa/aas define AF
 * and CF and leave the rest as the result of AL gives them; aam/aad define
 * the result flags of AL and clear the others.
 *
 * @param {E} e @param {Instruction} instruction
 */
function decimal(e, instruction){
    const { b } = e;
    const { op, operands } = instruction;
    const al = ()=>b.localGet(registerLocal(e, 0)).i32const(0xff).op(I32.and);
    const ah = ()=>b.localGet(registerLocal(e, 0)).i32const(8).op(I32.shrU).i32const(0xff)
        .op(I32.and);
    /** Writes t1 into AL, or t1 into AX when wide. @param {boolean} wide */
    const setLow = wide=>{
        b.localGet(registerLocal(e, 0)).i32const(wide ? ~0xffff : ~0xff).op(I32.and);
        b.localGet(Local.t1).i32const(wide ? 0xffff : 0xff).op(I32.and).op(I32.or);
        b.localSet(registerLocal(e, 0));
    };
    if (op === 'aam' || op === 'aad')
    {
        const base = /** @type {number} */ (operands[0].value);
        if (op === 'aam')
        {
            if (base === 0)
            {
                e.exitBefore(instruction.eip, Exit.FAULT, 0);
                e.dead = true;
                return true;
            }
            // AH = AL / base, AL = AL % base.
            al();
            b.i32const(base).op(I32_EXTRA.remU).localSet(Local.t1);
            al();
            b.i32const(base).op(I32_EXTRA.divU).i32const(8).op(I32.shl)
                .localGet(Local.t1).op(I32.or).localSet(Local.t1);
        }
        else
        {
            // AL = AL + AH * base, AH = 0.
            al();
            ah();
            b.i32const(base).op(I32_EXTRA.mul).op(I32.add).i32const(0xff).op(I32.and)
                .localSet(Local.t1);
        }
        setLow(true);
        b.localGet(Local.t1).i32const(0xff).op(I32.and);
        e.record(Kind.LOGIC, 1);
        b.drop();
        return true;
    }
    // CF and AF as they stand, then the word made whole with the six cleared.
    // The old CF (cin) decides the high digit; t2 carries the low digit's.
    e.pushFlag(CF);
    b.localTee(Local.t2).localSet(Local.cin);
    e.pushFlag(AF);
    b.localSet(Local.op1);
    e.eagerWrite(ARITH_ALL);
    if (op === 'daa' || op === 'das')
    {
        const add = op === 'daa';
        al();
        b.localSet(Local.op2); // the old AL
        b.localGet(Local.op2).localSet(Local.t1);
        // Low digit: adjusted when above 9 or AF was set.
        b.localGet(Local.op2).i32const(0xf).op(I32.and).i32const(9).op(I32.gtU);
        b.localGet(Local.op1).op(I32.or);
        e.openIf('low', EMPTY);
        b.localGet(Local.t1).i32const(add ? 6 : -6).op(I32.add).localSet(Local.t1);
        // CF = old CF or the carry out of the addition (the borrow of the
        // subtraction: an old AL below 6).
        if (add)
        {
            b.localGet(Local.t2).localGet(Local.t1).i32const(0xff).op(I32.gtU).op(I32.or)
                .localSet(Local.t2);
        }
        else
        {
            b.localGet(Local.t2).localGet(Local.op2).i32const(6).op(I32.ltU).op(I32.or)
                .localSet(Local.t2);
        }
        b.localGet(Local.flags).i32const(AF).op(I32.or).localSet(Local.flags);
        e.close();
        // High digit: adjusted when the old AL was above 0x99 or the old CF
        // was set, and CF is then set; otherwise daa clears CF and das keeps
        // the low digit's borrow.
        if (!add)
        {
            b.localGet(Local.flags).localGet(Local.t2).i32const(CF).op(I32.mul).op(I32.or)
                .localSet(Local.flags);
        }
        b.localGet(Local.op2).i32const(0x99).op(I32.gtU);
        b.localGet(Local.cin).op(I32.or);
        e.openIf('high', EMPTY);
        b.localGet(Local.t1).i32const(add ? 0x60 : -0x60).op(I32.add).localSet(Local.t1);
        b.localGet(Local.flags).i32const(CF).op(I32.or).localSet(Local.flags);
        e.close();
        setLow(false);
    }
    else
    {
        // aaa / aas: on a low digit above 9 or AF, AX += 0x106 / AX -= 6 and
        // AH -= 1, with AF and CF set; AL keeps its low digit either way.
        const add = op === 'aaa';
        b.localGet(registerLocal(e, 0)).i32const(0xffff).op(I32.and).localSet(Local.t1);
        al();
        b.i32const(0xf).op(I32.and).i32const(9).op(I32.gtU);
        b.localGet(Local.op1).op(I32.or);
        e.openIf('adjust', EMPTY);
        b.localGet(Local.t1).i32const(add ? 0x106 : -0x106).op(I32.add).i32const(0xffff)
            .op(I32.and).localSet(Local.t1);
        b.localGet(Local.flags).i32const(AF | CF).op(I32.or).localSet(Local.flags);
        e.close();
        b.localGet(Local.t1).i32const(0xff0f).op(I32.and).localSet(Local.t1);
        setLow(true);
    }
    // The result flags of AL, with CF and AF kept from the word.
    b.localGet(Local.flags).i32const(CF | AF).op(I32.and).localSet(Local.op2);
    b.localGet(Local.t1).i32const(0xff).op(I32.and);
    e.record(Kind.LOGIC, 1);
    b.drop();
    e.materialise();
    b.localGet(Local.flags).localGet(Local.op2).op(I32.or).localSet(Local.flags);
    return true;
}

/** The bytes a unit of the budget pays for in the bulk paths, as a shift (`bulkTurn`). */
const BULK_UNIT_SHIFT = 4;

/**
 * What the bulk paths share (`bulkString`, `bulkScan`), with the step, +size
 * or -size, in t2: `run` leaves in t0 the elements of a turn -- as many as
 * ecx, the budget and the whole elements on each pointer's current page the
 * way the step goes allow -- and `clear` whether a pointer's page has none of
 * some flags and its frame is not away, the frame taken for the turn (`takeFrame`).
 *
 * @param {E} e @param {number} size
 * @param {() => void} [up]  pushes whether the step goes up: the 32-bit step in `t2` is
 *     the element's size unless told otherwise
 */
function bulkTurn(e, size, up = ()=>e.b.localGet(Local.t2).i32const(size).op(I32.eq)){
    const { b } = e;
    const elementShift = Math.log2(size);
    const table = pageFlagsAt(e.layout);
    // t0 = min(t0, the value on the stack), unsigned.
    const minInto = ()=>{
        b.localSet(Local.t1);
        b.localGet(Local.t1).localGet(Local.t0).localGet(Local.t1).localGet(Local.t0)
            .op(I32.ltU).select().localSet(Local.t0);
    };
    /**
     * The whole elements on a pointer's page from it the way the step goes:
     * going up to the page's end, going down to its start, and none when the
     * element at the pointer crosses the page's end.
     * @param {number} pointer
     */
    const room = pointer=>{
        const offset = ()=>b.localGet(pointer).i32const(4095).op(I32.and);
        b.i32const(4096);
        offset();
        b.op(I32.sub).i32const(elementShift).op(I32.shrU);
        offset();
        b.i32const(elementShift).op(I32.shrU).i32const(1).op(I32.add);
        if (size > 1)
        {
            b.i32const(0);
            offset();
            b.i32const(4096 - size).op(I32.leU).select();
        }
        up();
        b.select();
    };
    return {
        room, minInto,
        /** @param {number[]} pointers */
        run(pointers){
            b.localGet(registerLocal(e, 1)).localSet(Local.t0);
            // The elements the budget pays for, the budget taken at a page's
            // worth at most so the shift cannot overflow.
            const page = 4096 >> BULK_UNIT_SHIFT;
            b.localGet(Local.budget).i32const(page).localGet(Local.budget).i32const(page)
                .op(I32.ltS).select().i32const(BULK_UNIT_SHIFT - elementShift).op(I32.shl);
            minInto();
            for (const pointer of pointers)
            {
                room(pointer);
                minInto();
            }
        },
        /** @param {number} pointer @param {number} bits */
        clear(pointer, bits){
            b.localGet(pointer).i32const(12).op(I32.shrU)
                .loadAt('i32_8u', table).i32const(bits).op(I32.and);
            takeFrame(e, pointer);
            b.op(I32.or).op(I32.eqz);
        },
    };
}

/** The most bytes a `rep` of a count the block set is copied or filled in place (`shortString`). */
const SHORT_STRING_BYTES = 256;

/**
 * The count a `rep` being emitted finds in ecx where its block set it by a
 * `mov ecx, imm` with nothing written to ecx since, or -1.
 *
 * @param {E} e @param {Instruction} instruction
 */
function countSet(e, instruction){
    const block = e.region.blocks[e.blockIndex];
    if (block === undefined || block.instructions[e.at] !== instruction)
    {
        return -1;
    }
    for (let at = e.at - 1; at >= 0; at--)
    {
        const before = block.instructions[at];
        const dst = before.operands[0], src = before.operands[1];
        if (before.op === 'mov' && dst?.kind === 'reg' && dst.reg === 1 && dst.size === 4
            && src?.kind === 'imm')
        {
            return /** @type {number} */ (src.value) >>> 0;
        }
        if ((registersChanged([before]) & 1 << 1) !== 0)
        {
            return -1;
        }
    }
    return -1;
}

/**
 * A `rep movs` or `rep stos` of a count its block set (`mov ecx, 18; rep
 * movsd`: a compiler's copy of a structure, its clearing of one) and of few
 * bytes, made in place where the bulk path would take it whole in one turn:
 * DF clear, the budget for it, each run on one page with no flag the bulk
 * path tests, and the destination not just ahead of the source. Loads and
 * stores going up, sixteen bytes at a time where the engine has vectors and
 * eight where not, then the registers, the count and the budget as the bulk
 * path leaves them. It stands ahead of the instruction's loop: there the
 * count is the block's own, and each condition is a branch to the loop. The
 * bulk path's turn for a run of
 * 72 bytes was a call of the memory's copy and the reckoning of a turn about
 * it: a sound mixer's filter that copies its state for every sample spent
 * four parts in ten of its time there.
 *
 * @param {E} e @param {Instruction} instruction
 */
function shortString(e, instruction){
    const count = countSet(e, instruction);
    const { op, size } = instruction;
    const bytes = count * size;
    if (count <= 0 || bytes > SHORT_STRING_BYTES)
    {
        return;
    }
    const { b } = e;
    const table = pageFlagsAt(e.layout);
    const ecx = registerLocal(e, 1);
    const esi = registerLocal(e, 6);
    const edi = registerLocal(e, 7);
    const movs = op === 'movs';
    const units = (bytes + (1 << BULK_UNIT_SHIFT) - 1) >> BULK_UNIT_SHIFT;
    const simd = e.context.features.simd;
    // Each condition a branch to the bulk path of its own: one value of them
    // all was a flag made of every test, each time.
    e.open('bulk', EMPTY);
    const bulk = ()=>b.brIf(e.depthOf('bulk'));
    /** Leaves for the bulk path unless the run from a pointer lies on its page, with
     * none of `bits`. @param {number} pointer @param {number} bits */
    const clean = (pointer, bits)=>{
        b.localGet(pointer).i32const(4095).op(I32.and).i32const(4096 - bytes).op(I32.gtU);
        bulk();
        b.localGet(pointer).i32const(12).op(I32.shrU)
            .loadAt('i32_8u', table).i32const(bits).op(I32.and);
        takeFrame(e, pointer);
        b.op(I32.or);
        bulk();
    };
    b.localGet(Local.flags).i32const(DF).op(I32.and);
    bulk();
    b.localGet(Local.budget).i32const(units).op(I32.ltS);
    bulk();
    clean(edi, PageFlag.INACCESSIBLE | STORE_FLAGS);
    if (movs)
    {
        clean(esi, PageFlag.INACCESSIBLE);
        // 0 < the destination's lead on the source < the run's bytes.
        b.localGet(edi).localGet(esi).op(I32.sub).i32const(1).op(I32.sub)
            .i32const(bytes - 1).op(I32.ltU);
        bulk();
    }
    else
    {
        // The element repeated through a quadword, and through sixteen bytes.
        const lanes = size === 1 ? 0x0101010101010101n : size === 2 ? 0x0001000100010001n
            : 0x0000000100000001n;
        b.localGet(registerLocal(e, 0));
        mask(e, size);
        b.op(I64.extendU).i64const(lanes).op(I64.mul).localSet(Local.t64);
        if (simd && bytes >= 16)
        {
            b.localGet(Local.t64).simd(SIMD.i64x2Splat).localSet(e.vecTempLocal(0));
        }
    }
    let at = 0;
    const vectors = simd ? bytes - bytes % 16 : 0;
    // Each run lies on its pointer's page, so in its frame: each pointer placed once.
    const to = placedPointer(e, edi, 'to');
    const from = movs ? placedPointer(e, esi, 'from') : -1;
    // Places (`placedPointer`): a memory64's are its own addresses.
    for (; at < vectors; at += 16)
    {
        b.localGet(to);
        if (movs)
        {
            b.localGet(from).simdMem(SIMD.load, { offset: at, align: 0, place: true });
        }
        else
        {
            b.localGet(e.vecTempLocal(0));
        }
        b.simdMem(SIMD.store, { offset: at, align: 0, place: true });
    }
    for (const [width, kind] of /** @type {const} */ ([[8, 'i64'], [4, 'i64_32'], [2, 'i64_16'],
        [1, 'i64_8']]))
    {
        for (; at + width <= bytes; at += width)
        {
            b.localGet(to);
            if (movs)
            {
                b.localGet(from).load(width === 8 ? 'i64' : `${kind}u`,
                    { offset: at, place: true });
            }
            else
            {
                b.localGet(Local.t64);
            }
            b.store(kind, { offset: at, place: true });
        }
    }
    for (const pointer of movs ? [edi, esi] : [edi])
    {
        b.localGet(pointer).i32const(bytes).op(I32.add).localSet(pointer);
    }
    b.i32const(0).localSet(ecx);
    b.localGet(Local.budget).i32const(units).op(I32.sub).localTee(Local.budget)
        .i32const(0).op(I32.leS);
    e.openGuard('shortSpent', EMPTY);
    e.exitAt(instruction.eip, Exit.BUDGET);
    e.close();
    b.br(e.depthOf('done'));
    e.close();
}

/**
 * A `rep movs` or `rep stos` takes, per turn of its loop, every element that
 * lies wholly on the current page of each pointer the way DF goes (as far as
 * ecx and the budget go) at once: one flag test of those pages --
 * inaccessible for either, code for the destination -- then one
 * `memory.copy`, or a fill, over the bytes the run spans, with ecx, the
 * pointers, the count and the budget moved by the whole run. Anything else
 * takes the per-element path after it: an element across a page, a flagged
 * page, and a copy whose destination lies just ahead of its source the way
 * the copy goes (the processor reads there what it has just written, which a
 * memmove does not). What the run leaves -- registers, memory, count, the
 * budget exit on the instruction -- is what as many single elements leave.
 *
 * The budget is charged a unit for every 16 bytes the run moves, a begun one
 * whole, where the per-element path charges an element: the quantum is how
 * long a thread may hold the machine, and a fill or a copy of 16 bytes costs
 * about what one translated instruction does. Charged an element, a `rep` of
 * bytes would end its slice sixteen times as often as its time does, and
 * each end costs a turn of the host's scheduler and the rest of the `rep` on
 * an interpreter tier.
 *
 * @param {E} e @param {Instruction} instruction
 */
function bulkString(e, instruction){
    const { b } = e;
    const { op, size } = instruction;
    const elementShift = Math.log2(size);
    const ecx = registerLocal(e, 1);
    const esi = registerLocal(e, 6);
    const edi = registerLocal(e, 7);
    const movs = op === 'movs';
    const up = ()=>b.localGet(Local.t2).i32const(size).op(I32.eq);
    const turn = bulkTurn(e, size);
    b.localGet(Local.budget).i32const(0).op(I32.gtS);
    e.openIf('bulk', EMPTY);
    turn.run(movs ? [edi, esi] : [edi]);
    b.localGet(Local.t0).i32const(elementShift).op(I32.shl).localSet(Local.t1);
    b.localGet(Local.t0).i32const(0).op(I32.ne);
    turn.clear(edi, PageFlag.INACCESSIBLE | STORE_FLAGS);
    b.op(I32.and);
    if (movs)
    {
        turn.clear(esi, PageFlag.INACCESSIBLE);
        b.op(I32.and);
        // Not 0 < the destination's lead on the source, the way the copy
        // goes, < the run's bytes: (lead - 1) >=u (bytes - 1).
        b.localGet(edi).localGet(esi).op(I32.sub).localGet(esi).localGet(edi).op(I32.sub);
        up();
        b.select().i32const(1).op(I32.sub)
            .localGet(Local.t1).i32const(1).op(I32.sub).op(I32.geU).op(I32.and);
    }
    e.openIf('bulkPages', EMPTY);
    /**
     * The run's lowest byte in memory: the pointer going up, going down the
     * pointer less the bytes before its own element.
     * @param {number} pointer
     */
    const lowest = pointer=>{
        b.localGet(pointer).localGet(pointer).i32const(size).op(I32.add).localGet(Local.t1)
            .op(I32.sub);
        up();
        b.select();
        // The run lies on the pointer's page, so in its frame.
        inFrame(e, pointer, ()=>placedAddress(e));
    };
    if (movs)
    {
        lowest(edi);
        lowest(esi);
        b.localGet(Local.t1).memoryCopy();
    }
    else
    {
        // A value of one byte repeated is a fill; any other is stored a word
        // at a time, still with no test between.
        const lanes = size === 1 ? 1 : size === 2 ? 0x0101 : 0x01010101;
        b.localGet(registerLocal(e, 0)).i32const(0xff).op(I32.and).i32const(lanes).op(I32.mul)
            .localGet(registerLocal(e, 0));
        mask(e, size);
        b.op(I32.eq);
        e.openIf('fill', EMPTY);
        lowest(edi);
        b.localGet(registerLocal(e, 0)).localGet(Local.t1).memoryFill();
        b.else();
        lowest(edi);
        b.localTee(Local.addr);
        // The run's end, in the page-flags local: no access is checked
        // until the loop is done, and the next check sets it afresh.
        b.localGet(Local.t1).op(I32.add).localSet(Local.pflags);
        e.openLoop('words');
        b.localGet(Local.addr).localGet(registerLocal(e, 0));
        b.storeAt(storeKind(size), 0);
        b.localGet(Local.addr).i32const(size).op(I32.add).localTee(Local.addr)
            .localGet(Local.pflags).op(I32.ne);
        b.brIf(e.depthOf('words'));
        e.close();
        e.close();
    }
    // The pointers move by the elements times the step.
    for (const pointer of movs ? [edi, esi] : [edi])
    {
        b.localGet(pointer).localGet(Local.t0).localGet(Local.t2).op(I32_EXTRA.mul).op(I32.add)
            .localSet(pointer);
    }
    b.localGet(ecx).localGet(Local.t0).op(I32.sub).localSet(ecx);
    b.localGet(Local.budget).localGet(Local.t1).i32const((1 << BULK_UNIT_SHIFT) - 1).op(I32.add)
        .i32const(BULK_UNIT_SHIFT).op(I32.shrU).op(I32.sub).localSet(Local.budget);
    b.localGet(Local.budget).i32const(0).op(I32.leS);
    e.openGuard('bulkSpent', EMPTY);
    e.exitAt(instruction.eip, Exit.BUDGET);
    e.close();
    b.br(e.depthOf('again'));
    e.close();
    e.close();
}

/**
 * Long mode's `bulkString`: a `rep movs` or `rep stos` whose pointers lie
 * below 4 GiB takes, per turn of its loop, every element wholly on each
 * pointer's current page the way DF goes, as far as rcx goes, at once -- one
 * flag test of those pages, then one `memory.copy` or fill -- with rcx and
 * the pointers moved by the whole run. A pointer past 4 GiB, an element
 * across a page, a flagged page, a copy whose destination lies just ahead of
 * its source the way it goes, and a `stos` of a value that is not one byte
 * repeated take the per-element path after it. No budget is looked at: long
 * mode counts a `rep` as one instruction, run whole.
 *
 * @param {E} e @param {Instruction} instruction
 * @param {number} step  the local holding the step, the element's size or its negative
 */
function bulkStringLong(e, instruction, step){
    const { b } = e;
    b.localGet(registerLocal(e, 7));
    if (instruction.op === 'movs')
    {
        b.localGet(registerLocal(e, 6)).op(I64.or);
    }
    b.i64const(32n).op(I64.shrU).op(I64.eqz);
    e.openIf('bulk', EMPTY);
    belowFourGiB(e, ()=>bulkRunLong(e, instruction, step));
    e.close();
}

/**
 * `bulkStringLong`'s run, its pointers below 4 GiB.
 *
 * @param {E} e @param {Instruction} instruction @param {number} step
 */
function bulkRunLong(e, instruction, step){
    const { b } = e;
    const { op, size } = instruction;
    const elementShift = Math.log2(size);
    const rax = registerLocal(e, 0);
    const rcx = registerLocal(e, 1);
    const rsi = registerLocal(e, 6);
    const rdi = registerLocal(e, 7);
    const movs = op === 'movs';
    // The pointers' low words, which are the pointers here: the destination's in
    // `addr`, the source's in `pflags`, neither read again before an access sets it.
    const low = new Map([[rdi, Local.addr], [rsi, Local.pflags]]);
    const up = ()=>b.localGet(Local.t2);
    const turn = bulkTurn(e, size, up);
    for (const pointer of movs ? [rdi, rsi] : [rdi])
    {
        b.localGet(pointer).op(I64.wrap).localSet(/** @type {number} */ (low.get(pointer)));
    }
    b.localGet(step).i64const(size).op(I64.eq).localSet(Local.t2);
    // As many elements as rcx counts, a page's worth at most.
    b.localGet(rcx).i64const(4096n).localGet(rcx).i64const(4096n).op(I64.ltU).select()
        .op(I64.wrap).localSet(Local.t0);
    for (const pointer of movs ? [rdi, rsi] : [rdi])
    {
        turn.room(/** @type {number} */ (low.get(pointer)));
        turn.minInto();
    }
    b.localGet(Local.t0).i32const(elementShift).op(I32.shl).localSet(Local.t1);
    b.localGet(Local.t0).i32const(0).op(I32.ne);
    turn.clear(Local.addr, PageFlag.INACCESSIBLE | STORE_FLAGS);
    b.op(I32.and);
    if (movs)
    {
        turn.clear(Local.pflags, PageFlag.INACCESSIBLE);
        b.op(I32.and);
        // Not 0 < the destination's lead on the source, the way the copy
        // goes, < the run's bytes: (lead - 1) >=u (bytes - 1).
        b.localGet(Local.addr).localGet(Local.pflags).op(I32.sub)
            .localGet(Local.pflags).localGet(Local.addr).op(I32.sub);
        up();
        b.select().i32const(1).op(I32.sub)
            .localGet(Local.t1).i32const(1).op(I32.sub).op(I32.geU).op(I32.and);
    }
    else
    {
        // A value of one byte repeated is a fill.
        const lanes = (1n << BigInt(size * 8)) / 255n;
        const width = size === 8 ? 0xffffffffffffffffn : (1n << BigInt(size * 8)) - 1n;
        b.localGet(rax).i64const(0xffn).op(I64.and).i64const(BigInt.asIntN(64, lanes))
            .op(I64.mul).localGet(rax).i64const(BigInt.asIntN(64, width)).op(I64.and)
            .op(I64.eq).op(I32.and);
    }
    e.openIf('bulkPages', EMPTY);
    /**
     * The run's lowest byte in memory: the pointer going up, going down the
     * pointer less the bytes before its own element.
     * @param {number} pointer
     */
    const lowest = pointer=>{
        b.localGet(pointer).localGet(pointer).i32const(size).op(I32.add).localGet(Local.t1)
            .op(I32.sub);
        up();
        b.select();
        // The run lies on the pointer's page, so in its frame.
        inFrame(e, pointer, ()=>placedAddress(e));
    };
    lowest(Local.addr);
    if (movs)
    {
        lowest(Local.pflags);
        b.localGet(Local.t1).memoryCopy();
    }
    else
    {
        b.localGet(rax).op(I64.wrap).localGet(Local.t1).memoryFill();
    }
    // The pointers move by the elements times the step.
    for (const pointer of movs ? [rdi, rsi] : [rdi])
    {
        b.localGet(pointer).localGet(Local.t0).op(I64.extendU).localGet(step).op(I64.mul)
            .op(I64.add).localSet(pointer);
    }
    b.localGet(rcx).localGet(Local.t0).op(I64.extendU).op(I64.sub).localSet(rcx);
    b.br(e.depthOf('again'));
    e.close();
}

/**
 * A `repe` or `repne` `cmps` or `scas` passes over, per turn of its loop, the
 * elements that do not stop it among those that lie wholly on the pointers'
 * current pages the way DF goes (as far as ecx and the budget go), all but
 * the last of them: a loop of a load, or two, and a compare, with ecx and
 * the pointers moved past them and the budget charged by their bytes as
 * `bulkString` charges. The element after them -- the one that stops the
 * instruction, or the last of the pages or of the count -- then takes the
 * per-element path, which sets the flags from it, tests the stop condition
 * and the budget, and faults on its page: however the instruction leaves --
 * done, out of budget, at a fault on the next page -- it leaves with the
 * flags of the last element it ran, as the processor does. A page that
 * cannot be read, an element across a page, and the last element on the way
 * take the per-element path alone.
 *
 * @param {E} e @param {Instruction} instruction
 */
function bulkScan(e, instruction){
    const { b } = e;
    const { op, size, prefixes } = instruction;
    const elementShift = Math.log2(size);
    const ramBase = e.layout.ramBase;
    const ecx = registerLocal(e, 1);
    const esi = registerLocal(e, 6);
    const edi = registerLocal(e, 7);
    const cmps = op === 'cmps';
    const turn = bulkTurn(e, size);
    b.localGet(Local.budget).i32const(0).op(I32.gtS);
    e.openIf('passing', EMPTY);
    turn.run(cmps ? [edi, esi] : [edi]);
    b.localGet(Local.t0).i32const(1).op(I32.gtU);
    turn.clear(edi, PageFlag.INACCESSIBLE);
    b.op(I32.and);
    if (cmps)
    {
        turn.clear(esi, PageFlag.INACCESSIBLE);
        b.op(I32.and);
    }
    e.openIf('passPages', EMPTY);
    // addr walks the destination, the end it stops short of in the
    // page-flags local; a compare's source is addr + (esi - edi), in t1, and
    // a scan's value is in the count local.
    b.localGet(edi).localTee(Local.addr).localGet(Local.t0).i32const(1).op(I32.sub)
        .localGet(Local.t2).op(I32_EXTRA.mul).op(I32.add).localSet(Local.pflags);
    if (cmps)
    {
        b.localGet(esi).localGet(edi).op(I32.sub).localSet(Local.t1);
    }
    else
    {
        b.localGet(registerLocal(e, 0));
        mask(e, size);
        b.localSet(Local.count);
    }
    e.open('stops', EMPTY);
    e.openLoop('pass');
    if (cmps)
    {
        inFrame(e, esi, ()=>b.localGet(Local.addr).localGet(Local.t1).op(I32.add)
            .load(loadKind(size), ramAt(ramBase)));
    }
    else
    {
        b.localGet(Local.count);
    }
    inFrame(e, edi, ()=>b.localGet(Local.addr).load(loadKind(size), ramAt(ramBase)));
    // repe stops on a difference, repne on an equal pair.
    b.op(prefixes.rep ? I32.ne : I32.eq);
    b.brIf(e.depthOf('stops'));
    b.localGet(Local.addr).localGet(Local.t2).op(I32.add).localTee(Local.addr)
        .localGet(Local.pflags).op(I32.ne);
    b.brIf(e.depthOf('pass'));
    e.close();
    e.close();
    // The bytes passed, signed the way the step goes, then their magnitude.
    b.localGet(Local.addr).localGet(edi).op(I32.sub).localSet(Local.t0);
    if (cmps)
    {
        b.localGet(esi).localGet(Local.t0).op(I32.add).localSet(esi);
    }
    b.localGet(Local.addr).localSet(edi);
    b.localGet(Local.t0).localGet(Local.t2).i32const(31).op(I32.shrS).localTee(Local.t1)
        .op(I32.xor).localGet(Local.t1).op(I32.sub).localSet(Local.t0);
    b.localGet(ecx).localGet(Local.t0).i32const(elementShift).op(I32.shrU).op(I32.sub)
        .localSet(ecx);
    b.localGet(Local.budget).localGet(Local.t0).i32const((1 << BULK_UNIT_SHIFT) - 1).op(I32.add)
        .i32const(BULK_UNIT_SHIFT).op(I32.shrU).op(I32.sub).localSet(Local.budget);
    e.close();
    e.close();
}

/**
 * The string instructions, with and without a repeat prefix: a loop over
 * ecx with the direction from DF, each iteration counted as one
 * instruction against the budget.
 *
 * @param {E} e @param {Instruction} instruction
 */
function stringInstruction(e, instruction){
    const { b } = e;
    const { op, size, prefixes } = instruction;
    const repeat = prefixes.rep || prefixes.repne;
    // The source, [esi], takes a segment override; the destination, es:[edi],
    // does not. Of the segments only fs has a base.
    const fsSource = instruction.operands.some(operand=>operand.kind === 'mem'
        && operand.base === 6 && operand.segment === 4);
    // Long mode's pointers and count are quadwords: rsi, rdi and rcx.
    const long = isLong(e);
    const pointerOps = long ? I64 : I32;
    // The step: -size when DF is set, +size otherwise, in t2 (select takes
    // its two values first and the condition last).
    const step = long ? LONG_WIDE + 2 : Local.t2;
    if (long)
    {
        b.i64const(-size).i64const(size);
    }
    else
    {
        b.i32const(-size).i32const(size);
    }
    b.localGet(Local.flags).i32const(DF).op(I32.and).i32const(0).op(I32.ne);
    b.op(0x1b).localSet(step);
    const esi = registerLocal(e, 6);
    const edi = registerLocal(e, 7);
    const ecx = registerLocal(e, 1);
    /** @param {number} local */
    const advance = local=>b.localGet(local).localGet(step).op(pointerOps.add).localSet(local);
    // An element read and held: a quadword's in an i64.
    const held = size === 8 ? Local.t64b : Local.t1;
    const compare = op === 'cmps' || op === 'scas';
    if (repeat)
    {
        // Each iteration is counted as one instruction, and the instruction
        // itself once more when it completes: N + 1 for N iterations, where a
        // slice that stops it has charged the iterations it ran alone (and the
        // interpreter counts a whole rep as one). The budget is looked at every
        // iteration, and a slice that runs out in the middle leaves with EIP on
        // the instruction, whose remaining count is what ecx, esi and edi then
        // hold. Long mode's counts a `rep` as one instruction, run whole, as its
        // interpreter counts and runs it.
        if (!long)
        {
            e.blockRetired--;
        }
        const bulky = !long && (op === 'movs' || op === 'stos')
            && e.context.undo === undefined && !fsSource;
        // Long mode's: pointers below 4 GiB (`bulkStringLong`).
        const bulkyLong = long && (op === 'movs' || op === 'stos')
            && e.context.undo === undefined;
        e.open('done', EMPTY);
        if (bulky)
        {
            // Ahead of the loop, where the count is the one the block set: a
            // turn of the bulk path leaves less.
            shortString(e, instruction);
        }
        e.openLoop('again');
        b.localGet(ecx).op(pointerOps.eqz);
        b.brIf(e.depthOf('done'));
        if (bulky)
        {
            bulkString(e, instruction);
        }
        if (bulkyLong)
        {
            bulkStringLong(e, instruction, step);
        }
        if (!long && compare && !fsSource)
        {
            bulkScan(e, instruction);
        }
    }
    if (compare)
    {
        e.pending = null;
    }
    // Each access is checked where it happens; a fault inside a `rep` leaves
    // EIP on the instruction with the count and the pointers as far as they
    // got, which is what the processor does too.
    const counted = !repeat || long;
    /** @param {number} pointer */
    const checkedLoad = pointer=>{
        if (long)
        {
            b.localGet(pointer);
            windowAddress(e);
        }
        else
        {
            b.localGet(pointer);
            if (pointer === esi && fsSource)
            {
                atState(e.context, b).loadAt('i32', e.layout.fsBase).op(I32.add);
            }
            b.localSet(Local.addr);
        }
        checkAccess(e, size, { counted, window: long });
        b.localGet(Local.addr).load(size === 8 ? 'i64' : loadKind(size),
            ram(e));
    };
    /**
     * A checked store at the pointer of the value `pushValue` pushes.
     * @param {number} pointer @param {() => void} pushValue
     */
    const checkedStore = (pointer, pushValue)=>{
        if (long)
        {
            b.localGet(pointer);
            windowAddress(e);
        }
        else
        {
            b.localGet(pointer).localSet(Local.addr);
        }
        checkAccess(e, size, { counted, store: true, window: long });
        noteStore(e, size);
        b.localGet(Local.addr);
        pushValue();
        b.store(size === 8 ? 'i64' : storeKind(size), ram(e));
    };
    /** The accumulator's low `size` bytes, as `readOp` has them. */
    const accumulator = ()=>readOp(e, /** @type {Operand} */ ({ kind: 'reg', reg: 0, size }));
    switch (op)
    {
        case 'movs':
            checkedLoad(esi);
            b.localSet(held);
            checkedStore(edi, ()=>b.localGet(held));
            advance(esi);
            advance(edi);
            break;
        case 'stos':
            checkedStore(edi, accumulator);
            advance(edi);
            break;
        case 'lods':
            checkedLoad(esi);
            writeReg(e, 0, size, false, true);
            advance(esi);
            break;
        case 'cmps':
            // The source's element waits in t1 until the destination's is
            // read: a fault there leaves the record of the compare before,
            // whose first operand the flags are folded from.
            checkedLoad(esi);
            b.localSet(held);
            checkedLoad(edi);
            setOperand(e, Local.op2, size);
            if (long)
            {
                b.localGet(held);
                setOperand(e, Local.op1, size);
                getOperand(e, Local.op1, size);
            }
            else
            {
                b.localGet(Local.t1).localTee(Local.op1);
            }
            getOperand(e, Local.op2, size);
            b.op(opsOf(size).sub);
            mask(e, size);
            e.record(Kind.SUB, size);
            b.drop();
            advance(esi);
            advance(edi);
            break;
        default: // scas
            accumulator();
            setOperand(e, Local.op1, size);
            checkedLoad(edi);
            setOperand(e, Local.op2, size);
            getOperand(e, Local.op1, size);
            getOperand(e, Local.op2, size);
            b.op(opsOf(size).sub);
            mask(e, size);
            e.record(Kind.SUB, size);
            b.drop();
            advance(edi);
    }
    if (repeat)
    {
        if (long)
        {
            b.localGet(ecx).i64const(1n).op(I64.sub).localSet(ecx);
        }
        else
        {
            b.localGet(ecx).i32const(1).op(I32.sub).localSet(ecx);
        }
        if (!long)
        {
            b.localGet(Local.budget).i32const(1).op(I32.sub).localSet(Local.budget);
        }
        if (compare)
        {
            // rep: stop when not equal; repne: stop when equal. Before the
            // budget: an iteration that met its stop has ended the
            // instruction, and a slice leaving on it would resume the scan.
            b.localGet(Local.res).op(long ? I64.eqz : I32.eqz);
            if (prefixes.rep)
            {
                b.op(I32.eqz);
            }
            b.brIf(e.depthOf('done'));
        }
        if (!long)
        {
            b.localGet(Local.budget).i32const(0).op(I32.leS);
            e.openGuard('spent', EMPTY);
            e.exitAt(instruction.eip, Exit.BUDGET);
            e.close();
        }
        b.br(e.depthOf('again'));
        e.close();
        e.close();
        if (!long)
        {
            e.blockRetired++;
        }
        e.pending = null;
    }
    return true;
}

/**
 * A switch's jump at 32 bits whose table read goes untested (`wrapsRead`) and
 * lies in RAM: the index picks its table entry by a `br_table` before any
 * read, and each entry that named a case when the region was formed is read
 * at its own address, a constant, and compared with that case -- where the
 * target read first took the index's sum, its wrap into RAM and a load, and
 * then the `br_table`. The read is the processor's: an entry inside the
 * table is the address the wrapped one reads. An index past the table, an
 * entry written since, or one naming no case leaves the cases for the jump's
 * own read and exit, which the caller emits after. False, and nothing
 * emitted, for any other jump.
 *
 * @param {E} e
 */
function casesByEntry(e){
    const { b } = e;
    const table = e.region.blocks[e.blockIndex].exit.table;
    if (table === undefined || isLong(e) || !wrapsRead(e, false)
        || table.address + 4 * table.entries.length > fixedEnd(e)
        || e.layout.space !== undefined)
    {
        return false;
    }
    const taken = table.entries.map(target=>e.labels.has(target));
    if (!taken.some(Boolean))
    {
        return false;
    }
    // Charged once, at the block's depth, for every way out below.
    e.charge();
    e.open('switchOut', EMPTY);
    const arms = table.entries.map((_, i)=>i).filter(i=>taken[i]);
    for (let k = arms.length - 1; k >= 0; k--)
    {
        e.open(controlName('entry', k), EMPTY);
    }
    b.localGet(registerLocal(e, table.index));
    b.brTable(table.entries.map((_, i)=>{
        const k = arms.indexOf(i);
        return k < 0 ? e.depthOf('switchOut') : e.depthOf(controlName('entry', k));
    }), e.depthOf('switchOut'));
    for (let k = 0; k < arms.length; k++)
    {
        e.close();
        e.markArm();
        const target = table.entries[arms[k]];
        b.i32const(table.address + 4 * arms[k]).load('i32', ram(e))
            .i32const(target | 0).op(I32.eq);
        e.openIf('case');
        e.jumpTo(target);
        e.close();
        b.br(e.depthOf('switchOut'));
    }
    e.close();
    return true;
}

/**
 * A switch's jump (`SwitchTable`, the target already in `eip`, long mode's whole
 * in `LONG_WIDE`): the index picks its case by a `br_table`, and a case whose
 * table entry still names the target it was formed with is a jump inside the
 * region. Anything else -- an index past the table, an entry written since, a
 * case the region did not take in -- falls out to the jump's own exit.
 *
 * @param {E} e
 */
function switchCases(e){
    const { b } = e;
    const table = e.region.blocks[e.blockIndex].exit.table;
    if (table === undefined)
    {
        return;
    }
    const cases = [...new Set(table.entries)].filter(target=>e.labels.has(target));
    if (cases.length === 0)
    {
        return;
    }
    // Charged once, at the block's depth, for every way out below.
    e.charge();
    if (table.before !== undefined)
    {
        // The table's read wrote the index over (MSVC's `mov eax, [rcx + rax*4 + d];
        // add rax, rcx; jmp rax`): the register holds the target, not the index, so
        // the target alone picks the case, matched with each in turn.
        // ponytail: a compare per case; a br_table on the index saved at `before`
        // if a switch of hundreds of cases shows in a profile.
        for (const target of cases)
        {
            e.markArm();
            // Long mode's alone (`region-switch64.js`): the whole target in `LONG_WIDE`.
            b.localGet(LONG_WIDE).i64const(codeAddress(e, target)).op(I64.eq);
            e.openIf('case');
            e.jumpTo(target);
            e.close();
        }
        return;
    }
    e.open('switchOut', EMPTY);
    for (let k = cases.length - 1; k >= 0; k--)
    {
        e.open(controlName('case', k), EMPTY);
    }
    b.localGet(registerLocal(e, table.index));
    if (isLong(e))
    {
        // The low half alone: the index only picks which case's address the
        // target is matched with, and a case is taken only on a match, so an
        // index past the low half picks a case the target does not name.
        b.op(I64.wrap);
    }
    b.brTable(table.entries.map(target=>{
        const k = cases.indexOf(target);
        return k < 0 ? e.depthOf('switchOut') : e.depthOf(controlName('case', k));
    }), e.depthOf('switchOut'));
    for (let k = 0; k < cases.length; k++)
    {
        e.close();
        e.markArm();
        if (isLong(e))
        {
            b.localGet(LONG_WIDE).i64const(codeAddress(e, cases[k])).op(I64.eq);
        }
        else
        {
            b.localGet(Local.eip).i32const(cases[k]).op(I32.eq);
        }
        e.openIf('case');
        e.jumpTo(cases[k]);
        e.close();
        b.br(e.depthOf('switchOut'));
    }
    e.close();
}
