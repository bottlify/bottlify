/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { logHost } from '../../log/testing.fixture.js';
import { accessorsOver, NO_HEAP } from '../../win32/common/guest.fixture.js';
import { createGuest } from '../../win32/common/guest.js';
import { createDriveFunctions } from '../../win32/kernel32/drives.js';
import { CLOSE_HANDLE, createFileFunctions } from '../../win32/kernel32/files.js';
import { createIoCompletionPorts } from '../../win32/kernel32/iocp.js';
import { encodeOem } from '../../win32/kernel32/locale.js';
import { createMappingFunctions } from '../../win32/kernel32/mapping.js';
import { createNamedObjects } from '../../win32/kernel32/named-objects.js';
import { createNamedPipes } from '../../win32/kernel32/pipes.js';
import { createThreadingFunctions } from '../../win32/kernel32/threading.js';
import { createVolume } from '../../win32/kernel32/vfs.js';
import { createMemoryStore } from '../internal/memory-store.fixture.js';
import { createFilesystemModule } from '../module.js';
import { SOURCE_SHA256 } from './files.bytes.js';
import { createFileTree, openFileKernel, openFileTree } from './files.js';

const FOUR = 2 ** 32;
const REGION = 0x90000;
const NOW = 1712345678123;
const PAGE = 4096;
const NAME = 0x200;
const OA = 0x600;
const HANDLE = 0x900;
const BLOCK = 0xb00;
const COUNT = 0xc00;
const OFFSET = 0xd00;
const OUT = 0xe01;
const DATA = 65529;
const END = 0x12000;
const ERROR = 0x13000;
const FRAME = 0x14000;
const PACKET = 0x15000;
const CATALOG = 0x16000;
const BODY = 0x23000;
const VIEW = 0x30000;
const OTHER = 0x40000;
const ORACLE = 0x60000;
const POLL = END + 16;
const PATH = 'C:\\Data\\pack.bin';
const ACCESS = 0xc0110000;
const BAD = 0xffffffff;
const KEEP = 0x77aa5599;
const KEY = 0x391a;
const EVENT = 0x30c;
const APC = 0x4510;
const PID = 31;
const TID = 51;

/** @param {number} n */
const pair = n=>[n >>> 0, Math.floor(n / FOUR) >>> 0];

/** @typedef {number | number[]} Arg */
/** @typedef {Record<string, { handler: (args: number[]) => unknown }>} Handlers */
/** @typedef {{ runOwned: boolean, manualReset: boolean, signalled: boolean,
 *     name: string }} PortEvent */

/** @param {4 | 8} width @param {4 | 8} backing */
async function setup(width, backing){
    const reserve = backing === 8 ? FOUR : REGION * 2;
    const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 6 });
    assert.equal(run.address, backing === 8 ? 'i64' : 'i32');
    const owner = createFileTree(run, 32);
    const tree = openFileTree(run, owner.place);
    const k = tree.numbers;
    const space = run.place(reserve, { reaching: true, name: 'fsdata' });
    const base = backing === 4 ? Math.ceil(space / PAGE) * PAGE
        : width === 4 ? FOUR + 65536 : FOUR - 65536;
    run.reach(space, base - space, base - space + REGION);
    const buffer = bufferReaching(run.memory, base + REGION);
    const bytes = new Uint8Array(buffer, base, REGION);
    const memory = bytes.subarray(ORACLE, ORACLE + 0x24000);
    const frame = new Uint32Array(buffer, base + FRAME, k.K_BYTES / 4);
    const packet = new Uint32Array(buffer, base + PACKET, k.COMPLETION_BYTES / 4);
    const view = new DataView(buffer, base, REGION);
    const actual = bytes.subarray(0, END);
    bytes.fill(0xcc);
    if (backing === 8)
    {
        assert.ok(frame.byteOffset > FOUR && base + BODY > FOUR);
        assert.equal(base + DATA < FOUR && base + DATA + 8 > FOUR, width === 8);
    }
    /** @param {number} at @param {number} n @param {number} [ready] */
    const span = (at, n, ready = n)=>[...pair(base + at), n, ready];
    const cat = span(CATALOG, k.CATALOG_BYTES);
    frame.fill(0);
    frame.set(cat);
    assert.equal(tree.media(k.DRIVE_INIT, 67, 0, 0, 0, ...span(FRAME, k.MEDIA_BYTES)), 1);
    assert.equal(tree.media(k.BIND_DRIVE, 67, 0, 0, 0, ...span(FRAME, k.MEDIA_BYTES)), 1);
    const upper = width === 8 ? FOUR : 0;
    const guest = createGuest(accessorsOver(memory, [], 0, upper, [], width === 8), width);
    guest.run = run;
    const oa = upper + OA;
    /** @param {number} start @param {number} n */
    const mirror = (start, n)=>actual.set(memory.subarray(start, start + n), start);
    /** @param {string} text */
    function name(text){
        guest.setText(NAME, text, true);
        mirror(NAME, 2 * (text.length + 1));
        return span(NAME, 2 * (text.length + 1));
    }
    const source = name(PATH.slice(3));
    guest.set64(OFFSET, 2 * PAGE);
    mirror(OFFSET, 8);
    source[2] -= 2;
    source[3] -= 2;
    frame.set([...source, ...span(OFFSET, 8)]);
    assert.equal(tree.media(k.SOURCE_FILE, 1, 0, ...pair(NOW),
        ...span(FRAME, k.MEDIA_BYTES)), 1);
    tree.dispose();
    const entry = openFileKernel(run, owner.place, TID, width, PID, TID);
    const peer = openFileKernel(run, owner.place, 52, width, PID, 52);
    const other = openFileKernel(run, owner.place, 53, width, 32, 53);
    assert.throws(()=>openFileKernel(run, owner.place, 54, width === 4 ? 8 : 4, PID, 54));
    const [low, high] = pair(base + FRAME);
    /** @type {Worker[]} */
    const workers = [];
    /** @param {number} pid @param {number} tid */
    async function attach(pid, tid){
        const worker = new Worker(new URL('./process-worker.fixture.js', import.meta.url), {
            workerData: { pid, tid, low, high, width, place: owner.place, memory: run.memory },
        });
        workers.push(worker);
        assert.deepEqual(await once(worker, 'message'), ['ready']);
    }
    /** @param {number} index @param {number} op @param {number} [unit] */
    async function remote(index, op, unit = 2){
        const worker = workers[index];
        const answer = once(worker, 'message');
        worker.postMessage([op, unit]);
        assert.deepEqual(await answer, [op === k.SOURCE_DIR ? 1 : 0]);
    }
    /** @param {Arg[]} args @param {number} [issue] @param {number[]} [grant]
     * @param {number} [expect] */
    function prepare(args, issue = 0, grant = [], expect = 0){
        frame.fill(0);
        args.forEach((v, i)=>frame.set(typeof v === 'number' ? pair(v) : v, 4 * i));
        frame.set(span(ERROR, 4), k.K_ERROR);
        frame.set(grant, k.K_GRANT);
        frame.set(pair(NOW), k.K_STAMP);
        frame[k.K_NEW] = issue;
        frame[k.K_EXPECT] = expect;
        frame.fill(KEEP, k.K_RETURN);
        view.setUint32(ERROR, KEEP, true);
    }
    /** @param {number} op @param {typeof entry} [link] @param {number} [unit] */
    const send = (op, link = entry, unit = 2)=>link.thunk(link.word, link.slots, link.local,
        link.lifetime, op, unit, ...span(FRAME, k.K_BYTES));
    const value = ()=>frame[k.K_RETURN] + FOUR * frame[k.K_RETURN + 1];
    const last = ()=>view.getUint32(ERROR, true);
    /** @param {number} op @param {typeof entry} [link] @param {number} [unit] */
    function call(op, link = entry, unit = 2){
        assert.equal(send(op, link, unit), 0, String(op));
        return value();
    }
    /** @param {number} op @param {number} code @param {number[]} [reply]
     * @param {typeof entry} [link] */
    function refuse(op, code, reply = [], link = entry){
        const before = bytes.slice();
        new Uint32Array(before.buffer, FRAME, k.K_BYTES / 4).set(reply, k.K_REPLY);
        const here = bufferReaching(run.memory, link.local * 4 + link.bytes);
        const treeBytes = new Uint8Array(here, entry.word * 4, owner.bytes);
        const privateBytes = new Uint8Array(here, link.local * 4, link.bytes);
        const saved = treeBytes.slice();
        const work = privateBytes.slice();
        for (let i = 0; i < 2; i++)
        {
            assert.equal(send(op, link), code, String(op));
            assert.deepEqual(bytes, before);
            assert.deepEqual(treeBytes, saved);
            assert.deepEqual(privateBytes, work);
        }
    }
    prepare([]);
    frame.set(cat, k.K_CATALOG);
    assert.equal(send(k.K_ADOPT_DRIVE), 0);
    assert.ok(bytes.subarray(CATALOG, CATALOG + k.CATALOG_BYTES).every(b=>b === 0));
    refuse(k.K_DRIVES, k.BAD_RANGE);
    // cold: one run and its attachments, shared by every transition in this program.
    return { width, run, k, base, bytes, actual, memory, frame, packet, guest, name, mirror, oa,
        entry, peer, other, prepare, span, call, send, value, last, refuse, attach, remote,
        /** @param {boolean} complete */
        async close(complete){
            for (const worker of workers)
            {
                if (worker.threadId === -1)
                {
                    continue;
                }
                const exited = once(worker, 'exit');
                worker.postMessage([0, 0]);
                assert.deepEqual(await exited, [0]);
            }
            other.dispose();
            peer.dispose();
            entry.dispose();
            if (complete)
            {
                owner.dispose();
            }
            run.give(space);
            run.close();
        } };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Trial */

