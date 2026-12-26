/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A level's buffers made in one frame, as Doom 3 makes 4 400 of them, on a thread that is not the
 * keeper's: each held in the run's cache is a question the thread sleeps on until the keeper's
 * thread comes round to it, and each in spans (`span-rooms.js`) is asked of nobody.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { openRunCache } from '../../../process/run-cache.js';

const MANY = 4400;

/** The graphics thread's part: the stores made both ways, and what each took. */
const MAKER = `
    const { parentPort, workerData: { at, cellar, memory, shared, served, many } }
        = require('node:worker_threads');
    (async()=>{
        const [{ openMemory }, { channelSpace }, { createScratches }, { spanRooms }]
            = await Promise.all([cellar, at + 'layers/cache/module.js',
                at + 'layers/cache/scratch.js', at + 'layers/graphics/internal/span-rooms.js']
                .map(url=>import(url)));
        const run = openMemory(memory);
        const own = channelSpace({ shared }, served, { pages: run.pages });
        let asks = 0;
        const { hold } = createScratches((...asked)=>{
            asks++;
            return own.space.hold(...asked);
        });
        const rooms = spanRooms(run, 'glbufs');
        // Seven of ten under 2 KB, the rest up to 40: 21 MB.
        let seed = 1;
        const random = ()=>(seed = seed * 48271 % 2147483647) / 2147483647;
        const sizes = Array.from({ length: many }, ()=>Math.floor(random() < 0.7
            ? 64 + random() * 1300 : 2048 + random() ** 2 * 39000));
        const made = place=>{
            asks = 0;
            const from = performance.now();
            const held = sizes.map(place);
            const ms = performance.now() - from;
            const blank = held.every(({ bytes }, k)=>bytes.length === sizes[k]
                && bytes[0] === 0 && bytes[bytes.length - 1] === 0);
            held.forEach(({ bytes }, k)=>bytes.fill(k % 251));
            const apart = held.every(({ bytes }, k)=>bytes[0] === k % 251
                && bytes[bytes.length - 1] === k % 251);
            held.forEach(one=>one.release());
            return { asks, ms, blank, apart };
        };
        const cached = made(length=>hold('gl/buffer', length));
        const placed = made(length=>rooms.hold(length, false,
            (size, whole)=>hold('gl/buffer', size, whole)));
        const { steps, held } = rooms.figures();
        rooms.close();
        parentPort.postMessage({ cached, placed, steps, held });
    })().catch(error=>parentPort.postMessage({ error: String(error && error.stack || error) }));`;

test('a level\'s stores placed in spans ask the keeper\'s thread nothing, each zeros and none in'
    + ' another', { timeout: 120_000 }, async t=>{
    const memory = await createMemory({ memory: { hot: 128 << 20 }, threads: 4 });
    const cache = await openRunCache({ memory: memory.arena, pages: memory.pages });
    const worker = new Worker(MAKER, { eval: true, workerData: { many: MANY,
        at: new URL('../../../', import.meta.url).href,
        cellar: import.meta.resolve('@bottlify/cellar'),
        memory: memory.memory, shared: cache.join().shared, served: cache.serve('texels') } });
    try
    {
        const { error, cached, placed, steps, held } = /** @type {any} */ (
            await new Promise((resolve, reject)=>{
                worker.once('message', resolve);
                worker.once('error', reject);
            }));
        assert.equal(error, undefined);
        t.diagnostic(`${MANY} stores: in the cache ${cached.asks} asks, ${cached.ms.toFixed(0)}`
            + ` ms; in spans ${placed.asks} asks, ${placed.ms.toFixed(0)} ms, ${steps} steps`);
        assert.ok(cached.asks > MANY * 0.9, 'the road there was');
        assert.equal(placed.asks, 0);
        assert.ok(placed.blank && placed.apart);
        assert.equal(held, 0);
    }
    finally
    {
        await worker.terminate();
        cache.close();
        memory.close();
    }
});
