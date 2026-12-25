/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The atomic variant's locked instructions: where more
 * than one executor runs a process's threads at once, an x86 `lock`-prefixed
 * read-modify-write -- and `xchg` with memory, locked whether it says so or
 * not -- must be one indivisible access, as the processor makes it.
 *
 * Each is a value memory held (`old`) and the value to put there in its place,
 * made of it (`Next`), then what the instruction does with the two --
 * its flags, a register it writes. On an address that is a multiple of the
 * access's width the swap is a wasm atomic: the read-modify-write the threads
 * proposal has where there is one (add, sub, and, or, xor, xchg, cmpxchg),
 * otherwise a compare-and-swap loop (adc, sbb, neg). A wasm atomic traps on any
 * other address, where x86 does not, and an exit there would leave a block that
 * begins with the instruction with no entry -- a spin lock's loop head is one:
 * such an access inside one aligned qword is a compare-and-swap of the whole
 * qword, as indivisible as the processor's; one across a qword's boundary (a
 * split lock, which hardware too makes the slow exception) is a plain
 * read-modify-write made holding the process's lock word (`takeLock`): no other
 * such access comes between, and those are the only writers a program has at
 * an address it locks across a boundary.
 *
 * Plain loads and stores stay plain: they keep the order the host's own
 * plain accesses keep, which is x86's on an x86 host and weaker on arm64
 * (`docs/core/limits/processes.md`).
 */

import { LONG_WIDE, registerLocal } from './width.js';
import { CF, ZF } from '../decode/table.js';
import { EMPTY } from '../wasm/encoder.js';
import { baseOf, lockWordAt } from './bases.js';
import { I32, Kind } from './flags.js';
import { Local } from './region.js';
import { checkAccess, noteStore, ramAt, windowAddress } from './memory.js';
import {
    beginWrite, emitAddress, emitAddress64, finishWrite, mask, prepare, readOp, writeReg,
} from './integer.js';

/** @typedef {import('./region.js').RegionEmitter} E */
/** @typedef {import('../decode/decoder.js').Instruction} Instruction */
/** @typedef {import('../decode/decoder.js').Operand} Operand */
/** @typedef {import('../wasm/encoder.js').Body} Body */

const I32_LE_U = 0x4d;
const ELSE = 0x05;
const I64 = Object.freeze({ eq: 0x51, ne: 0x52, add: 0x7c, sub: 0x7d, and: 0x83, or: 0x84,
    xor: 0x85, shl: 0x86, shrS: 0x87, shrU: 0x88, wrap: 0xa7, extendS: 0xac, extendU: 0xad });
const SELECT = 0x1b;

/** The plain load and store kinds of `size` bytes. @param {number} size */
const plainLoad = size=>(size === 1 ? 'i32_8u' : size === 2 ? 'i32_16u' : size === 4 ? 'i32'
    : 'i64');
const plainStore = (/** @type {number} */ size)=>(size === 1 ? 'i32_8' : size === 2 ? 'i32_16'
    : size === 4 ? 'i32' : 'i64');
/** Every bit of an operand of `size` bytes. @param {number} size */
const allBits = size=>(size === 1 ? 0xff : size === 2 ? 0xffff : -1);
/** The same as a quadword. @param {number} size */
const wideBits = size=>(size === 1 ? 0xffn : size === 2 ? 0xffffn : size === 4 ? 0xffffffffn
    : 0xffffffffffffffffn);

/** An atomic access's name by its operation and its operand's bytes.
 * @type {Record<string, Record<number, string>>} */
const ATOMICS = Object.fromEntries(['load', 'xchg', 'add', 'sub', 'and', 'or', 'xor', 'cmpxchg']
    .map(kind=>[kind, { 1: `${kind}_i32_8`, 2: `${kind}_i32_16`, 4: `${kind}_i32`,
        8: `${kind}_i64` }]));

const STORES = Object.freeze({ store: true });
const STORES_IN_WINDOW = Object.freeze({ window: true, store: true });
/** The accumulator by its bytes, as an operand. @type {Record<number, Operand>} */
const ACCUMULATOR = Object.fromEntries([1, 2, 4, 8].map(size=>
    [size, Object.freeze({ kind: 'reg', reg: 0, size })]));