/** @param {Trial} h @param {Uint8Array} body */
async function reference(h, body){
    const { guest, width, k, memory, actual } = h;
    const writable = createMemoryStore({ 'Data\\pack.bin': body.slice() });
    const layer = createFilesystemModule();
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW,
        drives: { C: { writable } } }, await logHost());
    const files = createVolume(fs, async()=>assert.fail('unexpected reference miss'));
    assert.equal(files.setModified(PATH, NOW), true);
    const id = files.fileId(PATH);
    let error = KEEP;
    /** @param {number} code */
    const setLastError = code=>{ error = code; };
    const handles = createHandleTable();
    /** @type {number[]} */
    const events = [];
    /** @type {number[][]} */
    const callbacks = [];
    const ports = createIoCompletionPorts({ guest, pointerSize: width,
        kernel: {
            handles, onTimeout: ()=>{},
            // cold: the reference port creates its own manual-reset event at setup.
            /** @param {PortEvent} options */
            createEvent: options=>({ ...options }),
            /** @param {{ signalled: boolean }} event */
            setEvent(event){
                event.signalled = true;
            },
            /** @param {{ signalled: boolean }} event */
            resetEvent(event){
                event.signalled = false;
            },
        },
        setLastError, setLastErrorFor: (_, code)=>setLastError(code), currentThread: ()=>TID,
        park: ()=>assert.fail('unexpected park'), signalEvent: event=>events.push(event) });
    const pipes = createNamedPipes({ guest, pointerSize: width, run: h.run, handles,
        kernel: { handles, onTimeout: ()=>{} }, setLastError,
        setLastErrorFor: (_, code)=>setLastError(code), currentThread: ()=>TID,
        park: ()=>assert.fail('unexpected pipe wait') });
    const namedObjects = createNamedObjects();
    const maps = createMappingFunctions({ guest, pointerSize: width, namedObjects, handles,
        setLastError, handleAccess: handle=>handles.access(handle), allocate: ()=>0,
        allocateAt: ()=>true, mapFile: ()=>false, own: ()=>true, back: ()=>true, release: ()=>{},
        files: {
            read: (node, at, n)=>files.read(node, at, n),
            readInto: (node, at, n, write)=>files.readInto(node, at, n, write),
            write: (node, at, data)=>files.write(node, at, data),
            whenHere: action=>files.whenHere(volume=>action(volume)),
            size: node=>fs.size(node), grow: (node, size)=>files.truncateOrFetch(node, size),
            placeOf: node=>files.placeOf(node), placeNow: node=>files.placeNow(node),
            section: (node, kind)=>files.section(node, kind), retain: node=>files.retain(node),
            close: node=>files.close(node),
        } });
    const api = createFileFunctions({ guest, pointerSize: width, heap: NO_HEAP, handles,
        files: /** @type {Parameters<typeof createFileFunctions>[0]['files']} */ (files),
        namedObjects, setLastError, ports, pipes, writeConsole: ()=>{},
        currentThread: ()=>TID, setEvent: event=>events.push(event),
        queueApc: (tid, routine, args)=>callbacks.push([tid, routine, ...args]) });
    const native = /** @type {{ natives: Handlers }} */ (
        /** @type {unknown} */ (api.CreateFileW)).natives;
    const threading = createThreadingFunctions({ guest, pointerSize: width, kernel: { handles },
        namedObjects, setLastError, park: ()=>assert.fail('unexpected wait'),
        currentThread: ()=>TID, handleType: handle=>handles.typeOf(handle),
        retainNode: node=>files.retain(node), close: handle=>api[CLOSE_HANDLE](handle) });
    const drives = createDriveFunctions({ guest, pointerSize: width, drives: ()=>['C'],
        currentDirectory: ()=>files.currentDirectory(), setLastError,
        stat: path=>files.stat(path), handles });
    /** @param {number} op @param {unknown} response @param {number} [unit]
     * @param {number} [worker] */
    async function compare(op, response, unit = 2, worker = -1){
        const expected = Number(await response) >>> 0;
        if (op === k.NT_CREATE || op === k.NT_OPEN)
        {
            h.frame[k.K_NEW] = expected ? 0x400040 : Number(guest.ptr(HANDLE));
        }
        if (op === k.K_CREATE || op === k.K_FIRST || op === k.K_SECTION)
        {
            h.frame[k.K_NEW] = expected === BAD ? 0x400040 : expected;
        }
        if (op === k.K_DUP)
        {
            h.frame[k.K_NEW] = Number(guest.ptr(HANDLE));
        }
        if (worker >= 0)
        {
            await h.remote(worker, op, unit);
        }
        else
        {
            h.call(op, h.entry, unit);
        }
        assert.equal(h.value(), expected, 'result for ' + op);
        assert.equal(h.last(), error, 'last error for ' + op);
        assert.deepEqual(actual, memory.subarray(0, END), 'guest bytes for ' + op);
        error = KEEP;
        return expected;
    }
    /** @param {number} port */
    function dequeue(port){
        const poll = ports.table.GetQueuedCompletionStatus.handler;
        assert.equal(poll([port, POLL, POLL + 8, POLL + 16, 0]), 1);
        assert.equal(h.packet[17], guest.u32(POLL));
        assert.equal(h.packet[6], port);
        assert.equal(h.packet[8] + FOUR * h.packet[9], guest.ptr(POLL + 8));
        assert.equal(h.packet[12] + FOUR * h.packet[13], guest.ptr(POLL + 16));
        assert.equal(poll([port, POLL, POLL + 8, POLL + 16, 0]), 0);
        assert.equal(error, 258);
        error = KEEP;
    }
    // cold: one reference volume with the real native, Win32 and port tables.
    return { api, native, drives, maps, ports, pipes, compare, dequeue, events, callbacks,
        files, id, threading, handles,
        dispose: ()=>layer.dispose() };
}

