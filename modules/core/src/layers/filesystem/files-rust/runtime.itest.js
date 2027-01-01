/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { logHost } from '../../log/testing.fixture.js';
import { accessorsOver, NO_HEAP } from '../../win32/common/guest.fixture.js';
import { createGuest } from '../../win32/common/guest.js';
import { createDriveFunctions } from '../../win32/kernel32/drives.js';
import { createFileFunctions } from '../../win32/kernel32/files.js';
import { createFileTimeFunctions, msToFileTime } from '../../win32/kernel32/filetime.js';
import { createNamedObjects } from '../../win32/kernel32/named-objects.js';
import { createProfileFunctions } from '../../win32/kernel32/profile.js';
import { createVolume } from '../../win32/kernel32/vfs.js';
import { buildIso } from '../internal/iso/build.js';
import { openIso } from '../internal/iso/iso9660.js';
import { createIsoSource } from '../internal/iso/source.js';
import { createMemoryStore } from '../internal/memory-store.fixture.js';
import { createFilesystemModule } from '../module.js';
import { SOURCE_SHA256 } from './files.bytes.js';
import { createFileTree, openFileExecutor, openFileKernel, openFileTree } from './files.js';

const FOUR = 2 ** 32;
const PAGE = 4096;
const CHUNK = 1 << 20;
const REGION = 3 << 20;
const NOW = 1709302393123;
const PID = 0x400;
const TID = 33;
const KEEP = 0x7239817a;
const READ = 0x80000000;
const BAD = 0xffffffff;
const NIL = [0, 0, 0, 0];
const NAME = 0x100;
const NEXT = 0x300;
const KEY = 0x500;
const DEFAULT = 0x700;
const OUT = 0x900;
const BLOCK = 0xc00;
const COUNT = 0xe00;
const FRAME = 0x250000;
const ERROR = FRAME + 256;
const COPY_ERROR = FRAME + 272;
const CANCEL = FRAME + 288;
const RECORD = FRAME + 512;
const CONTROL = FRAME + 640;
const REPLY = FRAME + 736;
const META = FRAME + 768;
const CATALOG = FRAME + PAGE;
const SOURCE = 0x40000 - 17;
const DEST = 0x150000;
const IN = 0x260000;
const PUT = 0x262000;
const ORACLE = 0x270000;
const SMALL = 'C:\\keep.txt';
const LARGE = 'C:\\large.bin';
const TARGET = 'D:\\copy.bin';

/** @param {number} n */
const pair = n=>[n >>> 0, Math.floor(n / FOUR) >>> 0];
/** @typedef {ReturnType<typeof openFileKernel>} Link */
/** @param {Link} entry */
const prefix = entry=>[entry.word, entry.slots, entry.local, entry.lifetime];

/** @param {4 | 8} width */
async function setup(width){
    const reserve = width === 4 ? REGION * 2 : FOUR;
    const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 6 });
    assert.equal(run.address, width === 4 ? 'i32' : 'i64');
    const left = createFileTree(run, 32);
    const right = createFileTree(run, 32);
    const disc = createFileTree(run, 16);
    const main = openFileKernel(run, left.place, 1, width, PID, TID);
    const peer = openFileKernel(run, left.place, 2, width, PID, TID + 1);
    const dest = openFileKernel(run, right.place, 3, width, PID, TID);
    const second = openFileKernel(run, right.place, 4, width, PID, TID + 1);
    const drive = openFileKernel(run, disc.place, 5, width, PID, TID);
    const c = openFileTree(run, disc.place);
    const worker = openFileExecutor(run, left.place);
    const a = openFileTree(run, left.place);
    const b = openFileTree(run, right.place);
    const k = main.numbers;
    const space = run.place(reserve, { reaching: true, name: 'fsdata' });
    const base = width === 4 ? Math.ceil(space / PAGE) * PAGE : FOUR - 0x40000;
    run.reach(space, base - space, base - space + REGION);
    const buffer = bufferReaching(run.memory, base + REGION);
    const bytes = new Uint8Array(buffer, base, REGION).fill(0xcc);
    const words = new Uint32Array(buffer, base, REGION / 4);
    const frame = new Uint32Array(buffer, base + FRAME, k.K_BYTES / 4);
    const reply = new Uint32Array(buffer, base + REPLY, 8);
    const control = new Uint32Array(buffer, base + CONTROL, k.COPY_API_BYTES / 4);
    const actual = bytes.subarray(0, PAGE);
    const memory = bytes.subarray(ORACLE, ORACLE + PAGE);
    const guest = createGuest(accessorsOver(memory), width);
    guest.run = run;
    if (width === 8)
    {
        assert.ok(base + SOURCE < FOUR && base + SOURCE + PAGE > FOUR);
        assert.ok(base + FRAME > FOUR && base + DEST > FOUR);
    }
    const places = [left, right, disc].map(o=>new Uint8Array(buffer, o.place.word * 4, o.bytes));
    const links = [main, peer, dest, second, worker, a, b, drive, c];
    for (const link of links)
    {
        places.push(new Uint8Array(buffer, link.local * 4, link.bytes));
    }
    /** @param {number} at @param {number} n @param {number} [ready] */
    const span = (at, n, ready = n)=>[...pair(base + at), n, ready];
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
        words.fill(0, RECORD / 4, (RECORD + k.MEDIA_BYTES) / 4);
        args.forEach((v, i)=>words.set(v, RECORD / 4 + 4 * i));
        return span(RECORD, k.MEDIA_BYTES);
    }
    /** @param {(number | number[])[]} args @param {number} [issue] @param {number} [token]
     * @param {number[]} [grant] */
    function prepare(args, issue = 0, token = 0, grant = NIL){
        frame.fill(0);
        args.forEach((v, i)=>frame.set(typeof v === 'number' ? pair(v) : v, 4 * i));
        frame.set(span(ERROR, 4), k.K_ERROR);
        frame.set(grant, k.K_GRANT);
        frame.set(pair(NOW), k.K_STAMP);
        frame[k.K_NEW] = issue;
        frame[k.K_EXPECT] = token;
        frame.fill(KEEP, k.K_RETURN);
        words[ERROR / 4] = KEEP;
    }
    /** @param {number} op @param {Link} [entry] @param {number} [unit] */
    const send = (op, entry = main, unit = 2)=>entry.thunk(...prefix(entry), op, unit,
        ...span(FRAME, k.K_BYTES));
    /** @param {number} op @param {Link} [entry] @param {number} [unit] */
    function call(op, entry = main, unit = 2){
        assert.equal(send(op, entry, unit), 0, String(op));
        return frame[k.K_RETURN] + FOUR * frame[k.K_RETURN + 1];
    }
    /** @param {number} op @param {number} id @param {Link} [from] @param {Link} [to] */
    const transfer = (op, id, from = main, to = dest)=>from.transfer(...prefix(from),
        ...prefix(to), id, op, ...pair(NOW), ...span(RECORD, k.MEDIA_BYTES));
    /** @param {number} serial @param {number} op @param {number} layer */
    const mount = (serial, op, layer)=>main.mount(...prefix(main), serial, op, layer, 0,
        ...pair(NOW), ...span(RECORD, k.MEDIA_BYTES));
    /** @param {() => number} invoke @param {number} status @param {number[]} [change]
     * @param {number} [where] */
    function refuse(invoke, status, change = [], where = FRAME + 4 * k.K_REPLY){
        const expected = bytes.slice();
        new Uint32Array(expected.buffer, where, change.length).set(change);
        const saved = places.map(p=>p.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(invoke(), status);
            assert.equal(Buffer.compare(bytes, expected), 0, 'reply and all borrowed bytes');
            places.forEach((p, index)=>assert.equal(Buffer.compare(p, saved[index]), 0,
                'placement ' + index));
        }
    }
    const cat = span(CATALOG, k.CATALOG_BYTES);
    for (const [tree, link, letter] of /** @type {const} */ ([[a, main, 67], [b, dest, 68]]))
    {
        assert.equal(tree.media(k.DRIVE_INIT, letter, 0, 0, 0, ...record([cat])), 1);
        assert.equal(tree.media(k.BIND_DRIVE, letter, 0, 0, 0, ...record([cat])), 1);
        prepare([]);
        frame.set(cat, k.K_CATALOG);
        assert.equal(send(k.K_ADOPT_DRIVE, link), 0);
    }
    // cold: one fixture for the entire program, including both mounted volumes.
    return { k, width, base, bytes, words, frame, reply, control, actual, memory, guest,
        a, c, drive, main, peer, dest, second, worker, span, text, counted, record, mount,
        prepare, send, call, transfer, refuse, last: ()=>words[ERROR / 4],
        /** @param {boolean} complete */
        close(complete){
            for (const link of links)
            {
                link.dispose();
            }
            if (complete)
            {
                left.dispose();
                right.dispose();
                disc.dispose();
            }
            run.give(space);
            run.close();
        } };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Trial */

