/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { logHost } from '../../log/testing.fixture.js';
import { guestOver, NO_HEAP } from '../../win32/common/guest.fixture.js';
import { createFileFunctions } from '../../win32/kernel32/files.js';
import { createMappingFunctions } from '../../win32/kernel32/mapping.js';
import { createNamedObjects } from '../../win32/kernel32/named-objects.js';
import { createVolume } from '../../win32/kernel32/vfs.js';
import { createFilesystemModule } from '../module.js';
import { FILES_32, FILES_64, SOURCE_SHA256 } from './files.bytes.js';
import { createFileTree, openFileTree } from './files.js';

const FOUR = 2 ** 32;
const PAGE = 4096;
const NOW = 1738234567123;
const SPACE = 0x80000;
const DATA = 65531;
const TABLE = 0x18000;
const RESULT = 0x14000;
const FLAGS = 0x200;
const NAME = 0x300;
const ONE = 0x30000;
const TWO = 0x40000;
const THREE = 0x50000;
const COPY = 0x60000;
const FILE = 'pages.bin';
const PATH = 'C:\\' + FILE;
const BOTH = 0xc0000000;
const FILL = 0xcdcdcdcd;
const NIL = [0, 0, 0, 0];

/** @param {number} n */
const pair = n=>[n >>> 0, Math.floor(n / FOUR) >>> 0];

/** @param {number} index */
const place = index=>0x20001 + (7 - index) * (PAGE + 13);

/** @param {Uint8Array} bytes @param {string} name */
function put(bytes, name){
    const units = new Uint16Array(bytes.buffer, bytes.byteOffset + NAME, name.length + 1);
    for (let i = 0; i < name.length; i++)
    {
        units[i] = name.charCodeAt(i);
    }
    units[name.length] = 0;
}

/** @typedef {{ id?: number, number?: number, flags?: number, offset?: number,
 *     length?: number, at?: number, size?: number, pages?: number }} Request */

/** @param {4 | 8} width */
async function setup(width){
    const reserve = width === 8 ? FOUR : SPACE * 2;
    const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 4 });
    assert.equal(run.address, width === 8 ? 'i64' : 'i32');
    const owner = createFileTree(run, 16);
    const left = openFileTree(run, owner.place);
    const right = openFileTree(run, owner.place);
    const { numbers: k } = left;
    assert.deepEqual([k.PAGE_MASK, k.LOAN_WORDS, k.IO_WORDS], [PAGE - 1, 7, 6]);
    const region = run.place(reserve, { reaching: true, name: 'fsdata' });
    const base = width === 8 ? FOUR - 65536 : Math.ceil(region / 65536) * 65536;
    run.reach(region, base - region, base - region + SPACE);
    const buffer = bufferReaching(run.memory, base + SPACE);
    const bytes = new Uint8Array(buffer, base, SPACE);
    assert.ok(DATA + 4 * PAGE < RESULT && RESULT + 4 * k.IO_WORDS < TABLE);
    assert.ok(TABLE + 8 * k.LOAN_WORDS * 4 < place(7));
    assert.ok(place(0) + PAGE < ONE);
    for (let i = 1; i < 8; i++)
    {
        assert.ok(place(i) + PAGE < place(i - 1));
    }
    if (width === 8)
    {
        assert.ok(base + DATA < FOUR && base + DATA + 6 > FOUR);
    }
    const tree = new Uint8Array(buffer, owner.place.word * 4, owner.bytes);
    const out = new Uint32Array(buffer, base + RESULT, k.IO_WORDS);
    const loans = new Uint32Array(buffer, base + TABLE, 8 * k.LOAN_WORDS);
    const scratch = [left, right].map(side=>new Uint8Array(buffer, side.local * 4, side.bytes));
    const clean = scratch.map(area=>area.slice());
    let calls = 0;
    bytes.fill(0xcd);
    put(bytes, FILE);

    /** @param {number} i @param {number} offset @param {number} [ready]
     * @param {number} [access] @param {number} [capacity] */
    function loan(i, offset, ready = PAGE, access = 1, capacity = PAGE){
        loans.set([...pair(offset), ...pair(base + place(i)), capacity, ready, access],
            i * k.LOAN_WORDS);
    }
    for (let i = 0; i < 8; i++)
    {
        loan(i, i * PAGE);
    }

    /** @param {number} op @param {number} [id] @param {number[]} [x]
     * @param {number[]} [y] @param {number} [flags] */
    function call(op, id = 0, x = [0, 0], y = [0, 0], flags = 0){
        const open = op === k.OPEN_FILE || op === k.OPEN_ASYNC;
        const named = open || [k.INDEX_FILE, k.IS_OPEN, k.REMOVE_FILE].includes(op);
        const two = open || [k.POSITION, k.SEEK, k.FILE_SIZE, k.SEEK_LONG,
            k.LEGACY_SEEK].includes(op);
        new Uint32Array(buffer, base + FLAGS, 1)[0] = flags;
        out.fill(FILL);
        return (calls++ % 2 ? left : right).call(op, id, ...x, ...y,
            ...named ? [...pair(base + NAME), FILE.length, FILE.length] : NIL,
            ...open ? [...pair(base + FLAGS), 2, 2] : NIL,
            ...two ? [...pair(out.byteOffset), 2, 2] : NIL);
    }

    /** @param {number} op @param {Request} [request] */
    function words(op, { id = 0, number = 64, flags = 0, offset = 0, length = 0,
        at = 0, size = 0, pages = 0 } = {})
    {
        const stamped = op <= k.LEGACY_WRITE || [k.CREATE_MAPPING, k.MAP_VIEW, k.FLUSH_VIEW,
            k.UNMAP_VIEW, k.SETTLE_VIEWS].includes(op);
        return [op, id, number, flags, ...pair(offset), ...pair(stamped ? NOW : 0), length,
            ...pair(at ? base + at : 0), size, size,
            ...pair(pages ? loans.byteOffset : 0), pages, pages,
            ...pair(out.byteOffset), k.IO_WORDS, k.IO_WORDS];
    }

    /** @param {number[]} args */
    function send(args){
        out.fill(FILL);
        const result = (calls++ % 2 ? right : left).io(...args);
        assert.equal(bytes[RESULT - 1], 0xcd);
        assert.equal(bytes[RESULT + out.byteLength], 0xcd);
        return result;
    }

    /** @param {number} op @param {Request} [request] */
    const io = (op, request)=>send(words(op, request));

    /** Compare even the retained view bytes and both attachments' private words.
     * @param {number[]} args @param {number} code @param {number[]} [reply] */
    function refusal(args, code, reply = []){
        out.fill(FILL);
        const expected = bytes.slice();
        new Uint32Array(expected.buffer, RESULT, k.IO_WORDS).set(reply);
        const before = tree.slice();
        for (const side of [right, left])
        {
            out.fill(FILL);
            assert.equal(side.io(...args), code, args.join(','));
            assert.deepEqual(tree, before);
            assert.deepEqual(bytes, expected);
            scratch.forEach((area, i)=>assert.deepEqual(area, clean[i]));
        }
    }

    /** @param {number} i @param {number} [count] */
    const page = (i, count = PAGE)=>bytes.subarray(place(i), place(i) + count);
    // cold: one Cellar run and two attachments for the test program.
    return { k, run, base, owner, tree, bytes, out, left, right, words, send, io, call, loan,
        loans, refusal, page,
        close(complete = true){
            try
            {
                left.dispose();
                right.dispose();
                // A failed assertion can leave handles open. Preserve that failure.
                if (complete)
                {
                    owner.dispose();
                }
            }
            finally
            {
                run.give(region);
                run.close();
            }
        } };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Trial */
