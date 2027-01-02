/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { createProcessTable } from '../../kernel/internal/processes.js';
import { logHost } from '../../log/testing.fixture.js';
import { accessorsOver, NO_HEAP } from '../../win32/common/guest.fixture.js';
import { createGuest } from '../../win32/common/guest.js';
import { createDriveFunctions } from '../../win32/kernel32/drives.js';
import { createFileFunctions } from '../../win32/kernel32/files.js';
import { createFileTimeFunctions, msToFileTime } from '../../win32/kernel32/filetime.js';
import { createIoCompletionPorts } from '../../win32/kernel32/iocp.js';
import { createMappingFunctions } from '../../win32/kernel32/mapping.js';
import { createNamedObjects } from '../../win32/kernel32/named-objects.js';
import { createProfileFunctions } from '../../win32/kernel32/profile.js';
import { createVolume } from '../../win32/kernel32/vfs.js';
import { buildIso } from '../internal/iso/build.js';
import { openIso } from '../internal/iso/iso9660.js';
import { createIsoSource } from '../internal/iso/source.js';
import { createMemoryStore } from '../internal/memory-store.fixture.js';
import { createUnionSource } from '../internal/union-source.js';
import { createFilesystemModule } from '../module.js';
import { SOURCE_SHA256 } from './files.bytes.js';
import { createFileTree, openFileExecutor, openFileKernel, openFileTree } from './files.js';

const FOUR = 2 ** 32;
const REGION = 0xc0000;
const ORACLE = 0x80000;
const NOW = 1709302393123;
const PAGE = 4096;
const NAME = 0x200;
const KEY = 0x500;
const TEXT = 0x800;
const COUNT = 0xb00;
const OUT = 0xc00;
const DATA = 65529;
const END = 0x12000;
const FRAME = 0x13000;
const ERROR = 0x14000;
const META = 0x14100;
const RUNS = 0x14200;
const REQUEST = 0x14300;
const REPORT = 0x14400;
const CATALOG = 0x15000;
const INDEX = 0x20000;
const BODY = 0x22000;
const CURSOR = 0x25000;
const INI = 0x26000;
const COPY = 0x27000;
const VIEW = 0x30000;
const IMAGE = 0x40000;
const PATH = 'C:\\Data\\Pack.bin';
const DISC = 'D:\\Setup.bin';
const KEEP = 0x77aa5599;
const READ = 0x80000000;
const ACCESS = 0xc0000000;
const BAD = 0xffffffff;
const PID = 0x400;
const OTHER = 0x408;
const NONE = [0, 0, 0, 0];

/** @param {number} n */
const pair = n=>[n >>> 0, Math.floor(n / FOUR) >>> 0];

/** @typedef {ReturnType<typeof openFileKernel>} Link */
/** @typedef {ReturnType<typeof openFileTree>} Mount */
/** @typedef {number | number[]} Arg */

