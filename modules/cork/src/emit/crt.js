/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call to a C runtime function the dictionary knows (`helpers.js`), made as
 * the operation it is: a copy is one `memory.copy`, a fill one `memory.fill`,
 * a string's length a loop over its bytes -- in place of the function's body,
 * translated block by block, which a program's own copy of the runtime runs
 * in its hottest loops.
 *
 * The call's arguments are where the call would have handed them: on the
 * stack at esp in 32-bit code (cdecl, the call not yet made), in rcx, rdx and
 * r8 in long mode. Its result goes where the function leaves it, eax or rax;
 * no other register is written, the volatile ones the function would have
 * changed left as they were, which a compiled caller cannot tell from any
 * value.
 *
 * What the operation cannot do here it does not start: a span reaching a
 * closed page, a frame away or translated code itself, a copy of `memcpy` whose
 * source and destination overlap, an address past 4 GiB, a size past
 * `CRT_LIMIT`. Then the block leaves before the call with nothing written, and
 * the call is made as it was: the function's own body, wherever it runs, does
 * it, faults included.
 */

import { EMPTY } from '../wasm/encoder.js';
import { ValType } from '../wasm/types.js';
import { I32, I64 } from './flags.js';
import { Exit, Local } from './module.js';
import { LIBM } from './math-imports.js';
import { belowFourGiB, fixedEnd, inFrame, placedIn, takeFrame, takeFrames, unarm }
    from './memory.js';
import { THROUGH, prepare, readOp } from './integer.js';
import { MADE } from './exit-vectors.js';
import { registerLocal } from './width.js';
import { atState, pageFlagsAt } from './bases.js';
import { STORE_FLAGS } from '../runtime/pages.js';

/** @typedef {import('./region.js').RegionEmitter} E */
/** @typedef {import('../decode/decoder.js').Instruction} Instruction */

/**
 * The most bytes one operation copies, fills or reads: past it the call is
 * made as it was. The budget is charged a unit for every 16 bytes, about what they
 * take: a run of this many is a few milliseconds of a slice.
 */
const CRT_LIMIT = 16 << 20;

/** The budget's unit, in bytes. */
const UNIT_SHIFT = 4;

const RAX = 0;
const RCX = 1;
const RDX = 2;
const RBX = 3;
const ESP = 4;
const R8 = 8;

/**
 * @param {E} e
 * @param {Instruction} instruction
 * @returns {boolean} false where the region's build cannot take it
 */
export function emitCrt(e, instruction){
    if (e.context.undo !== undefined || (e.layout.codeBase ?? 0) !== 0)
    {
        // A build that logs every store for an undo, or code past 4 GiB whose words
        // are no 32-bit address: the call is made as it was.
        return false;
    }
    // Every address a call forms is below 4 GiB (`argument`).
    return belowFourGiB(e, ()=>crtCall(e, instruction));
}

/**
 * `emitCrt`'s call, made.
 *
 * @param {E} e @param {Instruction} instruction
 * @returns {boolean}
 */
