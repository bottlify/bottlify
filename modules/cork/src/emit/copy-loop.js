/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The byte copy loop a compiler makes of a freestanding memcpy, `movs; cmp;
 * jne` back to itself, run whole before the loop when it is short and its
 * pages are plain: one test of the run, the bytes moved eight at a time, the
 * pointers, the budget and the compare's flags left as the loop's last turn
 * leaves them. The loop itself stays for every other case.
 *
 * Measured on cork-bench sort (a 12-byte record swap through such a loop), the
 * loop's turns were not where its cost was: each call of the copy paid the
 * hoisted loop's window test and the register moves V8 makes around it (63
 * machine instructions) before the first byte, and 13 to 16 a byte after. An
 * earlier attempt that ran every element but the last at once and left the
 * last to the loop kept the window test and gained nothing; this one leaves the
 * loop out of the run altogether.
 */

import { DF } from '../decode/table.js';
import { EMPTY, ValType } from '../wasm/encoder.js';
import { I32, I64 } from './flags.js';
import { Local, STATE_PARAMS } from './region.js';
import { registerLocal } from './width.js';
import { arm, beginBelow, finishBelow, leadOf, ramAt, takeFrames, unarm } from './memory.js';
import { pageFlagsAt } from './bases.js';
import { STORE_FLAGS } from '../runtime/pages.js';

/** @typedef {import('./region.js').RegionEmitter} E */
/** @typedef {import('../region.js').Block} Block */

const ESI = 6;
const EDI = 7;
/** `jne`'s condition code. */
const NOT_EQUAL = 5;
/**
 * The longest run done at once, in bytes: its source and its destination each
 * lie on at most two pages, so four flag loads test it. A longer copy runs the
 * hoisted loop, whose window test is paid once a page there.
 */
const COPY_RUN_LIMIT = 4096;

/**
 * @typedef {object} CopyLoop
 * @property {number} size     the element's bytes
 * @property {number} pointer  the register the loop compares: edi or esi
 * @property {number} end      the register it compares it with, which the loop does not write
 */

/** The answer of `copyLoopOf`, good until it is asked again: a loop is emitted before the next
 * is looked at. @type {CopyLoop} */
const COPY_LOOP = { size: 0, pointer: 0, end: 0 };

/**
 * A block that is the whole of a byte (or word, or doubleword) copy loop:
 * `movs` with no prefix, a compare of one of its pointers with a register
 * neither pointer is, and a `jne` back to the block's start. Null for any
 * other block.
 *
 * @param {Block} block
 * @returns {CopyLoop | null}
 */
export function copyLoopOf(block){
    if (block.instructions.length !== 3 || block.exit.kind !== 'jcc'
        || block.exit.targets[0] !== block.start)
    {
        return null;
    }
    const { instructions } = block;
    const move = instructions[0], compare = instructions[1], branch = instructions[2];
    const { prefixes } = move;
    if (move.op !== 'movs' || prefixes.rep || prefixes.repne || prefixes.lock
        || prefixes.address || prefixes.segment !== -1 || compare.op !== 'cmp'
        || branch.op !== 'jne' || branch.cc !== NOT_EQUAL)
    {
        return null;
    }
    const a = compare.operands[0], c = compare.operands[1];
    if (a?.kind !== 'reg' || c?.kind !== 'reg' || a.size !== 4 || c.size !== 4
        || a.high === true || c.high === true)
    {
        return null;
    }
    const pointer = a.reg === EDI || a.reg === ESI ? a.reg : c.reg;
    const end = pointer === a.reg ? c.reg : a.reg;
    if ((pointer !== EDI && pointer !== ESI) || end === undefined || end === EDI || end === ESI
        || end === 4)
    {
        return null;
    }
    COPY_LOOP.size = move.size;
    COPY_LOOP.pointer = pointer;
    COPY_LOOP.end = end;
    return COPY_LOOP;
}