/** @param {4 | 8} width @param {4 | 8} backing */
async function setup(width, backing){
    const reserve = backing === 8 ? FOUR : REGION * 2;
    const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 6 });
    assert.equal(run.address, backing === 8 ? 'i64' : 'i32');
    const left = createFileTree(run, 32);
    const right = createFileTree(run, 32);
    const a = openFileTree(run, left.place);
    const b = openFileTree(run, right.place);
    const k = a.numbers;
    const main = openFileKernel(run, left.place, 1, width, PID, 11);
    const other = openFileKernel(run, left.place, 2, width, OTHER, 12);
    const disc = openFileKernel(run, right.place, 3, width, PID, 11);
    const executor = openFileExecutor(run, left.place);
    const space = run.place(reserve, { reaching: true, name: 'fsdata' });
    const base = backing === 4 ? Math.ceil(space / PAGE) * PAGE
        : width === 4 ? FOUR + 65536 : FOUR - 65536;
    run.reach(space, base - space, base - space + REGION);
    const buffer = bufferReaching(run.memory, base + REGION);
    const bytes = new Uint8Array(buffer, base, REGION).fill(0xcc);
    const view = new DataView(buffer, base, REGION);
    const words = new Uint32Array(buffer, base, REGION / 4);
    const frame = new Uint32Array(buffer, base + FRAME, k.K_BYTES / 4);
    const actual = bytes.subarray(0, END);
    const oracle = bytes.subarray(ORACLE);
    const memory = oracle.subarray(0, END);
    const mapped = oracle.subarray(VIEW, VIEW + 2 * PAGE);
    const upper = width === 8 ? FOUR : 0;
    const guest = createGuest(accessorsOver(oracle, [], 0, upper, [], width === 8), width);
    guest.run = run;
    if (backing === 8)
    {
        assert.ok(base + FRAME > FOUR && base + BODY > FOUR);
        assert.equal(base + DATA < FOUR && base + DATA + 8 > FOUR, width === 8);
    }
    /** @param {number} offset @param {number} n @param {number} [ready] */
    const span = (offset, n, ready = n)=>[...pair(base + offset), n, ready];
    /** @param {string} value @param {number} [at] @param {number} [unit] */
    function text(value, at = NAME, unit = 2){
        guest.setText(at, value, unit === 2);
        const n = (value.length + 1) * unit;
        actual.set(memory.subarray(at, at + n), at);
        return span(at, n);
    }
    /** @param {string} value @param {number} [at] */
    function counted(value, at = NAME){
        text(value, at);
        return span(at, value.length * 2);
    }
    /** @param {number[][]} args */
    function record(args){
        words.fill(0, REQUEST / 4, (REQUEST + k.MEDIA_BYTES) / 4);
        args.forEach((v, i)=>words.set(v, REQUEST / 4 + 4 * i));
        return span(REQUEST, k.MEDIA_BYTES);
    }
    /** @param {Mount} tree @param {number} op @param {number[][]} args @param {number} arg */
    function media(tree, op, args, arg){
        return tree.media(op, arg, 0, ...pair(NOW), ...record(args));
    }
    /** @param {Arg[]} args @param {number} [issue] @param {number[]} [grant]
     * @param {number} [expected] */
    function prepare(args, issue = 0, grant = [], expected = 0){
        frame.fill(0);
        args.forEach((v, i)=>frame.set(typeof v === 'number' ? pair(v) : v, 4 * i));
        frame.set(span(ERROR, 4), k.K_ERROR);
        frame.set(grant, k.K_GRANT);
        frame.set(pair(NOW), k.K_STAMP);
        frame[k.K_NEW] = issue;
        frame[k.K_EXPECT] = expected;
        frame.fill(KEEP, k.K_RETURN);
        words[ERROR / 4] = KEEP;
    }
    const last = ()=>words[ERROR / 4];
    const value = ()=>frame[k.K_RETURN] + FOUR * frame[k.K_RETURN + 1];
    /** @param {Link} entry @param {number} op @param {number} [unit] */
    const send = (entry, op, unit = 2)=>entry.thunk(entry.word, entry.slots, entry.local,
        entry.lifetime, op, unit, ...span(FRAME, k.K_BYTES));
    /** @param {Link} entry @param {number} op @param {number} [unit] */
    function call(entry, op, unit = 2){
        assert.equal(send(entry, op, unit), 0, String(op));
        return value();
    }
    /** @param {() => number} sendCall @param {number} code @param {number[]} [reply]
     * @param {number} [at] */
    function refuse(sendCall, code, reply = [], at = FRAME + 4 * k.K_REPLY){
        const expected = bytes.slice();
        new Uint32Array(expected.buffer, at, reply.length).set(reply);
        const here = run.memory.buffer;
        const places = [left, right].map(o=>new Uint8Array(here, o.place.word * 4, o.bytes));
        for (const link of [main, other, disc, executor, a, b])
        {
            places.push(new Uint8Array(here, link.local * 4, link.bytes));
        }
        const saved = places.map(p=>p.slice());
        for (let attempt = 0; attempt < 2; attempt++)
        {
            assert.equal(sendCall(), code);
            if (Buffer.compare(bytes, expected))
            {
                const first = bytes.findIndex((byte, i)=>byte !== expected[i]);
                assert.fail('refusal changed byte ' + first + ' for response ' + code);
            }
            places.forEach((p, i)=>assert.deepEqual(p, saved[i]));
        }
    }
    /** @param {Link} entry @param {number} tid @param {number} pid */
    async function worker(entry, tid, pid){
        const [low, high] = pair(base + FRAME);
        const place = entry === disc ? right.place : left.place;
        const child = new Worker(new URL('./process-worker.fixture.js', import.meta.url), {
            workerData: { memory: run.memory, place, pid, tid, width, low, high },
        });
        assert.deepEqual(await once(child, 'message'), ['ready']);
        // cold: one test worker with the same registration as a guest thread.
        return {
            /** @param {number} op @param {number} [unit] @param {number} [status] */
            async invoke(op, unit = 2, status = 0){
                const result = once(child, 'message');
                child.postMessage([op, unit]);
                assert.deepEqual(await result, [status]);
                return value();
            },
            async dispose(){
                const done = once(child, 'exit');
                child.postMessage([0, 0]);
                assert.deepEqual(await done, [0]);
            },
        };
    }
    /** @param {Link} source @param {Link} dest @param {number} id @param {number} flags */
    const transfer = (source, dest, id, flags)=>source.transfer(source.word, source.slots,
        source.local, source.lifetime, dest.word, dest.slots, dest.local, dest.lifetime,
        id, flags, ...pair(NOW), ...span(REQUEST, k.MEDIA_BYTES));
    const cat = span(CATALOG, k.CATALOG_BYTES);
    /** @param {Link} link */
    function adopt(link){
        prepare([]);
        frame.set(cat, k.K_CATALOG);
        assert.equal(send(link, k.K_ADOPT_DRIVE), 0);
        assert.ok(bytes.subarray(CATALOG, CATALOG + k.CATALOG_BYTES).every(v=>v === 0));
    }
    assert.equal(media(a, k.DRIVE_INIT, [cat], 67), 1);
    assert.equal(media(a, k.BIND_DRIVE, [cat], 67), 1);
    adopt(main);
    // cold: Cellar placements and test accessors live until all workers have joined.
    return { run, width, base, bytes, words, view, memory, actual, guest, frame, k, cat, mapped,
        left, right, a, b, main, other, disc, executor, span, text, counted, record, media,
        prepare, send, call, last, value, refuse, worker, transfer, adopt,
        /** @param {boolean} complete */
        close(complete){
            executor.dispose();
            main.dispose();
            other.dispose();
            disc.dispose();
            a.dispose();
            b.dispose();
            if (complete)
            {
                left.dispose();
                right.dispose();
            }
            run.give(space);
            run.close();
        } };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Trial */
/** @typedef {Awaited<ReturnType<Trial['worker']>>} Remote */