function crtCall(e, instruction){
    const operation = instruction.crt;
    const { b } = e;
    if (instruction.crtSlot !== undefined)
    {
        // Through an import slot: another function written there since is called.
        slotWord(e, instruction);
        if (isLong(e))
        {
            b.i64const(/** @type {number} */ (instruction.crtTarget)).op(I64.ne);
        }
        else
        {
            b.i32const(/** @type {number} */ (instruction.crtTarget) | 0).op(I32.ne);
        }
        leaveIf(e, instruction);
    }
    switch (operation)
    {
        case 'memmove': case 'memcpy': case 'memset':
        {
            arguments3(e, operation === 'memset');
            const dst = Local.t0, src = Local.t1;
            spans(e, operation, dst, src);
            leaveUnless(e, instruction);
            charge(e);
            // No bytes, no operation: a memory's fill or copy of none still traps on
            // a pointer past the memory's end, which a pointer inside RAM is where
            // the memory holds only what the guest has been given.
            b.localGet(Local.t2);
            b.if(EMPTY);
            guestAddress(e, dst);
            if (operation === 'memset')
            {
                b.localGet(Local.t1).localGet(Local.t2);
                b.memoryFill();
            }
            else
            {
                guestAddress(e, src);
                b.localGet(Local.t2);
                b.memoryCopy();
            }
            b.end();
            result(e, dst);
            return true;
        }
        case 'strlen':
        {
            b.i32const(0).localSet(Local.addr);
            argument(e, 0, Local.t0);
            walk(e, [Local.t0], -1, ()=>byteAt(e, Local.t0).op(I32.eqz).brIf(1));
            leaveUnless(e, instruction);
            charge(e);
            b.localGet(Local.t2);
            if (isLong(e))
            {
                b.op(I64.extendU);
            }
            b.localSet(registerLocal(e, RAX));
            return true;
        }
        case 'sqrt':
            sqrtArgument(e);
            leaveUnless(e, instruction);
            return true;
        case 'floor': case 'ceil':
            finiteArgument(e);
            leaveUnless(e, instruction);
            return true;
        case 'cisin': case 'cicos': case 'citan': case 'ciatan': case 'ciasin': case 'ciacos':
        case 'cilog': case 'cilog10': case 'ciexp': case 'cipow':
            if (isLong(e))
            {
                return false;
            }
            mathArgument(e, operation);
            if (instruction.crtPrecise === true)
            {
                // Left to the function under single precision (`precise`).
                e.b.localGet(Local.addr).i32const(-1)
                    .localGet(Local.x87Control).i32const(0x200).op(I32.and).select()
                    .localSet(Local.addr);
            }
            leaveUnless(e, instruction);
            hostResult(e, operation);
            return true;
        case 'gscookie': case 'gscookie64':
            if (isLong(e) !== (operation === 'gscookie64') || instruction.crtWord === undefined)
            {
                return false;
            }
            cookie(e, instruction, instruction.crtWord
                + (instruction.crtWordInBlock === true ? e.layout.codeBase ?? 0 : 0));
            return true;
        case 'ftol2sse':
            if (isLong(e) || instruction.crtWord === undefined)
            {
                return false;
            }
            // The runtime's flag not 0: else the function's own other way.
            testGlobal(e, instruction.crtWord, 'i32', ()=>b.i32const(0).op(I32.ne));
            leaveUnless(e, instruction);
            return true;
        case 'chkstk64':
            return isLong(e) && chkstk64(e, instruction);
        case 'memcmp': case 'strcmp':
            compare(e, instruction, operation);
            return true;
        case 'memchr': case 'strchr':
            find(e, instruction, operation);
            return true;
        default:
            return !isLong(e) && helper32(e, instruction);
    }
}

/** The compiler's quadword helpers that take their operands on the stack and pop them. */
const QUAD_OPERATIONS = new Map([
    ['allmul', I64.mul], ['alldiv', I64.divS], ['aulldiv', I64.divU], ['allrem', I64.remS],
    ['aullrem', I64.remU], ['alldvrm', I64.divS], ['aulldvrm', I64.divU],
]);

/**
 * The compiler's own helpers of 32-bit code: quadword arithmetic on two
 * operands it pops (`ret 16`), edx:eax the result -- and for the divide and
 * remainder helpers ebx:ecx the remainder; quadword shifts of edx:eax by cl,
 * the whole of cl counted; and `__chkstk`, which moves esp down by eax past
 * the call's return. A divide by zero, and a signed divide of the least
 * quadword by -1 (whose quotient the helper's own unsigned way answers and
 * wasm traps on), make the call as it was, as does a stack not open the
 * whole way down.
 *
 * @param {E} e @param {Instruction} instruction
 */