/**
 * The copy loop run whole, ahead of the loop's own code: when the direction
 * flag is clear, the run (end - pointer) is a whole number of elements, at
 * least one and at most `COPY_RUN_LIMIT` bytes, the budget pays for every turn
 * with more than a back edge's test left over, the destination is not 1 to 7
 * bytes ahead of the source (where a byte loop reads what it has just written
 * and an eight-byte move would not), and the source's pages are readable and
 * the destination's writable, with no code and no watch, each side in one run of
 * frames, none of them away (`takeFrames`). Then the bytes go
 * forward eight at a time and the rest by four, two and one -- the same bytes
 * the loop writes, as a destination eight or more ahead of its source reads
 * every byte after it was written either way -- esi and edi move past the run,
 * the budget is charged the loop's instructions for every turn, the compare
 * (`emitCompare`) sets the flags as the last turn's does, and the code
 * branches to `doneLabel`, past the loop. Any other case falls through to the
 * loop.
 *
 * @param {E} e @param {Block} block @param {CopyLoop} loop
 * @param {string} doneLabel  the label past the loop
 * @param {() => void} emitCompare  the block's compare, its flags as live as the block has them
 * @param {((turns: number) => void) | null} profile  adds the turns (the local given) to the
 *     block's profile slot
 */
export function emitCopyAtOnce(e, block, loop, doneLabel, emitCompare, profile){
    const { b } = e;
    const { size } = loop;
    const shift = Math.log2(size);
    const edi = registerLocal(e, EDI);
    const esi = registerLocal(e, ESI);
    const length = block.instructions.length;
    const bytes = i32Local(e);
    const left = i32Local(e);
    const at = i32Local(e);
    const charge = i32Local(e);
    e.open('copyLoop', EMPTY);
    // The run's bytes: one to the limit, a whole number of elements, DF clear.
    b.localGet(registerLocal(e, loop.end)).localGet(registerLocal(e, loop.pointer)).op(I32.sub)
        .localTee(bytes).i32const(1).op(I32.sub).i32const(COPY_RUN_LIMIT).op(I32.geU);
    if (size > 1)
    {
        b.localGet(bytes).i32const(size - 1).op(I32.and).op(I32.or);
    }
    b.localGet(Local.flags).i32const(DF).op(I32.and).op(I32.or);
    leave(e);
    // The budget after every turn, which must leave more than a back edge's
    // test leaves on (`spentTest`): the loop would have left before its end.
    b.localGet(Local.budget).localGet(bytes).i32const(shift).op(I32.shrU)
        .i32const(length).op(I32.mul).localTee(charge).op(I32.sub);
    e.spentLimit();
    b.op(I32.leS);
    leave(e);
    rangeFlags(e, esi, bytes);
    b.i32const(e.context.shut).op(I32.and);
    rangeFlags(e, edi, bytes);
    b.i32const(e.context.shut | STORE_FLAGS).op(I32.and).op(I32.or);
    leave(e);
    takeFrames(e, esi, bytes);
    takeFrames(e, edi, bytes);
    b.op(I32.or);
    // Not 1 to 7 bytes ahead of the source.
    leadOf(e, edi, esi);
    b.i32const(1).op(I32.sub).i32const(7).op(I32.ltU).op(I32.or);
    leave(e);
    copyRun(e, edi, esi, bytes, at, left, size);
    b.localGet(esi).localGet(bytes).op(I32.add).localSet(esi);
    b.localGet(edi).localGet(bytes).op(I32.add).localSet(edi);
    b.localGet(Local.budget).localGet(charge).op(I32.sub).localSet(Local.budget);
    if (profile !== null)
    {
        b.localGet(bytes).i32const(shift).op(I32.shrU).localSet(left);
        profile(left);
    }
    emitCompare();
    b.br(e.depthOf(doneLabel));
    e.close();
}

