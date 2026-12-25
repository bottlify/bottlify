/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { trackedRun } from '../../../system/byte-range.fixture.js';
import { NoRoom } from '@bottlify/cellar';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { COMPRESSION, readCabinet } from './cabinet.js';
import { buildCabinet } from './cabinet.fixture.js';
import { FDIERROR, FDINT, createCabinetFunctions } from './functions.js';
import { windowsVersion } from '../kernel32/versions.js';
import { guestOver, splitGuestOver } from '../common/guest.fixture.js';
import { FDINOTIFICATION } from './structs.js';
import { argBytesOf } from '../../../system/signature.js';
import { liesIn } from '../../../system/buffer-now.js';

/** @param {number} length @param {number} seed */
const pattern = (length, seed)=>Uint8Array.from({ length }, (_, at)=>(at * 13 + seed) % 247);

const CAB = 'C:\\dir\\data.cab';
const ENTRIES = { alloc: 0x1000, free: 0x1004, open: 0x1008, read: 0x100c, write: 0x1010,
    close: 0x1014, seek: 0x1018, notify: 0x101c };

/**
 * FDINOTIFICATION's fields as fdi.h lays them out at each width, written here
 * from the header, apart from the code's own declaration: what a program reads.
 */
const NOTIFICATION = {
    4: { cb: 0, psz1: 4, psz2: 8, psz3: 12, pv: 16, hf: 20, attribs: 28, setID: 30, iCabinet: 32,
        iFolder: 34 },
    8: { cb: 0, psz1: 8, psz2: 16, psz3: 24, pv: 32, hf: 40, attribs: 52, setID: 54, iCabinet: 56,
        iFolder: 58 },
};

/**
 * The guest: a block of memory, and the callbacks a program hands FDI, each
 * a function here reached by its address. The cabinet is a file the program
 * "opens" by name; what it is told to write is collected by handle.
 *
 * @param {Uint8Array} cabinet
 * @param {(kind: number, fields: Record<string, any>) => number} [onNotify]
 * @param {4 | 8} [pointerSize] @param {number[]} [frames]
 */
