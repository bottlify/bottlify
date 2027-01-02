/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { createApcs, WAIT_IO_COMPLETION } from './apc.js';
import { argBytesOf } from '../../../system/signature.js';

const STUB = 0x00100400;

/**
 * A thread, a kernel that knows whether it is waiting alertably, and the
 * calls the Ex waits make underneath.
 */
function machine(/** @type {4 | 8} */ width = 4){
    const main = { name: 'main', state: 'running', alertable: false };
    const worker = {
        name: 'worker', state: 'blocked', alertable: true,
        parkedReturn: 0x00401234, resumeStack: 0xf10,
    };
    const memory = guestOver(new Uint8Array(0x1000), width);
    /** @type {Map<number, any>} */
    const reserves = new Map();
    /** @type {any[]} */
    const guest = [];
    /** @type {any[]} */
    const calls = [];
    /** @type {any[]} */
    const alerted = [];
    /** @type {number[]} */
    const errors = [];
    /** @type {string[]} */
    const said = [];
    let current = /** @type {any} */ (main);
    let registered = 0;
    let entering = false;

    /** @param {string} name */
    const plain = name=>(/** @type {number[]} */ args)=>{
        calls.push({ name, args, alertable: entering });
        return name === 'WaitForSingleObject' || name === 'Sleep' ? 'parked' : 1;
    };

    /** @type {(thread: any) => void} */
    let ends = ()=>{};
    const kernel = {
        /** @param {(thread: any) => void} listener */
        onThreadEnd: listener=>{
            ends = listener;
        },
        /** @param {any} thread @param {() => any} wait */
        alertably: (thread, wait)=>{
            entering = true;
            try
            {
                return wait();
            }
            finally
            {
                entering = false;
            }
        },
        /** @param {any} thread @param {number} result */
        rouse(){},
        alert: (thread, result)=>{
            if (thread.state !== 'blocked' || !thread.alertable)
            {
                return false;
            }
            alerted.push([thread.name, result]);
            thread.state = 'ready';
            thread.alertable = false;
            return true;
        },
        handles: {
            /** @param {number} handle @param {string} type */
            resolve: (handle, type)=>{
                if (handle === 0x44 && type === 'thread')
                {
                    return worker;
                }
                if (type === 'reserve' && reserves.has(handle))
                {
                    return reserves.get(handle);
                }
                throw new Error('not a thread');
            },
            /** @param {number} handle */
            typeOf: handle=>(reserves.has(handle) ? 'reserve'
                : ({ 0x44: 'thread', 0x50: 'event', 0x54: 'mutex', 0x58: 'semaphore' })[handle]
                    ?? null),
            /** @param {string} type @param {any} object */
            open: (type, object)=>{
                const handle = 0x100 + reserves.size * 4;
                reserves.set(handle, object);
                return handle;
            },
        },
    };

    const apcs = createApcs({
        kernel,
        register: ()=>{
            registered++;
            return STUB;
        },
        callGuest: async call=>{
            guest.push({ entry: call.entry, args: call.args, thread: call.thread.name });
            return 0;
        },
        currentThread: ()=>current,
        guest: memory,
        setLastError: code=>errors.push(code),
        divergence: (_api, detail)=>said.push(detail),
        call: plain,
    });
    return {
        apcs, main, worker, memory, guest, calls, alerted, errors, said, plain,
        registered: ()=>registered,
        /** @param {any} thread */
        ends: thread=>ends(thread),
        /** @param {any} thread */
        run: thread=>{
            current = thread;
        },
    };
}

testAtWidths('a routine queued to a thread waiting alertably ends the wait and runs there',
    async width=>{
        const m = machine(width);

        assert.equal(m.apcs.table.QueueUserAPC.handler([0x00405000, 0x44, 7]), 1);

        assert.deepEqual(m.alerted, [['worker', WAIT_IO_COMPLETION]]);
        // The wait's return address goes back on the stack under where the call's
        // arguments were, and the thread resumes in the stub standing on it.
        assert.equal(m.memory.ptr(0xf10 - width), 0x00401234);
        assert.equal(m.worker.parkedReturn, STUB);
        assert.equal(m.worker.resumeStack, 0xf10 - width);

        // The stub is where the routines run: on that thread, with their argument.
        m.run(m.worker);
        const answer = await m.apcs.deliver(m.worker);
        assert.equal(answer, WAIT_IO_COMPLETION);
        assert.deepEqual(m.guest, [{ entry: 0x00405000, args: [7], thread: 'worker' }]);
        assert.equal(m.apcs.pending(m.worker), 0);
    });