/** What memory is given, from what it held. */
const Next = Object.freeze({
    /** A register's value. */
    VALUE: 0,
    /** The operation of what it held and an operand, or of the two and the carry. */
    BINARY: 1, CARRY: 2,
    /** One more or less, the negative, the complement. */
    STEP: 3, NEGATE: 4, INVERT: 5,
    /** A bit of it set, flipped or cleared. */
    BIT: 6, CLEARED_BIT: 7,
    /** A register's value if it held the accumulator's, else itself. */
    COMPARED: 8,
});

/**
 * The swap being emitted. What memory is given is pushed once on each way it is made, two or
 * three of them: described here rather than handed in as a function, and written over by the
 * next, as no locked instruction is emitted inside another.
 */
const SWAP = {
    next: /** @type {number} */ (Next.VALUE), size: 0,
    /** The local that takes the value memory held. */
    old: 0,
    /** The operation of a `next` that has one. */
    opcode: 0,
    /** The threads proposal's operation that does it all, or '' where it has none. */
    native: '',
};

/** @param {number} next @param {number} size @param {number} old @param {number} [opcode]
 * @param {string} [native] */
function describe(next, size, old, opcode = 0, native = ''){
    SWAP.next = next;
    SWAP.size = size;
    SWAP.old = old;
    SWAP.opcode = opcode;
    SWAP.native = native;
}

/**
 * Whether the instruction is one the atomic variant emits here: a `lock`
 * prefix on a memory form, or `xchg` with a memory operand.
 *
 * @param {Instruction} instruction
 */
export function isLocked(instruction){
    return instruction.memory === true && (instruction.prefixes.lock || instruction.op === 'xchg');
}

/** Pushes what memory is given, from `old`. @param {E} e */
function pushNext(e){
    const { b } = e;
    const { next, size, old, opcode } = SWAP;
    switch (next)
    {
        case Next.VALUE:
            b.localGet(Local.t2);
            return;
        case Next.COMPARED:
            b.localGet(Local.t2).localGet(old).localGet(old).localGet(Local.op1)
                .op(I32.eq).op(SELECT);
            return;
        case Next.BINARY:
            b.localGet(old).localGet(Local.op2).op(opcode);
            break;
        case Next.CARRY:
            b.localGet(old).localGet(Local.op2).op(opcode).localGet(Local.cin).op(opcode);
            break;
        case Next.STEP:
            b.localGet(old).i32const(1).op(opcode);
            break;
        case Next.NEGATE:
            b.i32const(0).localGet(old).op(I32.sub);
            break;
        case Next.INVERT:
            b.localGet(old).i32const(allBits(size)).op(I32.xor);
            break;
        default:
            b.localGet(old);
            pushBit(e);
            b.op(opcode);
    }
    mask(e, size);
}

/** Pushes the bit's mask, inverted where it is cleared. @param {E} e */
function pushBit(e){
    const { b } = e;
    b.i32const(1).localGet(Local.count).op(I32.shl);
    if (SWAP.next === Next.CLEARED_BIT)
    {
        b.i32const(-1).op(I32.xor);
    }
}

/** The swap as the one atomic the threads proposal has for it. @param {E} e */
function swapNative(e){
    const { b } = e;
    const { next, size, old, native } = SWAP;
    b.localGet(Local.addr);
    switch (next)
    {
        case Next.VALUE: b.localGet(Local.t2); break;
        case Next.BINARY: b.localGet(Local.op2); break;
        case Next.STEP: b.i32const(1); break;
        case Next.INVERT: b.i32const(allBits(size)); break;
        case Next.COMPARED: b.localGet(Local.op1).localGet(Local.t2); break;
        default: pushBit(e);
    }
    b.atomic(ATOMICS[native][size], ramAt(e.layout.ramBase)).localSet(old);
}

/**
 * The indivisible swap at `Local.addr` (`SWAP`): its `old` takes what memory held and
 * memory what `pushNext` makes of it.
 *
 * @param {E} e
 */
function swap(e){
    const { b } = e;
    const { size, native } = SWAP;
    if (size > 1)
    {
        b.localGet(Local.addr).i32const(size - 1).op(I32.and);
        e.openGuard('splitLock', EMPTY);
        unaligned(e);
        b.op(ELSE);
    }
    if (native !== '')
    {
        swapNative(e);
    }
    else
    {
        swapLoop(e);
    }
    if (size > 1)
    {
        e.close();
    }
}

