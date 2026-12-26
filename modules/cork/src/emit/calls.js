/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * calls - a guest call out of a region made as a wasm call (`callReturn`), and the way back.
 *
 * What a call does beside its own state is one function a module, `addGuestCall`: the return
 * address put on the call stack, the target's slot of the entry hash read, and its function
 * tail-called, so that its `ret` comes back to the call itself. Written out at every call it
 * took six cache lines of machine code, all of them run, and a program of many calls waited
 * for code: counting instructions called that the cheaper. A `ret`, as any transfer, first asks
 * whether it goes where the innermost call waits (`backToCall`).
 */

import { Body, EMPTY } from '../wasm/encoder.js';
import { ValType } from '../wasm/types.js';
import { I32, I64 } from './flags.js';
import { firstSlot } from './hash-slot.js';
import { CALL_HASH, CALL_STRIDE, Mechanism, Tables, mechanismAt } from '../runtime/layout.js';
import { ANY_TOP, TransferPath } from '../runtime/entries.js';
import { atState, atTables, helperMemory, intoState, intoTables } from './bases.js';
import { Exit, Local, STATE_PARAMS, checkSlot, writeCarried } from './module.js';

/** @typedef {import('./region.js').ModuleContext} ModuleContext */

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
    // What a region tells the module's guest call beside the parameters it hands on: where the
    // call returns, and its own address where it is sampled. Two parameters more moved all that
    // lie on the stack at every call and every way on from it.
    NEXT: 2572,
    SITE: 2576,
    // In a run that counts, whether a region's `ret` was counted as it left (`countReturn`).
    COUNTED: 2580,
    // The work charged to turns past the instructions they retired (`chargeWork`), all told
    // and wrapping: what its host reads of it is how much it went up by.
    WORK: 2584,
    // One more than `LIMIT` of them: over all that wait, where the host enters more code
    // meanwhile, lies an address no code is at.
    STACK: 2592,
    // A deeper call leaves for the host, which enters its callee with the stack empty: the
    // wasm stack stays bounded, at the most the stack holds, less `SHORT`.
    LIMIT: 256,
});

/** One more, or `by`, of a mechanism a profiling run counts.
 * @param {ModuleContext} context @param {Body} b @param {number} mechanism
 * @param {bigint} [by] */
function count(context, b, mechanism, by = 1n){
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.blockProfile)
    {
        const at = context.layout.tables + mechanismAt(context.layout, mechanism);
        atTables(context, atTables(context, b)).loadAt('i64', at).i64const(by).op(I64.add)
            .storeAt('i64', at);
    }
}

/**
 * An indirect call's address and target into the layout's call profile while the runtime has
 * it on (`callProfile`), from which it learns the callees to form into the caller. About one
 * call in `CALL_STRIDE` is kept, so that the sixteen are not the same few before the slice
 * ends, and which is the count's golden ratio hash: every sixty-fourth of a loop over sixteen
 * objects would see one of them.
 *
 * @param {ModuleContext} context @param {Body} b @param {number} scratch  an i32 local
 * @param {() => void} site @param {() => void} target  each pushes its address
 */
export function sampleCall(context, b, scratch, site, target){
    const at = /** @type {number} */ (context.layout.callProfile);
    atState(context, b).loadAt('i32', at);
    b.if(EMPTY);
    atState(context, atState(context, b)).loadAt('i32', at + 4).localTee(scratch)
        .i32const(1).op(I32.add).storeAt('i32', at + 4);
    b.localGet(scratch).i32const(CALL_HASH | 0).op(I32.mul)
        .i32const(32 - Math.log2(CALL_STRIDE)).op(I32.shrU).op(I32.eqz);
    b.if(EMPTY);
    b.localGet(scratch).i32const(Math.log2(CALL_STRIDE)).op(I32.shrU).i32const(15).op(I32.and)
        .i32const(3).op(I32.shl);
    intoState(context, b).localTee(scratch);
    site();
    b.storeAt('i32', at + 8);
    b.localGet(scratch);
    target();
    b.storeAt('i32', at + 12);
    b.end();
    b.end();
}

