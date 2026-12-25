/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createThreadFunctions } from './threads.js';
import { fakeMemory } from './harness.test.js';
import { guestWindow } from './guest-window.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

function build(){
    /** @type {any[]} */
    const started = [];
    /** @type {number[]} */
    const ended = [];
    const PARKED = { parked: true };
    const fns = createThreadFunctions({
        start: request=>{
            started.push(request);
            return request.entry === 0 ? 0 : 0x190 + started.length * 4;
        },
        exit: code=>{
            ended.push(code);
            return PARKED;
        },
    });
    return { fns, started, ended, PARKED };
}

test('_beginthread makes the thread CreateThread makes, and -1 says it could not', ()=>{
    const { fns, started } = build();
    assert.equal(fns._beginthread.handler([0x401000, 0x8000, 0x1234]), 0x194);
    assert.deepEqual(started, [{ entry: 0x401000, stackSize: 0x8000, parameter: 0x1234,
        threadIdOut: 0, flags: 0 }], 'without the runtime\'s start routine, the routine itself');
    assert.equal(fns._beginthread.handler([0, 0, 0]), -1);
    assert.equal(fns._beginthread.convention, 'cdecl');
    assert.equal(argBytesOf(fns._beginthread), 12);
});

test('_beginthreadex passes the id slot through and answers the handle, zero on failure', ()=>{
    const { fns, started } = build();
    assert.equal(fns._beginthreadex.handler([0, 0x1000, 0x402000, 0x99, 0, 0x5000]), 0x194);
    assert.equal(started[0].threadIdOut, 0x5000);
    assert.equal(started[0].flags, 0);
    assert.equal(fns._beginthreadex.handler([0, 0, 0, 0, 0, 0]), 0);
    const CREATE_SUSPENDED = 4;
    fns._beginthreadex.handler([0, 0, 0x402000, 0, CREATE_SUSPENDED, 0]);
    assert.equal(started.at(-1).flags, CREATE_SUSPENDED, 'a suspended thread is made suspended');
    assert.equal(argBytesOf(fns._beginthreadex), 24);
});

test('a runtime thread ends through the kernel, and the call does not return', ()=>{
    const { fns, ended, PARKED } = build();
    assert.equal(fns._endthreadex.handler([7]), PARKED);
    assert.equal(fns._endthread.handler([]), PARKED);
    assert.deepEqual(ended, [7, 0]);
    assert.deepEqual([argBytesOf(fns._endthread), argBytesOf(fns._endthreadex)], [0, 4]);
});

test('_sleep waits through the kernel\'s Sleep, a request for none being one millisecond', ()=>{
    // msvcrt's _sleep never yields for nothing the way Sleep(0) does: zero
    // is taken as the shortest real wait.
    /** @type {number[]} */
    const slept = [];
    const PARKED = { parked: true };
    const fns = /** @type {Record<string, any>} */ (createThreadFunctions({
        start: ()=>0,
        exit: ()=>PARKED,
        sleep: milliseconds=>{
            slept.push(milliseconds);
            return PARKED;
        },
    }));
    assert.equal(fns._sleep.handler([250]), PARKED);
    assert.equal(fns._sleep.handler([0]), PARKED);
    assert.deepEqual(slept, [250, 1]);
    assert.deepEqual([fns._sleep.convention, argBytesOf(fns._sleep)], ['cdecl', 4]);

    const without = /** @type {Record<string, any>} */ (createThreadFunctions({
        start: ()=>0, exit: ()=>PARKED,
    }));
    assert.equal(without._sleep, undefined, 'unexported without a way to wait');
});

