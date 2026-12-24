/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The 64-bit dispatcher and unwinder over an image and a stack past 4 GiB,
 * where every address - a frame's RIP and RSP, its handler, a scope's filter
 * and target, a record's ULONG_PTRs, the continuation a catch block answers
 * in RAX - is whole only with every bit of it, and its low dword is another
 * place.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { addressIn, createSeh64 } from './seh64.js';
import { createUnwinder } from './unwind.js';
import { argumentPlan, typedArguments } from '../../bridge/internal/arguments.js';
import { shapeOf } from '../../../system/signature.js';
import { argBytesOf } from '../../../system/signature.js';

/** Where a 64-bit game's image lies at its own base; the stack here lies past it too. */
const WIDE = 0x140000000;

/**
 * An image at `WIDE` read through the real unwinder: one function, F at RVA
 * 0x1000-0x1100, whose prologue is `sub rsp, 28h` and whose unwind data names
 * this engine's C handler (a stub at RVA 0x3000) with one scope - its filter
 * at RVA 0x1050, its __except block at 0x1080. The thread stands in a host
 * call F made from RVA 0x1020, RSP at 0xc000 with the return on it; F's own
 * return, at 0xc030, is zero: the walk's end.
 *
 * @param {{ callFunclet?: (call: any, read: (at: number) => bigint) => bigint,
 *     interpreter?: any, vectored?: any, host?: any }} [options]
 *     What each funclet answers in RAX; a C++-like handler for the stub
 *     instead of the C one.
 */
function wideMachine({ callFunclet = ()=>0n, interpreter, vectored, host = {} } = {}){
    const bytes = new Uint8Array(0x10000);
    const view = new DataView(bytes.buffer);
    /** @param {number} at @param {number} [length] */
    const offset = (at, length = 1)=>{
        assert.ok(at >= WIDE && at + length <= WIDE + bytes.length,
            `0x${at.toString(16)} is mapped: no address was cut to its low dword`);
        return at - WIDE;
    };
    /** @param {number} at */
    const read = at=>view.getBigUint64(offset(at, 8), true);
    /** @param {number} rva @param {number[]} words */
    const dwords = (rva, words)=>words.forEach((word, index)=>
        view.setUint32(rva + index * 4, word, true));
    dwords(0x100, [0x1000, 0x1100, 0x2000]);
    // Version 1, EHANDLER | UHANDLER, a prologue of 4 bytes and one code: at
    // 4, UWOP_ALLOC_SMALL of (4 + 1) * 8 bytes.
    bytes.set([0x19, 4, 1, 0, 4, 0x42, 0, 0], 0x2000);
    dwords(0x2008, [0x3000, 1, 0x1000, 0x1100, 0x1050, 0x1080]);
    const stack = WIDE + 0xc000;
    view.setBigUint64(0xc000, BigInt(WIDE + 0x1020), true);
    const gpr = Array.from({ length: 16 }, ()=>0n);
    gpr[4] = BigInt(stack);
    // Only the image past 4 GiB is there: an address cut to its low dword faults.
    const guest = guestOver(bytes, 8, [], 0, WIDE);
    const unwinder = createUnwinder({
        guest,
        imageOf: at=>(at >= WIDE && at < WIDE + bytes.length
            ? { base: WIDE, size: bytes.length, table: { address: 0x100, size: 12 } } : null),
    });
    /** @type {any[]} */
    const funclets = [];
    const seh = createSeh64(/** @type {any} */ ({
        unwinder,
        guest,
        writable: ()=>true,
        longState: ()=>({ gpr, eflags: 0x202, xmm: new Uint8Array(256), mxcsr: 0x1f80 }),
        currentThread: ()=>({}),
        vectored,
        handlerStubs: ()=>(interpreter ? [] : [WIDE + 0x3000]),
        interpreters: ()=>(interpreter ? [{ stubs: [WIDE + 0x3000], interpreter }] : []),
        callGuest: (/** @type {any} */ { entry, args: [rcx, rdx, r8, r9], stackAtRest })=>{
            const call = { entry, rcx, rdx, r8, r9, stack: stackAtRest };
            funclets.push(call);
            const rax = callFunclet(call, read);
            return Object.assign(Promise.resolve(Number(BigInt.asIntN(32, rax))),
                { high: Number(BigInt.asUintN(32, rax >> 32n)) });
        },
        continueAt: (/** @type {any} */ where)=>({ continued: where }),
        ...host,
    }));
    return { seh, view, read, funclets, stack };
}

