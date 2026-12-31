/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readsKept, coveredBy }
    from '../../modules/core/src/layers/graphics/remote/capture-memory.js';

test('Crysis pitched reads validate every visible A8 byte, including a missing last texel', ()=>{
    const start = 0x1571648a, row = 11, pitch = 1024, height = 18;
    const length = (height - 1) * pitch + row;
    /** @type {any[]} */
    const ranges = [];
    /** @type {any[]} */
    const missing = [];
    for (let i = 0; i < height; i++)
    {
        const at = start + i * pitch;
        ranges.push(at, at + row);
    }
    const backing = new Uint8Array(length).fill(0xff);
    /** @type {any} */
    const memory = {
        window: ()=>backing,
        /** @param {any} address @param {any} size @param {any} out @param {number} offset */
        readInto(address, size, out, offset){
            assert.equal(address, start + offset);
            assert.equal(size, row);
            out.set(backing.subarray(offset, offset + size), offset);
        },
    };
    const read = readsKept(memory, ()=>/** @type {any} */ (({
        reads(/** @type {any} */ _, /** @type {number} */ address, /** @type {number} */ size){
            if (!coveredBy(ranges, ranges.length, address, size))
            {
                missing.push([address, size]);
            }
        },
    })));
    const bytes = read.window(start, length, pitch, row);
    assert.deepEqual(missing, []);
    assert.equal(bytes.length, length);
    assert.equal(bytes.filter((/** @type {any} */ x)=>x === 255).length, row * height);
    assert.equal(bytes.at(-1), 255);
    ranges[ranges.length - 1]--;
    read.window(start, length, pitch, row);
    assert.deepEqual(missing.splice(0), [[start + length - row, row]]);
    assert.equal(read.window(start, length), backing);
    assert.deepEqual(missing, [[start, length]]);
    assert.equal(readsKept(memory, ()=>null).window(start, length, pitch, row), backing);
});