/** @typedef {{ js: number, rust: number }} Handle */

/** @param {Trial} trial @param {4 | 8} width */
async function oracle(trial, width){
    const { k, bytes, out, io, call, base } = trial;
    const layer = createFilesystemModule();
    const config = { pageFile: await testPageFile(), now: ()=>NOW };
    const fs = await layer.create(config, await logHost());
    const files = createVolume(fs, null);
    const handles = createHandleTable();
    const namedObjects = createNamedObjects();
    const memory = new Uint8Array(SPACE).fill(0xcd);
    const guest = guestOver(memory, width);
    const result = new Uint32Array(memory.buffer, RESULT, 2);
    const placed = new Set();
    const written = new Set();
    const disk = { full: false, attempts: 0 };
    let error = 0;
    let position = 0;
    let completion = -1;
    /** @param {number} code */
    const setLastError = code=>{
        error = code;
    };
    const fns = createFileFunctions({ guest, pointerSize: width, heap: NO_HEAP, handles,
        files: /** @type {Parameters<typeof createFileFunctions>[0]['files']} */ (files),
        namedObjects, setLastError, writeConsole: ()=>{},
        ports: { offsetOf: ()=>position, closed: ()=>{},
            completed(handle, count, pointer, packetStatus = 0){
                assert.ok(handle);
                assert.equal(count, result[0]);
                assert.equal(pointer, FLAGS);
                completion = packetStatus;
                return true;
            } } });
    const maps = createMappingFunctions({ guest, pointerSize: width, namedObjects, handles,
        setLastError, handleAccess: handle=>handles.access(handle),
        allocate: ()=>0, mapFile: ()=>false, own: ()=>true, back: ()=>true,
        allocateAt(address){
            if (placed.has(address))
            {
                return false;
            }
            placed.add(address);
            return true;
        },
        release: address=>void placed.delete(address),
        watchWrites: ()=>({ // cold: one watch when mapping a test view.
            take(from, count){
                const found = [];
                for (let i = Math.floor(from / PAGE); i * PAGE < from + count; i++)
                {
                    if (written.delete(i))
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
            whenHere: action=>files.whenHere(volume=>action(disk.full ? {
                readInto: volume.readInto,
                write(){
                    disk.attempts++;
                    return 0;
                },
                makeRoom: ()=>false, sayFull: ()=>{},
            } : volume)),
            size: node=>fs.size(node),
            grow: (node, size)=>files.truncateOrFetch(node, size),
            placeOf: node=>files.placeOf(node),
            placeNow: node=>files.placeNow(node),
            section: (node, kind)=>files.section(node, kind),
            retain: node=>files.retain(node),
            close: node=>files.close(node),
        } });
    put(memory, PATH);

    /** @param {unknown} answer */
    function status(answer){
        assert.ok(answer === 0 || answer === 1);
        if (!answer)
        {
            assert.ok(error > 0);
        }
        return answer ? 0 : -error;
    }

    /** @param {number} [rights] @param {number} [mode] @param {number} [flags]
     * @param {number} [share] */
    function open(rights = BOTH, mode = 3, flags = 0, share = 7){
        error = -1;
        const js = fns.CreateFileW.handler([NAME, rights, share, 0, mode, flags, 0]);
        const rust = call(flags & 0x40000000 ? k.OPEN_ASYNC : k.OPEN_FILE,
            rights, pair(NOW), [mode, share], flags);
        if (js === 0xffffffff)
        {
            assert.equal(rust, -error);
        }
        else
        {
            assert.ok(rust > 0);
            assert.equal(out[0], error);
            assert.equal(call(k.HANDLE_ID, rust), 64);
        }
        return { rust, js };
    }

    /** @param {Handle} h @param {boolean} [mapped] */
    function close(h, mapped = false){
        const code = mapped ? io(k.CLOSE_MAPPING, { id: h.rust }) : call(k.CLOSE_FILE, h.rust);
        assert.equal(code, status(fns.CloseHandle.handler([h.js])));
    }

    /** @param {Handle} h @param {number} distance @param {number} [origin] */
    function seek(h, distance, origin = 0){
        error = 0;
        result.fill(FILL);
        const answer = fns.SetFilePointerEx.handler([h.js, ...pair(distance), RESULT, origin]);
        assert.equal(call(k.SEEK, h.rust, pair(distance), [origin, 0]), status(answer));
        assert.deepEqual(out.subarray(0, 2), result);
    }

    /** @param {Handle} h */
    function inspect(h){
        result.fill(FILL);
        assert.equal(call(k.FILE_SIZE, h.rust), status(fns.GetFileSizeEx.handler([h.js, RESULT])));
        assert.deepEqual(out.subarray(0, 2), result);
        assert.equal(call(k.POSITION, h.rust), 0);
        assert.deepEqual([...out.subarray(0, 2)], pair(handles.resolve(h.js).position));
    }

    /** @param {Handle} h */
    function truncate(h){
        error = 0;
        const code = status(fns.SetEndOfFile.handler([h.js]));
        assert.equal(call(k.SET_END, h.rust, pair(NOW)), code);
        inspect(h);
        return code;
    }

    /** @param {Handle} h @param {number} op @param {number} count @param {number} [offset]
     * @param {number} [pages] @param {number} [at] */
    function transfer(h, op, count, offset = 0, pages = 4, at = DATA){
        const writing = [k.PAGE_WRITE, k.WRITE_AT, k.LEGACY_WRITE].includes(op);
        const explicit = op === k.READ_AT || op === k.WRITE_AT;
        const legacy = op === k.LEGACY_READ || op === k.LEGACY_WRITE;
        const area = bytes.subarray(DATA - 1, DATA + count + 1);
        memory.set(area, DATA - 1);
        position = offset;
        completion = -1;
        error = -1;
        result.fill(FILL);
        const answer = legacy
            ? (writing ? fns._lwrite : fns._lread).handler([h.js, at, count])
            : (writing ? fns.WriteFile : fns.ReadFile)
                .handler([h.js, at, count, RESULT, explicit ? FLAGS : 0]);
        const code = io(op, { id: h.rust, offset, at, size: count, pages });
        if (legacy)
        {
            assert.equal(code, error === 0 ? 0 : -error);
            assert.equal(answer, error === 0 ? out[0] : 0xffffffff);
        }
        else
        {
            assert.equal(code, status(answer), [op, count, offset].join(','));
            assert.equal(out[0], result[0]);
            if (explicit && (code === 0 || code === k.IO_PENDING))
            {
                assert.equal(out[1], completion);
            }
        }
        assert.deepEqual(area, memory.subarray(DATA - 1, DATA + count + 1));
        inspect(h);
        return code;
    }

    /** @param {Handle} h @param {number} page @param {number} [size] */
    function section(h, page, size = 0){
        error = -1;
        const [low, high] = pair(size);
        const js = maps.CreateFileMappingW.handler([h.js, 0, page, high, low, 0]);
        const rust = io(k.CREATE_MAPPING, { id: h.rust, flags: page, offset: size });
        if (!js)
        {
            assert.equal(rust, -error);
        }
        else
        {
            assert.ok(rust > 0);
            assert.equal(error, 0);
            assert.deepEqual([...out.subarray(0, 4)], [...pair(handles.resolve(js).size),
                handles.access(js), handles.resolve(js).attributes]);
        }
        return { js, rust };
    }

    /** @param {Handle} mapping @param {number} access @param {number} at
     * @param {number} [length] @param {number} [offset] @param {number} [pages] */
    function map(mapping, access, at, length = 0, offset = 0, pages = 4){
        const [low, high] = pair(offset);
        error = -1;
        const js = maps.MapViewOfFileEx.handler([mapping.js, access, high, low, length, at]);
        const code = io(k.MAP_VIEW, { id: mapping.rust, flags: access, offset, length, at,
            size: 0x10000, pages });
        if (!js)
        {
            assert.equal(code, -error);
        }
        else
        {
            assert.equal(js, at);
            assert.equal(code, 0);
            const size = length || handles.resolve(mapping.js).size - offset;
            assert.deepEqual([...out.subarray(0, 3)], [...pair(base + at), size]);
            assert.deepEqual(bytes.subarray(at - 1, at + size + 1),
                memory.subarray(at - 1, at + size + 1));
        }
        return code;
    }

    /** @param {number} at @param {number} value */
    function poke(at, value){
        memory[at] = value;
        bytes[at] = value;
        written.add(Math.floor(at / PAGE));
        assert.equal(io(k.DIRTY_VIEW, { offset: base + at, length: 1 }), 0);
    }

    /** @param {number} at @param {number} [length] @param {number} [pages] */
    function flush(at, length = 0, pages = 4){
        error = 0;
        const answer = maps.FlushViewOfFile.handler([at, length]);
        const code = io(k.FLUSH_VIEW, { offset: base + at, length, pages });
        assert.equal(code, status(answer));
        return code;
    }

    /** @param {number} at @param {number} [pages] */
    function unmap(at, pages = 4){
        error = 0;
        const answer = maps.UnmapViewOfFile.handler([at]);
        const code = io(k.UNMAP_VIEW, { offset: base + at, pages });
        assert.equal(code, status(answer));
        return code;
    }

    /** Read storage without asking the volume to settle pending views first.
     * @param {Handle} h @param {number} [offset] @param {number} [pages] */
    function check(h, offset = 0, pages = 4){
        const file = handles.resolve(h.js).node;
        const size = fs.size(file);
        for (let i = 0; i < pages; i++)
        {
            /** @type {number} */
            const start = offset + i * PAGE;
            assert.equal(io(k.PAGE_INFO, { offset: start }), 0);
            const count = Math.max(0, Math.min(PAGE, size - start));
            const here = new Uint8Array(count);
            const got = files.whenHere(volume=>volume.readInto(file, start, count,
                (data, pos)=>here.set(data, pos)));
            assert.equal(got, count);
            assert.ok(out[0] <= count);
            const expected = new Uint8Array(count);
            expected.set(trial.page(i, out[0]));
            assert.deepEqual(expected, here, 'file page at ' + start);
            assert.equal(bytes[place(i) - 1], 0xcd);
            assert.equal(bytes[place(i) + PAGE], 0xcd);
        }
        assert.deepEqual(bytes.subarray(ONE), memory.subarray(ONE));
        inspect(h);
    }

    /** @param {Handle} h */
    function neighbors(h){
        for (const [distance, origin] of [[17, 0], [-4, 1], [-1, 0], [1, 7]])
        {
            error = -1;
            const answer = fns.SetFilePointer.handler([h.js, distance, 0, origin]);
            const code = call(k.SEEK_LONG, h.rust, [distance >>> 0, 0], [origin, 0]);
            assert.equal(code, error === 0 ? 0 : -error);
            assert.equal(answer, code === 0 ? out[0] : 0xffffffff);
            error = -1;
            const old = fns._llseek.handler([h.js, distance, origin]);
            const moved = call(k.LEGACY_SEEK, h.rust, [distance >>> 0, 0], [origin, 0]);
            assert.equal(moved, error === 0 ? 0 : -error);
            assert.equal(old, moved === 0 ? out[0] : 0xffffffff);
        }
        assert.equal(call(k.FLUSH_FILE, h.rust), status(fns.FlushFileBuffers.handler([h.js])));
        error = -1;
        assert.equal(call(k.FLUSH_FILE, 0), status(fns.FlushFileBuffers.handler([0])));
    }

    // cold: one production handler table for all operations in this comparison.
    return { open, close, seek, inspect, truncate, transfer, section, map, poke, flush, unmap,
        check, neighbors, disk, dispose: ()=>layer.dispose() };
}

/** @typedef {Awaited<ReturnType<typeof oracle>>} Oracle */

/** @param {Trial} trial @param {Oracle} api @param {number} seed @param {boolean} interrupted */
function program(trial, api, seed, interrupted){
    const { k, bytes, words, loan, refusal, io, out, base, call } = trial;
    const { open, close, seek, transfer, check, truncate, map, section, poke, unmap, flush } = api;
    /** @param {number} below */
    function pick(below){
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / FOUR * below);
    }
    const file = open(BOTH, 1);
    const id = file.rust;
    assert.ok(id > 0);
    assert.equal(section(file, 4).rust, -1006);
    api.neighbors(file);
    seek(file, 0);
    const size = 3 * PAGE + 37;
    for (let i = 0; i < size; i++)
    {
        bytes[DATA + i] = pick(256);
    }
    if (interrupted)
    {
        const write = words(k.PAGE_WRITE, { id, at: DATA, size, pages: 4 });
        for (const [i, code] of [[12, k.NEED_A], [16, k.NEED_B], [20, k.NEED_REPLY]])
        {
            write[i]--;
            refusal(write, code);
            write[i]++;
        }
        write[15] = write[16] = 3;
        refusal(write, k.NEED_PAGE, [FILL, 64, 3 * PAGE, 0, 0, 37]);
        loan(3, 3 * PAGE, 0, 1, 36);
        write[15] = write[16] = 4;
        refusal(write, k.NEED_PAGE, [FILL, 64, 3 * PAGE, 0, 0, 37]);
        loan(3, 3 * PAGE, 0, 2);
        refusal(write, k.DISK_FULL, [0]);
        loan(3, 3 * PAGE);
    }
    assert.equal(transfer(file, k.PAGE_WRITE, size), 0);
    check(file);
    const reader = open(0x80000000);
    assert.equal(transfer(reader, k.PAGE_WRITE, 1), k.ACCESS_DENIED);
    assert.equal(transfer(reader, k.LEGACY_WRITE, 1), k.INVALID_HANDLE);
    assert.equal(transfer(reader, k.PAGE_READ, 1, 0, 4, 0), k.NO_ACCESS);
    assert.equal(transfer(file, k.PAGE_WRITE, 1, 0, 4, 0), k.INVALID_USER_BUFFER);
    assert.equal(section(reader, 4).rust, k.ACCESS_DENIED);
    assert.equal(section(reader, 2, size + 1).rust, k.NOT_ENOUGH_MEMORY);
    assert.equal(section(reader, 0x10).rust, k.INVALID_PARAMETER);
    const ro = section(reader, 2);
    assert.equal(map(ro, 2, ONE), k.ACCESS_DENIED);
    assert.equal(map(ro, 4, ONE, 17, PAGE), k.MAPPED_ALIGNMENT);
    assert.equal(map(ro, 4, ONE, size + 1), k.ACCESS_DENIED);
    close(ro, true);
    if (interrupted)
    {
        const read = words(k.PAGE_READ, { id: reader.rust, at: DATA, size: size + 7, pages: 4 });
        loan(3, 3 * PAGE, 36);
        refusal(read, k.NEED_PAGE, [FILL, 64, PAGE * 3, 0, 37, 0]);
        loan(3, 3 * PAGE, 0, 3);
        refusal(read, k.IO_DEVICE, [0]);
        loan(3, 3 * PAGE);
    }
    assert.equal(transfer(reader, k.PAGE_READ, size + 7), 0);
    assert.equal(transfer(reader, k.PAGE_READ, 5, 0, 0), 0);
    close(reader);
    seek(file, PAGE - 3);
    if (interrupted)
    {
        const write = words(k.PAGE_WRITE, { id, at: DATA, size: 8, pages: 2 });
        loan(1, PAGE, PAGE - 1);
        refusal(write, k.NEED_PAGE, [FILL, 64, PAGE, 0, PAGE, PAGE]);
        loan(1, PAGE);
        loan(0, 0, PAGE - 4);
        refusal(write, k.NEED_PAGE, [FILL, 64, 0, 0, PAGE - 3, PAGE]);
        loan(0, 0);
    }
    bytes.fill(33, DATA, DATA + 8);
    transfer(file, k.PAGE_WRITE, 8);
    check(file);
    assert.equal(io(k.PAGE_INFO), 0);
    const revision = out[1];
    assert.ok(revision);
    seek(file, 0);
    loan(0, 0, 0);
    transfer(file, k.PAGE_WRITE, PAGE);
    loan(0, 0);
    refusal(words(k.PAGE_SAVED, { flags: revision }), k.BUSY);
    assert.equal(io(k.PAGE_INFO), 0);
    assert.equal(io(k.PAGE_SAVED, { flags: out[1] }), 0);
    assert.equal(io(k.PAGE_INFO), 0);
    assert.deepEqual([...out.subarray(0, 2)], [PAGE, 0]);

    assert.equal(io(k.PAGE_INFO, { offset: PAGE }), 0);
    const tailRevision = out[1];
    assert.ok(tailRevision > 0);
    seek(file, PAGE + 17);
    assert.equal(truncate(file), 0);
    refusal(words(k.PAGE_SAVED, { offset: PAGE, flags: tailRevision }), k.BUSY);
    seek(file, size);
    assert.equal(truncate(file), 0);
    seek(file, PAGE + 12);
    transfer(file, k.LEGACY_READ, PAGE + 100, 0, 2);
    check(file);
    for (let turn = 0; turn < 48; turn++)
    {
        const at = pick(size);
        const count = pick(Math.min(5000, size - at) + 1);
        seek(file, at);
        bytes.fill(pick(256), DATA, DATA + count);
        const op = [k.PAGE_READ, k.PAGE_WRITE, k.LEGACY_WRITE, k.LEGACY_READ][pick(4)];
        transfer(file, op, count);
        check(file);
    }
    for (const flags of [0, 0x40000000, 0x60000000])
    {
        const h = open(BOTH, 3, flags);
        const code = flags === 0x60000000 ? k.IO_PENDING : 0;
        seek(h, 16);
        assert.equal(transfer(h, k.READ_AT, 71, PAGE - 4), code);
        assert.equal(transfer(h, k.WRITE_AT, 63, 2 * PAGE - 33), code);
        assert.equal(transfer(h, k.READ_AT, 1, size + 17), code);
        close(h);
    }
    check(file);

    const mapping = section(file, 4, size + 7);
    api.inspect(file);
    if (interrupted)
    {
        const make = words(k.MAP_VIEW, { id: mapping.rust, flags: 2, at: ONE,
            size: 65536, pages: 4 });
        loan(1, PAGE, 0);
        refusal(make, k.NEED_PAGE, [FILL, 64, PAGE, 0, PAGE, 0]);
        loan(1, PAGE);
    }
    map(mapping, 2, ONE);
    map(mapping, 2, TWO);
    map(mapping, 4, THREE, PAGE + 3);
    map(mapping, 1, COPY);
    assert.equal(map(mapping, 4, ONE), k.INVALID_ADDRESS);
    assert.equal(open(BOTH, 2).rust, k.USER_MAPPED_FILE);
    seek(file, 1);
    assert.equal(truncate(file), k.USER_MAPPED_FILE);
    refusal(words(k.DIRTY_VIEW, { offset: base + THREE, length: 1 }), k.ACCESS_DENIED);
    assert.equal(call(k.REMOVE_FILE), k.ACCESS_DENIED);
    poke(COPY + 15, 0x4d);
    poke(ONE + 15, 0x29);
    poke(TWO + 22, 0x7c);
    poke(ONE + PAGE + 5, bytes[ONE + PAGE + 5] ^ 0x65);
    const first = base + ONE;
    if (interrupted)
    {
        const stop = words(k.UNMAP_VIEW, { offset: first, pages: 4 });
        loan(1, PAGE, PAGE, 0);
        refusal(stop, k.NEED_PAGE, [FILL, 64, PAGE, 0, PAGE, PAGE]);
        loan(1, PAGE, PAGE, 2);
        refusal(stop, k.DISK_FULL);
        loan(1, PAGE);
    }
    assert.equal(flush(ONE + 12, 12), 0);
    assert.equal(io(k.VIEW_INFO, { number: 0, offset: first }), 0);
    assert.equal(out[5], 1);
    assert.equal(bytes[TWO + 22], 0x7c);
    assert.equal(bytes[COPY + 15], 0x4d);
    check(file);
    seek(file, 0);
    transfer(file, k.PAGE_READ, size + 7);
    check(file);
    assert.equal(io(k.VIEW_INFO, { number: 0, offset: first + PAGE }), 0);
    assert.equal(out[5], 0);
    for (let step = 0; step < 32; step++)
    {
        const view = pick(2) ? ONE : TWO;
        const at = pick(size);
        poke(view + at, pick(256));
        switch (pick(4))
        {
            case 0:
                flush(view + at, pick(80));
                break;
            case 1:
                seek(file, at);
                transfer(file, k.PAGE_READ, pick(93));
                break;
            case 2:
                seek(file, at);
                bytes[DATA] = pick(256);
                transfer(file, k.PAGE_WRITE, 1);
                break;
            default:
                flush(view);
        }
        check(file);
    }
    flush(ONE);
    flush(TWO);
    check(file);
    assert.equal(unmap(ONE + 4), k.INVALID_ADDRESS);
    assert.equal(flush(ONE - 1), k.INVALID_PARAMETER);
    unmap(TWO);
    unmap(COPY);
    unmap(THREE);
    close(mapping, true);
    close(file);
    assert.equal(call(k.IS_OPEN), 1);
    assert.equal(open(0x80000000, 3, 0, 1).rust, k.SHARING_VIOLATION);
    poke(ONE + 7, 0x81);
    unmap(ONE);
    assert.equal(call(k.IS_OPEN), 0);
    assert.equal(unmap(ONE), k.INVALID_ADDRESS);
    const again = open();
    check(again);
    close(again);
    const pending = open(BOTH, 3, 0x04000000);
    const held = section(pending, 4);
    close(pending);
    map(held, 2, TWO, PAGE);
    close(held, true);
    assert.equal(call(k.IS_OPEN), 1);
    poke(TWO + 55, bytes[TWO + 55] ^ 0x71);
    if (interrupted)
    {
        const stop = words(k.UNMAP_VIEW, { offset: base + TWO, pages: 4 });
        loan(0, 0, 0);
        refusal(stop, k.NEED_PAGE, [FILL, 64, 0, 0, PAGE, 0]);
        loan(0, 0, PAGE, 0);
        refusal(stop, k.NEED_PAGE, [FILL, 64, 0, 0, PAGE, PAGE]);
        loan(0, 0);
    }
    unmap(TWO);
    assert.equal(call(k.IS_OPEN), 0);
    // Unmap releases its node directly. CloseHandle owns the pending-name walk.
    assert.equal(open().rust, k.ACCESS_DENIED);
}

/** @param {Trial} trial @param {Oracle} api */
function sparse(trial, api){
    const { k, bytes, words, loan, refusal, io, out, base, call } = trial;
    const { open, close, seek, transfer, check, truncate, map, section, poke, unmap } = api;
    const h = open(BOTH, 1);
    const id = h.rust;
    const where = FOUR + 65536;
    loan(0, where);
    loan(1, where + PAGE);
    seek(h, where + PAGE - 3);
    bytes.set([18, 19, 20, 21, 22, 23], DATA);
    refusal(words(k.PAGE_WRITE, { id, size: 6, at: DATA, pages: 1 }), k.NEED_PAGE,
        [FILL, 64, 65536 + PAGE, 1, 0, 3]);
    transfer(h, k.PAGE_WRITE, 6, 0, 2);
    check(h, where, 2);
    seek(h, FOUR - 9);
    transfer(h, k.PAGE_READ, 24, 0, 0);
    assert.deepEqual(bytes.subarray(DATA, DATA + 24), new Uint8Array(24));
    seek(h, where + PAGE - 8);
    transfer(h, k.PAGE_READ, 32, 0, 2);
    const s = section(h, 4);
    assert.equal(map(s, 2, ONE, 0, where, 2), 0);
    poke(ONE + PAGE + 2, 0x7f);
    assert.equal(io(k.VIEW_INFO, { number: 0, offset: base + ONE + PAGE }), 0);
    assert.deepEqual([...out], [64, PAGE + 3, 65536, 1, 4, 1]);
    close(s, true);
    assert.equal(unmap(ONE, 2), 0);
    check(h, where, 2);
    seek(h, where + PAGE - 1);
    truncate(h);
    seek(h, where + PAGE + 5);
    truncate(h);
    seek(h, where + PAGE - 4);
    transfer(h, k.PAGE_READ, 9, 0, 1);
    check(h, where, 2);
    seek(h, 0);
    truncate(h);
    assert.equal(io(k.PAGE_INFO, { offset: where }), 0);
    assert.deepEqual([...out.subarray(0, 2)], [0, 0]);
    // Both the low offset word and a page-file piece end in this transfer.
    loan(0, FOUR - PAGE);
    loan(1, FOUR);
    seek(h, FOUR - 3);
    const crossing = Uint8Array.of(0xf1, 0xe2, 0xd3, 0xc4, 0xb5, 0xa6);
    bytes.set(crossing, DATA);
    refusal(words(k.PAGE_WRITE, { id, size: 6, at: DATA, pages: 1 }), k.NEED_PAGE,
        [FILL, 64, 0, 1, 0, 3]);
    transfer(h, k.PAGE_WRITE, 6, 0, 2);
    // The destination crosses a 64 KiB boundary after five bytes (4 GiB on wasm64).
    // The file crosses 4 GiB after nine. Also guard the unused tail past EOF.
    const stored = new Uint8Array(12);
    stored.set(crossing, 6);
    for (const count of [4, 5, 6, 8, 9, 10, 32])
    {
        seek(h, FOUR - 9);
        const destination = bytes.subarray(DATA - 1, DATA + 33);
        destination.fill(0x5a);
        const expected = destination.slice();
        expected.set(stored.subarray(0, count), 1);
        assert.equal(transfer(h, k.PAGE_READ, count, 0, count <= 9 ? 1 : 2), 0);
        assert.deepEqual(destination, expected);
    }
    check(h, FOUR - PAGE, 2);
    close(h);
    assert.equal(call(k.IS_OPEN), 0);
}

/** @param {Trial} trial @param {Oracle} api */
function unchanged(trial, api){
    const { k, bytes, tree, base, io, out, page, words, refusal, loan } = trial;
    const { open, transfer, section, map, poke, flush, unmap, check, close, disk } = api;
    const h = open(BOTH, 1);
    const original = Uint8Array.of(11, 12, 13, 14, 15, 16, 17);
    bytes.set(original, DATA);
    transfer(h, k.PAGE_WRITE, 7, 0, 1);
    assert.equal(io(k.PAGE_INFO), 0);
    const revision = out[1];
    assert.ok(revision > 0);
    assert.equal(io(k.PAGE_SAVED, { flags: revision }), 0);
    const s = section(h, 4);
    const first = base + ONE;
    loan(0, 0, 7, 2, 7);
    disk.full = true;
    assert.equal(map(s, 2, ONE, 7, 0, 1), 0);
    poke(ONE + 6, 42);
    const partial = words(k.FLUSH_VIEW, { offset: first, length: 4, pages: 1 });
    const whole = words(k.UNMAP_VIEW, { offset: first, pages: 1 });
    out.fill(FILL);
    const before = tree.slice();
    const spans = bytes.slice();
    assert.equal(flush(ONE, 4, 1), 0);
    assert.equal(disk.attempts, 0);
    assert.deepEqual(tree, before);
    assert.deepEqual(bytes, spans);
    assert.equal(io(k.VIEW_INFO, { number: 0, offset: first }), 0);
    assert.equal(out[5], 1);
    loan(0, 0, 3, 2, 7);
    refusal(partial, k.NEED_PAGE, [FILL, 64, 0, 0, 4, 0]);
    loan(0, 0, 4, 0, 4);
    assert.equal(flush(ONE, 4, 1), 0);
    // A changed prefix needs the stored suffix too. Recompute on retry.
    poke(ONE + 2, 43);
    refusal(partial, k.NEED_PAGE, [FILL, 64, 0, 0, 7, 7]);
    poke(ONE + 2, original[2]);
    assert.equal(flush(ONE, 4, 1), 0);
    assert.equal(disk.attempts, 0);
    refusal(whole, k.NEED_PAGE, [FILL, 64, 0, 0, 7, 0]);
    loan(0, 0, 7, 0, 7);
    refusal(whole, k.NEED_PAGE, [FILL, 64, 0, 0, 7, 7]);
    loan(0, 0, 7, 2, 7);
    refusal(words(k.FLUSH_VIEW, { offset: first + 6, length: 1, pages: 1 }), k.DISK_FULL);
    assert.equal(flush(ONE + 6, 1, 1), k.DISK_FULL);
    assert.equal(disk.attempts, 1);
    assert.deepEqual(tree, before);
    assert.deepEqual(bytes, spans);
    refusal(whole, k.DISK_FULL);
    assert.equal(unmap(ONE, 1), k.DISK_FULL);
    assert.equal(disk.attempts, 2);
    assert.deepEqual(tree, before);
    assert.deepEqual(bytes, spans);
    check(h, 0, 1);

    // Retry the same unmap after a fresh store reverted the differing byte.
    poke(ONE + 6, original[6]);
    assert.equal(unmap(ONE, 1), 0);
    assert.equal(disk.attempts, 2);
    assert.deepEqual(page(0, 7), original);
    assert.equal(io(k.PAGE_INFO), 0);
    assert.deepEqual([...out.subarray(0, 2)], [7, 0]);
    refusal(words(k.VIEW_INFO, { number: 0, offset: first }), k.INVALID_PARAMETER);

    // The short first writer agrees. A later one still has a change past it.
    assert.equal(map(s, 2, ONE, 3, 0, 1), 0);
    assert.equal(map(s, 2, TWO, 7, 0, 1), 0);
    poke(ONE + 1, original[1]);
    poke(TWO + 5, 65);
    const settle = words(k.SETTLE_VIEWS, { length: 7, pages: 1 });
    const read = words(k.READ_AT, { id: h.rust, at: DATA, size: 7, pages: 1 });
    loan(0, 0, 3, 2, 3);
    assert.equal(flush(ONE, 2, 1), 0);
    refusal(settle, k.NEED_PAGE, [FILL, 64, 0, 0, 7, 0]);
    refusal(read, k.NEED_PAGE, [FILL, 64, 0, 0, 7, 0]);
    loan(0, 0, 7, 2, 7);
    refusal(settle, k.DISK_FULL);
    refusal(read, k.DISK_FULL, [0]);
    loan(0, 0, 7, 0, 7);
    refusal(read, k.NEED_PAGE, [FILL, 64, 0, 0, 7, 7]);
    for (const at of [ONE, TWO])
    {
        assert.equal(io(k.VIEW_INFO, { number: 0, offset: base + at }), 0);
        assert.equal(out[5], 1);
    }
    // The keeper can move a page between tries and reuse its old address.
    page(1, 7).set(original);
    trial.loans.set(pair(base + place(1)), 2);
    page(0, 7).fill(0xff);
    poke(TWO + 5, original[5]);
    assert.equal(transfer(h, k.READ_AT, 7, 0, 1), 0);
    assert.deepEqual(bytes.subarray(DATA, DATA + 7), original);
    assert.deepEqual(page(0, 7), new Uint8Array(7).fill(0xff));
    assert.deepEqual(page(1, 7), original);
    assert.equal(disk.attempts, 2);
    for (const at of [ONE, TWO])
    {
        assert.equal(io(k.VIEW_INFO, { number: 0, offset: base + at }), 0);
        assert.equal(out[5], 0);
    }
    assert.equal(io(k.PAGE_INFO), 0);
    assert.deepEqual([...out.subarray(0, 2)], [7, 0]);
    disk.full = false;
    page(0, 7).set(original);
    loan(0, 0, 7, 1, 7);
    poke(ONE + 1, 71);
    poke(TWO + 1, 72);
    poke(TWO + 5, 73);
    assert.equal(transfer(h, k.READ_AT, 7, 0, 1), 0);
    assert.deepEqual([...page(0, 7)], [11, 71, 13, 14, 15, 73, 17]);
    assert.equal(io(k.PAGE_INFO), 0);
    assert.deepEqual([...out.subarray(0, 2)], [7, revision + 1]);
    check(h, 0, 1);
    unmap(ONE, 1);
    unmap(TWO, 1);
    close(s, true);
    close(h);
}

/** @param {Trial} trial */
function fullIndex(trial){
    const { k, bytes, base, io, out, words, refusal, loan, loans, call, owner } = trial;
    assert.equal(call(k.INDEX_FILE, 0, pair(NOW), pair(7)), 1);
    const id = call(k.OPEN_FILE, BOTH, pair(NOW), [3, 7]);
    assert.ok(id > 0);
    assert.equal(call(k.HANDLE_ID, id), 64);
    const mapping = io(k.CREATE_MAPPING, { id, flags: 4 });
    assert.ok(mapping > 0);
    const offset = base + ONE;
    loan(0, 0, 7, 0, 7);
    assert.equal(io(k.MAP_VIEW, { id: mapping, at: ONE, size: 7, flags: 2, pages: 1 }), 0);
    const capacity = owner.handles * 16;
    const extra = TABLE + loans.byteLength;
    assert.ok(extra + capacity < place(7));
    bytes[DATA] = 93;
    for (let i = 1; i <= capacity; i++)
    {
        loan(0, i * PAGE, 0, 1, 1);
        loans.set(pair(base + extra + i), 2);
        assert.equal(io(k.WRITE_AT, { id, offset: i * PAGE, at: DATA, size: 1, pages: 1 }), 0);
    }
    loan(0, 0, 7, 1, 7);
    bytes[ONE + 6] ^= 1;
    assert.equal(io(k.DIRTY_VIEW, { offset, length: 7 }), 0);
    refusal(words(k.FLUSH_VIEW, { offset, pages: 1 }), k.NO_ROOM);
    assert.equal(io(k.FLUSH_VIEW, { offset, length: 4, pages: 1 }), 0);
    assert.equal(io(k.VIEW_INFO, { number: 0, offset }), 0);
    assert.equal(out[5], 1);
    bytes[ONE + 6] ^= 1;
    assert.equal(io(k.DIRTY_VIEW, { offset, length: 7 }), 0);
    loan(0, 0, 7, 0, 7);
    assert.equal(io(k.UNMAP_VIEW, { offset, pages: 1 }), 0);
    assert.equal(io(k.PAGE_INFO), 0);
    assert.deepEqual([...out.subarray(0, 2)], [7, 0]);
    assert.equal(io(k.CLOSE_MAPPING, { id: mapping }), 0);
    assert.equal(call(k.CLOSE_FILE, id), 0);
}

/** @param {Trial} trial */
function guards(trial){
    const { k, base, bytes, words, loan, loans, refusal, io, left, right, owner,
        call, out } = trial;
    assert.equal(call(k.INDEX_FILE, 0, pair(NOW), pair(2 * PAGE + 15)), 1);
    const id = call(k.OPEN_FILE, BOTH, pair(NOW), [3, 7]);
    assert.ok(id > 0);
    assert.equal(call(k.HANDLE_ID, id), 64);
    const args = words(k.PAGE_READ, { id, size: PAGE + 11, at: DATA, pages: 2 });
    const header = new Uint32Array(bytes.buffer, owner.place.word * 4, 1);
    assert.equal(header[0], k.TREE_VERSION);
    header[0]--;
    refusal(args, k.BAD_LAYOUT);
    header[0]++;
    /** @param {number} index @param {number[]} values @param {number} [code] */
    function invalid(index, values, code = k.BAD_RANGE){
        const changed = args.slice();
        changed.splice(index, values.length, ...values);
        refusal(changed, code);
    }
    const stale = args.slice();
    stale[1] += 4096;
    refusal(stale, k.INVALID_HANDLE, [0]);
    invalid(2, [65], k.BAD_LAYOUT);
    invalid(9, [FOUR]);
    invalid(9, [0xffffffff, 0xffffffff]);
    invalid(11, [FOUR - 1]);
    invalid(12, [PAGE + 12]);
    invalid(16, [3]);
    invalid(19, [k.IO_WORDS - 1]);
    invalid(20, [k.IO_WORDS + 1]);
    invalid(13, pair(loans.byteOffset + 1));
    invalid(17, pair(base + DATA + 1));
    invalid(9, pair(base + place(1) - 1));
    invalid(13, pair(base + DATA + 1));
    for (const at of [4 * owner.place.word, left.local * 4, right.local * 4,
        bytes.buffer.byteLength - 1])
    {
        for (const index of [9, 13, 17])
        {
            invalid(index, pair(at));
        }
    }
    for (const at of [base + DATA, out.byteOffset, base + place(0) + 1, loans.byteOffset,
        4 * owner.place.word, left.local * 4, right.local * 4, bytes.buffer.byteLength - 1])
    {
        loans.set(pair(at), k.LOAN_WORDS + 2);
        refusal(args, k.BAD_RANGE);
    }
    loan(1, 0);
    refusal(args, k.BAD_RANGE);
    loan(1, PAGE, PAGE + 1);
    refusal(args, k.BAD_RANGE);
    loan(1, PAGE, 11, 0, 10);
    refusal(args, k.BAD_RANGE);
    loan(1, PAGE, 10, 0, 11);
    refusal(args, k.NEED_PAGE, [FILL, 64, PAGE, 0, 11, 0]);
    loan(1, PAGE, 11, 0, 11);
    trial.page(0).fill(81);
    trial.page(1, 11).fill(42);
    assert.equal(trial.send(args), 0);
    assert.equal(bytes[DATA + PAGE - 1], 81);
    assert.equal(bytes[DATA + PAGE + 10], 42);
    assert.equal(bytes[DATA + PAGE + 11], 0xcd);
    const mapping = io(k.CREATE_MAPPING, { id, flags: 4 });
    assert.ok(mapping > 0);
    const make = words(k.MAP_VIEW, { id: mapping, at: ONE, size: PAGE,
        length: PAGE, flags: 2, pages: 1 });
    assert.equal(trial.send(make), 0);
    invalid(9, pair(base + ONE));
    invalid(17, pair(base + ONE));
    loans.set(pair(base + ONE), 2);
    refusal(args, k.BAD_RANGE);
    loan(0, 0);
    assert.equal(call(k.SEEK, id), 0);
    const flat = [id, 0, 0, 64, 0, ...pair(base + DATA), 5, 5,
        ...pair(base + place(0)), PAGE, PAGE, ...pair(out.byteOffset), 1, 1];
    bytes.fill(0x33, DATA, DATA + 5);
    assert.equal(left.call(k.WRITE_FILE, ...flat), 0);
    assert.deepEqual(bytes.subarray(ONE, ONE + 5), bytes.subarray(DATA, DATA + 5));
    bytes[ONE + 4] = 0x91;
    assert.equal(io(k.DIRTY_VIEW, { offset: base + ONE + 4, length: 1 }), 0);
    assert.equal(call(k.SEEK, id), 0);
    assert.equal(right.call(k.READ_FILE, ...flat), 0);
    assert.equal(bytes[DATA + 4], 0x91);
    assert.equal(trial.page(0)[4], 0x91);
    bytes[ONE + 58] = 0xaa;
    assert.equal(io(k.DIRTY_VIEW, { offset: base + ONE + 58, length: 1 }), 0);
    assert.equal(io(k.SETTLE_VIEWS, { pages: 1 }), 0);
    assert.equal(trial.page(0)[58], 0xaa);
    const duplicate = call(k.DUPLICATE, id, [0, 0], [0, 2]);
    assert.ok(duplicate > 0);
    assert.equal(io(k.PAGE_READ, { id: duplicate, at: DATA, size: 11, pages: 1 }), 0);
    assert.equal(call(k.POSITION, id), 0);
    assert.deepEqual([...out.subarray(0, 2)], [16, 0]);
    assert.equal(call(k.CLOSE_FILE, duplicate), 0);
    assert.equal(io(k.CLOSE_MAPPING, { id: mapping }), 0);
    refusal(make, k.INVALID_HANDLE);
    assert.equal(call(k.CLOSE_FILE, id), 0);
    left.dispose();
    right.dispose();
    assert.throws(()=>owner.dispose(), /still in use/);
    const next = openFileTree(trial.run, owner.place);
    const unmap = words(k.UNMAP_VIEW, { offset: base + ONE, pages: 1 });
    assert.equal(left.io(...unmap), k.BAD_LAYOUT);
    assert.equal(next.io(...unmap), 0);
    assert.equal(next.io(...unmap), k.INVALID_ADDRESS);
    next.dispose();
}

test('the paging gate uses the current single source with only the shared memory imports', ()=>{
    assert.equal(sourceDigest(PARTS.files), SOURCE_SHA256);
    for (const body of [FILES_32, FILES_64])
    {
        const module = new WebAssembly.Module(body);
        assert.deepEqual(WebAssembly.Module.imports(module).map(entry=>entry.name),
            ['memory', '__memory_base', '__table_base']);
    }
});

for (const width of /** @type {const} */ ([4, 8]))
{
    const bits = width * 8;
    test('paged loans, retained addresses and attachment lifetime, wasm' + bits, async t=>{
        const trial = await setup(width);
        let complete = false;
        t.after(()=>trial.close(complete));
        guards(trial);
        complete = true;
    });
    test('unchanged views need no page index space, wasm' + bits, async t=>{
        const trial = await setup(width);
        let complete = false;
        t.after(()=>trial.close(complete));
        fullIndex(trial);
        complete = true;
    });
    test('dirty views compare before requesting write access, wasm' + bits, async t=>{
        const trial = await setup(width);
        let complete = false;
        t.after(()=>trial.close(complete));
        const api = await oracle(trial, width);
        t.after(()=>api.dispose());
        unchanged(trial, api);
        complete = true;
    });
    test('sparse writes and windows above 4 GiB, wasm' + bits, async t=>{
        const trial = await setup(width);
        let complete = false;
        t.after(()=>trial.close(complete));
        const api = await oracle(trial, width);
        t.after(()=>api.dispose());
        sparse(trial, api);
        complete = true;
    });
    for (const seed of [0xe412c3, 0x9835a607])
    {
        test('paged I/O and views against kernel32, wasm' + bits + ', seed ' + seed, async()=>{
            /** @param {boolean} interrupted */
            async function execute(interrupted){
                const trial = await setup(width);
                const api = await oracle(trial, width);
                let complete = false;
                try
                {
                    program(trial, api, seed, interrupted);
                    complete = true;
                    return [trial.tree.slice(), trial.bytes.slice()];
                }
                finally
                {
                    await api.dispose();
                    trial.close(complete);
                }
            }
            assert.deepEqual(await execute(true), await execute(false));
        });
    }
}