test('RaiseException\'s ULONG_PTRs and the frames past 4 GiB reach an __except filter whole,'
    + ' and the thread goes on in its block', async()=>{
    // Past 4 GiB, past 2^53 - a ULONG_PTR of -1 - and one that is another's
    // low dword: each read back from EXCEPTION_RECORD.ExceptionInformation.
    const parameters = [0x123456780n, 0xffffffffffffffffn, 0x7fff00001234n, 0x23456780n];
    /** @type {any} */
    let seen = null;
    const { seh, view, funclets, stack } = wideMachine({
        callFunclet: (call, read)=>{
            // EXCEPTION_POINTERS in RCX.
            const record = Number(read(call.rcx));
            const context = Number(read(call.rcx + 8));
            seen = {
                entry: call.entry, frame: call.rdx,
                address: read(record + 0x10),
                count: read(record + 0x18),
                information: Array.from({ length: 4 }, (_, index)=>read(record + 0x20 + index * 8)),
                rip: read(context + 0xf8),
                rsp: read(context + 0x78 + 4 * 8),
            };
            // EXCEPTION_EXECUTE_HANDLER, whatever RAX's high half holds.
            return 0xffffffff00000001n;
        },
    });
    parameters.forEach((value, index)=>view.setBigUint64(0xd000 + index * 8, value, true));
    const answer = await seh.table.RaiseException.handler([0xe0001234, 0, 4, WIDE + 0xd000]);
    assert.equal(funclets.length, 1, 'the filter, once');
    assert.equal(seen.entry, WIDE + 0x1050, 'the filter, at its whole address');
    assert.deepEqual(seen.information, parameters, 'every ULONG_PTR whole');
    assert.equal(seen.count, 4n);
    assert.equal(seen.address, BigInt(WIDE + 0x1020), 'raised from F, whole');
    assert.equal(seen.rip, BigInt(WIDE + 0x1020), 'the frame\'s RIP, whole');
    assert.equal(seen.rsp, BigInt(stack + 8), 'and its RSP');
    assert.equal(seen.frame, stack + 8, 'the establisher frame, F\'s RSP after its prologue');
    assert.equal(answer.continued.rip, WIDE + 0x1080, 'on in the __except block');
    assert.equal(answer.continued.rsp, stack + 8, 'on F\'s own stack');
    assert.equal(answer.continued.long.gpr[0], 0xe0001234n, 'the code in RAX');
});

test('a catch block\'s continuation past 4 GiB comes back from RAX whole', async()=>{
    // A C++ frame handler as eh64's runs one: the catch funclet answers in RAX
    // where its function goes on.
    const interpreter = {
        /** @param {any} visit @param {any} pass */
        search: function*(visit, pass){
            const rip = addressIn(yield* pass.call(WIDE + 0x1090,
                { rcx: 0, rdx: visit.establisher }));
            return pass.continueAt({ ...visit.context, rip });
        },
        *unwind(){},
    };
    const { seh, funclets } = wideMachine({ interpreter, callFunclet: ()=>BigInt(WIDE + 0x10a0) });
    const answer = await seh.raise({ code: 0xe06d7363,
        parameters: [0x19930520, WIDE + 0xd000, WIDE + 0x4000, WIDE] });
    assert.equal(funclets[0].entry, WIDE + 0x1090);
    assert.equal(answer.continued.rip, WIDE + 0x10a0, 'not its low dword');
});