test('a routine queued to a thread that is not waiting alertably only waits in its queue', ()=>{
    const m = machine();
    m.worker.alertable = false;

    m.apcs.table.QueueUserAPC.handler([0x00405000, 0x44, 7]);

    assert.deepEqual(m.alerted, [], 'a wait that is not alertable is not ended');
    assert.equal(m.worker.parkedReturn, 0x00401234, 'and its return is left where it was');
    assert.equal(m.apcs.pending(m.worker), 1);
    assert.equal(m.registered(), 0, 'no stub is taken for nothing');
});

test('the word a wait in the guest reads counts what is queued, less what ran or never will',
    async()=>{
        const m = machine(4);
        const count = ()=>m.memory.u32(0x20);
        m.worker.alertable = false;
        m.apcs.queue(m.worker, 0x00405000, [1]);
        m.apcs.mirror(0x20);
        assert.equal(count(), 1, 'one queued before there was a word');
        m.apcs.queue(m.worker, 0x00405000, [2]);
        m.apcs.queue(m.main, 0x00405000, [3]);
        assert.equal(count(), 3);
        await m.apcs.table.WaitForSingleObjectEx.handler([0x50, 100, 1]);
        assert.equal(count(), 2, 'the caller\'s own ran');
        m.ends(m.worker);
        assert.equal(count(), 0, 'a thread that ended runs none of its');
    });

test('an alertable wait with something queued runs it and does not wait at all', async()=>{
    const m = machine();
    m.apcs.table.QueueUserAPC.handler([0x00405000, 0xfffffffe, 3]);

    const answer = await m.apcs.table.SleepEx.handler([0xffffffff, 1]);

    assert.equal(answer, WAIT_IO_COMPLETION);
    assert.deepEqual(m.guest.map(call=>call.args), [[3]]);
    assert.deepEqual(m.calls, [], 'the sleep underneath was never started');
});

test('an alertable wait with nothing queued is the plain wait, made alertable', ()=>{
    const m = machine();

    assert.equal(m.apcs.table.WaitForSingleObjectEx.handler([0x50, 100, 1]), 'parked');
    assert.equal(m.apcs.table.SleepEx.handler([16, 0]), 'parked');

    assert.deepEqual(m.calls, [
        { name: 'WaitForSingleObject', args: [0x50, 100], alertable: true },
        // The call's own list, its flag after what Sleep reads.
        { name: 'Sleep', args: [16, 0], alertable: false },
    ]);
});

test('a wait that is not alertable is handed on with nothing made', async()=>{
    const m = machine();
    const args = [0x50, 0, 0];
    const made = await bytesPerCall(()=>{
        m.calls.length = 0;
        m.apcs.table.WaitForSingleObjectEx.handler(args);
    });
    const plain = await bytesPerCall(()=>{
        m.calls.length = 0;
        m.plain('WaitForSingleObject')(args);
    });
    assert.ok(made - plain < 16, `${made} bytes a call, ${plain} the plain wait`);
});

test('routines queued while routines run are run by the same wait', async()=>{
    const m = machine();
    m.apcs.queue(m.main, 0x00405000, [1]);
    const first = m.apcs.deliver(m.main);
    m.apcs.queue(m.main, 0x00406000, [2]);

    assert.equal(await first, WAIT_IO_COMPLETION);
    assert.deepEqual(m.guest.map(call=>call.entry), [0x00405000, 0x00406000]);
});

test('QueueUserAPC refuses a handle that is not a thread, and a null routine', ()=>{
    const m = machine();

    assert.equal(m.apcs.table.QueueUserAPC.handler([0x00405000, 0x99, 0]), 0);
    assert.equal(m.apcs.table.QueueUserAPC.handler([0, 0x44, 0]), 0);
    assert.deepEqual(m.errors, [6, 6]);
});