/** @param {Trial} h */
async function reference(h){
    const layer = createFilesystemModule();
    const writable = createMemoryStore({ 'keep.txt': 'abcdefgh' });
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW, drives: {
        C: { writable }, D: { writable: createMemoryStore() },
    } }, await logHost());
    const files = createVolume(fs, null);
    const handles = createHandleTable();
    let error = KEEP;
    let full = -1;
    let retry = false;
    let refused = 0;
    let stop = -1;
    let decision = 0;
    /** @type {number[][]} */
    const progress = [];
    /** @type {number[]} */
    const apc = [];
    /** @param {number} code */
    const setLastError = code=>{ error = code; };
    const { guest, width, k, frame } = h;
    const volume = { ...files,
        /** @param {unknown} node @param {number} at @param {Uint8Array} data */
        write(node, at, data){
            if (at >= full && full >= 0)
            {
                refused++;
                throw Object.assign(new Error('disk full'), { code: 'DISK_FULL' });
            }
            return files.write(node, at, data, true);
        },
        makeRoom(){
            full = -1;
            return retry;
        },
        sayFull(){},
    };
    const api = createFileFunctions({ guest, pointerSize: width, heap: NO_HEAP, handles,
        files: /** @type {Parameters<typeof createFileFunctions>[0]['files']} */ (volume),
        namedObjects: createNamedObjects(), setLastError, writeConsole: ()=>{},
        queueApc: (_, routine, args)=>{ apc.push(routine, ...args); },
        callGuest: async(entry, args)=>{
            assert.equal(entry, 4096);
            assert.equal(args[8], 1);
            assert.notEqual(args[10], args[11]);
            assert.deepEqual(args.slice(0, 4), args.slice(4, 8));
            assert.equal(files.stat(TARGET)?.size, args[2]);
            progress.push([args[0], args[2], args[9]]);
            return args[2] === stop ? decision : 0;
        } });
    const drives = createDriveFunctions({ guest, pointerSize: width, drives: ()=>['C', 'D'],
        currentDirectory: ()=>files.currentDirectory(), setLastError, handles,
        stat: path=>files.stat(path) });
    const times = createFileTimeFunctions({ guest, setLastError,
        resolveHandle: (id, type)=>handles.resolve(id, type), setModified: files.setModified,
        stat: path=>files.stat(path), fileId: path=>files.fileId(path) });
    const profile = createProfileFunctions({ guest, heap: NO_HEAP, setLastError,
        files: /** @type {Parameters<typeof createProfileFunctions>[0]['files']} */ (files) });
    /** @param {number} op @param {unknown} response @param {Link} [link] @param {number} [unit] */
    async function compare(op, response, link = h.main, unit = 2){
        const expected = Number(await response) >>> 0;
        if (op === k.K_CREATE || op === k.K_STREAM_FIRST)
        {
            frame[k.K_NEW] = expected === BAD ? 0x400040 : expected;
        }
        assert.equal(h.call(op, link, unit), expected, 'result for ' + op);
        assert.equal(h.last(), error, 'last error for ' + op);
        assert.deepEqual(h.actual, h.memory, 'all guest bytes for ' + op);
        error = KEEP;
        return expected;
    }
    // cold: the JS oracle and the refusal injector are local to this test run.
    return { files, fs, drives, profile, api, times, compare, progress, apc,
        /** @param {number} fail @param {boolean} again @param {number} at @param {number} say */
        plan(fail, again, at, say){
            full = fail;
            retry = again;
            refused = 0;
            stop = at;
            decision = say;
            progress.length = 0;
        },
        refusals: ()=>refused,
        takeError(){
            const code = error;
            error = KEEP;
            return code;
        },
        dispose: ()=>layer.dispose() };
}

/** @typedef {Awaited<ReturnType<typeof reference>>} Oracle */