/** @param {Trial} h @param {Uint8Array} body */
async function reference(h, body){
    const image = buildIso({ files: { 'Setup.bin': body }, split: { 'Setup.bin': 2048 } });
    const iso = await openIso((offset, n)=>image.subarray(offset, offset + n));
    const entry = iso.find('Setup.bin');
    assert.ok(entry && entry.extents.length >= 3);
    const layer = createFilesystemModule();
    const source = createUnionSource([
        createMemoryStore({ 'Data\\Pack.bin': '0123456789' }),
        createMemoryStore({ 'data\\PACK.bin': 'abcdefghij' }),
    ]);
    const writable = createMemoryStore({ 'Data\\Pack.bin': body, WINDOWS: null });
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW, drives: {
        C: { writable, source }, D: { source: createIsoSource(iso), readOnly: true },
    } }, await logHost());
    const files = createVolume(fs, null);
    assert.ok(files.setModified(PATH, NOW));
    const { guest, width, k, frame } = h;
    let error = KEEP;
    /** @param {number} n */
    const setLastError = n=>{ error = n; };
    function handlers(){
        const handles = createHandleTable();
        const namedObjects = createNamedObjects();
        const ports = createIoCompletionPorts({ guest, pointerSize: width,
            kernel: { handles, onTimeout: ()=>{} },
            setLastError, setLastErrorFor: (_, code)=>setLastError(code), currentThread: ()=>null,
            park: ()=>0, signalEvent: ()=>{} });
        const maps = createMappingFunctions({ guest, pointerSize: width, namedObjects, handles,
            setLastError, handleAccess: handle=>handles.access(handle), allocate: ()=>0,
            allocateAt: ()=>true, mapFile: ()=>false, own: ()=>true, back: ()=>true,
            release: ()=>{},
            files: {
                read: (node, at, n)=>files.read(node, at, n),
                readInto: (node, at, n, write)=>files.readInto(node, at, n, write),
                write: (node, at, data)=>files.write(node, at, data),
                whenHere: action=>files.whenHere(volume=>action(volume)),
                size: node=>fs.size(node), grow: (node, n)=>files.truncateOrFetch(node, n),
                placeOf: node=>files.placeOf(node), placeNow: node=>files.placeNow(node),
                section: (node, kind)=>files.section(node, kind),
                retain: node=>files.retain(node), close: node=>files.close(node),
            } });
        const api = createFileFunctions({ guest, pointerSize: width, heap: NO_HEAP, handles,
            files: /** @type {Parameters<typeof createFileFunctions>[0]['files']} */ (files),
            namedObjects, setLastError, ports, writeConsole: ()=>{} });
        const times = createFileTimeFunctions({ guest, setLastError,
            resolveHandle: (id, type)=>handles.resolve(id, type), setModified: files.setModified,
            list: (path, pattern)=>files.list(path, pattern),
            stat: path=>files.stat(path), fileId: path=>files.fileId(path) });
        const drives = createDriveFunctions({ guest, pointerSize: width, drives: ()=>['C'],
            currentDirectory: ()=>files.currentDirectory(), setLastError,
            stat: path=>files.stat(path), handles });
        // cold: a separate real kernel HANDLE table per reference process.
        return { api, times, maps, drives };
    }
    const profile = createProfileFunctions({ guest, heap: NO_HEAP, setLastError,
        files: /** @type {Parameters<typeof createProfileFunctions>[0]['files']} */ (files) });
    /** @param {Link} link @param {number} op @param {unknown} response
     * @param {number} [unit] @param {Remote} [worker] */
    async function compare(link, op, response, unit = 2, worker){
        const answer = Number(await response);
        const expected = op === k.K_MAP ? answer : answer >>> 0;
        if (op === k.K_CREATE || op === k.K_FIRST || op === k.K_OPEN_ID || op === k.K_SECTION)
        {
            frame[k.K_NEW] = expected === BAD ? 0x400040 : expected;
        }
        const result = worker ? await worker.invoke(op, unit) : h.call(link, op, unit);
        assert.equal(result, expected, 'result for ' + op);
        assert.equal(h.last(), error, 'last error for ' + op);
        assert.deepEqual(h.actual, h.memory, 'guest bytes for ' + op);
        error = KEEP;
        return expected;
    }
    // cold: the oracle owns its two handle tables, image and volume for one program.
    return { first: handlers(), second: handlers(), files, image, entry, iso, compare, profile,
        takeError(){
            const code = error;
            error = KEEP;
            return code;
        },
        dispose: ()=>layer.dispose() };
}

/** @typedef {Awaited<ReturnType<typeof reference>>} Oracle */

/** @param {Trial} h @param {Link} entry @param {number} id @param {number} offset
 * @param {number} at */
function release(h, entry, id, offset, at){
    const { k, prepare, frame, send } = h;
    prepare([id, offset]);
    assert.equal(send(entry, k.PIN_INFO), 0);
    const revision = frame[k.K_REPLY + 1];
    assert.deepEqual([...frame.slice(k.K_REPLY + 2, k.K_REPLY + 4)], pair(h.base + at));
    prepare([id, offset, revision, h.base + at]);
    assert.equal(send(entry, k.RELEASE_PAGE), 0);
}

/** @param {Trial} h @param {Oracle} js @param {Remote} remote */
async function profiles(h, js, remote){
    const { k, main, frame, prepare, text, span, bytes, refuse, send } = h;
    const { profile, compare, files } = js;
    const value = '1792';
    const expected = new TextEncoder().encode('[Video]\r\nWidth=1792\r\n');
    const args = [text('Video', NAME, 1), text('Width', KEY, 1), text(value, TEXT, 1)];
    prepare(args);
    refuse(()=>send(main, k.K_WIN_WRITE, 1), k.NEED_PAGE, [KEEP, 0, 0, 0, 0, expected.length]);
    prepare(args, 0, span(INI, PAGE));
    await compare(main, k.K_WIN_WRITE, profile.WriteProfileStringA.handler([NAME, KEY, TEXT]),
        1, remote);
    const number = frame[k.K_NUMBER];
    assert.deepEqual(bytes.slice(INI, INI + expected.length), expected);
    assert.equal(bytes[INI + expected.length], 0xcc);
    for (const unit of [1, 2])
    {
        const section = text('Video', NAME, unit);
        const key = text('Width', KEY, unit);
        const read = unit === 1 ? profile.GetProfileStringA : profile.GetProfileStringW;
        const int = unit === 1 ? profile.GetProfileIntA : profile.GetProfileIntW;
        for (const size of [1, 3, 10])
        {
            prepare([section, key, 0, span(OUT, size * unit), size]);
            await compare(main, k.K_WIN_STRING, read.handler([NAME, KEY, 0, OUT, size]), unit);
        }
        prepare([section, key, 17]);
        const got = await compare(main, k.K_WIN_INT, int.handler([NAME, KEY, 17]), unit, remote);
        assert.equal(got, Number(value));
    }
    const section = text('Video');
    prepare([section, text('Width=640\0Height=480\0', TEXT)]);
    await compare(main, k.K_WIN_REPLACE, profile.WriteProfileSectionW.handler([NAME, TEXT]));
    prepare([section, span(OUT, 128), 64]);
    await compare(main, k.K_WIN_SECTION, profile.GetProfileSectionW.handler([NAME, OUT, 64]),
        2, remote);
    assert.equal(files.fileId('C:\\WINDOWS\\win.ini'), number);
    const file = files.open('C:\\WINDOWS\\win.ini', { read: true });
    assert.ok(file);
    const contents = await files.read(file, 0, PAGE);
    files.close(file);
    assert.deepEqual(bytes.slice(INI, INI + contents.length), contents);
    release(h, main, number, 0, INI);
}