function helper32(e, instruction){
    const { b } = e;
    const operation = String(instruction.crt);
    const eax = registerLocal(e, RAX);
    const edx = registerLocal(e, RDX);
    const esp = registerLocal(e, ESP);
    /** edx:eax from the i64 on the stack. */
    const resultInEdxEax = ()=>{
        b.localTee(Local.t64).op(I64.wrap).localSet(eax);
        b.localGet(Local.t64).i64const(32n).op(I64.shrU).op(I64.wrap).localSet(edx);
    };
    /** The quadword at [esp + offset]. @param {number} offset */
    const quad = offset=>b.localGet(esp).load('i64', { guest: true,
        offset: e.layout.ramBase + offset });
    const arithmetic = QUAD_OPERATIONS.get(operation);
    if (arithmetic !== undefined)
    {
        const divides = arithmetic !== I64.mul;
        b.i32const(0).localSet(Local.addr);
        if (divides)
        {
            quad(8).op(I64.eqz);
            if (operation === 'alldiv' || operation === 'alldvrm')
            {
                quad(0).i64const(-(1n << 63n)).op(I64.eq);
                quad(8).i64const(-1n).op(I64.eq).op(I32.and).op(I32.or);
            }
            b.if(EMPTY);
            b.i32const(-1).localSet(Local.addr);
            b.end();
            leaveUnless(e, instruction);
        }
        if (operation === 'alldvrm' || operation === 'aulldvrm')
        {
            quad(0);
            quad(8);
            b.op(operation === 'alldvrm' ? I64.remS : I64.remU).localTee(Local.t64b)
                .op(I64.wrap).localSet(registerLocal(e, RCX));
            b.localGet(Local.t64b).i64const(32n).op(I64.shrU).op(I64.wrap)
                .localSet(registerLocal(e, RBX));
        }
        quad(0);
        quad(8);
        b.op(arithmetic);
        resultInEdxEax();
        b.localGet(esp).i32const(16).op(I32.add).localSet(esp);
        return true;
    }
    if (operation === 'allshl' || operation === 'allshr' || operation === 'aullshr')
    {
        // edx:eax, and the count: cl whole, 64 and past it all out.
        b.localGet(edx).op(I64.extendU).i64const(32n).op(I64.shl)
            .localGet(eax).op(I64.extendU).op(I64.or).localSet(Local.t64);
        b.localGet(registerLocal(e, RCX)).i32const(0xff).op(I32.and).localSet(Local.t0);
        b.localGet(Local.t64);
        b.localGet(Local.t0).i32const(63).localGet(Local.t0).i32const(63).op(I32.ltU).select()
            .op(I64.extendU);
        b.op(operation === 'allshl' ? I64.shl : operation === 'allshr' ? I64.shrS : I64.shrU);
        if (operation !== 'allshr')
        {
            // 63 is a shift too few for a count past it: nothing is left.
            b.i64const(0n).localGet(Local.t0).i32const(64).op(I32.ltU).select();
        }
        resultInEdxEax();
        // A count from 32 to 63 the helper takes as cl & 31, which it leaves in cl.
        b.localGet(Local.t0).i32const(32).op(I32.sub).i32const(32).op(I32.ltU);
        b.if(EMPTY);
        b.localGet(registerLocal(e, RCX)).i32const(~0xe0).op(I32.and)
            .localSet(registerLocal(e, RCX));
        b.end();
        return true;
    }
    if (operation === 'chkstk')
    {
        // The stack from esp less eax to esp open: else the helper's own probe.
        b.localGet(esp).localGet(eax).op(I32.sub).localSet(Local.t0);
        b.localGet(eax).localSet(Local.t2);
        b.i32const(0).localSet(Local.addr);
        b.localGet(eax).localGet(esp).op(I32.gtU);
        b.if(EMPTY);
        b.i32const(-1).localSet(Local.addr);
        b.end();
        span(e, Local.t0, e.context.shut);
        leaveUnless(e, instruction);
        b.localGet(Local.t0).localSet(esp);
        // eax: the call's return address, as the helper leaves it.
        b.i32const((instruction.eip + instruction.length) | 0).localSet(eax);
        return true;
    }
    return false;
}

/**
 * Long mode's `__chkstk`: the stack rax bytes below rsp at the call already
 * the thread's (`rsp - rax`, 0 past the bottom, not below the thread block's
 * StackLimit at gs:[0x10]), it does nothing a program sees -- the registers it
 * saves it puts back, under rsp where the call left its return address. A
 * stack to grow is the function's own to probe, page by page: then, or where
 * the thread block's limit cannot be read, the call is made as it was.
 *
 * @param {E} e @param {Instruction} instruction
 */
function chkstk64(e, instruction){
    const { b } = e;
    const rsp = registerLocal(e, ESP);
    const rax = registerLocal(e, RAX);
    b.i32const(-1).localSet(Local.addr);
    // The limit's address, its quadword below 4 GiB and on one page.
    atState(e.context, b).loadAt('i64', /** @type {number} */ (e.layout.gsBase))
        .i64const(0x10n).op(I64.add).localTee(Local.t64).i64const(32n).op(I64.shrU).op(I64.eqz)
        .localGet(Local.t64).op(I64.wrap).localTee(Local.t0)
        .i32const(4095).op(I32.and).i32const(4096 - 8).op(I32.leU).op(I32.and);
    b.if(EMPTY);
    // rsp - rax, or 0 where rax is past rsp, not below the limit: nothing to grow.
    testWord(e, 'i64', ()=>b.localSet(Local.t64)
        .i64const(0n).localGet(rsp).localGet(rax).op(I64.sub)
        .localGet(rax).localGet(rsp).op(I64.gtU).select().localGet(Local.t64).op(I64.geU));
    b.end();
    leaveUnless(e, instruction);
    return true;
}

