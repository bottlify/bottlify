/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { widenBounds, widenGuestBounds } from './index-bounds.js';
import { portOver } from '../../memory/pointers.fixture.js';

/** @param {number} seed */
const random = seed=>()=>{
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) / 0x1000000;
};

/**
 * The bounds by the definition: every index on its own.
 *
 * @param {Uint8Array} bytes @param {number} from @param {number} size @param {number} count
 */
function byDefinition(bytes, from, size, count){
    let min = -1;
    let max = 0;
    for (let k = 0; k < count; k++)
    {
        let index = 0;
        for (let byte = size - 1; byte >= 0; byte--)
        {
            index = index * 256 + bytes[from + k * size + byte];
        }
        min = min < 0 ? index : Math.min(min, index);
        max = Math.max(max, index);
    }
    return { min, max };
}

test('a list of indices has the bounds of its indices at any width, alignment and length, in'
    + ' one piece or split between pages', ()=>{
    const next = random(11);
    for (let round = 0; round < 1500; round++)
    {
        // Views that begin anywhere in their buffer, whose length is no whole number of words.
        const buffer = next() < 0.5 ? new ArrayBuffer(0x4003) : new SharedArrayBuffer(0x4003);
        const bytes = new Uint8Array(buffer, Math.floor(next() * 4));
        const size = [1, 2, 4][Math.floor(next() * 3)];
        const count = 1 + Math.floor(next() * (next() < 0.5 ? 40 : 2000));
        const from = Math.floor(next() * (bytes.length - count * size + 1));
        // The outermost indices anywhere, the first and the last among them; past 2^31 too.
        const low = next() * 0.5;
        const span = next() * 0.5;
        const top = 256 ** size;
        for (let k = 0; k < count; k++)
        {
            let index = Math.floor((low + next() * span) * top);
            for (let byte = 0; byte < size; byte++)
            {
                bytes[from + k * size + byte] = index % 256;
                index = Math.floor(index / 256);
            }
        }
        const expected = byDefinition(bytes, from, size, count);
        const where = `round ${round}: ${count} of ${size} from ${bytes.byteOffset}+${from}`;
        const whole = { min: -1, max: 0 };
        widenBounds(bytes, from, size, count, whole);
        assert.deepEqual(whole, expected, where);
        const inGuest = { min: -1, max: 0 };
        widenGuestBounds(portOver(bytes), from, size, count, inGuest);
        assert.deepEqual(inGuest, expected, `${where}, in guest memory`);
        // Bounds already found are widened, never narrowed.
        const wider = { min: Math.floor(expected.min / 2), max: expected.max + 1 };
        const kept = { ...wider };
        widenBounds(bytes, from, size, count, kept);
        assert.deepEqual(kept, wider, `${where}, widened`);
    }
});