/** @param {Trial} h @param {Oracle} js @param {Remote} remote @param {number} seed */
async function fileOwners(h, js, remote, seed){
    const { k, main, other, prepare, span, frame, text, refuse, call, send } = h;
    const { first, second, compare, files } = js;
    const name = text(PATH);
    prepare([name]);
    const id = call(main, k.K_FILE_ID);
    assert.equal(id, files.fileId(PATH));
    prepare([id, span(REPORT, 128), 64]);
    assert.equal(call(main, k.K_PATH_ID), PATH.length - 3);
    const path = h.bytes.slice(REPORT, REPORT + 2 * h.value());
    const found = new TextDecoder('utf-16le').decode(path);
    assert.equal(found, PATH.slice(3));
    prepare([name, ACCESS, 7, 0, 3, 0, 0]);
    refuse(()=>send(main, k.K_CREATE), k.NEED_HANDLE);
    const file = await compare(main, k.K_CREATE,
        first.api.CreateFileW.handler([NAME, ACCESS, 7, 0, 3, 0, 0]), 2, remote);
    assert.notEqual(file, BAD);
    assert.equal(file, 64);
    const token = frame[k.K_TOKEN];
    prepare([id, READ, 7, 0]);
    const peerWorker = await h.worker(other, 63, OTHER);
    try
    {
        const again = await compare(other, k.K_OPEN_ID,
            second.api.CreateFileW.handler([NAME, READ, 7, 0, 3, 0, 0]), 2, peerWorker);
        assert.equal(again, file);
    }
    finally
    {
        await peerWorker.dispose();
    }
    const theirs = frame[k.K_TOKEN];
    assert.notEqual(theirs, token);
    prepare([file], 0, [], token);
    assert.equal(call(other, k.K_CLOSE), 0);
    assert.equal(h.last(), 6);
    prepare([name, READ, 0, 0, 3, 0, 0]);
    assert.equal(await compare(other, k.K_CREATE,
        second.api.CreateFileW.handler([NAME, READ, 0, 0, 3, 0, 0])), BAD);
    assert.equal(h.last(), 32);
    prepare([]);
    refuse(()=>send(main, k.K_RETIRE), k.BUSY);
    prepare([file, span(DATA, 10), 10, span(COUNT, 4), 0]);
    refuse(()=>send(other, k.K_READ), k.NEED_PAGE, [KEEP, id, 0, 0, 10, 0]);
    for (const offset of [0, PAGE])
    {
        prepare([id, offset, 1, PAGE], 0, span(BODY + offset, PAGE));
        assert.equal(send(main, k.PIN_PAGE), 0);
    }
    prepare([file, span(DATA, 10), 10, span(COUNT, 4), 0], 0, [], theirs);
    await compare(other, k.K_READ, second.api.ReadFile.handler([file, DATA, 10, COUNT, 0]));
    prepare([file, 0, 0, 1], 0, [], token);
    const position = await compare(main, k.K_SEEK,
        first.api.SetFilePointer.handler([file, 0, 0, 1]), 2, remote);
    assert.equal(position, 0);
    prepare([file, 0, 0, 1], 0, [], theirs);
    assert.equal(await compare(other, k.K_SEEK,
        second.api.SetFilePointer.handler([file, 0, 0, 1])), 10);
    for (let turn = 0; turn < 80; turn++)
    {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const peer = (seed & 2) !== 0;
        const link = peer ? other : main;
        const api = peer ? second.api : first.api;
        const expected = peer ? theirs : token;
        const worker = !peer && (seed & 4) ? remote : undefined;
        if (turn < 2 || (seed & 1) !== 0)
        {
            const offset = (seed >>> 9) % (2 * PAGE + 3);
            prepare([file, offset, 0, 0], 0, [], expected);
            await compare(link, k.K_SEEK, api.SetFilePointer.handler([file, offset, 0, 0]),
                2, worker);
        }
        else
        {
            const n = 8 + (seed >>> 16) % 39;
            prepare([file, span(DATA, n), n, span(COUNT, 4), 0], 0, [], expected);
            await compare(link, k.K_READ, api.ReadFile.handler([file, DATA, n, COUNT, 0]),
                2, worker);
        }
        for (const side of [first, second])
        {
            prepare([file, 0, 0, 1]);
            await compare(side === first ? main : other, k.K_SEEK,
                side.api.SetFilePointer.handler([file, 0, 0, 1]));
        }
    }
    const stamp = msToFileTime(NOW + 121000);
    h.view.setBigUint64(OUT, stamp, true);
    h.memory.set(h.actual.subarray(OUT, OUT + 8), OUT);
    prepare([file, 0, 0, span(OUT, 8)]);
    await compare(main, k.K_SET_TIME, first.times.SetFileTime.handler([file, 0, 0, OUT]),
        2, remote);
    prepare([file, span(OUT, 8), span(OUT + 8, 8), span(OUT + 16, 8)]);
    await compare(other, k.K_GET_TIME, second.times.GetFileTime.handler([
        file, OUT, OUT + 8, OUT + 16,
    ]));
    assert.equal(h.view.getBigUint64(OUT + 16, true), stamp);
    prepare([file]);
    await compare(main, k.K_CLOSE, first.api.CloseHandle.handler([file]), 2, remote);
    prepare([file]);
    await compare(other, k.K_CLOSE, second.api.CloseHandle.handler([file]));
    release(h, main, id, 0, BODY);
    release(h, main, id, PAGE, BODY + PAGE);
    return token;
}

/** @param {Trial} h @param {Oracle} js @param {Remote} remote */
async function enumeration(h, js, remote){
    const { k, main, other, prepare, span, frame, text, refuse, send, call } = h;
    const { api, drives } = js.first;
    prepare([span(OUT, 100), 50]);
    const volume = await js.compare(main, k.K_VOLUME_FIRST,
        drives.FindFirstVolumeW.handler([OUT, 50]), 2, remote);
    assert.notEqual(volume, BAD);
    prepare([]);
    refuse(()=>send(main, k.K_RETIRE), k.BUSY);
    prepare([volume]);
    assert.equal(call(other, k.K_VOLUME_CLOSE), 0);
    assert.equal(h.last(), 87);
    prepare([volume]);
    await js.compare(main, k.K_VOLUME_CLOSE, drives.FindVolumeClose.handler([volume]));
    const mask = text('C:\\Data\\*.bin');
    let old = 0;
    for (let turn = 0; turn < 2; turn++)
    {
        prepare([mask, span(OUT, 592)], 0, span(CURSOR, PAGE));
        const cursor = await js.compare(main, k.K_FIRST, api.FindFirstFileW.handler([NAME, OUT]));
        assert.notEqual(cursor, BAD);
        const token = frame[k.K_TOKEN];
        assert.notEqual(token, old);
        prepare([]);
        refuse(()=>send(main, k.K_RETIRE), k.BUSY);
        prepare([cursor], 0, [], token);
        assert.equal(call(other, k.K_FIND_CLOSE), 0);
        assert.equal(h.last(), 6);
        if (old)
        {
            prepare([cursor], 0, [], old);
            assert.equal(call(main, k.K_FIND_CLOSE), 0);
            assert.equal(h.last(), 6);
        }
        prepare([cursor, span(OUT, 320)], 0, [], token);
        await js.compare(main, k.K_NEXT, api.FindNextFileA.handler([cursor, OUT]), 1, remote);
        prepare([cursor], 0, [], token);
        await js.compare(main, k.K_FIND_CLOSE, api.FindClose.handler([cursor]), 2, remote);
        old = token;
    }
}