/** @typedef {Awaited<ReturnType<typeof reference>>} Oracle */

/** @param {Trial} h @param {Oracle} js */
async function namespace(h, js){
    const { k, guest, prepare, frame, name, mirror, span, call, other } = h;
    const { api, drives, compare } = js;
    await h.attach(PID, 61);
    await h.attach(32, 62);
    const dir = 'C:\\Café';
    const source = name(dir.slice(3));
    frame.fill(0);
    frame.set(source);
    frame[2] -= 2;
    frame[3] -= 2;
    await h.remote(0, k.SOURCE_DIR, 2);
    name(dir);
    assert.equal(await api.CreateDirectoryW.handler([NAME, 0]), 1);
    prepare([name(dir)]);
    await compare(k.K_ATTRIBUTES, api.GetFileAttributesW.handler([NAME]), 2, 1);
    prepare([]);
    await compare(k.K_OEM, api.SetFileApisToOEM.handler(), 2, 0);
    prepare([]);
    await compare(k.K_IS_ANSI, api.AreFileApisANSI.handler());
    prepare([]);
    assert.equal(call(k.K_IS_ANSI, other), 1);
    const encoded = encodeOem(dir + '\0');
    guest.setBytes(NAME, encoded);
    mirror(NAME, encoded.length);
    prepare([span(NAME, encoded.length)]);
    await compare(k.K_CHDIR, api.SetCurrentDirectoryA.handler([NAME]), 1, 0);
    for (const n of [2, 64])
    {
        prepare([n, span(OUT, n)]);
        await compare(k.K_CURRENT, api.GetCurrentDirectoryA.handler([n, OUT]), 1);
        prepare([n, span(OUT, n * 2)]);
        await compare(k.K_CURRENT, api.GetCurrentDirectoryW.handler([n, OUT]), 2, 0);
    }
    prepare([0, 0]);
    assert.equal(call(k.K_CURRENT, other), 4);
    prepare([name(dir)]);
    assert.equal(call(k.K_RMDIR, other), 0);
    assert.equal(h.last(), 32);
    prepare([]);
    await compare(k.K_ANSI, api.SetFileApisToANSI.handler());
    prepare([name('C:\\')]);
    await compare(k.K_CHDIR, api.SetCurrentDirectoryW.handler([NAME]));
    const target = '\\Device\\Bottlify';
    guest.setText(OFFSET, target, true);
    const n = 2 * (target.length + 1);
    mirror(OFFSET, n);
    prepare([1, name('TEST'), span(OFFSET, n)]);
    await compare(k.K_DOS_DEFINE, drives.DefineDosDeviceW.handler([1, NAME, OFFSET]), 2, 0);
    prepare([name('TEST'), span(OUT, 256), 128]);
    await compare(k.K_DOS_QUERY, drives.QueryDosDeviceW.handler([NAME, OUT, 128]), 2, 1);
    prepare([span(OUT, 100), 50]);
    const volume = await compare(k.K_VOLUME_FIRST, drives.FindFirstVolumeW.handler([OUT, 50]));
    prepare([volume]);
    assert.equal(call(k.K_VOLUME_CLOSE, other), 0);
    assert.equal(h.last(), 87);
    prepare([volume]);
    await compare(k.K_VOLUME_CLOSE, drives.FindVolumeClose.handler([volume]), 2, 0);
    prepare([name(PATH)]);
    await compare(k.K_ATTRIBUTES, api.GetFileAttributesW.handler([NAME]), 2, 1);
    prepare([name(PATH), span(OUT, 592)], 0, span(OTHER, PAGE));
    const search = await compare(k.K_FIRST, api.FindFirstFileW.handler([NAME, OUT]), 2, 0);
    assert.notEqual(search, BAD);
    prepare([search]);
    assert.equal(call(k.K_FIND_CLOSE, other), 0);
    assert.equal(h.last(), 6);
    prepare([search, span(OUT, 320)]);
    await compare(k.K_NEXT, api.FindNextFileA.handler([search, OUT]), 1);
    prepare([search]);
    await compare(k.K_FIND_CLOSE, api.FindClose.handler([search]));
}

