/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { JUMP_BUFFER64, SETJMP64_CODE, createSeh64 } from './seh64.js';

const thread = Object.freeze({ name: 'main' });

/**
 * A 64-bit thread stopped in a host call: RSP at `stack`, and frames that are
 * leaves, each the return address on top of its stack and nothing more.
 *
 * @param {number[]} returns  the return addresses up the stack, a zero to end
 * @param {Record<string, any>} [more]  of the dispatcher's host
 */
function machine(returns, more = {}){
    const bytes = new Uint8Array(0x10000);
    const view = new DataView(bytes.buffer);
    const stack = 0x8000;
    returns.forEach((address, index)=>view.setBigUint64(stack + index * 8, BigInt(address), true));
    const gpr = Array.from({ length: 16 }, ()=>0n);
    gpr[4] = BigInt(stack);
    const seh = createSeh64(/** @type {any} */ ({
        guest: guestOver(bytes, 8),
        longState: ()=>({ gpr, eflags: 0x202, xmm: new Uint8Array(256), mxcsr: 0x1f80 }),
        currentThread: ()=>thread,
        unwinder: {
            lookup: ()=>null,
            // eslint-disable-next-line require-yield -- a stand-in that asks no guest
            *resolve(){
                return null;
            },
            known: (/** @type {number} */ rip)=>rip >= 0x400000 && rip < 0x500000,
            unwindRoutine: ()=>false,
            /** A leaf: the return address off the top of its stack. @param {any} context */
            unwindLeaf: context=>{
                const rsp = Number(context.gpr[4]);
                context.rip = Number(view.getBigUint64(rsp, true));
                context.gpr[4] = BigInt(rsp + 8);
            },
        },
        ...more,
    }));
    return { seh, view };
}

test('a 64-bit RtlCaptureStackBackTrace walks the frames up, skipping and capturing as asked',
    async()=>{
        const { seh, view } = machine([0x401000, 0x402000, 0x403000, 0]);
        const capture = seh.table.RtlCaptureStackBackTrace;
        assert.equal(await capture.handler([0, 8, 0x9000, 0x9100]), 3,
            'up to the frame that ends it');
        assert.deepEqual([0, 8, 16].map(at=>Number(view.getBigUint64(0x9000 + at, true))),
            [0x401000, 0x402000, 0x403000], 'the return addresses as quadwords');
        assert.equal(view.getUint32(0x9100, true), 0x401000 + 0x402000 + 0x403000, 'the hash');
        assert.equal(await capture.handler([1, 1, 0x9000, 0]), 1,
            'one frame skipped, one captured');
        assert.equal(Number(view.getBigUint64(0x9000, true)), 0x402000);
        assert.equal(await capture.handler([0, 8, 0, 0]), 0, 'no array to fill');
    });

for (const [what, code, status] of /** @type {[string, number[], string][]} */ ([
    ['cli', [0xfa], 'c0000096'], ['mov cr0, rax', [0x0f, 0x22, 0xc0], 'c0000096'],
    ['ud2', [0x0f, 0x0b], 'c000001d']]))
{
    test(`a fault on ${what} is 0x${status} to a 64-bit program`, async()=>{
        /** @type {string[]} */
        const said = [];
        const guest = guestOver(new Uint8Array(0x10000), 8);
        const { seh } = machine([0], { guest, isMapped: ()=>true, writable: ()=>true,
            trace: (/** @type {string} */ text)=>said.push(text) });
        code.forEach((byte, i)=>guest.set8(0x4000 + i, byte));
        const gpr = Array.from({ length: 16 }, (_, i)=>(i === 4 ? 0x8000n : 0n));
        await seh.onFault({ vector: 6, eip: 0x4000, errorCode: null }, { rip: 0x4000, gpr,
            eflags: 0x202, xmm: new Uint8Array(256), mxcsr: 0x1f80 });
        assert.ok(said.some(line=>line.includes(`exception 0x${status}`)), said.join(' / '));
    });
}

test('a walk stops at an address no image holds', async()=>{
    const { seh } = machine([0x401000, 0x12345678, 0x403000]);
    assert.equal(await seh.table.RtlCaptureStackBackTrace.handler([0, 8, 0x9000, 0]), 2);
});