/** A compare-and-swap loop at the access's own width. @param {E} e */
function swapLoop(e){
    const { b } = e;
    const { size, old } = SWAP;
    const offset = e.layout.ramBase;
    e.openLoop('locked');
    b.localGet(Local.addr).atomic(ATOMICS.load[size], ramAt(offset)).localSet(old);
    b.localGet(Local.addr).localGet(old);
    pushNext(e);
    b.atomic(ATOMICS.cmpxchg[size], ramAt(offset));
    b.localGet(old).op(I32.ne);
    b.brIf(e.depthOf('locked'));
    e.close();
}

/** The lock word's memarg. */
const WORD = { offset: 0 };

/**
 * Takes the process's lock word (`layout.lockWord`), spun for, until `giveLock`: what no wasm
 * atomic spans - an access across two aligned qwords - is indivisible against every other such
 * access of every executor where its plain accesses are made holding it. There is no way out
 * between the two. A layout of one processor has no word, and nobody to exclude.
 *
 * @param {E} e
 */
function takeLock(e){
    const { b } = e;
    const at = lockWordAt(e.layout);
    if (at === undefined)
    {
        return;
    }
    e.openLoop('lockWord');
    WORD.offset = baseOf(b, at);
    b.i32const(0).i32const(1).atomic('cmpxchg_i32', WORD);
    b.brIf(e.depthOf('lockWord'));
    e.close();
}

/** Lets the lock word go. @param {E} e */
function giveLock(e){
    const at = lockWordAt(e.layout);
    if (at !== undefined)
    {
        WORD.offset = baseOf(e.b, at);
        e.b.i32const(0).atomic('store_i32', WORD);
    }
}

/**
 * `body`'s plain accesses made holding the lock word (`takeLock`).
 *
 * @param {E} e @param {() => void} body
 */
export function lockHeld(e, body){
    takeLock(e);
    body();
    giveLock(e);
}

/** Pushes the access's bit offset in its qword, as an i64. @param {Body} b */
const pushShift = b=>b.localGet(Local.addr).i32const(7).op(I32.and).i32const(3).op(I32.shl)
    .op(I64.extendU);
/** Pushes the address of the qword it lies in. @param {Body} b */
const pushQword = b=>b.localGet(Local.addr).i32const(-8).op(I32.and);

/** On to a compare-and-swap of the one aligned qword an access lies in, where it lies in one:
 * the qword in `t64`, and pushed. @param {E} e @param {number} size */
function beginInQword(e, size){
    const { b } = e;
    b.localGet(Local.addr).i32const(7).op(I32.and).i32const(8 - size).op(I32_LE_U);
    e.openIf('inQword', EMPTY);
    e.openLoop('qwordLocked');
    pushQword(b).atomic('load_i64', ramAt(e.layout.ramBase)).localSet(Local.t64);
    b.localGet(Local.t64);
    pushShift(b).op(I64.shrU);
}

/** Pushes the qword without the access's bits, what it is compared with below. @param {Body} b
 * @param {bigint} bits */
function pushQwordAround(b, bits){
    pushQword(b).localGet(Local.t64);
    b.localGet(Local.t64).i64const(bits);
    pushShift(b).op(I64.shl).i64const(-1n).op(I64.xor).op(I64.and);
}

/** The new value on the stack, in the qword, swapped for it; and the other way begun.
 * @param {E} e */
function finishInQword(e){
    const { b } = e;
    pushShift(b).op(I64.shl).op(I64.or);
    b.atomic('cmpxchg_i64', ramAt(e.layout.ramBase));
    b.localGet(Local.t64).op(I64.ne);
    b.brIf(e.depthOf('qwordLocked'));
    e.close();
    b.op(ELSE);
}

/**
 * An access not a multiple of its width: inside one aligned qword, a
 * compare-and-swap of the qword; across two, a plain read-modify-write
 * holding the lock word (`takeLock`).
 *
 * @param {E} e
 */