function setup(cabinet, onNotify, pointerSize = 4, frames){
    const memory = new Uint8Array(Math.max(0x40000, cabinet.length + 0x20000));
    const guest = frames ? splitGuestOver(memory, pointerSize, frames)
        : guestOver(memory, pointerSize);
    const place = NOTIFICATION[pointerSize];
    let top = 0x2000;
    /** @type {Map<number, Uint8Array[]>} */
    const written = new Map();
    /** @type {Map<number, number>} */
    const positions = new Map();
    /** @type {[number, Record<string, any>][]} */
    const notifications = [];
    let nextHandle = 7;
    const view = new DataView(memory.buffer);
    /** @param {number} at */
    const text = at=>{
        let end = at;
        while (memory[end] !== 0)
        {
            end++;
        }
        return String.fromCharCode(...memory.subarray(at, end));
    };
    /** @type {number[]} */
    const calls = [];
    /** @type {number[]} */
    const reads = [];
    /** @type {number[]} */
    const ends = [];
    const live = new Set();
    /** @type {import('./functions.js').CabinetHost} */
    const host = {
        guest,
        allocate: (/** @type {number} */ bytes)=>{
            const at = top;
            top += (bytes + 15) & ~15;
            live.add(at);
            return at;
        },
        free: (/** @type {number} */ at)=>void live.delete(at),
        callerThread: ()=>({}),
        call: (/** @type {number} */ entry, /** @type {number[]} */ args)=>{
            calls.push(entry);
            switch (entry)
            {
                case ENTRIES.open:
                {
                    const name = text(args[0]);
                    if (name === CAB)
                    {
                        positions.set(1, 0);
                        return 1;
                    }
                    const handle = nextHandle++;
                    written.set(handle, []);
                    return handle;
                }
                case ENTRIES.seek:
                {
                    const [handle, distance, how] = args;
                    // SetFilePointer on a handle that is no file.
                    if (handle === 0xffffffff)
                    {
                        return 0xffffffff;
                    }
                    const at = how === 2 ? cabinet.length + (distance | 0)
                        : how === 1 ? (positions.get(handle) ?? 0) + (distance | 0) : distance;
                    positions.set(handle, at);
                    return at;
                }
                case ENTRIES.read:
                {
                    const [handle, buffer, length] = args;
                    const at = positions.get(handle) ?? 0;
                    reads.push(at);
                    const part = cabinet.subarray(at, at + Math.min(length, 79));
                    memory.set(part, buffer);
                    ends.push(at + part.length);
                    positions.set(handle, at + part.length);
                    return part.length;
                }
                case ENTRIES.write:
                {
                    const [handle, buffer, length] = args;
                    written.get(handle)?.push(memory.slice(buffer, buffer + length));
                    return length;
                }
                case ENTRIES.close:
                    return 0;
                case ENTRIES.notify:
                {
                    const [kind, address] = args;
                    /** @param {number} field */
                    const name = field=>(guest.ptr(address + field) === 0 ? ''
                        : text(guest.ptr(address + field)));
                    const fields = {
                        cb: guest.i32(address + place.cb),
                        psz1: name(place.psz1),
                        psz2: name(place.psz2),
                        psz3: name(place.psz3),
                        pv: guest.ptr(address + place.pv),
                        hf: guest.i32(address + place.hf),
                        attribs: guest.u16(address + place.attribs),
                        setId: guest.u16(address + place.setID),
                        iCabinet: guest.u16(address + place.iCabinet),
                        iFolder: guest.u16(address + place.iFolder),
                    };
                    notifications.push([kind, fields]);
                    if (onNotify)
                    {
                        return onNotify(kind, fields);
                    }
                    if (kind !== FDINT.COPY_FILE)
                    {
                        return 1;
                    }
                    const handle = nextHandle++;
                    written.set(handle, []);
                    return handle;
                }
                default:
                    return 0;
            }
        },
    };
    const fns = /** @type {Record<string, any>} */ (createCabinetFunctions(host));
    const erf = 0x100;
    const ctx = fns.FDICreate.handler([ENTRIES.alloc, ENTRIES.free, ENTRIES.open, ENTRIES.read,
        ENTRIES.write, ENTRIES.close, ENTRIES.seek, 1, erf]);
    memory.set([...CAB].map(character=>character.charCodeAt(0)), 0x200);
    memory.set([...'C:\\dir\\'].map(character=>character.charCodeAt(0)), 0x300);
    memory.set([...'data.cab'].map(character=>character.charCodeAt(0)), 0x340);
    return { fns, ctx, memory, view, written, notifications, erf, guest, calls, reads,
        host, live, ends };
}

const sample = ()=>{
    const first = pattern(32768, 1);
    const second = pattern(2000, 2);
    return buildCabinet({
        folders: [{ compression: COMPRESSION.MSZIP, blocks: [
            { packed: Uint8Array.from([0x43, 0x4b, ...deflateRawSync(first)]), size: 32768 },
            { packed: Uint8Array.from([0x43, 0x4b, ...deflateRawSync(second,
                { dictionary: first })]), size: 2000 },
        ] }],
        files: [
            { name: 'a.bin', size: 30000, offset: 0, folder: 0 },
            { name: 'b.bin', size: 4768, offset: 30000, folder: 0 },
        ],
    });
};