/**
 * `Local.addr` 0 where the word at the guest address in t0 lies in an open page, its frame
 * not away, and passes `test`, which is given it on the stack.
 *
 * @param {E} e @param {'i32' | 'i64'} type @param {() => void} test
 */
function testWord(e, type, test){
    const { b } = e;
    closedAt(e, Local.t0);
    b.op(I32.eqz);
    b.if(EMPTY);
    inFrame(e, Local.t0, ()=>b.localGet(Local.t0)
        .load(type, { guest: true, offset: e.layout.ramBase }));
    test();
    b.if(EMPTY);
    b.i32const(0).localSet(Local.addr);
    b.end();
    b.end();
}

/**
 * `testWord` for the word the runtime set at `address` (`crtWord`): `Local.addr` -1 where it
 * fails, or the word is not on one page.
 *
 * @param {E} e @param {number} address @param {'i32' | 'i64'} type @param {() => void} test
 */
function testGlobal(e, address, type, test){
    const { b } = e;
    b.i32const(-1).localSet(Local.addr);
    const bytes = type === 'i64' ? 8 : 4;
    if (address + bytes <= fixedEnd(e) && (address & 0xfff) <= 4096 - bytes)
    {
        b.i32const(address | 0).localSet(Local.t0);
        testWord(e, type, test);
    }
}

/**
 * The third argument, a size, into a local of its own; past `CRT_LIMIT` the call is made as
 * it was.
 * @param {E} e @param {Instruction} instruction
 */
function sizeArgument(e, instruction){
    const { b } = e;
    const size = e.lazyLocal(ValType.i32, 'crtSize');
    argument(e, 2, size);
    b.localGet(size).i32const(CRT_LIMIT).op(I32.gtU);
    b.if(EMPTY);
    b.i32const(-1).localSet(Local.addr);
    b.end();
    leaveUnless(e, instruction);
    return size;
}

/**
 * Takes the frame of the guest address in `local` (`takeFrame`) and pushes whether it is
 * away or the address's page closed, as every page past the RAM's end is.
 * @param {E} e @param {number} local
 */
function closedAt(e, local){
    const { b } = e;
    b.localGet(local).i32const(12).op(I32.shrU);
    b.loadAt('i32_8u', pageFlagsAt(e.layout))
        .i32const(e.context.shut).op(I32.and);
    takeFrame(e, local);
    b.op(I32.or);
}

/**
 * The bytes at `pointers` taken one after another from the first, t2 counting them: `each`
 * is emitted to look at one and branches out (1) where they end, as `size` of them do (a
 * local, or -1). Each page is tested as the bytes reach it (`closedAt`): `Local.addr` -1 at
 * a closed one, or past `CRT_LIMIT`.
 *
 * @param {E} e @param {number[]} pointers @param {number} size @param {() => void} each
 */
function walk(e, pointers, size, each){
    const { b } = e;
    b.i32const(0).localSet(Local.t2);
    b.block(EMPTY);
    b.loop(EMPTY);
    if (size >= 0)
    {
        b.localGet(Local.t2).localGet(size).op(I32.eq).brIf(1);
    }
    b.localGet(Local.t2).op(I32.eqz);
    for (const pointer of pointers)
    {
        b.localGet(pointer).i32const(0xfff).op(I32.and).op(I32.eqz).op(I32.or);
    }
    b.if(EMPTY);
    b.localGet(Local.t2).i32const(CRT_LIMIT).op(I32.geU);
    for (const pointer of pointers)
    {
        closedAt(e, pointer);
        b.op(I32.or);
    }
    b.if(EMPTY);
    b.i32const(-1).localSet(Local.addr);
    b.br(3);
    b.end();
    b.end();
    each();
    for (const pointer of pointers)
    {
        b.localGet(pointer).i32const(1).op(I32.add).localSet(pointer);
    }
    b.localGet(Local.t2).i32const(1).op(I32.add).localSet(Local.t2);
    b.br(0);
    b.end();
    b.end();
}

/** The guest's byte at the address in `local`, its frame taken (`walk`). @param {E} e @param {number} local */
const byteAt = (e, local)=>inFrame(e, local, ()=>e.b.localGet(local)
    .load('i32_8u', { guest: true, offset: e.layout.ramBase }));

/**
 * memcmp and strcmp: the bytes at the two pointers compared up to the first
 * that differ -- or, for memcmp, as many as its size, for strcmp to the first
 * zero -- the answer -1, 0 or 1 by the first pair's unsigned order.
 *
 * @param {E} e @param {Instruction} instruction @param {string} operation
 */
