/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_HEAP, guestOver } from '../common/guest.fixture.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { createIoCompletionPorts } from './iocp.js';
import { readIntoBy } from './vfs.js';
import { createFileFunctions } from './files.js';
import { createNamedObjects } from './named-objects.js';

const ERROR_SUCCESS = 0;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const WAIT_TIMEOUT = 258;
const ERROR_ABANDONED_WAIT_0 = 735;
const ERROR_IO_DEVICE = 1117;

const INFINITE = 0xffffffff;
const INVALID_HANDLE_VALUE = 0xffffffff;

/** The token a parked call answers with, standing in for the bridge's. */
const PARKED = Object.freeze({ parked: true });

/** Addresses the fixtures use; nothing about them matters but that they differ. */
const OUT_BYTES = 0x100;
const OUT_KEY = 0x104;
const OUT_OVERLAPPED = 0x108;
const OVERLAPPED = 0x200;
const BUFFER = 0x300;
const NAME = 0x400;
const OUT_COUNT = 0x420;

/** Guest memory as a flat array. */
function fakeMemory(size = 0x1000){
    const bytes = new Uint8Array(size);
    return {
        bytes,
        /** @param {number} address @param {number} length */
        guest: guestOver(bytes),
        /** @param {number} address @param {string} text */
        putString(address, text){
            for (let i = 0; i < text.length; i++)
            {
                bytes[address + i] = text.charCodeAt(i) & 0xff;
            }
            bytes[address + text.length] = 0;
        },
        /** @param {number} address @param {number} value */
        putDword(address, value){
            for (let i = 0; i < 4; i++)
            {
                bytes[address + i] = (value >>> (i * 8)) & 0xff;
            }
        },
        /** @param {number} address */
        dword: address=>(bytes[address] | bytes[address + 1] << 8
            | bytes[address + 2] << 16 | bytes[address + 3] << 24) >>> 0,
    };
}

/**
 * The kernel's blocking, with the same shape the real scheduler has: a blocked
 * thread carries a deadline and the answer its wait gives when the deadline
 * passes, and whoever queued it is told when that happens.
 */
function fakeKernel(){
    const handles = createHandleTable();
    /** @type {((thread: any) => void)[]} */
    const onTimeout = [];
    /** @type {any[]} */
    const threads = [];
    let time = 0;

    const kernel = {
        threads,
        /** @param {string} name */
        thread(name){
            const thread = {
                name, blocked: false, reason: null, deadline: null,
                timeoutResult: 0, result: null, error: ERROR_SUCCESS,
                /** The kernel's own word for it, which the port reads. */
                get state(){
                    return this.blocked ? 'blocked' : 'ready';
                },
            };
            threads.push(thread);
            return thread;
        },
        timeNow: ()=>time,
        // As last credited: behind, and no deadline is counted from it.
        clock: { virtualTime: ()=>time - 3 },
        /** Moves guest time on and expires whatever was waiting for it. */
        /** @param {number} ms */
        advance(ms){
            time += ms;
            for (const thread of threads)
            {
                if (!thread.blocked || thread.deadline === null || thread.deadline > time)
                {
                    continue;
                }
                thread.blocked = false;
                thread.deadline = null;
                thread.result = thread.timeoutResult;
                for (const told of onTimeout)
                {
                    told(thread);
                }
            }
        },
        /** @param {(thread: any) => void} handler */
        onTimeout: handler=>onTimeout.push(handler),
        /**
         * @param {any} thread @param {string} reason
         * @param {{ deadline?: number, result?: number }} [timed]
         */
        block(thread, reason, timed){
            thread.blocked = true;
            thread.reason = reason;
            thread.deadline = timed?.deadline ?? null;
            thread.timeoutResult = timed?.result ?? 0;
        },
        /** @param {any} thread @param {number} [result] */
        wake(thread, result){
            if (!thread.blocked)
            {
                return false;
            }
            thread.blocked = false;
            thread.deadline = null;
            if (result !== undefined)
            {
                thread.result = result;
            }
            return true;
        },
        // A port is the kernel's manual-reset event, signalled while a packet waits.
        /** @param {{ manualReset: boolean, signalled: boolean, name: string }} options */
        createEvent: options=>({ ...options }),
        /** @param {any} event */
        setEvent(event){
            event.signalled = true;
        },
        /** @param {any} event */
        resetEvent(event){
            event.signalled = false;
        },
        handles,
    };
    return kernel;
}

