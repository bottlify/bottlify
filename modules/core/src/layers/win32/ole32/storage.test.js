/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { formatGuid, parseGuid } from '../../../system/guid.js';
import { createComRegistry } from './objects.js';
import { createGlobalMemory } from '../kernel32/moveable.js';
import { callLong } from '../../bridge/internal/long-machine.fixture.js';
import { parseCompoundFile, serializeCompoundFile, createRoot } from './cfb.js';
import {
    IID_IENUMSTATSTG, IID_ISEQUENTIALSTREAM, IID_ISTORAGE, IID_ISTREAM, STGM,
    createStorageFunctions,
} from './storage.js';
import { argBytesOf } from '../../../system/signature.js';
import { readIntoBy } from '../kernel32/vfs.js';

const S_OK = 0;
const S_FALSE = 1;
const E_INVALIDARG = 0x80070057 | 0;
const REGDB_E_CLASSNOTREG = 0x80040154 | 0;
const STG_E_INVALIDFUNCTION = 0x80030001 | 0;
const STG_E_FILENOTFOUND = 0x80030002 | 0;
const STG_E_ACCESSDENIED = 0x80030005 | 0;
const STG_E_READFAULT = 0x8003001e | 0;
const STG_E_FILEALREADYEXISTS = 0x80030050 | 0;
const STG_E_INVALIDNAME = 0x800300fc | 0;
const STG_E_INVALIDFLAG = 0x800300ff | 0;

const STGM_SHARE_DENY_NONE = 0x40;
const STGM_CONVERT = 0x20000;
const STATFLAG_NONAME = 1;
const STGTY_STORAGE = 1;
const STGTY_STREAM = 2;
const STGMOVE_COPY = 1;

const CREATE_MODE = STGM.READWRITE | STGM.SHARE_EXCLUSIVE | STGM.CREATE;
const RW = STGM.READWRITE | STGM.SHARE_EXCLUSIVE;
const RO = STGM.READ | STGM.SHARE_EXCLUSIVE;

const CLSID_A = '{12345678-9ABC-DEF0-1234-56789ABCDEF0}';
const PATH = 'C:\\App\\object.stg';

/** Guest addresses the fixtures use. */
const NAME = 0x1000;
const NAME2 = 0x1200;
const OUT = 0x1400;
const OUT2 = 0x1410;
const OUT3 = 0x1420;
const BUFFER = 0x2000;
const STAT = 0x3000;
const GUID_AT = 0x3100;
const COUNT = 0x3200;
const COUNT2 = 0x3210;
/** Where the fake guest's own object lives: its vtable, then the object. */
const GUEST_VTABLE = 0x4000;
const GUEST_OBJECT = 0x4100;

function fakeHeap(base = 0x8000){
    /** @type {Map<number, { size: number, capacity: number }>} */
    const live = new Map();
    let next = base;
    return {
        live,
        /** @param {number} bytes */
        allocate(bytes){
            const address = next;
            const capacity = Math.max(8, bytes);
            next += capacity + 16;
            live.set(address, { size: bytes, capacity });
            return address;
        },
        /** @param {number} address */
        free: address=>live.delete(address),
        /** @param {number} address */
        block: address=>live.get(address) ?? null,
        /** @param {number} address @param {number} bytes */
        resize(address, bytes){
            const block = live.get(address);
            if (!block || bytes > block.capacity)
            {
                return false;
            }
            block.size = bytes;
            return true;
        },
    };
}

/** A volume of whole files, which is all a docfile asks of one. */
function fakeFiles(){
    /** @type {Map<string, Uint8Array>} */
    const files = new Map();
    return {
        files,
        /** @param {string} path */
        stat: path=>{
            const bytes = files.get(path.toUpperCase());
            return bytes ? { exists: true, isDirectory: false, size: bytes.length } : null;
        },
        /** @param {string} path @param {{ create?: boolean, truncate?: boolean }} mode */
        open(path, mode){
            const key = path.toUpperCase();
            if (!files.has(key) && !mode.create)
            {
                return null;
            }
            if (mode.truncate || !files.has(key))
            {
                files.set(key, new Uint8Array(0));
            }
            return { key };
        },
        /** @param {{ key: string }} node @param {number} offset @param {number} length */
        read: (node, offset, length)=>{
            const bytes = /** @type {Uint8Array} */ (files.get(node.key));
            return bytes.slice(offset, offset + length);
        },
        /** @param {{ key: string }} node @param {number} offset @param {number} length */
        readInto: readIntoBy((node, offset, length)=>
            /** @type {Uint8Array} */ (files.get(node.key)).slice(offset, offset + length)),
        /** @param {{ key: string }} node @param {number} offset @param {Uint8Array} bytes */
        write(node, offset, bytes){
            const existing = /** @type {Uint8Array} */ (files.get(node.key));
            const grown = new Uint8Array(Math.max(existing.length, offset + bytes.length));
            grown.set(existing);
            grown.set(bytes, offset);
            files.set(node.key, grown);
            return bytes.length;
        },
        /** @param {{ key: string }} node @param {number} size */
        truncate: (node, size)=>void files.set(node.key,
            /** @type {Uint8Array} */ (files.get(node.key)).slice(0, size)),
        close: ()=>{},
        /** @param {string} path */
        remove: path=>files.delete(path.toUpperCase()),
        /** Every file here is at hand, so no save moves one. */
        rename: ()=>assert.fail('a file moved'),
    };
}

/** @param {{ pointerSize?: 4 | 8 }} [width]  The process's, 4 when not given. */
function setup(width = {}){
    const bytes = new Uint8Array(0x40000);
    /** @type {string[]} */
    const reported = [];
    /** @type {Map<any, number>} */
    const published = new Map();
    /** @type {Map<number, any>} */
    const records = new Map();
    let nextPointer = 0x20000;
    /**
     * What the fake guest does when called at an address: the entries of
     * the guest object's vtable.
     *
     * @type {Map<number, (args: number[]) => number>}
     */
    const guestEntries = new Map();
    /** @type {string[]} */
    const guestCalls = [];

    const host = {
        bytes,
        reported,
        heap: fakeHeap(),
        registry: createComRegistry(),
        files: fakeFiles(),
        vtables: {
            /** @param {any} object @param {string} interfaceId */
            publish(object, interfaceId){
                const record = object.interfaceFor(interfaceId);
                if (!record)
                {
                    return 0;
                }
                const existing = published.get(record);
                if (existing)
                {
                    return existing;
                }
                nextPointer += 0x100;
                published.set(record, nextPointer);
                records.set(nextPointer, record);
                return nextPointer;
            },
        },
        guest: guestOver(bytes, width.pointerSize ?? 4),
        /** @param {string} api @param {string} detail */
        divergence: (api, detail)=>reported.push(`${api}: ${detail}`),
        /** @param {number} entry @param {(number | bigint)[]} args */
        call: (entry, args)=>{
            const fn = guestEntries.get(entry);
            if (!fn)
            {
                return Promise.reject(new Error(`no guest code at 0x${entry.toString(16)}`));
            }
            guestCalls.push(`${entry.toString(16)}(${args.map(a=>a.toString(16)).join(',')})`);
            return Promise.resolve(fn(/** @type {number[]} */ (args)));
        },
        guestCalls,
        /** @param {number} address */
        u32(address){
            return (bytes[address] | (bytes[address + 1] << 8)
                | (bytes[address + 2] << 16) | (bytes[address + 3] << 24)) >>> 0;
        },
        /** @param {number} address @param {number} value */
        putU32(address, value){
            new DataView(bytes.buffer).setUint32(address, value >>> 0, true);
        },
        /** @param {number} address @param {string} text  Written as UTF-16. */
        putWide(address, text){
            for (let index = 0; index < text.length; index++)
            {
                bytes[address + index * 2] = text.charCodeAt(index) & 0xff;
                bytes[address + index * 2 + 1] = (text.charCodeAt(index) >>> 8) & 0xff;
            }
            bytes[address + text.length * 2] = 0;
            bytes[address + text.length * 2 + 1] = 0;
            return address;
        },
        /** @param {number} address */
        readWide(address){
            let text = '';
            for (let at = address; ; at += 2)
            {
                const unit = bytes[at] | (bytes[at + 1] << 8);
                if (unit === 0)
                {
                    return text;
                }
                text += String.fromCharCode(unit);
            }
        },
        /** @param {number} address @param {string} guid */
        putGuid(address, guid){
            bytes.set(/** @type {Uint8Array} */ (parseGuid(guid)), address);
            return address;
        },
        /**
         * Calls a method through an interface pointer this fake published.
         *
         * @param {number} pointer @param {string} name @param {number[]} args
         * @returns {number | Promise<number>}
         */
        call_(pointer, name, args){
            const record = records.get(pointer);
            assert.ok(record, `no interface at 0x${pointer.toString(16)}`);
            const method = record.methods.find((/** @type {any} */ m)=>m.name === name);
            assert.ok(method, `${name} is not in the table`);
            return method.invoke(record.object, args);
        },
        /**
         * Calls a method as a 64-bit program does, through the bridge's x64 path.
         *
         * @param {number} pointer @param {string} name
         * @param {Parameters<typeof callLong>[2]} machine
         */
        callLong_(pointer, name, machine){
            const record = records.get(pointer);
            const method = record.methods.find((/** @type {any} */ m)=>m.name === name);
            return callLong(method, record.object, machine);
        },
        /** @param {number} pointer */
        release(pointer){
            const record = records.get(pointer);
            assert.ok(record);
            return record.object.release();
        },
        /** @param {number} pointer */
        methodNames(pointer){
            return records.get(pointer).methods.map((/** @type {any} */ m)=>[m.name, argBytesOf(m, { method: true })]);
        },
        /** @param {number} pointer */
        objectAt(pointer){
            const record = records.get(pointer);
            return record && !record.object.destroyed ? record.object : undefined;
        },
        /**
         * Puts an object of the guest's own into memory: a vtable of entry
         * addresses and an object pointing at it.
         *
         * @param {((args: number[]) => number)[]} slots
         */
        guestObject(slots){
            slots.forEach((fn, index)=>{
                const entry = 0x5000 + index * 0x10;
                guestEntries.set(entry, fn);
                host.putU32(GUEST_VTABLE + index * 4, entry);
            });
            host.putU32(GUEST_OBJECT, GUEST_VTABLE);
            return GUEST_OBJECT;
        },
        /** The docfile at PATH, parsed. */
        document: ()=>parseCompoundFile(
            /** @type {Uint8Array} */ (host.files.files.get(PATH.toUpperCase()))),
        ...width,
    };
    const fns = createStorageFunctions(host);
    /** @type {(pointer: number, name: string, args: number[]) => any} */
    const call = (pointer, name, args)=>host.call_(pointer, name, args);

    /** A docfile at PATH with its root open read-write. */
    const createDocfile = ()=>{
        host.putWide(NAME, PATH);
        assert.equal(fns.StgCreateDocfile.handler([NAME, CREATE_MODE, 0, OUT]), S_OK);
        return host.u32(OUT);
    };
    /** @param {number} storage @param {string} name @param {number} [mode] */
    const createStream = (storage, name, mode = RW)=>{
        host.putWide(NAME, name);
        assert.equal(call(storage, 'CreateStream', [NAME, mode, 0, 0, OUT2]), S_OK);
        return host.u32(OUT2);
    };
    /** @param {number} stream @param {Uint8Array} data */
    const write = (stream, data)=>{
        bytes.set(data, BUFFER);
        assert.equal(call(stream, 'Write', [BUFFER, data.length, COUNT]), S_OK);
        assert.equal(host.u32(COUNT), data.length);
    };
    /** @param {number} stream @param {number} length */
    const read = (stream, length)=>{
        assert.equal(call(stream, 'Read', [BUFFER, length, COUNT]), S_OK);
        return bytes.slice(BUFFER, BUFFER + host.u32(COUNT));
    };
    return { host, fns, call, createDocfile, createStream, write, read };
}

