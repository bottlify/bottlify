/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long an executor's waits look first follows the cores the slices out
 * leave free (`lookFor`). The wakes of the turns themselves are Cellar's
 * link's, gated there (`link.itest.js`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDoorbell, doorbellBytes, openDoorbell, openWords, serveWhileWaiting }
    from '@bottlify/cellar';
import { BUSY_BESIDE, Bell, SPARE_SPIN_MS, SPIN_MS, lookFor } from './executor-channel.js';
import { createBell } from './executor.js';
import { testRun } from '../testing.fixture.js';

test('a wait looks long while the slices out leave a core free, briefly when they do not', ()=>{
    const placed = createBell(testRun);
    // An executor's worker opens the same Cellar words over the bell's place.
    const bell = openWords(placed.placed);
    const look = lookFor(bell, 4);
    // Nothing out: the process's executor and the graphics worker on two of four.
    assert.equal(look(), SPARE_SPIN_MS);
    bell.add(Bell.RUNNING, 4 - BUSY_BESIDE - 1);
    assert.equal(look(), SPARE_SPIN_MS, 'one core still free');
    bell.add(Bell.RUNNING, 1);
    assert.equal(look(), SPIN_MS, 'every core taken');
    bell.add(Bell.RUNNING, -(4 - BUSY_BESIDE));
    assert.equal(placed.words.load(Bell.RUNNING), 0, 'the process sees the slices out');
    // An unknown host looks briefly.
    assert.equal(lookFor(bell, undefined)(), SPIN_MS);
    assert.equal(lookFor(null, 16)(), SPIN_MS);
    // A machine of two cores has none to spare beside the two threads.
    assert.equal(lookFor(bell, 2)(), SPIN_MS);
    testRun.give(placed.placed.at);
});

test('the bell is Cellar words in the run\'s memory, each side\'s store seen by the other', ()=>{
    const bell = createBell(testRun);
    assert.deepEqual(bell.words.place, bell.placed);
    assert.equal(bell.placed.memory, testRun.memory, 'placed in the run\'s memory');
    const worker = openWords(bell.placed);
    bell.goOn(true);
    assert.equal(worker.load(Bell.GO_ON), 1);
    bell.hold();
    assert.equal(worker.load(Bell.GO_ON), 2);
    bell.goOn(false);
    assert.equal(worker.load(Bell.GO_ON), 0);
    worker.add(Bell.RUNNING, 2);
    bell.fence();
    assert.equal(bell.words.load(Bell.RUNNING), 2, 'a fence changes nothing');
    worker.add(Bell.RUNNING, -2);
    // The doorbell's words are the block's first two: a ring moves its count.
    const seen = bell.rung();
    bell.ring();
    assert.equal(worker.load(Bell.RUNG), (seen + 1) | 0);
    testRun.give(bell.placed.at);
});

test('a thread that serves the bell in a wait of its own leaves the words beside it alone', ()=>{
    const bell = createBell(testRun);
    const unserve = serveWhileWaiting(()=>false, { bell: bell.memory });
    const at = testRun.place(doorbellBytes());
    const other = openDoorbell(createDoorbell({ memory: testRun.memory, at }));
    for (const said of [true, false])
    {
        bell.goOn(said);
        /** @type {number[]} */
        const seen = [];
        const look = serveWhileWaiting(()=>{
            seen.push(bell.words.load(Bell.GO_ON));
            return false;
        });
        // Served as it waits, once the machine comes to it: no time of the clock's says when.
        for (let waited = 0; seen.length === 0 && waited < 400; waited++)
        {
            other.wait(other.seen(), 5);
        }
        look();
        assert.equal(seen[0], said ? 1 : 0, 'as an executor reads it meanwhile');
        assert.equal(bell.words.load(Bell.GO_ON), said ? 1 : 0, 'and after');
    }
    assert.equal(bell.words.load(Bell.RUNNING), 0);
    unserve();
    testRun.give(at);
    testRun.give(bell.placed.at);
});