/** @param {Trial} h @param {string} path */
function attributes(h, path){
    const { width: w, memory, guest, mirror } = h;
    const descriptor = OA + 6 * w;
    const chars = OA + 8 * w;
    const length = 8 * w + path.length * 2;
    memory.fill(0, OA, chars);
    guest.set32(OA, 6 * w);
    guest.setIptr(OA + 2 * w, h.oa + 6 * w);
    guest.set32(OA + 3 * w, 64);
    guest.set16(descriptor, path.length * 2);
    guest.set16(descriptor + 2, path.length * 2);
    guest.setIptr(descriptor + w, h.oa + 8 * w);
    guest.setText(chars, path, true);
    mirror(OA, length + 2);
    return length;
}

/** @param {Trial} h @param {Oracle} js @param {string} path
 * @param {number} disposition @param {number} [options] @param {number} [access] */
async function open(h, js, path, disposition, options = 0x60, access = ACCESS){
    const { k, prepare, span, width, frame, memory, mirror } = h;
    const length = attributes(h, '\\??\\' + path);
    memory.fill(0xa6, HANDLE - 1, HANDLE + width + 1);
    memory.fill(0xdb, BLOCK - 1, BLOCK + 2 * width + 1);
    mirror(HANDLE - 1, width + 2);
    mirror(BLOCK - 1, 2 * width + 2);
    const only = disposition === -1;
    const tail = only ? [7, options] : [0, 0, 7, disposition, options];
    prepare([span(HANDLE, width), access, span(OA, length), span(BLOCK, 2 * width), ...tail],
        0, pair(h.oa));
    const op = only ? k.NT_OPEN : k.NT_CREATE;
    const method = only ? js.native.NtOpenFile : js.native.NtCreateFile;
    const result = await js.compare(op, method.handler([HANDLE, access, h.oa, BLOCK, ...tail]));
    if (result !== 0)
    {
        return 0;
    }
    assert.equal(frame[k.K_TOKEN] > 0, true);
    return Number(h.guest.ptr(HANDLE));
}

/** @param {Trial} h @param {Oracle} js @param {number} file */
async function closeFile(h, js, file){
    h.prepare([file]);
    await js.compare(h.k.NT_CLOSE, js.native.NtClose.handler([file]));
}

/** @param {Trial} h @param {Oracle} js */
async function directory(h, js){
    const { k, width, guest, prepare, span, mirror, packet, refuse } = h;
    const { compare, native, threading } = js;
    const folder = await open(h, js, 'C:\\Data', -1, 0x21, 0x100001);
    assert.ok(folder);
    prepare([BAD, folder, 64, span(HANDLE, width), 0, 0, 2], 0x400040);
    refuse(k.K_DUP, k.UNSUPPORTED);
    for (const byId of [false, true])
    {
        const path = byId ? String.fromCharCode(js.id, 0, 0, 0) : 'pack.bin';
        const length = attributes(h, path);
        const options = byId ? 0x2060 : 0x60;
        guest.setPtr(OA + width, folder);
        mirror(OA, length);
        prepare([span(HANDLE, width), ACCESS, span(OA, length), span(BLOCK, 2 * width),
            7, options], 0, pair(h.oa));
        await compare(k.NT_OPEN,
            native.NtOpenFile.handler([HANDLE, ACCESS, h.oa, BLOCK, 7, options]));
        assert.equal(h.value(), 0);
        assert.equal(h.frame[k.K_NUMBER], js.id);
        await closeFile(h, js, Number(guest.ptr(HANDLE)));
    }
    prepare([BAD, folder, BAD, span(HANDLE, width), 0, 0, 2]);
    await compare(k.K_DUP, threading.DuplicateHandle.handler([
        BAD, folder, BAD, HANDLE, 0, 0, 2,
    ]));
    const peer = Number(guest.ptr(HANDLE));
    const mask = OA + 8 * width;
    const block = span(BLOCK, 2 * width);
    const grant = span(PACKET, k.COMPLETION_BYTES);
    for (const [file, kind, n, restart, pattern] of /** @type {const} */ ([
        [folder, 12, 9, 0, 'pack.bin'], [folder, 12, 15, 0, 'pack.bin'],
        [peer, 12, 128, 0, ''], [peer, 12, 128, 1, ''], [folder, 12, 128, 0, ''],
        [peer, 37, 132, 1, '*.bin'], [folder, 12, 128, 1, '*.none'], [peer, 12, 128, 0, ''],
    ]))
    {
        attributes(h, pattern);
        const filter = pattern ? span(mask, pattern.length * 2) : 0;
        const object = pattern ? h.oa + 6 * width : 0;
        const args = [file, EVENT, filter, BLOCK, block, span(OUT, n), n, kind, [1, restart]];
        packet.fill(0);
        prepare(args);
        refuse(k.NT_DIRECTORY, k.NEED_COMPLETION);
        prepare(args, 0, grant);
        await compare(k.NT_DIRECTORY, native.NtQueryDirectoryFile.handler([
            file, EVENT, 0, 0, BLOCK, OUT, n, kind, 1, object, restart,
        ]), 2, file === peer ? 0 : -1);
        if (js.events.length)
        {
            assert.deepEqual(js.events.splice(0), [packet[5]]);
            assert.equal(packet[0], k.NT_DIRECTORY);
            assert.equal(packet[16], guest.u32(BLOCK));
            assert.equal(packet[17], guest.u32(BLOCK + width));
        }
        else
        {
            assert.ok(packet.every(word=>word === 0));
        }
    }
    await closeFile(h, js, peer);
    await closeFile(h, js, folder);
}

