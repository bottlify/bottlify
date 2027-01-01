/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testRun } from '../../../system/byte-run.fixture.js';
import '../../../../scripts/guest-code/loaded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WAIT_IN_GUEST, createThreadingFunctions, listProcesses } from './threading.js';
import { compiledAt } from '../../../system/guest-code.js';
import { LOOKS_BESIDE } from './sync-guest.js';
import { COMPILED as SYNC_I386 } from './sync-guest.x86.js';
import { COMPILED as SYNC_LONG } from './sync-guest.x64.js';
import { loadedModules, serveCall } from './cross-process.js';
import { createNamedObjects, createRemoteNamedObjects } from './named-objects.js';
import { RunNames } from '../../../system/object-names.js';
import { createSyncObjects } from '../../kernel/internal/sync.js';
import { CLOSE_HANDLE, createFileFunctions } from './files.js';
import { createHandleTable, FIRST_HANDLE } from '../../kernel/internal/handles.js';
import { kernelLayerAnswers } from '../kernel.fixture.js';
import { NO_HEAP, guestOver, recordingGuest } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_HANDLE = 6;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_ALREADY_EXISTS = 183;

/**
 * A kernel stand-in with the same contract as the real one, so these tests are
 * about the translation between the guest's vocabulary and the kernel's, not
 * about scheduling.
 */
/** @param {ReturnType<typeof createHandleTable>} [handles] */
function fakeKernel(handles = createHandleTable()){
    const state = {
        created: /** @type {any[]} */ ([]),
        waits: /** @type {any[]} */ ([]),
        polls: /** @type {any[]} */ ([]),
        released: /** @type {any[]} */ ([]),
        exited: /** @type {any[]} */ ([]),
        blocked: /** @type {any[]} */ ([]),
        threadIds: /** @type {any[]} */ ([]),
        /** Threads a signal or a timeout released from a wait. */
        woken: /** @type {any[]} */ ([]),
        /** Every arm, in order: what due time and period the timer was given. */
        arms: /** @type {any[]} */ ([]),
        /** The armed timers the clock below fires. */
        timers: /** @type {any[]} */ ([]),
        /** Threads parked on a wait, with the deadline that ends it. */
        parked: /** @type {any[]} */ ([]),
        /** Set this to make the next wait block. */
        waitBlocks: false,
        /** Guest time, which a deadline is measured against. */
        now: 0,
    };

    /** @param {any} object @param {any} thread */
    const acquire = (object, thread)=>{
        if (object.kind === 'mutex')
        {
            const abandoned = object.abandoned === true;
            object.owner = thread;
            object.recursion = 1;
            object.abandoned = false;
            return abandoned ? 0x80 : 0;
        }
        // An auto-reset event and a synchronisation timer are reset by the
        // wait that takes them; a manual-reset one stays signalled.
        if ((object.kind === 'event' || object.kind === 'timer') && !object.manualReset)
        {
            object.signalled = false;
        }
        return 0;
    };

    /** @param {any} object */
    const signalled = object=>{
        if (object.kind === 'mutex')
        {
            return object.owner === null;
        }
        return object.kind === 'event' || object.kind === 'timer'
            ? object.signalled === true
            : false;
    };

    /** @param {any} thread @param {number} result */
    const wake = (thread, result)=>{
        thread.waitResult = result;
        const at = state.parked.findIndex(entry=>entry.thread === thread);
        if (at >= 0)
        {
            state.parked.splice(at, 1);
        }
        state.woken.push(thread);
    };

    /**
     * The clock setting an object signalled, releasing waiters the way the
     * real kernel does: everyone for a manual-reset object, one for an
     * auto-reset one, which then closes again.
     *
     * @param {any} object
     */
    const signal = object=>{
        object.signalled = true;
        if (object.manualReset)
        {
            for (const thread of object.waiters.splice(0))
            {
                wake(thread, 0);
            }
        }
        else
        {
            const thread = object.waiters.shift();
            if (thread)
            {
                object.signalled = false;
                wake(thread, 0);
            }
        }
    };

    const kernel = {
        ...kernelLayerAnswers,
        /** @param {any} thread @param {() => void} work */
        whenResumed: (thread, work)=>{
            thread.whenResumed = work;
        },
        state,
        /** @param {any} options */
        createThread(options){
            const thread = { id: state.created.length + 2, handle: 0, ...options };
            thread.handle = handles.open('thread', thread);
            state.created.push(thread);
            return thread;
        },
        /** @param {number} address @param {number} id */
        writeThreadId: (address, id)=>state.threadIds.push({ address, id }),
        /** @param {any} options */
        createMutex: options=>({
            kind: 'mutex', owner: null, recursion: 0, abandoned: false, waiters: [], ...options,
        }),
        /** @param {any} options */
        createEvent: options=>(
            { kind: 'event', signalled: false, manualReset: false, waiters: [], ...options }),
        /** @param {any} options */
        createSemaphore: options=>(
            { kind: 'semaphore', waiters: [], count: options.initial, ...options }),
        /** @param {any} object @param {number} count */
        releaseSemaphore(object, count){
            if (object.count + count > object.maximum)
            {
                throw new Error('Semaphore released past its maximum');
            }
            const previous = object.count;
            object.count += count;
            return previous;
        },
        /** @param {any} options */
        createTimer: options=>(
            { kind: 'timer', signalled: false, manualReset: false, waiters: [], ...options }),
        /**
         * Registers a timer with the fake clock. The clock is what makes the
         * signal a property of the object: it fires whether or not a thread
         * was already parked, and a positive period re-arms it.
         *
         * @param {any} timer @param {number} due @param {number} period
         * @param {((at: number) => void) | null} [fired]
         */
        armTimer(timer, due, period, fired = null){
            const at = state.timers.findIndex(entry=>entry.timer === timer);
            if (at >= 0)
            {
                state.timers.splice(at, 1);
            }
            timer.signalled = false;
            timer.due = due;
            timer.period = period;
            timer.fired = fired;
            state.timers.push({ timer, due, period });
            state.arms.push({ timer, due, period });
        },
        /** @param {any} timer */
        cancelTimer(timer){
            const at = state.timers.findIndex(entry=>entry.timer === timer);
            if (at >= 0)
            {
                state.timers.splice(at, 1);
            }
            timer.due = null;
            timer.period = 0;
        },
        /** The guest's clock reaching a moment, and everything it releases. */
        /** @param {number} milliseconds */
        advance(milliseconds){
            state.now += milliseconds;
            for (const armed of [...state.timers])
            {
                if (armed.due > state.now)
                {
                    continue;
                }
                if (armed.period > 0)
                {
                    const missed = Math.floor((state.now - armed.due) / armed.period) + 1;
                    armed.due += missed * armed.period;
                }
                else
                {
                    state.timers.splice(state.timers.indexOf(armed), 1);
                }
                signal(armed.timer);
            }
            for (const entry of [...state.parked])
            {
                if (entry.timed && entry.timed.deadline <= state.now)
                {
                    const at = entry.object.waiters.indexOf(entry.thread);
                    if (at >= 0)
                    {
                        entry.object.waiters.splice(at, 1);
                    }
                    wake(entry.thread, entry.timed.result);
                }
            }
        },
        /** @param {any} object @param {any} thread @param {any} [timed] */
        wait(object, thread, timed){
            state.waits.push({ object, thread, timed });
            if (object.kind === 'mutex' && object.owner === thread)
            {
                object.recursion++;
                return 0;
            }
            if (signalled(object))
            {
                return acquire(object, thread);
            }
            // A thread is itself waitable and has no queue until someone
            // waits on it; the kernel's own thread record carries one.
            if (!object.waiters)
            {
                object.waiters = [];
            }
            object.waiters.push(thread);
            state.parked.push({ thread, object, timed });
            return null;
        },
        /** @param {any} object @param {any} thread */
        poll(object, thread){
            state.polls.push({ object, thread });
            return signalled(object) ? acquire(object, thread) : null;
        },
        timeNow: ()=>state.now,
        // As last credited: behind, and no deadline is counted from it.
        clock: { virtualTime: ()=>state.now - 3, wallClock: ()=>state.now },
        /** @param {any} object @param {any} thread */
        releaseMutex(object, thread){
            state.released.push({ object, thread });
            return true;
        },
        /** @param {any} event */
        setEvent: event=>signal(event),
        /** @param {any} event */
        resetEvent: event=>{
            event.signalled = false;
        },
        /** @param {any} thread @param {number} code */
        exitThread: (thread, code)=>state.exited.push({ thread, code }),
        /** @param {any} thread @param {string} reason @param {any} [timed] */
        block: (thread, reason, timed)=>state.blocked.push(
            timed === undefined ? { thread, reason } : { thread, reason, timed }),
        handles,
    };
    return kernel;
}

/** Stands in for the bridge's parked token: identity is all that matters. */
const PARKED = Object.freeze({ parked: true });

/**
 * A little-endian dword a handler wrote into guest memory.
 *
 * @param {Map<number, Uint8Array>} written
 * @param {number} address
 * @returns {number}
 */
function writtenU32(written, address){
    const bytes = written.get(address);
    assert.ok(bytes, `nothing was written at 0x${address.toString(16)}`);
    return new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
}

/**
 * @param {Record<number, string>} [names] What each name pointer spells, for the
 *   tests that are about the Win32 object namespace. Every other test passes
 *   nothing and every pointer reads as the empty name, which is no name at all.
 * @param {Partial<import('./threading.js').ThreadingHost>} [extra]  more of the host
 * @param {ReturnType<typeof createHandleTable>} [handles]  the kernel's table: a
 *   handle's number, rights and flags are its contract
 */
function setup(names, extra = {}, handles = createHandleTable()){
    const kernel = fakeKernel(handles);
    /** @type {any} */
    const current = { name: 'caller' };
    /** @type {any[]} */
    const parked = [];
    // What a handler wrote, by address, so a test can read an out-parameter;
    // every name the test hands reads as its text, any other as the empty one.
    const { guest, written, use } = recordingGuest({ names: names ?? {},
        pointerSize: /** @type {any} */ (extra).pointerSize ?? 4 });
    /** @type {number[]} */
    const errors = [];
    /** @type {import('./threading.js').ThreadingHost} */
    const host = {
        kernel,
        guest,
        currentThread: ()=>current,
        park: thread=>{
            parked.push(thread ?? current);
            return PARKED;
        },
        /** @param {number} code */
        setLastError: code=>{
            errors.push(code);
        },
        /** @param {number} handle */
        handleType: handle=>kernel.handles.typeOf(handle),
        namedObjects: createNamedObjects(),
        close: handle=>files[CLOSE_HANDLE](handle),
        ...extra,
    };
    // The close every kind of handle goes through is files.js's, as in the
    // module, and its CloseHandle the one that answers.
    const files = createFileFunctions({
        guest,
        heap: NO_HEAP,
        files: /** @type {any} */ ({}),
        setLastError: code=>host.setLastError(code),
        writeConsole: ()=>{},
        handles: kernel.handles,
        namedObjects: host.namedObjects,
    });
    const fns = { ...createThreadingFunctions(host), CloseHandle: files.CloseHandle };
    return { kernel, fns, host, parked, current, written, errors, use };
}

test('CreateRemoteThread into a child is the child\'s CreateThread, the handle this one\'s',
    async()=>{
        // The thread runs where the child does, at an address in its memory;
        // the parent is handed a handle of its own naming the child's
        // thread, and its id.
        const { kernel, fns, host, current, written } = setup();
        /** @type {any[]} */
        const asked = [];
        host.askChild = (record, call)=>{
            asked.push({ record, call });
            return Promise.resolve({ result: 0x84, error: null,
                outs: [null, null, null, null, null, new Uint8Array([0x30, 0, 0, 0])] });
        };
        /** @type {any[]} */
        const errors = [];
        host.setLastErrorFor = (thread, code)=>errors.push([thread, code]);
        const child = { imagePath: 'C:\\App\\child.exe', threadId: 0x2c };
        const process = kernel.handles.open('process', child);
        Object.assign(kernel, { processes: { ...kernelLayerAnswers.processes, all: ()=>[child] } });

        const handle = await fns.CreateRemoteThread.handler(
            [process, 0, 0x10000, 0x7f0000, 37, 4, 0x405000]);
        assert.deepEqual(asked, [{ record: child, call: { call: 'CreateThread',
            args: [0, 0x10000, 0x7f0000, 37, 4, { out: 4 }] } }]);
        assert.equal(kernel.handles.typeOf(handle), 'process-thread');
        assert.deepEqual(kernel.handles.resolve(handle, 'process-thread'), {
            process: child, threadId: 0x30, handle: 0x84, exitCode: null, exited: null });
        assert.deepEqual([...written.get(0x405000) ?? []], [0x30, 0, 0, 0], 'and its id');
        assert.deepEqual(errors, [], 'no error where the child set none');
        void current;

        // OpenThread finds it by that id from now on.
        const again = fns.OpenThread.handler([0x1fffff, 0, 0x30]);
        assert.equal(kernel.handles.resolve(again, 'process-thread'),
            kernel.handles.resolve(handle, 'process-thread'));

        // A child no run can ask is refused.
        host.askChild = ()=>null;
        assert.equal(fns.CreateRemoteThread.handler([process, 0, 0, 0x7f0000, 0, 0, 0]), 0);
    });

test('CreateThread makes a thread and does not switch to it', ()=>{
    const { kernel, fns, parked } = setup();

    const handle = fns.CreateThread.handler([0, 0x10000, 0x401000, 0xdead, 0, 0]);

    assert.equal(kernel.state.created.length, 1);
    assert.equal(kernel.state.created[0].entry, 0x401000);
    assert.equal(kernel.state.created[0].parameter, 0xdead);
    assert.ok(handle > 0, 'the guest gets a handle back');
    assert.deepEqual(parked, [], 'the creating thread keeps running');
});