function unaligned(e){
    const { b } = e;
    const { size, old } = SWAP;
    const offset = e.layout.ramBase;
    const bits = wideBits(size);
    beginInQword(e, size);
    b.op(I64.wrap).i32const(allBits(size)).op(I32.and).localSet(old);
    pushQwordAround(b, bits);
    pushNext(e);
    b.op(I64.extendU);
    if (size < 4)
    {
        b.i64const(bits).op(I64.and);
    }
    finishInQword(e);
    takeLock(e);
    b.localGet(Local.addr).load(plainLoad(size), ramAt(offset)).localSet(old);
    b.localGet(Local.addr);
    pushNext(e);
    b.store(plainStore(size), ramAt(offset));
    giveLock(e);
    e.close();
}

/**
 * The memory operand's address and checks, as the plain form makes them, and
 * the note of a store into code.
 *
 * @param {E} e @param {Operand} mem @param {number} size
 */
function addressOf(e, mem, size){
    prepare(e, mem, STORES);
    noteStore(e, size);
}

/** The value memory was given into the flags' record. @param {E} e @param {number} kind */
function recordNext(e, kind){
    pushNext(e);
    e.record(kind, SWAP.size);
    e.b.drop();
}

/** A local into an operand. @param {E} e @param {Operand} operand @param {number} local */
function writeLocal(e, operand, local){
    const offset = beginWrite(e, operand);
    e.b.localGet(local);
    finishWrite(e, operand, offset);
}

/** The binary forms, by the operation both widths and the threads proposal have for them.
 * @type {Record<string, { native: string, i32: number, i64: number, kind: number }>} */
const BINARY = {
    add: { native: 'add', i32: I32.add, i64: I64.add, kind: Kind.ADD },
    sub: { native: 'sub', i32: I32.sub, i64: I64.sub, kind: Kind.SUB },
    and: { native: 'and', i32: I32.and, i64: I64.and, kind: Kind.LOGIC },
    or: { native: 'or', i32: I32.or, i64: I64.or, kind: Kind.LOGIC },
    xor: { native: 'xor', i32: I32.xor, i64: I64.xor, kind: Kind.LOGIC },
};
BINARY.xadd = BINARY.add;

/**
 * Emits a locked instruction of the atomic variant.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 * @returns {boolean} false where it is not one (the interpreter raises #UD)
 */
