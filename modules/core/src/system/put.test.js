/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putAt, putPart } from './put.js';

/** A put that writes into an array of `size`, taking parts as they are or as views of them.
 * @param {number} size @param {boolean} whole */
function target(size, whole){
    const into = new Uint8Array(size);
    let views = 0;
    /** @type {import('./put.js').Put} */
    const put = (bytes, at)=>{
        views++;
        into.set(bytes, at);
    };
    if (whole)
    {
        put.part = (bytes, from, length, at)=>{
            for (let i = 0; i < length; i++)
            {
                into[at + i] = bytes[from + i];
            }
        };
    }
    return { into, put, views: ()=>views };
}

test('a part lands the same handed with its place as handed in a view, shifted or not', ()=>{
    const bytes = Uint8Array.from({ length: 64 }, (_, i)=>i * 5 + 1);
    let seed = 3;
    const random = (/** @type {number} */ below)=>{
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
        return (seed >>> 8) % below;
    };
    for (let round = 0; round < 400; round++)
    {
        const [placed, viewed] = [target(320, true), target(320, false)];
        const by = random(3) * random(60);
        const from = random(64);
        const length = round % 7 === 0 ? 64 - from : random(65 - from);
        const at = random(100);
        for (const { put } of [placed, viewed])
        {
            putPart(putAt(put, by), bytes, from, length, at);
        }
        assert.deepEqual(placed.into, viewed.into, `${from}+${length} at ${by}+${at}`);
        assert.equal(placed.views(), 0, 'no view of it made');
    }
});