/** @param {Trial} h @param {Oracle} js */
async function dispositions(h, js){
    const { k, width, guest, prepare, span, mirror, memory, refuse, frame } = h;
    const length = attributes(h, '\\??\\' + PATH);
    for (const n of [40, 56])
    {
        const op = n === 40 ? k.NT_BASIC : k.NT_NETWORK;
        const method = n === 40 ? js.native.NtQueryAttributesFile
            : js.native.NtQueryFullAttributesFile;
        prepare([span(OA, length), span(OUT, n - 1)], 0, pair(h.oa));
        refuse(op, k.BAD_RANGE);
        prepare([span(OA, length), span(OUT, n)], 0, pair(h.oa));
        await js.compare(op, method.handler([h.oa, OUT]));
    }
    const args = [span(HANDLE, width), ACCESS, span(OA, length), span(BLOCK, 2 * width),
        0, 0, 7, 1, 0x60];
    prepare(args, 0, pair(h.oa));
    refuse(k.NT_CREATE, k.NEED_HANDLE);
    frame[10]--;
    frame[11]--;
    refuse(k.NT_CREATE, k.BAD_RANGE);
    prepare(args, 0x400, pair(h.oa));
    frame.set(span(OA + length - 1, 2 * width), 12);
    refuse(k.NT_CREATE, k.BAD_RANGE);
    prepare(args, 0x400, pair(h.oa));
    frame[32] |= 0x800000;
    refuse(k.NT_CREATE, k.UNSUPPORTED);
    prepare(args, 0x400, pair(h.oa));
    guest.set16(OA + 6 * width, 5);
    mirror(OA, length);
    await js.compare(k.NT_CREATE, js.native.NtCreateFile.handler([
        HANDLE, ACCESS, h.oa, BLOCK, 0, 0, 7, 1, 0x60,
    ]));
    assert.equal(h.value(), 0xc0000033);
    assert.equal(await open(h, js, PATH, 1, 0x60, 0x80000000), 0);
    const target = 'C:\\Data\\renew.tmp';
    for (const disposition of [1, 4, 2, 2, 1, 3, 0, 4, 5, 6, -1])
    {
        const file = await open(h, js, target, disposition);
        if (!file)
        {
            continue;
        }
        prepare([file, span(BLOCK, width * 2), span(OUT, 24), 24, 5]);
        await js.compare(k.NT_QUERY,
            js.native.NtQueryInformationFile.handler([file, BLOCK, OUT, 24, 5]));
        await closeFile(h, js, file);
    }
    const file = await open(h, js, target, -1);
    assert.ok(file);
    for (const flag of [1, 0, 9, 8, 3])
    {
        guest.set32(OFFSET, flag);
        mirror(OFFSET, 4);
        memory.fill(0x5d, BLOCK, BLOCK + 2 * width);
        mirror(BLOCK, 2 * width);
        prepare([file, span(BLOCK, width * 2), span(OFFSET, 4), 4, 64]);
        await js.compare(k.NT_SET,
            js.native.NtSetInformationFile.handler([file, BLOCK, OFFSET, 4, 64]));
        if (flag === 1)
        {
            assert.equal(await open(h, js, target, 1), 0);
            assert.equal(h.value(), 0xc0000056);
        }
    }
    await closeFile(h, js, file);
    assert.equal(await open(h, js, target, 1), 0);
    assert.equal(h.value(), 0xc0000034);
    const created = await open(h, js, target, 2);
    assert.ok(created);
    await closeFile(h, js, created);
    const extent = attributes(h, '\\??\\' + target);
    for (let turn = 0; turn < 2; turn++)
    {
        prepare([span(OA, extent)], 0, pair(h.oa));
        await js.compare(k.NT_DELETE, js.native.NtDeleteFile.handler([h.oa]));
    }
}

/** @param {Trial} h @param {number} id @param {number} offset */
function pin(h, id, offset){
    h.prepare([id, offset, 1, PAGE], 0, h.span(BODY + offset, PAGE));
    assert.equal(h.send(h.k.PIN_PAGE), 0);
}

/** @param {Trial} h @param {number} id @param {number} offset */
function release(h, id, offset){
    const { k, frame, prepare, send } = h;
    prepare([id, offset]);
    assert.equal(send(k.PIN_INFO), 0);
    const revision = frame[k.K_REPLY + 1];
    const at = h.base + BODY + offset;
    prepare([id, offset, revision, at + 1]);
    h.refuse(k.RELEASE_PAGE, k.BUSY);
    prepare([id, offset, revision, at]);
    assert.equal(send(k.RELEASE_PAGE), 0);
}

/** @param {Trial} h @param {Oracle} js @param {number} file
 * @param {number} token @param {number} id */
async function retries(h, js, file, token, id){
    const { k, width, prepare, span, refuse, call, guest, mirror, frame, packet } = h;
    const iosb = span(BLOCK, 2 * width);
    guest.set64(OFFSET, PAGE - 4);
    mirror(OFFSET, 8);
    const args = [file, EVENT, APC, KEY, iosb, span(DATA, 10), 10, span(OFFSET, 8), BLOCK];
    const grant = span(PACKET, k.COMPLETION_BYTES);
    packet.fill(0);
    prepare(args);
    refuse(k.NT_READ, k.NEED_COMPLETION);
    prepare(args, 0, span(PACKET, k.COMPLETION_BYTES - 1));
    refuse(k.NT_READ, k.BAD_RANGE);
    prepare(args, 0, span(BLOCK, k.COMPLETION_BYTES));
    refuse(k.NT_READ, k.BAD_RANGE);
    prepare(args, 0, grant);
    frame[23]--;
    refuse(k.NT_READ, k.NEED_ARGUMENT, [6]);
    for (const serial of [10, 11, 12, 13, 14])
    {
        prepare([file, k.NT_READ, BLOCK], serial, [], token);
        assert.equal(call(k.K_ARM), 1);
        refuse(k.K_ARM, k.BUSY);
        prepare(args, serial, grant, token);
        refuse(k.NT_READ, k.STALE_IO, [], h.peer);
        refuse(k.NT_READ, k.NEED_PAGE, [KEEP, id, 0, 0, PAGE, 0]);
        if (serial === 10)
        {
            prepare([]);
            refuse(k.K_RETIRE, k.BUSY);
            assert.equal(call(k.K_DRAIN, h.peer), 1);
            prepare(args, serial, grant, token);
            refuse(k.NT_READ, k.NEED_PAGE, [KEEP, id, 0, 0, PAGE, 0]);
            prepare([]);
            assert.equal(call(k.K_DRAIN), 1);
        }
        if (serial === 11)
        {
            prepare([file]);
            assert.equal(call(k.K_CANCEL, h.peer), 1);
            prepare([file, BLOCK + 1]);
            assert.equal(call(k.K_CANCEL_EX, h.peer), 0);
            assert.equal(h.last(), 1168);
            prepare([file, BLOCK]);
            assert.equal(call(k.K_CANCEL_EX, h.peer), 1);
        }
        if (serial === 12)
        {
            prepare([file], serial, [], token);
            assert.equal(call(k.K_ABORT), 1);
            refuse(k.K_ABORT, k.STALE_IO);
        }
        if (serial === 13)
        {
            prepare([file, BLOCK, span(OUT, 2 * width)]);
            assert.equal(call(k.NT_CANCEL_EX, h.peer), 0);
            assert.ok(h.actual.subarray(OUT, OUT + 2 * width).every(b=>b === 0));
            h.memory.fill(0x3c, OUT, OUT + 2 * width);
            mirror(OUT, 2 * width);
        }
        if (serial !== 14)
        {
            prepare(args, serial, grant, token);
            refuse(k.NT_READ, k.STALE_IO);
        }
    }
    pin(h, id, 0);
    prepare([id, PAGE, 1, PAGE], 0, span(BODY + PAGE - 1, PAGE));
    refuse(k.PIN_PAGE, k.BAD_RANGE);
    prepare(args, 14, grant, token);
    refuse(k.NT_READ, k.NEED_PAGE, [KEEP, id, PAGE, 0, 6, 0]);
    pin(h, id, PAGE);
    prepare(args, 14, grant, token);
    const read = js.native.NtReadFile.handler([file, EVENT, APC, KEY, BLOCK, DATA, 10, OFFSET, 0]);
    await js.compare(k.NT_READ, read);
    assert.equal(Atomics.load(packet, 0), k.NT_READ);
    assert.deepEqual([...packet], [k.NT_READ, PID, TID, file, token, EVENT, 0, 14,
        0, 0, APC, 0, BLOCK, 0, KEY, 0, 0, 10]);
    assert.deepEqual(js.events.splice(0), [packet[5]]);
    assert.deepEqual(js.callbacks.splice(0), [
        [packet[2], packet[10], packet[14], packet[12], 0],
    ]);
    refuse(k.NT_READ, k.STALE_IO);
    prepare(args, 0, grant);
    refuse(k.NT_READ, k.BUSY);
    packet.fill(0);
    prepare([file, BLOCK, span(OUT, 2 * width)]);
    await js.compare(k.NT_CANCEL_EX, js.native.NtCancelIoFileEx.handler([file, BLOCK, OUT]));
    prepare([file, span(OUT, 2 * width)]);
    await js.compare(k.NT_CANCEL, js.native.NtCancelIoFile.handler([file, OUT]));
    prepare([file, BLOCK]);
    await js.compare(k.K_CANCEL_EX, js.api.CancelIoEx.handler([file, BLOCK]));
    prepare([file]);
    await js.compare(k.K_CANCEL, js.api.CancelIo.handler([file]));
}