/** @param {Trial} h @param {Oracle} js @param {Uint8Array} body */
async function liveMount(h, js, body){
    const { k, a, words, record, text, span, prepare, call, counted, refuse, mount, frame } = h;
    const { api, compare, files, fs } = js;
    words.set(pair(8), META / 4);
    const size = span(META, 8);
    const keep = counted('keep.txt');
    assert.equal(a.media(k.WRITABLE_FILE, 0, 0, 0, 0, ...record([keep, size])), 1);
    prepare([text(SMALL), READ, 1, 0, 3, 0, 0]);
    const old = await compare(k.K_CREATE, api.CreateFileW.handler([NAME, READ, 1, 0, 3, 0, 0]));
    const token = frame[k.K_TOKEN];
    const kept = frame[k.K_NUMBER];
    assert.equal(kept, files.fileId(SMALL));
    const native = js.drives.GetVolumeInformationByHandleW.natives.NtQueryVolumeInformationFile;
    for (const kind of [1, 3, 4, 5, 7, 2])
    {
        for (const cap of [8, 19, 64])
        {
            prepare([old, span(BLOCK, 2 * h.width), span(OUT, cap), cap, kind], 0, token);
            await compare(k.NT_VOLUME, native.handler([old, BLOCK, OUT, cap, kind]));
        }
    }
    const mounted = createMemoryStore({ 'large.bin': body, 'keep.txt': 'hidden',
        'version.txt': '123', 'WINDOWS\\prefs.ini': '[a]\r\nb=15\r\n' });
    fs.mount('C', { source: mounted });
    assert.equal(files.fileId(SMALL), kept);
    record([counted('KEEP.TXT'), size]);
    assert.equal(mount(1, k.LATE_FILE, 1), 0);
    words.set(pair(body.length), META / 4);
    const path = counted('large.bin');
    record([path, span(META, 8, 7)]);
    refuse(()=>mount(2, k.LATE_FILE, 1), k.NEED_B);
    record([path, size]);
    assert.equal(mount(2, k.LATE_FILE, 1), 1);
    refuse(()=>mount(2, k.LATE_FILE, 1), k.STALE_IO);
    prepare([text(LARGE)]);
    const id = call(k.K_FILE_ID);
    assert.equal(id, files.fileId(LARGE));
    assert.notEqual(id, kept);
    prepare([old, span(OUT, 4)], 0, token);
    assert.equal(await compare(k.K_SIZE, api.GetFileSize.handler([old, OUT])), 8);
    prepare([text(SMALL), 0x40000000, 7, 0, 3, 0, 0]);
    const denied = api.CreateFileW.handler([NAME, 0x40000000, 7, 0, 3, 0, 0]);
    assert.equal(await compare(k.K_CREATE, denied), BAD);
    assert.equal(h.last(), 32);
    h.bytes.set(new TextEncoder().encode('abcdefgh'), SOURCE);
    prepare([kept, 0, 0, 8], 1, 0, span(SOURCE, 8));
    assert.equal(h.send(k.PIN_PAGE), 0);
    prepare([old, span(OUT, 12), 12, span(COUNT, 4), 0], 0, token);
    await compare(k.K_READ, api.ReadFile.handler([old, OUT, 12, COUNT, 0]));
    prepare([kept, 0, 0, h.base + SOURCE], 0, 1);
    assert.equal(h.send(k.RELEASE_PAGE), 0);
    prepare([kept, 0, 0, 8], 2, 0, span(SOURCE, 8));
    assert.equal(h.send(k.PIN_PAGE), 0);
    prepare([kept, 0]);
    assert.equal(h.send(k.PIN_INFO), 0);
    assert.equal(frame[k.K_TOKEN], 2);
    prepare([kept, 0, 0, h.base + SOURCE], 0, 1);
    refuse(()=>h.send(k.RELEASE_PAGE), k.STALE_IO);
    frame[k.K_EXPECT] = 2;
    assert.equal(h.send(k.RELEASE_PAGE), 0);
    prepare([old], 0, token);
    await compare(k.K_CLOSE, api.CloseHandle.handler([old]));
    words.set(pair(3), META / 4);
    const version = counted('version.txt');
    record([version, size]);
    for (const op of [k.SOURCE_FILE, k.WRITABLE_FILE, k.LOAD_IDS])
    {
        refuse(()=>a.media(op, 1, 0, 0, 0, ...span(RECORD, k.MEDIA_BYTES)), k.BUSY);
    }
    assert.equal(mount(3, k.LATE_FILE, 1), 1);
    const name = 'C:\\version.txt';
    for (const share of [1, 7])
    {
        prepare([text(name), READ, share, 0, 3, 0, 0]);
        const file = await compare(k.K_CREATE,
            api.CreateFileW.handler([NAME, READ, share, 0, 3, 0, 0]));
        const current = frame[k.K_TOKEN];
        assert.equal(frame[k.K_NUMBER], files.fileId(name));
        words.set([1, frame[k.K_NUMBER]], (META + 8) / 4);
        record([counted('version.txt'), size, span(META + 8, 8)]);
        refuse(()=>mount(4, k.LATE_REPLACE, 2), share === 1 ? k.SHARING_VIOLATION : k.BUSY);
        prepare([file], 0, current);
        await compare(k.K_CLOSE, api.CloseHandle.handler([file]));
    }
    words.set(pair(19), META / 4);
    assert.equal(mount(4, k.LATE_REPLACE, 2), 1);
    refuse(()=>mount(5, k.LATE_REPLACE, 3), k.STALE_IO);
    prepare([text(name)]);
    assert.equal(call(k.K_FILE_ID), files.fileId(name));
    prepare([text(name), 0]);
    assert.equal(call(k.K_COMPRESSED), 19);
    words.set(pair(11), META / 4);
    record([counted('WINDOWS\\prefs.ini'), size]);
    assert.equal(mount(5, k.LATE_FILE, 1), 1);
    return id;
}