/**
 * @typedef {object} IndexedCopy
 * @property {number} source      the load's base register
 * @property {number} sourceDisp  its displacement
 * @property {number} target      the store's base register
 * @property {number} targetDisp  its displacement
 * @property {number} index       the register both are indexed by, a byte apart a turn
 * @property {1 | -1} step        what a turn adds to it
 * @property {number} value       the register the byte goes through
 * @property {number} copy        the register the index is copied into before the step, or -1
 * @property {number} compared    the register the compare reads of those two
 * @property {number} end         the register it compares it with, which the loop does not write
 * @property {number} compare     the compare's place in the block
 */

/** The answer of `indexedCopyOf`, as `COPY_LOOP`. @type {IndexedCopy} */
const INDEXED = { source: 0, sourceDisp: 0, target: 0, targetDisp: 0, index: 0, step: 1, value: 0,
    copy: 0, compared: 0, end: 0, compare: 0 };

/**
 * A long-mode block that is the whole of a byte copy loop by an index, as an
 * x86-64 compiler makes of a freestanding memcpy or memmove: `movzx v, byte
 * [s + i + d]; mov [t + i + d'], v8`, maybe `mov c, i`, `add i, 1` (or `sub
 * i, 1`), a quadword compare of `i` or `c` with a register the loop does not
 * write, and a `jne` back to the block's start. Null for any other block.
 *
 * @param {Block} block
 * @returns {IndexedCopy | null}
 */
export function indexedCopyOf(block){
    const list = block.instructions;
    const count = list.length;
    if ((count !== 5 && count !== 6) || block.exit.kind !== 'jcc'
        || block.exit.targets[0] !== block.start || !allPlain(list))
    {
        return null;
    }
    const load = list[0], store = list[1], move = count === 6 ? list[2] : null;
    const step = list[count - 3], compare = list[count - 2], branch = list[count - 1];
    if (branch.op !== 'jne' || branch.cc !== NOT_EQUAL || load.op !== 'movzx'
        || store.op !== 'mov' || !indexedByte(load.operands[1]) || !indexedByte(store.operands[0]))
    {
        return null;
    }
    const value = Math.max(wholeRegister(load.operands[0], 4), wholeRegister(load.operands[0], 8));
    const from = load.operands[1], to = store.operands[0];
    const index = /** @type {number} */ (from.index);
    if (value < 0 || wholeRegister(store.operands[1], 1) !== value || to.index !== index
        || value === index)
    {
        return null;
    }
    const copy = move === null ? -1 : wholeRegister(move.operands[0], 8);
    if (move !== null && (move.op !== 'mov' || copy < 0 || copy === index
        || wholeRegister(move.operands[1], 8) !== index))
    {
        return null;
    }
    const one = step.operands[1];
    if ((step.op !== 'add' && step.op !== 'sub') || wholeRegister(step.operands[0], 8) !== index
        || one?.kind !== 'imm' || one.value !== 1 || (one.upper ?? 0) !== 0)
    {
        return null;
    }
    const x = wholeRegister(compare.operands[0], 8), y = wholeRegister(compare.operands[1], 8);
    if (compare.op !== 'cmp' || x < 0 || y < 0)
    {
        return null;
    }
    // By register, a bit each: those that count the turns, and all the loop writes.
    const counted = 1 << index | (copy >= 0 ? 1 << copy : 0);
    const written = counted | 1 << value;
    const compared = (counted >> x & 1) !== 0 ? x : y;
    const end = compared === x ? y : x;
    const source = /** @type {number} */ (from.base), target = /** @type {number} */ (to.base);
    if ((counted >> compared & 1) === 0
        || ((written >> end | written >> source | written >> target) & 1) !== 0)
    {
        return null;
    }
    INDEXED.source = source;
    INDEXED.sourceDisp = /** @type {number} */ (from.disp);
    INDEXED.target = target;
    INDEXED.targetDisp = /** @type {number} */ (to.disp);
    INDEXED.index = index;
    INDEXED.step = step.op === 'add' ? 1 : -1;
    INDEXED.value = value;
    INDEXED.copy = copy;
    INDEXED.compared = compared;
    INDEXED.end = end;
    INDEXED.compare = count - 2;
    return INDEXED;
}

