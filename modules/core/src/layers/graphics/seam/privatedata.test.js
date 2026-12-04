/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Private data holding one of the program's own objects: its AddRef and
 * Release are called as Windows calls them (Wine's d3d8 and d3d9
 * test_fpu_setup, test_private_data).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D_PRIVATE_DATA, createPrivateData } from './privatedata.js';
import { portOver, withPointers } from '../../memory/pointers.fixture.js';

const GUID = 0x100;
/** The program's object: its table at 0x200, AddRef at 0x1000, Release at 0x1100. */
const OBJECT = 0x300;
const OTHER = 0x340;
const SIZE_AT = 0x400;
const OUT = 0x404;
const ADD_REF = 0x1000;
const RELEASE = 0x1100;
const THREAD = { name: 'main' };

function harness(){
    const bytes = new Uint8Array(0x2000);
    const view = new DataView(bytes.buffer);
    const memory = {
        guest: portOver(bytes),
        /** @param {number} at @param {number} length */
        readMemory: (at, length)=>bytes.slice(at, at + length),
        /** @param {number} at @param {Uint8Array} data */
        writeMemory: (at, data)=>bytes.set(data, at),
        /** @param {number} at */
        readU32: at=>view.getUint32(at, true),
        /** @param {number} at @param {number} value */
        writeU32: (at, value)=>view.setUint32(at, value >>> 0, true),
    };
    bytes.set(Uint8Array.from({ length: 16 }, (_, i)=>i + 1), GUID);
    memory.writeU32(0x200 + 4, ADD_REF);
    memory.writeU32(0x200 + 8, RELEASE);
    memory.writeU32(OBJECT, 0x200);
    memory.writeU32(OTHER, 0x200);
    /** @type {string[]} */
    const heard = [];
    /** @type {((thread: unknown) => unknown)[]} */
    const owed = [];
    const data = createPrivateData({
        memory,
        publisher: { objectAt: ()=>null, adapterFor: ()=>null,
            owe: (/** @type {(thread: unknown) => unknown} */ call)=>owed.push(call) },
        rules: D3D_PRIVATE_DATA,
        callGuest: async({ entry, args, thread })=>{
            assert.equal(thread, THREAD, 'on the calling thread');
            heard.push(`${entry === ADD_REF ? 'AddRef' : 'Release'} ${args[0].toString(16)}`);
            return 1;
        },
        currentThread: ()=>THREAD,
    });
    return { data, memory, heard, owed };
}

test('an interface entry of the program\'s own holds it by its AddRef, and lets go by Release',
    async()=>{
        const { data, memory, heard } = harness();
        const surface = {};
        const IUNKNOWN = 1;
        const { SetPrivateData, GetPrivateData, FreePrivateData } = data.methods;
        assert.equal(await SetPrivateData(surface, [GUID, OBJECT, 4, IUNKNOWN]), 0);
        assert.deepEqual(heard.splice(0), ['AddRef 300']);
        assert.equal(await SetPrivateData(surface, [GUID, OTHER, 4, IUNKNOWN]), 0);
        assert.deepEqual(heard.splice(0), ['AddRef 340', 'Release 300'],
            'the new one held before the old one goes');
        memory.writeU32(SIZE_AT, 4);
        assert.equal(await GetPrivateData(surface, [GUID, OUT, SIZE_AT]), 0);
        assert.equal(memory.readU32(OUT), OTHER);
        assert.deepEqual(heard.splice(0), ['AddRef 340'], 'a read hands the caller a reference');
        assert.equal(await FreePrivateData(surface, [GUID]), 0);
        assert.deepEqual(heard.splice(0), ['Release 340']);
    });

test('an object that goes owes the program its entries\' Releases, made after its own', async()=>{
    const { data, heard, owed } = harness();
    const backBuffer = { destroyed: false };
    const texture = { destroyed: false };
    await data.methods.SetPrivateData(backBuffer, [GUID, OBJECT, 4, 1]);
    await data.methods.SetPrivateData(texture, [GUID, OTHER, 4, 1]);
    heard.length = 0;
    data.released(texture);
    assert.deepEqual(heard, [], 'nothing called while the object goes');
    assert.equal(owed.length, 1);
    await owed.shift()?.(THREAD);
    assert.deepEqual(heard.splice(0), ['Release 340']);
    // The device going takes the back buffer it kept with it.
    data.sweep(holder=>holder === backBuffer);
    await owed.shift()?.(THREAD);
    assert.deepEqual(heard.splice(0), ['Release 300']);
    assert.equal(owed.length, 0);
});

test('the bytes an entry is given are kept in the heap, and go back with the entry and the '
    + 'object', async()=>{
    // Direct3D keeps them in the process's own memory: no host copy of them.
    const bytes = new Uint8Array(0x10000);
    const memory = withPointers({
        readMemory: (/** @type {number} */ at, /** @type {number} */ length)=>
            bytes.slice(at, at + length),
        writeMemory: (/** @type {number} */ at, /** @type {Uint8Array} */ data)=>
            bytes.set(data, at),
        window: (/** @type {number} */ at, /** @type {number} */ length)=>
            bytes.subarray(at, at + length),
    });
    /** @type {Map<number, number>} */
    const live = new Map();
    let next = 0x8000;
    const data = createPrivateData({
        memory,
        publisher: { objectAt: ()=>null, adapterFor: ()=>null },
        rules: D3D_PRIVATE_DATA,
        heap: { allocate: bytes2=>{
            const at = next;
            next += 0x100;
            live.set(at, bytes2);
            return at;
        }, free: at=>void live.delete(at) },
    });
    bytes.set(Uint8Array.from({ length: 16 }, (_, i)=>i + 1), GUID);
    bytes.set([1, 2, 3, 4, 5, 6], 0x400);
    const surface = {};
    const { SetPrivateData, GetPrivateData, FreePrivateData } = data.methods;
    assert.equal(await SetPrivateData(surface, [GUID, 0x400, 6, 0]), 0);
    const [[block]] = [...live];
    assert.deepEqual([...bytes.subarray(block, block + 6)], [1, 2, 3, 4, 5, 6], 'in the heap');
    bytes.fill(0, 0x400, 0x406);
    new DataView(bytes.buffer).setUint32(0x500, 6, true);
    assert.equal(await GetPrivateData(surface, [GUID, 0x600, 0x500]), 0);
    assert.deepEqual([...bytes.subarray(0x600, 0x606)], [1, 2, 3, 4, 5, 6], 'read from there');
    assert.equal(await FreePrivateData(surface, [GUID]), 0);
    assert.equal(live.size, 0, 'freed with its entry');
    assert.equal(await SetPrivateData(surface, [GUID, 0x400, 6, 0]), 0);
    data.released(surface);
    assert.equal(live.size, 0, 'and with its object');
});
