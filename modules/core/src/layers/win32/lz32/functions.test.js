/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heapGuest, heapOver, readIntoPieces } from '../common/guest.fixture.js';
import { createLzFunctions } from './functions.js';
import { argBytesOf } from '../../../system/signature.js';

const OF_READ = 0x0000;
const OF_CREATE = 0x1000;
const OF_EXIST = 0x4000;
const LZERROR_BADINHANDLE = -1;

/**
 * "abcabcabc" the way COMPRESS.EXE writes it: a header naming the expanded
 * length and the character taken off the name, three literals, then one
 * reference back to them.
 */
const PACKED = new Uint8Array([
    0x53, 0x5a, 0x44, 0x44, 0x88, 0xf0, 0x27, 0x33, 0x41, 0x4c, 9, 0, 0, 0,
    0b00000111, 0x61, 0x62, 0x63, 0xf0, 0xf3,
]);

/**
 * @param {Record<string, Uint8Array>} initial
 * @param {number} [size]  of the guest's memory: its heap is past 0x2000
 * @param {boolean} [full]
 */
function setup(initial, size = 0x4000, full = false){
    /** @type {Map<string, Uint8Array>} */
    const store = new Map(
        Object.entries(initial).map(([path, bytes])=>[path.toLowerCase(), bytes]));
    const memory = new Uint8Array(size);
    const heap = heapOver(0x2000, size);
    /** The longest run of bytes one write carried. */
    const writes = { largest: 0 };
    const host = {
        guest: heapGuest(memory),
        heap,
        files: {
            /** @param {string} path */
            stat(path){
                const bytes = store.get(path.toLowerCase());
                return bytes ? { exists: true, isDirectory: false, size: bytes.length } : null;
            },
            /** @param {string} path @param {{ create?: boolean, truncate?: boolean }} mode */
            open(path, mode){
                const key = path.toLowerCase();
                if (!store.has(key) && !mode.create)
                {
                    return null;
                }
                if (mode.truncate || !store.has(key))
                {
                    store.set(key, new Uint8Array(0));
                }
                return { key };
            },
            read: ()=>{
                throw new Error('a whole-file copy');
            },
            readInto: readIntoPieces(node=>/** @type {Uint8Array} */ (store.get(node.key))),
            /** @param {{ key: string }} node @param {number} offset @param {Uint8Array} bytes */
            write(node, offset, bytes){
                if (full && bytes.length)
                {
                    throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
                }
                writes.largest = Math.max(writes.largest, bytes.length);
                const held = /** @type {Uint8Array} */ (store.get(node.key));
                const grown = new Uint8Array(Math.max(held.length, offset + bytes.length));
                grown.set(held);
                grown.set(bytes, offset);
                store.set(node.key, grown);
                return bytes.length;
            },
            close(){},
            /** @param {string} path */
            remove: path=>store.delete(path.toLowerCase()),
        },
    };
    const fns = createLzFunctions(host);
    let next = 0x100;
    /** @param {string} text */
    const plant = text=>{
        const at = next;
        for (let i = 0; i < text.length; i++)
        {
            memory[at + i] = text.charCodeAt(i);
        }
        memory[at + text.length] = 0;
        next = at + text.length + 1;
        return at;
    };
    return { fns, memory, store, plant, heap, writes, files: host.files };
}

test('a compressed source is copied expanded into a created destination', ()=>{
    const { fns, memory, store, plant } = setup({ 'C:\\TEMP\\SETUP.DL_': PACKED });
    const OFSTRUCT = 0x1000;
    const source = fns.LZOpenFileA.handler([plant('C:\\TEMP\\SETUP.DL_'), OFSTRUCT, OF_READ]);
    assert.ok(source > 0);
    assert.equal(memory[OFSTRUCT], 136, 'the OFSTRUCT is filled: its own size first');
    const destination = fns.LZOpenFileA.handler(
        [plant('C:\\TEMP\\SETUP.DLL'), OFSTRUCT, OF_CREATE]);
    assert.ok(destination > 0);
    assert.equal(fns.LZCopy.handler([source, destination]), 9);
    assert.equal(new TextDecoder().decode(store.get('c:\\temp\\setup.dll')), 'abcabcabc');
    fns.LZClose.handler([source]);
    fns.LZClose.handler([destination]);
    assert.equal(fns.LZCopy.handler([source, destination]), LZERROR_BADINHANDLE >>> 0,
        'a closed handle is no handle');
});

test('LZCopy expands a source as it reads it and writes it as it expands, holding neither', ()=>{
    // A reader of the whole source and its whole expansion took both sizes of
    // the program's memory, and failed where a bottle had no room for them.
    const text = Uint8Array.from({ length: (1 << 20) + 5000 }, (_, at)=>0x41 + at % 26);
    const packed = new Uint8Array(14 + Math.ceil(text.length / 8) * 9);
    packed.set(PACKED.subarray(0, 10));
    new DataView(packed.buffer).setUint32(10, text.length, true);
    let at = 14;
    for (let from = 0; from < text.length; from += 8)
    {
        packed[at++] = 0xff;
        packed.set(text.subarray(from, from + 8), at);
        at += 8;
    }
    const { fns, store, plant, heap, writes } = setup({ 'C:\\BIG.DA_': packed.subarray(0, at),
        'C:\\RAW.DAT': text });
    heap.allocate = ()=>assert.fail('a block of the program heap');
    const OFSTRUCT = 0x1000;
    for (const name of ['C:\\BIG.DA_', 'C:\\RAW.DAT'])
    {
        const source = fns.LZOpenFileA.handler([plant(name), OFSTRUCT, OF_READ]);
        const target = fns.LZOpenFileA.handler([plant('C:\\BIG.OUT'), OFSTRUCT, OF_CREATE]);
        assert.equal(fns.LZCopy.handler([source, target]), text.length, name);
        assert.ok(Buffer.from(/** @type {Uint8Array} */ (store.get('c:\\big.out'))).equals(text));
        assert.ok(writes.largest <= 0x10000, `${writes.largest} bytes written at once`);
    }
});