/** @param {Trial} h @param {Oracle} js */
async function catalog(h, js){
    const { k, prepare, call, text, span, record, words, transfer, refuse, main, dest } = h;
    const { drives, compare } = js;
    prepare([]);
    assert.equal(call(k.K_DRIVE_REV), 0);
    assert.equal(call(k.K_DRIVE_REV, dest), 0);
    words.set([0, 0], META / 4);
    record([span(META, 8)]);
    const sync = ()=>transfer(k.SYNC_DRIVES, 0);
    assert.equal(sync(), 1);
    refuse(sync, k.STALE_IO);
    prepare([]);
    await compare(k.K_DRIVES, drives.GetLogicalDrives.handler(), dest);
    prepare([text('D:\\', NAME, 1), text('SAVE', NEXT, 1)]);
    await compare(k.K_LABEL, drives.SetVolumeLabelA.handler([NAME, NEXT]), main, 1);
    prepare([]);
    assert.equal(call(k.K_DRIVE_REV), 2);
    words.set([2, 1], META / 4);
    assert.equal(sync(), 1);
    prepare([text('D:\\'), span(OUT, 32), 16, span(COUNT, 4), 0, 0, 0, 0]);
    await compare(k.K_VOLUME_INFO,
        drives.GetVolumeInformationW.handler([NAME, OUT, 16, COUNT, 0, 0, 0, 0]), dest);
    prepare([text(TARGET), 0]);
    assert.equal(call(k.K_ROUTE), 68);
    prepare([text('prefs.ini'), 1]);
    assert.equal(call(k.K_ROUTE, dest), 67);
    prepare([text('Z:\\'), 0]);
    assert.equal(call(k.K_ROUTE), 0);
    assert.equal(h.last(), 15);
    prepare([]);
    await compare(k.K_MOUNT_SET, drives.SetVolumeMountPointW.handler());
    prepare([]);
    await compare(k.K_MOUNT_DELETE, drives.DeleteVolumeMountPointW.handler());
    prepare([]);
    assert.equal(call(k.K_OEM), 0);
    words.set([3, 2], META / 4);
    assert.equal(sync(), 1);
    assert.equal(call(k.K_IS_ANSI, dest), 0);
    assert.equal(call(k.K_ANSI), 0);
}

/** @param {Trial} h @param {Oracle} js */
async function pending(h, js){
    const { k, width, text, span, prepare, call, peer, frame, send, refuse } = h;
    const { api, profile, compare } = js;
    const name = 'C:\\WINDOWS\\prefs.ini';
    prepare([text(name), READ, 0, 0, 3, 0, 0]);
    const file = await compare(k.K_CREATE, api.CreateFileW.handler([NAME, READ, 0, 0, 3, 0, 0]));
    const token = frame[k.K_TOKEN];
    const id = frame[k.K_NUMBER];
    assert.equal(id, js.files.fileId(name));
    const args = [text('a'), text('b', KEY), text('fallback ', DEFAULT), span(OUT, 32),
        16, text('prefs.ini', NEXT)];
    prepare(args);
    const read = ()=>profile.GetPrivateProfileStringW.handler([NAME, KEY, DEFAULT, OUT, 16, NEXT]);
    assert.equal(await compare(k.K_INI_STRING, read(), peer), 8);
    assert.equal(h.last(), 32);
    prepare([args[0], args[1], 91, args[5]]);
    await compare(k.K_INI_INT, profile.GetPrivateProfileIntW.handler([NAME, KEY, 91, NEXT]));
    const blockSize = 3 * width + 8;
    const second = BLOCK + 64;
    h.memory.fill(0, BLOCK, second + blockSize);
    h.actual.set(h.memory.subarray(BLOCK, second + blockSize), BLOCK);
    prepare([file, k.K_READ, BLOCK], 11, token);
    assert.equal(call(k.K_ARM), 1);
    prepare([file, k.K_READ, BLOCK + 1], 12, token);
    refuse(()=>send(k.K_ARM, peer), k.BUSY);
    prepare([file, k.K_READ, second], 12, token);
    assert.equal(call(k.K_ARM, peer), 1);
    /** @param {number} at @param {number} serial */
    const request = (at, serial)=>prepare([file, span(OUT, 8), 8, span(COUNT, 4),
        span(at, blockSize), 0, 0, at], serial, token);
    request(second, 12);
    refuse(()=>send(k.K_READ), k.STALE_IO);
    refuse(()=>send(k.K_READ, peer), k.NEED_PAGE, [KEEP, id, 0, 0, 8, 0]);
    prepare([file], 0, token);
    assert.equal(call(k.K_CANCEL), 1);
    request(BLOCK, 11);
    refuse(()=>send(k.K_READ), k.STALE_IO);
    request(second, 12);
    refuse(()=>send(k.K_READ, peer), k.NEED_PAGE, [KEEP, id, 0, 0, 8, 0]);
    prepare([file, second], 0, token);
    assert.equal(call(k.K_CANCEL_EX), 1);
    assert.equal(call(k.K_CANCEL_EX), 0);
    assert.equal(h.last(), 1168);
    prepare([file, k.K_READ, second], 12, token);
    refuse(()=>send(k.K_ARM, peer), k.STALE_IO);
    prepare([file, k.K_READ, second], 13, token);
    assert.equal(call(k.K_ARM, peer), 1);
    const packet = META + 128;
    const block = span(second, blockSize);
    const wait = [file, block, span(COUNT, 4), 1, 0, 0, 0, second];
    h.guest.set32(second, 0x103);
    h.actual.set(h.memory.subarray(second, second + blockSize), second);
    prepare(wait, 13, token);
    refuse(()=>send(k.K_RESULT), k.NEED_WAIT, [PID, TID + 1, 13, k.K_READ, second, 0]);
    prepare([file, block, second], 13, token);
    refuse(()=>send(k.K_CANCEL_PACKET), k.NEED_COMPLETION);
    frame.set(span(packet, k.COMPLETION_BYTES), k.K_GRANT);
    refuse(()=>send(k.K_CANCEL_PACKET), k.BUSY);
    h.bytes.fill(0, packet, packet + k.COMPLETION_BYTES);
    assert.equal(call(k.K_CANCEL_PACKET), 1);
    assert.deepEqual([...h.words.slice(packet / 4, (packet + k.COMPLETION_BYTES) / 4)],
        [k.K_READ, PID, TID + 1, file, token, 0, 0, 13, 0, 0, 0, 0, second, 0, 0, 0,
            0xc0000120, 0]);
    refuse(()=>send(k.K_CANCEL_PACKET), k.STALE_IO);
    h.guest.set32(second, 0xc0000120);
    assert.deepEqual(h.actual, h.memory);
    prepare(wait, 13, token);
    assert.equal(call(k.K_RESULT), 0);
    assert.equal(h.last(), 995);
    h.guest.set32(COUNT, 0);
    assert.deepEqual(h.actual, h.memory);
    prepare([file], 0, token);
    await compare(k.K_CLOSE, api.CloseHandle.handler([file]));
    prepare(args);
    refuse(()=>send(k.K_INI_STRING), k.NEED_PAGE, [KEEP, id, 0, 0, 11, 0]);
    h.bytes.set(new TextEncoder().encode('[a]\r\nb=15\r\n'), SOURCE);
    prepare([id, 0, 1, 11], 3, 0, span(SOURCE, PAGE));
    assert.equal(send(k.PIN_PAGE), 0);
    prepare(args);
    assert.equal(await compare(k.K_INI_STRING, read()), 2);
    for (const value of ['18446744073709557760', '-18446744073709557760', '9'.repeat(90)])
    {
        prepare([args[0], args[1], text(value, DEFAULT), args[5]]);
        await compare(k.K_INI_WRITE,
            profile.WritePrivateProfileStringW.handler([NAME, KEY, DEFAULT, NEXT]));
        prepare([args[0], args[1], 91, args[5]]);
        const got = await compare(k.K_INI_INT,
            profile.GetPrivateProfileIntW.handler([NAME, KEY, 91, NEXT]), peer);
        assert.equal(got, Number(value) >>> 0);
        const opened = js.files.open(name, { read: true });
        assert.ok(opened);
        const contents = await js.files.read(opened, 0, PAGE);
        js.files.close(opened);
        assert.deepEqual(h.bytes.slice(SOURCE, SOURCE + contents.length), contents);
    }
    prepare([id, 0]);
    assert.equal(send(k.PIN_INFO), 0);
    const revision = frame[k.K_REPLY + 1];
    assert.ok(revision);
    prepare([id, 0, revision, h.base + SOURCE], 0, 3);
    assert.equal(send(k.RELEASE_PAGE), 0);
    h.words.set([...pair(11), 1, id], META / 4);
    h.record([h.counted('WINDOWS\\prefs.ini'), span(META, 8), span(META + 8, 8)]);
    refuse(()=>h.mount(6, k.LATE_REPLACE, 2), k.ACCESS_DENIED);
}