/**
 * @param {{ synchronous?: (handle: number) => boolean,
 *     alertably?: (alertable: boolean, wait: () => any, answer?: () => number) => any,
 *     namedObjects?: any, pointerSize?: number }} [extra]
 */
function setup(extra = {}){
    const memory = fakeMemory();
    const kernel = fakeKernel();
    const main = kernel.thread('main');
    /** @type {any} */
    let running = main;
    /** @type {number[]} */
    const signalled = [];
    /** @type {string[]} */
    const traced = [];
    let host = 0;

    const ports = createIoCompletionPorts({
        kernel,
        guest: guestOver(memory.bytes, extra.pointerSize === 8 ? 8 : 4),
        /** @param {number} code */
        setLastError: code=>{
            running.error = code;
        },
        /** @param {any} thread @param {number} code */
        setLastErrorFor: (thread, code)=>{
            thread.error = code;
        },
        currentThread: ()=>running,
        park: ()=>PARKED,
        /** @param {number} handle */
        signalEvent: handle=>signalled.push(handle),
        /** @param {string} text */
        trace: text=>traced.push(text),
        hostTime: ()=>host,
        ...extra,
    });

    return {
        memory, kernel, ports, main, signalled, traced,
        fns: ports.table,
        /** @param {any} thread */
        run(thread){
            running = thread;
        },
        /** Host time, which the hang report is measured in. @param {number} ms */
        elapse(ms){
            host += ms;
            ports.snapshot();
        },
        current: ()=>running,
    };
}

/** A port with nothing bound to it, which is how a work queue is made. */
/** @param {any} fns */
const makePort = fns=>fns.CreateIoCompletionPort.handler([INVALID_HANDLE_VALUE, 0, 0, 0]);

test('a packet posted to a port comes back exactly as it went in', ()=>{
    // The three values are opaque to the system: a pool uses the key to mean
    // whatever it likes, including "stop", and a value we normalise is one it
    // cannot recognise.
    const { fns, memory, main } = setup();
    const port = makePort(fns);

    assert.equal(fns.PostQueuedCompletionStatus.handler([port, 42, 0xabc, 0xdef]), 1);
    assert.equal(
        fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 0]), 1);

    assert.equal(memory.dword(OUT_BYTES), 42);
    assert.equal(memory.dword(OUT_KEY), 0xabc);
    assert.equal(memory.dword(OUT_OVERLAPPED), 0xdef);
    assert.equal(main.error, ERROR_SUCCESS);
});

test('a 64-bit caller\'s key and OVERLAPPED come back whole, eight bytes each', ()=>{
    // A key is often the address of the pool's own object, which a 64-bit
    // program keeps past 4 GiB; so is the OVERLAPPED in an image there.
    const { fns, memory } = setup({ pointerSize: 8 });
    const port = makePort(fns);
    const args = Object.assign([port, 7, 0x2000, 0x3000], { high: [0, 0, 1, 1] });
    // The bridge joins the declared address (lpOverlapped); the key is read whole.
    args[3] = 0x1_0000_3000;
    assert.equal(fns.PostQueuedCompletionStatus.handler(args), 1);
    const [bytes, key, overlapped] = [0x500, 0x508, 0x510];
    assert.equal(fns.GetQueuedCompletionStatus.handler([port, bytes, key, overlapped, 0]), 1);
    assert.equal(memory.dword(bytes), 7);
    assert.deepEqual([memory.dword(key), memory.dword(key + 4)], [0x2000, 1]);
    assert.deepEqual([memory.dword(overlapped), memory.dword(overlapped + 4)], [0x3000, 1]);
});