test('what a guarded routine raises ends it, and an unwind past it takes its guard along',
    async()=>{
        // The call names no thread, as a window timer's does not: the running one's.
        const [stack, sentinel] = [0x8000, 0x100];
        /** @type {any[]} */
        const log = [];
        // The routine at its first instruction, its return the bridge's.
        const { seh } = machine([sentinel], {
            stackPointer: ()=>stack + 0x200,
            // The bridge's: four registers' quadwords, then the return address.
            callbackFrame: ()=>stack - 32,
            // A routine that raises never answers its call.
            callGuest: ()=>new Promise(()=>{}),
            continueAt: (/** @type {any} */ where)=>(log.push(where), 'continued'),
            terminate: (/** @type {any} */ what)=>log.push(what),
            writable: ()=>true,
        });
        const at = { rip: 0x401000, gpr: seh.captureContext().gpr, xmm: new Uint8Array(256),
            mxcsr: 0x1f80, eflags: 0x202 };
        const fault = { code: 0xc0000005, address: 0x401000 };
        const raise = ()=>seh.raiseOn(fault, /** @type {any} */ ({ ...at, gpr: at.gpr.slice() }));
        const guard = ()=>void seh.guarded({ entry: 0x401000, args: [], failed: 7,
            report: (...what)=>log.push(what) });

        guard();
        assert.equal(await raise(), 'continued');
        assert.deepEqual(log[0], ['c0000005', '401000']);
        assert.equal(log[1].rip, sentinel, 'at the routine\'s return');
        assert.deepEqual([log[1].rsp, log[1].below], [stack + 8, stack - 32]);
        assert.equal(log[1].long.gpr[0], 7n, 'with the answer of one that failed');

        log.length = 0;
        await seh.run(seh.unwindEx(/** @type {any} */ ({ ...at, gpr: at.gpr.slice() }), 0,
            0x402000, 0, { code: 0xc0000027, flags: 2, address: 0 }, thread));
        log.length = 0;
        void raise();
        await new Promise(resolve=>setTimeout(resolve, 0));
        assert.deepEqual(log, [fault], 'nothing guards it after: the process ends of it');
    });

test('_setjmp\'s x86-64 writes the buffer its handler writes, from the same registers', async()=>{
    const { longMachine, QUADS, STACK_64, CODE_64 } = await import(
        '../../../../scripts/guest-code/long.mjs');
    const buffer = 0x200000;
    const back = 0x180000;
    let seed = 0x2545f491;
    const next = ()=>{
        seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
        return BigInt(seed >>> 0);
    };
    for (let round = 0; round < 20; round++)
    {
        /** @type {Record<string, bigint>} */
        const registers = Object.fromEntries(QUADS.map(name=>[name, next() << 32n | next()]));
        registers.rsp = BigInt(STACK_64);
        registers.rcx = BigInt(buffer);
        const lanes = Array.from({ length: 16 }, ()=>
            Uint8Array.from({ length: 16 }, ()=>Number(next() & 0xffn)));

        const m = longMachine();
        m.write(CODE_64, SETJMP64_CODE);
        m.write(back, [0xf4]);
        m.setQuad(STACK_64, BigInt(back));
        lanes.forEach((lane, index)=>m.setXmm(index, lane));
        m.call(CODE_64, registers);
        assert.equal(m.rip() - 1, back, 'returned');
        assert.equal(m.reg('rax') & 0xffffffffn, 0n, 'answering zero');
        assert.equal(m.reg('rsp'), BigInt(STACK_64 + 8));

        const bytes = new Uint8Array(0x400000);
        new DataView(bytes.buffer).setBigUint64(STACK_64, BigInt(back), true);
        const xmm = new Uint8Array(256);
        lanes.forEach((lane, index)=>xmm.set(lane, index * 16));
        const seh = createSeh64(/** @type {any} */ ({
            guest: guestOver(bytes, 8),
            // As the stub leaves them at the trap: RDX and RAX its own.
            longState: ()=>({ gpr: QUADS.map(name=>(name === 'rdx' || name === 'rax'
                ? 0x1234n : registers[name])), eflags: 0x202, xmm, mxcsr: 0x1f80 }),
            controlWord: ()=>0x27f,
            currentThread: ()=>null,
            unwinder: {},
        }));
        assert.equal(seh.crt._setjmp.handler([buffer, Number(registers.rdx & 0xffffffffn)]), 0);
        const written = m.read(buffer, JUMP_BUFFER64.SIZE);
        // The frame is an address: the handler is handed it as the bridge reads one.
        new DataView(written.buffer).setUint32(JUMP_BUFFER64.FRAME + 4, 0, true);
        assert.deepEqual([...written], [...bytes.subarray(buffer, buffer + JUMP_BUFFER64.SIZE)],
            `round ${round}`);
    }
});
