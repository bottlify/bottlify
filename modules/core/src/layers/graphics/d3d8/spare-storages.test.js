/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many storages a device's dynamic buffers may have together, and that one given back is the
 * heap's again and makes room for another (`DeviceBuffer`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDirect3D9 } from '../d3d9/device.js';
import { D3DSWAPEFFECT } from '../d3d9/constants.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { spareStorages } from './spare-storages.js';

const MB = 1 << 20;
const DYNAMIC = 0x200;

test('storages beyond three are 32 MB of a device together, and one given back makes room', ()=>{
    let next = 0x10000;
    /** @type {number[]} */
    const freed = [];
    /** @type {any} */
    const out = {};
    createDirect3D9({ ...deviceRooms(), allocate: (/** @type {number} */ bytes)=>{
        const at = next;
        next += bytes;
        return at;
    }, free: (/** @type {number} */ at)=>void freed.push(at) }).CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 64,
        backBufferHeight: 64, backBufferFormat: 21, windowed: true }, out);
    /** @param {number} length @returns {any} */
    const made = length=>{
        assert.equal(out.device.CreateVertexBuffer(length, DYNAMIC, 0, 0, out), 0);
        const { buffer } = out;
        while (buffer.AddStorage() !== 0);
        return buffer;
    };
    const held = made(4 * MB);
    assert.equal(held.storages.length, 3, 'three of any length');
    const small = Array.from({ length: 7 }, ()=>made(MB));
    assert.deepEqual(small.map(one=>one.storages.length), [8, 8, 8, 8, 8, 8, 5]);
    const [first, last] = [small[0], small[6]];
    freed.length = 0;
    const [one, two] = first.storages;
    assert.equal(first.DropStorage(one), false, 'the first stays');
    first.Rename(two);
    assert.equal(first.DropStorage(two), false, 'and the one it is on');
    const spare = first.storages[5];
    assert.equal(first.DropStorage(spare), true);
    assert.equal(first.DropStorage(spare), false);
    assert.deepEqual(freed, [spare]);
    assert.notEqual(last.AddStorage(), 0);
    assert.equal(last.AddStorage(), 0);
    // A buffer's end gives its share back.
    small[1].release();
    assert.equal(freed.length, 9);
    assert.equal(small[1].DropStorage(small[1].storages[3]), false, 'gone already');
    assert.deepEqual([last.AddStorage(), last.AddStorage(), last.AddStorage()].map(at=>at !== 0),
        [true, true, false]);
    for (const buffer of [...small, held])
    {
        buffer === small[1] || buffer.release();
    }
    const { count, bytes, more, mostMore } = spareStorages;
    assert.deepEqual([count, bytes, more, mostMore], [0, 0, 0, 32 * MB]);
});