/** @param {Trial} h @param {Oracle} js @param {number} seed */
async function clocks(h, js, seed){
    const { k, guest, memory, actual, prepare, span, send, refuse } = h;
    const { times, compare } = js;
    for (let i = 0; i < 12; i++)
    {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const ms = i ? Date.UTC(1980, 0) + seed * 700 : 0;
        guest.set64(NAME, msToFileTime(ms) + BigInt(seed % 10000));
        actual.set(memory.subarray(NAME, NAME + 8), NAME);
        prepare([span(NAME, 8), span(OUT, 2), span(KEY, 2)]);
        const converted = await compare(k.K_TO_DOS,
            times.FileTimeToDosDateTime.handler([NAME, OUT, KEY]));
        if (converted)
        {
            const date = guest.u16(OUT);
            const time = guest.u16(KEY);
            prepare([date, time, span(NEXT, 8)]);
            await compare(k.K_FROM_DOS, times.DosDateTimeToFileTime.handler([date, time, NEXT]));
        }
        prepare([span(NAME, 8), span(OUT, 8)]);
        await compare(k.K_LOCAL_FILE, times.FileTimeToLocalFileTime.handler([NAME, OUT]));
    }
    prepare([0]);
    await compare(k.K_UTC_ZONE, times.GetTimeZoneInformation.handler([0]));
    prepare([span(NAME, 432)]);
    await compare(k.K_UTC_DYNAMIC, times.GetDynamicTimeZoneInformation.handler([NAME]));
    prepare([2026, span(NAME, 432), span(OUT, 172)]);
    await compare(k.K_ZONE_YEAR, times.GetTimeZoneInformationForYear.handler([2026, NAME, OUT]));
    const year = new Date().getUTCFullYear();
    prepare([0, span(OUT, 432), year]);
    refuse(()=>send(k.K_ZONE_ENUM), k.NEED_ZONE, [k.K_ZONE_ENUM, year]);
    const enumerated = times.EnumDynamicTimeZoneInformation.handler([0, OUT]);
    assert.equal(enumerated, 0);
    h.words[META / 4] = year;
    h.bytes.set(memory.subarray(OUT, OUT + 432), META + 4);
    h.frame.set(span(META, k.ZONE_ROW), k.K_GRANT);
    await compare(k.K_ZONE_ENUM, enumerated);
    prepare([0xffffffff, span(OUT, 432), year], 0, 0, span(META, k.ZONE_ROW));
    await compare(k.K_ZONE_ENUM, times.EnumDynamicTimeZoneInformation.handler([0xffffffff, OUT]));
    prepare([0]);
    await compare(k.K_SET_CLOCK, times.SetSystemTime.handler());
    prepare([span(NAME, 7), span(NEXT, 8)]);
    refuse(()=>send(k.K_LOCAL_FILE), k.BAD_RANGE);
}

/** @param {Trial} h @param {Oracle} js @param {Uint8Array} body @param {number} id */
async function probes(h, js, body, id){
    const { k, prepare, text, span, call, frame, send, refuse, peer } = h;
    const { api, compare } = js;
    prepare([text(LARGE), 0, span(OUT, 600), 0]);
    const find = await compare(k.K_STREAM_FIRST,
        api.FindFirstStreamW.handler([NAME, 0, OUT, 0]));
    assert.notEqual(find, BAD);
    const token = frame[k.K_TOKEN];
    prepare([find, span(OUT, 600)], 0, token);
    await compare(k.K_STREAM_NEXT, api.FindNextStreamW.handler([find, OUT]), peer);
    prepare([find], 0, token);
    await compare(k.K_FIND_CLOSE, api.FindClose.handler([find]));
    prepare([find, 0], 0, token);
    await compare(k.K_STREAM_NEXT, api.FindNextStreamW.handler([find, 0]));
    const args = [text(LARGE), span(OUT, 4)];
    prepare(args);
    refuse(()=>send(k.K_BINARY), k.NEED_PAGE, [KEEP, id, 0, 0, 64, 0]);
    for (let i = 0; i < 2; i++)
    {
        h.bytes.set(body.subarray(i * PAGE, (i + 1) * PAGE), SOURCE + i * PAGE);
        prepare([id, i * PAGE, 0, PAGE], 4 + i, 0, span(SOURCE + i * PAGE, PAGE));
        assert.equal(send(k.PIN_PAGE), 0);
        prepare(args);
        if (i === 0)
        {
            refuse(()=>send(k.K_BINARY), k.NEED_PAGE, [KEEP, id, PAGE, 0, 21, 0]);
        }
    }
    await compare(k.K_BINARY, api.GetBinaryTypeW.handler([NAME, OUT]));
    assert.equal(h.guest.u32(OUT), 6);
    for (let i = 0; i < 2; i++)
    {
        prepare([id, i * PAGE, 0, h.base + SOURCE + i * PAGE], 0, 4 + i);
        assert.equal(send(k.RELEASE_PAGE), 0);
    }
    // createFileFunctions has already seeded the machine's temp directory.
    prepare([text('C:\\WINDOWS\\TEMP'), 0]);
    assert.equal(call(k.K_MKDIR), 1);
    for (const size of [4, 17, 128])
    {
        prepare([size, span(OUT, size * 2)]);
        await compare(k.K_TEMP_PATH, api.GetTempPathW.handler([size, OUT]));
        prepare([size, span(OUT, size)]);
        await compare(k.K_TEMP_PATH, api.GetTempPathA.handler([size, OUT]), h.main, 1);
    }
    for (const number of [0xfedcb, 0, 0])
    {
        const path = text('C:\\WINDOWS\\TEMP');
        const stem = text('Save', NEXT);
        prepare([path, stem, number, span(OUT, 2)]);
        refuse(()=>send(k.K_TEMP_NAME), k.BAD_RANGE);
        prepare([path, stem, number, span(OUT, 520)]);
        await compare(k.K_TEMP_NAME, api.GetTempFileNameW.handler([NAME, NEXT, number, OUT]),
            number === 0 ? peer : h.main);
        const name = h.guest.wstr(OUT, 520);
        prepare([text(name)]);
        const attr = await compare(k.K_ATTRIBUTES, api.GetFileAttributesW.handler([NAME]));
        assert.equal(attr === BAD, number !== 0);
    }
}

