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
import { guestOver, NO_HEAP } from '../../win32/common/guest.fixture.js';
import { createDriveFunctions } from '../../win32/kernel32/drives.js';
import { CLOSE_HANDLE, createFileFunctions } from '../../win32/kernel32/files.js';
import { createFileTimeFunctions } from '../../win32/kernel32/filetime.js';
import { createIoCompletionPorts } from '../../win32/kernel32/iocp.js';
import { createMappingFunctions } from '../../win32/kernel32/mapping.js';
import { createNamedObjects } from '../../win32/kernel32/named-objects.js';
import { createProfileFunctions } from '../../win32/kernel32/profile.js';
import { createThreadingFunctions } from '../../win32/kernel32/threading.js';
import { createVolume } from '../../win32/kernel32/vfs.js';
import { createMemoryStore } from '../internal/memory-store.fixture.js';
import { createFilesystemModule } from '../module.js';
import { SOURCE_SHA256 } from './files.bytes.js';
import { createFileTree, openFileKernel, openFileTree } from './files.js';

const FOUR = 2 ** 32;
const PAGE = 4096;
const NOW = 1712345678123;
const BOTH = 0xc0000000;
const READ = 0x80000000;
const BAD = 0xffffffff;
const NAME = 0x200;
const OTHER = 0x600;
const DST = 0x1000;
const MORE = 0x2000;
const DATA = 65529;
const COUNT = 0x13001;
const OV = 0x14000;
const ADDRESS = 0x20000;
const GUEST = 0x24000;
const ERROR = 0x25000;
const FRAME = 0x26000;
const CATALOG = 0x28000;
const BODY = 0x40000;
const SPARE = 0x48000;
const CURSOR = 0x50000;
const REGION = 0x60000;
const SENTINEL = 0x77aa5599;
const PATH = 'C:\\Data\\pack.bin';
const DIRECTORIES = ['WINDOWS', 'WINDOWS\\TEMP', 'WINDOWS\\system32',
    'WINDOWS\\system32\\drivers', 'WINDOWS\\system32\\drivers\\etc', 'WINDOWS\\inf',
    'WINDOWS\\Installer', 'Program Files', 'Program Files\\Common Files'];
const SHARING = { shareRead: true, shareWrite: true, shareDelete: true };
const NONE = [0, 0, 0, 0];

/** @param {number} n */
const pair = n=>[n >>> 0, Math.floor(n / FOUR) >>> 0];

/** @typedef {ReturnType<typeof openFileKernel>} Link */
/** @param {Link} entry */
const words = entry=>[entry.word, entry.slots, entry.local, entry.lifetime];

/** @param {4 | 8} width @param {4 | 8} memoryWidth */
async function setup(width, memoryWidth){
    const mixed = width !== memoryWidth;
    const reserve = memoryWidth === 8 ? FOUR : REGION * 2;
    const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 5 });
    assert.equal(run.address, memoryWidth === 8 ? 'i64' : 'i32');
    let owner = createFileTree(run, 16);
    const tree = openFileTree(run, owner.place);
    const k = tree.numbers;
    const space = run.place(reserve, { reaching: true, name: 'fsdata' });
    const base = mixed ? FOUR + 65536
        : width === 8 ? FOUR - 65536 : Math.ceil(space / 65536) * 65536;
    const guestBase = mixed ? 0 : base;
    run.reach(space, base - space, base - space + REGION);
    const buffer = bufferReaching(run.memory, base + REGION);
    const bytes = new Uint8Array(buffer, base, REGION);
    const view = new DataView(buffer, base, REGION);
    const frame = new Uint32Array(buffer, base + FRAME, k.K_BYTES / 4);
    const guest = bytes.subarray(0, GUEST);
    bytes.fill(0xcc);
    if (mixed)
    {
        assert.ok(base > FOUR && base % FOUR !== guestBase);
    }
    if (width === 8)
    {
        assert.ok(base + DATA < FOUR && base + DATA + 8 > FOUR && base + OV > FOUR);
    }
    /** @param {number} offset @param {number} n @param {number} [ready] */
    const span = (offset, n, ready = n)=>[...pair(base + offset), n, ready];
    const cat = span(CATALOG, k.CATALOG_BYTES);
    frame.fill(0);
    frame.set(cat);
    assert.equal(tree.media(k.DRIVE_INIT, 67, 0, 0, 0, ...span(FRAME, k.MEDIA_BYTES)), 1);
    assert.equal(tree.media(k.BIND_DRIVE, 67, 0, 0, 0, ...span(FRAME, k.MEDIA_BYTES)), 1);
    /** @param {string} name */
    function seedName(name){
        for (let i = 0; i < name.length; i++)
        {
            view.setUint16(NAME + 2 * i, name.charCodeAt(i), true);
        }
        return span(NAME, name.length * 2);
    }
    frame.set(seedName('C:\\NOWHERE'), 4);
    assert.equal(tree.media(k.ENTER_DIR, 0, 0, 0, 0, ...span(FRAME, k.MEDIA_BYTES)),
        k.PATH_NOT_FOUND);
    view.setUint32(DST, PAGE * 2 + 19, true);
    view.setUint32(DST + 4, 0, true);
    frame.set([...seedName('Data\\pack.bin'), ...span(DST, 8)]);
    assert.equal(tree.media(k.SOURCE_FILE, 1, 0, ...pair(NOW),
        ...span(FRAME, k.MEDIA_BYTES)), 1);
    for (const dir of DIRECTORIES)
    {
        seedName(dir);
        assert.equal(tree.call(k.CREATE_DIR, 0, 0, 0, 0, 0, ...pair(base + NAME),
            dir.length, dir.length, ...NONE, ...NONE), 1);
    }
    tree.dispose();
    guest.fill(0xcc);
    let entry = openFileKernel(run, owner.place, 1, mixed ? width : undefined);
    const last = ()=>view.getUint32(ERROR, true);
    const value = ()=>frame[k.K_RETURN] + FOUR * frame[k.K_RETURN + 1];

    /** @param {(number | number[])[]} args @param {number} [issue] @param {number[]} [grant] */
    function prepare(args, issue = 0, grant = NONE){
        frame.fill(0);
        args.forEach((v, i)=>frame.set(typeof v === 'number' ? pair(v) : v, 4 * i));
        frame.set(cat, k.K_CATALOG);
        frame.set(span(ERROR, 4), k.K_ERROR);
        frame.set(grant, k.K_GRANT);
        frame.set(pair(NOW), k.K_STAMP);
        frame[k.K_NEW] = issue;
        frame.fill(SENTINEL, k.K_RETURN);
        view.setUint32(ERROR, SENTINEL, true);
    }
    /** @param {number} op @param {number} [unit] @param {number} [ready] */
    const send = (op, unit = 2, ready = k.K_BYTES)=>entry.thunk(...words(entry),
        op, unit, ...span(FRAME, k.K_BYTES, ready));

    /** @param {number} op @param {number} code @param {number[]} [reply]
     * @param {number} [ready] */
    function refuse(op, code, reply = [], ready = k.K_BYTES){
        const before = bytes.slice();
        new Uint32Array(before.buffer, FRAME, frame.length).set(reply, k.K_REPLY);
        const here = bufferReaching(run.memory, entry.local * 4 + entry.bytes);
        const state = new Uint8Array(here, entry.word * 4, owner.bytes);
        const work = new Uint8Array(here, entry.local * 4, entry.bytes);
        const saved = state.slice();
        const privateBytes = work.slice();
        for (let i = 0; i < 2; i++)
        {
            assert.equal(send(op, 2, ready), code, String(op));
            assert.deepEqual(bytes, before);
            assert.deepEqual(state, saved);
            assert.deepEqual(work, privateBytes);
        }
    }

    /** @param {number} id @param {number} offset @param {number} data
     * @param {number} ready @param {number} [access] @param {number} [room]
     * @param {number} [old] */
    function pin(id, offset, data, ready, access = 1, room = PAGE, old = 0){
        prepare([id, offset, access, ready, old ? base + old : 0], 0, span(data, room));
        assert.equal(send(k.PIN_PAGE), 0);
        assert.equal(last(), SENTINEL);
    }
    /** @param {number} id @param {number} offset */
    function release(id, offset){
        prepare([id, offset]);
        assert.equal(send(k.PIN_INFO), 0);
        const revision = frame[k.K_REPLY + 1];
        const at = frame.slice(k.K_REPLY + 2, k.K_REPLY + 4);
        prepare([id, offset, revision + 1, [...at]]);
        refuse(k.RELEASE_PAGE, k.BUSY);
        frame[8] = revision;
        assert.equal(send(k.RELEASE_PAGE), 0);
    }
    function grow(){
        const next = createFileTree(run, 80);
        const wrong = openFileKernel(run, next.place, 4, width === 4 ? 8 : 4);
        assert.equal(entry.relocate(...words(entry), ...words(wrong)), k.BAD_LAYOUT);
        wrong.dispose();
        const fresh = openFileKernel(run, next.place, 2, width);
        const peer = openFileKernel(run, owner.place, 3, width);
        assert.equal(entry.relocate(...words(entry), ...words(fresh)), k.BUSY);
        peer.dispose();
        assert.equal(entry.relocate(...words(entry), ...words(fresh)), 0);
        assert.equal(send(k.K_SIZE), k.BAD_LAYOUT);
        const stale = entry;
        stale.dispose();
        owner.dispose();
        owner = next;
        entry = fresh;
        assert.equal(stale.thunk(...words(stale), k.K_SIZE, 2,
            ...span(FRAME, k.K_BYTES)), k.BAD_LAYOUT);
    }
    // cold: one run, one frame and one live kernel attachment for this program.
    return { width, run, k, base, bytes, guest, frame, last, value, prepare, span, send, pin,
        release, refuse, grow, guestBase, mixed, place: ()=>owner.place,
        /** @param {boolean} complete */
        close(complete){
            try
            {
                entry.dispose();
                if (complete)
                {
                    owner.dispose();
                }
            }
            finally
            {
                run.give(space);
                run.close();
            }
        } };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Trial */