test('the unwind tables\' entries take a 64-bit caller\'s addresses whole, as the bridge'
    + ' hands them', async()=>{
    const { seh, read, view } = wideMachine();
    // What each declares, or its signature does where it declares nothing.
    /**
     * A call as the bridge's `readLongCall` makes it from a 64-bit caller's
     * slots, one value each: a slot its dword with its high half beside it in
     * `args.high`, a declared quadword two dwords of the 32-bit signature, and
     * the declared addresses joined again (`typedArguments`).
     *
     * @param {any} spec @param {number[]} slots
     */
    const call = (spec, slots)=>{
        /** @type {number[]} */
        const args = [];
        /** @type {number[]} */
        const high = [];
        for (const value of slots)
        {
            const low = value % 2 ** 32 | 0;
            const upper = Math.floor(value / 2 ** 32);
            high[args.length] = upper;
            args.push(low);
            if (shapeOf(spec).quadwords?.includes(args.length - 1))
            {
                high[args.length] = 0;
                args.push(upper | 0);
            }
        }
        assert.equal(args.length, argBytesOf(spec) / 4, 'the slots fill the signature\'s dwords');
        typedArguments(argumentPlan(args.length, shapeOf(spec)), args, high);
        return spec.handler(Object.assign(args, { high }));
    };
    const out = WIDE + 0xe000;
    assert.equal(await call(seh.table.RtlLookupFunctionEntry, [WIDE + 0x1020, out, 0]),
        BigInt(WIDE + 0x100), 'F\'s RUNTIME_FUNCTION, whole');
    assert.equal(read(out), BigInt(WIDE), 'and the image base');
    assert.equal(await call(seh.table.RtlPcToFileHeader, [WIDE + 0x1020, out]), BigInt(WIDE));

    // F's frame undone from inside it, as a runtime's own unwinder asks.
    const context = WIDE + 0xa000;
    seh.writeContext(context, { gpr: Array.from({ length: 16 }, (_, index)=>(index === 4
        ? BigInt(WIDE + 0xc008) : 0n)), rip: WIDE + 0x1020, eflags: 0x202,
    xmm: new Uint8Array(256), mxcsr: 0x1f80 });
    const handlerData = WIDE + 0xe010;
    const establisher = WIDE + 0xe018;
    const handler = await call(seh.table.RtlVirtualUnwind, [1, WIDE, WIDE + 0x1020,
        WIDE + 0x100, context, handlerData, establisher, 0]);
    assert.equal(handler, BigInt(WIDE + 0x3000), 'the language handler, whole');
    assert.equal(read(handlerData), BigInt(WIDE + 0x200c), 'its data');
    assert.equal(read(establisher), BigInt(WIDE + 0xc008), 'the frame');
    const unwound = seh.readContext(context);
    assert.equal(unwound.rip, 0, 'F\'s return: the walk\'s end here');
    assert.equal(unwound.gpr[4], BigInt(WIDE + 0xc038), 'past it, whole');

    // Code made at run time past 4 GiB, described by a table relative to its
    // own base: found through it by its whole address, the base whole.
    const madeBase = WIDE + 0x8000;
    view.setUint32(0x7000, 0x100, true);
    view.setUint32(0x7004, 0x200, true);
    view.setUint32(0x7008, 0x400, true);
    assert.equal(call(seh.table.RtlAddFunctionTable, [WIDE + 0x7000, 1, madeBase]), 1);
    assert.equal(await call(seh.table.RtlLookupFunctionEntry, [madeBase + 0x150, out, 0]),
        BigInt(WIDE + 0x7000), 'the added entry');
    assert.equal(read(out), BigInt(madeBase), 'relative to the base it was added with');
    assert.equal(call(seh.table.RtlDeleteFunctionTable, [WIDE + 0x7000]), 1);

    // The same through a growable table, its range two ULONG_PTRs.
    const growable = WIDE + 0xe020;
    assert.equal(call(seh.table.RtlAddGrowableFunctionTable, [growable, WIDE + 0x7000, 1, 1,
        madeBase, madeBase + 0x1000]), 0);
    assert.equal(await call(seh.table.RtlLookupFunctionEntry, [madeBase + 0x150, out, 0]),
        BigInt(WIDE + 0x7000), 'the growable table\'s entry');
    call(seh.table.RtlDeleteGrowableFunctionTable, [Number(read(growable))]);

    // A JIT's range past 4 GiB, its base a DWORD64 in two dwords: a lookup
    // there waits on its callback rather than answering at once.
    assert.equal(call(seh.table.RtlInstallFunctionTableCallback, [
        3, madeBase, 0x1000, WIDE + 0x5000, 0, 0]), 1);
    assert.ok(call(seh.table.RtlLookupFunctionEntry, [madeBase + 0x150, out, 0])
        instanceof Promise, 'the range is the one the address lies in');
});