test('a process that has begun to end makes no thread: ERROR_ACCESS_DENIED', ()=>{
    // Wine's kernel32:loader (child phase 0): after NtTerminateProcess with
    // no handle, CreateThread fails with ERROR_ACCESS_DENIED.
    const { kernel, fns, host, errors } = setup();
    host.terminating = ()=>true;
    assert.equal(fns.CreateThread.handler([0, 0x10000, 0x401000, 0, 0, 0]), 0);
    assert.equal(errors.at(-1), 5);
    assert.equal(kernel.state.created.length, 0, 'nothing made');
});

test('CreateThread begins the thread where the libraries are told of it, its routine above', ()=>{
    const { kernel, fns, host } = setup();
    host.threadStart = ()=>0x9000;

    fns.CreateThread.handler([0, 0x10000, 0x401000, 0xdead, 0, 0]);

    assert.equal(kernel.state.created[0].entry, 0x9000);
    assert.equal(kernel.state.created[0].start, 0x401000, 'entered once they have been');
    assert.equal(kernel.state.created[0].parameter, 0xdead);

    host.threadStart = ()=>0;
    fns.CreateThread.handler([0, 0x10000, 0x402000, 0, 0, 0]);
    assert.equal(kernel.state.created[1].entry, 0x402000, 'nowhere to tell them: the routine');
    assert.equal(kernel.state.created[1].start, undefined);
});

test('CreateRemoteThread into this process is CreateThread, and into no process is refused', ()=>{
    // kernel32's process and thread tests: the stack of a remote thread of
    // our own process.
    const { kernel, fns, errors } = setup();
    const handle = fns.CreateRemoteThread.handler(
        [0xffffffff, 0, 0x10000, 0x401000, 0xdead, 0, 0x405000]);
    assert.ok(handle > 0);
    assert.equal(kernel.state.created[0].entry, 0x401000);
    assert.equal(kernel.state.created[0].parameter, 0xdead);
    assert.deepEqual(kernel.state.threadIds, [{ address: 0x405000, id: 2 }]);

    assert.ok(fns.CreateRemoteThreadEx.handler(
        [0xffffffff, 0, 0, 0x402000, 0, 0, 0x406000, 0x407000]) > 0);
    assert.equal(kernel.state.created[1].entry, 0x402000);
    assert.equal(kernel.state.threadIds.at(-1)?.address, 0x407000, 'the id after the list');

    assert.equal(fns.CreateRemoteThread.handler([0x1234, 0, 0, 0x401000, 0, 0, 0]), 0);
    assert.deepEqual(errors, [6], 'ERROR_INVALID_HANDLE for what is no process');
    assert.deepEqual([argBytesOf(fns.CreateRemoteThread), argBytesOf(fns.CreateRemoteThreadEx)],
        [28, 32]);
});

test('CreateThread gives the new thread its own environment block', ()=>{
    // FS points at it: a thread without one reads its id, its stack bounds
    // and its thread-local slots from linear address zero and up.
    const { kernel, fns, host } = setup();
    /** @type {any[]} */
    const given = [];
    host.threadBlock = (/** @type {any} */ thread)=>{
        given.push(thread);
        thread.tebAddress = 0x7ffd0000;
    };

    fns.CreateThread.handler([0, 0x10000, 0x401000, 0, 0, 0]);

    assert.equal(given.length, 1, 'asked once, for the thread just made');
    assert.equal(given[0], kernel.state.created[0]);
    assert.equal(kernel.state.created[0].tebAddress, 0x7ffd0000);
});

test('CreateThread fills in the thread id when asked, and not when not', ()=>{
    const { kernel, fns } = setup();

    fns.CreateThread.handler([0, 0, 0x401000, 0, 0, 0x405000]);
    assert.deepEqual(kernel.state.threadIds, [{ address: 0x405000, id: 2 }]);

    fns.CreateThread.handler([0, 0, 0x401000, 0, 0, 0]);
    assert.equal(kernel.state.threadIds.length, 1, 'a null pointer is not written through');
});

test('CreateThread hands the kernel the stack size as a commit, or as a reserve when flagged', ()=>{
    const STACK_SIZE_PARAM_IS_A_RESERVATION = 0x00010000;
    const { kernel, fns } = setup();

    fns.CreateThread.handler([0, 0x800000, 0x401000, 0, 0, 0]);
    assert.equal(kernel.state.created[0].stackSize, 0x800000);
    assert.equal(kernel.state.created[0].stackReserve, undefined);

    fns.CreateThread.handler([0, 0x40000, 0x401000, 0, STACK_SIZE_PARAM_IS_A_RESERVATION, 0]);
    assert.equal(kernel.state.created[1].stackReserve, 0x40000);
    assert.equal(kernel.state.created[1].stackSize, undefined);
});

test('CREATE_SUSPENDED makes the thread with one suspension, and no turn until resumed', ()=>{
    // Wine's thread test: a thread created suspended does not run, and the
    // first ResumeThread answers a previous count of one.
    const CREATE_SUSPENDED = 0x4;
    const { kernel, fns } = setup();
    /** @type {any[]} */
    const suspended = [];
    Object.assign(kernel, {
        suspendThread: (/** @type {any} */ thread)=>{
            suspended.push(thread);
            return 0;
        },
    });

    fns.CreateThread.handler([0, 0, 0x401000, 0, 0, 0]);
    assert.deepEqual(suspended, [], 'a thread created without it is left to run');
    fns.CreateThread.handler([0, 0, 0x401000, 0, CREATE_SUSPENDED, 0]);
    assert.deepEqual(suspended, [kernel.state.created[1]]);
});

test('a thread the kernel has no room for is a failed CreateThread, not a stopped machine', ()=>{
    const ERROR_NOT_ENOUGH_MEMORY = 8;
    const { kernel, fns, errors } = setup();
    kernel.createThread = ()=>null;

    assert.equal(fns.CreateThread.handler([0, 0, 0x401000, 0, 0, 0x405000]), 0);
    assert.deepEqual(errors, [ERROR_NOT_ENOUGH_MEMORY]);
    assert.deepEqual(kernel.state.threadIds, [], 'no id is written for a thread never made');
});

test('waiting on a child process is a wait on the event its exit sets', ()=>{
    // The child runs beside its parent, so its exit is an ordinary signal:
    // the parent joins that event's queue, and an exited child -- the event
    // set, for good -- answers every later wait at once.
    const { kernel, fns, parked, current } = setup();
    const exited = { kind: 'event', manualReset: true, signalled: false };
    const handle = kernel.handles.open('process', { imagePath: 'C:\\App\\child.exe', exited });

    assert.equal(fns.WaitForSingleObject.handler([handle, 0xffffffff]), PARKED);
    assert.deepEqual(parked, [current]);
    assert.deepEqual(kernel.state.waits.map((/** @type {any} */ one)=>one.object), [exited]);

    exited.signalled = true;
    assert.equal(fns.WaitForSingleObject.handler([handle, 0xffffffff]), 0);
    assert.equal(fns.WaitForSingleObject.handler([handle, 0]), 0, 'and stays signalled');
});

test('polling a child process says it is still running', ()=>{
    // A zero timeout is a question, not a wait. Parking on it would stop a
    // parent that was only checking whether its child had finished.
    const { kernel, fns, parked } = setup();
    const exited = { kind: 'event', manualReset: true, signalled: false };
    const handle = kernel.handles.open('process', { imagePath: 'C:\\App\\child.exe', exited });

    assert.equal(fns.WaitForSingleObject.handler([handle, 0]), 0x102);
    assert.deepEqual(parked, []);
    assert.deepEqual(kernel.state.blocked, []);
});

test('a wait that succeeds returns immediately', ()=>{
    const { kernel, fns, parked } = setup();
    const handle = fns.CreateEventA.handler([0, 1, 1, 0]);

    assert.equal(fns.WaitForSingleObject.handler([handle, 0xffffffff]), 0);
    assert.deepEqual(parked, [], 'nothing to wait for, so the thread runs on');
    assert.equal(kernel.state.waits.length, 1);
});

test('a wait that blocks parks the thread instead of returning', ()=>{
    const { kernel, fns, parked, current } = setup();
    kernel.state.waitBlocks = true;
    const handle = fns.CreateEventA.handler([0, 0, 0, 0]);

    const result = fns.WaitForSingleObject.handler([handle, 0xffffffff]);

    assert.deepEqual(parked, [current],
        'the thread stops where it stands; its result arrives on its next turn');
    assert.equal(result, PARKED,
        'what comes back is the token parking produced, not a stand-in value');
});

test('a bad handle is a return code, not a crash', ()=>{
    const { fns } = setup();
    assert.equal(fns.WaitForSingleObject.handler([0x9999, 0xffffffff]), 0xffffffff);
    assert.equal(fns.ReleaseMutex.handler([0x9999]), 0);
    assert.equal(fns.SetEvent.handler([0x9999]), 0);
    assert.equal(fns.CloseHandle.handler([0x9999]), 0);
});

test('a timed wait carries a deadline, and a zero one is a poll', ()=>{
    const { fns, kernel } = setup();
    const state = kernel.state;
    const handle = fns.CreateEventA.handler([0, 0, 0, 0]);
    state.now = 1000;

    state.waitBlocks = true;
    fns.WaitForSingleObject.handler([handle, 5000]);
    assert.deepEqual(state.waits.at(-1).timed, { deadline: 6000, result: 0x102 },
        'the deadline is guest time, not a duration: the scheduler compares, it does not count');

    // Zero asks whether the object is available now. A program checking must
    // not be stopped by the question, so an unavailable object answers at once
    // -- and is not queued on it either, which a zero-deadline wait would do.
    const waits = state.waits.length;
    assert.equal(fns.WaitForSingleObject.handler([handle, 0]), 0x102);
    assert.equal(state.waits.length, waits, 'a poll is not a wait');
    assert.equal(state.polls.length, 1);

    // INFINITE carries no deadline at all rather than one far away, so nothing
    // downstream has to know how far away is far enough.
    fns.WaitForSingleObject.handler([handle, 0xffffffff]);
    assert.equal(state.waits.at(-1).timed, undefined);
});

test('a mutex created with initial ownership is taken by its creator', ()=>{
    const { kernel, fns, current } = setup();

    const made = (/** @type {number} */ handle)=>kernel.handles.resolve(handle, 'mutex');
    assert.equal(made(fns.CreateMutexA.handler([0, 1, 0])).owner, current, 'the creator has it');
    assert.equal(made(fns.CreateMutexA.handler([0, 0, 0])).owner, null,
        'without initial ownership, nobody takes it');
});

test('ExitThread ends the thread and parks it', ()=>{
    const { kernel, fns, parked, current } = setup();

    const result = fns.ExitThread.handler([7]);

    assert.deepEqual(kernel.state.exited, [{ thread: current, code: 7 }]);
    assert.deepEqual(parked, [current], 'it must not run on after ending');
    assert.equal(result, PARKED, 'a call that does not return has no value to return');
});

test('ExitThread answers with the libraries\' detach when there is one to wait for', async()=>{
    const { fns, host, parked, current } = setup();
    /** @type {any[]} */
    const ended = [];
    host.endThread = (thread, code)=>{
        ended.push([thread, code]);
        return code === 7 ? Promise.resolve(0) : null;
    };

    assert.equal(await fns.ExitThread.handler([7]), 0, 'the detach\'s promise');
    assert.deepEqual(parked, [], 'not parked under a call still answering');
    assert.equal(fns.ExitThread.handler([8]), PARKED, 'ended at once: parked');
    assert.deepEqual(ended, [[current, 7], [current, 8]]);
});

test('a second create of a live name hands back the same object', ()=>{
    const NAME = 0x2000;
    const { kernel, fns, errors } = setup({ [NAME]: 'Warcraft III' });

    const first = fns.CreateMutexA.handler([0, 0, NAME]);
    assert.equal(errors.at(-1), ERROR_SUCCESS, 'nothing held the name yet');

    const second = fns.CreateMutexA.handler([0, 0, NAME]);
    assert.notEqual(second, first, 'a create always returns a handle of its own');
    assert.equal(errors.at(-1), ERROR_ALREADY_EXISTS,
        'the single-instance idiom reads exactly this');
    assert.equal(kernel.handles.resolve(second, 'mutex'), kernel.handles.resolve(first, 'mutex'),
        'both handles name the one mutex');
});

test('CreateMutexW reads the wide name and finds what CreateMutexA made', ()=>{
    const NAME = 0x2000;
    const { kernel, fns, errors } = setup({ [NAME]: 'Warcraft III' });

    const ansi = fns.CreateMutexA.handler([0, 0, NAME]);
    const wide = fns.CreateMutexW.handler([0, 0, NAME]);
    assert.equal(errors.at(-1), ERROR_ALREADY_EXISTS);
    assert.equal(kernel.handles.resolve(wide, 'mutex'), kernel.handles.resolve(ansi, 'mutex'));
    assert.equal(argBytesOf(fns.CreateMutexW), 12);
});

test('a named semaphore is found by a second create, and by OpenSemaphore', ()=>{
    const NAME = 0x2000;
    const { kernel, fns, errors } = setup({ [NAME]: 'Warcraft III' });

    const first = fns.CreateSemaphoreA.handler([0, 1, 4, NAME]);
    assert.notEqual(first, 0);
    assert.equal(errors.at(-1), ERROR_SUCCESS);

    const second = fns.CreateSemaphoreW.handler([0, 0, 0, NAME]);
    assert.equal(errors.at(-1), ERROR_ALREADY_EXISTS,
        'the bogus counts of the second create are ignored -- the name found the first');
    assert.equal(kernel.handles.resolve(second, 'semaphore'),
        kernel.handles.resolve(first, 'semaphore'));

    const opened = fns.OpenSemaphoreA.handler([0x1f0003, 0, NAME]);
    assert.equal(kernel.handles.resolve(opened, 'semaphore'),
        kernel.handles.resolve(first, 'semaphore'));
    assert.equal(argBytesOf(fns.OpenSemaphoreW), 12);
});

