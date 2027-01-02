/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createD3DDevices } from './device.js';

const HIGH = 2 ** 32;

/**
 * An engine's arena, but the working record at its end, which says nothing between two calls.
 *
 * @param {{ memory: WebAssembly.Memory }} run
 * @param {ReturnType<typeof createD3DDevices>} engine
 */
export const arenaOf = (run, engine)=>new Uint8Array(run.memory.buffer, engine.head * 4,
    engine.bytes - engine.native.working_bytes());

/** @param {boolean} wide @param {{ devices: number, blocks: number }} [capacity]
 * @param {number} [length] */
export async function world(wide, capacity = { devices: 2, blocks: 12 }, length = 128){
    const run = await createMemory({ memory: { hot: 64 << 20, reserve: wide ? HIGH : 0 },
        threads: 2 });
    assert.equal(run.address, wide ? 'i64' : 'i32');
    const engine = createD3DDevices(run, capacity);
    // Real memory64 writes have a nonzero high word.
    const place = wide ? run.place(HIGH, { reaching: true }) : run.place(length);
    if (wide)
    {
        run.reach(place, HIGH - length, HIGH);
    }
    const at = wide ? place + HIGH - length : place;
    const frame = new Uint8Array(run.memory.buffer, at, length);
    const out = new DataView(run.memory.buffer, at, 16);
    const arena = arenaOf(run, engine);
    const lo = (at + 5) >>> 0;
    const hi = Math.floor((at + 5) / HIGH);
    assert.equal(hi, Number(wide));
    // cold: one Cellar placement and its views per test.
    return { engine, arena, out, frame, place, lo, hi, run, close(){
        engine.dispose();
        run.give(place);
        run.close();
    } };
}