/** @param {Trial} h @param {Oracle} js @param {number} id */
async function copyDisc(h, js, id){
    const { k, disc, main, other, base, span, counted, record, words, refuse, transfer } = h;
    const { api } = js.first;
    const target = 'C:\\setup.bin';
    h.text(DISC);
    h.text(target, KEY);
    assert.equal(await api.CopyFileW.handler([NAME, KEY, 1]), 1);
    assert.equal(js.takeError(), 0);
    const expected = js.files.fileId(target);
    const args = [counted(DISC.slice(3)), counted(target.slice(3), KEY),
        NONE, span(META + 16, 56), span(REPORT, 32)];
    record(args);
    const copy = ()=>transfer(disc, main, id, k.COPY_NEW);
    const second = (META + 16) / 4 + 7;
    words.set([0, 0, ...pair(base + COPY), PAGE, 0, 1], second - 7);
    words.set([PAGE, 0, ...pair(base + COPY + PAGE), PAGE - 1, 0, 1], second);
    refuse(()=>transfer(disc, other, id, k.COPY_NEW), k.BAD_LAYOUT);
    refuse(copy, k.NEED_PAGE, [id, PAGE, 0, 0, PAGE, PAGE, 0], REPORT + 4);
    words.set(pair(base + BODY), second + 2);
    refuse(copy, k.BAD_RANGE);
    words.set(pair(base + COPY + PAGE), second + 2);
    words[second + 4]++;
    assert.equal(copy(), expected);
    const opened = js.files.open(target, { read: true });
    assert.ok(opened);
    const contents = await js.files.read(opened, 0, PAGE * 2);
    js.files.close(opened);
    assert.deepEqual(h.bytes.slice(COPY, COPY + PAGE * 2), contents);
    assert.equal(h.bytes[COPY + PAGE * 2], 0xcc);
    h.text(DISC);
    h.text(target, KEY);
    assert.equal(await api.CopyFileW.handler([NAME, KEY, 1]), 0);
    const error = js.takeError();
    assert.equal(error, 80);
    record([counted(DISC.slice(3)), counted(target.slice(3), KEY), ...args.slice(2)]);
    refuse(copy, -error);
    h.text(DISC);
    h.text(target, KEY);
    assert.equal(await api.CopyFileW.handler([NAME, KEY, 0]), 1);
    assert.equal(js.takeError(), 0);
    record([counted(DISC.slice(3)), counted(target.slice(3), KEY), ...args.slice(2)]);
    h.bytes.fill(0x55, COPY, COPY + PAGE * 2);
    assert.equal(transfer(disc, main, id, k.COPY_ACROSS), expected);
    assert.equal(js.files.fileId(target), expected);
    assert.deepEqual(h.bytes.slice(COPY, COPY + PAGE * 2), contents);
    const path = h.text(target);
    h.prepare([path, 0, span(OUT, 36)]);
    await js.compare(main, k.K_ATTRIBUTES_EX, api.GetFileAttributesExW.handler([NAME, 0, OUT]));
    h.prepare([expected, READ, 1, 0]);
    const reader = js.second.api;
    const file = await js.compare(other, k.K_OPEN_ID,
        reader.CreateFileW.handler([NAME, READ, 1, 0, 3, 0, 0]));
    assert.notEqual(file, BAD);
    const token = h.frame[k.K_TOKEN];
    h.prepare([path]);
    assert.equal(await js.compare(main, k.K_DELETE, api.DeleteFileW.handler([NAME])), 0);
    assert.equal(h.last(), 32);
    for (const offset of [0, PAGE])
    {
        h.prepare([expected, offset, 1, PAGE], 0, span(COPY + offset, PAGE));
        assert.equal(h.send(main, k.PIN_PAGE), 0);
    }
    const n = PAGE * 2;
    h.prepare([file, span(DATA, n), n, span(COUNT, 4), 0], 0, [], token);
    await js.compare(other, k.K_READ, reader.ReadFile.handler([file, DATA, n, COUNT, 0]));
    assert.deepEqual(h.actual.slice(DATA, DATA + n), contents);
    h.prepare([file], 0, [], token);
    await js.compare(other, k.K_CLOSE, reader.CloseHandle.handler([file]));
    const clone = 'C:\\clone.bin';
    h.text(clone, KEY);
    assert.equal(await api.CopyFileW.handler([NAME, KEY, 1]), 1);
    assert.equal(js.takeError(), 0);
    const output = COPY + n;
    words.set(pair(base + output), second - 5);
    words.set(pair(base + output + PAGE), second + 2);
    record([counted(target.slice(3)), counted(clone.slice(3), KEY), ...args.slice(2)]);
    const copied = transfer(main, main, expected, k.COPY_NEW);
    assert.equal(copied, js.files.fileId(clone));
    assert.notEqual(copied, expected);
    assert.deepEqual(h.bytes.slice(output, output + n), contents);
    h.prepare([h.text(clone, KEY)]);
    await js.compare(main, k.K_DELETE, api.DeleteFileW.handler([KEY]));
    release(h, main, expected, 0, COPY);
    release(h, main, expected, PAGE, COPY + PAGE);
    h.text(target);
    h.prepare([path]);
    assert.equal(await js.compare(main, k.K_DELETE, api.DeleteFileW.handler([NAME])), 1);
    h.prepare([path]);
    await js.compare(main, k.K_ATTRIBUTES, api.GetFileAttributesW.handler([NAME]));
    h.prepare([expected, READ, 1, 0], file);
    assert.equal(h.call(other, k.K_OPEN_ID), BAD);
    assert.equal(h.last(), 2);
}