/** @param {Trial} h @param {Oracle} js @param {Uint8Array} body */
async function discRead(h, js, body){
    const { k, c, drive, span, text, frame, bytes, words, base, width, record } = h;
    const { send, prepare, refuse, guest, memory, actual } = h;
    const { api, compare, apc } = js;
    const image = buildIso({ files: { 'Setup.bin': body }, split: { 'Setup.bin': 2048 } });
    const iso = await openIso((offset, n)=>image.subarray(offset, offset + n));
    const entry = iso.find('Setup.bin');
    assert.ok(entry && entry.extents.length >= 2);
    js.fs.mount('E', { source: createIsoSource(iso), readOnly: true });
    const cat = span(CATALOG, k.CATALOG_BYTES);
    assert.equal(c.media(k.DRIVE_INIT, 69, 0, 0, 0, ...record([cat])), 1);
    bytes.set(image, SOURCE);
    words.set(pair(image.length), META / 4);
    const row = META / 4 + 8;
    words.set([0, 0, ...pair(base + SOURCE), image.length, image.length], row);
    const runs = span(row * 4, 24);
    const end = span(META, 8);
    const fields = [runs, NIL, span(REPLY, 12), cat, end, NIL];
    const load = ()=>c.media(k.ISO_LOAD, 69, 0, 0, 0, ...record(fields));
    const n = load();
    assert.ok(n > k.ISO_HEADER * 4 && n < PAGE);
    bytes.fill(0, DEST, DEST + n);
    fields[5] = span(DEST, n);
    assert.equal(load(), n);
    prepare([]);
    frame.set(cat, k.K_CATALOG);
    assert.equal(send(k.K_ADOPT_DRIVE, drive), 0);
    prepare([text('E:\\Setup.bin'), READ, 7, 0, 3, 0, 0]);
    const file = await compare(k.K_CREATE, api.CreateFileW.handler([NAME, READ, 7, 0, 3, 0, 0]),
        drive);
    const token = frame[k.K_TOKEN];
    const size = 3 * width + 8;
    memory.fill(0, BLOCK, BLOCK + size);
    guest.set32(BLOCK + 2 * width, 2045);
    actual.set(memory.subarray(BLOCK, BLOCK + size), BLOCK);
    const packet = META + 128;
    bytes.fill(0, packet, packet + k.COMPLETION_BYTES);
    const args = [file, span(OUT, 9), 9, span(BLOCK, size), 256, runs, fields[5], BLOCK, end];
    prepare(args, 0, token);
    refuse(()=>send(k.K_READ_EX, drive), k.NEED_COMPLETION);
    frame.set(span(packet, k.COMPLETION_BYTES), k.K_GRANT);
    const gap = entry.extents[1].at;
    words[row + 5] = gap;
    refuse(()=>send(k.K_READ_EX, drive), k.NEED_SECTOR, [...pair(gap), 6]);
    words[row + 5] = image.length;
    await compare(k.K_READ_EX, api.ReadFileEx.handler([file, OUT, 9, BLOCK, 256]), drive);
    assert.deepEqual(actual.slice(OUT, OUT + 9), body.slice(2045, 2054));
    assert.deepEqual(apc, [256, 0, 9, BLOCK]);
    assert.deepEqual([...words.slice(packet / 4, (packet + k.COMPLETION_BYTES) / 4)],
        [k.K_READ_EX, PID, TID, file, token, 0, 0, 0, 0, 0, 256, 0, BLOCK, 0, 0, 0, 0, 9]);
    prepare([file, 0, 0, 1], 0, token);
    assert.equal(await compare(k.K_SEEK, api.SetFilePointer.handler([file, 0, 0, 1]), drive), 0);
    prepare([file], 0, token);
    await compare(k.K_CLOSE, api.CloseHandle.handler([file]), drive);
}

/** @param {Trial} h @param {Uint8Array} body @param {number} at */
function loans(h, body, at){
    const { words, bytes, base, span, record, k } = h;
    const length = Math.min(body.length - at, CHUNK);
    const count = Math.ceil(length / PAGE);
    bytes.set(body.subarray(at, at + length), SOURCE);
    bytes.fill(0x5a, DEST - 1, DEST + length + 1);
    for (let i = 0; i < count; i++)
    {
        const offset = i * PAGE;
        const n = Math.min(PAGE, length - offset);
        const here = pair(at + offset);
        words.set([...here, ...pair(base + SOURCE + offset), n, n, 0], IN / 4 + i * 7);
        words.set([...here, ...pair(base + DEST + offset), n, 0, 1], PUT / 4 + i * 7);
    }
    record([NIL, NIL, span(IN, count * 28), span(PUT, count * 28), span(REPLY, 32),
        span(CONTROL, k.COPY_API_BYTES)]);
    return length;
}

/** @param {Trial} h @param {Oracle} js @param {Uint8Array} body @param {number} id
 * @param {number} serial @param {number} decision @param {number} fail
 * @param {boolean} retry @param {boolean} [hold] */
