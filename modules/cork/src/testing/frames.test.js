/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAGE, ownLayout, pagesFor, tablesSize } from '../runtime/layout.js';
import { placeFrames, readPlaced, scrambleFrames, writePlaced } from './frames.js';

test('a range is read and written where each of its bytes lies, across frames in any order', ()=>{
    const layout = ownLayout({ ramSize: 16 * PAGE, ramBase: PAGE });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const bytes = new Uint8Array(memory.buffer);
    const place = placeFrames(memory, layout);
    for (const seed of [0, 7, 11])
    {
        if (seed > 0)
        {
            scrambleFrames(memory, layout, seed);
        }
        const lies = (/** @type {number} */ address)=>layout.ramBase + place(address);
        for (let at = 0; at < layout.ramSize; at++)
        {
            bytes[lies(at)] = Math.imul(at, 0x9e3779b1) >>> 24;
        }
        for (const [address, length] of [[0, 1], [PAGE - 1, 2], [5, 3 * PAGE], [PAGE, PAGE],
            [2 * PAGE - 3, 6], [3 * PAGE + 9, 0]])
        {
            const read = readPlaced(bytes, layout.ramBase, place, address, length);
            assert.equal(read.length, length);
            assert.equal(read.findIndex((byte, i)=>byte !== bytes[lies(address + i)]), -1,
                `seed ${seed}: ${length} bytes at ${address}`);
            // Written changed, and nothing beside the range with it.
            const before = Uint8Array.from(bytes);
            writePlaced(bytes, layout.ramBase, place, address, Array.from(read, byte=>byte ^ 0xff));
            for (let i = 0; i < length; i++)
            {
                before[lies(address + i)] ^= 0xff;
            }
            assert.equal(Buffer.compare(before, bytes), 0, `seed ${seed}: written at ${address}`);
        }
    }
});