test('an unnamed CreateSemaphore still validates its counts', ()=>{
    const { fns, errors } = setup();
    assert.equal(fns.CreateSemaphoreA.handler([0, 0, 0, 0]), 0, 'a maximum of zero is refused');
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER, 'and says why');
    errors.length = 0;
    assert.equal(fns.CreateSemaphoreA.handler([0, 5, 4, 0]), 0, 'initial above maximum is refused');
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
    errors.length = 0;
    assert.equal(fns.CreateSemaphoreW.handler([0, -1, 4, 0]), 0, 'a negative initial is refused');
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
    assert.notEqual(fns.CreateSemaphoreA.handler([0, 1, 4, 0]), 0);
});

test('the Ex creators take their options as flags, and make the same objects', ()=>{
    const CREATE_EVENT_MANUAL_RESET = 0x1;
    const CREATE_EVENT_INITIAL_SET = 0x2;
    const CREATE_MUTEX_INITIAL_OWNER = 0x1;
    const ALL_ACCESS = 0x1f0003;
    const NAME = 0x2000;
    const { kernel, fns, errors, current } = setup({ [NAME]: 'Ready' });

    const event = fns.CreateEventExW.handler(
        [0, NAME, CREATE_EVENT_MANUAL_RESET | CREATE_EVENT_INITIAL_SET, ALL_ACCESS]);
    const made = kernel.handles.resolve(event, 'event');
    assert.equal(made.manualReset, true);
    assert.equal(made.signalled, true);
    assert.equal(kernel.handles.resolve(fns.CreateEventA.handler([0, 0, 0, NAME]), 'event'), made,
        'the name is the one CreateEvent uses');
    assert.equal(errors.at(-1), ERROR_ALREADY_EXISTS);
    assert.equal(kernel.handles.resolve(fns.CreateEventExA.handler([0, 0, 0, ALL_ACCESS]),
        'event').manualReset, false, 'no flags is an auto-reset event, not signalled');

    const mutex = kernel.handles.resolve(
        fns.CreateMutexExA.handler([0, 0, CREATE_MUTEX_INITIAL_OWNER, ALL_ACCESS]), 'mutex');
    assert.equal(mutex.owner, current, 'the caller has it');

    const semaphore = fns.CreateSemaphoreExW.handler([0, 1, 4, 0, 0, ALL_ACCESS]);
    assert.equal(kernel.handles.resolve(semaphore, 'semaphore').maximum, 4);
    assert.equal(fns.CreateSemaphoreExA.handler([0, 5, 4, 0, 0, ALL_ACCESS]), 0);
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);

    assert.deepEqual([fns.CreateEventExA, fns.CreateEventExW, fns.CreateMutexExA,
        fns.CreateMutexExW, fns.CreateSemaphoreExA, fns.CreateSemaphoreExW]
        .map(fn=>argBytesOf(fn)), [16, 16, 16, 16, 24, 24]);
});

test('ReleaseSemaphore says why it refuses, and writes the previous count only on success', ()=>{
    // Wine's kernel32 sync test_signalandwait's semaphore checks.
    const ERROR_TOO_MANY_POSTS = 298;
    const { fns, errors, written } = setup();
    const semaphore = fns.CreateSemaphoreExW.handler([0, 0, 1, 0, 0, 0x1f0003]);

    assert.equal(fns.ReleaseSemaphore.handler([semaphore, -1, 0x3000]), 0);
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
    assert.equal(fns.ReleaseSemaphore.handler([semaphore, 0, 0x3000]), 0);
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
    assert.equal(fns.ReleaseSemaphore.handler([0x999, 1, 0x3000]), 0);
    assert.equal(errors.at(-1), ERROR_INVALID_HANDLE);
    assert.equal(fns.ReleaseSemaphore.handler([semaphore, 2, 0x3000]), 0);
    assert.equal(errors.at(-1), ERROR_TOO_MANY_POSTS);
    assert.equal(written.has(0x3000), false, 'no refusal writes the previous count');

    assert.equal(fns.ReleaseSemaphore.handler([semaphore, 1, 0x3000]), 1);
    assert.deepEqual([...written.get(0x3000) ?? []], [0, 0, 0, 0]);
});

test('OpenSemaphoreA reports no such thing for a name nothing created', ()=>{
    const NAME = 0x2000;
    const { fns, errors } = setup({ [NAME]: 'Warcraft III' });
    assert.equal(fns.OpenSemaphoreA.handler([0x1f0003, 0, NAME]), 0);
    assert.equal(errors.at(-1), ERROR_FILE_NOT_FOUND);
});

test('a named waitable timer is found by a second create, and by OpenWaitableTimer', ()=>{
    const NAME = 0x2000;
    const { kernel, fns, errors } = setup({ [NAME]: 'Warcraft III' });

    const first = fns.CreateWaitableTimerW.handler([0, 1, NAME]);
    assert.notEqual(first, 0);
    const second = fns.CreateWaitableTimerA.handler([0, 0, NAME]);
    assert.equal(errors.at(-1), ERROR_ALREADY_EXISTS);
    assert.equal(kernel.handles.resolve(second, 'timer'), kernel.handles.resolve(first, 'timer'));

    const opened = fns.OpenWaitableTimerW.handler([0x1f0003, 0, NAME]);
    assert.equal(kernel.handles.resolve(opened, 'timer'), kernel.handles.resolve(first, 'timer'));
    assert.equal(argBytesOf(fns.OpenWaitableTimerA), 12);
});

test('OpenMutexW and OpenEventW read the wide name too', ()=>{
    const MUTEX_NAME = 0x2000;
    const EVENT_NAME = 0x2100;
    const { kernel, fns } = setup({ [MUTEX_NAME]: 'Warcraft III', [EVENT_NAME]: 'wc3-ready' });

    const mutex = fns.CreateMutexA.handler([0, 0, MUTEX_NAME]);
    assert.equal(kernel.handles.resolve(fns.OpenMutexW.handler([0x1f0001, 0, MUTEX_NAME]), 'mutex'),
        kernel.handles.resolve(mutex, 'mutex'));

    const event = fns.CreateEventA.handler([0, 0, 0, EVENT_NAME]);
    assert.equal(kernel.handles.resolve(fns.OpenEventW.handler([0x1f0003, 0, EVENT_NAME]), 'event'),
        kernel.handles.resolve(event, 'event'));
});

test('a name lives only as long as a handle to the object behind it', ()=>{
    const NAME = 0x2000;
    const { fns, errors } = setup({ [NAME]: 'Warcraft III' });

    // The idiom in full: probe for a first copy, close the probe, then create
    // the object for real. The second create must not be told its own probe
    // took the name, or the program exits believing it is the second copy.
    const probe = fns.CreateMutexA.handler([0, 0, NAME]);
    fns.CloseHandle.handler([probe]);
    fns.CreateMutexA.handler([0, 0, NAME]);

    assert.equal(errors.at(-1), ERROR_SUCCESS);
});

test('a mutex opened by name is granted what was asked: none refused, a wait needing SYNCHRONIZE',
    ()=>{
        // Wine's kernel32 sync.c test_mutex.
        const NAME = 0x2000;
        const { kernel, fns, errors } = setup({ [NAME]: 'WineTestMutex' });
        fns.CreateMutexA.handler([0, 0, NAME]);

        assert.equal(fns.OpenMutexA.handler([0, 0, NAME]), 0);
        assert.equal(errors.at(-1), ERROR_ACCESS_DENIED);
        const execute = fns.OpenMutexA.handler([0x20000000, 0, NAME]);
        assert.notEqual(execute, 0, 'GENERIC_EXECUTE');
        assert.equal(fns.WaitForSingleObject.handler([execute, 0xffffffff]), 0);
        const readWrite = fns.OpenMutexA.handler([0xc0000000, 0, NAME]);
        assert.notEqual(readWrite, 0, 'GENERIC_READ | GENERIC_WRITE');
        assert.equal(fns.WaitForSingleObject.handler([readWrite, 0xffffffff]), 0xffffffff);
        assert.equal(errors.at(-1), ERROR_ACCESS_DENIED);
        assert.equal(kernel.handles.access(readWrite), 0x20001);
    });

test('ReleaseMutex of a mutex not owned is ERROR_NOT_OWNER, of no mutex ERROR_INVALID_HANDLE',
    ()=>{
        // Wine's kernel32 sync.c test_mutex.
        const { kernel, fns, errors } = setup();
        const mutex = fns.CreateMutexA.handler([0, 0, 0]);
        Object.assign(kernel, { releaseMutex: ()=>false });
        assert.equal(fns.ReleaseMutex.handler([mutex]), 0);
        assert.equal(errors.at(-1), 288);
        assert.equal(fns.ReleaseMutex.handler([0x999]), 0);
        assert.equal(errors.at(-1), 6);
    });

test('an event opened without EVENT_MODIFY_STATE is neither set nor reset', ()=>{
    const NAME = 0x2000;
    const { fns, errors } = setup({ [NAME]: 'WineTestEvent' });
    fns.CreateEventA.handler([0, 1, 0, NAME]);
    const query = fns.OpenEventA.handler([0x00100001, 0, NAME]);
    assert.equal(fns.SetEvent.handler([query]), 0);
    assert.equal(fns.ResetEvent.handler([query]), 0);
    assert.deepEqual(errors.slice(-2), [ERROR_ACCESS_DENIED, ERROR_ACCESS_DENIED]);
    assert.equal(fns.SetEvent.handler([fns.OpenEventA.handler([0x00000002, 0, NAME])]), 1);
});

test('a name taken by one kind of object is not a match for another', ()=>{
    const NAME = 0x2000;
    const { kernel, fns, errors } = setup({ [NAME]: 'shared' });

    const mutex = fns.CreateMutexA.handler([0, 0, NAME]);

    assert.equal(fns.CreateEventA.handler([0, 0, 0, NAME]), 0,
        'the name is not the event\'s to take');
    assert.equal(errors.at(-1), ERROR_INVALID_HANDLE);
    assert.equal(fns.OpenEventA.handler([0x1f0003, 0, NAME]), 0,
        'nor is the mutex openable as an event');
    assert.equal(
        kernel.handles.resolve(fns.OpenMutexA.handler([0x1f0001, 0, NAME]), 'mutex'),
        kernel.handles.resolve(mutex, 'mutex'),
        'and the mutex keeps the name it holds',
    );
});

test('OpenEventA finds an event created by name', ()=>{
    const NAME = 0x2000;
    const { kernel, fns } = setup({ [NAME]: 'ready' });

    const created = fns.CreateEventA.handler([0, 1, 0, NAME]);
    const opened = fns.OpenEventA.handler([0x1f0003, 0, NAME]);

    assert.notEqual(opened, 0);
    assert.notEqual(opened, created, 'opening yields a second handle, not the first');
    assert.equal(
        kernel.handles.resolve(opened, 'event'),
        kernel.handles.resolve(created, 'event'),
        'both handles name one object, which is what makes the signal shared',
    );
});

test('OpenEventA reports no such thing for a name nothing created', ()=>{
    const NAME = 0x2000;
    const { fns, errors } = setup({ [NAME]: 'never-made' });

    assert.equal(fns.OpenEventA.handler([0x1f0003, 0, NAME]), 0);
    assert.equal(errors.at(-1), ERROR_FILE_NOT_FOUND,
        'a caller must tell this apart from a failure to open');
});

test('every function declares the stack it pops', ()=>{
    const { fns } = setup();
    // stdcall: the callee cleans up, so a wrong count corrupts the guest stack
    // silently. These are the documented signatures, in bytes.
    assert.equal(argBytesOf(fns.CreateThread), 24);
    assert.equal(argBytesOf(fns.WaitForSingleObject), 8);
    assert.equal(argBytesOf(fns.CreateMutexA), 12);
    assert.equal(argBytesOf(fns.CreateEventA), 16);
    assert.equal(argBytesOf(fns.ReleaseMutex), 4);
    assert.equal(argBytesOf(fns.ExitThread), 4);
    assert.equal(argBytesOf(fns.CloseHandle), 4);
    assert.equal(argBytesOf(fns.OpenEventA), 12);
    assert.equal(argBytesOf(fns.OpenMutexA), 12);
});

test('a Toolhelp snapshot holds this process and nothing after it', ()=>{
    const { use, fns, host, errors } = setup();
    host.processId = 0x2a4;
    host.imagePath = ()=>'C:\\App\\Setup.exe';
    const bytes = new Uint8Array(0x1000);
    use(bytes);
    bytes.set([296 & 0xff, 296 >> 8, 0, 0], 0x100);

    const snapshot = fns.CreateToolhelp32Snapshot.handler([0x2, 0]);
    assert.ok(snapshot > 0);
    assert.equal(fns.Process32First.handler([snapshot, 0x100]), 1);
    const entry = bytes.subarray(0x100);
    assert.ok(entry);
    const view = new DataView(entry.buffer, entry.byteOffset);
    assert.equal(view.getUint32(8, true), 0x2a4, 'th32ProcessID');
    assert.equal(view.getUint32(24, true), 0, 'th32ParentProcessID: nothing started it');
    assert.equal(new TextDecoder().decode(entry.subarray(36, 45)), 'Setup.exe', 'szExeFile');
    assert.equal(fns.Process32Next.handler([snapshot, 0x100]), 0);
    assert.equal(errors.at(-1), 18, 'ERROR_NO_MORE_FILES');

    bytes.set([100, 0, 0, 0], 0x100);
    assert.equal(fns.Process32First.handler([snapshot, 0x100]), 0, 'too small an entry');
    assert.equal(errors.at(-1), 122, 'ERROR_INSUFFICIENT_BUFFER');
    assert.equal(fns.CloseHandle.handler([snapshot]), 1);
    assert.equal(fns.Process32First.handler([snapshot, 0x100]), 0, 'closed');
    assert.equal(argBytesOf(fns.CreateToolhelp32Snapshot), 8);
    assert.equal(argBytesOf(fns.Process32First), 8);
    assert.equal(argBytesOf(fns.Process32Next), 8);
});