/** The guest call's sample, its site in the state page. Apart, as only a profiled module's has
 * one. @param {ModuleContext} context @param {Body} b @param {number} depth  scratch
 * @param {number} target */
function sampleWaiting(context, b, depth, target){
    sampleCall(context, b, depth, ()=>atState(context, b)
        .loadAt('i32', context.layout.regs + CallStack.SITE), ()=>b.localGet(target));
}

/** Pushes a region's parameters past the label. @param {Body} b */
function passState(b){
    for (let local = Local.budget; local < STATE_PARAMS; local++)
    {
        b.localGet(local);
    }
}

/** A hash slot's quadword past its key: the table index, the label, the top, the empty code. */
const SLOT_WORD = Object.freeze({ offset: 4, align: 2 });

/**
 * Writes the module's guest call, a function of a region's type with the target in the label's
 * place; the return address and, `sampled`, the call's own are in the state page. Past the
 * thread's depth or with the budget spent it leaves for the host, which every call waiting
 * passes up. Its slot is the first the target hashes to, holding it for any top or the machine's
 * and doing something; anything else is the transfer's to find.
 *
 * @param {ModuleContext} context @param {boolean} sampled
 * @returns {number} its function index
 */
export function addGuestCall(context, sampled){
    const { m, layout } = context;
    const { i32, i64 } = ValType;
    const target = Local.label;
    const depth = STATE_PARAMS, slot = depth + 1, word = depth + 2;
    const locals = [i32, i32, i64];
    const b = new Body();
    b.range = context.width.range ?? -1;
    b.memory64 = helperMemory(layout, locals, depth);
    if (sampled)
    {
        sampleWaiting(context, b, depth, target);
    }
    b.block(EMPTY); // leaves
    atState(context, b).loadAt('i32', layout.regs + CallStack.DEPTH).localTee(depth);
    atState(context, b).loadAt('i32', layout.regs + CallStack.SHORT).op(I32.add)
        .i32const(CallStack.LIMIT).op(I32.geU).brIf(0);
    b.localGet(Local.budget).i32const(0).op(I32.leS).brIf(0);
    b.localGet(depth).i32const(2).op(I32.shl);
    intoState(context, b);
    atState(context, b).loadAt('i32', layout.regs + CallStack.NEXT)
        .storeAt('i32', layout.regs + CallStack.STACK);
    atState(context, b).localGet(depth).i32const(1).op(I32.add)
        .storeAt('i32', layout.regs + CallStack.DEPTH);
    if (context.placed === undefined)
    {
        firstSlot(b, target, layout).i32const(Tables.HASH_SLOT).op(I32.mul)
            .i32const(layout.tables + Tables.HASH).op(I32.add);
        intoTables(context, b).localSet(slot);
        b.block(EMPTY); // through the transfer
        b.localGet(slot).load('i32').localGet(target).op(I32.ne).brIf(0);
        // The label, the top and the empty code in one load, so that they are one entry's. An
        // empty slot's top is 0 and a removed one's 0xff: neither is any top, and a call to
        // address 0 or all ones, the keys of the two, is the transfer's to fault.
        b.localGet(slot).load('i64', SLOT_WORD).localTee(word)
            .i64const(48n).op(I64.shrU).op(I64.wrap).i32const(ANY_TOP).op(I32.ne);
        b.if(EMPTY);
        b.localGet(word).i64const(48n).op(I64.shrU).op(I64.wrap);
        atState(context, b).loadAt('i32_8u', layout.x87Top).op(I32.ne).brIf(1);
        b.localGet(target).i32const(1).op(I32.add).i32const(1).op(I32.leU).brIf(1);
        b.end();
        if (context.check)
        {
            checkSlot(context.check, b, TransferPath.linked, target, slot, word);
        }
        count(context, b, Mechanism.CALL_LINKED);
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.countTransfers)
        {
            const at = layout.tables + Tables.TRANSFERS;
            atTables(context, atTables(context, b)).loadAt('i32', at).i32const(1).op(I32.add)
                .storeAt('i32', at);
        }
        b.localGet(word).i64const(32n).op(I64.shrU).op(I64.wrap).i32const(0xffff).op(I32.and);
        passState(b);
        b.localGet(word).op(I64.wrap);
        if (context.crossTailCalls === false)
        {
            // The callee may be another instance's, and a plain call into one is sound. It
            // keeps this function's frame while the guest call waits.
            b.callIndirect(context.regionType, 0).return();
        }
        else
        {
            b.returnCallIndirect(context.regionType, 0);
        }
        b.end(); // through the transfer
    }
    b.localGet(target);
    passState(b);
    b.returnCall(/** @type {number} */ (context.transfer));
    b.end(); // leaves
    writeCarried(context, b, target);
    b.i32const(Exit.UNTRANSLATED);
    return m.function(context.regionType, locals, b);
}