/** @typedef {import('../decode/decoder.js').Operand} Operand */

/** Whether no instruction has a prefix the copy would have to follow.
 * @param {Block['instructions']} list */
function allPlain(list){
    for (let k = 0; k < list.length; k++)
    {
        const { prefixes } = list[k];
        if (prefixes.lock || prefixes.rep || prefixes.repne || prefixes.address
            || prefixes.segment !== -1)
        {
            return false;
        }
    }
    return true;
}

/** The register an operand of `size` bytes is, or -1.
 * @param {Operand | undefined} operand @param {number} size */
const wholeRegister = (operand, size)=>(operand?.kind === 'reg' && operand.size === size
    && operand.high !== true ? /** @type {number} */ (operand.reg) : -1);

/** Whether an operand is a byte at a base and an index. @param {Operand | undefined} operand */
const indexedByte = operand=>operand?.kind === 'mem' && operand.size === 1 && operand.scale === 1
    && (operand.base ?? -1) >= 0 && (operand.index ?? -1) >= 0 && operand.rip !== true
    && operand.addressSize === 64;

/**
 * The indexed byte copy loop run whole, ahead of the loop's own code (as
 * `emitCopyAtOnce` the `movs` one): when the turns until the compare finds
 * its register equal are at most `COPY_RUN_LIMIT`, the bytes either side
 * reads and writes lie in the 4 GiB window and apart, the budget pays for
 * every turn with more than a back edge's test left over, and the source's
 * pages are readable and the destination's writable, with no code and no
 * watch, each side in one run of frames, none of them away. Then the bytes go eight at a
 * time, the registers come out as the
 * last turn leaves them -- the index past it, its copy at it, the byte
 * register the last byte (or the copy, where they are one) -- the budget is
 * charged the loop's instructions for every turn, the compare
 * (`emitCompare`) sets the flags as the last turn's does, and the code
 * branches to `doneLabel`, past the loop. Any other case falls through to it.
 *
 * @param {E} e @param {Block} block @param {IndexedCopy} loop
 * @param {string} doneLabel  the label past the loop
 * @param {() => void} emitCompare  the block's compare, its flags as live as the block has them
 * @param {((turns: number) => void) | null} profile  adds the turns (the local given) to the
 *     block's profile slot
 */