test('a 64-bit process\'s Toolhelp entries are laid out with eight-byte pointers', ()=>{
    // PROCESSENTRY32: th32DefaultHeapID is a ULONG_PTR, moving what follows
    // by four; MODULEENTRY32: modBaseAddr and hModule are pointers.
    const bytes = new Uint8Array(0x1000);
    const { fns, host } = setup(undefined, { guest: guestOver(bytes, 8), pointerSize: 8 });
    host.processId = 0x2a4;
    host.imagePath = ()=>'C:\\App\\Setup.exe';
    host.modules = ()=>[{ name: 'Setup.exe', base: 0x140000000, size: 0x3d000,
        path: 'C:\\App\\Setup.exe' }];
    const memory = new DataView(bytes.buffer);
    const text = (/** @type {number} */ at)=>new TextDecoder().decode(
        bytes.subarray(at, bytes.indexOf(0, at)));
    memory.setUint32(0x100, 304, true);
    assert.equal(fns.Process32First.handler([fns.CreateToolhelp32Snapshot.handler([0x2, 0]),
        0x100]), 1);
    assert.equal(memory.getUint32(0x108, true), 0x2a4, 'th32ProcessID');
    assert.equal(memory.getUint32(0x11c, true), 1, 'cntThreads at 28');
    assert.equal(text(0x100 + 44), 'Setup.exe', 'szExeFile at 44');
    memory.setUint32(0x400, 568, true);
    assert.equal(fns.Module32First.handler([fns.CreateToolhelp32Snapshot.handler([0x8, 0]),
        0x400]), 1);
    assert.equal(memory.getBigUint64(0x400 + 24, true), 0x140000000n, 'modBaseAddr at 24');
    assert.equal(memory.getUint32(0x400 + 32, true), 0x3d000, 'modBaseSize at 32');
    assert.equal(memory.getBigUint64(0x400 + 40, true), 0x140000000n, 'hModule at 40');
    assert.equal(text(0x400 + 48), 'Setup.exe', 'szModule at 48');
    assert.equal(text(0x400 + 48 + 256), 'C:\\App\\Setup.exe', 'szExePath');
});

test('a child\'s snapshot names the process that started it as its parent', ()=>{
    const { use, fns, host } = setup();
    Object.assign(host, { processId: 0x2a8, parentProcessId: 0x2a4 });
    const bytes = new Uint8Array(0x1000);
    use(bytes);
    bytes.set([296 & 0xff, 296 >> 8, 0, 0], 0x100);
    fns.Process32First.handler([fns.CreateToolhelp32Snapshot.handler([0x2, 0]), 0x100]);
    const entry = /** @type {Uint8Array} */ (bytes.subarray(0x100));
    assert.equal(new DataView(entry.buffer, entry.byteOffset).getUint32(24, true), 0x2a4);
});

test('K32EnumProcesses lists this process, as many ids as fit, and the bytes written', ()=>{
    const { fns, host, written, errors } = setup();
    host.processId = 0x2a4;
    assert.equal(argBytesOf(fns.K32EnumProcesses), 12);
    assert.equal(fns.K32EnumProcesses.handler([0x100, 16, 0x200]), 1);
    assert.deepEqual([...written.get(0x100) ?? []], [0xa4, 0x02, 0, 0]);
    assert.deepEqual([...written.get(0x200) ?? []], [4, 0, 0, 0], 'lpcbNeeded');
    assert.equal(fns.K32EnumProcesses.handler([0x100, 2, 0x200]), 1, 'no room for one id');
    assert.deepEqual([...written.get(0x200) ?? []], [0, 0, 0, 0]);
    assert.equal(fns.K32EnumProcesses.handler([0x100, 16, 0]), 0);
    assert.equal(errors.at(-1), 87, 'ERROR_INVALID_PARAMETER');
});

test('a snapshot names the image in the ANSI page', ()=>{
    // The euro sign is 0x80 there, the trade mark 0x99 and an em dash 0x97,
    // as the ANSI calls read those bytes; an image named with them is named
    // with them in the entry too.
    const { use, fns, host } = setup();
    host.imagePath = ()=>'C:\\App\\\u20ac\u2122\u2014\u00e9.exe';
    const bytes = new Uint8Array(0x1000);
    use(bytes);
    bytes.set([296 & 0xff, 296 >> 8, 0, 0], 0x100);

    const snapshot = fns.CreateToolhelp32Snapshot.handler([0x2, 0]);
    assert.equal(fns.Process32First.handler([snapshot, 0x100]), 1);
    const entry = /** @type {Uint8Array} */ (bytes.subarray(0x100));
    assert.deepEqual([...entry.subarray(36, 45)],
        [0x80, 0x99, 0x97, 0xe9, 0x2e, 0x65, 0x78, 0x65, 0]);
});

test('a snapshot of a child\'s modules is the child\'s own list, under its id', async()=>{
    // Wine's toolhelp.c test_module, of the process it started.
    const { kernel, use, fns, host, errors } = setup();
    host.processId = 0x2a4;
    host.modules = ()=>[{ name: 'Game.exe', base: 0x500000, size: 0x1000 }];
    host.setLastErrorFor = (_, code)=>errors.push(code);
    host.askChild = (_, call)=>Promise.resolve(serveCall(call, {
        table: {}, allocate: ()=>0, free: ()=>{}, guest: host.guest,
        modules: ()=>loadedModules([
            { name: 'child.exe', base: 0x400000, size: 0x2000, path: 'C:\\App\\child.exe' },
            { name: 'KERNEL32.dll', base: 0x7c800000, size: 0x10000 }]) }));
    const record = { id: 0x2b0, threadId: 0x2c, imagePath: 'C:\\App\\child.exe', completed: false };
    Object.assign(kernel, { processes: { ...kernelLayerAnswers.processes, all: ()=>[record] } });
    const bytes = new Uint8Array(0x1000);
    const view = new DataView(bytes.buffer);
    use(bytes);
    const names = (/** @type {number} */ snapshot)=>{
        view.setUint32(0x100, 548, true);
        const found = [];
        for (let more = fns.Module32First.handler([snapshot, 0x100]); more !== 0;
            more = fns.Module32Next.handler([snapshot, 0x100]))
        {
            found.push([view.getUint32(0x108, true), view.getUint32(0x114, true),
                new TextDecoder().decode(bytes.subarray(0x120, bytes.indexOf(0, 0x120)))]);
        }
        return found;
    };
    assert.deepEqual(names(await fns.CreateToolhelp32Snapshot.handler([0x8, 0x2b0])),
        [[0x2b0, 0x400000, 'child.exe'], [0x2b0, 0x7c800000, 'KERNEL32.dll']]);
    assert.deepEqual(names(await fns.CreateToolhelp32Snapshot.handler([0x8, 0x2a4])),
        [[0x2a4, 0x500000, 'Game.exe']], 'its own, by its id as by zero');
    assert.equal(await fns.CreateToolhelp32Snapshot.handler([0x8, 0x999]), 0xffffffff);
    assert.equal(errors.at(-1), 87, 'no such process: ERROR_INVALID_PARAMETER');
    host.askChild = ()=>null;
    assert.equal(await fns.CreateToolhelp32Snapshot.handler([0x8, 0x2b0]), 0xffffffff);
    assert.equal(errors.at(-1), 5, 'one that cannot be asked: ERROR_ACCESS_DENIED');
});

test('a snapshot taken with its modules lists them in either width, the image first', ()=>{
    // What a crash reporter and a debugging library walk to name the
    // modules of the process: MODULEENTRY32 is 548 bytes, the wide one
    // 1064, the id always one, the base both the address and the handle.
    const { use, fns, host, errors } = setup();
    host.processId = 0x2a4;
    host.modules = ()=>[
        { name: 'Game.exe', base: 0x400000, size: 0x3d000, path: 'C:\\Games\\Title\\Game.exe' },
        { name: 'KERNEL32.dll', base: 0x7c800000, size: 0x10000 },
    ];
    const bytes = new Uint8Array(0x1000);
    const memory = new DataView(bytes.buffer);
    use(bytes);
    memory.setUint32(0x100, 548, true);
    memory.setUint32(0x400, 1064, true);
    const ansi = (/** @type {Uint8Array} */ entry, /** @type {number} */ at)=>
        new TextDecoder().decode(entry.subarray(at, entry.indexOf(0, at)));

    const snapshot = fns.CreateToolhelp32Snapshot.handler([0x8, 0]);
    assert.equal(fns.Module32First.handler([snapshot, 0x100]), 1);
    let entry = /** @type {Uint8Array} */ (bytes.subarray(0x100));
    let view = new DataView(entry.buffer, entry.byteOffset);
    assert.deepEqual([0, 4, 8, 20, 24, 28].map(at=>view.getUint32(at, true)),
        [548, 1, 0x2a4, 0x400000, 0x3d000, 0x400000]);
    assert.equal(ansi(entry, 32), 'Game.exe', 'szModule');
    assert.equal(ansi(entry, 288), 'C:\\Games\\Title\\Game.exe', 'szExePath');

    assert.equal(fns.Module32Next.handler([snapshot, 0x100]), 1);
    entry = /** @type {Uint8Array} */ (bytes.subarray(0x100));
    assert.equal(ansi(entry, 32), 'KERNEL32.dll');
    assert.equal(ansi(entry, 288), 'C:\\WINDOWS\\system32\\KERNEL32.dll',
        'a module of the system is where the system keeps it');
    assert.equal(fns.Module32Next.handler([snapshot, 0x100]), 0);
    assert.equal(errors.at(-1), 18, 'ERROR_NO_MORE_FILES');

    assert.equal(fns.Module32FirstW.handler([snapshot, 0x400]), 1);
    entry = /** @type {Uint8Array} */ (bytes.subarray(0x400));
    view = new DataView(entry.buffer, entry.byteOffset);
    assert.equal(view.getUint32(0, true), 1064);
    const wide = (/** @type {number} */ at, /** @type {number} */ length)=>String.fromCharCode(
        ...Array.from({ length }, (_, i)=>view.getUint16(at + i * 2, true)));
    assert.equal(wide(32, 9), 'Game.exe\0');
    assert.equal(wide(544, 24), 'C:\\Games\\Title\\Game.exe\0');
    assert.equal(fns.Module32NextW.handler([snapshot, 0x400]), 1);

    memory.setUint32(0x100, 296, true);
    assert.equal(fns.Module32First.handler([snapshot, 0x100]), 0, 'too small an entry');
    assert.equal(errors.at(-1), 122, 'ERROR_INSUFFICIENT_BUFFER');
    memory.setUint32(0x100, 548, true);
    const processes = fns.CreateToolhelp32Snapshot.handler([0x2, 0]);
    assert.equal(fns.Module32First.handler([processes, 0x100]), 0, 'taken without modules');
    assert.equal(errors.at(-1), 18);
    assert.deepEqual([fns.Module32First, fns.Module32Next, fns.Module32FirstW,
        fns.Module32NextW].map(fn=>argBytesOf(fn)), [8, 8, 8, 8]);
});

test('no heap is listed in a snapshot, and one that asked for heaps says so', ()=>{
    const { fns, host, errors } = setup();
    /** @type {string[]} */
    const said = [];
    host.divergence = api=>said.push(api);
    const heaps = fns.CreateToolhelp32Snapshot.handler([0x1, 0]);
    assert.equal(fns.Heap32ListFirst.handler([heaps, 0x100]), 0);
    assert.equal(errors.at(-1), 18, 'ERROR_NO_MORE_FILES');
    assert.deepEqual(said, ['Heap32ListFirst']);
    assert.equal(fns.Heap32ListNext.handler([heaps, 0x100]), 0);
    assert.equal(fns.Heap32First.handler(), 0);
    assert.equal(fns.Heap32Next.handler(), 0);
    assert.equal(errors.at(-1), 18);
    assert.equal(fns.Heap32ListFirst.handler([0x9999, 0x100]), 0, 'not a snapshot');
    assert.equal(errors.at(-1), 6, 'ERROR_INVALID_HANDLE');
    assert.deepEqual([fns.Heap32ListFirst, fns.Heap32ListNext, fns.Heap32First,
        fns.Heap32Next].map(fn=>argBytesOf(fn)), [8, 8, 12, 4]);
});

test('PulseEvent releases whom it can and leaves the event unsignalled', ()=>{
    // synch.c's test_event: every waiter of a manual-reset event, one of an
    // auto-reset one, and with nobody waiting the event as it was found.
    const { fns, kernel } = setup();
    const state = kernel.state;
    const manual = fns.CreateEventA.handler([0, 1, 0, 0]);
    const automatic = fns.CreateEventA.handler([0, 0, 0, 0]);
    assert.equal(argBytesOf(fns.PulseEvent), 4);

    assert.equal(fns.PulseEvent.handler([manual]), 1);
    assert.equal(fns.WaitForSingleObject.handler([manual, 0]), 0x102, 'WAIT_TIMEOUT: still unset');

    const woken = ()=>state.woken.map(thread=>thread.name);
    const manualObject = kernel.handles.resolve(manual, 'event');
    kernel.wait(manualObject, { name: 'first' });
    kernel.wait(manualObject, { name: 'second' });
    assert.equal(fns.PulseEvent.handler([manual]), 1);
    assert.deepEqual(woken(), ['first', 'second'], 'every waiter');
    assert.equal(manualObject.signalled, false, 'and unsignalled after');

    const automaticObject = kernel.handles.resolve(automatic, 'event');
    kernel.wait(automaticObject, { name: 'third' });
    kernel.wait(automaticObject, { name: 'fourth' });
    assert.equal(fns.PulseEvent.handler([automatic]), 1);
    assert.deepEqual(woken(), ['first', 'second', 'third'], 'one waiter');
    assert.equal(automaticObject.signalled, false);
    assert.equal(fns.PulseEvent.handler([0x9999]), 0, 'not an event');
});