test('QueueUserAPC2 with no flags is QueueUserAPC; a special user APC is a 64-bit facility', ()=>{
    // Wine's kernel32 sync test_QueueUserAPC, for a 32-bit process.
    const m = machine();
    m.worker.alertable = false;
    assert.equal(argBytesOf(m.apcs.table.QueueUserAPC2), 16);

    assert.equal(m.apcs.table.QueueUserAPC2.handler([0x00405000, 0x44, 7, 0]), 1);
    assert.equal(m.apcs.pending(m.worker), 1);
    assert.equal(m.apcs.table.QueueUserAPC2.handler([0x00405000, 0x44, 7, 1]), 0);
    assert.equal(m.errors.at(-1), 50, 'ERROR_NOT_SUPPORTED');
    assert.equal(m.apcs.table.QueueUserAPC2.handler([0x00405000, 0x44, 7, 2]), 0);
    assert.equal(m.errors.at(-1), 87, 'ERROR_INVALID_PARAMETER');
    assert.equal(m.apcs.table.QueueUserAPC2.handler([0x00405000, 0x99, 7, 0]), 0);
    assert.equal(m.errors.at(-1), 6);
    assert.equal(m.apcs.pending(m.worker), 1, 'nothing more queued');
});

test('a special user APC runs at once on its caller\'s thread, the queued left queued', async()=>{
    // Wine's kernel32 sync test_QueueUserAPC, for a 64-bit process.
    const m = machine(8);
    m.apcs.table.QueueUserAPC.handler([0x00406000, 0xfffffffe, 0]);
    assert.equal(await m.apcs.table.QueueUserAPC2.handler([0x00405000, 0xfffffffe, 7, 1]), 1);
    assert.deepEqual(m.guest.map(call=>[call.entry, call.thread]), [[0x00405000, 'main']]);
    assert.equal(m.apcs.pending(m.main), 1);
    assert.deepEqual([m.errors, m.said], [[], []]);
});

test('a special user APC for another thread ends its alertable wait; one in no such wait has it at'
    + ' its next, and that is said', ()=>{
    const m = machine(8);
    assert.equal(m.apcs.table.QueueUserAPC2.handler([0x00405000, 0x44, 7, 1]), 1);
    assert.deepEqual(m.alerted, [['worker', WAIT_IO_COMPLETION]]);
    assert.deepEqual(m.said, []);
    assert.equal(m.apcs.table.QueueUserAPC2.handler([0x00405000, 0x44, 7, 1]), 1);
    assert.equal(m.apcs.pending(m.worker), 2);
    assert.equal(m.said.length, 1);
});

test('SignalObjectAndWait signals by the object\'s kind, then waits', ()=>{
    const m = machine();

    m.apcs.table.SignalObjectAndWait.handler([0x50, 0x60, 10, 0]);
    m.apcs.table.SignalObjectAndWait.handler([0x54, 0x60, 10, 1]);
    m.apcs.table.SignalObjectAndWait.handler([0x58, 0x60, 10, 0]);

    assert.deepEqual(m.calls.map(call=>[call.name, call.args, call.alertable]), [
        ['SetEvent', [0x50], false], ['WaitForSingleObject', [0x60, 10], false],
        ['ReleaseMutex', [0x54], false], ['WaitForSingleObject', [0x60, 10], true],
        ['ReleaseSemaphore', [0x58, 1, 0], false], ['WaitForSingleObject', [0x60, 10], false],
    ]);
    assert.equal(m.apcs.table.SignalObjectAndWait.handler([0x44, 0x60, 10, 0]), 0xffffffff,
        'a thread cannot be signalled');
});

test('MsgWaitForMultipleObjectsEx reads wait-all, input-available and alertable from its flags',
    ()=>{
        // The message wait takes the two it acts on itself after its own five
        // arguments: MWMO_INPUTAVAILABLE, then MWMO_ALERTABLE.
        const MWMO_WAITALL = 0x1;
        const MWMO_ALERTABLE = 0x2;
        const MWMO_INPUTAVAILABLE = 0x4;
        const m = machine();

        m.apcs.user32.MsgWaitForMultipleObjectsEx.handler(
            [2, 0x3000, 50, 0xff, MWMO_WAITALL | MWMO_ALERTABLE]);
        m.apcs.user32.MsgWaitForMultipleObjectsEx.handler(
            [1, 0x3000, 0, 0xff, MWMO_INPUTAVAILABLE]);

        assert.deepEqual(m.calls, [
            {
                name: 'MsgWaitForMultipleObjects',
                args: [2, 0x3000, 1, 50, 0xff, 0, MWMO_ALERTABLE],
                alertable: true,
            },
            {
                name: 'MsgWaitForMultipleObjects',
                args: [1, 0x3000, 0, 0, 0xff, MWMO_INPUTAVAILABLE, 0],
                alertable: false,
            },
        ]);
    });

