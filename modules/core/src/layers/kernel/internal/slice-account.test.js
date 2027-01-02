/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A slice's length and its account, in JavaScript and in Rust (`sched-rust/lib.rs`): random
 * slices of a few threads down both ways leave every number of its row the same to the last digit,
 * and are as long. Whole schedulers on both are in `run-queue.test.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { testRun } from '../../../system/byte-run.fixture.js';
import { ROW } from './sched-kernel.js';
import { ASKED, BEGAN, CLEAR, FROM, HELD, TO, createScheduling } from './scheduling.js';
import { referenceScheduling } from './scheduling.reference.fixture.js';
import { halved } from './slice-account.reference.fixture.js';
import { UPTIME_MS } from '../../../system/guest-time.js';
import { BEGINS, ENDS, SAYS } from './sched-kernel.js';
import { ThreadState } from './thread-state.js';

const COLUMNS = 28;

/** How many threads there are. */
const THREADS = 4;

/** Some threads and the scheduling that counts them. @param {(how: any) => any} make
 * @param {(which: number) => Float64Array} rowOf @param {number} turnMs */
function counted(make, rowOf, turnMs){
    const rows = Array.from({ length: THREADS }, (_, which)=>rowOf(which));
    const clock = new Float64Array(8);
    const { queue, slices, waits } = make({ run: testRun,
        numbers: (/** @type {any} */ thread)=>rows[thread.id - 1], columns: ROW, clock,
        starvation: 4000, quantumMs: 3, leadMs: 5, boostMs: 4, quantum: 5000,
        soloQuantum: 50_000, turnMs });
    /** @type {any[]} */
    const threads = rows.map((row, which)=>{
        const thread = { id: which + 1, state: ThreadState.READY, priority: 0, suspendCount: 0,
            place: null, gaveTurn: false, away: false, rejoined: false, ranHere: false,
            crossSeen: false };
        queue.join(thread);
        row[ROW.betweenWaits] = -1;
        return thread;
    });
    return { queue, threads, rows, slices, waits, clock, due: waits.claim() };
}

for (const turnMs of [0, 0.25])
{
    test(`a slice is as long and counted the same in Rust, turns of ${turnMs} ms`, ()=>{
        const at = testRun.place(THREADS * COLUMNS * 8);
        const both = [counted(referenceScheduling, ()=>new Float64Array(COLUMNS), turnMs),
            counted(createScheduling, which=>new Float64Array(testRun.memory.buffer,
                at + which * COLUMNS * 8, COLUMNS).fill(0), turnMs)];
        const roll = random(turnMs === 0 ? 7 : 8);
        const below = (/** @type {number} */ n)=>Math.floor(roll() * n);
        let began = 1000;
        const reached = { blocked: 0, away: 0, cut: 0, long: 0, called: 0, gaveWay: 0, told: 0,
            toldTwice: 0, needed: 0, solo: 0 };
        /** Who had the processor last. */
        let before = -1;
        for (let turn = 0; turn < 20_000; turn++)
        {
            const clear = [Infinity, 0, below(400) / 64, below(4000) / 7][below(4)];
            const [others, shared, away, blocks, gave, dwells, looks] = Array.from({ length: 7 },
                ()=>below(3) === 0);
            const did = [0, 1, below(100_000), below(5_000_000)][below(4)];
            const held = [0, below(1000) / 1000, below(64) / 3][below(3)];
            const calls = below(2) * below(300);
            const more = below(3) === 0 ? below(50_000) : 0;
            const which = below(THREADS);
            // What the rest are at as it begins.
            const rest = Array.from({ length: THREADS }, ()=>({ ready: below(2) === 0,
                gave: below(4) === 0 }));
            // Mostly on, one within another's time now and then, and a pause of seconds.
            began = Math.max(0, began + [below(40) / 8, below(40) / 8, -below(20), below(2000),
                turn % 97 === 0 ? below(30_000) : 1][below(5)]);
            const asked = both.map(({ threads, rows, slices, waits, clock, due })=>{
                const thread = threads[which];
                threads.forEach((one, index)=>{
                    if (index !== before)
                    {
                        one.state = index === which || rest[index].ready ? ThreadState.READY
                            : ThreadState.BLOCKED;
                        one.gaveTurn = rest[index].gave;
                    }
                });
                clock[UPTIME_MS] = began;
                clear === Infinity ? waits.remove(due) : waits.add(began + clear, due);
                const length = slices.opens(thread, before < 0 ? null : threads[before],
                    (others ? BEGINS.OTHERS : 0) | (shared ? BEGINS.SHARED : 0));
                const solo = slices.isSolo();
                slices.of[HELD] = held;
                slices.of[BEGAN] = began;
                slices.of[FROM] = did * 3;
                slices.of[TO] = did * 7;
                slices.of[ASKED] = length;
                thread.gaveTurn = gave;
                if (blocks)
                {
                    thread.state = ThreadState.BLOCKED;
                }
                clock[UPTIME_MS] = began + held;
                const said = slices.closes(thread, did, did + more, calls,
                    (away ? ENDS.ELSEWHERE : 0) | (dwells ? ENDS.DWELLS : 0)
                    | (calls > 0 ? ENDS.CALLS : 0) | (looks ? ENDS.LOOKS : 0), began + held);
                /** @type {number[]} */
                const since = [];
                turn % 50 === 0 && slices.endedSince(began - 300,
                    (/** @type {number[]} */ ...turnOf)=>since.push(...turnOf));
                return [length, said, solo, slices.of[CLEAR], ...rows.map(row=>[...row]),
                    ...threads.map(({ away: back, ranHere, crossSeen, rejoined, state })=>
                        [back, ranHere, crossSeen, rejoined, state]),
                    (said & SAYS.TOLD) === 0 ? 0 : slices.told(0),
                    (said & SAYS.TOLD_WITH_IT) === 0 ? 0 : slices.told(1), slices.needed(),
                    turn % 11 === 0 ? slices.stoodFor() : 0, slices.busyMs(thread),
                    slices.betweenMs(), slices.cpuMs(), ...Object.values(slices.sums()).flat(),
                    turn % 7 === 0 ? slices.heaviestFrom() : 0, since.sort().join()];
            });
            assert.deepEqual(asked[1], asked[0], `slice ${turn}`);
            before = below(5) === 0 ? -1 : which;
            const [[length, said, solo]] = asked;
            reached.blocked += Number(blocks && !gave);
            reached.away += Number(away);
            reached.cut += Number(length < 5000);
            reached.long += Number(length > 5000 && !solo);
            reached.called += Number(calls > 0);
            reached.solo += Number(solo);
            reached.told += Number((said & SAYS.TOLD) !== 0);
            reached.toldTwice += Number((said & SAYS.TOLD_WITH_IT) !== 0);
            reached.needed += Number((said & (SAYS.NEEDED | SAYS.NEEDED_WITH_IT)) !== 0);
            reached.gaveWay += Number(both[0].rows[which][ROW.quantumUsed] === 0 && held > 0);
        }
        const never = Object.entries(reached).filter(([, count])=>count === 0)
            .map(([what])=>what);
        assert.deepEqual(never, turnMs === 0 ? ['long'] : [], 'never met');
        both.forEach(({ queue })=>queue.dispose());
        testRun.give(at);
    });
}

test('a halving by sums and products is the power it stands for', ()=>{
    for (const x of [0, 1e-9, 1e-3, 0.25, 0.5, 0.999999, 1, 1.5, 7.3, 52, 1000.5])
    {
        const exact = 0.5 ** x;
        assert.ok(Math.abs(halved(x) - exact) <= exact * 4 * Number.EPSILON, `${x}`);
    }
    assert.equal(halved(1e9), 0);
});