test('FDICopy tells of each file, gives it the handle the program answered, and closes it',
    async()=>{
        const { fns, ctx, written, notifications, erf, view } = setup(sample());
        assert.notEqual(ctx, 0);
        assert.equal(view.getUint32(erf + 8, true), 0, 'no error recorded');
        assert.equal(await fns.FDICopy.handler([ctx, 0x340, 0x300, 0, ENTRIES.notify, 0, 0x77]), 1);
        assert.deepEqual(notifications.map(([kind, fields])=>[kind, fields.psz1]), [
            [FDINT.CABINET_INFO, ''], [FDINT.COPY_FILE, 'a.bin'], [FDINT.CLOSE_FILE_INFO, 'a.bin'],
            [FDINT.COPY_FILE, 'b.bin'], [FDINT.CLOSE_FILE_INFO, 'b.bin'],
        ], 'one file at a time, as the folder decodes');
        assert.equal(notifications[1][1].cb, 30000, 'the size');
        assert.equal(notifications[1][1].pv, 0x77, 'the program\'s own pointer comes back');
        const handles = [...written.keys()];
        const joined = (/** @type {number} */ handle)=>{
            const chunks = /** @type {Uint8Array[]} */ (written.get(handle));
            const out = new Uint8Array(chunks.reduce((sum, chunk)=>sum + chunk.length, 0));
            let at = 0;
            for (const chunk of chunks)
            {
                out.set(chunk, at);
                at += chunk.length;
            }
            return out;
        };
        const whole = new Uint8Array(34768);
        whole.set(pattern(32768, 1));
        whole.set(pattern(2000, 2), 32768);
        assert.deepEqual(joined(handles[0]), whole.subarray(0, 30000));
        assert.deepEqual(joined(handles[1]), whole.subarray(30000));
        assert.equal(notifications[2][1].hf, handles[0], 'the close names the handle it was given');
    });

test('a file answered with no handle is skipped, and -1 stops the copy', async()=>{
    let seen = 0;
    const skip = setup(sample(), kind=>{
        if (kind !== FDINT.COPY_FILE)
        {
            return 1;
        }
        return seen++ === 0 ? 0 : 99;
    });
    assert.equal(await skip.fns.FDICopy.handler(
        [skip.ctx, 0x340, 0x300, 0, ENTRIES.notify, 0, 0]), 1);
    assert.deepEqual([...skip.written.keys()], [], 'nothing was written for the first');
    const stop = setup(sample(), kind=>(kind === FDINT.COPY_FILE ? -1 : 1));
    assert.equal(await stop.fns.FDICopy.handler(
        [stop.ctx, 0x340, 0x300, 0, ENTRIES.notify, 0, 0]), 0);
    assert.equal(stop.view.getUint32(stop.erf, true), FDIERROR.USER_ABORT);
    assert.equal(stop.view.getUint32(stop.erf + 8, true), 1, 'fError set');
});

test('short callback reads fill guest memory once and split records use Cellar', async()=>{
    const run = await trackedRun();
    for (const split of [false, true])
    {
        const bytes = sample();
        const { guest, fns, ctx, reads, written, ends } = setup(bytes);
        guest.run = run;
        guest.view = ()=>assert.fail('joined a file');
        const snapshot = guest.snapshot;
        let copied = 0;
        guest.snapshot = (address, count, into)=>{
            assert.ok(split && into && liesIn(into, run.memory));
            copied += count;
            return snapshot(address, count, into);
        };
        if (split)
        {
            guest.contiguous = ()=>null;
        }
        assert.equal(await fns.FDICopy.handler([ctx, 0x340, 0x300, 0, ENTRIES.notify, 0, 0]), 1);
        assert.equal(reads.filter(at=>at === 0).length, 1);
        assert.ok(reads.includes(79));
        const folder = readCabinet(bytes).folders[0];
        assert.equal(copied, split ? bytes.length - folder.dataOffset - 8 * folder.blocks : 0);
        assert.deepEqual(reads, [0, ...ends.slice(0, -1)]);
        assert.equal(ends.at(-1), bytes.length);
        assert.deepEqual([...written.values()][0][0], pattern(30000, 1));
        assert.equal(run.count(), 0);
    }
    run.close();
});