test('arming a timer with a waiter already parked releases it at the due time', ()=>{
    // The deadlock in one line: thread B waits before thread A arms. The
    // signal is a property of the object and the clock, so the arm is what
    // schedules the wake -- the wait that arrived first is not a lost one.
    const { use, fns, kernel, current } = setup();
    const bytes = new Uint8Array(0x100);
    use(bytes);
    kernel.state.now = 1000;
    const timer = fns.CreateWaitableTimerA.handler([0, 1, 0]);
    assert.equal(kernel.handles.typeOf(timer), 'timer');
    const object = kernel.handles.resolve(timer, 'timer');

    assert.equal(fns.WaitForSingleObject.handler([timer, 0xffffffff]), PARKED,
        'nothing has armed it yet, so the waiter parks on the timer itself');
    assert.equal(object.waiters.length, 1);

    // -160000 in hundreds of nanoseconds: 16 ms from now, one-shot.
    new DataView(bytes.buffer).setBigInt64(0x10, -160000n, true);
    assert.equal(fns.SetWaitableTimer.handler([timer, 0x10, 0, 0, 0, 0]), 1);
    assert.deepEqual(kernel.state.arms.at(-1), { timer: object, due: 1016, period: 0 },
        'the due time lands on the same clock the scheduler already keeps');

    kernel.advance(16);
    assert.equal(current.waitResult, 0, 'released with WAIT_OBJECT_0 at the due time');
    assert.equal(object.signalled, true, 'a manual-reset timer stays signalled');
    assert.equal(object.waiters.length, 0);
});

test('a wait on an armed timer parks until it is due, then consumes it', ()=>{
    const { use, fns, kernel, current } = setup();
    const bytes = new Uint8Array(0x100);
    use(bytes);
    kernel.state.now = 1000;
    const timer = fns.CreateWaitableTimerA.handler([0, 0, 0]);
    const object = kernel.handles.resolve(timer, 'timer');
    new DataView(bytes.buffer).setBigInt64(0x10, -160000n, true);
    assert.equal(fns.SetWaitableTimer.handler([timer, 0x10, 0, 0, 0, 0]), 1);

    assert.equal(fns.WaitForSingleObject.handler([timer, 0xffffffff]), PARKED,
        'not due yet, so the thread parks');
    assert.deepEqual(kernel.state.waits.at(-1), { object, thread: current, timed: undefined },
        'on the object, with no deadline of its own: the clock owns the due time');
    kernel.advance(16);
    assert.equal(current.waitResult, 0, 'the clock signals the object and releases the wait');
    assert.equal(object.signalled, false,
        'a synchronisation timer is reset by the wait that takes it');
    assert.equal(kernel.state.timers.length, 0, 'a one-shot timer is disarmed once it has fired');

    assert.equal(argBytesOf(fns.CreateWaitableTimerA), 12);
    assert.equal(argBytesOf(fns.SetWaitableTimer), 24, 'six stdcall arguments, or the stack leaks');
    assert.equal(argBytesOf(fns.CancelWaitableTimer), 4);
});

test('a periodic timer signals again a period on, with no thread present between', ()=>{
    const { use, fns, kernel, current } = setup();
    const bytes = new Uint8Array(0x100);
    use(bytes);
    kernel.state.now = 1000;
    const timer = fns.CreateWaitableTimerA.handler([0, 0, 0]);
    new DataView(bytes.buffer).setBigInt64(0x10, -10000n, true);
    assert.equal(fns.SetWaitableTimer.handler([timer, 0x10, 20, 0, 0, 0]), 1);

    assert.equal(fns.WaitForSingleObject.handler([timer, 0xffffffff]), PARKED);
    kernel.advance(1);
    assert.equal(current.waitResult, 0, 'the first period');
    current.waitResult = null;

    assert.equal(fns.WaitForSingleObject.handler([timer, 0xffffffff]), PARKED,
        'the second wait does not see a signal left over from the first');
    kernel.advance(20);
    assert.equal(current.waitResult, 0, 'and the next period releases it, one period later');
    assert.equal(kernel.state.timers.length, 1, 'still armed for the period after');
});

test('cancelling a timer leaves a parked waiter parked, and its own timeout still ends it', ()=>{
    const { use, fns, kernel, current, errors } = setup();
    const bytes = new Uint8Array(0x100);
    use(bytes);
    kernel.state.now = 1000;
    const timer = fns.CreateWaitableTimerA.handler([0, 0, 0]);
    const object = kernel.handles.resolve(timer, 'timer');
    new DataView(bytes.buffer).setBigInt64(0x10, -160000n, true);
    fns.SetWaitableTimer.handler([timer, 0x10, 0, 0, 0, 0]);

    assert.equal(fns.WaitForSingleObject.handler([timer, 5]), PARKED);
    assert.deepEqual(kernel.state.waits.at(-1).timed, { deadline: 1005, result: 0x102 },
        'a wait shorter than the due time times out on its own clock');
    assert.equal(fns.CancelWaitableTimer.handler([timer]), 1);
    assert.equal(kernel.state.timers.length, 0, 'disarmed');
    assert.equal(object.signalled, false, 'and it did not signal');
    kernel.advance(5);
    assert.equal(current.waitResult, 0x102, 'the wait times out exactly as it would have');

    assert.equal(fns.SetWaitableTimer.handler([0x999, 0x10, 0, 0, 0, 0]), 0, 'a stranger fails');
    assert.equal(errors.at(-1), 6, 'ERROR_INVALID_HANDLE');
});

test('CancelWaitableTimer un-arms without signalling a parked waiter', ()=>{
    const { use, fns, kernel, current } = setup();
    const bytes = new Uint8Array(0x100);
    use(bytes);
    kernel.state.now = 1000;
    const timer = fns.CreateWaitableTimerA.handler([0, 0, 0]);
    const object = kernel.handles.resolve(timer, 'timer');
    new DataView(bytes.buffer).setBigInt64(0x10, -160000n, true);
    fns.SetWaitableTimer.handler([timer, 0x10, 0, 0, 0, 0]);

    assert.equal(fns.WaitForSingleObject.handler([timer, 0xffffffff]), PARKED);
    assert.equal(fns.CancelWaitableTimer.handler([timer]), 1);
    kernel.advance(1000);
    assert.equal(current.waitResult, undefined, 'nothing released it');
    assert.equal(object.waiters.length, 1, 'it is still parked on the object');
});

test('DuplicateHandle accepts the pseudo-handles wherever a handle is taken', ()=>{
    const { fns, kernel, written } = setup();

    // DuplicateHandle(GetCurrentProcess(), GetCurrentThread(), GetCurrentProcess(), ...)
    assert.equal(
        fns.DuplicateHandle.handler([0xffffffff, 0xfffffffe, 0xffffffff, 0x300, 0, 0, 0]), 1);
    const thread = writtenU32(written, 0x300);
    assert.equal(kernel.handles.typeOf(thread), 'thread', 'a real handle to the current thread');
    assert.equal(kernel.handles.resolve(thread).name, 'caller', 'which is this thread');

    // The current process pseudo-handle names a process object.
    assert.equal(
        fns.DuplicateHandle.handler([0xffffffff, 0xffffffff, 0xffffffff, 0x304, 0, 0, 0]), 1);
    const process = writtenU32(written, 0x304);
    assert.equal(kernel.handles.typeOf(process), 'process');
    assert.equal(kernel.handles.resolve(process, 'process').current, true);

    // A duplicate may close the source, but a pseudo-handle cannot be closed.
    assert.equal(
        fns.DuplicateHandle.handler([0xffffffff, 0xfffffffe, 0xffffffff, 0x308, 0, 0, 1]), 1);
    assert.ok(writtenU32(written, 0x308) > 0);
});

test('DuplicateHandle of the console\'s own handle is that handle', ()=>{
    // Wine's process.c test_DuplicateHandle: CONIN$ duplicated with
    // DUPLICATE_CLOSE_SOURCE; Windows 7 hands a console handle back as is.
    const { fns, written } = setup();
    for (const [at, handle] of [[0x300, 1], [0x304, 2], [0x308, 3]])
    {
        assert.equal(fns.DuplicateHandle.handler([0xffffffff, handle, 0xffffffff, at, 0, 0, 3]), 1);
        assert.equal(writtenU32(written, at), handle);
    }
});

test('DuplicateHandle that closes its source takes the source\'s number, unless it is protected',
    ()=>{
        // Wine's process.c test_DuplicateHandle: the duplicate is f again.
        const { fns, kernel, written } = setup();
        const event = kernel.handles.open('event', { kind: 'event', signalled: false });
        assert.equal(fns.DuplicateHandle.handler(
            [0xffffffff, event, 0xffffffff, 0x300, 0, 1, 3]), 1);
        assert.equal(writtenU32(written, 0x300), event, 'the same number');
        assert.equal(kernel.handles.typeOf(event), 'event');
        const flags = 0x310;
        assert.equal(fns.GetHandleInformation.handler([event, flags]), 1);
        assert.equal(writtenU32(written, flags), 1, 'HANDLE_FLAG_INHERIT, as asked');

        assert.equal(fns.SetHandleInformation.handler([event, 2, 2]), 1);
        assert.equal(fns.DuplicateHandle.handler(
            [0xffffffff, event, 0xffffffff, 0x304, 0, 1, 3]), 1);
        assert.notEqual(writtenU32(written, 0x304), event, 'protected from close: both stay');
        assert.equal(kernel.handles.typeOf(event), 'event');
    });

test('DuplicateHandle puts a duplicate into another process of the run, and takes one out', ()=>{
    // A server hands its client the event it signals: the duplicate is in
    // the client's table, under the client's number.
    const { fns, kernel, written, host } = setup();
    const other = setup();
    const client = other.kernel;
    // The client's own table and its NtClose, as the module hands them over
    // (win32/module.js).
    const tables = new Map([[0x2008, { ...client.handles, close: other.host.close }]]);
    host.processTable = id=>tables.get(id) ?? null;
    const record = { id: 0x2008 };
    const process = kernel.handles.open('process', record);
    const event = fns.CreateEventA.handler([0, 1, 0, 0]);
    assert.equal(fns.DuplicateHandle.handler([0xffffffff, event, process, 0x300, 0, 1, 0]), 1);
    const theirs = writtenU32(written, 0x300);
    assert.equal(client.handles.resolve(theirs, 'event'), kernel.handles.resolve(event, 'event'),
        'the same event, in the client\'s table');
    assert.equal(client.handles.flags(theirs), 1, 'inheritable there, as asked');

    // A source protected from close there stays, as one here does.
    client.handles.setFlags(theirs, 2, 2);
    assert.equal(fns.DuplicateHandle.handler([process, theirs, 0xffffffff, 0x308, 0, 0, 1]), 1);
    assert.equal(client.handles.typeOf(theirs), 'event', 'protected from close');
    client.handles.setFlags(theirs, 2, 0);

    // And back: the client's handle, taken into this process and closed there.
    assert.equal(fns.DuplicateHandle.handler([process, theirs, 0xffffffff, 0x304, 0, 0, 1]), 1);
    const ours = writtenU32(written, 0x304);
    assert.equal(kernel.handles.resolve(ours, 'event'), kernel.handles.resolve(event, 'event'));
    assert.equal(kernel.handles.flags(ours), 0);
    assert.equal(client.handles.typeOf(theirs), null, 'DUPLICATE_CLOSE_SOURCE closed it there');
});

test('a wait on a pseudo-handle is a wait on the running object, which is not signalled', ()=>{
    const { fns, kernel, current, written } = setup();

    // WaitForSingleObject(NtCurrentThread(), 0) and (NtCurrentProcess(), 0):
    // Wine's sync.c test_WaitForSingleObject requires WAIT_TIMEOUT for both.
    assert.equal(fns.WaitForSingleObject.handler([0xfffffffe, 0]), 0x102);
    assert.equal(fns.WaitForSingleObject.handler([0xffffffff, 0]), 0x102);

    // A timeout on a duplicate of the running thread expires while it runs.
    assert.equal(
        fns.DuplicateHandle.handler([0xffffffff, 0xfffffffe, 0xffffffff, 0x300, 0, 0, 2]), 1);
    const duplicate = writtenU32(written, 0x300);
    assert.equal(fns.WaitForSingleObject.handler([duplicate, 100]), PARKED);
    kernel.advance(100);
    assert.equal(current.waitResult, 0x102, 'the thread was still running');
});

test('a timer\'s completion routine is queued to the setting thread at each expiry', ()=>{
    // With the timer's argument and the time it expired as a FILETIME. It runs
    // when that thread next waits alertably; queuing it is all this does.
    const { use, fns, kernel, host, current } = setup();
    /** @type {any[]} */
    const queued = [];
    host.queueApc = (thread, routine, args)=>queued.push({ thread, routine, args });
    const bytes = new Uint8Array(0x100);
    use(bytes);
    kernel.state.now = 1000;
    const timer = fns.CreateWaitableTimerA.handler([0, 0, 0]);
    const object = kernel.handles.resolve(timer, 'timer');
    new DataView(bytes.buffer).setBigInt64(0x10, -160000n, true);

    assert.equal(fns.SetWaitableTimer.handler([timer, 0x10, 0, 0x00405000, 0x1234, 0]), 1);
    object.fired(1016);

    assert.equal(queued.length, 1);
    assert.equal(queued[0].thread, current, 'the thread that set it, not whoever is running');
    assert.equal(queued[0].routine, 0x00405000);
    assert.equal(queued[0].args[0], 0x1234);
    const filetime = BigInt(queued[0].args[2]) << 32n | BigInt(queued[0].args[1]);
    assert.ok(filetime > 116444736000000000n, 'a FILETIME, after 1970');
});

test('a timer set without a routine queues nothing', ()=>{
    const { use, fns, kernel, host } = setup();
    const bytes = new Uint8Array(0x100);
    use(bytes);
    host.queueApc = ()=>assert.fail('nothing to queue');
    const timer = fns.CreateWaitableTimerA.handler([0, 0, 0]);
    new DataView(bytes.buffer).setBigInt64(0x10, -160000n, true);

    fns.SetWaitableTimer.handler([timer, 0x10, 0, 0, 0, 0]);

    assert.equal(kernel.handles.resolve(timer, 'timer').fired, null);
});

test('SwitchToThread answers zero at once when no other thread is ready', ()=>{
    const { fns, kernel, parked, current } = setup();
    /** @type {any} */ (kernel).threads = ()=>[current, { state: 'blocked' },
        { state: 'ready', awaitingHost: true }];
    assert.equal(fns.SwitchToThread.handler(), 0);
    assert.deepEqual(parked, []);
    assert.deepEqual(kernel.state.blocked, []);
    assert.equal(argBytesOf(fns.SwitchToThread), 0);
});