/** Counts a region's `ret` as one that left, till it is known to answer a call.
 * @param {ModuleContext} context @param {Body} b */
export function countReturn(context, b){
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.blockProfile)
    {
        count(context, b, Mechanism.RET_LEFT);
        atState(context, b).i32const(1)
            .storeAt('i32', context.layout.regs + CallStack.COUNTED);
    }
}

/** One that answered a call, no longer left: the interpreter's were never counted so.
 * @param {ModuleContext} context @param {Body} b */
function countAnswer(context, b){
    count(context, b, Mechanism.RET_TO_CALL);
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && context.blockProfile)
    {
        const at = context.layout.regs + CallStack.COUNTED;
        atState(context, b).loadAt('i32', at);
        b.if(EMPTY);
        count(context, b, Mechanism.RET_LEFT, -1n);
        atState(context, b).i32const(0).storeAt('i32', at);
        b.end();
    }
}

/**
 * At the head of the transfer: a target the innermost guest call waits at is that call's
 * `ret`, or a jump to where it returns. The call is taken off the stack, the registers the
 * parameters carry written back and what is left of the budget put where the call takes it.
 *
 * @param {ModuleContext} context @param {Body} b @param {number} target @param {number} depth
 */
export function backToCall(context, b, target, depth){
    const { layout } = context;
    atState(context, b).loadAt('i32', layout.regs + CallStack.DEPTH).localTee(depth);
    b.if(EMPTY);
    b.localGet(depth).i32const(2).op(I32.shl);
    intoState(context, b).loadAt('i32', layout.regs + CallStack.STACK - 4)
        .localGet(target).op(I32.eq);
    b.if(EMPTY);
    countAnswer(context, b);
    beginAnswer(context, b, depth);
    b.localGet(Local.budget);
    finishAnswer(context, b);
    b.end();
    b.end();
}

/**
 * Answers the innermost guest call, its callee done: `esp` and all the parameters do not carry
 * are in the state block. What is left of the budget is pushed between this and `finishAnswer`.
 *
 * @param {ModuleContext} context @param {Body} b @param {number} depth  its place on the stack
 */
export function beginAnswer(context, b, depth){
    const { layout, width } = context;
    atState(context, b).localGet(depth).i32const(1).op(I32.sub)
        .storeAt('i32', layout.regs + CallStack.DEPTH);
    for (let i = 0; i < width.carried.length; i++)
    {
        atState(context, b).localGet(Local.reg + i).storeAt(width.bits === 64 ? 'i64' : 'i32',
            layout.regs + width.carried[i] * width.slot);
    }
    atState(context, b);
}

/** @param {ModuleContext} context @param {Body} b */
export function finishAnswer(context, b){
    b.storeAt('i32', context.layout.regs + CallStack.BUDGET);
    b.i32const(Exit.RETURNED).return();
}