test('a JIT\'s lookup a walk makes runs below the record and context its handlers share', async()=>{
    // F's caller is code a callback describes: the filter is asked, passes the
    // exception on, and the walk asks the callback for the caller's entry.
    const { seh, view, funclets } = wideMachine();
    view.setBigUint64(0xc030, BigInt(WIDE + 0x9010), true);
    seh.table.RtlInstallFunctionTableCallback.handler([WIDE + 0x9003, 1, WIDE + 0x9000, 1,
        0x1000, WIDE + 0x5000, 0, 0]);
    // Nothing takes it: the call never returns.
    void seh.table.RaiseException.handler([0xe0001234, 0, 0, 0]);
    await new Promise(resolve=>setTimeout(resolve, 20));
    assert.deepEqual(funclets.slice(0, 2).map(call=>call.entry), [WIDE + 0x1050, WIDE + 0x5000]);
    const laid = Number(view.getBigUint64(funclets[0].rcx - WIDE, true));
    assert.ok(funclets[1].stack <= laid, 'the callback\'s stack is under the record');
});

test('RtlUnwindEx to a target past 4 GiB goes on there whole, its return value and a'
    + ' consolidation callback\'s answer too', async()=>{
    // From the host call F made, to F's own frame: no termination handler
    // between, the target's registers taken on.
    const plain = wideMachine();
    const answer = await plain.seh.table.RtlUnwindEx.handler([plain.stack + 8, WIDE + 0x1080, 0,
        WIDE + 0x7777, 0, 0]);
    assert.equal(answer.continued.rip, WIDE + 0x1080);
    assert.equal(answer.continued.rsp, plain.stack + 8);
    assert.equal(answer.continued.long.gpr[0], BigInt(WIDE + 0x7777), 'the return value whole');

    // STATUS_UNWIND_CONSOLIDATE: the record's first parameter is called at the
    // target and answers in RAX where the thread goes on.
    const consolidating = wideMachine({ callFunclet: ()=>BigInt(WIDE + 0x10b0) });
    consolidating.view.setUint32(0xd800, 0x80000029, true);
    consolidating.view.setBigUint64(0xd818, 1n, true);
    consolidating.view.setBigUint64(0xd820, BigInt(WIDE + 0x1060), true);
    const consolidated = await consolidating.seh.table.RtlUnwindEx.handler([
        consolidating.stack + 8, WIDE + 0x1080, WIDE + 0xd800, 0, 0, 0]);
    assert.equal(consolidating.funclets[0].entry, WIDE + 0x1060, 'the callback, whole');
    assert.equal(consolidated.continued.rip, WIDE + 0x10b0, 'where it answered, whole');
});

// Windows' order: the vectored handlers, first in line first, before any frame is asked; the
// first to answer EXCEPTION_CONTINUE_EXECUTION ends the search, and the continue handlers are
// told before the thread goes on from the context as it was left.
const CONTINUE = 0xffffffffn;
const RIP = 0xf8;