export function emitIndexedCopyAtOnce(e, block, loop, doneLabel, emitCompare, profile){
    const { b } = e;
    const { step } = loop;
    const index = registerLocal(e, loop.index);
    const turns = i32Local(e);
    const from = i32Local(e);
    const to = i32Local(e);
    const at = i32Local(e);
    const left = i32Local(e);
    const charge = i32Local(e);
    const ram = e.layout.ramBase;
    e.open('copyLoop', EMPTY);
    // The turn whose compare finds the two equal, counted from 0: the
    // compared register is the index at the turn, or past it.
    const past = loop.compared === loop.index ? step : 0;
    if (step > 0)
    {
        b.localGet(registerLocal(e, loop.end)).localGet(index).op(I64.sub);
    }
    else
    {
        b.localGet(index).localGet(registerLocal(e, loop.end)).op(I64.sub);
    }
    if (past !== 0)
    {
        b.i64const(1n).op(I64.sub);
    }
    b.localTee(Local.t64).i64const(COPY_RUN_LIMIT).op(I64.geU);
    leave(e);
    b.localGet(Local.t64).op(I64.wrap).i32const(1).op(I32.add).localSet(turns);
    // Each side's lowest byte, its whole run in the window: the first turn's
    // address, and for a loop going down the last turn's.
    lowestByte(e, loop, loop.source, loop.sourceDisp, turns, from);
    lowestByte(e, loop, loop.target, loop.targetDisp, turns, to);
    // The budget after every turn, which must leave more than a back edge's
    // test leaves on (`spentTest`): the loop would have left before its end.
    b.localGet(Local.budget).localGet(turns).i32const(block.instructions.length).op(I32.mul)
        .localTee(charge).op(I32.sub);
    e.spentLimit();
    b.op(I32.leS);
    leave(e);
    rangeFlags(e, from, turns);
    b.i32const(e.context.shut).op(I32.and);
    rangeFlags(e, to, turns);
    b.i32const(e.context.shut | STORE_FLAGS).op(I32.and).op(I32.or);
    leave(e);
    // Both runs lie below 4 GiB, as tested above.
    beginBelow(e);
    takeFrames(e, from, turns);
    takeFrames(e, to, turns);
    b.op(I32.or);
    // Apart: a byte loop that meets its own writes copies otherwise than a run.
    leadOf(e, to, from);
    b.localGet(turns).op(I32.add).i32const(1).op(I32.sub)
        .localGet(turns).i32const(1).op(I32.shl).i32const(1).op(I32.sub).op(I32.ltU)
        .op(I32.or);
    leave(e);
    copyRun(e, to, from, turns, at, left, 1);
    finishBelow(e);
    // The registers as the last turn leaves them: the byte, the index's
    // copy at the last turn, the index past it.
    if (loop.copy !== loop.value)
    {
        b.localGet(from);
        if (step > 0)
        {
            b.localGet(turns).op(I32.add).i32const(1).op(I32.sub);
        }
        arm(e, from);
        b.load('i32_8u', ramAt(ram));
        unarm(e);
        b.op(I64.extendU).localSet(registerLocal(e, loop.value));
    }
    b.localGet(turns).op(I64.extendU).i64const(step).op(I64.mul).localGet(index)
        .op(I64.add).localSet(index);
    if (loop.copy >= 0)
    {
        b.localGet(index).i64const(step).op(I64.sub).localSet(registerLocal(e, loop.copy));
    }
    b.localGet(Local.budget).localGet(charge).op(I32.sub).localSet(Local.budget);
    if (profile !== null)
    {
        profile(turns);
    }
    emitCompare();
    b.br(e.depthOf(doneLabel));
    e.close();
}

/**
 * A side's lowest byte into the local `lowest`, its whole run tested to lie in the window.
 *
 * @param {E} e @param {IndexedCopy} loop @param {number} base @param {number} disp  the side's
 * @param {number} turns @param {number} lowest  i32 locals
 */
function lowestByte(e, loop, base, disp, turns, lowest){
    const { b } = e;
    b.localGet(registerLocal(e, base)).localGet(registerLocal(e, loop.index)).op(I64.add)
        .i64const(disp).op(I64.add);
    if (loop.step < 0)
    {
        b.localGet(turns).op(I64.extendU).op(I64.sub).i64const(1n).op(I64.add);
    }
    b.localTee(Local.t64).localGet(Local.t64).localGet(turns).op(I64.extendU).op(I64.add)
        .i64const(1n).op(I64.sub).op(I64.or).i64const(32n).op(I64.shrU).op(I64.wrap);
    leave(e);
    b.localGet(Local.t64).op(I64.wrap).localSet(lowest);
}

/** On to the loop's own code where what is on the stack is not zero. @param {E} e */
function leave(e){
    e.b.brIf(e.depthOf('copyLoop'));
}

/** A new i32 local of the region's function. @param {E} e */
function i32Local(e){
    const made = e.localTypes.length + STATE_PARAMS;
    e.localTypes.push(ValType.i32);
    return made;
}

/**
 * The flags of the page holding the address on the stack.
 *
 * @param {E} e
 */
function flagsOf(e){
    const { b } = e;
    const table = pageFlagsAt(e.layout);
    b.i32const(12).op(I32.shrU);
    // A placed table's real address is not known as the code is made.
    if (typeof table === 'number' && (table & 0xfffff) === 0)
    {
        b.i32const(table | 0).op(I32.or).loadAt('i32_8u', 0);
    }
    else
    {
        b.loadAt('i32_8u', table);
    }
}