/** @param {Trial} h @param {Oracle} js @param {number} file @param {number} seed */
async function transitions(h, js, file, seed){
    const { k, guest, width, memory, prepare, mirror, bytes, span } = h;
    const { api, native, compare } = js;
    const iosb = span(BLOCK, 2 * width);
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / FOUR * n);
    };
    /** @param {number} kind @param {number} size */
    async function query(kind, size){
        prepare([file, iosb, span(OUT, size), size, kind]);
        await compare(k.NT_QUERY,
            native.NtQueryInformationFile.handler([file, BLOCK, OUT, size, kind]));
    }
    for (const kind of [4, 5, 6, 7, 8, 9, 14, 16, 17, 18, 34, 35, 41])
    {
        for (const n of [3, 8, 13, 101, 161])
        {
            await query(kind, n);
        }
    }
    prepare([file, iosb, span(OUT, 52), 52, 999]);
    h.refuse(k.NT_QUERY, k.UNSUPPORTED);
    for (const mode of [0, 48, 16, 18, 36, 40, 32])
    {
        guest.set32(OFFSET, mode);
        mirror(OFFSET, 4);
        prepare([file, iosb, span(OFFSET, 4), 4, 16]);
        await compare(k.NT_SET,
            native.NtSetInformationFile.handler([file, BLOCK, OFFSET, 4, 16]));
        await query(16, 4);
    }
    for (let turn = 0; turn < 96; turn++)
    {
        const op = pick(8);
        const n = pick(47) + 1;
        memory.fill(pick(256), DATA - 1, DATA + n + 1);
        mirror(DATA - 1, n + 2);
        memory.fill(0xac, BLOCK, BLOCK + 2 * width);
        mirror(BLOCK, 2 * width);
        const start = pick(2) ? PAGE - pick(32) : pick(PAGE);
        guest.set64(OFFSET, start);
        mirror(OFFSET, 8);
        if (op < 2)
        {
            prepare([file, 0, 0, 0, iosb, span(DATA, n), n, span(OFFSET, 8), 0]);
            const args = [file, 0, 0, 0, BLOCK, DATA, n, OFFSET, 0];
            const method = op ? native.NtWriteFile : native.NtReadFile;
            await compare(op ? k.NT_WRITE : k.NT_READ, method.handler(args), 2,
                turn % 3 === 0 ? 0 : -1);
        }
        else if (op < 4)
        {
            prepare([file, start, 0, 0]);
            await compare(k.K_SEEK, api.SetFilePointer.handler([file, start, 0, 0]));
            prepare([file, span(DATA, n), n, span(COUNT, 4), 0]);
            const args = [file, DATA, n, COUNT, 0];
            const method = op === 2 ? api.ReadFile : api.WriteFile;
            await compare(op === 2 ? k.K_READ : k.K_WRITE, method.handler(args));
        }
        else if (op < 6)
        {
            const size = pick(3) ? 8 : 7;
            prepare([file, iosb, span(OFFSET, size), size, 14]);
            await compare(k.NT_SET,
                native.NtSetInformationFile.handler([file, BLOCK, OFFSET, size, 14]));
        }
        else if (op === 6)
        {
            prepare([file, iosb]);
            await compare(k.NT_FLUSH, native.NtFlushBuffersFile.handler([file, BLOCK]));
        }
        else
        {
            prepare([file, span(OUT, 8)]);
            await compare(k.K_SIZE_EX, api.GetFileSizeEx.handler([file, OUT]));
        }
        await query(14, 8);
        const node = js.files.open(PATH, {
            read: true, shareRead: true, shareWrite: true, shareDelete: true,
        });
        assert.ok(node);
        const body = await js.files.read(node, 0, 2 * PAGE);
        js.files.close(node);
        assert.deepEqual(bytes.subarray(BODY, BODY + 2 * PAGE), body);
    }
    for (const position of [2 * PAGE, FOUR + PAGE, -2, -3])
    {
        guest.set64(OFFSET, position);
        mirror(OFFSET, 8);
        prepare([file, 0, 0, 0, iosb, span(DATA, 3), 3, span(OFFSET, 8), 0]);
        await compare(k.NT_READ, native.NtReadFile.handler([file, 0, 0, 0, BLOCK, DATA, 3,
            OFFSET, 0]));
        await query(14, 8);
    }
}