/** @param {Trial} h @param {Oracle} js @param {Remote} remote */
async function discProgram(h, js, remote){
    const { k, main, disc, b, media, cat, span, base, bytes, words, frame, text,
        prepare, refuse, send, call } = h;
    const { image, iso, entry, compare } = js;
    const { api, maps } = js.first;
    assert.equal(media(b, k.DRIVE_INIT, [cat], 68), 1);
    bytes.set(image, IMAGE);
    bytes.fill(0xb7, BODY, BODY + 2 * PAGE);
    const size = image.byteLength;
    words.set([0, 0, ...pair(base + IMAGE), size, size], RUNS / 4);
    words.set(pair(size), META / 4);
    const runs = span(RUNS, 24);
    const end = span(META, 8);
    const args = [runs, NONE, span(REPORT, 12), cat, end, NONE];
    const n = media(b, k.ISO_LOAD, args, 68);
    assert.ok(n > k.ISO_HEADER * 4 && n < PAGE);
    bytes.fill(0, INDEX, INDEX + n);
    const index = span(INDEX, n);
    args[5] = index;
    assert.equal(media(b, k.ISO_LOAD, args, 68), n);
    h.adopt(disc);
    prepare([text(DISC), READ, 7, 0, 3, 0, 0]);
    const file = await compare(disc, k.K_CREATE,
        api.CreateFileW.handler([NAME, READ, 7, 0, 3, 0, 0]), 2, remote);
    assert.notEqual(file, BAD);
    const token = frame[k.K_TOKEN];
    const id = frame[k.K_NUMBER];
    assert.equal(id, js.files.fileId(DISC));
    const gap = entry.extents[1].at;
    const count = PAGE + 3;
    prepare([file, span(DATA, count), count, span(COUNT, 4), 0, runs, index, 0, end],
        0, [], token);
    words[RUNS / 4 + 5] = gap;
    refuse(()=>send(disc, k.K_READ), k.NEED_SECTOR, [...pair(gap), 2048]);
    words.set(pair(base + FRAME), RUNS / 4 + 2);
    refuse(()=>send(disc, k.K_READ), k.BAD_RANGE);
    words.set(pair(base + IMAGE), RUNS / 4 + 2);
    words[RUNS / 4 + 5] = size;
    await compare(disc, k.K_READ, api.ReadFile.handler([file, DATA, count, COUNT, 0]), 2, remote);
    assert.deepEqual(bytes.slice(DATA, DATA + count), await iso.read(entry, 0, count));
    prepare([file, 0, 0, 1]);
    assert.equal(await compare(disc, k.K_SEEK, api.SetFilePointer.handler([file, 0, 0, 1])),
        count);
    prepare([id, 0, runs, index, end], 0, span(BODY, PAGE - 1));
    refuse(()=>send(disc, k.PIN_ISO), k.BAD_RANGE);
    prepare([id, 0, runs, index, end], 0, span(BODY, PAGE));
    words[RUNS / 4 + 5] = gap;
    refuse(()=>send(disc, k.PIN_ISO), k.NEED_SECTOR, [...pair(gap), 2048]);
    words[RUNS / 4 + 5] = size;
    words.set(pair(gap + 1), META / 4);
    refuse(()=>send(disc, k.PIN_ISO), k.IO_DEVICE);
    words.set(pair(size), META / 4);
    const version = words[INDEX / 4];
    words[INDEX / 4] = 0;
    refuse(()=>send(disc, k.PIN_ISO), k.BAD_LAYOUT);
    words[INDEX / 4] = version;
    assert.equal(send(disc, k.PIN_ISO), 0);
    prepare([file, 0, 2, 0, 0, 0], 0, [], token);
    const section = await compare(disc, k.K_SECTION,
        maps.CreateFileMappingW.handler([file, 0, 2, 0, 0, 0]));
    assert.ok(section);
    const sectionToken = frame[k.K_TOKEN];
    const address = h.width === 8 ? FOUR + VIEW : VIEW;
    const map = [section, 4, 0, 0, PAGE * 2, address, address];
    prepare(map, 0, span(VIEW, PAGE * 2), sectionToken);
    refuse(()=>send(disc, k.K_MAP), k.NEED_PAGE, [KEEP, id, PAGE, 0, PAGE, 0]);
    prepare([id, PAGE, runs, index, end], 0, span(BODY + PAGE, PAGE));
    await remote.invoke(k.PIN_ISO);
    const expected = await iso.read(entry, 0, PAGE * 2);
    assert.deepEqual(bytes.slice(BODY, BODY + PAGE * 2), expected);
    prepare(map, 0, span(VIEW, PAGE * 2), sectionToken);
    const mapView = ()=>maps.MapViewOfFileEx.handler([section, 4, 0, 0, PAGE * 2, address]);
    assert.equal(await compare(disc, k.K_MAP, mapView()), address);
    assert.deepEqual(bytes.slice(VIEW, VIEW + PAGE * 2), h.mapped);
    const old = frame[k.K_TOKEN];
    prepare([address], 0, [], old);
    await compare(disc, k.K_UNMAP, maps.UnmapViewOfFile.handler([address]), 2, remote);
    prepare(map, 0, span(VIEW, PAGE * 2), sectionToken);
    assert.equal(await compare(disc, k.K_MAP, mapView(), 2, remote), address);
    const viewToken = frame[k.K_TOKEN];
    assert.notEqual(viewToken, old);
    prepare([address], 0, [], old);
    assert.equal(call(disc, k.K_UNMAP), 0);
    assert.equal(h.last(), 487);
    assert.deepEqual(bytes.slice(VIEW, VIEW + PAGE * 2), expected);
    prepare([file]);
    await compare(disc, k.K_CLOSE, api.CloseHandle.handler([file]));
    prepare([section], 0, [], token);
    assert.equal(call(disc, k.K_CLOSE), 0);
    assert.equal(h.last(), 6);
    prepare([section], 0, [], sectionToken);
    await compare(disc, k.K_CLOSE, api.CloseHandle.handler([section]), 2, remote);
    prepare([]);
    refuse(()=>send(disc, k.K_RETIRE), k.BUSY);
    assert.deepEqual(bytes.slice(VIEW, VIEW + PAGE * 2), h.mapped);
    prepare([address], 0, [], viewToken);
    assert.equal(await compare(disc, k.K_UNMAP, maps.UnmapViewOfFile.handler([address])), 1);
    assert.equal(frame[k.K_REPLY], 0);
    await copyDisc(h, js, id);
    release(h, disc, id, 0, BODY);
    release(h, disc, id, PAGE, BODY + PAGE);
    prepare([]);
    await compare(main, k.K_OEM, api.SetFileApisToOEM.handler());
    h.record([NONE, h.counted(DISC)]);
    refuse(()=>h.transfer(main, disc, 0, k.SWITCH_DIR), k.NOT_A_DIRECTORY);
    h.record([NONE, h.counted('D:\\')]);
    assert.equal(h.transfer(main, disc, 0, k.SWITCH_DIR),
        await api.SetCurrentDirectoryW.handler([NAME]));
    js.takeError();
    prepare([]);
    assert.equal(await compare(disc, k.K_IS_ANSI, api.AreFileApisANSI.handler(), 2, remote), 0);
    prepare([64, span(OUT, 128)]);
    await compare(disc, k.K_CURRENT, api.GetCurrentDirectoryW.handler([64, OUT]), 2, remote);
    prepare([]);
    await compare(disc, k.K_ANSI, api.SetFileApisToANSI.handler(), 2, remote);
    h.record([NONE, h.counted('C:\\')]);
    assert.equal(h.transfer(disc, main, 0, k.SWITCH_DIR),
        await api.SetCurrentDirectoryW.handler([NAME]));
    js.takeError();
    prepare([]);
    assert.equal(await compare(main, k.K_IS_ANSI, api.AreFileApisANSI.handler()), 1);
    prepare([]);
    assert.equal(call(disc, k.K_RETIRE), 1);
    refuse(()=>h.transfer(disc, main, 0, k.SWITCH_DIR), k.BAD_LAYOUT);
}

