/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `framesHome` reads a table of 4-byte entries by halves: what it answers and keeps is what the
 * entries say read whole, one by one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRAME_OUT, frameBits, frameDelta, isUnmapped } from '@bottlify/cellar';
import { frameTableOf, framesHome, nullFrameOf } from './layout.js';
import { random } from '../testing/sequences.js';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';

const FRAMES = 1024, RUN_FRAMES = 700, RUN_BASE = 0x9a30000;

/** @param {4 | 8} entryBytes */
function tableOf(entryBytes){
    const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
    const layout = /** @type {any} */ ({ tables: 0x10000, mmu: 0x10000, ramBase: 0,
        ramSize: FRAMES * 0x10000, space: FRAMES * 0x10000, entryBytes, runBase: RUN_BASE,
        runSize: RUN_FRAMES * 0x10000 });
    return { memory, layout, table: frameTableOf(memory, layout), nullFrame: nullFrameOf(layout) };
}

/** As every entry read whole says. @param {ReturnType<typeof tableOf>} of @param {Set<number>} off */
function wanted({ table, nullFrame }, off){
    let home = 0;
    for (let frame = 0; frame < table.length; frame++)
    {
        const none = isUnmapped(table, frame, nullFrame);
        if ((frameBits(table, frame) & FRAME_OUT) !== 0 && !none)
        {
            continue;
        }
        if (!none && (frame >= RUN_FRAMES || frameDelta(table, frame) !== RUN_BASE))
        {
            off.add(frame);
        }
        else
        {
            home += off.delete(frame) ? 1 : 0;
        }
    }
    return home;
}

for (const entryBytes of /** @type {const} */ ([4, 8]))
{
    test(`frames come home as their whole entries say, ${entryBytes} bytes each`, ()=>{
        const next = random(entryBytes);
        const of = tableOf(entryBytes);
        const { memory, layout, table, nullFrame } = of;
        const kept = new Int32Array(table.length / 32), off = new Set();
        let came = 0;
        for (let look = 0; look < 60; look++)
        {
            for (let k = 0; k < (look === 0 ? table.length : 200); k++)
            {
                const frame = look === 0 ? k : Math.floor(next() * table.length);
                // Home, the null frame's place, or anywhere, below 4 GiB and above 2.
                const what = next();
                const delta = what < 0.4 ? RUN_BASE : what < 0.7 ? nullFrame - frame * 0x10000
                    : Math.floor(next() * 0x10000) * 0x10000;
                const entry = BigInt(delta) + BigInt(Math.floor(next() * 32));
                /** @type {any} */ (table)[frame] = entryBytes === 8 ? entry
                    : Number(BigInt.asUintN(32, entry));
            }
            const home = wanted(of, off);
            assert.equal(framesHome(memory, layout, kept), home, `look ${look}`);
            came += home;
            const bits = [...kept].flatMap((word, at)=>Array.from({ length: 32 }, (_, bit)=>
                (word >>> bit & 1 ? at * 32 + bit : -1))).filter(frame=>frame >= 0);
            assert.deepEqual(bits, [...off].sort((a, b)=>a - b), `look ${look}`);
        }
        assert.ok(came > 500, `${came} came home`);
    });
}

test('a look at the whole table makes no object a frame', async()=>{
    const { memory, layout, table } = tableOf(4);
    /** @type {any} */ (table).fill(0xfedc0000);
    const kept = new Int32Array(table.length / 32);
    const bytes = await bytesPerCall(()=>framesHome(memory, layout, kept), { calls: 200 });
    assert.ok(bytes < table.length, `${bytes} bytes a look of ${table.length} frames`);
});