export function emitLocked(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], src = operands[1];
    const offset = e.layout.ramBase;
    switch (op)
    {
        case 'xchg':
        {
            const mem = dst.kind === 'mem' ? dst : src;
            const reg = dst.kind === 'mem' ? src : dst;
            addressOf(e, mem, size);
            // No flags: the locals a lazy record reads stay the previous instruction's.
            readOp(e, reg);
            b.localSet(Local.t2);
            describe(Next.VALUE, size, Local.t1, 0, 'xchg');
            swap(e);
            writeLocal(e, reg, Local.t1);
            return true;
        }
        case 'add': case 'sub': case 'and': case 'or': case 'xor': case 'xadd':
        {
            const { native, i32, kind } = BINARY[op];
            addressOf(e, dst, size);
            readOp(e, src);
            b.localSet(Local.op2);
            describe(Next.BINARY, size, Local.op1, i32, native);
            swap(e);
            if (op === 'xadd')
            {
                writeLocal(e, src, Local.op1);
            }
            if (flagsLive)
            {
                recordNext(e, kind);
            }
            return true;
        }
        case 'adc': case 'sbb':
            e.pushFlag(CF);
            b.localSet(Local.cin);
            addressOf(e, dst, size);
            readOp(e, src);
            b.localSet(Local.op2);
            describe(Next.CARRY, size, Local.op1, op === 'adc' ? I32.add : I32.sub);
            swap(e);
            if (flagsLive)
            {
                recordNext(e, op === 'adc' ? Kind.ADC : Kind.SBB);
            }
            return true;
        case 'inc': case 'dec':
            // As the plain form: CF stays, folded into the word first where it
            // is read before something writes it again.
            if (flagsLive && (e.flagsAfter & CF) !== 0)
            {
                e.carryIntoWord();
            }
            addressOf(e, dst, size);
            describe(Next.STEP, size, flagsLive ? Local.op1 : Local.t1,
                op === 'inc' ? I32.add : I32.sub, op === 'inc' ? 'add' : 'sub');
            swap(e);
            if (flagsLive)
            {
                recordNext(e, op === 'inc' ? Kind.INC : Kind.DEC);
            }
            return true;
        case 'neg':
            addressOf(e, dst, size);
            describe(Next.NEGATE, size, Local.op2);
            swap(e);
            if (flagsLive)
            {
                recordNext(e, Kind.NEG);
            }
            return true;
        case 'not':
            addressOf(e, dst, size);
            describe(Next.INVERT, size, Local.t1, 0, 'xor');
            swap(e);
            return true;
        case 'bts': case 'btr': case 'btc':
        {
            const bits = size * 8;
            if (src.kind !== 'imm')
            {
                // A bit string, as the plain form: the register names a bit
                // anywhere from the address, signed.
                emitAddress(e, dst, true);
                readOp(e, src);
                if (size === 2)
                {
                    b.i32const(16).op(I32.shl).i32const(16).op(I32.shrS);
                }
                b.localTee(Local.t2);
                b.i32const(size === 2 ? 4 : 5).op(I32.shrS).i32const(size === 2 ? 1 : 2)
                    .op(I32.shl);
                b.op(I32.add).localSet(Local.addr);
                checkAccess(e, size, STORES);
                noteStore(e, size);
                b.localGet(Local.t2).i32const(bits - 1).op(I32.and).localSet(Local.count);
            }
            else
            {
                addressOf(e, dst, size);
                readOp(e, src);
                b.i32const(bits - 1).op(I32.and).localSet(Local.count);
            }
            const { native, i32 } = op === 'bts' ? BINARY.or : op === 'btr' ? BINARY.and
                : BINARY.xor;
            describe(op === 'btr' ? Next.CLEARED_BIT : Next.BIT, size, Local.t1, i32, native);
            swap(e);
            if (flagsLive)
            {
                e.eagerWrite(CF);
                b.localGet(Local.t1).localGet(Local.count).op(I32.shrU).i32const(1).op(I32.and);
                e.orFlag(CF);
            }
            return true;
        }
        case 'cmpxchg':
            addressOf(e, dst, size);
            b.localGet(registerLocal(e, 0));
            mask(e, size);
            b.localSet(Local.op1);
            readOp(e, src);
            b.localSet(Local.t2);
            describe(Next.COMPARED, size, Local.op2, 0, 'cmpxchg');
            swap(e);
            b.localGet(Local.op1).localGet(Local.op2).op(I32.sub);
            mask(e, size);
            e.record(Kind.SUB, size);
            // Not equal: the accumulator takes what memory held.
            e.openIf('differs', EMPTY);
            b.localGet(Local.op2);
            writeReg(e, 0, size, false);
            e.close();
            return true;
        case 'cmpxchg8b':
        {
            addressOf(e, dst, 8);
            // edx:eax, the value expected, and ecx:ebx, the one stored.
            pushPair(e, 2, 0);
            b.localSet(Local.t64b);
            swapPair(e, offset);
            beginPairAnswer(e, flagsLive);
            b.localGet(Local.t64).op(I64.wrap).localSet(registerLocal(e, 0));
            b.localGet(Local.t64).i64const(32n).op(I64.shrU).op(I64.wrap)
                .localSet(registerLocal(e, 2));
            e.close();
            return true;
        }
        default:
            return false;
    }
}

/** Pushes `high:low`, the low dwords of two registers. @param {E} e @param {number} high
 * @param {number} low */
function pushPair(e, high, low){
    const { b } = e;
    if (e.width.bits === 64)
    {
        b.localGet(registerLocal(e, high)).i64const(32n).op(I64.shl);
        b.localGet(registerLocal(e, low)).i64const(0xffffffffn).op(I64.and).op(I64.or);
        return;
    }
    b.localGet(registerLocal(e, high)).op(I64.extendU).i64const(32n).op(I64.shl);
    b.localGet(registerLocal(e, low)).op(I64.extendU).op(I64.or);
}

/** `cmpxchg8b`'s swap: what memory held into `t64`, and ecx:ebx there if it was `t64b`.
 * @param {E} e @param {number} offset */
