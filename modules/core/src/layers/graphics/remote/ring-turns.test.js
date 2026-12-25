/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The thread's turns, as `setImmediate` hands them out to a doorbell's `turn`: each one
 * the test runs, so what happens between two is the test's to see. Taken over
 * only while the test looks.
 *
 * @type {(() => void)[]}
 */
const turns = [];
const { KIND, createRingMemory, openRingIn, openRingOut } = await import('./ring.js');

/** Lets every promise settled so far run its reactions. */
const settled = async()=>{
    for (let round = 0; round < 8; round++)
    {
        await undefined;
    }
};

test('a ring served takes one record a task: the thread\'s other tasks run between two, and no'
    + ' turn is waited for after the last', async t=>{
    const memory = createRingMemory({ capacity: 64 << 10, align: 8 });
    const out = openRingOut(memory);
    const immediate = globalThis.setImmediate;
    // What it is given beside the function is the function's, as the platform's.
    /** @param {(...args: any[]) => void} run @param {any[]} args */
    const hold = (run, ...args)=>{
        turns.push(()=>run(...args));
    };
    /** @type {any} */ (globalThis).setImmediate = hold;
    // Open, a ring's waits keep the process alive: closed however the test ends.
    t.after(()=>{
        globalThis.setImmediate = immediate;
        out.close();
        turns.splice(0).forEach(turn=>turn());
    });
    /** @type {number[]} */
    const taken = [];
    const into = openRingIn(memory, (kind, buffer, start, length, number, timeAt, words)=>{
        taken.push(words.getFloat64(timeAt, true));
    });
    for (let record = 1; record <= 3; record++)
    {
        out.writer.value(record, ()=>undefined);
        out.publish(KIND.BATCH, record);
    }
    const served = into.serve();
    await settled();
    assert.deepEqual(taken, [1], 'the first, then a turn of the thread');
    assert.equal(turns.length, 1);
    // A turn in Node is two immediates (the doorbell's `turn`): run until the ring takes again.
    const oneTurn = async()=>{
        const before = taken.length;
        while (turns.length > 0 && taken.length === before)
        {
            /** @type {() => void} */ (turns.shift())();
            await settled();
        }
    };
    await oneTurn();
    assert.deepEqual(taken, [1, 2]);
    await oneTurn();
    assert.deepEqual(taken, [1, 2, 3]);
    assert.equal(turns.length, 0, 'nothing after the last: the ring\'s bell is waited on instead');
    out.close();
    await served;
});