test('every entry pops its own stdcall bytes', ()=>{
    const { apcs } = machine();
    assert.equal(argBytesOf(apcs.table.QueueUserAPC), 12);
    assert.equal(argBytesOf(apcs.table.SleepEx), 8);
    assert.equal(argBytesOf(apcs.table.WaitForSingleObjectEx), 12);
    assert.equal(argBytesOf(apcs.table.WaitForMultipleObjectsEx), 20);
    assert.equal(argBytesOf(apcs.table.SignalObjectAndWait), 16);
    assert.equal(argBytesOf(apcs.user32.MsgWaitForMultipleObjectsEx), 20);
});

test('a thread that has ended takes no APC, from either call', ()=>{
    // kernel32's sync tests queue to a thread TerminateThread ended.
    const m = machine();
    m.worker.state = 'terminated';
    assert.equal(m.apcs.table.QueueUserAPC.handler([0x00405000, 0x44, 7]), 0);
    assert.deepEqual(m.errors, [31], 'ERROR_GEN_FAILURE');
    const natives = m.apcs.table.QueueUserAPC.natives;
    assert.equal(natives.NtQueueApcThread.handler([0x44, 0x00405000, 1, 2, 3]), 0xc0000001,
        'STATUS_UNSUCCESSFUL');
    assert.equal(natives.NtQueueApcThread.handler([0xdeadbeef, 0x00405000, 1, 2, 3]),
        0xc0000008, 'STATUS_INVALID_HANDLE');
    assert.equal(m.apcs.pending(m.worker), 0);
});

test('NtQueueApcThread hands its routine three arguments, and NtTestAlert runs it now', async()=>{
    const m = machine();
    const natives = m.apcs.table.QueueUserAPC.natives;
    assert.equal(natives.NtQueueApcThread.handler([0xfffffffe, 0, 0, 0, 0]), 0,
        'a NULL routine queues nothing');
    assert.equal(m.apcs.pending(m.main), 0);
    assert.equal(natives.NtTestAlert.handler(), 0, 'nothing to run');

    assert.equal(natives.NtQueueApcThread.handler([0xfffffffe, 0x00406000, 1, 2, 3]), 0);
    assert.equal(await natives.NtTestAlert.handler(), 0);
    assert.deepEqual(m.guest, [{ entry: 0x00406000, args: [1, 2, 3], thread: 'main' }]);
    assert.deepEqual([argBytesOf(natives.NtQueueApcThread), argBytesOf(natives.NtTestAlert)], [20,
        0]);
});

test('NtQueueApcThreadEx queues in a user APC reserve object, one APC at a time', async()=>{
    // Wine's ntdll thread.c test_NtQueueApcThreadEx, as Windows answers it.
    const m = machine();
    const natives = m.apcs.table.QueueUserAPC.natives;
    const ex = (/** @type {number} */ reserve)=>natives.NtQueueApcThreadEx.handler(
        [0xfffffffe, reserve, 0x00406000, 4, 5, 6]) >>> 0;
    assert.equal(ex(0x10000), 0xc0000008, 'a value that names nothing: STATUS_INVALID_HANDLE');
    assert.equal(ex(1), 0xc0000008, 'the special-APC flag, read as a handle');
    assert.equal(ex(0xfffffffe), 0xc0000024, 'a thread: STATUS_OBJECT_TYPE_MISMATCH');
    assert.equal(ex(0x44), 0xc0000024);
    assert.equal(m.apcs.pending(m.main), 0);

    assert.equal(natives.NtAllocateReserveObject.handler([0x700, 0, 0]), 0);
    const reserve = m.memory.ptr(0x700);
    assert.equal(ex(reserve), 0);
    assert.equal(ex(reserve), 0xc00000f0, 'in use: STATUS_INVALID_PARAMETER_2');
    assert.equal(await natives.NtTestAlert.handler(), 0);
    assert.deepEqual(m.guest, [{ entry: 0x00406000, args: [4, 5, 6], thread: 'main' }]);
    assert.equal(ex(reserve), 0, 'free again once delivered');

    assert.equal(natives.NtAllocateReserveObject.handler([0x704, 0, 1]), 0);
    assert.equal(ex(m.memory.ptr(0x704)), 0xc0000024, 'an I/O completion reserve');
    assert.equal(natives.NtAllocateReserveObject.handler([0x708, 0, 7]), 0xc000000d);
    assert.equal(ex(0), 0, 'none: NtQueueApcThread');
    assert.deepEqual([argBytesOf(natives.NtQueueApcThreadEx),
        argBytesOf(natives.NtAllocateReserveObject)], [24, 12]);
});