test('a wait on an empty port parks, and a later post answers it', ()=>{
    // The whole point. A pool that is told "nothing yet" spins at full speed and
    // starves the thread that was about to give it work.
    const { fns, memory, kernel, main, run } = setup();
    const port = makePort(fns);

    assert.equal(
        fns.GetQueuedCompletionStatus.handler(
            [port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, INFINITE]),
        PARKED);
    assert.equal(main.blocked, true);
    assert.equal(main.deadline, null, 'an infinite wait has no deadline to expire on');

    const worker = kernel.thread('worker');
    run(worker);
    fns.PostQueuedCompletionStatus.handler([port, 7, 0x1234, 0x5678]);

    assert.equal(main.blocked, false);
    assert.equal(main.result, 1, 'and its call answers TRUE');
    assert.equal(main.error, ERROR_SUCCESS, 'with the timeout it was told to expect cleared');
    assert.equal(memory.dword(OUT_BYTES), 7);
    assert.equal(memory.dword(OUT_KEY), 0x1234);
    assert.equal(memory.dword(OUT_OVERLAPPED), 0x5678);
});

test('a zero timeout is a poll rather than a wait', ()=>{
    const { fns, memory, main } = setup();
    const port = makePort(fns);
    memory.putDword(OUT_OVERLAPPED, 0xffffffff);

    assert.equal(
        fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 0]), 0);
    assert.equal(main.blocked, false);
    assert.equal(main.error, WAIT_TIMEOUT);
    // A caller reads lpOverlapped to tell a timeout from a failed operation, so
    // a stale pointer there is one it goes on to dereference.
    assert.equal(memory.dword(OUT_OVERLAPPED), 0);
});

test('a wait with a timeout really expires, and its outs are written as it ends', ()=>{
    // What the call owes a wait that ran out is done as the thread resumes, not
    // before it parks: a packet that came meanwhile would be written over.
    const { fns, memory, kernel, main } = setup();
    const port = makePort(fns);
    memory.putDword(OUT_BYTES, 0xdeadbeef);

    fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 500]);
    assert.equal(main.blocked, true);
    assert.equal(main.deadline, 500);

    kernel.advance(499);
    assert.equal(main.blocked, true, 'and not a moment before its time');
    assert.equal(memory.dword(OUT_BYTES), 0xdeadbeef, 'nothing written while it waits');
    assert.notEqual(main.error, WAIT_TIMEOUT, 'nor the error');

    kernel.advance(1);
    assert.equal(main.blocked, false);
    assert.equal(main.result, 0, 'a timeout is FALSE');
    assert.equal(main.error, WAIT_TIMEOUT);
    assert.equal(memory.dword(OUT_BYTES), 0);
});

test('a thread whose wait timed out is off the queue, and spends no packet', ()=>{
    const { fns, kernel, main, run } = setup();
    const port = makePort(fns);

    fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 10]);
    kernel.advance(10);

    const worker = kernel.thread('worker');
    run(worker);
    fns.PostQueuedCompletionStatus.handler([port, 1, 2, 3]);

    // Handed to the thread that had given up, the packet would be consumed by a
    // call that has already answered and read by nobody.
    assert.equal(main.result, 0);
    run(main);
    assert.equal(
        fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 0]), 1,
        'the packet is still there for whoever asks next');
});

test('closing a port wakes what is waiting on it, abandoned rather than timed out', ()=>{
    // A timeout says "ask again", and asking again about a closed handle is a
    // loop that cannot end.
    const { fns, ports, kernel, main, run } = setup();
    const port = makePort(fns);

    fns.GetQueuedCompletionStatus.handler(
        [port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, INFINITE]);
    assert.equal(main.blocked, true);

    const closer = kernel.thread('closer');
    run(closer);
    ports.closed(port, kernel.handles.close(port));

    assert.equal(main.blocked, false);
    assert.equal(main.result, 0);
    assert.equal(main.error, ERROR_ABANDONED_WAIT_0);
});

test('a finished operation fills its OVERLAPPED and signals its event', ()=>{
    const { fns, ports, memory, signalled } = setup();
    const port = makePort(fns);
    const file = 0x40;
    fns.CreateIoCompletionPort.handler([file, port, 0xfeed, 0]);
    // OVERLAPPED: Internal, InternalHigh, Offset, OffsetHigh, hEvent.
    memory.putDword(OVERLAPPED + 16, 0x99);

    assert.equal(ports.completed(file, 128, OVERLAPPED), true);
    assert.equal(memory.dword(OVERLAPPED), 0, 'Internal is the operation\'s status');
    assert.equal(memory.dword(OVERLAPPED + 4), 128, 'InternalHigh is what it transferred');
    assert.deepEqual(signalled, [0x99]);

    assert.equal(
        fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 0]), 1);
    assert.equal(memory.dword(OUT_KEY), 0xfeed, 'and the packet carries the port\'s own key');
    assert.equal(memory.dword(OUT_OVERLAPPED), OVERLAPPED);
});