/** @param {Trial} h @param {Uint8Array} body */
async function reference(h, body){
    const { width, guest: actual } = h;
    const memory = new Uint8Array(GUEST).fill(0xcc);
    const guest = guestOver(memory, width);
    const layer = createFilesystemModule();
    const writable = createMemoryStore({ 'Data\\pack.bin': body.slice() });
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW,
        drives: { C: { writable } } }, await logHost());
    let fetched = 0;
    let misses = 0;
    /**
         * @param {import('../internal/handles.js').FileHandle} node @param {number} n
         * @param {import('../internal/memory-store.js').Put} put
         * @returns {number}
         */
    const readInto = (node, n, put)=>{
        if (misses)
        {
            throw Object.assign(new Error('synthetic piece away'), {
                code: 'BLOCK_MISS', blocks: [{ index: misses }],
            });
        }
        return fs.readInto(node, n, put);
    };
    const files = createVolume({ ...fs, readInto }, async blocks=>{
        assert.equal(blocks[0].index, misses);
        fetched++;
        misses--;
        await Promise.resolve();
    });
    let error = SENTINEL;
    /** @param {number} n */
    const setLastError = n=>{ error = n; };
    const handles = createHandleTable();
    const namedObjects = createNamedObjects();
    const ports = createIoCompletionPorts({ guest, pointerSize: width,
        kernel: { handles, onTimeout: ()=>{} },
        setLastError, setLastErrorFor: (_, code)=>setLastError(code), currentThread: ()=>null,
        park: ()=>0, signalEvent: ()=>{} });
    const api = createFileFunctions({ guest, pointerSize: width, heap: NO_HEAP, handles,
        files: /** @type {Parameters<typeof createFileFunctions>[0]['files']} */ (files),
        namedObjects, setLastError, ports, writeConsole: ()=>{} });
    for (const dir of DIRECTORIES)
    {
        assert.equal(files.stat('C:\\' + dir)?.isDirectory, true, dir);
    }
    const threading = createThreadingFunctions({ guest, pointerSize: width, kernel: { handles },
        namedObjects, setLastError, park: ()=>0, currentThread: ()=>null,
        handleType: id=>handles.typeOf(id), retainNode: node=>files.retain(node),
        close: id=>api[CLOSE_HANDLE](id) });
    const drives = createDriveFunctions({ guest, pointerSize: width, drives: ()=>['C'],
        currentDirectory: ()=>files.currentDirectory(), setLastError,
        stat: path=>files.stat(path), handles });
    const profile = createProfileFunctions({ guest, heap: NO_HEAP, setLastError,
        files: /** @type {Parameters<typeof createProfileFunctions>[0]['files']} */ (files) });
    const times = createFileTimeFunctions({ guest, setLastError,
        resolveHandle: (id, type)=>handles.resolve(id, type), setModified: files.setModified,
        list: (path, pattern)=>files.list(path, pattern),
        stat: path=>files.stat(path), fileId: path=>files.fileId(path) });
    /** @type {Set<number>} */
    const dirty = new Set();
    const maps = createMappingFunctions({ guest, pointerSize: width, namedObjects, handles,
        setLastError, handleAccess: id=>handles.access(id), allocate: ()=>0, allocateAt: ()=>true,
        mapFile: ()=>false, own: ()=>true, back: ()=>true, release: ()=>{},
        watchWrites: ()=>({ // cold: one simulated write watch for a mapped file.
            take(from, count){
                const found = [];
                for (let i = Math.floor(from / PAGE); i * PAGE < from + count; i++)
                {
                    if (dirty.delete(i))
                    {
                        found.push(i);
                    }
                }
                return found;
            },
        }),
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

    /** @param {number} at @param {string} text @param {number} [unit] */
    function string(at, text, unit = 2){
        guest.setText(at, text, unit === 2);
        const n = unit * (text.length + 1);
        actual.set(memory.subarray(at, at + n), at);
        return h.span(at, n);
    }
    /** @param {number} op @param {unknown} response @param {number} [unit] */
    async function compare(op, response, unit = 2){
        const expected = Number(await response);
        const k = h.k;
        const publishing = [k.K_CREATE, k.K_CREATE2, k.K_REOPEN, k.K_SECTION, k.K_OPEN_SECTION,
            k.K_FIRST, k.K_FIRST_EX];
        if (publishing.includes(op))
        {
            h.frame[k.K_NEW] = expected && expected !== BAD ? expected : 0x400040;
        }
        if (op === k.K_DUP && expected && (h.frame[12] || h.frame[13]))
        {
            h.frame[k.K_NEW] = Number(guest.ptr(MORE));
        }
        assert.equal(h.send(op, unit), 0, String(op));
        const result = op === k.K_MAP && expected ? expected + h.guestBase : expected;
        assert.equal(h.value(), result, String(op));
        assert.equal(h.last(), error, 'last error for ' + op);
        assert.deepEqual(actual, memory, 'guest bytes for ' + op);
        error = SENTINEL;
        return expected;
    }
    // cold: the real handler tables and guest for one reference run.
    return { api, guest, maps, memory, files, drives, profile, times, threading, dirty,
        compare, string, fetched: ()=>fetched, miss(){ misses = 2; },
        dispose: ()=>layer.dispose() };
}

/** @typedef {Awaited<ReturnType<typeof reference>>} Oracle */

/** @param {Trial} h @param {Oracle} js */
async function frameLayout(h, js){
    const { k, prepare, span, frame, refuse } = h;
    assert.equal(k.ISO_ENTRY_BYTES, 40);
    const layout = [k.K_GUEST, k.K_NEW, k.K_EXPECT, k.K_CATALOG, k.K_ERROR, k.K_GRANT,
        k.K_STAMP, k.K_RETURN, k.K_NUMBER, k.K_TOKEN, k.K_REPLY, k.K_BYTES];
    assert.deepEqual(layout, [24, 36, 37, 38, 42, 46, 50, 52, 54, 55, 56, 248]);
    // GetLogicalDrives consumes no API arguments. Fill every slot to exercise validation.
    const args = Array.from({ length: 9 }, (_, i)=>span(DST + 4 * i, 4, 3));
    prepare(args, 0x400040, span(SPARE, 4, 3));
    frame[k.K_EXPECT] = 0x1001;
    frame[k.K_CATALOG + 3]--;
    frame[k.K_ERROR + 3]--;
    const fields = [0, 4, 8, 12, 16, 20, 24, 28, 32, k.K_CATALOG, k.K_ERROR, k.K_GRANT];
    for (const [i, field] of fields.entries())
    {
        refuse(k.K_DRIVES, k.NEED_ARGUMENT, [i + 1]);
        frame[field + 3]++;
    }
    for (const at of [DST + 35, CATALOG + k.CATALOG_BYTES - 1, ERROR + 3])
    {
        frame.set(span(at, 4), k.K_GRANT);
        refuse(k.K_DRIVES, k.BAD_RANGE);
    }
    frame.set(span(SPARE, 4, 5), k.K_GRANT);
    refuse(k.K_DRIVES, k.BAD_RANGE);
    frame.set(span(SPARE, 4), k.K_GRANT);
    const inputs = frame.slice(0, k.K_RETURN);
    await js.compare(k.K_DRIVES, js.drives.GetLogicalDrives.handler());
    assert.deepEqual(frame.subarray(0, k.K_RETURN), inputs);
}

/** @param {Trial} h @param {Oracle} js */
function guardPointer(h, js){
    js.memory.fill(0xa7, MORE - 1, MORE + 9);
    h.guest.fill(0xa7, MORE - 1, MORE + 9);
}

/** @param {Trial} h @param {Oracle} js */
async function fileParts(h, js){
    const { k, prepare, span, frame, width, refuse } = h;
    for (const unit of [1, 2])
    {
        const get = unit === 1 ? js.api.GetFullPathNameA : js.api.GetFullPathNameW;
        for (const path of ['PACK.BIN', 'C:\\Data\\'])
        {
            const args = [js.string(NAME, path, unit), 200, span(DST, unit * 200)];
            guardPointer(h, js);
            prepare([...args, span(MORE, width)]);
            if (h.mixed)
            {
                frame.set(pair(DST), k.K_GUEST);
            }
            if (unit === 2 && path === 'PACK.BIN')
            {
                if (h.mixed)
                {
                    frame.set(pair(0), k.K_GUEST);
                    refuse(k.K_FULL, k.BAD_RANGE);
                    frame.set(pair(FOUR - 4), k.K_GUEST);
                    refuse(k.K_FULL, k.BAD_RANGE);
                    frame.set(pair(DST), k.K_GUEST);
                }
                frame.set(span(MORE, width - 1), 12);
                refuse(k.K_FULL, k.BAD_RANGE);
                frame.set(span(MORE, width, width - 1), 12);
                refuse(k.K_FULL, k.NEED_ARGUMENT, [4]);
                frame.set(span(MORE, width), 12);
            }
            const response = get.handler([NAME, 200, DST, MORE]);
            const part = Number(js.guest.ptr(MORE));
            assert.equal(part, path === 'PACK.BIN' ? DST + 8 * unit : 0);
            if (part)
            {
                js.guest.setIptr(MORE, h.guestBase + part);
            }
            await js.compare(k.K_FULL, response, unit);
            assert.equal(h.guest[MORE - 1], 0xa7);
            assert.equal(h.guest[MORE + width], 0xa7);
            if (h.mixed && part)
            {
                const limitBase = FOUR - 200 * unit;
                guardPointer(h, js);
                prepare([...args, span(MORE, width)]);
                frame.set(pair(limitBase), k.K_GUEST);
                const atLimit = get.handler([NAME, 200, DST, MORE]);
                js.guest.setIptr(MORE, limitBase + Number(js.guest.ptr(MORE)) - DST);
                await js.compare(k.K_FULL, atLimit, unit);
                assert.equal(h.guest[MORE + width], 0xa7);
            }
        }
    }
}

/** @param {Trial} h @param {Oracle} js @param {number} opened */
async function paths(h, js, opened){
    const { k, prepare, span, refuse } = h;
    const { api, drives, compare, string } = js;
    prepare([]);
    await compare(k.K_DRIVES, drives.GetLogicalDrives.handler());
    prepare([span(DST, 98), 49]);
    await compare(k.K_VOLUME_FIRST, drives.FindFirstVolumeW.handler([DST, 49]));
    prepare([span(DST, 100), 50]);
    const volume = await compare(k.K_VOLUME_FIRST, drives.FindFirstVolumeW.handler([DST, 50]));
    prepare([volume, span(DST, 100), 50]);
    await compare(k.K_VOLUME_NEXT, drives.FindNextVolumeW.handler([volume, DST, 50]));
    prepare([volume]);
    await compare(k.K_VOLUME_CLOSE, drives.FindVolumeClose.handler([volume]));
    for (const n of [2, 20])
    {
        js.guest.set32(COUNT, n);
        h.guest.set(js.memory.subarray(COUNT, COUNT + 4), COUNT);
        prepare([span(DST, 2 * n), span(COUNT, 4)]);
        await compare(k.K_HOST, drives.GetComputerNameW.handler([DST, COUNT]));
    }
    for (const n of [0, 4, 5, 80])
    {
        prepare([n, span(DST, 2 * n)]);
        await compare(k.K_DRIVE_STRINGS, drives.GetLogicalDriveStringsW.handler([n, DST]));
    }
    const root = string(NAME, 'C:\\', 1);
    prepare([root]);
    await compare(k.K_DRIVE_TYPE, drives.GetDriveTypeA.handler([NAME]), 1);
    prepare([root, span(DST, 4), 0, span(MORE, 4), span(COUNT, 4)]);
    await compare(k.K_SPACE, drives.GetDiskFreeSpaceA.handler([NAME, DST, 0, MORE, COUNT]), 1);
    for (const n of [4, 5])
    {
        const out = [span(DST, 80), 40, span(COUNT, 4), span(OV, 4), 0, span(MORE, n * 2), n];
        const places = [DST, 40, COUNT, OV, 0, MORE, n];
        prepare([string(NAME, 'C:\\'), ...out]);
        await compare(k.K_VOLUME_INFO, drives.GetVolumeInformationW.handler([NAME, ...places]));
        prepare([opened, ...out]);
        await compare(k.K_HANDLE_VOLUME,
            drives.GetVolumeInformationByHandleW.handler([opened, ...places]));
    }
    const dir = string(NAME, 'C:\\Data');
    prepare([dir, span(DST, 8), span(MORE, 8), span(COUNT, 8)]);
    await compare(k.K_SPACE_EX, drives.GetDiskFreeSpaceExW.handler([NAME, DST, MORE, COUNT]));
    prepare([dir]);
    await compare(k.K_FILE_ID, js.files.fileId('C:\\Data'));
    const backup = 0x02000000;
    prepare([dir, READ, 7, 0, 3, backup, 0]);
    const folder = await compare(k.K_CREATE,
        api.CreateFileW.handler([NAME, READ, 7, 0, 3, backup, 0]));
    assert.notEqual(folder, BAD);
    const peer = await duplicate(h, js, folder);
    for (const [id, type, n] of [[folder, 11, 80], [peer, 10, 112], [folder, 10, 112],
        [peer, 10, 512], [peer, 10, 512], [folder, 11, 512]])
    {
        prepare([id, type, span(DST, n), n]);
        await compare(k.K_INFO_EX, js.times.GetFileInformationByHandleEx.handler([
            id, type, DST, n,
        ]));
    }
    await closeHandle(h, js, peer);
    await closeHandle(h, js, folder);
    prepare([dir]);
    await compare(k.K_CHDIR, api.SetCurrentDirectoryW.handler([NAME]));
    prepare([40, span(DST, 80)]);
    await compare(k.K_CURRENT, api.GetCurrentDirectoryW.handler([40, DST]));
    const failures = /** @type {const} */ ([
        ['C:\\NOWHERE', 2], ['C:\\NOWHERE\\SUB', 3], [PATH, 267], [PATH + '\\SUB', 3],
    ]);
    for (const unit of [1, 2])
    {
        const change = unit === 1 ? api.SetCurrentDirectoryA : api.SetCurrentDirectoryW;
        const current = unit === 1 ? api.GetCurrentDirectoryA : api.GetCurrentDirectoryW;
        for (const [path, error] of failures)
        {
            prepare([string(NAME, path, unit)]);
            assert.equal(await compare(k.K_CHDIR, change.handler([NAME]), unit), 0);
            assert.equal(h.last(), error, path);
            prepare([40, span(DST, 40 * unit)]);
            assert.equal(await compare(k.K_CURRENT, current.handler([40, DST]), unit), 7);
        }
    }
    for (const path of ['.\\pack.bin', '..\\Data\\pack.bin', 'C:/Data/PACK.BIN', 'C:\\Data\\'])
    {
        const name = string(NAME, path);
        for (const n of [1, 200])
        {
            prepare([name, n, span(DST, 2 * n), 0]);
            await compare(k.K_FULL, api.GetFullPathNameW.handler([NAME, n, DST, 0]));
        }
        prepare([name]);
        await compare(k.K_ATTRIBUTES, api.GetFileAttributesW.handler([NAME]));
    }
    await fileParts(h, js);
    const file = string(NAME, 'PACK.BIN');
    prepare([file, span(DST, 100), 50]);
    await compare(k.K_LONG, api.GetLongPathNameW.handler([NAME, DST, 50]));
    prepare([file, span(DST, 100), 50]);
    await compare(k.K_SHORT, api.GetShortPathNameW.handler([NAME, DST, 50]));
    prepare([file, 0, span(DST, 35)]);
    refuse(k.K_ATTRIBUTES_EX, k.BAD_RANGE);
    prepare([file, 0, span(DST, 36)]);
    await compare(k.K_ATTRIBUTES_EX, api.GetFileAttributesExW.handler([NAME, 0, DST]));
    prepare([file, span(NAME, 100), 50]);
    await compare(k.K_LONG, api.GetLongPathNameW.handler([NAME, NAME, 50]));
    prepare([file, 100, span(NAME, 200), 0]);
    await compare(k.K_FULL, api.GetFullPathNameW.handler([NAME, 100, NAME, 0]));
    const other = string(OTHER, 'notes.txt');
    prepare([other, BOTH, 7, 0, 1, 0, 0]);
    refuse(k.K_CREATE, k.NEED_HANDLE);
    const note = await compare(k.K_CREATE,
        api.CreateFileW.handler([OTHER, BOTH, 7, 0, 1, 0, 0]));
    assert.notEqual(note, BAD);
    prepare([note]);
    await compare(k.K_CLOSE, api.CloseHandle.handler([note]));
    const mask = string(NAME, '*.txt');
    prepare([mask, span(DST, 592)], 0x440);
    refuse(k.K_FIRST, k.NEED_CURSOR, [44 + 2 * 'notes.txt'.length]);
    prepare([mask, span(DST, 592)], 0, span(CURSOR, 2048));
    const find = await compare(k.K_FIRST, api.FindFirstFileW.handler([NAME, DST]));
    assert.notEqual(find, BAD);
    prepare([find, span(DST, 592)]);
    await compare(k.K_NEXT, api.FindNextFileW.handler([find, DST]));
    prepare([find]);
    await compare(k.K_FIND_CLOSE, api.FindClose.handler([find]));
    prepare([mask, 1, span(DST, 592), 0, 0, 2], 0, span(CURSOR, 2048));
    const ex = await compare(k.K_FIRST_EX,
        api.FindFirstFileExW.handler([NAME, 1, DST, 0, 0, 2]));
    assert.notEqual(ex, BAD);
    prepare([ex, span(CURSOR, 592)]);
    refuse(k.K_NEXT, k.BAD_RANGE);
    prepare([ex]);
    await compare(k.K_FIND_CLOSE, api.FindClose.handler([ex]));
    prepare([other, string(NAME, 'later.txt')]);
    await compare(k.K_MOVE, api.MoveFileW.handler([OTHER, NAME]));
    prepare([string(NAME, 'later.txt')]);
    await compare(k.K_DELETE, api.DeleteFileW.handler([NAME]));
    await moveAndReuse(h, js);
    prepare([string(NAME, 'C:\\')]);
    await compare(k.K_CHDIR, api.SetCurrentDirectoryW.handler([NAME]));
}

/** @param {Trial} h @param {Oracle} js */
async function moveAndReuse(h, js){
    const { k, prepare, span, frame, pin, guest, width } = h;
    const { api, compare, string, memory } = js;
    const file = string(NAME, 'scratch.tmp');
    const access = BOTH + 0x10000;
    prepare([file, access, 7, 1, 0]);
    const handle = await compare(k.K_CREATE2, api.CreateFile2.handler([NAME, access, 7, 1, 0]));
    assert.notEqual(handle, BAD);
    const id = frame[k.K_NUMBER];
    const old = frame[k.K_TOKEN];
    const extended = 16 + 2 * width;
    memory.fill(0, MORE, MORE + extended);
    js.guest.set32(MORE, extended);
    js.guest.set32(MORE + 8, 0x40000000);
    guest.set(memory.subarray(MORE, MORE + extended), MORE);
    prepare([file, READ, 7, 3, span(MORE, extended - 1)], 0x400040);
    h.refuse(k.K_CREATE2, k.BAD_RANGE);
    prepare([file, READ, 7, 3, span(MORE, extended)]);
    const extra = await compare(k.K_CREATE2, api.CreateFile2.handler([NAME, READ, 7, 3, MORE]));
    assert.notEqual(extra, BAD);
    const close = [BAD, extra, BAD, 0, 0, 0, 3];
    prepare(close);
    assert.equal(await compare(k.K_DUP, js.threading.DuplicateHandle.handler(close)), 1);
    prepare([extra, span(MORE, 4)]);
    await compare(k.K_SIZE, api.GetFileSize.handler([extra, MORE]));
    assert.equal(h.last(), 6);
    pin(id, 0, BODY + 6 * PAGE, 0);
    prepare([handle, span(DATA, 12), 12, span(COUNT, 4), 0]);
    await compare(k.K_WRITE, api.WriteFile.handler([handle, DATA, 12, COUNT, 0]));
    const record = 2 * width + 4;
    const target = 'moved.tmp';
    const n = record + target.length * 2;
    memory.fill(0, MORE, MORE + record);
    js.guest.set32(MORE + record - 4, target.length * 2);
    js.guest.setText(MORE + record, target, true);
    guest.set(memory.subarray(MORE, MORE + n + 2), MORE);
    for (const length of [n - 1, n])
    {
        prepare([handle, 3, span(MORE, length), length]);
        await compare(k.K_SET_INFO,
            api.SetFileInformationByHandle.handler([handle, 3, MORE, length]));
    }
    assert.equal(h.value(), 1);
    for (const flag of [0, 2, 4, 7])
    {
        prepare([handle, span(DST, 200), 100, flag]);
        await compare(k.K_FINAL, api.GetFinalPathNameByHandleW.handler([handle, DST, 100, flag]));
    }
    prepare([file, BOTH, 7, 0, 1, 0, 0]);
    const other = await compare(k.K_CREATE,
        api.CreateFileW.handler([NAME, BOTH, 7, 0, 1, 0, 0]));
    assert.notEqual(other, BAD);
    assert.notEqual(frame[k.K_NUMBER], id);
    await closeHandle(h, js, handle);
    prepare([string(OTHER, target), BOTH, 7, 0, 3, 0, 0]);
    const again = await compare(k.K_CREATE,
        api.CreateFileW.handler([OTHER, BOTH, 7, 0, 3, 0, 0]));
    assert.equal(frame[k.K_NUMBER], id);
    assert.notEqual(frame[k.K_TOKEN], old);
    prepare([again]);
    frame[k.K_EXPECT] = old;
    assert.equal(h.send(k.K_CLOSE), 0);
    assert.equal(h.value(), 0);
    assert.equal(h.last(), 6);
    prepare([again, span(DST, 20), 20, span(COUNT, 4), 0]);
    await compare(k.K_READ, api.ReadFile.handler([again, DST, 20, COUNT, 0]));
    assert.equal(js.guest.u32(COUNT), 12);
    js.guest.set64(MORE, 5);
    guest.set(memory.subarray(MORE, MORE + 8), MORE);
    prepare([again, 6, span(MORE, 8), 8]);
    await compare(k.K_SET_INFO, api.SetFileInformationByHandle.handler([again, 6, MORE, 8]));
    await seek(h, js, again, 0, 1);
    assert.equal(js.guest.u32(MORE), 12);
    await closeHandle(h, js, again);
    await closeHandle(h, js, other);
    h.release(id, 0);
    for (const path of ['scratch.tmp', target])
    {
        prepare([string(NAME, path)]);
        await compare(k.K_DELETE, api.DeleteFileW.handler([NAME]));
    }
}

/** @param {Trial} h @param {Oracle} js */
async function profiles(h, js){
    const { k, prepare, span, frame, refuse } = h;
    const { api, profile, compare, string, files } = js;
    prepare([string(NAME, 'C:\\WINDOWS'), 0]);
    assert.equal(await compare(k.K_MKDIR, api.CreateDirectoryW.handler([NAME, 0])), 0);
    assert.equal(h.last(), 183);
    const section = string(NAME, 'Startup');
    const key = string(OTHER, 'Width');
    const value = string(MORE, '1920');
    const file = string(OV, 'opts.ini');
    const args = [section, key, value, file];
    const expected = new TextEncoder().encode('[Startup]\r\nWidth=1920\r\n');
    prepare(args);
    refuse(k.K_INI_WRITE, k.NEED_PAGE, [SENTINEL, 0, 0, 0, 0, expected.length]);
    prepare(args, 0, span(SPARE, PAGE));
    await compare(k.K_INI_WRITE,
        profile.WritePrivateProfileStringW.handler([NAME, OTHER, MORE, OV]));
    const number = frame[k.K_NUMBER];
    assert.ok(number >= 64 && number < SENTINEL);
    assert.deepEqual(h.bytes.subarray(SPARE, SPARE + expected.length), expected);
    assert.equal(h.bytes[SPARE + expected.length], 0xcc);
    const node = files.open('C:\\WINDOWS\\opts.ini', { read: true });
    assert.ok(node);
    assert.deepEqual(await files.read(node, 0, expected.length), expected);
    files.close(node);
    for (const size of [1, 3, 5, 60])
    {
        prepare([section, key, 0, span(DST, 2 * size), size, file]);
        await compare(k.K_INI_STRING,
            profile.GetPrivateProfileStringW.handler([NAME, OTHER, 0, DST, size, OV]));
        prepare([span(DST, 2 * size), size, file]);
        await compare(k.K_INI_NAMES,
            profile.GetPrivateProfileSectionNamesW.handler([DST, size, OV]));
    }
    prepare([section, key, 800, file]);
    await compare(k.K_INI_INT, profile.GetPrivateProfileIntW.handler([NAME, OTHER, 800, OV]));
    prepare([section, span(DST, 80), 40, file]);
    await compare(k.K_INI_SECTION, profile.GetPrivateProfileSectionW.handler([NAME, DST, 40, OV]));
    prepare([section, key, string(MORE, '1280'), file]);
    await compare(k.K_INI_WRITE,
        profile.WritePrivateProfileStringW.handler([NAME, OTHER, MORE, OV]));
    const saved = new TextEncoder().encode('[Startup]\r\nWidth=1280\r\n');
    assert.deepEqual(h.bytes.subarray(SPARE, SPARE + saved.length), saved);
    const lines = string(MORE, 'Width=640\0Height=480\0');
    prepare([section, lines, file]);
    await compare(k.K_INI_REPLACE, profile.WritePrivateProfileSectionW.handler([NAME, MORE, OV]));
    prepare([section, span(DST, 128), 64, file]);
    await compare(k.K_INI_SECTION, profile.GetPrivateProfileSectionW.handler([NAME, DST, 64, OV]));
    const reopened = files.open('C:\\WINDOWS\\opts.ini', { read: true });
    assert.ok(reopened);
    const contents = await files.read(reopened, 0, PAGE);
    files.close(reopened);
    assert.deepEqual(h.bytes.subarray(SPARE, SPARE + contents.length), contents);
    const group = string(NAME, 'Startup', 1);
    const binary = string(OTHER, 'Binary', 1);
    const path = string(OV, 'opts.ini', 1);
    prepare([group, binary, span(DATA, 5), 5, path]);
    await compare(k.K_INI_PACK,
        profile.WritePrivateProfileStructA.handler([NAME, OTHER, DATA, 5, OV]), 1);
    for (const length of [4, 5])
    {
        prepare([group, binary, span(DST, length), length, path]);
        await compare(k.K_INI_STRUCT,
            profile.GetPrivateProfileStructA.handler([NAME, OTHER, DST, length, OV]), 1);
    }
    assert.deepEqual(h.guest.subarray(DST, DST + 5), h.guest.subarray(DATA, DATA + 5));
    h.release(number, 0);
}

/** @param {Trial} h @param {Oracle} js @param {number} handle @param {number} distance
 * @param {number} [origin] */
async function seek(h, js, handle, distance, origin = 0){
    const move = h.width === 4 ? pair(distance) : [distance];
    h.prepare([handle, ...move, h.span(MORE, 8), origin]);
    await js.compare(h.k.K_SEEK_EX,
        js.api.SetFilePointerEx.handler([handle, ...pair(distance), MORE, origin]));
}

/** @param {Trial} h @param {Oracle} js @param {number} handle @param {number} [rights] */
async function duplicate(h, js, handle, rights){
    const flags = rights === undefined ? 2 : 0;
    guardPointer(h, js);
    h.prepare([BAD, handle, BAD, h.span(MORE, h.width - 1), rights ?? 0, 0, flags], 0x400040);
    h.refuse(h.k.K_DUP, h.k.BAD_RANGE);
    h.frame.set(h.span(MORE, h.width, h.width - 1), 12);
    h.refuse(h.k.K_DUP, h.k.NEED_ARGUMENT, [4]);
    h.frame.set(h.span(MORE, h.width), 12);
    await js.compare(h.k.K_DUP, js.threading.DuplicateHandle.handler([
        BAD, handle, BAD, MORE, rights ?? 0, 0, flags,
    ]));
    assert.equal(h.guest[MORE - 1], 0xa7);
    assert.equal(h.guest[MORE + h.width], 0xa7);
    return Number(js.guest.ptr(MORE));
}

/** @param {Trial} h @param {Oracle} js @param {number} id */
async function closeHandle(h, js, id){
    h.prepare([id]);
    await js.compare(h.k.K_CLOSE, js.api.CloseHandle.handler([id]));
}

/** @param {Trial} h @param {Oracle} js @param {number} file */
async function mappings(h, js, file){
    const { k, guestBase, span, prepare, refuse, send, bytes } = h;
    const { api, maps, memory, dirty, compare, string } = js;
    const name = string(NAME, 'MappedPack');
    prepare([file, 0, 4, 0, 0, name]);
    const section = await compare(k.K_SECTION,
        maps.CreateFileMappingW.handler([file, 0, 4, 0, 0, NAME]));
    assert.ok(section);
    const reader = await duplicate(h, js, section, 4);
    prepare([2, 0, name]);
    const writer = await compare(k.K_OPEN_SECTION,
        maps.OpenFileMappingW.handler([2, 0, NAME]));
    assert.ok(writer);
    await closeHandle(h, js, section);
    const n = PAGE + 21;
    const mapping = span(ADDRESS, n);
    const address = guestBase + ADDRESS;
    prepare([reader, 2, 0, 0, n, address], 0, mapping);
    if (h.mixed)
    {
        h.frame.set(pair(address), k.K_GUEST);
    }
    await compare(k.K_MAP, maps.MapViewOfFileEx.handler([reader, 2, 0, 0, n, ADDRESS]));
    prepare([writer, 2, 0, 0, n, address]);
    refuse(k.K_MAP, k.NEED_VIEW, [...pair(n), 0, 0]);
    prepare([writer, 2, 0, 0, n, address], 0, mapping);
    if (h.mixed)
    {
        refuse(k.K_MAP, k.BAD_RANGE);
        h.frame.set(pair(address), k.K_GUEST);
        h.frame.set(pair(FOUR + n), 16);
        refuse(k.K_MAP, k.BAD_RANGE);
        h.frame.set(pair(n), 16);
        h.frame.set(pair(FOUR + address), 20);
        refuse(k.K_MAP, k.BAD_RANGE);
        h.frame.set(pair(address), 20);
    }
    await compare(k.K_MAP, maps.MapViewOfFileEx.handler([writer, 2, 0, 0, n, ADDRESS]));
    assert.deepEqual([...h.frame.slice(k.K_REPLY, k.K_REPLY + 2)], pair(address));
    if (h.mixed)
    {
        prepare([writer, 2, 0, 0, n, address], 0, span(CURSOR, n));
        h.frame.set(pair(address), k.K_GUEST);
        assert.equal(send(k.K_MAP), 0);
        assert.equal(h.value(), 0);
        assert.equal(h.last(), 487);
        assert.deepEqual(h.guest, memory);
        prepare([h.base + ADDRESS, 1]);
        refuse(k.K_MARK, k.BAD_RANGE);
    }
    await closeHandle(h, js, writer);
    await seek(h, js, file, 3);
    prepare([file]);
    await compare(k.K_END, api.SetEndOfFile.handler([file]));
    assert.equal(h.last(), 1224);
    const at = ADDRESS + PAGE + 8;
    bytes[at] ^= 0x5a;
    memory[at] ^= 0x5a;
    dirty.add(Math.floor(at / PAGE));
    prepare([guestBase + at, 1]);
    assert.equal(send(k.K_MARK), 0);
    h.grow();
    prepare([address, 0]);
    await compare(k.K_FLUSH_VIEW, maps.FlushViewOfFile.handler([ADDRESS, 0]));
    assert.equal(bytes[BODY + PAGE + 8], memory[at]);
    prepare([address]);
    await compare(k.K_UNMAP, maps.UnmapViewOfFile.handler([ADDRESS]));
    prepare([file]);
    await compare(k.K_END, api.SetEndOfFile.handler([file]));
    assert.equal(h.last(), 1224);
    prepare([string(NAME, PATH), BOTH, 7, 0, 5, 0, 0]);
    await compare(k.K_CREATE, api.CreateFileW.handler([NAME, BOTH, 7, 0, 5, 0, 0]));
    assert.equal(h.last(), 1224);
    await closeHandle(h, js, reader);
}

/** @param {Trial} h @param {Oracle} js @param {number} first @param {number} second */
async function workers(h, js, first, second){
    /** @type {Worker[]} */
    const live = [];
    const [low, high] = pair(h.base + FRAME);
    try
    {
        for (const lifetime of [11, 12])
        {
            const worker = new Worker(new URL('./kernel-worker.fixture.js', import.meta.url), {
                workerData: { lifetime, memory: h.run.memory, place: h.place(), low, high,
                    pointerSize: h.width },
            });
            live.push(worker);
            assert.deepEqual(await once(worker, 'message'), ['ready']);
        }
        await seek(h, js, first, 92);
        for (let turn = 0; turn < 8; turn++)
        {
            const worker = live[turn % 2];
            const id = turn % 2 ? first : second;
            const distance = h.width === 4 ? [0, 0] : [0];
            h.prepare([id, ...distance, h.span(MORE, 8), 1]);
            const position = once(worker, 'message');
            worker.postMessage(h.k.K_SEEK_EX);
            assert.deepEqual(await position, [0]);
            const ok = await js.api.SetFilePointerEx.handler([id, 0, 0, MORE, 1]);
            assert.equal(h.value(), ok);
            assert.equal(h.last(), SENTINEL);
            assert.deepEqual(h.guest, js.memory);
            h.prepare([id, h.span(DATA, 29), 29, h.span(COUNT, 4), 0]);
            const response = once(worker, 'message');
            worker.postMessage(h.k.K_READ);
            assert.deepEqual(await response, [0]);
            const answer = await js.api.ReadFile.handler([id, DATA, 29, COUNT, 0]);
            assert.equal(h.value(), answer);
            assert.equal(h.last(), SENTINEL);
            assert.deepEqual(h.guest, js.memory);
        }
    }
    finally
    {
        for (const worker of live)
        {
            if (worker.threadId !== -1)
            {
                const end = once(worker, 'exit');
                worker.postMessage(0);
                assert.deepEqual(await end, [0]);
            }
        }
    }
}

/** @param {Trial} h @param {Oracle} js @param {number} file @param {number} number
 * @param {number} alias @param {number} asyncFile @param {Uint8Array} body */
async function transfers(h, js, file, number, alias, asyncFile, body){
    const { k, width, guest, prepare, span, refuse, pin, frame, bytes } = h;
    const { api, compare, memory } = js;
    const ov = span(OV, 3 * width + 8);
    const count = span(COUNT, 4);
    const n = PAGE + 33;
    const args = [asyncFile, span(DATA, n), n, count, ov];
    memory.fill(0xbb, OV, OV + 3 * width + 8);
    js.guest.set64(OV + 2 * width, PAGE - 9);
    js.guest.setIptr(OV + 2 * width + 8, 0x444);
    guest.set(memory.subarray(OV, OV + ov[2]), OV);
    prepare(args);
    refuse(k.K_READ, k.NEED_REPLY, [], k.K_BYTES - 1);
    frame[k.K_ERROR + 2] = 3;
    frame[k.K_ERROR + 3] = 3;
    refuse(k.K_READ, k.BAD_RANGE);
    prepare(args);
    frame.set(span(FRAME + k.K_REPLY * 4, 4), k.K_ERROR);
    refuse(k.K_READ, k.BAD_RANGE);
    prepare(args);
    frame.set(span(CATALOG, 4), k.K_ERROR);
    refuse(k.K_READ, k.BAD_RANGE);
    prepare(args);
    frame[6] = n - 1;
    frame[7] = n - 1;
    refuse(k.K_READ, k.BAD_RANGE);
    prepare(args);
    frame[7]--;
    refuse(k.K_READ, k.NEED_ARGUMENT, [2]);
    prepare([asyncFile, span(DATA, n), n, span(DATA + 1, 4), ov]);
    refuse(k.K_READ, k.BAD_RANGE);
    prepare([asyncFile, span(DATA, n), n, count, span(OV, ov[2] - 1)]);
    refuse(k.K_READ, k.BAD_RANGE);
    prepare(args);
    refuse(k.K_READ, k.NEED_PAGE, [SENTINEL, number, 0, 0, PAGE, 0]);
    prepare([number, 0, 3, 0]);
    assert.equal(h.send(k.PIN_PAGE), 0);
    prepare(args);
    assert.equal(h.send(k.K_READ), 0);
    assert.equal(h.value(), 0);
    assert.equal(h.last(), 1117);
    assert.equal(frame[k.K_REPLY], SENTINEL);
    js.guest.set32(COUNT, 0);
    assert.deepEqual(guest, memory);
    js.miss();
    const pending = api.ReadFile.handler([asyncFile, DATA, n, COUNT, OV]);
    assert.ok(pending instanceof Promise);
    bytes.set(body, BODY);
    pin(number, 0, BODY, PAGE, 0);
    prepare(args);
    refuse(k.K_READ, k.NEED_PAGE, [SENTINEL, number, PAGE, 0, PAGE, 0]);
    pin(number, PAGE, BODY + PAGE, PAGE);
    prepare(args);
    refuse(k.K_READ, k.NEED_PAGE, [SENTINEL, number, 2 * PAGE, 0, 19, 0]);
    pin(number, PAGE * 2, BODY + PAGE * 2, 19);
    prepare(args);
    await compare(k.K_READ, pending);
    assert.equal(frame[k.K_REPLY + 2], 0x444);
    assert.equal(js.fetched(), 2);
    assert.equal(h.last(), 997);
    assert.equal(js.guest.u32(COUNT), PAGE + 28);
    assert.equal(js.guest.u32(OV + width), PAGE + 28);
    js.guest.set64(OV + 2 * width, FOUR + PAGE);
    guest.set(memory.subarray(OV, OV + ov[2]), OV);
    prepare(args);
    await compare(k.K_READ, api.ReadFile.handler([asyncFile, DATA, n, COUNT, OV]));
    assert.equal(js.guest.u32(OV), 0xc0000011);
    await seek(h, js, asyncFile, 0, 1);
    assert.equal(js.guest.u32(MORE), 0);
    await seek(h, js, file, PAGE - 3);
    const write = [alias, span(DATA, 16), 16, count, 0];
    prepare(write);
    refuse(k.K_WRITE, k.NEED_PAGE, [SENTINEL, number, 0, 0, PAGE - 3, PAGE]);
    prepare([number, 0, 1, 0, h.base + BODY + 1], 0, span(SPARE + PAGE, PAGE));
    refuse(k.PIN_PAGE, k.BUSY);
    prepare([number, 0, 1, 0, h.base + BODY], 0, span(SPARE + PAGE, PAGE - 1));
    refuse(k.PIN_PAGE, k.BUSY);
    pin(number, 0, SPARE + PAGE, 0, 1, PAGE, BODY);
    assert.deepEqual(bytes.subarray(SPARE + PAGE, SPARE + 2 * PAGE), body.subarray(0, PAGE));
    prepare([number, 0, 0, h.base + BODY]);
    refuse(k.RELEASE_PAGE, k.BUSY);
    prepare(write);
    await compare(k.K_WRITE, api.WriteFile.handler([alias, DATA, 16, COUNT, 0]));
    assert.deepEqual(bytes.subarray(BODY + PAGE, BODY + PAGE + 13),
        memory.subarray(DATA + 3, DATA + 16));
    prepare([file, span(SPARE + PAGE, 1), 1, count, 0]);
    refuse(k.K_READ, k.BAD_RANGE);
    await seek(h, js, file, 0, 1);
    assert.equal(js.guest.u32(MORE), PAGE + 13);
    prepare([file, 5, 0, 7, 0]);
    await compare(k.K_LOCK, api.LockFile.handler([file, 5, 0, 7, 0]));
    prepare([alias, 5, 0, 7, 0]);
    await compare(k.K_LOCK, api.LockFile.handler([alias, 5, 0, 7, 0]));
    prepare([file, 5, 0, 7, 0]);
    await compare(k.K_UNLOCK, api.UnlockFile.handler([file, 5, 0, 7, 0]));
    prepare([file, 2, 0, 8, 0, ov]);
    await compare(k.K_LOCK_EX, api.LockFileEx.handler([file, 2, 0, 8, 0, OV]));
    prepare([alias, 0, 0, 4, 0, ov]);
    await compare(k.K_LOCK_EX, api.LockFileEx.handler([alias, 0, 0, 4, 0, OV]));
    prepare([file, 0, 8, 0, ov]);
    await compare(k.K_UNLOCK_EX, api.UnlockFileEx.handler([file, 0, 8, 0, OV]));
    prepare([alias]);
    await compare(k.K_FLUSH, api.FlushFileBuffers.handler([alias]));
    await workers(h, js, file, alias);
}

/** @param {Trial} h @param {Oracle} js @param {number} file @param {number} number
 * @param {number} alias @param {number} seed */
async function sparse(h, js, file, number, alias, seed){
    const { k, prepare, span, pin, refuse, release } = h;
    const { compare, api, memory } = js;
    await seek(h, js, file, FOUR - 1);
    prepare([file, 0, 0, 1]);
    await compare(k.K_SEEK, api.SetFilePointer.handler([file, 0, 0, 1]));
    assert.equal(h.value(), BAD);
    assert.equal(h.last(), 0);
    prepare([alias]);
    await compare(k.K_END, api.SetEndOfFile.handler([alias]));
    prepare([file, span(MORE, 4)]);
    await compare(k.K_SIZE, api.GetFileSize.handler([file, MORE]));
    assert.equal(h.value(), BAD);
    assert.equal(h.last(), 0);
    await seek(h, js, file, FOUR - 5);
    pin(number, FOUR - PAGE, BODY + 3 * PAGE, 0);
    const write = [file, span(DATA, 28), 28, span(COUNT, 4), 0];
    prepare(write);
    refuse(k.K_WRITE, k.NEED_PAGE, [SENTINEL, number, 0, 1, 0, 23]);
    pin(number, FOUR, BODY + 4 * PAGE, 0, 1, 7);
    prepare(write);
    refuse(k.K_WRITE, k.NEED_PAGE, [SENTINEL, number, 0, 1, 0, 23]);
    pin(number, FOUR, BODY + 5 * PAGE, 0, 1, PAGE, BODY + 4 * PAGE);
    prepare(write);
    await compare(k.K_WRITE, api.WriteFile.handler([file, DATA, 28, COUNT, 0]));
    prepare([file, span(MORE, 8)]);
    await compare(k.K_SIZE_EX, api.GetFileSizeEx.handler([file, MORE]));
    assert.deepEqual(pair(FOUR + 23), [js.guest.u32(MORE), js.guest.u32(MORE + 4)]);
    /** @param {number} limit */
    function pick(limit){
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / FOUR * limit);
    }
    for (let i = 0; i < 40; i++)
    {
        const at = FOUR - 45 + pick(84);
        const id = pick(2) ? file : alias;
        const n = pick(70);
        await seek(h, js, id, at);
        memory.fill(pick(256), DATA - 1, DATA + n + 1);
        h.guest.set(memory.subarray(DATA - 1, DATA + n + 1), DATA - 1);
        prepare([id, span(DATA, n), n, span(COUNT, 4), 0]);
        if (pick(2))
        {
            await compare(k.K_READ, api.ReadFile.handler([id, DATA, n, COUNT, 0]));
        }
        else
        {
            await compare(k.K_WRITE, api.WriteFile.handler([id, DATA, n, COUNT, 0]));
        }
        const path = js.files.open(PATH, { read: true, ...SHARING });
        assert.ok(path);
        const saved = await js.files.read(path, FOUR - 45, 154);
        js.files.close(path);
        const range = new Uint8Array(154);
        range.set(h.bytes.subarray(BODY + 4 * PAGE - 45, BODY + 4 * PAGE));
        prepare([number, FOUR]);
        assert.equal(h.send(k.PIN_INFO), 0);
        const ready = Math.min(109, h.frame[k.K_REPLY]);
        range.set(h.bytes.subarray(BODY + 5 * PAGE, BODY + 5 * PAGE + ready), 45);
        assert.deepEqual(range.subarray(0, saved.length), saved);
    }
    await seek(h, js, file, FOUR - 4);
    prepare([alias]);
    await compare(k.K_END, api.SetEndOfFile.handler([alias]));
    await seek(h, js, alias, FOUR + 40);
    prepare([file]);
    await compare(k.K_END, api.SetEndOfFile.handler([file]));
    await seek(h, js, file, FOUR - 8);
    prepare([file, span(DATA, 48), 48, span(COUNT, 4), 0]);
    await compare(k.K_READ, api.ReadFile.handler([file, DATA, 48, COUNT, 0]));
    assert.deepEqual(memory.subarray(DATA + 4, DATA + 48), new Uint8Array(44));
    for (const offset of [0, PAGE, 2 * PAGE, FOUR - PAGE, FOUR])
    {
        release(number, offset);
    }
}