function swapPair(e, offset){
    const { b } = e;
    b.localGet(Local.addr).i32const(7).op(I32.and);
    e.openGuard('splitLock', EMPTY);
    // Across two qwords: a plain read and, if it matched, a plain write,
    // holding the lock word.
    takeLock(e);
    b.localGet(Local.addr).load('i64', ramAt(offset)).localSet(Local.t64);
    b.localGet(Local.t64).localGet(Local.t64b).op(I64.eq);
    e.openIf('plainEqual', EMPTY);
    b.localGet(Local.addr);
    pushPair(e, 1, 3);
    b.store('i64', ramAt(offset));
    e.close();
    giveLock(e);
    b.op(ELSE);
    b.localGet(Local.addr).localGet(Local.t64b);
    pushPair(e, 1, 3);
    b.atomic('cmpxchg_i64', ramAt(offset)).localSet(Local.t64);
    e.close();
}

/** Its ZF, and the way where the two differed begun: edx:eax take what memory held.
 * @param {E} e @param {boolean} flagsLive */
function beginPairAnswer(e, flagsLive){
    const { b } = e;
    if (flagsLive)
    {
        e.eagerWrite(ZF);
    }
    b.localGet(Local.t64).localGet(Local.t64b).op(I64.eq);
    e.openIf('equal', EMPTY);
    if (flagsLive)
    {
        b.localGet(Local.flags).i32const(ZF).op(I32.or).localSet(Local.flags);
    }
    b.op(ELSE);
}

// --- long mode ---

/** Scratch quadwords no operand's address or value is made in. */
const W0 = LONG_WIDE, W1 = LONG_WIDE + 1;

/** `pushNext` as a quadword within the operand's bits. @param {E} e */
function pushNextLong(e){
    const { b } = e;
    const { next, size, old, opcode } = SWAP;
    switch (next)
    {
        case Next.VALUE:
            b.localGet(W1);
            return;
        case Next.COMPARED:
            b.localGet(W0).localGet(old).localGet(old).localGet(Local.op1).op(I64.eq).op(SELECT);
            return;
        case Next.INVERT:
            b.localGet(old).i64const(wideBits(size)).op(I64.xor);
            return;
        case Next.BIT: case Next.CLEARED_BIT:
            b.localGet(old);
            b.i64const(1n).localGet(Local.count).op(I64.extendU).op(I64.shl);
            if (next === Next.CLEARED_BIT)
            {
                b.i64const(-1n).op(I64.xor);
            }
            b.op(opcode);
            return;
        case Next.BINARY:
            b.localGet(old).localGet(Local.op2).op(opcode);
            break;
        case Next.CARRY:
            b.localGet(old).localGet(Local.op2).op(opcode);
            b.localGet(Local.cin).op(I64.extendU).op(opcode);
            break;
        case Next.STEP:
            b.localGet(old).i64const(1n).op(opcode);
            break;
        default:
            b.i64const(0n).localGet(old).op(I64.sub);
    }
    if (size < 8)
    {
        b.i64const(wideBits(size)).op(I64.and);
    }
}

/** The quadword on the stack as the access's own type. @param {Body} b @param {number} size */
function narrow(b, size){
    if (size < 8)
    {
        b.op(I64.wrap);
    }
}

/** What an access of the width left on the stack as a quadword. @param {Body} b
 * @param {number} size */
function widen(b, size){
    if (size < 8)
    {
        b.op(I64.extendU);
    }
}

/**
 * Long mode's indivisible swap at `Local.addr` (`SWAP`), every value a quadword: `old`
 * (an i64 local) takes what memory held, zero-extended, and memory what
 * `pushNextLong` makes of it, an i64 within the operand's bits. A
 * compare-and-swap loop at the access's width where the address is a multiple
 * of it; as `unaligned` otherwise - the aligned qword holding the access, or
 * plain across two, holding the lock word.
 *
 * @param {E} e
 */
function swapLong(e){
    const { b } = e;
    const { size, old } = SWAP;
    if (size === 1)
    {
        swapLoopLong(e);
        return;
    }
    b.localGet(Local.addr).i32const(size - 1).op(I32.and);
    e.openGuard('splitLock', EMPTY);
    if (size === 8)
    {
        swapPlainLong(e);
    }
    else
    {
        const bits = wideBits(size);
        beginInQword(e, size);
        b.i64const(bits).op(I64.and).localSet(old);
        pushQwordAround(b, bits);
        pushNextLong(e);
        finishInQword(e);
        swapPlainLong(e);
        e.close();
    }
    b.op(ELSE);
    swapLoopLong(e);
    e.close();
}