test('an operation that failed posts all the same, and its packet answers FALSE', ()=>{
    // A pipe read cancelled or broken: the OVERLAPPED holds the status, the
    // event is set, and GetQueuedCompletionStatus dequeues it as FALSE with
    // the status's Win32 error, the OVERLAPPED written so the caller knows which.
    const { fns, ports, memory, main } = setup();
    const port = makePort(fns);
    const file = 0x40;
    fns.CreateIoCompletionPort.handler([file, port, 7, 0]);
    assert.equal(ports.completed(file, 0, OVERLAPPED, 0xc0000120), true);
    assert.equal(memory.dword(OVERLAPPED), 0xc0000120);
    assert.equal(
        fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 0]), 0);
    assert.equal(main.error, 995, 'ERROR_OPERATION_ABORTED');
    assert.equal(memory.dword(OUT_OVERLAPPED), OVERLAPPED);
    assert.equal(ports.completed(file, 4, OVERLAPPED, 0, { port: true }), false,
        'a completion mode that skips the port');
});

test('a file bound to a thread pool I/O object hands it its completions, not a port', ()=>{
    const { ports, memory } = setup();
    /** @type {any[]} */
    const taken = [];
    assert.equal(ports.bindSink(0x40, packet=>taken.push(packet)), true);
    assert.equal(ports.completed(0x40, 8, OVERLAPPED, 0xc0000120), true);
    assert.deepEqual(taken, [{ transferred: 8, key: 0, overlapped: OVERLAPPED,
        status: 0xc0000120, error: 995 }]);
    assert.equal(memory.dword(OVERLAPPED + 4), 8, 'the OVERLAPPED finished as ever');
    assert.equal(ports.bindSink(0x40, null), true);
    assert.equal(ports.completed(0x40, 8, OVERLAPPED), false, 'let go');
});

test('an operation on a handle bound to nothing posts nothing, and is not an error', ()=>{
    const { ports, memory } = setup();
    assert.equal(ports.completed(0x40, 8, OVERLAPPED), false);
    assert.equal(memory.dword(OVERLAPPED + 4), 8, 'the OVERLAPPED is still finished');
});

test('a closed file handle takes its port association with it', ()=>{
    // Handle numbers are recycled: an association that outlives its handle sends
    // the next file's completions into somebody else's port.
    const { fns, ports, kernel } = setup();
    const port = makePort(fns);
    const file = kernel.handles.open('file', { path: 'C:\\A' });
    fns.CreateIoCompletionPort.handler([file, port, 1, 0]);

    ports.closed(file, kernel.handles.close(file));
    assert.equal(ports.completed(file, 4, OVERLAPPED), false);
});

test('a closed port takes the associations that named it', ()=>{
    const { fns, ports, kernel } = setup();
    const port = makePort(fns);
    const file = kernel.handles.open('file', { path: 'C:\\A' });
    fns.CreateIoCompletionPort.handler([file, port, 1, 0]);

    ports.closed(port, kernel.handles.close(port));
    assert.equal(ports.completed(file, 4, OVERLAPPED), false);
});

test('a port that is not one, and a binding of nothing, are refused', ()=>{
    const { fns, main } = setup();
    assert.equal(fns.GetQueuedCompletionStatus.handler([0x1234, 0, 0, 0, 0]), 0);
    assert.equal(main.error, ERROR_INVALID_HANDLE);

    const port = makePort(fns);
    assert.equal(fns.CreateIoCompletionPort.handler([INVALID_HANDLE_VALUE, port, 0, 0]), 0);
    assert.equal(main.error, ERROR_INVALID_PARAMETER);
});