test('SwitchToThread stands aside for a ready thread and answers nonzero when it runs again',
    ()=>{
        const { fns, kernel, parked, current } = setup();
        kernel.state.now = 500;
        current.priority = 0;
        /** @type {any} */ (kernel).threads = ()=>[current, { state: 'ready', priority: 0 }];
        assert.equal(fns.SwitchToThread.handler(), PARKED);
        assert.deepEqual(parked, [current]);
        assert.deepEqual(kernel.state.blocked, [{ thread: current, reason: 'SwitchToThread',
            timed: { deadline: 500, result: 1, yields: true } }],
        'behind one of its own priority, no longer');

        /** @type {any} */ (kernel).threads = ()=>[current, { state: 'ready', priority: -2 }];
        current.priority = 2;
        fns.SwitchToThread.handler();
        assert.deepEqual(kernel.state.blocked[1].timed, { deadline: 501, result: 1, yields: true },
            'a lower priority gets a moment of guest time, as the scheduler would pick the '
            + 'caller again at once');
    });

/**
 * An OVERLAPPED in guest memory at 0x20, and a count at 0x40.
 *
 * @param {ReturnType<typeof setup>} parts
 * @param {number} internal @param {number} internalHigh @param {number} [event]
 */
function overlapped({ use }, internal, internalHigh, event = 0){
    const bytes = new Uint8Array(0x100);
    const view = new DataView(bytes.buffer);
    use(bytes);
    view.setUint32(0x20, internal, true);
    view.setUint32(0x24, internalHigh, true);
    view.setUint32(0x30, event, true);
    view.setUint32(0x40, 0x5555, true);
    return { count: ()=>view.getUint32(0x40, true), view };
}

test('GetOverlappedResult reads the count and the status the I/O left in the OVERLAPPED', ()=>{
    // Wine's kernel32 file tests, test_overlapped.
    const STATUS_INVALID_HANDLE = 0xc0000008;
    const parts = setup();
    const done = overlapped(parts, 0, 0xabcd);
    assert.equal(parts.fns.GetOverlappedResult.handler([0, 0x20, 0x40, 0]), 1);
    assert.equal(done.count(), 0xabcd);
    assert.equal(argBytesOf(parts.fns.GetOverlappedResult), 16);

    const failed = overlapped(parts, STATUS_INVALID_HANDLE, 0xabcd);
    assert.equal(parts.fns.GetOverlappedResult.handler([0, 0x20, 0x40, 0]), 0);
    assert.equal(parts.errors.at(-1), 6, 'ERROR_INVALID_HANDLE, from the status');
    assert.equal(failed.count(), 0xabcd, 'the count is written all the same');
});

test('an operation still pending is incomplete without bWait, and waited for with it', ()=>{
    const STATUS_PENDING = 0x103;
    const ERROR_IO_INCOMPLETE = 996;
    const parts = setup();
    const { fns, kernel, parked, current } = parts;
    const event = fns.CreateEventA.handler([0, 1, 1, 0]);
    const pending = overlapped(parts, STATUS_PENDING, 0xabcd, event);
    assert.equal(fns.GetOverlappedResult.handler([0, 0x20, 0x40, 0]), 0);
    assert.equal(parts.errors.at(-1), ERROR_IO_INCOMPLETE);
    assert.equal(pending.count(), 0x5555, 'and the count is left alone');

    /** @type {any[]} */
    const sets = [];
    /** @type {any} */ (kernel).waitAny = (/** @type {any[]} */ objects)=>{
        sets.push(objects);
        const index = objects.findIndex(object=>object.signalled);
        return index < 0 ? null : { index, result: index };
    };
    assert.equal(fns.GetOverlappedResult.handler([0, 0x20, 0x40, 1]), 1,
        'a signalled event ends the wait at once, the status still pending');
    assert.equal(pending.count(), 0xabcd);
    const object = kernel.handles.resolve(event, 'event');
    assert.equal(sets[0][1], object, 'the event awaited is the one the OVERLAPPED names');
    assert.equal(sets[0][0].signalled, false, 'behind one nothing sets');

    kernel.resetEvent(object);
    pending.view.setUint32(0x30, event | 1, true);
    assert.equal(fns.GetOverlappedResult.handler([0, 0x20, 0x40, 1]), PARKED,
        'the low bit of hEvent is a flag, not part of the handle');
    assert.deepEqual(parked, [current]);
    assert.equal(sets[1][1], object);
    pending.view.setUint32(0x40, 0x5555, true);
    assert.equal(pending.count(), 0x5555, 'a wait that parks writes no count before it ends');
    // The read finishes while the caller sleeps; the count is the one it left.
    pending.view.setUint32(0x20, 0, true);
    pending.view.setUint32(0x24, 4, true);
    assert.equal(current.whenResumed(1), 1, 'TRUE, as the wait answered');
    assert.equal(pending.count(), 4, 'the count the I/O left, written as the wait ends');

    // One that ends in an error while the caller sleeps: FALSE and its error,
    // set on the caller, whichever thread is running as it resumes.
    /** @type {any[]} */
    const errorsFor = [];
    parts.host.setLastErrorFor = (/** @type {any} */ thread, /** @type {number} */ code)=>
        errorsFor.push([thread, code]);
    pending.view.setUint32(0x20, STATUS_PENDING, true);
    assert.equal(fns.GetOverlappedResult.handler([0, 0x20, 0x40, 1]), PARKED);
    const STATUS_BUFFER_OVERFLOW = 0x80000005;
    const ERROR_MORE_DATA = 234;
    pending.view.setUint32(0x20, STATUS_BUFFER_OVERFLOW, true);
    pending.view.setUint32(0x24, 8, true);
    assert.equal(current.whenResumed(1), 0, 'FALSE: the operation failed');
    assert.deepEqual(errorsFor, [[current, ERROR_MORE_DATA]]);
    assert.equal(pending.count(), 8, 'with the count it left');
    pending.view.setUint32(0x20, STATUS_PENDING, true);

    pending.view.setUint32(0x30, 0, true);
    assert.equal(fns.GetOverlappedResult.handler([0x9999, 0x20, 0x40, 1]), 0,
        'with no event the file is waited on, and it must be a handle');
    assert.equal(parts.errors.at(-1), 6);
});

test('a wait on the running process times out wherever the kernel keeps process records', ()=>{
    // The records the kernel keeps are children's, and a record that is not
    // STILL_ACTIVE (259) is finished: the running process is none of them.
    const { fns, kernel } = setup();
    /** @type {any} */ (kernel).processes = {
        finished: (/** @type {any} */ record)=>record.exitCode !== 259,
    };
    assert.equal(fns.WaitForSingleObject.handler([0xffffffff, 0]), 0x102);
});

test('a handle that names nothing fails the wait with ERROR_INVALID_HANDLE', ()=>{
    const { fns, errors } = setup();
    for (const tag of [0, 1, 2, 3])
    {
        assert.equal(fns.WaitForSingleObject.handler([0xdeadbee0 + tag, 0]), 0xffffffff);
    }
    assert.deepEqual(errors, [ERROR_INVALID_HANDLE, ERROR_INVALID_HANDLE,
        ERROR_INVALID_HANDLE, ERROR_INVALID_HANDLE]);
});

test('the low two bits of a handle are the program\'s, and a lookup ignores them', ()=>{
    const { fns, errors } = setup();
    const unset = fns.CreateEventA.handler([0, 1, 0, 0]);
    const set = fns.CreateEventA.handler([0, 1, 1, 0]);
    errors.length = 0;
    for (const tag of [1, 2, 3])
    {
        assert.equal(fns.WaitForSingleObject.handler([unset + tag, 0]), 0x102);
        assert.equal(fns.WaitForSingleObject.handler([set + tag, 0]), 0);
    }
    assert.equal(fns.SetEvent.handler([unset + 3]), 1);
    assert.equal(fns.WaitForSingleObject.handler([unset, 0]), 0);
    assert.deepEqual(errors, [], 'and nothing touched the last error');
});

test('the pseudo-handles that are no waitable object fail, and the standard streams are ready',
    ()=>{
        const { fns, errors } = setup();
        // (HANDLE)~2 and the three token pseudo-handles, -4 to -6.
        for (const handle of [0xfffffffd, 0xfffffffc, 0xfffffffb, 0xfffffffa])
        {
            assert.equal(fns.WaitForSingleObject.handler([handle, 0]), 0xffffffff);
        }
        assert.equal(errors.length, 4);
        assert.ok(errors.every(code=>code === ERROR_INVALID_HANDLE));
        // STD_INPUT_HANDLE and its siblings stand for the streams themselves,
        // as do the console handles GetStdHandle answers.
        for (const handle of [0xfffffff6, 0xfffffff5, 0xfffffff4, 1, 2, 3])
        {
            assert.equal(fns.WaitForSingleObject.handler([handle, 0]), 0);
        }
    });

test('an Open call with no name at all is ERROR_INVALID_PARAMETER, not "no such thing"', ()=>{
    // Wine's kernel32 sync test asks each Open*A and Open*W with a NULL name.
    const { fns, errors } = setup({ 0x500: 'unused' });
    for (const open of /** @type {const} */ (['OpenMutexA', 'OpenMutexW', 'OpenEventA',
        'OpenEventW', 'OpenSemaphoreA', 'OpenSemaphoreW', 'OpenWaitableTimerA',
        'OpenWaitableTimerW']))
    {
        assert.equal(fns[open].handler([0x1f0003, 0, 0]), 0, open);
    }
    assert.equal(errors.length, 8);
    assert.ok(errors.every(code=>code === ERROR_INVALID_PARAMETER));
    assert.equal(fns.OpenEventA.handler([0x1f0003, 0, 0x500]), 0);
    assert.equal(errors.at(-1), ERROR_FILE_NOT_FOUND, 'a name nothing holds');
});

test('a snapshot lists the children still running and every thread, each walk to its end', ()=>{
    // Wine's kernel32 process.c test_Toolhelp walks the threads to find a
    // suspended child's; Thread32First was missing, a null pointer called.
    const { use, fns, host, errors } = setup();
    host.processId = 0x2a4;
    host.imagePath = ()=>'C:\\App\\Setup.exe';
    const bytes = new Uint8Array(0x1000);
    use(bytes);
    const kernel = /** @type {any} */ (host.kernel);
    kernel.threads = ()=>[{ id: 0x10, state: 'running' }, { id: 0x14, state: 'terminated' },
        { id: 0x18, state: 'blocked' }];
    kernel.processes = {
        ...kernelLayerAnswers.processes,
        all: ()=>[
            { id: 0x300, threadId: 0x304, imagePath: 'C:\\App\\child.exe', exitCode: 259 },
            { id: 0x310, threadId: 0x314, imagePath: 'C:\\App\\gone.exe', exitCode: 0 },
        ],
    };
    const snapshot = fns.CreateToolhelp32Snapshot.handler([0x2 | 0x4, 0]);
    /** @param {string} first @param {string} next @param {number} size */
    const walk = (first, next, size)=>{
        const seen = [];
        bytes.set([size & 0xff, size >> 8, 0, 0], 0x100);
        const table = /** @type {Record<string, any>} */ (fns);
        for (let ok = table[first].handler([snapshot, 0x100]); ok;
            ok = table[next].handler([snapshot, 0x100]))
        {
            const entry = /** @type {Uint8Array} */ (bytes.subarray(0x100));
            const view = new DataView(entry.buffer, entry.byteOffset);
            seen.push([view.getUint32(8, true), view.getUint32(size === 28 ? 12 : 24, true)]);
        }
        assert.equal(errors.at(-1), 18, 'the walk ends with ERROR_NO_MORE_FILES');
        return seen;
    };
    assert.deepEqual(walk('Process32First', 'Process32Next', 296),
        [[0x2a4, 0], [0x300, 0x2a4]], 'this process, then the child still running');
    assert.deepEqual(walk('Thread32First', 'Thread32Next', 28),
        [[0x10, 0x2a4], [0x18, 0x2a4], [0x304, 0x300]], 'the live threads and the child\'s');
    assert.equal(argBytesOf(fns.Thread32First), 8);
    assert.equal(argBytesOf(fns.Thread32Next), 8);

    const processesOnly = fns.CreateToolhelp32Snapshot.handler([0x2, 0]);
    bytes.set([28, 0, 0, 0], 0x100);
    assert.equal(fns.Thread32First.handler([processesOnly, 0x100]), 0,
        'a snapshot taken without threads has none to walk');
});

test('the run\'s processes list a process\'s threads in the order they were made', ()=>{
    // Wine's toolhelp.c: the threads a process made, in turn, and the main one
    // first; the scheduler rotates its own list as threads take turns.
    const kernel = {
        threads: ()=>[{ id: 0x18, state: 'ready' }, { id: 0x10, state: 'running' },
            { id: 0x1c, state: 'terminated' }, { id: 0x14, state: 'blocked' }],
        handles: { holds: ()=>false },
        processes: { STILL_ACTIVE: 259, all: ()=>[
            { id: 0x300, threadId: 0x304, imagePath: 'C:\\App\\child.exe', exitCode: 259 }],
        run: ()=>[] },
    };
    assert.deepEqual(listProcesses(kernel, { id: 0x2a4, parent: 0, path: 'C:\\App\\a.exe' }), [
        { id: 0x2a4, parent: 0, path: 'C:\\App\\a.exe', threads: [0x10, 0x14, 0x18] },
        { id: 0x300, parent: 0x2a4, path: 'C:\\App\\child.exe', threads: [0x304] },
    ]);
});

