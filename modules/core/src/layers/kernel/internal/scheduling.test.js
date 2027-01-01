/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The two ways a thread is chosen, by all that are ready and by those of a list, turn about, as an
 * executor more opens and goes: neither leaves the other anything.
 *
 * A scheduling closed has given its memory back: what is asked of it late, by a host call that
 * ends after its process, writes nothing of who has the place now.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testRun } from '../../../system/byte-run.fixture.js';
import { ROW } from './sched-kernel.js';
import { CLEAR, HELD, createScheduling } from './scheduling.js';
import { referenceScheduling } from './scheduling.reference.fixture.js';
import { ThreadState } from './thread-state.js';

const SETTINGS = { starvation: 4000, quantum: 5000, soloQuantum: 50_000, turnMs: 0.25,
    quantumMs: 3, leadMs: 5, boostMs: 4 };

for (const [where, make] of /** @type {[string, (how: any) => any][]} */ ([
    ['in Rust', createScheduling], ['in JavaScript', referenceScheduling]]))
{
    test(`${where}: what is chosen of all ready and then of a list is of that list`, t=>{
        const rows = Array.from({ length: 4 }, ()=>new Float64Array(testRun.memory.buffer,
            testRun.place(160), 20).fill(0));
        const { queue, choice } = make({ run: testRun, ...SETTINGS, columns: ROW,
            numbers: (/** @type {any} */ thread)=>rows[thread.id], clock: new Float64Array(8) });
        t.after(()=>queue.dispose());
        const [a, b, c, d] = rows.map((_, id)=>(/** @type {any} */ ({ id, place: null,
            state: ThreadState.READY, priority: id === 0 ? 2 : 0, suspendCount: 0 })));
        [a, b, c, d].forEach(thread=>queue.join(thread));
        assert.equal(choice.next(0, false), a, 'the highest of all');
        assert.equal(choice.pick([c, d]), c, 'neither `a` nor `b`, which were offered before');
        assert.equal(choice.pick([b]), b);
        assert.equal(choice.next(0, false), a, 'all again');
        assert.equal(choice.next(0, true), undefined, 'one more may be asked for');
        b.affinityMask = 2;
        queue.changed(b, 'affinityMask', 2);
        assert.equal(choice.next(0, false), undefined, 'its mask keeps one of them from here');
        assert.equal(choice.pick([c]), c, 'and nobody stays offered by it');
        assert.equal(choice.next(1, false), a, 'on the processor it names');
        for (const thread of [a, b, c, d])
        {
            thread.state = ThreadState.BLOCKED;
            queue.changed(thread, 'state', ThreadState.BLOCKED);
        }
        assert.equal(choice.next(0, false), null);
    });
}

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
        ...SETTINGS });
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