/** @param {Trial} h @param {Oracle} js @param {number} file */
async function segments(h, js, file){
    const { guest, width, k, mirror, prepare, span, refuse, packet, bytes } = h;
    const tail = 0x3000;
    const table = new Uint32Array(bytes.buffer, h.base + OTHER, 12);
    const list = span(OFFSET, 16);
    const ov = span(BLOCK, 3 * width + 8);
    const grant = span(PACKET, k.COMPLETION_BYTES);
    const n = PAGE + 21;
    const args = [file, list, n, 0, ov, span(OTHER, 48), 0, BLOCK];
    guest.set64(OFFSET, DATA);
    guest.set64(OFFSET + 8, tail);
    guest.set64(BLOCK + 2 * width, 139);
    guest.setIptr(BLOCK + 2 * width + 8, EVENT);
    mirror(OFFSET, 16);
    mirror(BLOCK, ov[2]);
    packet.fill(0);
    prepare(args, 0, grant);
    table.set([...pair(DATA), ...span(DATA, PAGE), ...pair(tail), ...span(tail, 21, 20)]);
    refuse(k.K_SCATTER, k.NEED_SEGMENT, [2]);
    table.set(span(DATA + PAGE - 1, 21), 8);
    refuse(k.K_GATHER, k.BAD_RANGE);
    table.set(span(BODY + 1, 21), 8);
    refuse(k.K_SCATTER, k.BAD_RANGE);
    table.set(span(tail, 21), 8);
    const call = [file, OFFSET, n, 0, BLOCK];
    await js.compare(k.K_SCATTER, js.api.ReadFileScatter.handler(call));
    assert.deepEqual(js.events.splice(0), [packet[5]]);
    assert.equal(packet[17], n);
    packet.fill(0);
    h.memory[tail] ^= 0x55;
    mirror(tail, 1);
    prepare(args, 0, grant);
    await js.compare(k.K_GATHER, js.api.WriteFileGather.handler(call));
    assert.deepEqual(js.events.splice(0), [packet[5]]);
    assert.equal(packet[17], n);
    assert.equal(bytes[BODY + 139 + PAGE], h.memory[tail]);
}

/** @param {Trial} h @param {Oracle} js */
async function completions(h, js){
    const { k, guest, width, frame, packet, prepare, span, name, mirror, memory } = h;
    const { api, compare, ports } = js;
    prepare([name(PATH), ACCESS, 0, 0, 3, 0, 0]);
    await compare(k.K_CREATE, api.CreateFileW.handler([NAME, ACCESS, 0, 0, 3, 0, 0]), 2, 1);
    assert.equal(h.last(), 32);
    prepare([name(PATH), ACCESS, 7, 0, 3, 0x40000000, 0]);
    const file = await compare(k.K_CREATE,
        api.CreateFileW.handler([NAME, ACCESS, 7, 0, 3, 0x40000000, 0]));
    assert.notEqual(file, BAD);
    const token = frame[k.K_TOKEN];
    await segments(h, js, file);
    const port = ports.table.CreateIoCompletionPort.handler([file, 0, KEY, 0]);
    assert.ok(port);
    /** @type {PortEvent} */
    const portEvent = js.handles.resolve(port, 'iocp');
    assert.equal(portEvent.runOwned, true);
    assert.equal(portEvent.manualReset, true);
    assert.equal(portEvent.signalled, false);
    prepare([file, port, KEY]);
    assert.equal(h.call(k.K_PORT), 1);
    guest.setPtr(OFFSET, port);
    guest.setPtr(OFFSET + width, width === 8 ? FOUR + KEY : KEY);
    mirror(OFFSET, 2 * width);
    prepare([file, span(BLOCK, 2 * width), span(OFFSET, 2 * width), 2 * width, 30]);
    h.refuse(k.NT_SET, k.BAD_RANGE);
    frame[20] = port;
    await compare(k.NT_SET, js.native.NtSetInformationFile.handler([
        file, BLOCK, OFFSET, 2 * width, 30,
    ]));
    const grant = span(PACKET, k.COMPLETION_BYTES);
    const n = 3 * width + 8;
    const ov = span(BLOCK, n);
    for (const kind of [k.K_READ, k.K_WRITE, k.K_READ_EX, k.K_WRITE_EX])
    {
        packet.fill(0);
        memory.fill(0x5c, BLOCK, BLOCK + n);
        guest.set64(BLOCK + 2 * width, kind === k.K_READ ? 154 : 79);
        guest.setIptr(BLOCK + 2 * width + 8, EVENT);
        mirror(BLOCK, n);
        if (kind === k.K_READ || kind === k.K_WRITE)
        {
            prepare([file, span(DATA, 24), 24, span(COUNT, 4), ov, 0, 0, BLOCK], 0, grant);
            const method = kind === k.K_READ ? api.ReadFile : api.WriteFile;
            await compare(kind, method.handler([file, DATA, 24, COUNT, BLOCK]));
            assert.equal(portEvent.signalled, true);
            js.dequeue(port);
            assert.deepEqual(js.events.splice(0), [packet[5]]);
            assert.equal(packet[5], EVENT);
        }
        else
        {
            prepare([file, span(DATA, 24), 24, ov, APC, 0, 0, BLOCK], 0, grant);
            const method = kind === k.K_READ_EX ? api.ReadFileEx : api.WriteFileEx;
            await compare(kind, method.handler([file, DATA, 24, BLOCK, APC]));
            assert.deepEqual(js.callbacks.splice(0), [[packet[2], packet[10], 0,
                packet[17], packet[12]]]);
            assert.equal(packet[6], 0);
            assert.equal(packet[5], 0);
        }
        assert.equal(Atomics.load(packet, 0), kind);
        assert.equal(packet[4], token);
        assert.equal(packet[17], 24);
        assert.equal(js.events.length, 0);
        assert.equal(portEvent.signalled, false);
        prepare([file, ov, span(COUNT, 4), 0]);
        await compare(k.K_RESULT,
            js.threading.GetOverlappedResult.handler([file, BLOCK, COUNT, 0]));
    }
    for (const status of [0xc0000011, 0xc0000120, 0x103])
    {
        guest.setIptr(BLOCK, status);
        guest.setIptr(BLOCK + width, 19);
        mirror(BLOCK, n);
        prepare([file, ov, span(COUNT, 4), 0]);
        await compare(k.K_RESULT,
            js.threading.GetOverlappedResult.handler([file, BLOCK, COUNT, 0]));
    }
    prepare([file, ov, span(COUNT, 4), 1]);
    h.refuse(k.K_RESULT, k.UNSUPPORTED);
    packet.fill(0);
    prepare([file, EVENT, APC, KEY, span(BLOCK, 2 * width), span(DATA, 16), 16,
        span(OFFSET, 8), BLOCK], 0, grant);
    await compare(k.NT_READ,
        js.native.NtReadFile.handler([file, EVENT, APC, KEY, BLOCK, DATA, 16, OFFSET, 0]));
    assert.ok(packet.every(word=>word === 0));
    prepare([file, 1]);
    const modes = /** @type {Handlers} */ (/** @type {unknown} */ (js.pipes.functions));
    await compare(k.K_MODES, modes.SetFileCompletionNotificationModes.handler([file, 1]));
    prepare([file, span(DATA, 24), 24, span(COUNT, 4), ov, 0, 0, BLOCK], 0, grant);
    await compare(k.K_READ, api.ReadFile.handler([file, DATA, 24, COUNT, BLOCK]));
    assert.equal(packet[6], 0);
    assert.equal(portEvent.signalled, false);
    assert.equal(packet[5], EVENT);
    assert.deepEqual(js.events.splice(0), [packet[5]]);
    packet.fill(0);
    prepare([file, k.K_READ, BLOCK], 91, [], token);
    assert.equal(h.call(k.K_ARM), 1);
    await closeFile(h, js, file);
    prepare([file, span(DATA, 24), 24, span(COUNT, 4), ov, 0, 0, BLOCK], 91, grant, token);
    h.refuse(k.K_READ, k.STALE_IO);
    prepare([file], 91, [], token);
    h.refuse(k.K_ABORT, k.STALE_IO);
    assert.equal(api.CloseHandle.handler([port]), 1);
    assert.equal(portEvent.signalled, true);
}