test('a snapshot lists every process of the run, a grandchild with the child that made it as its'
    + ' parent', ()=>{
    // Wine's process.c test_Startup's nested child: a child starts one
    // suspended and exits; its parent finds it in a snapshot and resumes it.
    const child = { id: 0x300, threadId: 0x304, imagePath: 'C:\\App\\child.exe', exitCode: 259 };
    const grandchild = { id: 0x308, threadId: 0x30c, imagePath: 'C:\\App\\child.exe',
        exitCode: 259, parentId: 0x300 };
    const kernel = {
        threads: ()=>[{ id: 0x10, state: 'running' }],
        processes: { STILL_ACTIVE: 259, all: ()=>[child],
            run: ()=>[{ id: 0x2a4, exitCode: 259 }, child, grandchild] },
    };
    assert.deepEqual(listProcesses(kernel, { id: 0x2a4, parent: 0, path: 'C:\\App\\a.exe' }), [
        { id: 0x2a4, parent: 0, path: 'C:\\App\\a.exe', threads: [0x10] },
        { id: 0x300, parent: 0x2a4, path: 'C:\\App\\child.exe', threads: [0x304] },
        { id: 0x308, parent: 0x300, path: 'C:\\App\\child.exe', threads: [0x30c] },
    ]);
});

test('an ended thread stays in its process\'s list, and opens by id, while a handle holds it', ()=>{
    // Wine's ntdll om.c test_get_next_thread: the thread waited for to its
    // end is still found through the handle its creator keeps.
    const ended = { id: 0x1c, state: 'terminated' };
    let held = true;
    const kernel = {
        threads: ()=>[{ id: 0x10, state: 'running' }, ended],
        handles: { holds: (/** @type {any} */ object)=>held && object === ended },
        processes: { STILL_ACTIVE: 259, all: ()=>[], run: ()=>[] },
    };
    assert.deepEqual(listProcesses(kernel, { id: 0x2a4, parent: 0, path: '' })[0].threads,
        [0x10, 0x1c]);
    held = false;
    assert.deepEqual(listProcesses(kernel, { id: 0x2a4, parent: 0, path: '' })[0].threads,
        [0x10], 'its last handle gone, so is it');
});

test("OpenThread opens a live thread or a child's first, and refuses any other", ()=>{
    // Wine's kernel32 process.c test_Toolhelp opens the thread the walk found.
    const { fns, host, errors } = setup();
    const kernel = /** @type {any} */ (host.kernel);
    const live = { id: 0x10, state: 'blocked' };
    const child = { id: 0x300, threadId: 0x304, exitCode: 259 };
    kernel.threads = ()=>[live, { id: 0x14, state: 'terminated' }];
    kernel.processes = { ...kernelLayerAnswers.processes, all: ()=>[child] };
    /** @type {[string, any][]} */
    const opened = [];
    const open = kernel.handles.open;
    kernel.handles.open = (/** @type {string} */ type, /** @type {any} */ object)=>{
        opened.push([type, object]);
        return open(type, object);
    };
    assert.notEqual(fns.OpenThread.handler([0x1f03ff, 0, 0x10]), 0);
    assert.notEqual(fns.OpenThread.handler([0x1f03ff, 0, 0x304]), 0);
    assert.deepEqual(opened, [['thread', live], ['process-thread',
        { process: child, threadId: 0x304, handle: 0, exitCode: null, exited: null }]]);
    assert.equal(fns.OpenThread.handler([0x1f03ff, 0, 0x14]), 0, 'an ended thread');
    assert.equal(fns.OpenThread.handler([0x1f03ff, 0, 0x999]), 0, 'nobody');
    assert.deepEqual(errors.slice(-2), [87, 87]);
    assert.equal(argBytesOf(fns.OpenThread), 12);
});

test('GetProcessId, GetThreadId and GetProcessIdOfThread read the ids behind handles', ()=>{
    // A launcher keeps the id of the child it started (tier0's
    // ThreadIsProcessActive in the Steam client asks for it at once).
    const { fns, host, errors } = setup();
    const kernel = /** @type {any} */ (host.kernel);
    /** @type {any} */ (host).processId = 0x1234;
    const live = { id: 0x10, state: 'blocked' };
    const child = { id: 0x300, threadId: 0x304, exitCode: 259 };
    kernel.threads = ()=>[live];
    kernel.processes = { ...kernelLayerAnswers.processes, all: ()=>[child] };
    const process = kernel.handles.open('process', child);
    const childThread = fns.OpenThread.handler([0x1f03ff, 0, 0x304]);
    const ownThread = fns.OpenThread.handler([0x1f03ff, 0, 0x10]);
    assert.equal(fns.GetProcessId.handler([process]), 0x300);
    assert.equal(fns.GetProcessId.handler([0xffffffff]), 0x1234, 'the pseudo-handle is this one');
    assert.equal(fns.GetThreadId.handler([childThread]), 0x304);
    assert.equal(fns.GetThreadId.handler([ownThread]), 0x10);
    assert.equal(fns.GetProcessIdOfThread.handler([childThread]), 0x300);
    assert.equal(fns.GetProcessIdOfThread.handler([ownThread]), 0x1234);
    assert.equal(fns.GetProcessId.handler([ownThread]), 0, 'a thread is no process');
    assert.equal(fns.GetThreadId.handler([0x7777]), 0);
    assert.deepEqual(errors.slice(-2), [6, 6]);
    assert.deepEqual([fns.GetProcessId, fns.GetThreadId, fns.GetProcessIdOfThread]
        .map(one=>argBytesOf(one)), [4, 4, 4]);
});

test('a handle reads back the flags a duplicate or SetHandleInformation gave it', ()=>{
    // Wine's kernel32 process.c test_DuplicateHandle: GetHandleInformation was missing.
    const { use, fns, errors } = setup();
    const bytes = new Uint8Array(0x1000);
    use(bytes);
    const event = fns.CreateEventA.handler([0, 1, 0, 0]);
    const read = (/** @type {number} */ handle)=>{
        assert.equal(fns.GetHandleInformation.handler([handle, 0x200]), 1);
        return bytes[0x200];
    };
    assert.equal(read(event), 0);
    assert.equal(fns.DuplicateHandle.handler([0xffffffff, event, 0xffffffff, 0x100, 0, 1, 2]), 1);
    const inherited = bytes[0x100] | bytes[0x101] << 8 | bytes[0x102] << 16;
    assert.equal(read(inherited), 1, 'HANDLE_FLAG_INHERIT');
    assert.equal(fns.SetHandleInformation.handler([event, 3, 2]), 1);
    assert.equal(read(event), 2, 'HANDLE_FLAG_PROTECT_FROM_CLOSE alone');
    assert.equal(fns.SetHandleInformation.handler([event, 2, 0]), 1);
    assert.equal(read(event), 0);
    assert.equal(fns.GetHandleInformation.handler([0x7777, 0x200]), 0);
    assert.equal(fns.GetHandleInformation.handler([0xffffffff, 0x200]), 0, 'a pseudo-handle');
    assert.deepEqual(errors.slice(-2), [6, 6]);
    assert.deepEqual([argBytesOf(fns.GetHandleInformation), argBytesOf(fns.SetHandleInformation)],
        [8, 12]);
});

test('a socket takes handle flags as a kernel object does', ()=>{
    // A SOCKET is a handle on Windows: a program keeps its sockets from the
    // children it starts with SetHandleInformation(s, HANDLE_FLAG_INHERIT, 0),
    // and one that is told the handle is invalid gives up on its network.
    // Winsock files its sockets in the kernel's table (win32/module.js).
    const { use, fns, errors, kernel } = setup();
    const bytes = new Uint8Array(0x1000);
    use(bytes);
    const socket = kernel.handles.open('socket', {});
    assert.equal(fns.SetHandleInformation.handler([socket, 1, 0]), 1);
    assert.equal(fns.GetHandleInformation.handler([socket, 0x200]), 1);
    assert.equal(bytes[0x200], 0);
    assert.equal(fns.SetHandleInformation.handler([socket, 1, 1]), 1);
    assert.equal(fns.GetHandleInformation.handler([socket, 0x200]), 1);
    assert.equal(bytes[0x200], 1, 'HANDLE_FLAG_INHERIT reads back');
    assert.equal(fns.SetHandleInformation.handler([0x7770, 1, 0]), 0, 'not a handle');
    assert.deepEqual(errors.slice(-1), [6]);
});

test('a handle\'s flags go with it: its number reused reads none, a protected one stays open',
    ()=>{
        // The kernel's table with one number, so the next open reuses the
        // number just closed.
        const { use, fns } = setup(undefined, {}, createHandleTable({ limit: FIRST_HANDLE }));
        const bytes = new Uint8Array(0x1000);
        use(bytes);
        const view = new DataView(bytes.buffer);
        [12, 0, 1].forEach((value, at)=>view.setUint32(0x300 + at * 4, value, true));
        /** @param {number} handle */
        const flagsOf = handle=>{
            assert.equal(fns.GetHandleInformation.handler([handle, 0x200]), 1);
            return view.getUint32(0x200, true);
        };

        const marked = fns.CreateEventA.handler([0x300, 1, 0, 0]);
        assert.equal(flagsOf(marked), 1, 'bInheritHandle: HANDLE_FLAG_INHERIT');
        assert.equal(fns.SetHandleInformation.handler([marked, 2, 2]), 1);
        assert.equal(fns.CloseHandle.handler([marked]), 0, 'HANDLE_FLAG_PROTECT_FROM_CLOSE');
        assert.equal(flagsOf(marked), 3, 'still open, its flags as they were');
        assert.equal(fns.SetHandleInformation.handler([marked, 2, 0]), 1);
        assert.equal(fns.CloseHandle.handler([marked]), 1);

        const plain = fns.CreateEventA.handler([0, 1, 0, 0]);
        assert.equal(plain, marked, 'the number reused');
        assert.equal(flagsOf(plain), 0, 'none of the closed handle\'s flags');
        assert.equal(fns.CloseHandle.handler([plain]), 1);
    });

test('DUPLICATE_SAME_ATTRIBUTES gives the duplicate its source\'s flags, not the asked inherit',
    ()=>{
        // Wine's process.c test_DuplicateHandle, "Test DUPLICATE_SAME_ATTRIBUTES":
        // a pseudo-handle's are none.
        const { use, fns, kernel } = setup();
        const bytes = new Uint8Array(0x1000);
        use(bytes);
        const view = new DataView(bytes.buffer);
        /** @param {number} handle */
        const flagsOf = handle=>{
            assert.equal(fns.GetHandleInformation.handler([handle, 0x200]), 1);
            return view.getUint32(0x200, true);
        };
        /** @param {number} source @param {number} inherit */
        const same = (source, inherit)=>{
            assert.equal(fns.DuplicateHandle.handler(
                [0xffffffff, source, 0xffffffff, 0x300, 0, inherit, 2 | 4]), 1);
            return view.getUint32(0x300, true);
        };
        const event = kernel.handles.open('event', { kind: 'event', signalled: false });
        assert.equal(flagsOf(same(event, 1)), 0);
        assert.equal(fns.SetHandleInformation.handler([event, 3, 3]), 1);
        const out = same(event, 0);
        assert.equal(flagsOf(out), 3);
        assert.equal(fns.SetHandleInformation.handler([out, 2, 0]), 1);
        assert.equal(flagsOf(same(0xffffffff, 1)), 0, 'GetCurrentProcess() has none');
    });

test('Process32FirstW and Process32NextW walk the same processes into a PROCESSENTRY32W', ()=>{
    // 556 bytes: the narrow entry's 36 before the name, then MAX_PATH wide
    // characters for it.
    const { use, fns, host, errors } = setup();
    host.processId = 0x2a4;
    host.imagePath = ()=>'C:\\App\\Setup\u20ac.exe';
    const bytes = new Uint8Array(0x1000);
    const memory = new DataView(bytes.buffer);
    use(bytes);
    memory.setUint32(0x100, 556, true);
    bytes.fill(0x5a, 0x100 + 556, 0x100 + 560);

    const snapshot = fns.CreateToolhelp32Snapshot.handler([0x2, 0]);
    assert.equal(argBytesOf(fns.Process32FirstW), 8);
    assert.equal(argBytesOf(fns.Process32NextW), 8);
    assert.equal(fns.Process32FirstW.handler([snapshot, 0x100]), 1);
    const entry = /** @type {Uint8Array} */ (bytes.subarray(0x100));
    assert.equal(bytes[0x100 + 556], 0x5a, 'nothing written past its 556 bytes');
    const view = new DataView(entry.buffer, entry.byteOffset);
    assert.equal(view.getUint32(0, true), 556, 'dwSize');
    assert.equal(view.getUint32(8, true), 0x2a4, 'th32ProcessID');
    const name = String.fromCharCode(...Array.from({ length: 10 },
        (_, i)=>view.getUint16(36 + i * 2, true)));
    assert.equal(name, 'Setup\u20ac.exe', 'szExeFile in UTF-16, not the ANSI page');
    assert.equal(view.getUint16(36 + 20, true), 0, 'terminated');
    assert.equal(fns.Process32NextW.handler([snapshot, 0x100]), 0);
    assert.equal(errors.at(-1), 18, 'ERROR_NO_MORE_FILES');

    memory.setUint32(0x100, 296, true);
    assert.equal(fns.Process32FirstW.handler([snapshot, 0x100]), 0,
        'the narrow entry is too short for the wide call');
    assert.equal(errors.at(-1), 122);
    assert.equal(fns.Process32FirstW.handler([0x7777, 0x100]), 0);
    assert.equal(errors.at(-1), 6, 'ERROR_INVALID_HANDLE');
});

test('an object\'s name is read whole: ANSI refuses MAX_PATH or more, wide tells it apart',
    ()=>{
        const long = 'n'.repeat(300);
        const { fns, errors } = setup({ 0x2000: long, 0x3000: `${long}x`, 0x4000: `${long}y` });
        assert.equal(fns.CreateEventA.handler([0, 1, 0, 0x2000]), 0);
        assert.equal(errors.at(-1), 206, 'ERROR_FILENAME_EXCED_RANGE');
        assert.equal(fns.OpenMutexA.handler([0x1f0001, 0, 0x2000]), 0);
        assert.equal(errors.at(-1), 206);
        const first = fns.CreateEventW.handler([0, 1, 0, 0x3000]);
        assert.notEqual(first, 0);
        assert.equal(fns.OpenEventW.handler([0x1f0003, 0, 0x4000]), 0,
            'a name differing past the 260th character is another name');
    });