async function copyProgram(h, js, body, id, serial, decision, fail, retry, hold = false){
    const { k, words, control, reply, span, text, counted, record, transfer, refuse, bytes } = h;
    const { main, peer, dest, second, prepare, call, frame } = h;
    const { api, files, compare } = js;
    let handle = 0;
    let token = 0;
    if (hold)
    {
        prepare([text(TARGET), READ, 3, 0, 3, 0, 0]);
        handle = await compare(k.K_CREATE, api.CreateFileW.handler([NAME, READ, 3, 0, 3, 0, 0]),
            dest);
        token = frame[k.K_TOKEN];
        assert.notEqual(handle, BAD);
    }
    const exists = files.stat(TARGET)?.exists === true;
    const mode = exists ? k.COPY_ACROSS : k.COPY_NEW;
    js.plan(fail, retry, CHUNK, decision);
    text(LARGE);
    text(TARGET, NEXT);
    if (hold)
    {
        assert.equal(await api.CopyFileExW.handler([NAME, NEXT, 4096, 0, 0, 1]), 0);
        const denied = js.takeError();
        control.set([k.COPY_VERSION, serial, k.COPY_NEW, 0, 0, 0, 0, 0, PID, TID, id, KEEP,
            ...span(COPY_ERROR, 4), ...NIL]);
        record([counted('large.bin'), counted('copy.bin', NEXT), NIL, NIL, span(REPLY, 32),
            span(CONTROL, k.COPY_API_BYTES)]);
        assert.equal(transfer(k.COPY_BEGIN, id), k.FILE_EXISTS);
        assert.equal(control[11], 0);
        assert.equal(words[COPY_ERROR / 4], denied);
        text(LARGE);
        text(TARGET, NEXT);
    }
    const expected = await api.CopyFileExW.handler([NAME, NEXT, 4096, 0, 0, exists ? 0 : 1]);
    const error = js.takeError();
    assert.equal(js.refusals(), Number(fail >= 0));
    const tail = [span(REPLY, 32), span(CONTROL, k.COPY_API_BYTES)];
    const empty = ()=>record([NIL, NIL, NIL, NIL, ...tail]);
    control.set([k.COPY_VERSION, serial, mode, 0, 0, 0, 0, 0, PID, TID, id, KEEP,
        ...span(COPY_ERROR, 4), ...span(CANCEL, 4)]);
    words[COPY_ERROR / 4] = KEEP;
    words[CANCEL / 4] = 0;
    record([counted('large.bin'), counted('copy.bin', NEXT), NIL, NIL, ...tail]);
    /** @param {number} op */
    const step = op=>transfer(op, id);
    if (serial === 1)
    {
        control[0]++;
        refuse(()=>step(k.COPY_BEGIN), k.BAD_LAYOUT);
        control[0]--;
        refuse(()=>transfer(k.COPY_BEGIN, id, main, second), k.BAD_LAYOUT);
        control[15]--;
        refuse(()=>step(k.COPY_BEGIN), k.NEED_ARGUMENT);
        control[15]++;
        control.set(span(COPY_ERROR, 4), 16);
        refuse(()=>step(k.COPY_BEGIN), k.BAD_RANGE);
        control.set(span(CANCEL, 4), 16);
    }
    const number = step(k.COPY_BEGIN);
    assert.ok(number >= 64);
    assert.equal(step(k.COPY_BEGIN), number);
    assert.deepEqual([...reply], [number, serial, 0, 0, body.length, 0, 0, hold ? 0 : 4]);
    const observed = [[reply[4], reply[2], 1]];
    control[3] = number;
    empty();
    assert.equal(step(k.COPY_POLL), number);
    if (serial === 1)
    {
        refuse(()=>transfer(k.COPY_STATUS, id, peer, second), k.STALE_IO);
        refuse(()=>step(k.COPY_FINISH), k.BUSY);
        prepare([]);
        refuse(()=>h.send(k.K_RETIRE), k.BUSY);
        prepare([text(TARGET), READ, 1, 0, 3, 0, 0], 0x4000);
        assert.equal(call(k.K_CREATE, dest), BAD);
        assert.equal(h.last(), 32);
        prepare([text(TARGET)]);
        assert.equal(call(k.K_DELETE, dest), 0);
        assert.equal(h.last(), 32);
    }
    let at = 0;
    let end = k.COPY_FINISH;
    while (at < body.length)
    {
        const length = loans(h, body, at);
        const last = PUT / 4 + 7 * (Math.ceil(length / PAGE) - 1);
        if (serial === 1 && at === 16 * CHUNK)
        {
            const old = words.slice(last, last + 7);
            const offset = words[last];
            words[last + 4]--;
            refuse(()=>step(k.COPY_STAGE), k.NEED_PAGE,
                [number, offset, 0, 0, old[4], at, 0], REPLY + 4);
            words.set(old, last);
            words.set(pair(h.base + SOURCE), last + 2);
            refuse(()=>step(k.COPY_STAGE), k.BAD_RANGE);
            words.set(old, last);
            words.set([offset, 0, 0, 0, 0, 0, 2], last);
            refuse(()=>step(k.COPY_STAGE), k.DISK_FULL);
            words.set(old, last);
        }
        assert.equal(step(k.COPY_STAGE), number);
        assert.equal(reply[2], at);
        assert.equal(reply[7] & 1, 1);
        assert.equal(bytes[DEST - 1], 0x5a);
        assert.equal(bytes[DEST + length], 0x5a);
        assert.deepEqual(bytes.slice(DEST, DEST + length), body.subarray(at, at + length));
        if (serial === 1 && at === 0)
        {
            refuse(()=>step(k.COPY_STAGE), k.STALE_IO);
            control.set(span(DEST, 4), 12);
            refuse(()=>step(k.COPY_STAGE), k.BAD_RANGE);
            control.set(span(COPY_ERROR, 4), 12);
        }
        empty();
        control[6] = reply[6];
        if (fail === at)
        {
            if (!retry)
            {
                control[7] = 112;
                end = k.COPY_FAIL;
                break;
            }
            assert.equal(step(k.COPY_RETRY), number);
            refuse(()=>step(k.COPY_COMMIT), k.STALE_IO);
            loans(h, body, at);
            assert.equal(step(k.COPY_STAGE), number);
            assert.deepEqual(bytes.slice(DEST, DEST + length), body.subarray(at, at + length));
            empty();
            refuse(()=>step(k.COPY_COMMIT), k.STALE_IO);
            control[6] = reply[6];
        }
        prepare([text(TARGET), 0]);
        assert.equal(call(k.K_COMPRESSED, dest), at);
        assert.equal(step(k.COPY_COMMIT), number);
        at += length;
        assert.equal(reply[2], at);
        if (at === CHUNK && serial === 1)
        {
            refuse(()=>step(k.COPY_COMMIT), k.STALE_IO);
        }
        control.set(pair(at), 4);
        assert.equal(step(k.COPY_STATUS), number);
        if (!(reply[7] & 2))
        {
            observed.push([reply[4], reply[2], 0]);
        }
        if (at === CHUNK)
        {
            if (decision === 1 || decision === 2)
            {
                end = decision === 1 ? k.COPY_CANCEL : k.COPY_STOP;
                break;
            }
            if (decision === 3)
            {
                assert.equal(step(k.COPY_QUIET), number);
            }
        }
    }
    assert.deepEqual(observed, js.progress);
    assert.equal(control[11], KEEP);
    assert.equal(words[COPY_ERROR / 4], KEEP);
    if (serial === 6)
    {
        words[CANCEL / 4] = 1;
        end = k.COPY_POLL;
    }
    const result = step(end);
    assert.equal(control[11], expected);
    assert.equal(words[COPY_ERROR / 4], error);
    assert.equal(result > 0 ? 1 : 0, expected);
    assert.equal(result < 0 ? -result : 0, error);
    refuse(()=>step(end), k.STALE_IO);
    const stat = files.stat(TARGET);
    prepare([text(TARGET), 0]);
    const size = call(k.K_COMPRESSED, dest);
    if (stat?.exists)
    {
        assert.equal(size, stat.size);
        assert.equal(size, at);
        assert.equal(number, files.fileId(TARGET));
        const opened = files.open(TARGET, { read: true, shareWrite: true });
        assert.ok(opened);
        for (let start = 0; start < at; start += CHUNK)
        {
            const content = await files.read(opened, start, CHUNK);
            assert.deepEqual(content, body.subarray(start, Math.min(start + CHUNK, at)));
        }
        files.close(opened);
    }
    else
    {
        assert.equal(size, BAD);
        assert.equal(h.last(), 2);
    }
    if (hold)
    {
        prepare([handle, span(OUT, 4)], 0, token);
        await compare(k.K_SIZE, api.GetFileSize.handler([handle, OUT]), dest);
        const read = [handle, span(OUT, 48), 48, span(COUNT, 4), 0];
        prepare(read, 0, token);
        refuse(()=>h.send(k.K_READ, dest), k.NEED_PAGE, [KEEP, number, 0, 0, 48, 0]);
        prepare([number, 0, 0, PAGE], 1, 0, span(DEST, PAGE));
        assert.equal(h.send(k.PIN_PAGE, dest), 0);
        prepare(read, 0, token);
        await compare(k.K_READ, api.ReadFile.handler([handle, OUT, 48, COUNT, 0]), dest);
        assert.deepEqual(h.actual.slice(OUT, OUT + 48), body.slice(0, 48));
        prepare([number, 0, 0, h.base + DEST], 0, 1);
        assert.equal(h.send(k.RELEASE_PAGE, dest), 0);
        prepare([handle], 0, token);
        await compare(k.K_CLOSE, api.CloseHandle.handler([handle]), dest);
    }
}