test('a wait long enough to be a hang says so, once, and only then', ()=>{
    // Parked threads and a quiet machine look exactly like work being done. The
    // clock is the host's on purpose: a machine whose every thread is on a port
    // has no deadline to move the guest's clock to, so guest time stops at
    // precisely the moment the report becomes worth having.
    const { fns, ports, traced, elapse } = setup();
    const port = makePort(fns);
    fns.GetQueuedCompletionStatus.handler(
        [port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, INFINITE]);
    assert.deepEqual(ports.snapshot().map(wait=>wait.thread), ['main']);
    assert.deepEqual(traced, [], 'a wait of its own is not news');

    elapse(10_000);
    assert.equal(ports.snapshot().length, 1);
    assert.equal(traced.length, 1);
    assert.match(traced[0], /main.*completion port/);

    elapse(10_000);
    assert.equal(traced.length, 1, 'and it is said once, not on every look');
});

/**
 * The file surface with a port beside it: what an overlapped read or write owes
 * when it finishes, which is where the packet a pool waits on comes from.
 *
 * @param {{ read?: (offset: number, length: number) => any }} [behaviour]
 */
function fileSetup(behaviour = {}){
    const base = setup();
    const { memory, kernel, ports } = base;
    /** @type {Map<string, Uint8Array>} */
    const contents = new Map([['C:\\GAME\\DATA', Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])]]);

    /** @param {{ path: string }} node @param {number} offset @param {number} length */
    const readData = (node, offset, length)=>/** @type {Uint8Array | Promise<Uint8Array>} */ (
        behaviour.read
            ? behaviour.read(offset, length)
            : /** @type {any} */ (contents.get(node.path)).slice(offset, offset + length));
    const files = {
        /** @param {string} path */
        stat: path=>contents.has(path)
            ? { exists: true, isDirectory: false, size: /** @type {any} */ (contents.get(path)).length }
            : (path === 'C:\\GAME' ? { exists: true, isDirectory: true, size: 0 } : null),
        /** @param {string} path @param {any} mode */
        open(path, mode){
            if (!contents.has(path) && !mode.create)
            {
                return null;
            }
            if (!contents.has(path))
            {
                contents.set(path, new Uint8Array(0));
            }
            return { path };
        },
        /** @type {(node: { path: string }, offset: number, length: number) => Uint8Array | Promise<Uint8Array>} */
        read: readData,
        /**
         * Through `read` as it is when called: a test may put another in its place.
         *
         * @param {{ path: string }} node @param {number} offset @param {number} length
         * @param {(bytes: Uint8Array, at: number) => void} put
         * @returns {number | Promise<number>}
         */
        readInto(node, offset, length, put){
            return readIntoBy(this.read)(node, offset, length, put);
        },
        /** @param {{ path: string }} node @param {number} offset @param {Uint8Array} bytes */
        write(node, offset, bytes){
            const held = /** @type {any} */ (contents.get(node.path));
            const grown = new Uint8Array(Math.max(held.length, offset + bytes.length));
            grown.set(held);
            grown.set(bytes, offset);
            contents.set(node.path, grown);
            return bytes.length;
        },
        truncate: ()=>{},
        close: ()=>{},
        remove: ()=>true,
        mkdir: ()=>true,
        rename: ()=>true,
        list: ()=>[],
        currentDirectory: ()=>'C:\\GAME',
        setCurrentDirectory: ()=>{},
    };

    const fns = createFileFunctions({
        guest: memory.guest,
        heap: NO_HEAP,
        files: /** @type {any} */ (files),
        /** @param {number} code */
        setLastError: code=>{
            base.current().error = code;
        },
        writeConsole: ()=>{},
        handles: kernel.handles,
        currentThread: ()=>base.current(),
        /** @param {any} thread @param {number} code */
        setLastErrorFor: (thread, code)=>{
            thread.error = code;
        },
        ports: {
            /** @param {number} overlapped */
            offsetOf: overlapped=>ports.offsetOf(overlapped),
            /** @param {number} file @param {number} n @param {number} overlapped */
            completed: (file, n, overlapped)=>ports.completed(file, n, overlapped),
            /** @param {number} handle @param {any} object */
            closed: (handle, object)=>ports.closed(handle, object),
        },
    });

    memory.putString(NAME, 'C:\\GAME\\DATA');
    // GENERIC_READ | GENERIC_WRITE, OPEN_ALWAYS.
    const file = fns.CreateFileA.handler([NAME, 0xc0000000, 0, 0, 4, 0, 0]);
    return { ...base, files: fns, contents, file };
}