test('FDICopy reuses its guest window across a large directory and stored block edges',
    async()=>{
        const data = pattern(8 * 32768 - 3, 10);
        const blocks = Array.from({ length: 8 }, (_, i)=>{
            const packed = data.subarray(i * 32768, (i + 1) * 32768);
            return { packed, size: packed.length };
        });
        for (const reserve of [undefined, pattern(65535, 91)])
        {
            const cab = buildCabinet({ folders: [{ compression: 0, blocks }], reserve,
                dataReserve: 3,
                files: [{ name: 'first', offset: 0, folder: 0, size: 41991 },
                    { name: 'next', offset: 41991, folder: 0, size: data.length - 41991 }] });
            const frames = Array.from({ length: 96 }, (_, i)=>(i + 1) * 4093);
            const { guest, fns, ctx, reads, written, ends, live } =
                setup(cab, undefined, 8, frames);
            const run = await trackedRun();
            guest.run = { ...run, place: ()=>assert.fail('never gather a stored block') };
            guest.view = guest.snapshot = ()=>assert.fail('never gather a guest window');
            const move = guest.copy;
            let moved = 0;
            guest.copy = (to, from, size)=>{
                moved += size;
                move(to, from, size);
            };
            const args = [ctx, 0x340, 0x300, 0, ENTRIES.notify, 0, 0];
            assert.equal(await fns.FDICopy.handler(args), 1);
            assert.deepEqual(reads, [0, ...ends.slice(0, -1)]);
            assert.equal(ends.at(-1), cab.length);
            let at = 0;
            for (const parts of written.values())
            {
                for (const bytes of parts)
                {
                    assert.deepEqual(bytes, data.subarray(at, at + bytes.length));
                    at += bytes.length;
                }
            }
            assert.equal(at, data.length);
            if (!reserve)
            {
                assert.equal(moved, data.length, 'only move the final output');
            }
            assert.equal(live.size, 0);
            run.close();
        }
    });

test('FDICopy verifies a stored payload and its reserve before any guest output', async()=>{
    const data = pattern(8195, 1);
    const cab = buildCabinet({
        folders: [{ compression: 0, blocks: [{ packed: data, size: data.length }] }],
        dataReserve: 3,
        files: [{ name: 'one', offset: 0, folder: 0, size: data.length }],
    });
    for (const offset of [readCabinet(cab).folders[0].dataOffset + 8, cab.length - 2])
    {
        cab[offset] ^= 128;
        const { guest, fns, ctx, calls, view, erf, live } = setup(cab);
        guest.contiguous = ()=>null;
        guest.snapshot = ()=>assert.fail('no checksum snapshot');
        assert.equal(await fns.FDICopy.handler([ctx, 0x340, 0x300, 0, ENTRIES.notify, 0, 0]), 0);
        assert.equal(view.getUint32(erf, true), FDIERROR.CORRUPT_CABINET);
        assert.ok(!calls.includes(ENTRIES.write));
        assert.equal(calls.at(-1), ENTRIES.close);
        assert.equal(live.size, 0);
        cab[offset] ^= 128;
    }
});

test('a next disk label and the directory have independent notification strings', async()=>{
    const cab = buildCabinet({ next: ['second.cab', 'Disk 2'], folders: [], files: [] });
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const { fns, ctx, notifications, live } = setup(cab, undefined, width);
        assert.equal(await fns.FDICopy.handler([ctx, 0x340, 0x300, 0, ENTRIES.notify, 0, 0]), 1);
        const [kind, { psz1, psz2, psz3 }] = notifications[0];
        assert.equal(kind, FDINT.CABINET_INFO);
        assert.deepEqual([psz1, psz2, psz3], ['second.cab', 'Disk 2', 'C:\\dir\\']);
        assert.equal(live.size, 0);
    }
});