test('StgCreateDocfile makes the file at once and hands out an IStorage over it', ()=>{
    const { host, fns, call, createDocfile } = setup();
    const root = createDocfile();
    assert.notEqual(root, 0);
    const document = host.document();
    assert.ok(document, 'an empty docfile is on the volume already');
    assert.equal(document.children.size, 0);

    assert.equal(call(root, 'Stat', [STAT, 0]), S_OK);
    assert.equal(host.readWide(host.u32(STAT)), PATH, 'the root is named by its path');
    assert.ok(host.heap.block(host.u32(STAT)), 'from task memory');
    assert.equal(host.u32(STAT + 4), STGTY_STORAGE);
    assert.equal(host.u32(STAT + 40), CREATE_MODE & ~STGM.CREATE, 'opened as, not made as');
    assert.equal(call(root, 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
    assert.equal(host.u32(STAT), 0, 'no name when none was asked for');

    assert.equal(fns.StgCreateDocfile.handler([NAME, CREATE_MODE, 0, 0]), 0x80030009 | 0,
        'STG_E_INVALIDPOINTER for nowhere to put it');
});

test('streams and storages written through the objects come back through the file', ()=>{
    const { host, fns, call, createDocfile, createStream, write, read } = setup();
    const root = createDocfile();
    host.putGuid(GUID_AT, CLSID_A);
    assert.equal(call(root, 'SetClass', [GUID_AT]), S_OK);
    assert.equal(call(root, 'SetStateBits', [0x5, 0xf]), S_OK);

    const small = createStream(root, 'Small');
    write(small, new Uint8Array(100).map((_, index)=>index));
    const big = createStream(root, 'Big');
    write(big, new Uint8Array(5000).fill(7));

    host.putWide(NAME, 'Sub');
    assert.equal(call(root, 'CreateStorage', [NAME, RW, 0, 0, OUT2]), S_OK);
    const sub = host.u32(OUT2);
    const inner = createStream(sub, 'inner');
    write(inner, Uint8Array.of(1, 2, 3));

    // Nothing is on the volume until a commit...
    assert.equal(host.document()?.children.size, 0);
    assert.equal(call(root, 'Commit', [0]), S_OK);
    const committed = host.document();
    assert.equal(committed?.clsid, CLSID_A);
    assert.equal(committed?.stateBits, 5);
    assert.equal(committed?.children.get('BIG')?.data.length, 5000);
    assert.deepEqual(committed?.children.get('SUB')?.children.get('INNER')?.data,
        Uint8Array.of(1, 2, 3));

    // ...and a write after it is on the volume once the last object goes.
    write(inner, Uint8Array.of(4));
    for (const pointer of [inner, sub, big, small])
    {
        assert.equal(host.release(pointer), 0);
    }
    assert.deepEqual(host.document()?.children.get('SUB')?.children.get('INNER')?.data,
        Uint8Array.of(1, 2, 3), 'the root still holds the document open');
    assert.equal(host.release(root), 0);
    assert.deepEqual(host.document()?.children.get('SUB')?.children.get('INNER')?.data,
        Uint8Array.of(1, 2, 3, 4));

    // Reopened, read through OpenStorage and OpenStream.
    host.putWide(NAME, PATH);
    assert.equal(fns.StgOpenStorage.handler([NAME, 0, RO, 0, 0, OUT]), S_OK);
    const reopened = host.u32(OUT);
    host.putWide(NAME, 'sub');
    assert.equal(call(reopened, 'OpenStorage', [NAME, 0, RO, 0, 0, OUT2]), S_OK,
        'names are found without regard to case');
    host.putWide(NAME, 'INNER');
    assert.equal(call(host.u32(OUT2), 'OpenStream', [NAME, 0, RO, 0, OUT3]), S_OK);
    assert.deepEqual(read(host.u32(OUT3), 100), Uint8Array.of(1, 2, 3, 4));
    assert.equal(call(reopened, 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
    assert.equal(formatGuid(host.bytes.subarray(STAT + 48, STAT + 64)), CLSID_A);
});

test('a 64-bit program seeks a stream: the LARGE_INTEGER one slot, the origin after it', ()=>{
    // IStream::Seek(LARGE_INTEGER move, DWORD origin, ULARGE_INTEGER *position):
    // this in RCX, the move whole in RDX, the origin in R8, the pointer in R9.
    const { host, fns, write } = setup();
    assert.equal(fns.CreateStreamOnHGlobal.handler([0, 1, OUT]), S_OK);
    const stream = host.u32(OUT);
    write(stream, Uint8Array.of(1, 2, 3, 4, 5));
    const answer = host.callLong_(stream, 'Seek', {
        registers: { rcx: BigInt(stream), r11: 0xfffffffffffffffen, r8: 2n, r9: BigInt(OUT2) },
    });
    assert.equal(answer, S_OK, 'END - 2, its origin read from R8');
    assert.equal(host.u32(OUT2), 3);
    assert.equal(host.u32(OUT2 + 4), 0);
});

test('Stat fills a STATSTG laid out for the process, past the padding at 64 bits', ()=>{
    // A 64-bit STATSTG has its pointer eight bytes wide and its ULARGE_INTEGER
    // aligned to eight: type at 8, cbSize at 16, grfMode at 48, clsid at 56,
    // and 80 bytes in all, where a 32-bit one has them at 4, 8, 40 and 48 in
    // 72. A worker that sized the interface it marshaled into an HGlobal stream
    // read a cbSize of 0 at 16 and sent nothing.
    for (const [pointerSize, at] of /** @type {const} */ ([
        [4, { type: 4, size: 8, mode: 40, clsid: 48, bytes: 72 }],
        [8, { type: 8, size: 16, mode: 48, clsid: 56, bytes: 80 }]]))
    {
        const { host, fns, write, call, createDocfile } = setup({ pointerSize });
        assert.equal(fns.CreateStreamOnHGlobal.handler([0, 1, OUT]), S_OK);
        const stream = host.u32(OUT);
        write(stream, new Uint8Array(0x48));
        host.bytes.fill(0xcc, STAT, STAT + 96);
        assert.equal(call(stream, 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
        assert.equal(host.u32(STAT + at.type), STGTY_STREAM, `type at ${at.type} (${pointerSize})`);
        assert.equal(host.u32(STAT + at.size), 0x48, `cbSize at ${at.size} (${pointerSize})`);
        assert.equal(host.u32(STAT + at.size + 4), 0);
        assert.equal(host.u32(STAT + at.mode) & 3, STGM.READWRITE, `grfMode at ${at.mode}`);
        assert.equal(host.bytes[STAT + at.bytes - 1], 0, 'the whole structure is written');
        assert.equal(host.bytes[STAT + at.bytes], 0xcc, 'and nothing past it');

        const root = createDocfile();
        host.putGuid(GUID_AT, CLSID_A);
        assert.equal(call(root, 'SetClass', [GUID_AT]), S_OK);
        assert.equal(call(root, 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
        assert.equal(host.u32(STAT + at.type), STGTY_STORAGE);
        assert.equal(formatGuid(host.bytes.subarray(STAT + at.clsid, STAT + at.clsid + 16)),
            CLSID_A, `clsid at ${at.clsid} (${pointerSize})`);
    }
});

test('a stream reads short at its end, seeks from three origins, grows and shrinks', ()=>{
    const { host, call, createDocfile, createStream, write, read } = setup();
    const root = createDocfile();
    const stream = createStream(root, 's');
    write(stream, Uint8Array.of(1, 2, 3, 4, 5));
    assert.equal(call(stream, 'Seek', [0, 0, 0, OUT]), S_OK, 'STREAM_SEEK_SET 0');
    assert.deepEqual(read(stream, 3), Uint8Array.of(1, 2, 3));
    assert.deepEqual(read(stream, 10), Uint8Array.of(4, 5), 'short, and S_OK');
    assert.deepEqual(read(stream, 10), new Uint8Array(0));

    assert.equal(call(stream, 'Seek', [-2 >>> 0, 0xffffffff, 2, OUT]), S_OK, 'END - 2');
    assert.equal(host.u32(OUT), 3);
    assert.equal(host.u32(OUT + 4), 0);
    assert.equal(call(stream, 'Seek', [-1 >>> 0, 0xffffffff, 1, OUT]), S_OK, 'CUR - 1');
    assert.equal(host.u32(OUT), 2);
    assert.equal(call(stream, 'Seek', [-3 >>> 0, 0xffffffff, 1, OUT]), STG_E_INVALIDFUNCTION,
        'before the start');
    assert.equal(call(stream, 'Seek', [0, 0, 7, OUT]), STG_E_INVALIDFUNCTION, 'no such origin');

    // A write past the end zero-fills the gap.
    assert.equal(call(stream, 'Seek', [8, 0, 0, 0]), S_OK);
    write(stream, Uint8Array.of(9));
    assert.equal(call(stream, 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
    assert.equal(host.u32(STAT + 8), 9);
    assert.equal(host.u32(STAT + 4), STGTY_STREAM);
    assert.equal(call(stream, 'Seek', [0, 0, 0, 0]), S_OK);
    assert.deepEqual(read(stream, 9), Uint8Array.of(1, 2, 3, 4, 5, 0, 0, 0, 9));

    assert.equal(call(stream, 'SetSize', [2, 0]), S_OK);
    assert.equal(call(stream, 'Seek', [0, 0, 0, 0]), S_OK);
    assert.deepEqual(read(stream, 9), Uint8Array.of(1, 2));
    assert.equal(call(stream, 'SetSize', [4, 0]), S_OK);
    assert.deepEqual(read(stream, 9), Uint8Array.of(0, 0));

    assert.equal(call(stream, 'LockRegion', [0, 0, 1, 0, 0]), STG_E_INVALIDFUNCTION);
    assert.equal(call(stream, 'UnlockRegion', [0, 0, 1, 0, 0]), STG_E_INVALIDFUNCTION);
    assert.equal(call(stream, 'Commit', [0]), S_OK);
    assert.equal(call(stream, 'Revert', []), S_OK);

    // A clone shares the bytes and starts at the same position.
    assert.equal(call(stream, 'Seek', [1, 0, 0, 0]), S_OK);
    assert.equal(call(stream, 'Clone', [OUT]), S_OK);
    const clone = host.u32(OUT);
    assert.notEqual(clone, stream);
    assert.deepEqual(read(clone, 1), Uint8Array.of(2));
    write(clone, Uint8Array.of(0x55));
    assert.equal(call(stream, 'Seek', [0, 0, 0, 0]), S_OK);
    assert.deepEqual(read(stream, 4), Uint8Array.of(1, 2, 0x55, 0));
});

test('access follows the mode: a read-only storage and a write-only stream refuse the other', ()=>{
    const { host, fns, call, createDocfile, createStream, write } = setup();
    const root = createDocfile();
    const stream = createStream(root, 's');
    write(stream, Uint8Array.of(1));
    host.release(stream);
    host.release(root);

    host.putWide(NAME, PATH);
    assert.equal(fns.StgOpenStorage.handler([NAME, 0, RO, 0, 0, OUT]), S_OK);
    const readOnly = host.u32(OUT);
    host.putWide(NAME, 't');
    assert.equal(call(readOnly, 'CreateStream', [NAME, RW, 0, 0, OUT2]), STG_E_ACCESSDENIED);
    assert.equal(call(readOnly, 'CreateStorage', [NAME, RO, 0, 0, OUT2]), STG_E_ACCESSDENIED);
    assert.equal(call(readOnly, 'DestroyElement', [NAME]), STG_E_ACCESSDENIED);
    assert.equal(call(readOnly, 'SetClass', [GUID_AT]), STG_E_ACCESSDENIED);
    host.putWide(NAME, 's');
    assert.equal(call(readOnly, 'OpenStream', [NAME, 0, RW, 0, OUT2]), STG_E_ACCESSDENIED,
        'a stream cannot be more writable than its storage');
    assert.equal(call(readOnly, 'OpenStream', [NAME, 0, RO, 0, OUT2]), S_OK);
    const stream2 = host.u32(OUT2);
    host.bytes[BUFFER] = 2;
    assert.equal(call(stream2, 'Write', [BUFFER, 1, COUNT]), STG_E_ACCESSDENIED);
    assert.equal(host.u32(COUNT), 0);
    assert.equal(call(stream2, 'SetSize', [0, 0]), STG_E_ACCESSDENIED);

    host.release(stream2);
    host.release(readOnly);
    host.putWide(NAME, PATH);
    assert.equal(fns.StgOpenStorage.handler([NAME, 0, RW, 0, 0, OUT]), S_OK);
    const writable = host.u32(OUT);
    host.putWide(NAME, 's');
    assert.equal(call(writable, 'OpenStream',
        [NAME, 0, STGM.WRITE | STGM.SHARE_EXCLUSIVE, 0, OUT2]), S_OK);
    assert.equal(call(host.u32(OUT2), 'Read', [BUFFER, 1, COUNT]), STG_E_ACCESSDENIED);
});

test('elements: names, existence and the create flag', ()=>{
    const { host, call, createDocfile, createStream, write } = setup();
    const root = createDocfile();
    const stream = createStream(root, 'Data');
    write(stream, Uint8Array.of(1, 2, 3));

    host.putWide(NAME, 'Data');
    assert.equal(call(root, 'CreateStream', [NAME, RW, 0, 0, OUT2]), STG_E_FILEALREADYEXISTS);
    assert.equal(host.u32(OUT2), 0);
    assert.equal(call(root, 'CreateStorage', [NAME, RW | STGM.CREATE, 0, 0, OUT2]),
        STG_E_FILEALREADYEXISTS, 'a stream is not replaced by a storage');
    assert.equal(call(root, 'CreateStream', [NAME, RW | STGM.CREATE, 0, 0, OUT2]), S_OK);
    assert.equal(call(host.u32(OUT2), 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
    assert.equal(host.u32(STAT + 8), 0, 'STGM_CREATE replaced it with an empty one');

    host.putWide(NAME, 'Missing');
    assert.equal(call(root, 'OpenStream', [NAME, 0, RO, 0, OUT2]), STG_E_FILENOTFOUND);
    assert.equal(call(root, 'OpenStorage', [NAME, 0, RO, 0, 0, OUT2]), STG_E_FILENOTFOUND);
    assert.equal(call(root, 'DestroyElement', [NAME]), STG_E_FILENOTFOUND);
    host.putWide(NAME, 'Data');
    assert.equal(call(root, 'OpenStorage', [NAME, 0, RO, 0, 0, OUT2]), STG_E_FILENOTFOUND,
        'a stream is not a storage');
    assert.equal(call(root, 'OpenStream', [NAME, 0, STGM.READ | STGM_SHARE_DENY_NONE, 0, OUT2]),
        STG_E_INVALIDFLAG, 'an element is opened exclusively');

    for (const bad of ['', 'a'.repeat(32), 'a/b', 'a\\b', 'a:b', 'a!b'])
    {
        host.putWide(NAME, bad);
        assert.equal(call(root, 'CreateStream', [NAME, RW, 0, 0, OUT2]), STG_E_INVALIDNAME, bad);
    }
    assert.equal(call(root, 'CreateStream', [0, RW, 0, 0, OUT2]), STG_E_INVALIDNAME);
    host.putWide(NAME, 'a'.repeat(31));
    assert.equal(call(root, 'CreateStream', [NAME, RW, 0, 0, OUT2]), S_OK, '31 is the most');
});

test('rename, destroy, move, copy, times and state bits', ()=>{
    const { host, call, createDocfile, createStream, write } = setup();
    const root = createDocfile();
    write(createStream(root, 'one'), Uint8Array.of(1));
    write(createStream(root, 'two'), Uint8Array.of(2));
    host.putWide(NAME, 'Sub');
    assert.equal(call(root, 'CreateStorage', [NAME, RW, 0, 0, OUT2]), S_OK);
    const sub = host.u32(OUT2);

    host.putWide(NAME, 'one');
    host.putWide(NAME2, 'two');
    assert.equal(call(root, 'RenameElement', [NAME, NAME2]), STG_E_FILEALREADYEXISTS);
    host.putWide(NAME2, 'uno');
    assert.equal(call(root, 'RenameElement', [NAME, NAME2]), S_OK);
    assert.equal(call(root, 'RenameElement', [NAME, NAME2]), STG_E_FILENOTFOUND);

    host.putWide(NAME, 'two');
    host.putWide(NAME2, 'dos');
    assert.equal(call(root, 'MoveElementTo', [NAME, sub, NAME2, STGMOVE_COPY]), S_OK);
    assert.equal(call(root, 'MoveElementTo', [NAME, sub, NAME2, 0]), STG_E_FILEALREADYEXISTS);
    host.putWide(NAME2, 'moved');
    assert.equal(call(root, 'MoveElementTo', [NAME, sub, NAME2, 0]), S_OK);
    assert.equal(call(root, 'DestroyElement', [NAME]), STG_E_FILENOTFOUND, 'moved away');
    assert.equal(call(root, 'MoveElementTo', [NAME, 0x77777, NAME2, 0]), 0x80030009 | 0,
        'a destination that is not ours');
    assert.equal(host.reported.length, 1);

    // The times a program sets are the ones Stat reports.
    host.putU32(BUFFER, 0x1234);
    host.putU32(BUFFER + 4, 0x01dc);
    host.putU32(BUFFER + 8, 0x5678);
    host.putU32(BUFFER + 12, 0x01dd);
    host.putWide(NAME, 'uno');
    assert.equal(call(root, 'SetElementTimes', [NAME, BUFFER, 0, BUFFER + 8]), S_OK);
    assert.equal(call(root, 'SetElementTimes', [0, BUFFER, 0, 0]), S_OK, 'NULL is this storage');
    assert.equal(call(root, 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
    assert.equal(host.u32(STAT + 24), 0x1234);
    assert.equal(host.u32(STAT + 28), 0x01dc);
    assert.equal(call(root, 'SetStateBits', [0xff, 0x0f]), S_OK);
    assert.equal(call(root, 'SetStateBits', [0x30, 0x30]), S_OK);
    assert.equal(call(root, 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
    assert.equal(host.u32(STAT + 64), 0x3f);

    // CopyTo merges everything into another storage of ours.
    host.putWide(NAME, 'Other');
    assert.equal(call(root, 'CreateStorage', [NAME, RW, 0, 0, OUT2]), S_OK);
    const other = host.u32(OUT2);
    assert.equal(call(sub, 'CopyTo', [0, 0, 0, other]), S_OK);
    assert.equal(call(sub, 'CopyTo', [0, 0, 0, 0x77777]), 0x80030009 | 0);
    assert.equal(call(root, 'Commit', [0]), S_OK);
    const document = host.document();
    assert.deepEqual([...document?.children.keys() ?? []].sort(), ['OTHER', 'SUB', 'UNO']);
    assert.deepEqual([...document?.children.get('SUB')?.children.keys() ?? []].sort(),
        ['DOS', 'MOVED']);
    assert.deepEqual([...document?.children.get('OTHER')?.children.keys() ?? []].sort(),
        ['DOS', 'MOVED']);
    assert.deepEqual(document?.children.get('OTHER')?.children.get('DOS')?.data, Uint8Array.of(2));
    assert.equal(document?.children.get('UNO')?.created, 0x01dc00001234n);
    assert.equal(document?.children.get('UNO')?.modified, 0x01dd00005678n);
});

test('EnumElements walks a snapshot of the storage with names from task memory', ()=>{
    const { host, call, createDocfile, createStream, write } = setup();
    const root = createDocfile();
    write(createStream(root, 'alpha'), Uint8Array.of(1, 2));
    host.putWide(NAME, 'Beta');
    assert.equal(call(root, 'CreateStorage', [NAME, RW, 0, 0, OUT2]), S_OK);
    assert.equal(call(root, 'EnumElements', [0, 0, 0, OUT]), S_OK);
    const enumerator = host.u32(OUT);

    assert.equal(call(enumerator, 'Next', [1, STAT, COUNT]), S_OK);
    assert.equal(host.u32(COUNT), 1);
    const first = host.readWide(host.u32(STAT));
    assert.ok(host.heap.block(host.u32(STAT)));
    assert.equal(call(enumerator, 'Next', [5, STAT, COUNT]), S_FALSE, 'fewer than asked');
    assert.equal(host.u32(COUNT), 1);
    const second = host.readWide(host.u32(STAT));
    assert.deepEqual([first, second].sort(), ['Beta', 'alpha']);
    assert.equal(host.u32(STAT + 4), first === 'alpha' ? STGTY_STORAGE : STGTY_STREAM);
    assert.equal(call(enumerator, 'Next', [1, STAT, COUNT]), S_FALSE);
    assert.equal(host.u32(COUNT), 0);

    assert.equal(call(enumerator, 'Reset', []), S_OK);
    assert.equal(call(enumerator, 'Skip', [1]), S_OK);
    assert.equal(call(enumerator, 'Clone', [OUT2]), S_OK);
    assert.equal(call(host.u32(OUT2), 'Next', [1, STAT, COUNT]), S_OK, 'the clone is where it was');
    assert.equal(call(enumerator, 'Skip', [5]), S_FALSE);
    assert.equal(call(enumerator, 'Next', [2, STAT, 0]), 0x80030009 | 0,
        'more than one needs somewhere to say how many');
});

test('a docfile is created writable, and exclusive unless transacted', ()=>{
    // ole32's storage32 test_create_storage_modes: each of these is refused
    // before any file is made, so the one that follows creates it.
    const STG_E_INVALIDPARAMETER = 0x80030057 | 0;
    const STGM_SHARE_DENY_WRITE = 0x20;
    const STGM_TRANSACTED = 0x10000;
    const STGM_PRIORITY = 0x40000;
    const { host, fns } = setup();
    host.putWide(NAME, PATH);
    for (const mode of [
        0, STGM.CREATE, STGM.CREATE | STGM.READWRITE, STGM.CREATE | STGM.SHARE_EXCLUSIVE,
        STGM.CREATE | STGM_SHARE_DENY_WRITE | STGM.READWRITE, STGM.SHARE_EXCLUSIVE | STGM.READ,
        STGM_PRIORITY, RW | STGM_TRANSACTED | STGM.WRITE, RW | STGM_TRANSACTED | 0x8,
        RW | STGM_TRANSACTED | 0x80, RW | STGM_TRANSACTED | 0x800000,
        STGM_SHARE_DENY_NONE | STGM.READWRITE, STGM_TRANSACTED | STGM_SHARE_DENY_WRITE,
    ])
    {
        assert.equal(fns.StgCreateDocfile.handler([NAME, mode, 0, OUT]), STG_E_INVALIDFLAG,
            `0x${mode.toString(16)}`);
    }
    assert.equal(fns.StgCreateDocfile.handler([NAME, CREATE_MODE, 1, OUT]),
        STG_E_INVALIDPARAMETER, 'the reserved word');
    assert.equal(host.files.stat(PATH), null, 'nothing was made');
    for (const mode of [RW, STGM.CREATE | STGM.READWRITE | STGM_TRANSACTED,
        STGM.CREATE | STGM_SHARE_DENY_NONE | STGM.READWRITE | STGM_TRANSACTED])
    {
        assert.equal(fns.StgCreateDocfile.handler([NAME, mode | STGM.CREATE, 0, OUT]), S_OK,
            `0x${mode.toString(16)}`);
        host.release(host.u32(OUT));
    }
});

test('docfile modes: what is refused, what is reported, what is a temporary', ()=>{
    const { host, fns } = setup();
    host.putWide(NAME, PATH);
    assert.equal(fns.StgCreateDocfile.handler(
        [NAME, STGM.READWRITE | STGM_SHARE_DENY_NONE | STGM.CREATE, 0, OUT]), STG_E_INVALIDFLAG);
    assert.equal(fns.StgCreateDocfile.handler(
        [NAME, CREATE_MODE | STGM_CONVERT, 0, OUT]), STG_E_INVALIDFLAG, 'create and convert');
    assert.equal(host.u32(OUT), 0);
    assert.equal(fns.StgOpenStorage.handler([NAME, 0, RO, 0, 0, OUT]), STG_E_FILENOTFOUND);
    assert.equal(fns.StgIsStorageFile.handler([NAME]), STG_E_FILENOTFOUND);

    assert.equal(fns.StgCreateDocfile.handler([NAME, CREATE_MODE, 0, OUT]), S_OK);
    host.release(host.u32(OUT));
    const readFile = host.files.read;
    host.files.read = (node, offset, length)=>{
        assert.equal(length, 512, 'only the compound header');
        return readFile(node, offset, length);
    };
    assert.equal(fns.StgIsStorageFile.handler([NAME]), S_OK);
    host.files.read = readFile;
    assert.equal(fns.StgCreateDocfile.handler([NAME, RW, 0, OUT]), STG_E_FILEALREADYEXISTS,
        'STGM_FAILIFTHERE');
    assert.equal(fns.StgOpenStorage.handler([NAME, 0, RW | STGM.CREATE, 0, 0, OUT]),
        STG_E_INVALIDFLAG);
    assert.equal(fns.StgOpenStorage.handler(
        [NAME, 0, STGM.READ | STGM_SHARE_DENY_NONE, 0, 0, OUT]), STG_E_INVALIDFLAG);
    assert.equal(host.reported.length, 0);
    const transacted = STGM.READWRITE | STGM_SHARE_DENY_NONE | STGM.TRANSACTED;
    assert.equal(fns.StgOpenStorage.handler([NAME, 0, transacted, 0, 0, OUT]), S_OK,
        'transacted with any sharing opens');
    assert.equal(host.reported.length, 1, 'and is reported as direct');
    assert.match(host.reported[0], /TRANSACTED/);
    host.release(host.u32(OUT));

    // A file that is not a docfile.
    host.files.files.set('C:\\APP\\PLAIN.TXT', new Uint8Array(600).fill(0x41));
    host.putWide(NAME, 'C:\\App\\plain.txt');
    assert.equal(fns.StgIsStorageFile.handler([NAME]), S_FALSE);
    assert.equal(fns.StgOpenStorage.handler([NAME, 0, RO, 0, 0, OUT]), STG_E_FILEALREADYEXISTS);

    // No name: a temporary that goes with the last release.
    assert.equal(fns.StgCreateDocfile.handler([0, CREATE_MODE, 0, OUT]), S_OK);
    const temporary = host.u32(OUT);
    assert.equal(host.call_(temporary, 'Stat', [STAT, 0]), S_OK);
    const name = host.readWide(host.u32(STAT));
    assert.match(name, /^C:\\WINDOWS\\TEMP\\/);
    assert.ok(host.files.stat(name)?.exists);
    host.release(temporary);
    assert.equal(host.files.stat(name), null);

    // Deletion on release when asked for by name, too.
    host.putWide(NAME, 'C:\\App\\gone.stg');
    assert.equal(fns.StgCreateDocfile.handler(
        [NAME, CREATE_MODE | STGM.DELETEONRELEASE, 0, OUT]), S_OK);
    assert.ok(host.files.stat('C:\\App\\gone.stg')?.exists);
    host.release(host.u32(OUT));
    assert.equal(host.files.stat('C:\\App\\gone.stg'), null);

    assert.equal(fns.StgCreateDocfileOnILockBytes.handler([0, RW, 0, OUT]),
        STG_E_INVALIDFUNCTION);
    assert.equal(host.u32(OUT), 0);
});

test('a docfile in a program\'s ILockBytes is read from it and written back through it',
    async()=>{
        // storage32.c test_custom_lockbytes: written whole when committed;
        // locked when it says it can be, its LockRegion's refusal the
        // create's, and a header someone else overwrote is not written over.
        const { host, fns } = setup();
        /** @type {{ contents: Uint8Array, locks: number, lockHr: number, locked: number }} */
        const array = { contents: new Uint8Array(0), locks: 0, lockHr: 0, locked: 0 };
        let shortRead = false;
        const lockBytes = host.guestObject([
            ()=>0, ()=>2, ()=>1,
            ([, offset, , buffer, length, count])=>{
                const data = array.contents.subarray(offset, offset + length);
                host.bytes.set(data, buffer);
                host.putU32(count, shortRead ? data.length - 1 : data.length);
                return 0;
            },
            ([, offset, , buffer, length, count])=>{
                const grown = new Uint8Array(Math.max(array.contents.length, offset + length));
                grown.set(array.contents);
                grown.set(host.bytes.subarray(buffer, buffer + length), offset);
                array.contents = grown;
                host.putU32(count, length);
                return 0;
            },
            ()=>0,
            ([, size])=>{
                const resized = new Uint8Array(size);
                resized.set(array.contents.subarray(0, size));
                array.contents = resized;
                return 0;
            },
            ()=>{
                array.locked++;
                return array.lockHr;
            },
            ()=>0,
            ([, stat])=>{
                host.putU32(stat + 8, array.contents.length);
                host.putU32(stat + 44, array.locks);
                return 0;
            },
        ]);
        const signature = ()=>new DataView(array.contents.buffer).getUint32(0, true);
        assert.equal(await fns.StgCreateDocfileOnILockBytes.handler(
            [lockBytes, STGM.CREATE | RW, 0, OUT]), S_OK);
        assert.equal(signature(), 0xe011cfd0);
        const storage = host.u32(OUT);
        array.contents.fill(0);
        assert.equal(await host.call_(storage, 'Commit', [0]), S_OK, 'Commit');
        assert.equal(signature(), 0xe011cfd0);
        assert.equal(array.locked, 0, 'an array that cannot lock is not locked');
        host.release(storage);

        host.guest.snapshot = ()=>{ throw new Error('unexpected docfile snapshot'); };
        assert.equal(await fns.StgOpenStorageOnILockBytes.handler([lockBytes, 0, RW, 0, 0, OUT]),
            S_OK, 'and it opens again from what was written');
        host.release(host.u32(OUT));

        array.locks = 7;
        assert.equal(await fns.StgCreateDocfileOnILockBytes.handler(
            [lockBytes, STGM.CREATE | RW, 0, OUT]), S_OK);
        assert.equal(array.locked, 1);
        assert.equal(await host.call_(host.u32(OUT), 'Commit', [0]), S_OK,
            'an unchanged locked docfile can be committed again');
        shortRead = true;
        assert.equal((await host.call_(host.u32(OUT), 'Commit', [0])) >>> 0, 0x800300fb,
            'even matching bytes do not count as a complete read');
        shortRead = false;
        array.contents.fill(0);
        assert.equal((await host.call_(host.u32(OUT), 'Commit', [0])) >>> 0, 0x800300fb,
            'STG_E_INVALIDHEADER');
        assert.equal(signature(), 0);
        host.release(host.u32(OUT));
        array.lockHr = STG_E_INVALIDFUNCTION;
        assert.equal(await fns.StgCreateDocfileOnILockBytes.handler(
            [lockBytes, STGM.CREATE | RW, 0, OUT]), STG_E_INVALIDFUNCTION);
    });

test('a failed external ILockBytes returns the temporary blocks and any reference', async()=>{
    const { host, fns } = setup();
    let refs = 1;
    const lockBytes = host.guestObject([
        ()=>0, ()=>++refs, ()=>--refs,
        ()=>{ throw new Error('read failed'); },
        ()=>{ throw new Error('write failed'); },
        ()=>0, ()=>0, ()=>0, ()=>0,
        ([, stat])=>{
            host.putU32(stat + 8, 512);
            return 0;
        },
    ]);
    const before = host.heap.live.size;
    await assert.rejects(async()=>fns.StgOpenStorageOnILockBytes.handler(
        [lockBytes, 0, RW, 0, 0, OUT]), /read failed/);
    assert.equal(host.heap.live.size, before);
    assert.equal(refs, 1);
    await assert.rejects(async()=>fns.StgCreateDocfileOnILockBytes.handler(
        [lockBytes, STGM.CREATE | RW, 0, OUT]), /write failed/);
    assert.equal(host.heap.live.size, before);
    assert.equal(refs, 1);
});

test('the last Release of a docfile in a program\'s ILockBytes lets go of it before it returns',
    async()=>{
        // storage32.c test lock bytes: the program counts its references the
        // moment the storage's last Release comes back, so its own Release
        // is waited on there, as the write-back before it is.
        const { host, fns } = setup();
        let contents = new Uint8Array(0);
        let released = 0;
        const lockBytes = host.guestObject([
            ()=>0, ()=>2,
            ()=>{
                released++;
                return 1;
            },
            ([, offset, , buffer, length, count])=>{
                const data = contents.subarray(offset, offset + length);
                host.bytes.set(data, buffer);
                host.putU32(count, data.length);
                return 0;
            },
            ([, offset, , buffer, length, count])=>{
                const grown = new Uint8Array(Math.max(contents.length, offset + length));
                grown.set(contents);
                grown.set(host.bytes.subarray(buffer, buffer + length), offset);
                contents = grown;
                host.putU32(count, length);
                return 0;
            },
            ()=>0,
            ([, size])=>{
                const resized = new Uint8Array(size);
                resized.set(contents.subarray(0, size));
                contents = resized;
                return 0;
            },
            ()=>0, ()=>0,
            ([, stat])=>{
                host.putU32(stat + 8, contents.length);
                return 0;
            },
        ]);
        assert.equal(await fns.StgCreateDocfileOnILockBytes.handler(
            [lockBytes, STGM.CREATE | RW, 0, OUT]), S_OK);
        const storage = host.objectAt(host.u32(OUT));
        assert.equal(released, 0, 'held while the storage is open');
        // What the vtable's Release does with a last reference: wait on
        // lastRelease, then drop the count.
        assert.equal(storage.refCount, 1);
        await storage.lastRelease?.();
        assert.equal(released, 1, 'let go of inside the Release the program waits on');
        storage.release();
        assert.equal(released, 1, 'and only once');
    });

test('HGLOBAL reads move overlapping ranges in either direction without snapshots', ()=>{
    const { host, fns, call } = setup();
    const block = host.heap.allocate(8);
    assert.equal(fns.CreateStreamOnHGlobal.handler([block, 0, OUT]), S_OK);
    assert.equal(fns.CreateILockBytesOnHGlobal.handler([block, 0, OUT2]), S_OK);
    const stream = host.u32(OUT);
    const lock = host.u32(OUT2);
    host.guest.snapshot = ()=>{ throw new Error('unexpected snapshot'); };
    host.bytes.set([0, 1, 2, 3, 4, 5, 6, 7], block);
    assert.equal(call(stream, 'Read', [block + 1, 7, COUNT]), S_OK);
    assert.equal(host.u32(COUNT), 7);
    assert.deepEqual([...host.bytes.subarray(block, block + 8)], [0, 0, 1, 2, 3, 4, 5, 6]);
    assert.equal(call(lock, 'ReadAt', [1, 0, block, 8, COUNT]), S_OK);
    assert.equal(host.u32(COUNT), 7);
    assert.deepEqual([...host.bytes.subarray(block, block + 8)], [0, 1, 2, 3, 4, 5, 6, 6]);
    assert.equal(call(lock, 'ReadAt', [0, 1, block, 8, COUNT]), S_OK);
    assert.equal(host.u32(COUNT), 0);
    assert.equal(call(stream, 'Read', [BUFFER, 8, COUNT]), S_OK);
    assert.equal(host.u32(COUNT), 1);
    assert.equal(host.bytes[BUFFER], 6);
});

test('a memory stream lives in a global block the program can lock', ()=>{
    const { host, fns, call } = setup();
    assert.equal(fns.CreateStreamOnHGlobal.handler([0, 1, OUT]), S_OK);
    const stream = host.u32(OUT);
    assert.equal(fns.GetHGlobalFromStream.handler([stream, OUT2]), S_OK);
    const block = host.u32(OUT2);
    assert.ok(host.heap.block(block), 'a block was made for it');
    assert.equal(call(stream, 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
    assert.equal(host.u32(STAT + 8), 0, 'and it starts empty');

    // Beyond the block's capacity, so it has to move.
    const data = new Uint8Array(4000).map((_, index)=>index & 0xff);
    host.bytes.set(data, BUFFER);
    assert.equal(call(stream, 'Write', [BUFFER, data.length, COUNT]), S_OK);
    assert.equal(fns.GetHGlobalFromStream.handler([stream, OUT2]), S_OK);
    const moved = host.u32(OUT2);
    assert.equal(host.heap.block(moved)?.size, 4000);
    assert.deepEqual(host.bytes.slice(moved, moved + 4000), data, 'the block holds the bytes');
    assert.equal(call(stream, 'Seek', [0, 0, 0, 0]), S_OK);
    assert.equal(call(stream, 'Read', [BUFFER + 0x2000, 4000, COUNT]), S_OK);
    assert.deepEqual(host.bytes.slice(BUFFER + 0x2000, BUFFER + 0x2000 + 4000), data);
    host.release(stream);
    assert.equal(host.heap.block(moved), null, 'fDeleteOnRelease');

    // Over a block the program filled: the whole block is the stream.
    const own = host.heap.allocate(3);
    host.bytes.set(Uint8Array.of(7, 8, 9), own);
    assert.equal(fns.CreateStreamOnHGlobal.handler([own, 0, OUT]), S_OK);
    const over = host.u32(OUT);
    assert.equal(call(over, 'Read', [BUFFER, 10, COUNT]), S_OK);
    assert.equal(host.u32(COUNT), 3);
    assert.deepEqual(host.bytes.slice(BUFFER, BUFFER + 3), Uint8Array.of(7, 8, 9));
    host.release(over);
    assert.ok(host.heap.block(own), 'kept, as asked');

    assert.equal(fns.CreateStreamOnHGlobal.handler([0x1234, 0, OUT]), E_INVALIDARG,
        'not a block');
    assert.equal(fns.GetHGlobalFromStream.handler([0x1234, OUT2]), E_INVALIDARG);
});

test('a large OLE stream writes its own bytes into the resized HGLOBAL', ()=>{
    const { host, fns, call, createStream, write } = setup();
    assert.equal(fns.CreateILockBytesOnHGlobal.handler([0, 1, OUT]), S_OK);
    const lock = host.u32(OUT);
    assert.equal(fns.StgCreateDocfileOnILockBytes.handler([lock, CREATE_MODE, 0, OUT2]), S_OK);
    const root = host.u32(OUT2);
    const stream = createStream(root, 'Big');
    const data = Uint8Array.from({ length: 4097 }, (_, i)=>i & 255);
    write(stream, data);
    const source = host.objectAt(stream).state.backing.entry.data;
    const { setBytes } = host.guest;
    let seen = false;
    host.guest.setBytes = (at, bytes)=>{
        if (bytes.length === data.length)
        {
            assert.equal(bytes.buffer, source.buffer);
            seen = true;
        }
        setBytes(at, bytes);
    };
    assert.equal(call(root, 'Commit', [0]), S_OK);
    assert.ok(seen);
    assert.equal(fns.GetHGlobalFromILockBytes.handler([lock, OUT3]), S_OK);
    const at = host.u32(OUT3);
    const block = host.heap.block(at);
    assert.ok(block);
    const doc = parseCompoundFile(host.bytes.subarray(at, at + block.size));
    assert.deepEqual(doc?.children.get('BIG')?.data, data);
});

test('a docfile lives in an ILockBytes over a global block, and opens again from it', ()=>{
    // ole32's storage32, clipboard and ole2 tests keep docfiles in memory
    // this way: CreateILockBytesOnHGlobal, then StgCreateDocfileOnILockBytes.
    const STGTY_LOCKBYTES = 3;
    const { host, fns, call, createStream, write, read } = setup();
    assert.equal(fns.CreateILockBytesOnHGlobal.handler([0, 1, OUT]), S_OK);
    const bytes = host.u32(OUT);
    assert.equal(call(bytes, 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
    assert.deepEqual([host.u32(STAT + 4), host.u32(STAT + 8)], [STGTY_LOCKBYTES, 0]);
    host.bytes.set(Uint8Array.of(1, 2, 3), BUFFER);
    assert.equal(call(bytes, 'WriteAt', [10, 0, BUFFER, 3, COUNT]), S_OK);
    assert.equal(call(bytes, 'ReadAt', [9, 0, BUFFER + 0x10, 8, COUNT]), S_OK);
    assert.equal(host.u32(COUNT), 4, 'up to the end, which the write moved to 13');
    assert.deepEqual(host.bytes.slice(BUFFER + 0x10, BUFFER + 0x14), Uint8Array.of(0, 1, 2, 3));
    assert.equal(call(bytes, 'SetSize', [0, 0]), S_OK);
    assert.equal(fns.StgIsStorageILockBytes.handler([bytes]), S_FALSE);

    assert.equal(fns.StgCreateDocfileOnILockBytes.handler([bytes, CREATE_MODE, 0, OUT2]), S_OK);
    const root = host.u32(OUT2);
    assert.equal(call(root, 'Stat', [STAT, 0]), S_OK);
    assert.deepEqual([host.u32(STAT), host.u32(STAT + 40)], [0, RW], 'no name, opened as RW');
    const stream = createStream(root, 'Data');
    write(stream, Uint8Array.of(5, 6, 7));
    host.release(stream);
    host.release(bytes);
    host.release(root);
    assert.equal(fns.GetHGlobalFromILockBytes.handler([bytes, OUT3]), E_INVALIDARG,
        'the program\'s ILockBytes is gone');

    // The block outlived the ILockBytes because the docfile held it; a new
    // ILockBytes over a block that holds a docfile opens it again.
    assert.equal(fns.CreateILockBytesOnHGlobal.handler([0, 1, OUT]), S_OK);
    const again = host.u32(OUT);
    assert.equal(fns.StgCreateDocfileOnILockBytes.handler([again, CREATE_MODE, 0, OUT2]), S_OK);
    const made = host.u32(OUT2);
    write(createStream(made, 'Data'), Uint8Array.of(5, 6, 7));
    assert.equal(call(made, 'Commit', [0]), S_OK);
    const { snapshot, view } = host.guest;
    host.guest.snapshot = ()=>{ throw new Error('unexpected docfile snapshot'); };
    host.guest.view = (at, length)=>{
        assert.ok(length <= 512, 'only the compound header');
        return view(at, length);
    };
    assert.equal(fns.StgIsStorageILockBytes.handler([again]), S_OK);
    host.guest.view = view;
    assert.equal(fns.GetHGlobalFromILockBytes.handler([again, OUT3]), S_OK);
    const block = host.u32(OUT3);
    assert.deepEqual([...host.bytes.slice(block, block + 4)], [0xd0, 0xcf, 0x11, 0xe0],
        'a compound file in the block');
    assert.equal(fns.StgOpenStorageOnILockBytes.handler([again, 0, RO, 0, 0, OUT2]), S_OK);
    host.guest.snapshot = snapshot;
    host.putWide(NAME, 'Data');
    assert.equal(call(host.u32(OUT2), 'OpenStream', [NAME, 0, RO, 0, OUT3]), S_OK);
    assert.deepEqual([...read(host.u32(OUT3), 8)], [5, 6, 7]);
});

test('a memory stream seeks in a DWORD, and a seek it refuses keeps the position', ()=>{
    // ole32's hglobalstream tests: the move's high half is not read, a
    // position before the start or an origin that is none is
    // STG_E_SEEKERROR with the position reported unchanged, and SetSize reads
    // only the low half of its size.
    const { host, fns, call } = setup();
    const STG_E_SEEKERROR = 0x80030019 | 0;
    assert.equal(fns.CreateStreamOnHGlobal.handler([0, 1, OUT]), S_OK);
    const stream = host.u32(OUT);
    /** @param {number} low @param {number} high @param {number} origin */
    const seek = (low, high, origin)=>{
        host.putU32(OUT2, 0xcafecafe);
        host.putU32(OUT2 + 4, 0xcafecafe);
        const hr = call(stream, 'Seek', [low, high, origin, OUT2]);
        return [hr, host.u32(OUT2), host.u32(OUT2 + 4)];
    };
    assert.equal(call(stream, 'SetSize', [12, 0]), S_OK);
    assert.deepEqual(seek(12, 0, 0), [S_OK, 12, 0]);
    assert.deepEqual(seek(123, 0, 3), [STG_E_SEEKERROR, 12, 0], 'no such origin');
    assert.deepEqual(seek(0, 0xffffffff, 1), [S_OK, 12, 0], 'the high half is not read');
    assert.deepEqual(seek(0x80000000, 0, 1), [STG_E_SEEKERROR, 12, 0], 'before the start');
    assert.deepEqual(seek(-12 >>> 0, 0, 1), [S_OK, 0, 0]);
    seek(12, 0, 0);
    assert.deepEqual(seek(-13 >>> 0, 0, 1), [STG_E_SEEKERROR, 12, 0]);
    assert.deepEqual(seek(0x80000000 - 12, 0, 1), [S_OK, 0x80000000, 0]);
    assert.deepEqual(seek(0x80000000, 0, 0), [STG_E_SEEKERROR, 0x80000000, 0]);
    assert.deepEqual(seek(0x7fffffff, 0, 0), [S_OK, 0x7fffffff, 0]);
    assert.deepEqual(seek(9, 0, 1), [S_OK, 0x80000008, 0], 'on past 2 GiB');
    assert.deepEqual(seek(0x7fffffff, 0, 1), [S_OK, 7, 0], 'and round past 4 GiB');
    assert.deepEqual(seek(0, 0, 2), [S_OK, 12, 0]);

    assert.equal(call(stream, 'SetSize', [0, 0xffffffff]), S_OK, 'the size is the low half');
    assert.equal(call(stream, 'Stat', [STAT, 0]), S_OK);
    assert.equal(host.u32(STAT + 8), 0);
    assert.equal(host.u32(STAT), 0, 'and a memory stream has no name to report');
});

test('HGLOBAL CopyTo follows its source through growth and handles an overlapping clone', ()=>{
    const { host, fns, call } = setup();
    const original = host.heap.allocate(8);
    host.bytes.set([1, 2, 3, 4, 5, 6, 7, 8], original);
    assert.equal(fns.CreateStreamOnHGlobal.handler([original, 1, OUT]), S_OK);
    const stream = host.u32(OUT);
    assert.equal(call(stream, 'Clone', [OUT2]), S_OK);
    const clone = host.u32(OUT2);
    const { free } = host.heap;
    host.heap.free = address=>{
        if (address === original)
        {
            host.bytes.fill(0xcc, address, address + 8);
        }
        return free(address);
    };
    host.guest.snapshot = ()=>{ throw new Error('unexpected stream snapshot'); };
    assert.equal(call(clone, 'Seek', [9, 0, 0, 0]), S_OK);
    assert.equal(call(stream, 'CopyTo', [clone, 4, 0, COUNT, COUNT2]), S_OK);
    assert.equal(fns.GetHGlobalFromStream.handler([stream, OUT3]), S_OK);
    const block = host.u32(OUT3);
    assert.notEqual(block, original);
    assert.deepEqual([...host.bytes.subarray(block + 8, block + 13)], [0, 1, 2, 3, 4]);
    assert.equal(call(clone, 'Seek', [5, 0, 0, 0]), S_OK);
    assert.equal(call(stream, 'CopyTo', [clone, 4, 0, COUNT, COUNT2]), S_OK);
    assert.deepEqual([...host.bytes.subarray(block + 5, block + 9)], [5, 6, 7, 8]);
    assert.equal(host.u32(COUNT), 4);
    assert.equal(host.u32(COUNT2), 4);
});

test('a clone of a memory stream keeps the block after the original goes', ()=>{
    // ole32's hglobalstream tests release the stream made with
    // fDeleteOnRelease and go on writing and reading through its clone.
    const { host, fns, call } = setup();
    assert.equal(fns.CreateStreamOnHGlobal.handler([0, 1, OUT]), S_OK);
    const stream = host.u32(OUT);
    assert.equal(call(stream, 'Clone', [OUT2]), S_OK);
    const clone = host.u32(OUT2);
    assert.equal(fns.GetHGlobalFromStream.handler([stream, OUT]), S_OK);
    host.release(stream);
    assert.equal(call(clone, 'SetSize', [0x100, 0]), S_OK, 'the block is still there');
    assert.equal(fns.GetHGlobalFromStream.handler([clone, OUT]), S_OK);
    const block = host.u32(OUT);
    assert.ok(host.heap.block(block));
    host.release(clone);
    assert.equal(host.heap.block(block), null, 'freed with the last stream over it');
});

test('a memory stream whose block was freed reads nothing and cannot grow', ()=>{
    const { host, fns, call } = setup();
    const own = host.heap.allocate(8);
    host.bytes.fill(0x41, own, own + 8);
    assert.equal(fns.CreateStreamOnHGlobal.handler([own, 0, OUT]), S_OK);
    const stream = host.u32(OUT);
    host.heap.free(own);
    host.putU32(COUNT, 0xffffffff);
    assert.equal(call(stream, 'Read', [BUFFER, 8, COUNT]), S_OK);
    assert.equal(host.u32(COUNT), 0);
    assert.equal(call(stream, 'SetSize', [16, 0]) >>> 0, 0x8007000e, 'E_OUTOFMEMORY');
    assert.equal(call(stream, 'Write', [BUFFER, 8, COUNT]) >>> 0, 0x8007000e);
    assert.equal(host.u32(COUNT), 0);
});

test('a class travels through a stream, ours or the program\'s own', async()=>{
    const { host, fns, call, createDocfile, createStream } = setup();
    const root = createDocfile();
    const stream = createStream(root, 's');
    host.putGuid(GUID_AT, CLSID_A);
    assert.equal(fns.WriteClassStm.handler([stream, GUID_AT]), S_OK);
    assert.equal(call(stream, 'Seek', [0, 0, 0, 0]), S_OK);
    host.bytes.fill(0, GUID_AT, GUID_AT + 16);
    assert.equal(fns.ReadClassStm.handler([stream, GUID_AT]), S_OK);
    assert.equal(formatGuid(host.bytes.subarray(GUID_AT, GUID_AT + 16)), CLSID_A);
    assert.equal(fns.ReadClassStm.handler([stream, GUID_AT]), STG_E_READFAULT, 'at the end');

    assert.equal(fns.WriteClassStg.handler([root, GUID_AT]), S_OK);
    host.bytes.fill(0, GUID_AT, GUID_AT + 16);
    assert.equal(fns.ReadClassStg.handler([root, GUID_AT]), S_OK);
    assert.equal(formatGuid(host.bytes.subarray(GUID_AT, GUID_AT + 16)), CLSID_A);
    assert.equal(fns.ReadClassStg.handler([stream, GUID_AT]), E_INVALIDARG, 'not a storage');

    // A stream the program implemented: its Read and Write are called.
    /** @type {number[]} */
    const written = [];
    const guest = host.guestObject([
        ()=>0, ()=>1, ()=>0,
        ([, buffer, length, count])=>{
            host.bytes.set(parseGuid(CLSID_A) ?? [], buffer);
            host.putU32(count, Math.min(length, 16));
            return 0;
        },
        ([, buffer, length, count])=>{
            written.push(...host.bytes.subarray(buffer, buffer + length));
            host.putU32(count, length);
            return 0;
        },
    ]);
    host.putGuid(GUID_AT, CLSID_A);
    assert.equal(await fns.WriteClassStm.handler([guest, GUID_AT]), S_OK);
    assert.deepEqual(new Uint8Array(written), parseGuid(CLSID_A));
    host.bytes.fill(0, GUID_AT, GUID_AT + 16);
    assert.equal(await fns.ReadClassStm.handler([guest, GUID_AT]), S_OK);
    assert.equal(formatGuid(host.bytes.subarray(GUID_AT, GUID_AT + 16)), CLSID_A);
    assert.equal(host.heap.live.size, 0, 'the buffers lent to the guest were taken back');
});

test('an exception in a guest stream returns each temporary OLE block', async()=>{
    const { host, fns } = setup();
    const fail = ()=>{ throw new Error('call failed'); };
    const stream = host.guestObject([()=>0, ()=>1, ()=>0, fail, fail]);
    host.putGuid(GUID_AT, CLSID_A);
    const before = host.heap.live.size;
    await assert.rejects(async()=>fns.WriteClassStm.handler([stream, GUID_AT]), /call failed/);
    assert.equal(host.heap.live.size, before);
    await assert.rejects(async()=>fns.ReadClassStm.handler([stream, GUID_AT]), /call failed/);
    assert.equal(host.heap.live.size, before);
    await assert.rejects(async()=>fns.OleSaveToStream.handler([stream, stream]), /call failed/);
    assert.equal(host.heap.live.size, before);
    host.call = async()=>{ throw new Error('rejected'); };
    await assert.rejects(async()=>fns.WriteClassStm.handler([stream, GUID_AT]), /rejected/);
    assert.equal(host.heap.live.size, before);
});

test('a 64-bit stream the program made is called at its method\'s whole address', async()=>{
    // A vtable slot of a 64-bit process is a quadword: an entry read as its low
    // dword is another address.
    const { host, fns } = setup({ pointerSize: 8 });
    host.putU32(GUEST_OBJECT, GUEST_VTABLE);
    host.putU32(GUEST_OBJECT + 4, 0);
    for (let slot = 0; slot < 5; slot++)
    {
        host.putU32(GUEST_VTABLE + slot * 8, 0x5000 + slot * 0x10);
        host.putU32(GUEST_VTABLE + slot * 8 + 4, 1);
    }
    /** @type {number[]} */
    const entries = [];
    /** @type {any} */ (host).call = async(/** @type {number} */ entry)=>{
        entries.push(entry);
        return 0;
    };
    host.putGuid(GUID_AT, CLSID_A);
    await fns.WriteClassStm.handler([GUEST_OBJECT, GUID_AT]);
    assert.deepEqual(entries, [0x5000 + 4 * 0x10 + 2 ** 32], 'Write at its slot\'s eight bytes');
});

test('OleSaveToStream asks the object for its class and then lets it save', async()=>{
    const { host, fns, call, createDocfile, createStream, read } = setup();
    const root = createDocfile();
    const stream = createStream(root, 'object');
    const persist = host.guestObject([
        ()=>0, ()=>1, ()=>0,
        // GetClassID
        ([, out])=>{
            host.putGuid(out, CLSID_A);
            return 0;
        },
        ()=>S_FALSE,
        ()=>0,
        // Save(pStm, fClearDirty): writes its data through the stream.
        ([, pStm, clear])=>{
            assert.equal(pStm, stream);
            assert.equal(clear, 1);
            host.bytes.set(Uint8Array.of(0xaa, 0xbb), BUFFER + 0x800);
            return call(stream, 'Write', [BUFFER + 0x800, 2, 0]);
        },
        ()=>0,
    ]);
    assert.equal(await fns.OleSaveToStream.handler([persist, stream]), S_OK);
    assert.equal(host.guestCalls.length, 2);
    assert.equal(call(stream, 'Seek', [0, 0, 0, 0]), S_OK);
    const saved = read(stream, 100);
    assert.equal(saved.length, 18);
    assert.equal(formatGuid(saved.subarray(0, 16)), CLSID_A);
    assert.deepEqual(saved.subarray(16), Uint8Array.of(0xaa, 0xbb));

    // Loading it back: the class is the program's, and nothing here makes it.
    assert.equal(call(stream, 'Seek', [0, 0, 0, 0]), S_OK);
    host.putGuid(GUID_AT, '{00000109-0000-0000-C000-000000000046}');
    assert.equal(await fns.OleLoadFromStream.handler([stream, GUID_AT, OUT]), REGDB_E_CLASSNOTREG);
    assert.equal(host.u32(OUT), 0);
    assert.ok(host.reported.some(text=>text.includes(CLSID_A)));
    assert.equal(await fns.OleLoadFromStream.handler([stream, GUID_AT, OUT]), STG_E_READFAULT,
        'nothing left to read a class from');
});

test('the objects publish the documented tables, and identity holds through them', ()=>{
    const { host, call, createDocfile, createStream } = setup();
    const root = createDocfile();
    assert.deepEqual(host.methodNames(root), [
        ['QueryInterface', 12], ['AddRef', 4], ['Release', 4],
        ['CreateStream', 24], ['OpenStream', 24], ['CreateStorage', 24], ['OpenStorage', 28],
        ['CopyTo', 20], ['MoveElementTo', 20], ['Commit', 8], ['Revert', 4],
        ['EnumElements', 20], ['DestroyElement', 8], ['RenameElement', 12],
        ['SetElementTimes', 20], ['SetClass', 8], ['SetStateBits', 12], ['Stat', 12],
    ]);
    const stream = createStream(root, 's');
    assert.deepEqual(host.methodNames(stream), [
        ['QueryInterface', 12], ['AddRef', 4], ['Release', 4],
        ['Read', 16], ['Write', 16], ['Seek', 20], ['SetSize', 12], ['CopyTo', 24],
        ['Commit', 8], ['Revert', 4], ['LockRegion', 24], ['UnlockRegion', 24], ['Stat', 12],
        ['Clone', 8],
    ]);
    assert.equal(call(root, 'EnumElements', [0, 0, 0, OUT]), S_OK);
    assert.deepEqual(host.methodNames(host.u32(OUT)), [
        ['QueryInterface', 12], ['AddRef', 4], ['Release', 4],
        ['Next', 16], ['Skip', 8], ['Reset', 4], ['Clone', 8],
    ]);
    const record = host.registry.create('{7B5B0B8E-1F8C-4B36-9D1C-2A6D4E4B0011}');
    assert.equal(record, null, 'the private classes make nothing on their own');

    // ISequentialStream is the front of IStream, from the same object, and
    // the same interface publishes to the same pointer.
    const sequential = host.vtables.publish(host.objectAt(stream), IID_ISEQUENTIALSTREAM);
    assert.notEqual(sequential, 0);
    assert.equal(host.methodNames(sequential).length, 5);
    assert.equal(host.vtables.publish(host.objectAt(stream), IID_ISTREAM), stream);
    assert.equal(host.vtables.publish(host.objectAt(root), IID_ISTORAGE), root);
    assert.equal(host.vtables.publish(host.objectAt(root), IID_IENUMSTATSTG), 0);
});

test('a stream copies into another stream, ours or the program\'s', async()=>{
    const { host, call, createDocfile, createStream, write, read } = setup();
    const root = createDocfile();
    const source = createStream(root, 'from');
    write(source, Uint8Array.of(1, 2, 3, 4, 5, 6));
    const target = createStream(root, 'to');
    assert.equal(call(source, 'Seek', [1, 0, 0, 0]), S_OK);
    assert.equal(call(source, 'CopyTo', [target, 3, 0, COUNT, COUNT2]), S_OK);
    assert.equal(host.u32(COUNT), 3);
    assert.equal(host.u32(COUNT2), 3);
    assert.equal(call(source, 'CopyTo', [target, 0xffffffff, 0xffffffff, COUNT, COUNT2]), S_OK,
        'everything that is left');
    assert.equal(host.u32(COUNT), 2);
    assert.equal(call(target, 'Seek', [0, 0, 0, 0]), S_OK);
    assert.deepEqual(read(target, 10), Uint8Array.of(2, 3, 4, 5, 6));

    /** @type {number[]} */
    const written = [];
    const guest = host.guestObject([
        ()=>0, ()=>1, ()=>0, ()=>0,
        ([, buffer, length, count])=>{
            written.push(...host.bytes.subarray(buffer, buffer + length));
            host.putU32(count, length);
            return 0;
        },
    ]);
    assert.equal(call(source, 'Seek', [0, 0, 0, 0]), S_OK);
    assert.equal(await call(source, 'CopyTo', [guest, 4, 0, COUNT, COUNT2]), S_OK);
    assert.deepEqual(written, [1, 2, 3, 4]);
    assert.equal(host.u32(COUNT2), 4);
});

test('a docfile written by hand is what the objects read', ()=>{
    const { host, fns, call, read } = setup();
    const root = createRoot();
    const entry = { ...createRoot(), name: 'payload', kind: /** @type {'stream'} */ ('stream') };
    entry.data = Uint8Array.of(9, 8, 7);
    root.children.set('PAYLOAD', entry);
    host.files.files.set(PATH.toUpperCase(), serializeCompoundFile(root));
    host.putWide(NAME, PATH);
    assert.equal(fns.StgOpenStorage.handler([NAME, 0, RO, 0, 0, OUT]), S_OK);
    host.putWide(NAME, 'payload');
    assert.equal(call(host.u32(OUT), 'OpenStream', [NAME, 0, RO, 0, OUT2]), S_OK);
    assert.deepEqual(read(host.u32(OUT2), 10), Uint8Array.of(9, 8, 7));
});

test('StgOpenStorageEx opens a docfile as StgOpenStorage does, in the formats that are one', ()=>{
    // A compound file opens in STGFMT_STORAGE, STGFMT_DOCFILE and STGFMT_ANY;
    // STGFMT_FILE and an interface that is no IStorage are what is refused.
    const { host, fns, call, createDocfile } = setup();
    const root = createDocfile();
    assert.equal(host.release(root), 0);
    const IID_AT = 0x3300;
    host.putGuid(IID_AT, IID_ISTORAGE);
    host.putWide(NAME, PATH);
    const open = fns.StgOpenStorageEx;
    assert.equal(argBytesOf(open), 32);
    for (const format of [0, 4, 5])
    {
        host.putU32(OUT, 0xdeadbeef);
        assert.equal(open.handler([NAME, RO, format, 0, 0, 0, IID_AT, OUT]), S_OK, `${format}`);
        const storage = host.u32(OUT);
        assert.equal(call(storage, 'Stat', [STAT, STATFLAG_NONAME]), S_OK);
        assert.equal(host.u32(STAT + 4), STGTY_STORAGE);
        assert.equal(host.release(storage), 0);
    }
    host.putU32(OUT, 0xdeadbeef);
    assert.equal(open.handler([NAME, RO, 3, 0, 0, 0, IID_AT, OUT]), 0x80030057 | 0,
        'STGFMT_FILE: STG_E_INVALIDPARAMETER');
    assert.equal(host.u32(OUT), 0, 'the out-parameter is zeroed on failure');
    assert.equal(host.reported.length, 1);
    host.putGuid(IID_AT, IID_ISTREAM);
    assert.equal(open.handler([NAME, RO, 5, 0, 0, 0, IID_AT, OUT]), 0x80004002 | 0,
        'E_NOINTERFACE');
    host.putGuid(IID_AT, IID_ISTORAGE);
    host.putWide(NAME, 'C:\\App\\missing.stg');
    assert.equal(open.handler([NAME, RO, 5, 0, 0, 0, IID_AT, OUT]), STG_E_FILENOTFOUND);
    assert.equal(open.handler([NAME, RO, 5, 0, 0, 0, IID_AT, 0]), 0x80030009 | 0,
        'STG_E_INVALIDPOINTER');
});

test('a simple-mode docfile holds streams alone, each made once, and none shorter than 4096',
    ()=>{
        // storage32.c test_simple.
        const { host, fns } = setup();
        const SIMPLE = 0x8000000;
        const STREAM = 0x1800;
        const STATSTG_AT = 0x1900;
        host.putWide(NAME, PATH);
        assert.equal(fns.StgCreateDocfile.handler([NAME, SIMPLE | CREATE_MODE, 0, OUT]), S_OK);
        const storage = host.u32(OUT);
        host.putWide(NAME + 0x100, 'Stg');
        assert.equal(host.call_(storage, 'CreateStorage', [NAME + 0x100, RW, 0, 0, STREAM]),
            STG_E_INVALIDFUNCTION);
        host.putWide(NAME + 0x100, 'Small');
        assert.equal(host.call_(storage, 'CreateStream',
            [NAME + 0x100, RW | STGM.CREATE, 0, 0, STREAM]), STG_E_INVALIDFLAG);
        assert.equal(host.call_(storage, 'CreateStream', [NAME + 0x100, RW, 0, 0, STREAM]), S_OK);
        const stream = host.u32(STREAM);
        host.putWide(0x2000, 'foo');
        assert.equal(host.call_(stream, 'Write', [0x2000, 3, 0]), S_OK);
        assert.equal(host.call_(stream, 'Stat', [STATSTG_AT, 1]), S_OK);
        assert.equal(host.u32(STATSTG_AT + 8), 3, 'its size is where it has been written to');
        host.release(stream);
        host.release(storage);
        const small = host.document()?.children.get('SMALL');
        assert.equal(small?.data.length, 4096);
    });

test('a docfile opened direct single-writer is read beside it, and its writer holds a lock',
    ()=>{
        // storage32.c test_direct_swmr.
        const { host, fns } = setup();
        const SWMR = 0x400000;
        host.putWide(NAME, PATH);
        assert.equal(fns.StgCreateDocfile.handler([NAME, CREATE_MODE, 0, OUT]), S_OK);
        host.release(host.u32(OUT));
        assert.equal(fns.StgOpenStorage.handler(
            [NAME, 0, SWMR | STGM.READ | STGM_SHARE_DENY_NONE, 0, 0, OUT]), S_OK);
        const reader = host.objectAt(host.u32(OUT));
        assert.equal(reader?.interfaceFor('{0E6D4D92-6738-11CF-9608-00AA00680DB4}'), null);
        host.release(host.u32(OUT));
        assert.equal(fns.StgOpenStorage.handler(
            [NAME, 0, SWMR | STGM.READWRITE | STGM.SHARE_DENY_WRITE, 0, 0, OUT]), S_OK);
        assert.ok(host.objectAt(host.u32(OUT))
            ?.interfaceFor('{0E6D4D92-6738-11CF-9608-00AA00680DB4}'));
        host.release(host.u32(OUT));
    });

test('a memory stream over a moveable handle grows its block under the same handle', ()=>{
    // CreateStreamOnHGlobal of GlobalAlloc(GMEM_MOVEABLE): the handle is an
    // entry of kernel32's table, its block found and grown through it.
    const { host, fns, call } = setup();
    const memory = createGlobalMemory({
        allocate: bytes=>host.heap.allocate(bytes),
        free: address=>host.heap.free(address),
        block: address=>{
            const found = host.heap.block(address);
            return found ? { address, size: found.size } : null;
        },
        reallocate: (block, wanted)=>{
            const moved = host.heap.allocate(wanted);
            const kept = Math.min(block.size, wanted);
            host.bytes.copyWithin(moved, block.address, block.address + kept);
            host.heap.free(block.address);
            return moved;
        },
        zero: (address, length)=>host.bytes.fill(0, address, address + length),
        guest: guestOver(host.bytes),
        setLastError: ()=>{},
        userInfo: new Map(),
    });
    /** @type {any} */ (host).globalMemory = ()=>memory;

    const handle = memory.global.allocate(0x2, 3);
    assert.equal(handle % 8, 4, 'a moveable handle');
    host.bytes.set(Uint8Array.of(7, 8, 9), memory.pointer(handle));
    assert.equal(fns.CreateStreamOnHGlobal.handler([handle, 0, OUT]), S_OK);
    const stream = host.u32(OUT);
    assert.equal(call(stream, 'Read', [BUFFER, 10, COUNT]), S_OK);
    assert.equal(host.u32(COUNT), 3, 'the handle\'s block is the stream');
    assert.deepEqual(host.bytes.slice(BUFFER, BUFFER + 3), Uint8Array.of(7, 8, 9));

    const data = new Uint8Array(500).map((_, index)=>index & 0xff);
    host.bytes.set(data, BUFFER);
    assert.equal(call(stream, 'Write', [BUFFER, data.length, COUNT]), S_OK);
    assert.equal(fns.GetHGlobalFromStream.handler([stream, OUT2]), S_OK);
    assert.equal(host.u32(OUT2), handle, 'the same handle after it grew');
    const at = memory.pointer(handle);
    assert.deepEqual(host.bytes.slice(at + 3, at + 503), data, 'its block holds the bytes');
    host.release(stream);
    assert.ok(memory.has(handle), 'kept, as asked');

    assert.equal(fns.CreateStreamOnHGlobal.handler([0, 1, OUT]), S_OK);
    const made = host.u32(OUT);
    assert.equal(fns.GetHGlobalFromStream.handler([made, OUT2]), S_OK);
    assert.equal(host.u32(OUT2) % 8, 4, 'one it makes is moveable, as Windows makes it');
    assert.equal(call(made, 'Write', [BUFFER, 0, COUNT]), S_OK, 'nothing written into nothing');
    host.release(made);
});

test('a 64-bit program\'s storages and streams are handed out whole, both halves', ()=>{
    const { host, fns, call } = setup({ pointerSize: 8 });
    const g = host.guest;
    /** An out the callee is to fill whole: both halves set first. @param {number} at */
    const dirty = at=>{
        g.fill(at, 0xff, 8);
        return at;
    };
    host.putWide(NAME, PATH);
    assert.equal(fns.StgCreateDocfile.handler([NAME, CREATE_MODE, 0, dirty(OUT)]), S_OK);
    const root = g.ptr(OUT);
    assert.equal(g.u32(OUT + 4), 0, 'the IStorage\'s high half');
    host.putWide(NAME + 0x100, 'one');
    assert.equal(call(root, 'CreateStream', [NAME + 0x100, CREATE_MODE & ~STGM.CREATE, 0, 0,
        dirty(OUT2)]), S_OK);
    assert.equal(g.u32(OUT2 + 4), 0, 'the IStream\'s');
    assert.equal(call(g.ptr(OUT2), 'Clone', [dirty(OUT3)]), S_OK);
    assert.equal(g.u32(OUT3 + 4), 0, 'the clone\'s');
});

test('a commit on a full disk is STG_E_MEDIUMFULL, the file as the last commit left it', ()=>{
    const { host, call, createDocfile, createStream, write } = setup();
    const root = createDocfile();
    write(createStream(root, 'First'), Uint8Array.of(1, 2, 3));
    assert.equal(call(root, 'Commit', [0]), S_OK);
    const committed = host.files.files.get(PATH.toUpperCase());
    write(createStream(root, 'Second'), new Uint8Array(9000).fill(7));
    const whole = host.files.write;
    host.files.write = ()=>{
        throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
    };
    assert.equal(call(root, 'Commit', [0]), 0x80030070 | 0);
    assert.deepEqual(host.files.files.get(PATH.toUpperCase()), committed);
    host.files.write = whole;
    assert.equal(call(root, 'Commit', [0]), S_OK, 'and once there is room it is kept');
    assert.equal(host.document()?.children.get('SECOND')?.data.length, 9000);
});