/** @param {E} e */
function swapLoopLong(e){
    const { b } = e;
    const { size, old } = SWAP;
    const offset = e.layout.ramBase;
    e.openLoop('locked');
    b.localGet(Local.addr).atomic(ATOMICS.load[size], ramAt(offset));
    widen(b, size);
    b.localSet(old);
    b.localGet(Local.addr).localGet(old);
    narrow(b, size);
    pushNextLong(e);
    narrow(b, size);
    b.atomic(ATOMICS.cmpxchg[size], ramAt(offset));
    widen(b, size);
    b.localGet(old).op(I64.ne);
    b.brIf(e.depthOf('locked'));
    e.close();
}

/** @param {E} e */
function swapPlainLong(e){
    const { b } = e;
    const { size, old } = SWAP;
    const offset = e.layout.ramBase;
    takeLock(e);
    b.localGet(Local.addr).load(plainLoad(size), ramAt(offset));
    widen(b, size);
    b.localSet(old);
    b.localGet(Local.addr);
    pushNextLong(e);
    narrow(b, size);
    b.store(plainStore(size), ramAt(offset));
    giveLock(e);
}

/** An operand of the instruction's size as a quadword within its bits. @param {E} e
 * @param {Operand} operand @param {number} size */
function readWide(e, operand, size){
    readOp(e, operand);
    if (size < 8)
    {
        mask(e, size);
        e.b.op(I64.extendU);
    }
}

/** `recordNext` in long mode, as the plain form leaves it. @param {E} e @param {number} kind */
function recordNextLong(e, kind){
    pushNextLong(e);
    narrow(e.b, SWAP.size);
    e.record(kind, SWAP.size);
    e.b.drop();
}

/** An i64 local into an operand, as its own type. @param {E} e @param {Operand} operand
 * @param {number} local @param {boolean} [exact] */
function writeWide(e, operand, local, exact = false){
    const offset = beginWrite(e, operand);
    e.b.localGet(local);
    narrow(e.b, SWAP.size);
    finishWrite(e, operand, offset, exact);
}

/**
 * Emits a locked instruction of the atomic variant in long mode: as
 * `emitLocked`, every value held as a quadword (the flag record's operands are
 * quadwords there) and narrowed where a register or the record takes it.
 * `cmpxchg16b` - sixteen bytes no host access swaps at once - is its plain form
 * holding the lock word (`integer.js`).
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 * @returns {boolean} false where the interpreter takes it
 */