test('an overlapped read posts a packet carrying the port key and the OVERLAPPED', ()=>{
    const { files, fns, memory, file } = fileSetup();
    const port = makePort(fns);
    fns.CreateIoCompletionPort.handler([file, port, 0x1111, 0]);
    memory.putDword(OVERLAPPED + 8, 4);   // Offset: where the read is to start.

    assert.equal(files.ReadFile.handler([file, BUFFER, 4, OUT_COUNT, OVERLAPPED]), 1);
    assert.deepEqual([...memory.bytes.slice(BUFFER, BUFFER + 4)], [5, 6, 7, 8],
        'the position comes out of the OVERLAPPED, not the file pointer');
    assert.equal(memory.dword(OUT_COUNT), 4);

    assert.equal(
        fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 0]), 1);
    assert.equal(memory.dword(OUT_BYTES), 4);
    assert.equal(memory.dword(OUT_KEY), 0x1111);
    assert.equal(memory.dword(OUT_OVERLAPPED), OVERLAPPED);
});

test('an overlapped write owes the same packet', ()=>{
    // A save written through a pool hangs just as hard as a read: the worker
    // waits on the packet, whatever the operation was.
    const { files, fns, memory, contents, file } = fileSetup();
    const port = makePort(fns);
    fns.CreateIoCompletionPort.handler([file, port, 0x2222, 0]);
    memory.bytes.set([0xaa, 0xbb], BUFFER);
    memory.putDword(OVERLAPPED + 8, 2);

    assert.equal(files.WriteFile.handler([file, BUFFER, 2, OUT_COUNT, OVERLAPPED]), 1);
    assert.deepEqual([...(/** @type {any} */ (contents.get('C:\\GAME\\DATA')).slice(2, 4))],
        [0xaa, 0xbb]);
    assert.equal(
        fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 0]), 1);
    assert.equal(memory.dword(OUT_KEY), 0x2222);
    assert.equal(memory.dword(OUT_OVERLAPPED), OVERLAPPED);
});

test('a read that fails after parking answers with an error of its own', async()=>{
    // FALSE over whatever code the slot happened to hold is an answer the caller
    // cannot read -- and by the time the read fails, the running thread is
    // somebody else and the ordinary slot names the wrong one.
    const { files, main, file, run, kernel } = fileSetup({
        read: ()=>Promise.reject(new Error('the block never arrived')),
    });
    main.error = 997;   // ERROR_IO_PENDING, the code that reads as "wait for it".

    const answer = files.ReadFile.handler([file, BUFFER, 4, OUT_COUNT, 0]);
    run(kernel.thread('somebody-else'));
    assert.equal(await answer, 0);
    assert.equal(main.error, ERROR_IO_DEVICE, 'on the thread that asked, not the one running');
});

test('a read on a handle bound to no port still reads', ()=>{
    const { files, memory, file } = fileSetup();
    assert.equal(files.ReadFile.handler([file, BUFFER, 3, OUT_COUNT, 0]), 1);
    assert.equal(memory.dword(OUT_COUNT), 3);
});

test('a packet one front door queues the other takes: native and Win32 over one port', ()=>{
    // NtSetIoCompletion's packet carries its caller's status, which the native
    // dequeue hands back in the IO_STATUS_BLOCK; a Win32 dequeue of a failing
    // one answers FALSE.
    const { fns, memory } = setup();
    const natives = /** @type {any} */ (fns.CreateIoCompletionPort).natives;
    const port = makePort(fns);
    const STATUS_ACCESS_DENIED = 0xc0000022;

    assert.equal(natives.NtSetIoCompletion.handler([port, 0xabc, 0xdef, 0, 42]), 0);
    assert.equal(natives.NtSetIoCompletion.handler([port, 1, 2, STATUS_ACCESS_DENIED, 3]), 0);
    assert.equal(natives.NtQueryIoCompletion.handler([port, 0, 0x500, 4, 0]), 0);
    assert.equal(memory.dword(0x500), 2, 'two packets queued');
    assert.equal(fns.GetQueuedCompletionStatus.handler(
        [port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 0]), 1);
    assert.deepEqual([memory.dword(OUT_BYTES), memory.dword(OUT_KEY)], [42, 0xabc]);
    assert.equal(fns.GetQueuedCompletionStatus.handler(
        [port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 0]), 0, 'a failed status answers FALSE');

    fns.PostQueuedCompletionStatus.handler([port, 7, 0x11, 0x22]);
    assert.equal(natives.NtRemoveIoCompletion.handler([port, 0x510, 0x514, 0x518, 0]), 0);
    assert.deepEqual([memory.dword(0x510), memory.dword(0x514), memory.dword(0x518),
        memory.dword(0x51c)], [0x11, 0x22, 0, 7], 'key, overlapped, status, bytes');
});