/** @param {Trial} h @param {Remote} remote @param {number} stale */
async function retire(h, remote, stale){
    const { main, other, k, prepare, call, send, frame, text, span, refuse, executor } = h;
    const directory = text('C:\\Private');
    prepare([directory]);
    assert.equal(call(main, k.K_MKDIR), 1);
    prepare([directory]);
    assert.equal(await remote.invoke(k.K_CHDIR), 1);
    prepare([]);
    await remote.invoke(k.K_OEM);
    prepare([text(PATH, KEY), READ, 7, 0, 3, 0, 0], 64);
    assert.equal(call(main, k.K_CREATE), 64);
    const held = frame[k.K_TOKEN];
    prepare([]);
    refuse(()=>send(main, k.K_RETIRE), k.BUSY);
    assert.equal(await remote.invoke(k.K_IS_ANSI), 0);
    prepare([64], 0, [], held);
    assert.equal(await remote.invoke(k.K_CLOSE), 1);
    const { word, slots, local, ticket, attach, detach, thunk } = executor;
    const lifetime = 300;
    assert.equal(attach(word, slots, local, ticket, lifetime, h.width, PID, 41), 0);
    /** @param {number} tag @param {number} op */
    const step = (tag, op)=>thunk(word, slots, local, tag, op, 2, ...span(FRAME, k.K_BYTES));
    prepare([]);
    assert.equal(step(lifetime, k.K_IS_ANSI), 0);
    assert.equal(h.value(), 0);
    assert.equal(detach(word, slots, local, lifetime), 0);
    refuse(()=>step(lifetime, k.K_IS_ANSI), k.BAD_LAYOUT);
    prepare([directory]);
    assert.equal(call(other, k.K_RMDIR), 0);
    assert.equal(h.last(), 32);
    prepare([]);
    assert.equal(call(main, k.K_IS_ANSI), 0);
    assert.equal(call(main, k.K_RETIRE), 1);
    refuse(()=>send(main, k.K_IS_ANSI), k.BAD_LAYOUT);
    refuse(()=>attach(word, slots, local, ticket, lifetime + 1, h.width, PID, 41), k.BAD_LAYOUT);
    const next = lifetime + 2;
    const pid = 0x410;
    assert.equal(attach(word, slots, local, ticket, next, h.width, pid, 41), 0);
    prepare([]);
    assert.equal(step(next, k.K_IS_ANSI), 0);
    assert.equal(h.value(), 1);
    prepare([0, 0]);
    assert.equal(step(next, k.K_CURRENT), 0);
    assert.equal(h.value(), 4);
    prepare([directory]);
    assert.equal(call(other, k.K_RMDIR), 1);
    prepare([text(PATH), READ, 7, 0, 3, 0, 0], 64);
    assert.equal(step(next, k.K_CREATE), 0);
    assert.equal(h.value(), 64);
    const fresh = frame[k.K_TOKEN];
    assert.notEqual(fresh, stale);
    prepare([64, 51, 0, 0]);
    refuse(()=>send(main, k.K_SEEK), k.BAD_LAYOUT);
    refuse(()=>step(lifetime, k.K_SEEK), k.BAD_LAYOUT);
    refuse(()=>detach(word, slots, local, lifetime), k.BAD_LAYOUT);
    const before = h.bytes.slice();
    await remote.invoke(k.K_SEEK, 2, k.BAD_LAYOUT);
    assert.deepEqual(h.bytes, before);
    refuse(()=>step(next, k.K_SEEK), k.STALE_IO);
    frame[k.K_EXPECT] = stale;
    assert.equal(step(next, k.K_SEEK), 0);
    assert.equal(h.value(), BAD);
    assert.equal(h.last(), 6);
    prepare([64, 0, 0, 1], 0, [], fresh);
    assert.equal(step(next, k.K_SEEK), 0);
    assert.equal(h.value(), 0);
    prepare([]);
    refuse(()=>step(next, k.K_RETIRE), k.BUSY);
    assert.equal(step(next, k.K_DRAIN), 0);
    assert.equal(h.value(), 1);
    refuse(()=>step(next, k.K_RETIRE), k.BUSY);
    assert.equal(detach(word, slots, local, next), 0);
    refuse(()=>attach(word, slots, local, ticket, next, h.width, pid, 42), k.BAD_LAYOUT);
    assert.equal(attach(word, slots, local, ticket, next + 1, h.width, pid, 42), 0);
    prepare([64], 0, [], fresh);
    assert.equal(step(next + 1, k.K_CLOSE), 0);
    assert.equal(h.value(), 1);
    prepare([]);
    assert.equal(step(next + 1, k.K_RETIRE), 0);
    assert.equal(h.value(), 1);
    assert.equal(detach(word, slots, local, next + 1), 0);
    assert.equal(call(other, k.K_RETIRE), 1);
}

