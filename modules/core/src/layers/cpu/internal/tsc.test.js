/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, openSeqlock } from '@bottlify/cellar';
import { openTsc, placeTsc } from './tsc.js';
import { wordsAt } from '../../../system/placed-words.js';

/** The count answered for `ticks`.
 * @param {ReturnType<typeof openTsc>} counter @param {number} ticks */
const later = (counter, ticks)=>{
    const counts = Float64Array.of(ticks, 0);
    counter.later(counts, 0, 1);
    return counts[1];
};

test('the counter lies in the run\'s memory: the clock published whole, every count past the'
    + ' last any thread read', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    try
    {
        const place = placeTsc(run);
        assert.ok(place.line.memory === run.memory, 'placed in the run\'s memory');
        const process = openTsc(place, run.identity);
        const executor = openTsc(place, run.identities.join());
        const moved = new Float64Array(2);
        assert.equal(executor.read(moved), false, 'not yet published');
        const clock = openSeqlock(place.clock);
        const parts = new Int32Array(4);
        for (const ticks of [2 ** 30 - 1, 2 ** 30, 2 ** 32 - 1, 2 ** 33 + 7,
            Number.MAX_SAFE_INTEGER])
        {
            process.publish(Float64Array.of(ticks, 1.7e15 + 3));
            assert.equal(executor.read(moved), true);
            assert.deepEqual([...moved], [ticks, 1.7e15 + 3], 'whole, past 32 bits');
            clock.read(parts);
            assert.ok(parts.every(word=>word >= 0 && word < 2 ** 30), 'small atomic words');
        }
        assert.equal(later(process, 100), 100);
        assert.equal(later(executor, 50), 101, 'never below a count read on another thread');
        assert.equal(later(process, 2 ** 30 - 1), 2 ** 30 - 1);
        assert.equal(later(executor, 0), 2 ** 30);
        assert.equal(later(executor, 2 ** 40), 2 ** 40);
        assert.equal(later(process, 0), 2 ** 40 + 1);
        run.give(place.line.at);
    }
    finally
    {
        await run.close();
    }
});

test('an executor gone while it holds the counter\'s lock holds up no other: the lock is'
    + ' repaired, not spun on for good', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    try
    {
        const place = placeTsc(run);
        const gone = run.identities.join();
        // Stopped between its read and its write: the lock word holds its id.
        wordsAt(place.line)[0] = gone.id;
        run.identities.gone(gone.id);
        assert.equal(later(openTsc(place, run.identity), 9), 9);
        assert.equal(wordsAt(place.line)[0], 0, 'let go of');
    }
    finally
    {
        await run.close();
    }
});