test('a native port call on a handle of another kind is a type mismatch, on none an invalid'
    + ' handle', ()=>{
    // NtRemoveIoCompletion on an event's handle: STATUS_OBJECT_TYPE_MISMATCH,
    // which is how a caller tells a wrong object from a closed handle.
    const { fns, kernel } = setup();
    const natives = /** @type {any} */ (fns.CreateIoCompletionPort).natives;
    const event = kernel.handles.open('event', {});
    assert.equal(natives.NtRemoveIoCompletion.handler([event, 0x510, 0x514, 0x518, 0]) >>> 0,
        0xc0000024, 'STATUS_OBJECT_TYPE_MISMATCH');
    assert.equal(natives.NtRemoveIoCompletion.handler([0x7ff0, 0x510, 0x514, 0x518, 0]) >>> 0,
        0xc0000008, 'STATUS_INVALID_HANDLE');
});

test('a port is signalled while a packet waits, and the last thread to wait is woken first', ()=>{
    const { fns, kernel, main, run } = setup();
    const port = makePort(fns);
    const object = kernel.handles.resolve(port, 'iocp');
    assert.equal(object.runOwned, true, 'the port owns its event without a guest event slot');
    assert.equal(object.signalled, false);
    fns.PostQueuedCompletionStatus.handler([port, 0, 1, 0]);
    assert.equal(object.signalled, true, 'a wait on the handle is satisfied');
    fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, 0]);
    assert.equal(object.signalled, false, 'and empty again');

    const second = kernel.thread('second');
    fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, INFINITE]);
    run(second);
    fns.GetQueuedCompletionStatus.handler([port, 0x530, 0x534, 0x538, INFINITE]);
    run(main);
    fns.PostQueuedCompletionStatus.handler([port, 0, 2, 0]);
    assert.equal(second.blocked, false, 'the latest waiter, as Windows wakes them');
    assert.equal(main.blocked, true);
});

test('a handle opened for synchronous I/O is bound to no port', ()=>{
    // Windows refuses it with ERROR_INVALID_PARAMETER, and the native
    // FileCompletionInformation with STATUS_INVALID_PARAMETER: nothing it does
    // completes later, so nothing would ever reach the port.
    const SYNC = 0x88;
    const ASYNC = 0x8c;
    const { fns, ports, main } = setup({ synchronous: handle=>handle === SYNC });
    const port = makePort(fns);
    assert.equal(fns.CreateIoCompletionPort.handler([SYNC, port, 1, 0]), 0);
    assert.equal(main.error, ERROR_INVALID_PARAMETER);
    assert.equal(fns.CreateIoCompletionPort.handler([SYNC, 0, 1, 0]), 0, 'nor a new port');
    assert.equal(ports.bind(SYNC, port, 1), 'synchronous');
    assert.equal(ports.bind(ASYNC, port, 1), true);
});

test('a native call\'s packet carries its ApcContext as the completion value', ()=>{
    const FILE = 0x90;
    const { fns, ports, memory } = setup();
    const port = makePort(fns);
    assert.equal(ports.posted(FILE, 3, 0, 0xc0de), false, 'a handle bound to nothing');
    ports.bind(FILE, port, 0x55);
    assert.equal(ports.posted(FILE, 3, 0, 0xc0de), true);
    assert.equal(fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED,
        0]), 1);
    assert.deepEqual([memory.dword(OUT_BYTES), memory.dword(OUT_KEY), memory.dword(OUT_OVERLAPPED)],
        [3, 0x55, 0xc0de]);
});

test('a 64-bit completion key bound with a file comes back whole', ()=>{
    const FILE = 0x90;
    const KEY = 0x1_4000_0010;
    const { fns, ports, memory } = setup({ pointerSize: 8 });
    const port = makePort(fns);
    ports.bind(FILE, port, KEY);
    ports.posted(FILE, 3, 0, 0xc0de);
    const [bytes, key, overlapped] = [0x100, 0x108, 0x110];
    assert.equal(fns.GetQueuedCompletionStatus.handler([port, bytes, key, overlapped, 0]), 1);
    assert.equal(new DataView(memory.bytes.buffer).getBigUint64(key, true), BigInt(KEY));
});