test('64-bit vectored handlers are offered an exception in line, before any frame', async()=>{
    const vectored = { exception: [{ entry: 0x61000 }, { entry: 0x62000 }],
        continue: [{ entry: 0x63000 }] };
    /** @type {any[]} */
    const seen = [];
    const { seh, funclets } = wideMachine({ vectored, callFunclet: (call, read)=>{
        const record = Number(read(call.rcx));
        seen.push([call.entry, Number(read(record) & 0xffffffffn), read(record + 0x18),
            read(Number(read(call.rcx + 8)) + RIP)]);
        // The frame's filter takes it: nobody continues, so no continue handler is told.
        return call.entry === WIDE + 0x1050 ? 1n : 0n;
    } });
    await seh.table.RaiseException.handler([0xe0001234, 0, 0, 0]);
    assert.deepEqual(funclets.map(call=>call.entry), [0x61000, 0x62000, WIDE + 0x1050]);
    assert.deepEqual(seen[0], [0x61000, 0xe0001234, 0n, BigInt(WIDE + 0x1020)],
        'EXCEPTION_POINTERS: the record and the context');
});

test('a 64-bit vectored handler that fixes an exception goes on from its context, past the frames,'
    + ' the continue handlers told', async()=>{
    const vectored = { exception: [{ entry: 0x61000 }, { entry: 0x62000 }],
        continue: [{ entry: 0x63000 }, { entry: 0x64000 }] };
    /** @type {bigint[]} */
    const told = [];
    const { seh, funclets, view } = wideMachine({ vectored, callFunclet: (call, read)=>{
        const context = Number(read(call.rcx + 8));
        if (call.entry === 0x61000)
        {
            view.setBigUint64(context - WIDE + RIP, BigInt(WIDE + 0x1033), true);
            return CONTINUE;
        }
        told.push(read(context + RIP));
        return 0n;
    } });
    const answer = await seh.table.RaiseException.handler([0xe0001234, 0, 0, 0]);
    assert.deepEqual(funclets.map(call=>call.entry), [0x61000, 0x63000, 0x64000]);
    assert.deepEqual(told, new Array(2).fill(BigInt(WIDE + 0x1033)), 'where it goes on');
    assert.equal(answer.continued.rip, WIDE + 0x1033);
});

test('the 64-bit last-chance filter is asked while there is stack left for it', async()=>{
    for (const room of [true, false])
    {
        /** @type {any[]} */
        const ended = [];
        const { seh, funclets } = wideMachine({ host: { writable: ()=>room,
            stackOverflowed: ()=>ended.push('overflowed'),
            terminate: (/** @type {any} */ what)=>ended.push(what.code) } });
        seh.table.SetUnhandledExceptionFilter.handler([0x71000]);
        const answered = await Promise.race([
            Promise.resolve(seh.table.RaiseException.handler([0xe0001234, 0, 0, 0])).then(()=>true),
            new Promise(resolve=>setTimeout(resolve, 20, false))]);
        assert.deepEqual(funclets.map(call=>call.entry), room ? [WIDE + 0x1050, 0x71000] : []);
        assert.deepEqual(ended, room ? [0xe0001234] : ['overflowed', 0xe0001234]);
        assert.equal(answered, false, 'the call does not return into a process that ended');
    }
});

test('a 64-bit frame that continues an exception tells the continue handlers too', async()=>{
    const vectored = { exception: [], continue: [{ entry: 0x63000 }] };
    const { seh, funclets } = wideMachine({ vectored,
        callFunclet: call=>(call.entry === WIDE + 0x1050 ? CONTINUE : 0n) });
    const answer = await seh.table.RaiseException.handler([0xe0001234, 0, 0, 0]);
    assert.deepEqual(funclets.map(call=>call.entry), [WIDE + 0x1050, 0x63000]);
    assert.equal(answer.continued.rip, WIDE + 0x1020);
});
