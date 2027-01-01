/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A scheduling closed has given its memory back: what is asked of it late, by a host call that
 * ends after its process, writes nothing of who has the place now.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testRun } from '../../../system/byte-run.fixture.js';
import { ROW } from './sched-kernel.js';
import { CLEAR, HELD, createScheduling } from './scheduling.js';
import { ThreadState } from './thread-state.js';

test('closed, a scheduling writes nothing where it lay, whatever it is asked', t=>{
    /** @type {[number, number][]} */
    const placed = [];
    const run = { ...testRun, place(/** @type {number} */ bytes){
        const at = testRun.place(bytes);
        placed.push([at, bytes]);
        return at;
    }, give: t.mock.fn(testRun.give) };
    const rows = [0, 1].map(()=>new Float64Array(testRun.memory.buffer, testRun.place(160), 20));
    const { queue, choice, slices, waits, timers } = createScheduling({ run,
        numbers: thread=>rows[thread.id], columns: ROW, clock: new Float64Array(8),
        starvation: 4000, quantum: 5000, soloQuantum: 50_000, turnMs: 0.25, quantumMs: 3,
        leadMs: 5, boostMs: 4 });
    const threads = rows.map((_, id)=>(/** @type {any} */ ({ id, state: ThreadState.READY,
        priority: 0, suspendCount: 0 })));
    threads.forEach(thread=>queue.join(thread));
    const id = waits.claim();
    waits.add(5, id);
    queue.dispose();
    assert.deepEqual(run.give.mock.calls.map(({ arguments: [at] })=>at).sort(),
        placed.map(([at])=>at).sort());

    const bytes = new Uint8Array(testRun.memory.buffer);
    placed.forEach(([at, length])=>bytes.fill(0xa5, at, at + length));
    const before = bytes.slice();
    rows.forEach(row=>row.fill(1));
    const numbersBefore = rows.map(row=>[...row]);
    for (const thread of threads)
    {
        queue.changed(thread, 'state', ThreadState.BLOCKED);
        queue.changed(thread, 'priority', 2);
        queue.changed(thread, 'affinityMask', 1);
        queue.resumed(thread, true);
        thread.gaveTurn = true;
        thread.rejoined = true;
        for (const ask of [choice.giveWay, choice.rejoin, choice.begins])
        {
            ask(thread);
        }
        choice.ran(thread, 1);
        choice.settle();
        slices.of[CLEAR] = slices.of[HELD] = 3;
        slices.asked(thread, true, true);
        slices.rated(thread, 10, 5);
        slices.calledIn(thread, 10, 5);
        slices.ended(thread, 10, true, true, 0);
        slices.heaviestFrom();
        assert.equal(choice.outranked(thread), false);
        assert.equal(choice.isRaised(thread), false);
    }
    for (const deadlines of [waits, timers])
    {
        deadlines.add(1, id);
        deadlines.move(id, 2);
        deadlines.remove(id);
        deadlines.release(id);
        deadlines.takeDue(9, ()=>assert.fail('none is due'));
        assert.deepEqual([deadlines.size(), deadlines.first(), deadlines.soonest(),
            deadlines.has(id)], [0, -1, Infinity, false]);
    }
    assert.deepEqual([queue.ready(), queue.standing(), queue.taking().count], [0, 0, 0]);
    assert.deepEqual(rows.map(row=>[...row]), numbersBefore);
    const changed = bytes.findIndex((byte, at)=>byte !== before[at] && !rows.some(row=>
        at >= row.byteOffset && at < row.byteOffset + row.byteLength));
    assert.equal(changed, -1, `a byte at ${changed}`);
});
