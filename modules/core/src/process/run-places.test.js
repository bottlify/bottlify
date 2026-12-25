/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { runPlaces } from './run-places.js';

const MIB = 1 << 20;

test('each range beside the frames and the cache, asked and touched, a long one\'s by MiB; every'
    + ' page of the run in one count', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const before = runPlaces(run);
    const long = run.place(8 * MIB);
    const short = run.place(300_000);
    const bytes = new Uint8Array(run.memory.buffer);
    bytes[long] = 1;
    bytes[long + 3 * MIB + 5000] = 1;
    bytes[long + 3 * MIB + 5001] = 1;
    bytes[short + 299_999] = 1;
    const now = runPlaces(run);
    assert.deepEqual(now.ranges.find(one=>one.at === long), { at: long, bytes: 8 * MIB,
        by: 'placed', id: now.ranges[0].id, touched: 8192,
        byMib: [4096, 0, 0, 4096, 0, 0, 0, 0] });
    const other = now.ranges.find(one=>one.at === short);
    assert.deepEqual([other?.bytes, other?.touched], [5 * 65536, 4096]);
    assert.equal(now.placed - before.placed, 8 * MIB + 5 * 65536);
    assert.equal(now.touched - before.touched, 3 * 4096);
    run.place(300_000);
    run.place(300_000);
    assert.equal(runPlaces(run).runs - now.runs, 2, 'neighbours, each its own');
    const { above, length } = runPlaces(run);
    assert.deepEqual([above, length], [0, run.memory.buffer.byteLength], 'no window');
    const windowed = await createMemory({ memory: { hot: 64 * MIB, window: 40 * MIB },
        threads: 4 });
    // Sixteen MiB lie below the homes.
    const before64 = runPlaces(windowed).above;
    windowed.place(12 * MIB);
    windowed.place(12 * MIB);
    assert.equal(runPlaces(windowed).above - before64, 12 * MIB);
    windowed.close();
    assert.equal(now.free + now.frames + now.cache + now.taken + now.placed,
        run.pages.count * 65536);
    run.close();
});