test('FDICopy lends notification strings only until the asynchronous callback returns',
    async()=>{
        const { guest, fns, ctx, host, live } = setup(sample(), undefined, 8);
        const n = FDINOTIFICATION.at(8);
        const call = host.call;
        let last = 0;
        host.call = async(entry, args)=>{
            assert.ok(!live.has(last));
            if (entry === ENTRIES.notify)
            {
                const [kind, at] = args;
                last = at;
                assert.equal(live.size, 3, 'input, output and one notification');
                assert.equal(guest.ptr(at + n.psz1), at + n.SIZE);
                await Promise.resolve();
                assert.ok(live.has(at));
                if (kind === FDINT.CABINET_INFO)
                {
                    assert.equal(guest.cstr(guest.ptr(at + n.psz2)), '');
                    assert.equal(guest.cstr(guest.ptr(at + n.psz3)), 'C:\\dir\\');
                }
                else
                {
                    assert.match(guest.cstr(at + n.SIZE), /^[ab]\.bin$/);
                }
            }
            return call(entry, args);
        };
        assert.equal(await fns.FDICopy.handler([ctx, 0x340, 0x300, 0, ENTRIES.notify, 0, 0]), 1);
        assert.equal(live.size, 0);
    });

test('FDICopy cleans up the path and notification if a callback or allocation fails', async()=>{
    for (const fail of [ENTRIES.open, ENTRIES.seek, ENTRIES.notify])
    {
        const { fns, ctx, host, live, calls, view, erf } = setup(sample());
        const call = host.call;
        host.call = (entry, args)=>{
            if (entry === fail)
            {
                throw new NoRoom('callback', 16, 'nothing');
            }
            return call(entry, args);
        };
        assert.equal(await fns.FDICopy.handler([ctx, 0x340, 0x300, 0, ENTRIES.notify, 0, 0]), 0);
        assert.equal(view.getUint32(erf, true), FDIERROR.ALLOC_FAIL);
        assert.equal(live.size, 0);
        assert.equal(calls.includes(ENTRIES.close), fail !== ENTRIES.open);
    }
});

test('a refused split record closes the cabinet and reports allocation failure', async()=>{
    const run = await trackedRun();
    const { guest, fns, ctx, calls, view, erf } = setup(sample());
    guest.run = { ...run, place: size=>{ throw new NoRoom('input', size, 'nothing'); } };
    guest.contiguous = ()=>null;
    assert.equal(await fns.FDICopy.handler([ctx, 0x340, 0x300, 0, ENTRIES.notify, 0, 0]), 0);
    assert.equal(view.getUint32(erf, true), FDIERROR.ALLOC_FAIL);
    assert.equal(calls.at(-1), ENTRIES.close);
    assert.equal(run.count(), 0);
    run.close();
});

test('FDIIsCabinet returns no result on allocation failure without touching the old ERF',
    async()=>{
        const { fns, ctx, memory, erf, host, live, calls } = setup(sample());
        memory.fill(0xa5, erf, erf + 12);
        memory.fill(0xcc, 0x400, 0x420);
        const call = host.call;
        for (const fail of [ENTRIES.seek, ENTRIES.read])
        {
            host.call = (entry, args)=>{
                if (entry === fail)
                {
                    throw new NoRoom('probe', 4, 'nothing');
                }
                return call(entry, args);
            };
            assert.equal(await fns.FDIIsCabinet.handler([ctx, 1, 0x400]), 0);
            assert.ok(memory.subarray(erf, erf + 12).every(b=>b === 0xa5));
            assert.ok(memory.subarray(0x400, 0x420).every(b=>b === 0xcc));
            assert.equal(live.size, 0);
            assert.ok(!calls.includes(ENTRIES.close), 'the handle belongs to the caller');
        }
    });

test('FDIIsCabinet answers for a cabinet and says what is not one', async()=>{
    const { fns, ctx, view, erf } = setup(sample());
    assert.equal(await fns.FDIIsCabinet.handler([ctx, 1, 0x400]), 1);
    assert.equal(view.getUint16(0x404, true), 1, 'folders');
    assert.equal(view.getUint16(0x406, true), 2, 'files');
    const bad = setup(new Uint8Array(100));
    assert.equal(await bad.fns.FDIIsCabinet.handler([bad.ctx, 1, 0x400]), 0);
    assert.equal(bad.view.getUint32(bad.erf + 8, true), 0, 'the ERF is left alone');
    // Wine's fdi test: a handle of -1, whose seek fails, is no cabinet either.
    assert.equal(await fns.FDIIsCabinet.handler([ctx, 0xffffffff, 0x400]), 0);
    void erf;
});