test('a name that is not there is tried with an underscore; an existence check says which', ()=>{
    const { fns, memory, plant } = setup({ 'C:\\TEMP\\SETUP.DL_': PACKED });
    const OFSTRUCT = 0x1000;
    assert.equal(fns.LZOpenFileA.handler([plant('C:\\TEMP\\SETUP.DLL'), OFSTRUCT, OF_EXIST]), 1);
    const found = new TextDecoder().decode(memory.subarray(OFSTRUCT + 8, OFSTRUCT + 8 + 17));
    assert.equal(found, 'C:\\TEMP\\SETUP.DL_');
    assert.equal(fns.LZOpenFileA.handler([plant('C:\\TEMP\\OTHER.DLL'), OFSTRUCT, OF_READ]),
        LZERROR_BADINHANDLE);
    const OUT = 0x1800;
    assert.equal(fns.GetExpandedNameA.handler([plant('C:\\TEMP\\SETUP.DL_'), OUT]), 1);
    assert.equal(new TextDecoder().decode(memory.subarray(OUT, OUT + 17)), 'C:\\TEMP\\SETUP.DLL');
});

test('names in the upper half of the ANSI page keep their bytes, the header\'s letter too', ()=>{
    // 0x80 is the euro sign in Windows-1252 and 0x99 the trade mark: a path
    // read in that page goes back into the OFSTRUCT and GetExpandedNameA's
    // answer in it, and the letter the header kept is a byte of the same page.
    const packed = PACKED.slice();
    packed[9] = 0x99;
    const { fns, memory } = setup({ 'C:\\\u20ac\\SETUP.DL_': packed });
    const name = 0x100;
    memory.set([0x43, 0x3a, 0x5c, 0x80, 0x5c, ...[...'SETUP.DL_'].map(c=>c.charCodeAt(0)), 0],
        name);
    const OFSTRUCT = 0x1000;
    assert.ok(fns.LZOpenFileA.handler([name, OFSTRUCT, OF_READ]) > 0);
    assert.deepEqual([...memory.subarray(OFSTRUCT + 8, OFSTRUCT + 13)],
        [0x43, 0x3a, 0x5c, 0x80, 0x5c]);
    const OUT = 0x1800;
    assert.equal(fns.GetExpandedNameA.handler([name, OUT]), 1);
    assert.deepEqual([...memory.subarray(OUT, OUT + 15)],
        [0x43, 0x3a, 0x5c, 0x80, 0x5c, ...[...'SETUP.DL'].map(c=>c.charCodeAt(0)), 0x99, 0]);
});

test('LZOpenFileW opens a UTF-16 name as LZOpenFileA does, its OFSTRUCT path in ANSI', ()=>{
    const { fns, memory } = setup({ 'C:\\TEMP\\SETUP.DL_': PACKED });
    const name = 0x1800;
    const text = 'C:\\TEMP\\SETUP.DLL';
    for (let i = 0; i <= text.length; i++)
    {
        memory[name + i * 2] = i < text.length ? text.charCodeAt(i) : 0;
        memory[name + i * 2 + 1] = 0;
    }
    const OFSTRUCT = 0x1000;
    assert.equal(fns.LZOpenFileW.handler([name, OFSTRUCT, OF_EXIST]), 1,
        'found through the underscore spelling');
    assert.equal(String.fromCharCode(...memory.subarray(OFSTRUCT + 8, OFSTRUCT + 25)),
        'C:\\TEMP\\SETUP.DL_');
    assert.ok(fns.LZOpenFileW.handler([name, OFSTRUCT, OF_READ]) > 0);
});

test('every function declares the stack its arguments occupy', ()=>{
    const { fns } = setup({});
    assert.deepEqual(
        Object.fromEntries(Object.entries(fns).map(([name, entry])=>[name, argBytesOf(entry)])),
        { LZOpenFileA: 12, LZOpenFileW: 12, LZCopy: 8, LZClose: 4, GetExpandedNameA: 8 });
});

test('LZCopy reports LZERROR_WRITE on a full disk and takes no memory of the program', ()=>{
    const { fns, plant, heap } = setup({ 'C:\\setup.dl_': PACKED }, undefined, true);
    const source = fns.LZOpenFileA.handler([plant('C:\\setup.dl_'), 0x1000, OF_READ]);
    const target = fns.LZOpenFileA.handler([plant('C:\\setup.dll'), 0x1000, OF_CREATE]);
    assert.equal(fns.LZCopy.handler([source, target]), -4 >>> 0);
    assert.equal(heap.live.size, 0);
});

test('LZCopy of a source that ends before its size is LZERROR_READ, not a padded copy', ()=>{
    for (const bytes of [PACKED, Uint8Array.of(1, 2, 3, 4)])
    {
        const { fns, plant, files } = setup({ 'C:\\a.dl_': bytes });
        const { stat } = files;
        files.stat = path=>{
            const entry = stat(path);
            return entry && { ...entry, size: entry.size + 5 };
        };
        const source = fns.LZOpenFileA.handler([plant('C:\\a.dl_'), 0x1000, OF_READ]);
        const target = fns.LZOpenFileA.handler([plant('C:\\a.dll'), 0x1000, OF_CREATE]);
        assert.equal(fns.LZCopy.handler([source, target]), -3 >>> 0);
    }
});