/** @param {Trial} h @param {number} id */
function handoff(h, id){
    const { k, worker, width, record, span, control, reply, counted, transfer, refuse, main } = h;
    const { word, slots, local, ticket, attach, detach } = worker;
    const tail = [span(REPLY, 32), span(CONTROL, k.COPY_BYTES)];
    control.set([k.COPY_VERSION, 7, k.COPY_NEW, 0, 0, 0, 0, 0, PID, TID, id]);
    record([counted('large.bin'), counted('partial.bin', NEXT), NIL, NIL, ...tail]);
    const target = transfer(k.COPY_BEGIN, id, main, main);
    assert.ok(target > id);
    control[3] = target;
    record([NIL, NIL, NIL, NIL, ...tail]);
    /** @param {number} lifetime @param {number} op */
    const resume = (lifetime, op)=>worker.transfer(word, slots, local, lifetime,
        word, slots, local, lifetime, id, op, ...pair(NOW), ...span(RECORD, k.MEDIA_BYTES));
    assert.equal(attach(word, slots, local, ticket, 41, width, PID, TID + 1), 0);
    refuse(()=>resume(41, k.COPY_STATUS), k.STALE_IO);
    assert.equal(detach(word, slots, local, 41), 0);
    assert.equal(attach(word, slots, local, ticket, 42, width, PID, TID), 0);
    refuse(()=>resume(41, k.COPY_CANCEL), k.BAD_LAYOUT);
    assert.equal(resume(42, k.COPY_STATUS), target);
    assert.equal(reply[2], 0);
    assert.equal(resume(42, k.COPY_CANCEL), k.REQUEST_ABORTED);
    assert.equal(detach(word, slots, local, 42), 0);
    h.prepare([h.text('C:\\partial.bin')]);
    assert.equal(h.call(k.K_ATTRIBUTES), BAD);
    assert.equal(h.last(), 2);
}

for (const width of /** @type {const} */ ([4, 8]))
{
    test('late mounts and incremental CopyFileEx on memory' + width * 8, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.files));
        const h = await setup(width);
        let complete = false;
        try
        {
            assert.equal(h.k.COPY_CHUNK, CHUNK);
            let seed = 0x4bab18e7 ^ width;
            const body = new Uint8Array(16 * CHUNK + 3 * PAGE + 23);
            for (let i = 0; i < body.length; i++)
            {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                body[i] = seed >>> 24;
            }
            const header = new DataView(body.buffer);
            header.setUint16(0, 0x5a4d, true);
            header.setUint32(60, PAGE - 5, true);
            header.setUint32(PAGE - 5, 0x4550, true);
            header.setUint16(PAGE + 17, 0, true);
            header.setUint16(PAGE + 19, 0x20b, true);
            const js = await reference(h);
            try
            {
                const id = await liveMount(h, js, body);
                await catalog(h, js);
                await pending(h, js);
                await probes(h, js, body, id);
                await clocks(h, js, seed);
                await discRead(h, js, body.slice(0, 2 * PAGE + 3));
                await copyProgram(h, js, body, id, 1, 0, 16 * CHUNK, true);
                await copyProgram(h, js, body, id, 2, 1, -1, false, true);
                await copyProgram(h, js, body, id, 3, 2, -1, false);
                await copyProgram(h, js, body, id, 4, 0, 2 * CHUNK, false);
                await copyProgram(h, js, body, id, 5, 3, -1, false);
                await copyProgram(h, js, body, id, 6, 1, -1, false);
                handoff(h, id);
                complete = true;
            }
            finally
            {
                await js.dispose();
            }
        }
        finally
        {
            h.close(complete);
        }
    });
}