test('the entry points are C calling convention and a context is destroyed once', ()=>{
    const { fns, ctx } = setup(sample());
    for (const name of ['FDICreate', 'FDIIsCabinet', 'FDICopy', 'FDIDestroy'])
    {
        assert.equal(fns[name].convention, 'cdecl', name);
    }
    assert.deepEqual([argBytesOf(fns.FDICreate), argBytesOf(fns.FDICopy),
        argBytesOf(fns.FDIIsCabinet),
        argBytesOf(fns.FDIDestroy)], [36, 28, 12, 4]);
    assert.equal(fns.FDIDestroy.handler([ctx]), 1);
    assert.equal(fns.FDIDestroy.handler([ctx]), 0);
    assert.equal(fns.FDICreate.handler([0, 0, 0, 0, 0, 0, 0, 1, 0]), 0, 'no callbacks, no context');
});

test('DllGetVersion answers the machine\'s own build on the NT platform, in either structure', ()=>{
    const memory = new Uint8Array(0x100);
    const view = new DataView(memory.buffer);
    const fns = createCabinetFunctions(/** @type {any} */ ({
        guest: guestOver(memory),
        windows: windowsVersion('win7'),
    }));
    view.setUint32(0x10, 20, true);
    assert.equal(fns.DllGetVersion.handler([0x10]), 0);
    assert.deepEqual([4, 8, 12, 16].map(at=>view.getUint32(0x10 + at, true)), [6, 1, 7601, 2],
        'DLLVERSIONINFO: 6.1.7601, NT');
    view.setUint32(0x40, 32, true);
    assert.equal(fns.DllGetVersion.handler([0x40]), 0);
    assert.equal(view.getBigUint64(0x40 + 24, true), (6n << 48n) | (1n << 32n) | (7601n << 16n),
        'DLLVERSIONINFO2: the same as one 64-bit number');
    view.setUint32(0x80, 12, true);
    assert.equal(fns.DllGetVersion.handler([0x80]), 0x80070057 | 0, 'another size refused');
    assert.equal(fns.DllGetVersion.handler([0]), 0x80070057 | 0, 'no structure refused');
});

test('each notification is laid out as fdi.h has it, at either width: its set and number in place',
    async()=>{
        // CABINET_INFO wrote setID and iCabinet at 28 and 30, attribs' and
        // setID's places: a program read the cabinet's number as its set.
        for (const pointerSize of /** @type {const} */ ([4, 8]))
        {
            const cabinet = sample();
            new DataView(cabinet.buffer).setUint16(32, 0x1234, true);
            new DataView(cabinet.buffer).setUint16(34, 3, true);
            const { fns, ctx, notifications } = setup(cabinet, undefined, pointerSize);
            assert.equal(await fns.FDICopy.handler([ctx, 0x340, 0x300, 0, ENTRIES.notify, 0,
                0x77]), 1);
            const [info, copy, close] = notifications.map(([, fields])=>fields);
            assert.deepEqual([info.setId, info.iCabinet, info.psz3, info.pv],
                [0x1234, 3, 'C:\\dir\\', 0x77], `${pointerSize}: CABINET_INFO`);
            assert.deepEqual([copy.cb, copy.psz1, copy.setId, copy.iCabinet, copy.pv],
                [30000, 'a.bin', 0x1234, 3, 0x77], `${pointerSize}: COPY_FILE`);
            assert.deepEqual([close.psz1, close.hf, close.pv], ['a.bin', 7, 0x77],
                `${pointerSize}: CLOSE_FILE_INFO`);
        }
    });