export function emitLockedLong(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands, size } = instruction;
    const dst = operands[0], src = operands[1];
    const offset = e.layout.ramBase;
    switch (op)
    {
        case 'xchg':
        {
            const mem = dst.kind === 'mem' ? dst : src;
            const reg = dst.kind === 'mem' ? src : dst;
            addressOf(e, mem, size);
            readWide(e, reg, size);
            b.localSet(W1);
            describe(Next.VALUE, size, W0);
            swapLong(e);
            writeWide(e, reg, W0, true);
            return true;
        }
        case 'add': case 'sub': case 'and': case 'or': case 'xor': case 'xadd':
        {
            const { i64, kind } = BINARY[op];
            addressOf(e, dst, size);
            readWide(e, src, size);
            b.localSet(Local.op2);
            describe(Next.BINARY, size, Local.op1, i64);
            swapLong(e);
            if (op === 'xadd')
            {
                writeWide(e, src, Local.op1);
            }
            if (flagsLive)
            {
                recordNextLong(e, kind);
            }
            return true;
        }
        case 'adc': case 'sbb':
            e.pushFlag(CF);
            b.localSet(Local.cin);
            addressOf(e, dst, size);
            readWide(e, src, size);
            b.localSet(Local.op2);
            describe(Next.CARRY, size, Local.op1, op === 'adc' ? I64.add : I64.sub);
            swapLong(e);
            if (flagsLive)
            {
                recordNextLong(e, op === 'adc' ? Kind.ADC : Kind.SBB);
            }
            return true;
        case 'inc': case 'dec':
            // As the plain form: CF stays, and with the flags dead a pending
            // record keeps its operands.
            if (flagsLive && (e.flagsAfter & CF) !== 0)
            {
                e.carryIntoWord();
            }
            addressOf(e, dst, size);
            describe(Next.STEP, size, flagsLive ? Local.op1 : W0,
                op === 'inc' ? I64.add : I64.sub);
            swapLong(e);
            if (flagsLive)
            {
                recordNextLong(e, op === 'inc' ? Kind.INC : Kind.DEC);
            }
            return true;
        case 'neg':
            addressOf(e, dst, size);
            describe(Next.NEGATE, size, Local.op2);
            swapLong(e);
            if (flagsLive)
            {
                recordNextLong(e, Kind.NEG);
            }
            return true;
        case 'not':
            addressOf(e, dst, size);
            describe(Next.INVERT, size, W0);
            swapLong(e);
            return true;
        case 'bts': case 'btr': case 'btc':
        {
            const count = size * 8;
            if (src.kind !== 'imm')
            {
                // A bit string, as the plain form (`bitTestLong`): the register
                // names a bit anywhere from the address, signed.
                readOp(e, src);
                if (size === 2)
                {
                    b.i32const(16).op(I32.shl).i32const(16).op(I32.shrS);
                }
                if (size === 8)
                {
                    b.localTee(W0);
                    b.op(I64.wrap);
                }
                else
                {
                    b.localTee(Local.t2);
                    b.op(I64.extendS).localSet(W0);
                    b.localGet(Local.t2);
                }
                b.i32const(count - 1).op(I32.and).localSet(Local.count);
                emitAddress64(e, dst);
                b.localGet(W0).i64const(Math.log2(count)).op(I64.shrS)
                    .i64const(Math.log2(size)).op(I64.shl).op(I64.add);
                windowAddress(e);
                checkAccess(e, size, STORES_IN_WINDOW);
                noteStore(e, size);
            }
            else
            {
                addressOf(e, dst, size);
                readOp(e, src);
                b.i32const(count - 1).op(I32.and).localSet(Local.count);
            }
            describe(op === 'btr' ? Next.CLEARED_BIT : Next.BIT, size, W0,
                op === 'bts' ? I64.or : op === 'btr' ? I64.and : I64.xor);
            swapLong(e);
            if (flagsLive)
            {
                e.eagerWrite(CF);
                b.localGet(W0).localGet(Local.count).op(I64.extendU).op(I64.shrU).op(I64.wrap)
                    .i32const(1).op(I32.and);
                e.orFlag(CF);
            }
            return true;
        }
        case 'cmpxchg':
            addressOf(e, dst, size);
            readWide(e, ACCUMULATOR[size], size);
            b.localSet(Local.op1);
            readWide(e, src, size);
            b.localSet(W0);
            describe(Next.COMPARED, size, Local.op2);
            swapLong(e);
            b.localGet(Local.op1);
            narrow(b, size);
            b.localGet(Local.op2);
            narrow(b, size);
            b.op(size === 8 ? I64.sub : I32.sub);
            mask(e, size);
            e.record(Kind.SUB, size);
            if (size === 8)
            {
                b.i64const(0n).op(I64.ne);
            }
            // Not equal: the accumulator takes what memory held.
            e.openIf('differs', EMPTY);
            b.localGet(Local.op2);
            narrow(b, size);
            writeReg(e, 0, size, false, true);
            e.close();
            return true;
        case 'cmpxchg8b':
            addressOf(e, dst, 8);
            // edx:eax, the value expected, and ecx:ebx, the one stored.
            pushPair(e, 2, 0);
            b.localSet(Local.t64b);
            swapPair(e, offset);
            beginPairAnswer(e, flagsLive);
            // As dword writes: each clears its register's upper half.
            b.localGet(Local.t64).i64const(0xffffffffn).op(I64.and).localSet(registerLocal(e, 0));
            b.localGet(Local.t64).i64const(32n).op(I64.shrU).localSet(registerLocal(e, 2));
            e.close();
            return true;
        default:
            return false;
    }
}