/** @param {Trial} h @param {Oracle} js @param {number} file @param {number} number */
async function extendedView(h, js, file, number){
    const { k, run, prepare, refuse, send, pin, span } = h;
    const offset = 65536;
    const length = k.VIEW_LIMIT + 17;
    const needed = length + 4;
    const target = offset + k.VIEW_LIMIT;
    const start = run.place(needed + 65536, { name: 'fsview' });
    const base = Math.ceil(start / 65536) * 65536;
    const buffer = bufferReaching(run.memory, base + needed + 1);
    const tail = new Uint8Array(buffer, base + k.VIEW_LIMIT, 22);
    tail.fill(0xcc);
    prepare([file, 0, 4, 0, 0, 0]);
    const section = await js.compare(k.K_SECTION,
        js.maps.CreateFileMappingW.handler([file, 0, 4, 0, 0, 0]));
    assert.ok(section);
    const address = h.mixed ? 0x20000000 : base;
    const args = [section, 2, 0, offset, length, h.mixed ? 0 : address];
    prepare(args, 0, [...pair(base), length, length]);
    if (h.mixed)
    {
        h.frame.set(pair(0xffff0000), k.K_GUEST);
        refuse(k.K_MAP, k.BAD_RANGE);
        h.frame.set(pair(address), k.K_GUEST);
    }
    refuse(k.K_MAP, k.NEED_VIEW, [...pair(needed), offset, 0]);
    assert.deepEqual(tail, new Uint8Array(22).fill(0xcc));
    prepare(args, 0, [...pair(base), needed, needed]);
    if (h.mixed)
    {
        h.frame.set(pair(address), k.K_GUEST);
    }
    assert.equal(send(k.K_MAP), 0);
    assert.equal(h.value(), address);
    const node = js.files.open(PATH, { read: true, write: true, ...SHARING });
    assert.ok(node);
    assert.deepEqual(tail.subarray(0, 17), await js.files.read(node, target, 17));
    assert.deepEqual([...tail.subarray(17)], [0, 0, 0, 0, 0xcc]);
    await closeHandle(h, js, section);
    tail[16] = 0xa5;
    prepare([address + length - 1, 1]);
    assert.equal(send(k.K_MARK), 0);
    assert.equal(tail[17], 1);
    prepare([address + k.VIEW_LIMIT, 0]);
    refuse(k.K_FLUSH_VIEW, k.NEED_PAGE, [SENTINEL, number, target, 0, 0, 17]);
    assert.equal(tail[17], 1);
    pin(number, target, BODY, 0);
    prepare([address + k.VIEW_LIMIT, 0]);
    assert.equal(send(k.K_FLUSH_VIEW), 0);
    assert.equal(h.value(), 1);
    assert.equal(js.files.write(node, target + 16, Uint8Array.of(0xa5)), 1);
    assert.deepEqual(h.bytes.subarray(BODY, BODY + 17), await js.files.read(node, target, 17));
    js.files.close(node);
    prepare([address]);
    assert.equal(send(k.K_UNMAP), 0);
    assert.equal(h.value(), 1);
    assert.equal(tail[21], 0xcc);
    run.give(start);
    await seek(h, js, file, target);
    prepare([file, span(DATA, 17), 17, span(COUNT, 4), 0]);
    await js.compare(k.K_READ, js.api.ReadFile.handler([file, DATA, 17, COUNT, 0]));
    h.release(number, target);
}