test('an alertable dequeue takes queued packets at once, and only a wait is the APC\'s', ()=>{
    // Windows removes an entry that is there; a user APC ends only the wait the
    // call would make: FALSE with WAIT_IO_COMPLETION, the packets left alone.
    /** @type {{ answer?: () => number }} */
    const seen = {};
    const { fns, memory, main } = setup({
        alertably: (alertable, wait, answer)=>{
            seen.answer = answer;
            return 'apc';
        },
    });
    const port = makePort(fns);
    const ENTRIES = 0x200;
    const REMOVED = 0x300;
    assert.equal(fns.GetQueuedCompletionStatusEx.handler([port, ENTRIES, 4, REMOVED, 0, 1]),
        'apc', 'nothing queued: the wait is the APC\'s');
    assert.equal(seen.answer?.(), 0);
    assert.equal(main.error, 0xc0, 'WAIT_IO_COMPLETION');
    fns.PostQueuedCompletionStatus.handler([port, 7, 1, 2]);
    assert.equal(fns.GetQueuedCompletionStatusEx.handler([port, ENTRIES, 4, REMOVED, 0, 1]), 1,
        'a packet there is taken');
    assert.equal(memory.dword(REMOVED), 1);

    // A taker whose wait an APC ended is not handed the next packet.
    fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED, INFINITE]);
    main.blocked = false;
    fns.PostQueuedCompletionStatus.handler([port, 9, 1, 2]);
    assert.equal(main.result, null, 'the alerted thread is not woken with it');
    assert.equal(fns.GetQueuedCompletionStatus.handler([port, OUT_BYTES, OUT_KEY, OUT_OVERLAPPED,
        0]), 1, 'the packet waits on the port');
    assert.equal(memory.dword(OUT_BYTES), 9);
});

test('a port made by name is opened again by it; another name, or none, finds nothing', ()=>{
    const namedObjects = createNamedObjects();
    const { memory, kernel, fns } = setup({ namedObjects });
    const natives = /** @type {any} */ (fns.CreateIoCompletionPort).natives;
    const view = new DataView(memory.bytes.buffer);
    /** An OBJECT_ATTRIBUTES at 0x800 naming `name`. @param {string} name */
    const attributes = name=>{
        view.setUint32(0x800, 24, true);
        view.setUint32(0x804, 0, true);
        view.setUint32(0x808, 0x820, true);
        view.setUint32(0x80c, 0, true);
        view.setUint16(0x820, name.length * 2, true);
        view.setUint32(0x824, 0x840, true);
        [...name].forEach((c, i)=>view.setUint16(0x840 + i * 2, c.charCodeAt(0), true));
        return 0x800;
    };
    const name = '\\Sessions\\1\\BaseNamedObjects\\port';
    assert.equal(natives.NtCreateIoCompletion.handler([0x900, 0, attributes(name), 0]), 0);
    const made = memory.dword(0x900);
    assert.equal(natives.NtCreateIoCompletion.handler([0x904, 0, attributes(name), 0]) >>> 0,
        0xc0000035, 'STATUS_OBJECT_NAME_COLLISION');
    assert.equal(natives.NtOpenIoCompletion.handler([0x904, 0, attributes(name)]), 0);
    assert.equal(kernel.handles.resolve(memory.dword(0x904)), kernel.handles.resolve(made),
        'the same port');
    assert.equal(namedObjects.nameOf(kernel.handles.resolve(made)), 'port');
    assert.equal(natives.NtOpenIoCompletion.handler([0x904, 0,
        attributes('\\Sessions\\1\\BaseNamedObjects\\none')]) >>> 0, 0xc0000034,
    'STATUS_OBJECT_NAME_NOT_FOUND');
    assert.equal(natives.NtOpenIoCompletion.handler([0x904, 0,
        attributes('\\Elsewhere\\port')]) >>> 0, 0xc000003a, 'STATUS_OBJECT_PATH_NOT_FOUND');
});