function compare(e, instruction, operation){
    const { b } = e;
    const one = Local.t0, two = Local.t1;
    b.i32const(0).localSet(Local.addr);
    argument(e, 0, one);
    argument(e, 1, two);
    const size = operation === 'strcmp' ? -1 : sizeArgument(e, instruction);
    // pflags: the first pair's difference; count: the first pointer's byte.
    b.i32const(0).localSet(Local.pflags);
    walk(e, [one, two], size, ()=>{
        byteAt(e, one).localTee(Local.count);
        byteAt(e, two).op(I32.sub).localTee(Local.pflags).brIf(1);
        if (size < 0)
        {
            b.localGet(Local.count).op(I32.eqz).brIf(1);
        }
    });
    leaveUnless(e, instruction);
    charge(e);
    // The sign: 1, 0 or -1, an int (rax's high half zero).
    b.localGet(Local.pflags).i32const(0).op(I32.gtS)
        .localGet(Local.pflags).i32const(0).op(I32.ltS).op(I32.sub);
    if (isLong(e))
    {
        b.op(I64.extendU);
    }
    b.localSet(registerLocal(e, RAX));
}

/**
 * memchr and strchr: the first byte from the pointer that is the argument's
 * low byte -- among as many as its size (memchr), or up to and with the
 * string's zero (strchr) -- its address the answer, else 0.
 *
 * @param {E} e @param {Instruction} instruction @param {string} operation
 */
function find(e, instruction, operation){
    const { b } = e;
    const at = Local.t0;
    b.i32const(0).localSet(Local.addr);
    argument(e, 0, at);
    // The argument's low byte, whatever the high half of its register.
    if (isLong(e))
    {
        b.localGet(registerLocal(e, RDX)).op(I64.wrap).localSet(Local.t1);
    }
    else
    {
        argument(e, 1, Local.t1);
    }
    b.localGet(Local.t1).i32const(0xff).op(I32.and).localSet(Local.t1);
    const size = operation === 'strchr' ? -1 : sizeArgument(e, instruction);
    // pflags: 1 where found.
    b.i32const(0).localSet(Local.pflags);
    walk(e, [at], size, ()=>{
        byteAt(e, at).localTee(Local.count).localGet(Local.t1).op(I32.eq)
            .localTee(Local.pflags).brIf(1);
        if (size < 0)
        {
            b.localGet(Local.count).op(I32.eqz).brIf(1);
        }
    });
    leaveUnless(e, instruction);
    charge(e);
    b.localGet(at).i32const(0).localGet(Local.pflags).select().localSet(at);
    result(e, at);
}

/** Whether the region is long mode's. @param {E} e */
const isLong = e=>e.width.bits === 64;

/**
 * An argument into an i32 local: the stack's dword `index` (32-bit code) or a
 * register (long mode); a register's high half not zero marks the call as one
 * to make as it was (`Local.addr` -1).
 *
 * @param {E} e @param {number} index @param {number} local
 */
function argument(e, index, local){
    const { b } = e;
    if (!isLong(e))
    {
        b.localGet(registerLocal(e, ESP)).load('i32', { guest: true,
            offset: e.layout.ramBase + 4 * index }).localSet(local);
        return;
    }
    const reg = registerLocal(e, [RCX, RDX, R8][index]);
    b.localGet(reg).op(I64.wrap).localSet(local);
    b.localGet(reg).i64const(32n).op(I64.shrU).op(I64.wrap);
    b.if(EMPTY);
    b.i32const(-1).localSet(Local.addr);
    b.end();
}

/**
 * The three arguments in t0, t1 and t2; `Local.addr` 0 unless one cannot be
 * taken. With `value`, the second is an int (memset's byte), whose register's
 * high half is no part of it.
 *
 * @param {E} e @param {boolean} [value]
 */
function arguments3(e, value = false){
    const { b } = e;
    b.i32const(0).localSet(Local.addr);
    argument(e, 0, Local.t0);
    if (value && isLong(e))
    {
        b.localGet(registerLocal(e, RDX)).op(I64.wrap).localSet(Local.t1);
    }
    else
    {
        argument(e, 1, Local.t1);
    }
    argument(e, 2, Local.t2);
}

/**
 * Tests the spans of a copy or fill, setting `Local.addr` to -1 where the
 * call is to be made as it was: the source `[t1, t1 + t2)` accessible, the
 * destination `[t0, t0 + t2)` too, both in RAM, the size within `CRT_LIMIT`,
 * for `memcpy` the two apart -- and where a page of the destination holds
 * translated code or is watched, the span tested to the granule (`spanHit`),
 * which marks a watched page written as a store to it does: only a span
 * reaching code itself makes the call.
 *
 * @param {E} e @param {string} operation @param {number} dst @param {number} src
 */