test('_beginthread starts in the runtime\'s start routine, and _endthread closes its handle', ()=>{
    // Wine's msvcrt test_thread_handle_close: a _beginthread thread's handle
    // is closed when its routine returns or calls _endthread, not when it
    // ends by ExitThread or _endthreadex.
    const memory = fakeMemory();
    /** @type {any[]} */
    const started = [];
    /** @type {number[]} */
    const closed = [];
    /** @type {number[]} */
    const freed = [];
    let current = 0;
    const ENDTHREAD = 0x7f001234;
    const fns = /** @type {Record<string, any>} */ (createThreadFunctions({
        start: request=>{
            started.push(request);
            const id = 0x40 + started.length;
            memory.writeMemory(request.threadIdOut, Uint8Array.of(id, 0, 0, 0));
            return 0x200 + started.length * 4;
        },
        exit: ()=>0,
        runtime: {
            endthread: ()=>ENDTHREAD,
            allocate: bytes=>memory.allocate(bytes),
            free: address=>void freed.push(address),
            allocateCode: bytes=>memory.allocate(bytes),
            guest: memory.guest,
            closeHandle: handle=>void closed.push(handle),
            currentThreadId: ()=>current,
        },
    }));
    const handle = fns._beginthread.handler([0x401000, 0, 0x1234]);
    const [request] = started;
    const code = memory.bytes.subarray(request.entry, request.entry + 20);
    assert.deepEqual([...code.subarray(12, 17)], [0xb8, 0x34, 0x12, 0x00, 0x7f],
        'the start routine ends in the runtime\'s _endthread');
    const block = request.parameter;
    assert.equal(memory.u32(block), 0x401000, 'the routine');
    assert.equal(memory.u32(block + 4), 0x1234, 'its argument');
    assert.equal(memory.u32(block + 8), 0, 'no library held');
    assert.equal(memory.u32(block + 12), handle, 'the handle _endthread closes');

    current = 0x41;
    fns._endthread.handler([]);
    assert.deepEqual(closed, [handle]);
    assert.deepEqual(freed, [block]);

    const second = fns._beginthread.handler([0x401000, 0, 0]);
    current = 0x42;
    fns._endthreadex.handler([0]);
    assert.deepEqual(closed, [handle], '_endthreadex leaves the handle open');
    assert.notEqual(second, 0);
    current = 0x99;
    fns._endthread.handler([]);
    assert.deepEqual(closed, [handle], 'a thread the runtime did not make keeps its handle');
});

test('an x86-64 process\'s _beginthread starts in a routine of its own convention: the block'
    + ' in RCX, the stack aligned for the call, every address whole past 4 GiB', ()=>{
    // The 32-bit routine's bytes, run as x86-64 code, call through a quadword
    // read off the block's dwords: a 64-bit program's first runtime thread
    // jumped to address zero. A routine, an argument or an _endthread past
    // 4 GiB held as dwords is another address.
    const base = 0x140000000;
    const bytes = new Uint8Array(0x1000);
    const view = new DataView(bytes.buffer);
    let next = base + 0x100;
    const allocate = ()=>(next += 0x40) - 0x40;
    /** @type {any[]} */
    const started = [];
    const fns = /** @type {Record<string, any>} */ (createThreadFunctions({
        start: request=>{
            started.push(request);
            view.setUint32(request.threadIdOut - base, 0x41, true);
            return 0x204;
        },
        exit: ()=>0,
        runtime: {
            endthread: ()=>0x180001234,
            allocate,
            free: ()=>{},
            allocateCode: allocate,
            guest: guestWindow(bytes, { base, pointerSize: 8 }),
            closeHandle: ()=>{},
            currentThreadId: ()=>0,
        },
    }));
    fns._beginthread.handler([0x140001000, 0, base + 0x800]);
    const [request] = started;
    assert.deepEqual([...bytes.subarray(request.entry - base, request.entry - base + 31)], [
        0x48, 0x83, 0xec, 0x28,         // sub rsp, 40
        0x48, 0x89, 0xc8,               // mov rax, rcx
        0x48, 0x8b, 0x48, 0x08,         // mov rcx, [rax+8]
        0x48, 0x8b, 0x00,               // mov rax, [rax]
        0xff, 0xd0,                     // call rax
        0x89, 0xc1,                     // mov ecx, eax
        0x48, 0xb8, 0x34, 0x12, 0x00, 0x80, 0x01, 0, 0, 0,   // mov rax, _endthread
        0xff, 0xd0,                     // call rax
        0xcc,
    ]);
    /** @param {number} at */
    const quad = at=>view.getUint32(at - base, true)
        + view.getUint32(at - base + 4, true) * 2 ** 32;
    assert.equal(quad(request.parameter), 0x140001000, 'the routine, whole');
    assert.equal(quad(request.parameter + 8), base + 0x800, 'its argument, whole');
    assert.equal(view.getUint32(request.parameter + 24 - base, true), 0x204, 'the handle');
    assert.equal(request.threadIdOut, request.parameter + 28);
    fns._beginthreadex.handler([0, 0, 0x140001000, base + 0x800, 0, base + 0x900]);
    assert.deepEqual([started[1].entry, started[1].parameter, started[1].threadIdOut],
        [0x140001000, base + 0x800, base + 0x900]);
});