/**
 * The flags of a run's first and last pages, `bytes` from the address in `pointer`.
 *
 * @param {E} e @param {number} pointer @param {number} bytes  i32 locals
 */
function rangeFlags(e, pointer, bytes){
    const { b } = e;
    b.localGet(pointer);
    flagsOf(e);
    b.localGet(pointer).localGet(bytes).op(I32.add).i32const(1).op(I32.sub);
    flagsOf(e);
    b.op(I32.or);
}

/**
 * Copies `bytes` (a whole number of `size`-byte elements) from the address in
 * `from` to the one in `to`, forward by eight, then four, two and one: what a byte loop
 * writes, as the two do not overlap or the destination lies eight or more ahead. Each
 * side's frames were taken (`takeFrames`).
 *
 * @param {E} e @param {number} to @param {number} from @param {number} bytes
 * @param {number} at @param {number} left  scratch
 * @param {number} size
 */
function copyRun(e, to, from, bytes, at, left, size){
    const { b } = e;
    // Eight bytes at a time while eight are left: the first two moves ahead
    // of the loop, which a run of under 24 bytes then never enters. Its head
    // is the host's stack check, which V8 took out of a record swap's run by
    // peeling the loop's first turn only while the function was small enough
    // (cork-bench sort, 12 bytes a copy: 28 M more instructions run in a
    // larger region).
    b.i32const(0).localSet(at);
    b.localGet(bytes).localSet(left);
    e.open('words', EMPTY);
    for (let k = 0; k < 3; k++)
    {
        b.localGet(left).i32const(8).op(I32.ltU);
        b.brIf(e.depthOf('words'));
        if (k < 2)
        {
            moveWord(e, to, from, at, left);
        }
    }
    e.openLoop('word');
    moveWord(e, to, from, at, left);
    b.localGet(left).i32const(8).op(I32.geU);
    b.brIf(e.depthOf('word'));
    e.close();
    e.close();
    for (let step = 4; step >= size; step >>= 1)
    {
        b.localGet(left).i32const(step).op(I32.and);
        e.openIf('copyRest');
        moveElement(e, to, from, at, step);
        if (step > 1)
        {
            b.localGet(at).i32const(step).op(I32.add).localSet(at);
        }
        e.close();
    }
}

/**
 * How an element of a size is loaded and stored.
 *
 * @type {Record<number, { load: 'i64' | 'i32' | 'i32_16u' | 'i32_8u',
 *     store: 'i64' | 'i32' | 'i32_16' | 'i32_8' }>}
 */
const ELEMENTS = { 8: { load: 'i64', store: 'i64' }, 4: { load: 'i32', store: 'i32' },
    2: { load: 'i32_16u', store: 'i32_16' }, 1: { load: 'i32_8u', store: 'i32_8' } };

/** An access of any alignment, its offset written before each. */
const UNALIGNED = { guest: true, offset: 0, align: 0 };

/**
 * An element moved, `at` bytes into the two runs, each in its frames.
 *
 * @param {E} e @param {number} to @param {number} from @param {number} at @param {number} bytes
 */
function moveElement(e, to, from, at, bytes){
    const { b } = e;
    const { load, store } = ELEMENTS[bytes];
    UNALIGNED.offset = e.layout.ramBase;
    b.localGet(to).localGet(at).op(I32.add);
    arm(e, from);
    b.localGet(from).localGet(at).op(I32.add).load(load, UNALIGNED);
    unarm(e);
    arm(e, to);
    b.store(store, UNALIGNED);
    unarm(e);
}

/** Eight bytes moved, and counted. @param {E} e @param {number} to @param {number} from
 * @param {number} at @param {number} left */
function moveWord(e, to, from, at, left){
    const { b } = e;
    moveElement(e, to, from, at, 8);
    b.localGet(at).i32const(8).op(I32.add).localSet(at);
    b.localGet(left).i32const(8).op(I32.sub).localSet(left);
}