function spans(e, operation, dst, src){
    const { b } = e;
    b.localGet(Local.t2).i32const(CRT_LIMIT).op(I32.gtU);
    b.if(EMPTY);
    b.i32const(-1).localSet(Local.addr);
    b.end();
    if (operation === 'memcpy')
    {
        // Apart: dst - src >=u n and src - dst >=u n.
        b.localGet(dst).localGet(src).op(I32.sub).localGet(Local.t2).op(I32.ltU);
        b.localGet(src).localGet(dst).op(I32.sub).localGet(Local.t2).op(I32.ltU);
        b.op(I32.or);
        b.if(EMPTY);
        b.i32const(-1).localSet(Local.addr);
        b.end();
    }
    if (operation !== 'memset')
    {
        span(e, src, e.context.shut);
        frameRun(e, src);
    }
    frameRun(e, dst);
    b.i32const(0).localSet(Local.pflags);
    span(e, dst, e.context.shut, true);
    // The destination's pages held code or a watch: tested to the granule.
    b.localGet(Local.addr).i32const(-1).op(I32.ne)
        .localGet(Local.pflags).i32const(STORE_FLAGS).op(I32.and).i32const(0).op(I32.ne)
        .op(I32.and);
    b.if(EMPTY);
    // A space's helper takes whole addresses: these lie below 4 GiB (`argument`).
    b.localGet(dst).widenGuest().localGet(dst).localGet(Local.t2).op(I32.add).i32const(1)
        .op(I32.sub).widenGuest().call(e.context.spanHit);
    b.if(EMPTY);
    b.i32const(-1).localSet(Local.addr);
    b.end();
    b.end();
}

/**
 * `[pointer, pointer + t2)`'s pages tested for `bits`, unless `Local.addr` is
 * already -1, which it is set to when one has any or the span leaves 4 GiB. A
 * span of no bytes is plain: nothing is done with it. With
 * `collect`, every page's flags are or'd into `Local.pflags`.
 *
 * @param {E} e @param {number} pointer @param {number} bits @param {boolean} [collect]
 */
function span(e, pointer, bits, collect = false){
    const { b } = e;
    const table = pageFlagsAt(e.layout);
    /** The page of the pointer, or of the span's last byte. @param {boolean} last */
    const page = last=>{
        b.localGet(pointer);
        if (last)
        {
            b.localGet(Local.t2).op(I32.add).i32const(1).op(I32.sub);
        }
        b.i32const(12).op(I32.shrU);
    };
    b.localGet(Local.addr).i32const(-1).op(I32.ne)
        .localGet(Local.t2).i32const(0).op(I32.ne).op(I32.and);
    b.if(EMPTY);
    // Not past 4 GiB: t2 - 1 <=u what is left above the pointer. A page past the RAM's end
    // is a closed one.
    b.localGet(Local.t2).i32const(1).op(I32.sub).i32const(-1).localGet(pointer).op(I32.sub)
        .op(I32.gtU);
    b.if(EMPTY);
    b.i32const(-1).localSet(Local.addr);
    b.else();
    page(false);
    b.localSet(Local.addr);
    b.block(EMPTY);
    b.loop(EMPTY);
    if (collect)
    {
        b.localGet(Local.addr).loadAt('i32_8u', table)
            .localGet(Local.pflags).op(I32.or).localSet(Local.pflags);
    }
    b.localGet(Local.addr).loadAt('i32_8u', table).i32const(bits).op(I32.and);
    b.if(EMPTY);
    b.i32const(-1).localSet(Local.addr);
    b.br(2);
    b.end();
    // The last page: (pointer + t2 - 1) >> 12.
    b.localGet(Local.addr);
    page(true);
    b.op(I32.eq).brIf(1);
    b.localGet(Local.addr).i32const(1).op(I32.add).localSet(Local.addr);
    b.br(0);
    b.end();
    b.end();
    b.end();
    b.end();
}

/**
 * The square root's argument tested: a number not below zero (-0 is one), or
 * `Local.addr` -1. Its double is the stack's first qword (32-bit code: the
 * `body` after this takes the root and returns it in ST0).
 *
 * @param {E} e
 */