test('CreateWaitableTimerEx takes the manual reset as a flag and refuses others', ()=>{
    const NAME = 0x2000;
    const { kernel, fns, errors } = setup({ [NAME]: 'ticker' });
    const manual = fns.CreateWaitableTimerExW.handler([0, 0, 0x3, 0x1f0003]);
    assert.equal(kernel.handles.resolve(manual, 'timer').manualReset, true);
    const named = fns.CreateWaitableTimerExA.handler([0, NAME, 0, 0x1f0003]);
    assert.equal(kernel.handles.resolve(named, 'timer').manualReset, false);
    assert.equal(fns.CreateWaitableTimerExW.handler([0, 0, 0x4, 0x1f0003]), 0);
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
    assert.equal(argBytesOf(fns.CreateWaitableTimerExW), 16);
});

test('CompareObjectHandles says whether two handles name one object', ()=>{
    const { fns, written } = setup();
    const event = fns.CreateEventA.handler([0, 1, 0, 0]);
    fns.DuplicateHandle.handler([0xffffffff, event, 0xffffffff, 0x300, 0, 0, 2]);
    const copy = writtenU32(written, 0x300);
    const other = fns.CreateEventA.handler([0, 1, 0, 0]);
    assert.equal(fns.CompareObjectHandles.handler([event, copy]), 1);
    assert.equal(fns.CompareObjectHandles.handler([event, other]), 0);
    assert.equal(fns.CompareObjectHandles.handler([0x9999, 0x9999]), 0, 'no object at all');
});

test('waits, sets and releases place the code of the process\'s width, their table\'s address in'
    + ' it', ()=>{
    for (const [pointerSize, compiled, processors] of /** @type {const} */ ([
        [4, SYNC_I386, 1], [4, SYNC_I386, 2], [8, SYNC_LONG, 1], [8, SYNC_LONG, 2]]))
    {
        const memory = new Uint8Array(1 << 20);
        let free = 0x1000;
        let words = 0;
        let queued = 0;
        const fns = /** @type {any} */ (createThreadingFunctions(/** @type {any} */ ({
            pointerSize, kernel: { processors: ()=>processors,
                placeWords: (/** @type {number} */ at)=>{
                    words = at;
                } }, namedObjects: createNamedObjects(),
            queuedWord: (/** @type {number} */ at)=>{
                queued = at;
            },
            allocate: (/** @type {number} */ bytes)=>{
                const at = free;
                free += (bytes + 15) & -16;
                return at;
            },
            guest: guestOver(memory, pointerSize),
        })));
        // Sleep and SleepEx, which read another word, are the process functions'.
        for (const [name, record] of Object.entries(compiled)
            .filter(([one, { tables }])=>'HANDLE_WORDS' in tables && one !== 'waitOne'))
        {
            // The waits made elsewhere, the alertable ones and a set's, are placed by this too.
            const entry = fns[name] ?? fns[WAIT_IN_GUEST](name, { handler: ()=>0 });
            assert.equal(entry.guestLong, true, `${name}: placed in a 64-bit process too`);
            const at = entry.guest({ register: ()=>0x7000_0000 });
            const waits = name.startsWith('WaitFor');
            assert.deepEqual([...memory.subarray(at, at + record.code.length)],
                [...compiledAt(record, at, 0x7000_0000, { HANDLE_WORDS: words,
                    // A mutex is looked at again only where its owner may run meanwhile.
                    ...waits && processors > 1 ? { MUTEX_LOOKS: LOOKS_BESIDE } : {},
                    ...waits && name.endsWith('Ex') ? { QUEUED_WORD: queued } : {} })],
                `${name}: the code ${pointerSize * 8} bits build on ${processors} processors`);
        }
    }
});

test('a duplicate carries the rights asked for, none for 0, the source\'s with SAME_ACCESS', ()=>{
    // DuplicateHandle's dwDesiredAccess is ignored only with
    // DUPLICATE_SAME_ACCESS; 0 without it is a handle with no rights (Wine's
    // kernel32 virtual.c: MapViewOfFile through such a duplicate is refused).
    const { fns, kernel, written } = setup();
    const event = fns.CreateEventA.handler([0, 1, 0, 0]);
    assert.equal(fns.DuplicateHandle.handler([0xffffffff, event, 0xffffffff, 0x300, 0, 0, 0]), 1);
    assert.equal(kernel.handles.access(writtenU32(written, 0x300)), 0);
    assert.equal(fns.DuplicateHandle.handler(
        [0xffffffff, event, 0xffffffff, 0x304, 0x80000000, 0, 0]), 1);
    const read = writtenU32(written, 0x304);
    assert.equal(kernel.handles.access(read), 0x20001, 'GENERIC_READ: READ_CONTROL | QUERY_STATE');
    assert.equal(fns.DuplicateHandle.handler([0xffffffff, read, 0xffffffff, 0x308, 0, 0, 2]), 1);
    assert.equal(kernel.handles.access(writtenU32(written, 0x308)), 0x20001,
        'DUPLICATE_SAME_ACCESS: the source\'s rights, the asked ignored');
    assert.equal(fns.DuplicateHandle.handler([0xffffffff, event, 0xffffffff, 0x30c, 0, 0, 2]), 1);
    assert.equal(kernel.handles.access(writtenU32(written, 0x30c)), null,
        'a handle with every right duplicates with every right');
    assert.equal(fns.SetEvent.handler([writtenU32(written, 0x300)]), 0,
        'no EVENT_MODIFY_STATE on the duplicate with none');
});

test('an object made with SECURITY_ATTRIBUTES is inheritable as it asks, at either width', ()=>{
    // At 64 bits lpSecurityDescriptor is eight bytes: the flag is at 16, not 8.
    for (const pointerSize of [4, 8])
    {
        const word = pointerSize;
        /** @param {number} descriptor @param {number} inherit */
        const flagOf = (descriptor, inherit)=>{
            const { use, fns } = setup(undefined, { pointerSize });
            const bytes = new Uint8Array(0x1000);
            const view = new DataView(bytes.buffer);
            use(bytes);
            view.setUint32(0x300, 3 * word, true);
            view.setUint32(0x300 + word, descriptor, true);
            view.setUint32(0x300 + 2 * word, inherit, true);
            const event = fns.CreateEventA.handler([0x300, 1, 0, 0]);
            assert.equal(fns.GetHandleInformation.handler([event, 0x200]), 1);
            return bytes[0x200];
        };
        assert.equal(flagOf(0, 1), 1, `${pointerSize * 8}-bit: HANDLE_FLAG_INHERIT`);
        assert.equal(flagOf(0x2000, 0), 0, `${pointerSize * 8}-bit: a descriptor is not the flag`);
    }
});

test('remote names take no process words and leave no stand-in after the last close', ()=>{
    const words = { made(){ assert.fail('remote object claimed a process word'); }, settle(){} };
    const sync = createSyncObjects({ run: testRun,
        scheduler: { block(){}, wake(){}, onTimeout(){} }, words });
    let next = 0;
    const closed = /** @type {number[]} */ ([]);
    const objects = {
        create: ()=>({ id: ++next, reused: false }),
        close: (/** @type {number} */ id)=>closed.push(id),
        peek: (/** @type {string} */ kind, /** @type {string} */ name)=>
            name === 'Existing' ? { id: 8 } : null,
        reference: ()=>true,
    };
    const names = createRemoteNamedObjects({ objects, kernel: sync });
    const { fns, kernel } = setup({ 8192: 'event', 8200: 'mutex',
        8208: 'semaphore' }, { namedObjects: names });
    Object.assign(kernel, { createEvent: sync.createEvent, createMutex: sync.createMutex,
        createSemaphore: sync.createSemaphore });
    for (const [kind, handle] of /** @type {const} */ ([
        ['event', fns.CreateEventA.handler([0, 0, 0, 8192])],
        ['mutex', fns.CreateMutexA.handler([0, 0, 8200])],
        ['semaphore', fns.CreateSemaphoreA.handler([0, 1, 2, 8208])],
    ]))
    {
        const object = kernel.handles.resolve(handle, kind);
        assert.equal(names.nameOf(object), kind);
        assert.equal(fns.CloseHandle.handler([handle]), 1);
        assert.equal(names.nameOf(object), null);
    }
    const first = names.existing('Existing', 'event');
    names.reference(first);
    names.reference(first);
    names.forget(first);
    assert.equal(names.existing('Existing', 'event'), first);
    names.forget(first);
    assert.equal(names.nameOf(first), null);
    const second = names.existing('Existing', 'event');
    assert.notEqual(second, first);
    names.reference(second);
    names.ended();
    names.ended();
    assert.deepEqual(closed, [1, 2, 3, 8, 8, 8]);
    assert.equal(names.nameOf(second), null);
    assert.equal(sync.summary().objects, 0);
});

test('a native create without OBJ_OPENIF collides with a name made since it looked', ()=>{
    const table = new RunNames();
    const other = createNamedObjects({ table });
    const names = createNamedObjects({ table });
    // The run as a create finds it: another process makes the name behind the look.
    const raced = { ...names, existing(/** @type {any} */ ...args){
        const found = names.existing(args[0], args[1], args[2]);
        if (!found)
        {
            other.remember(args[0], args[1], { kind: args[1], waiters: [] }, false, ()=>{});
        }
        return found;
    } };
    const memory = new Uint8Array(0x3000);
    const view = new DataView(memory.buffer);
    const { fns } = setup({}, { namedObjects: raced, guest: guestOver(memory) });
    const { NtCreateEvent, NtCreateMutant } = fns.CreateEventW.natives;
    const OBJ_OPENIF = 0x80;
    const name = '\\BaseNamedObjects\\only';
    [24, 0, 0x1100, 0, 0, 0].forEach((value, i)=>view.setUint32(0x1000 + i * 4, value, true));
    view.setUint32(0x1100, name.length * 2, true);
    view.setUint32(0x1104, 0x1200, true);
    [...name].forEach((c, i)=>view.setUint16(0x1200 + i * 2, c.charCodeAt(0), true));

    assert.equal(NtCreateEvent.handler([0x2000, 0, 0x1000, 0, 0]) >>> 0, 0xc0000035);
    assert.equal(view.getUint32(0x2000, true), 0, 'and no handle');
    const [kept] = [...table.values()].filter(({ kind })=>kind === 'event');
    assert.equal(kept.refs, 1, 'the other process\'s alone');
    view.setUint32(0x100c, OBJ_OPENIF, true);
    assert.equal(NtCreateEvent.handler([0x2000, 0, 0x1000, 0, 0]) >>> 0, 0x40000000);
    assert.equal(kept.refs, 2);
    assert.equal(NtCreateMutant.handler([0x2000, 0, 0x1000, 0]) >>> 0, 0xc0000024);
});

test('a refused open checks the name without making a stand-in', ()=>{
    const objects = {
        /** @param {string} kind @param {string} name @param {boolean} [probe] */
        peek(kind, name, probe){
            assert.equal(probe, true);
            return name === 'Missing' ? null : name === 'Mutex' ? { taken: true } : true;
        },
    };
    const names = createRemoteNamedObjects({ objects, kernel: {
        createEvent: ()=>assert.fail('an open without a handle made a stand-in'),
    } });
    const { fns, errors } = setup({ 8192: 'Found', 8200: 'Mutex', 8208: 'Missing' },
        { namedObjects: names });
    for (const at of [8192, 8200, 8208])
    {
        assert.equal(fns.OpenEventA.handler([0, 0, at]), 0);
    }
    assert.deepEqual(errors, [ERROR_ACCESS_DENIED, ERROR_INVALID_HANDLE, ERROR_FILE_NOT_FOUND]);
});

test('K32EnumProcesses stops reading children at the last full DWORD in guest memory', ()=>{
    const { fns, host, use } = setup();
    host.processId = 1;
    const kernel = /** @type {any} */ (host.kernel);
    kernel.processes = { STILL_ACTIVE: 259,
        *all(/** @type {string} */ mode){
            assert.equal(mode, 'walk');
            yield { id: 2, completed: true, exitCode: 259 };
            yield { id: 3, exitCode: 7 };
            yield { id: 4, exitCode: 259 };
            assert.fail('walked beyond the guest buffer');
        } };
    const bytes = new Uint8Array(0x300).fill(0xcc);
    const view = new DataView(bytes.buffer);
    use(bytes);
    assert.equal(fns.K32EnumProcesses.handler([0x100, 11, 0x200]), 1);
    assert.equal(view.getUint32(0x100, true), 1);
    assert.equal(view.getUint32(0x104, true), 4);
    assert.equal(view.getUint32(0x108, true), 0xcccccccc);
    assert.equal(view.getUint32(0x200, true), 8);
    assert.equal(fns.K32EnumProcesses.handler([0, 20, 0x200]), 1);
    assert.equal(view.getUint32(0x200, true), 0);
});

test('Win32 closes reclaim local objects after the final open or duplicate', ()=>{
    const sync = createSyncObjects({ run: testRun,
        scheduler: { block(){}, wake(){}, onTimeout(){} } });
    const { fns, kernel, written } = setup({ 8192: 'local' });
    Object.assign(kernel, { createEvent: sync.createEvent, createMutex: sync.createMutex,
        createSemaphore: sync.createSemaphore });
    const named = fns.CreateEventA.handler([0, 0, 1, 8192]);
    const opened = fns.CreateEventA.handler([0, 0, 0, 8192]);
    const mutex = fns.CreateMutexA.handler([0, 0, 0]);
    const semaphore = fns.CreateSemaphoreA.handler([0, 1, 2, 0]);
    assert.equal(sync.summary().objects, 3);
    assert.equal(fns.DuplicateHandle.handler([
        0xffffffff, mutex, 0xffffffff, 0x300, 0, 0, 3,
    ]), 1);
    assert.equal(writtenU32(written, 0x300), mutex);
    assert.equal(fns.CloseHandle.handler([named]), 1);
    assert.equal(sync.summary().objects, 3);
    for (const handle of [opened, mutex, semaphore])
    {
        assert.equal(fns.CloseHandle.handler([handle]), 1);
    }
    assert.equal(sync.summary().objects, 0);
    assert.deepEqual(sync.diagnostics(), []);
});