/** @param {Trial} h @param {Oracle} js @param {number} file */
async function mappings(h, js, file){
    const { k, width, base, bytes, memory, span, name, prepare, call, other, frame, refuse } = h;
    const { maps, compare } = js;
    const n = PAGE * 2;
    const guest = 0x20000;
    const high = width === 8 ? FOUR + guest : guest;
    const title = name('SharedPages');
    prepare([file, 0, 4, 0, 0, title]);
    const section = await compare(k.K_SECTION,
        maps.CreateFileMappingW.handler([file, 0, 4, 0, 0, NAME]));
    assert.ok(section);
    prepare([file, span(OUT, 8)]);
    assert.equal(call(k.K_SIZE_EX, other), 0);
    assert.equal(h.last(), 6);
    prepare([2, 0, title], file);
    assert.equal(call(k.K_OPEN_SECTION, other), file);
    prepare([section, 2, 0, 0, n, guest, guest], 0, span(VIEW, n));
    await compare(k.K_MAP, maps.MapViewOfFileEx.handler([section, 2, 0, 0, n, guest]));
    const shared = bytes.subarray(VIEW, VIEW + n);
    const mapped = memory.subarray(guest, guest + n);
    assert.deepEqual(shared, mapped);
    prepare([file, 2, 0, 0, n, guest, guest], 0, span(VIEW, n));
    refuse(k.K_MAP, k.BAD_RANGE, [], other);
    prepare([file, 2, 0, 0, n, guest, guest, base + VIEW + 1]);
    refuse(k.K_ALIAS_MAP, k.BAD_RANGE, [], other);
    prepare([file, 2, 0, 0, n, guest, guest, base + VIEW]);
    await h.remote(1, k.K_ALIAS_MAP);
    assert.equal(h.value(), guest);
    const third = high + 65536;
    prepare([section, 2, 0, 0, n, third, third], 0, span(OTHER, n));
    assert.equal(call(k.K_MAP), third);
    for (const i of [PAGE - 1, PAGE, n - 2])
    {
        shared[i] ^= 57;
        mapped[i] ^= 57;
        prepare([guest + i, 1]);
        await h.remote(1, k.K_MARK);
        assert.equal(h.value(), 1);
    }
    release(h, js.id, PAGE);
    prepare([file, 0, 0]);
    refuse(k.K_SETTLE, k.NEED_PAGE, [KEEP, js.id, PAGE, 0, PAGE, 0]);
    pin(h, js.id, PAGE);
    prepare([file, 0, 0]);
    assert.equal(call(k.K_SETTLE), 1);
    assert.equal(await maps.FlushViewOfFile.handler([guest, 0]), 1);
    assert.deepEqual(bytes.subarray(OTHER, OTHER + n), mapped);
    assert.deepEqual(bytes.subarray(BODY, BODY + n), mapped);
    const opened = js.files.open(PATH, {
        read: true, shareRead: true, shareWrite: true, shareDelete: true,
    });
    assert.ok(opened);
    assert.deepEqual(await js.files.read(opened, 0, n), shared);
    js.files.close(opened);
    prepare([guest]);
    await compare(k.K_UNMAP, maps.UnmapViewOfFile.handler([guest]));
    assert.equal(frame[k.K_REPLY], 1);
    prepare([guest]);
    assert.equal(call(k.K_UNMAP), 0);
    assert.equal(h.last(), 487);
    prepare([guest]);
    assert.equal(call(k.K_UNMAP, other), 1);
    assert.equal(frame[k.K_REPLY], 0);
    prepare([third]);
    assert.equal(call(k.K_UNMAP), 1);
    prepare([file]);
    assert.equal(call(k.K_CLOSE, other), 1);
    await closeFile(h, js, section);
}

/** @param {4 | 8} width @param {4 | 8} backing @param {number} seed */
async function program(width, backing, seed){
    const h = await setup(width, backing);
    const { k, bytes, prepare, name, frame, call } = h;
    const body = Uint8Array.from({ length: PAGE * 2 }, (_, i)=>Math.imul(i + 1, seed) >>> 15);
    const js = await reference(h, body);
    let complete = false;
    try
    {
        bytes.set(body, BODY);
        await namespace(h, js);
        prepare([name(PATH)]);
        assert.equal(call(k.K_FILE_ID), js.id);
        await directory(h, js);
        await dispositions(h, js);
        const file = await open(h, js, PATH, 1);
        assert.ok(file);
        assert.equal(frame[k.K_NUMBER], js.id);
        await retries(h, js, file, frame[k.K_TOKEN], js.id);
        await transitions(h, js, file, seed);
        await completions(h, js);
        await mappings(h, js, file);
        await closeFile(h, js, file);
        for (const offset of [0, PAGE])
        {
            release(h, js.id, offset);
        }
        prepare([name('C:\\Café')]);
        assert.equal(call(k.K_CHDIR), 1);
        prepare([]);
        assert.equal(call(k.K_RETIRE, h.peer), 1);
        h.refuse(k.K_IS_ANSI, k.BAD_LAYOUT);
        prepare([name('C:\\Café')]);
        assert.equal(call(k.K_RMDIR, h.other), 1);
        prepare([]);
        assert.equal(call(k.K_RETIRE, h.other), 1);
        complete = true;
    }
    finally
    {
        await js.dispose();
        await h.close(complete);
    }
}

for (const [width, backing] of /** @type {const} */ ([[4, 4], [8, 8], [4, 8]]))
{
    for (const seed of [0x3457a941, 0x43117339])
    {
        test('file processes ' + width + '/' + backing + ', seed ' + seed, async()=>{
            assert.equal(SOURCE_SHA256, sourceDigest(PARTS.files));
            await program(width, backing, seed);
        });
    }
}