function sqrtArgument(e){
    const { b } = e;
    b.i32const(0).i32const(-1);
    b.localGet(registerLocal(e, ESP)).load('f64', { guest: true, offset: e.layout.ramBase })
        .f64const(0).op(0x66); // f64.ge: false for a NaN
    b.select().localSet(Local.addr);
}

/**
 * `__security_check_cookie`: the argument (ecx, rcx) the cookie at `address`
 * (`crtWord`) -- and at 64 bits with its high 16 bits clear, which the
 * function tests after rotating rcx left by 16 and returns rotated -- or the
 * call is made as it was, to its report of the overrun. A cookie whose page
 * is closed or past RAM makes the call too.
 *
 * @param {E} e @param {Instruction} instruction @param {number} address
 */
function cookie(e, instruction, address){
    const { b } = e;
    const long = isLong(e);
    const value = registerLocal(e, RCX);
    testGlobal(e, address, long ? 'i64' : 'i32', ()=>{
        b.localGet(value).op(long ? I64.eq : I32.eq);
        if (long)
        {
            b.localGet(value).i64const(48n).op(I64.shrU).op(I64.eqz).op(I32.and);
        }
    });
    leaveUnless(e, instruction);
    if (long)
    {
        b.localGet(value).i64const(16n).op(I64.rotl).localSet(value);
    }
}

/** f64's compares and its absolute value, as wasm numbers them. */
const F64_OP = Object.freeze({ eq: 0x61, lt: 0x63, gt: 0x64, le: 0x65, abs: 0x99, mul: 0xa2 });

/**
 * The argument of a call to the runtime's x87 transcendentals (`_CIsin` and
 * kin, their argument in ST0, `_CIpow`'s base in ST1) tested where the x87
 * sequence after it (`body`) answers it as the processor does and the
 * function would only round differently: else `Local.addr` -1, and the call
 * made as it was -- an argument out of the instruction's range (a sine of
 * 2^63 or more), out of the function's domain or making an infinity or a
 * zero by underflow, which the function reports through errno. The `lead`
 * before this put ST0 at [esp-8], ST1 at [esp-16].
 *
 * @param {E} e @param {string} operation
 */
function mathArgument(e, operation){
    const { b } = e;
    const esp = registerLocal(e, ESP);
    /** @param {number} below @param {number} local */
    const read = (below, local)=>b.localGet(esp).i32const(below).op(I32.sub)
        .load('f64', { guest: true, offset: e.layout.ramBase }).localSet(local);
    read(8, Local.d0);
    b.i32const(0).i32const(-1);
    /** |d0| below `bound`. @param {number} bound */
    const within = bound=>b.localGet(Local.d0).op(F64_OP.abs).f64const(bound).op(F64_OP.lt);
    switch (operation)
    {
        case 'cisin': case 'cicos': case 'citan':
            within(2 ** 63);
            break;
        case 'ciatan':
            // The runtime's SSE2 code answers a tiny argument, and a huge one's pi/2,
            // with the x87's arithmetic, at its precision control: left to it.
            within(2 ** 50);
            b.localGet(Local.d0).op(F64_OP.abs).f64const(2 ** -20).op(F64_OP.gt)
                .localGet(Local.d0).f64const(0).op(F64_OP.eq).op(I32.or).op(I32.and);
            break;
        case 'ciasin': case 'ciacos':
            b.localGet(Local.d0).op(F64_OP.abs).f64const(1).op(F64_OP.le);
            break;
        case 'cilog': case 'cilog10':
            b.localGet(Local.d0).f64const(0).op(F64_OP.gt);
            within(Infinity);
            b.op(I32.and);
            break;
        case 'ciexp':
            b.localGet(Local.d0).f64const(-708).op(F64_OP.gt)
                .localGet(Local.d0).f64const(709).op(F64_OP.lt).op(I32.and);
            break;
        default:
        {
            // pow: ST1 the base, ST0 the power; the result's exponent well inside a double's.
            read(16, Local.d1);
            b.localGet(Local.d1).f64const(0).op(F64_OP.gt)
                .localGet(Local.d1).op(F64_OP.abs).f64const(Infinity).op(F64_OP.lt).op(I32.and);
            within(Infinity);
            b.op(I32.and);
            b.localGet(Local.d0).localGet(Local.d1).call(e.context.math.log2).op(F64_OP.mul)
                .op(F64_OP.abs).f64const(1000).op(F64_OP.lt).op(I32.and);
        }
    }
    b.select().localSet(Local.addr);
}