/** @param {4 | 8} width @param {4 | 8} memoryWidth @param {number} seed */
async function application(width, memoryWidth, seed){
    const h = await setup(width, memoryWidth);
    const { k, prepare, span, frame } = h;
    const body = Uint8Array.from({ length: PAGE * 2 + 19 }, (_, i)=>
        (Math.imul(i + 7919, seed) >>> 15) & 255);
    const js = await reference(h, body);
    const { api, compare, string, times } = js;
    let complete = false;
    try
    {
        assert.equal(js.files.setModified(PATH, NOW), true);
        await frameLayout(h, js);
        const name = string(NAME, PATH);
        prepare([name, BOTH, 7, 0, 3, 0, 0]);
        const file = await compare(k.K_CREATE,
            api.CreateFileW.handler([NAME, BOTH, 7, 0, 3, 0, 0]));
        assert.notEqual(file, BAD);
        const number = frame[k.K_NUMBER];
        assert.equal(number, js.files.fileId(PATH));
        const empty = [BAD, file, BAD, 0, 0, 0, 2];
        prepare(empty);
        assert.equal(await compare(k.K_DUP, js.threading.DuplicateHandle.handler(empty)), 0);
        assert.equal(h.last(), 6);
        const alias = await duplicate(h, js, file);
        prepare([file, READ, 7, 1]);
        await compare(k.K_REOPEN, api.ReOpenFile.handler([file, READ, 7, 1]));
        prepare([file, READ, 7, 0x60000000]);
        const reader = await compare(k.K_REOPEN,
            api.ReOpenFile.handler([file, READ, 7, 0x60000000]));
        assert.notEqual(reader, BAD);
        assert.equal(frame[k.K_NUMBER], number);
        prepare([reader, span(DATA, 5), 5, span(COUNT, 4), 0]);
        await compare(k.K_WRITE, api.WriteFile.handler([reader, DATA, 5, COUNT, 0]));
        assert.equal(h.last(), 5);
        prepare([file, span(DST, 52)]);
        await compare(k.K_INFO, times.GetFileInformationByHandle.handler([file, DST]));
        prepare([file, 0]);
        await compare(k.K_INFO, times.GetFileInformationByHandle.handler([file, 0]));
        prepare([alias, 0, span(MORE, 8), span(DST, 8)]);
        await compare(k.K_GET_TIME, times.GetFileTime.handler([alias, 0, MORE, DST]));
        for (const handle of [reader, file])
        {
            prepare([handle, 0, 0, span(DST, 8)]);
            await compare(k.K_SET_TIME, times.SetFileTime.handler([handle, 0, 0, DST]));
        }
        for (const [kind, n] of [[0, 40], [1, 24], [9, 8], [2, 13], [0, 39]])
        {
            prepare([file, kind, span(DST, n), n]);
            await compare(k.K_INFO_EX, times.GetFileInformationByHandleEx.handler([
                file, kind, DST, n,
            ]));
        }
        await transfers(h, js, file, number, alias, reader, body);
        await closeHandle(h, js, reader);
        prepare([reader, span(DATA, 1), 1, span(COUNT, 4), 0]);
        await compare(k.K_READ, api.ReadFile.handler([reader, DATA, 1, COUNT, 0]));
        await paths(h, js, file);
        await mappings(h, js, file);
        await profiles(h, js);
        await sparse(h, js, file, number, alias, seed);
        await extendedView(h, js, file, number);
        await closeHandle(h, js, alias);
        await closeHandle(h, js, file);
        complete = true;
    }
    finally
    {
        await js.dispose();
        h.close(complete);
    }
}

for (const [width, memoryWidth] of /** @type {const} */ ([[4, 4], [8, 8], [4, 8]]))
{
    const label = 'file thunks over Cellar, wasm' + memoryWidth * 8
        + (width === memoryWidth ? '' : ' x86');
    for (const seed of [0x6bb44931, 0x99ac27fd])
    {
        test(label + ', seed ' + seed, async()=>{
            assert.equal(SOURCE_SHA256, sourceDigest(PARTS.files));
            await application(width, memoryWidth, seed);
        });
    }
}