/** @param {Trial} h */
function churn(h){
    const { executor, width, k, prepare, text, span, frame, refuse } = h;
    const { word, slots, local, ticket, attach, detach, thunk } = executor;
    const limit = k.PROCESS_BUDGET & 0xffff;
    assert.equal(limit, 256);
    assert.ok(k.PROCESS_BUDGET >>> 16 >= 16384);
    const table = createProcessTable({ process: 0x2000 }, h.run);
    let lifetime = 1000;
    /** @param {number} op @param {number} expected */
    function invoke(op, expected){
        assert.equal(thunk(word, slots, local, lifetime, op, 2, ...span(FRAME, k.K_BYTES)), 0);
        assert.equal(h.value(), expected);
    }
    /** @param {number} id @param {number} [tag] */
    const bind = (id, tag = ++lifetime)=>attach(word, slots, local, ticket, tag,
        width, id, id + 1);
    const leave = ()=>assert.equal(detach(word, slots, local, lifetime), 0);
    const create = ()=>table.create({ imagePath: 'C:\\Worker.exe', commandLine: '' });
    const name = text(PATH);
    let token = 0;
    try
    {
        for (let i = 0; i < limit; i++)
        {
            assert.equal(bind(create().id), 0);
            leave();
        }
        const pending = create();
        refuse(()=>bind(pending.id, lifetime + 1), k.NO_ROOM);
        const live = table.all();
        for (const process of live.slice(0, limit))
        {
            assert.equal(bind(process.id), 0);
            prepare([]);
            invoke(k.K_RETIRE, 1);
            leave();
            process.completed = true;
            process.exitCode = 0;
            if (process === live[0])
            {
                assert.equal(bind(pending.id), 0);
                leave();
            }
        }
        for (let i = 0; i < 16 * limit; i++)
        {
            const process = i === 0 ? pending : create();
            assert.equal(bind(process.id), 0);
            prepare([]);
            invoke(k.K_IS_ANSI, 1);
            prepare([name, READ, 7, 0, 3, 0, 0], 64);
            invoke(k.K_CREATE, 64);
            const next = frame[k.K_TOKEN];
            assert.notEqual(next, token);
            if (token)
            {
                prepare([64], 0, [], token);
                invoke(k.K_CLOSE, 0);
                assert.equal(h.last(), 6);
            }
            token = next;
            prepare([64], 0, [], token);
            invoke(k.K_CLOSE, 1);
            prepare([]);
            invoke(k.K_OEM, 0);
            invoke(k.K_RETIRE, 1);
            leave();
            process.completed = true;
            process.exitCode = 0;
        }
        assert.equal(table.count(), 17 * limit);
        refuse(()=>bind(live[0].id, lifetime + 1), k.BAD_LAYOUT);
    }
    finally
    {
        table.dispose();
    }
}

/** @param {Trial} h @param {Remote} remote @param {number} id */
async function aliases(h, remote, id){
    const { k, a, frame, prepare, span, media, counted, text, bytes, main, call } = h;
    const alias = 'P~1.BIN';
    const key = 'C:\\DATA\\p~1.bin';
    const args = [counted(PATH.slice(3)), counted(alias, KEY)];
    assert.equal(media(a, k.MAKE_SHORT, args, 0), alias.length);
    prepare([text(key)]);
    assert.equal(await remote.invoke(k.K_FILE_ID), id);
    const decoder = new TextDecoder('utf-16le');
    /** @param {number} offset @param {number} n */
    const name = (offset, n)=>decoder.decode(bytes.slice(offset, offset + 2 * n));
    prepare([text(key), span(REPORT, 128), 64]);
    assert.equal(name(REPORT, await remote.invoke(k.K_LONG)), PATH);
    prepare([text(PATH), span(REPORT, 128), 64]);
    assert.equal(name(REPORT, call(main, k.K_SHORT)), 'C:\\Data\\' + alias);
    prepare([text(key), span(OUT, 592)], 64, span(CURSOR, PAGE));
    assert.equal(await remote.invoke(k.K_FIRST), 64);
    assert.equal(name(OUT + 44, 8), 'Pack.bin');
    assert.equal(name(OUT + 564, 7), alias);
    assert.equal(h.view.getUint16(OUT + 578, true), 0);
    prepare([64], 0, [], frame[k.K_TOKEN]);
    assert.equal(call(main, k.K_FIND_CLOSE), 1);
}

/** @param {4 | 8} width @param {4 | 8} backing @param {number} seed */
async function program(width, backing, seed){
    const h = await setup(width, backing);
    const { k, a, words, media, counted, span, main, disc } = h;
    const body = Uint8Array.from({ length: 2 * PAGE }, (_, i)=>Math.imul(i + 1, seed) >>> 15);
    const js = await reference(h, body);
    let complete = false;
    try
    {
        h.bytes.set(body, BODY);
        const source = counted(PATH.slice(3));
        const size = span(META, 8);
        words.set(pair(10), META / 4);
        assert.equal(media(a, k.SOURCE_FILE, [source, size], 1), 1);
        assert.equal(media(a, k.SOURCE_FILE, [source, size], 2), 0);
        words.set(pair(body.length), META / 4);
        assert.equal(media(a, k.WRITABLE_FILE, [source, size], 0), 1);
        assert.equal(media(a, k.WRITABLE_DIR, [counted('WINDOWS')], 0), 1);
        const remote = await h.worker(main, 61, PID);
        try
        {
            const token = await fileOwners(h, js, remote, seed);
            await enumeration(h, js, remote);
            await profiles(h, js, remote);
            const reader = await h.worker(disc, 62, PID);
            try
            {
                await discProgram(h, js, reader);
            }
            finally
            {
                await reader.dispose();
            }
            await aliases(h, remote, js.files.fileId(PATH));
            await retire(h, remote, token);
        }
        finally
        {
            await remote.dispose();
        }
        churn(h);
        complete = true;
    }
    finally
    {
        await js.dispose();
        h.close(complete);
    }
}

for (const [width, backing] of /** @type {const} */ ([[4, 4], [8, 8], [4, 8], [8, 4]]))
{
    for (const seed of [0x4980431b, 0x69ed98a7])
    {
        test('file owner generations ' + width + '/' + backing + ', seed ' + seed, async()=>{
            assert.equal(SOURCE_SHA256, sourceDigest(PARTS.files));
            await program(width, backing, seed);
        });
    }
}