/**
 * The function's result computed by the host's own, at [esp-8] for the body to
 * load in the argument's place. The runtime's SSE2 code computes in doubles
 * whatever the x87's precision control says, as these do; the x87's own
 * instructions would round to it, and its way to `exp` and `pow`, `f2xm1` and
 * `fscale` after a product by a logarithm, loses that product's rounding
 * times the exponent.
 *
 * @param {E} e @param {string} operation
 */
function hostResult(e, operation){
    const { b } = e;
    b.localGet(registerLocal(e, ESP)).i32const(8).op(I32.sub);
    b.i32const(LIBM.indexOf(operation)).localGet(Local.d0);
    if (operation === 'cipow')
    {
        b.localGet(Local.d1);
    }
    else
    {
        b.f64const(0);
    }
    b.call(e.context.math.libm);
    b.store('f64', { guest: true, offset: e.layout.ramBase });
}

/**
 * floor's and ceil's argument tested: a finite number, or `Local.addr` -1 --
 * an infinity or a NaN is the function's own to answer (`_handle_qnan1`).
 * The `body` after this rounds it with SSE4.1's `roundsd`, which is exact.
 *
 * @param {E} e
 */
function finiteArgument(e){
    const { b } = e;
    b.i32const(0).i32const(-1);
    b.localGet(registerLocal(e, ESP)).load('f64', { guest: true, offset: e.layout.ramBase })
        .op(0x99) // f64.abs
        .f64const(Infinity).op(0x63); // f64.lt: false for a NaN and an infinity
    b.select().localSet(Local.addr);
}

/**
 * Pushes the word of the import's slot, read as the call itself reads it: a slot whose page
 * is away, closed or past the space's run leaves as any access does, and is counted as one.
 *
 * @param {E} e @param {Instruction} instruction
 */
function slotWord(e, instruction){
    const slot = { kind: /** @type {const} */ ('mem'), size: isLong(e) ? 8 : 4,
        disp: instruction.crtSlot };
    // As `leaveIf`: none of what was formed before it ran.
    const lead = instruction.crtLead ?? 0;
    e.blockRetired -= lead;
    prepare(e, slot, THROUGH);
    readOp(e, slot);
    // The arguments' own accesses are of other frames.
    unarm(e);
    e.blockRetired += lead;
}

/**
 * Leaves before the call, with nothing written, where `Local.addr` is -1.
 *
 * @param {E} e @param {Instruction} instruction
 */
function leaveUnless(e, instruction){
    e.b.localGet(Local.addr).i32const(-1).op(I32.eq);
    leaveIf(e, instruction);
}

/**
 * Leaves before the call where the i32 on the stack is not zero: the call is
 * made as it was.
 *
 * @param {E} e @param {Instruction} instruction
 */
function leaveIf(e, instruction){
    e.openGuard('crt', EMPTY);
    // What was formed before it for the call (`lead`) is the call's too: none
    // of it ran when the call is left to run.
    const lead = instruction.crtLead ?? 0;
    e.blockRetired -= lead;
    e.exitBefore(instruction.eip, Exit.UNTRANSLATED, MADE);
    e.blockRetired += lead;
    e.close();
}

/**
 * The memory's address of the guest address in `local`, its frame taken (`frameRun`).
 * @param {E} e @param {number} local
 */
function guestAddress(e, local){
    e.b.localGet(local);
    placedIn(e, local);
}

/**
 * `[pointer, pointer + t2)` left to the call as it was (`Local.addr` -1) unless
 * its frames lie one after another in the RAM, none of them away (`takeFrames`): a
 * fill or a copy of it is one run of the memory.
 *
 * @param {E} e @param {number} pointer
 */
function frameRun(e, pointer){
    const { b } = e;
    b.localGet(Local.t2);
    b.if(EMPTY);
    takeFrames(e, pointer, Local.t2);
    b.if(EMPTY);
    b.i32const(-1).localSet(Local.addr);
    b.end();
    b.end();
}

/** The budget charged a unit for every 16 bytes of t2, a begun one whole. @param {E} e */
function charge(e){
    const { b } = e;
    b.localGet(Local.budget)
        .localGet(Local.t2).i32const((1 << UNIT_SHIFT) - 1).op(I32.add)
        .i32const(UNIT_SHIFT).op(I32.shrU).op(I32.sub).localSet(Local.budget);
}

/**
 * eax (rax) given the pointer in `local`, an i32.
 * @param {E} e @param {number} local
 */
function result(e, local){
    const { b } = e;
    b.localGet(local);
    if (isLong(e))
    {
        b.op(I64.extendU);
    }
    b.localSet(registerLocal(e, RAX));
}
