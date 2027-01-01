/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A slice's length and its account, in JavaScript and in Rust (`sched-rust/lib.rs`): random
 * slices of one thread down both ways leave every number of its row the same to the last digit,
 * and are as long. Whole schedulers on both are in `run-queue.test.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { testRun } from '../../../system/byte-run.fixture.js';
import { createRunQueue } from './run-queue.js';
import { ROW } from './sched-kernel.js';
import { rustChoice, rustQueueOver, rustSlices } from './sched-queue.fixture.js';
import { CLEAR, ENDED, HELD, createSliceAccount, halved } from './slice-account.js';
import { ThreadState } from './thread-state.js';
import { createTurnChoice } from './turn-choice.js';

const COLUMNS = 20;
const columns = { used: ROW.USED, sinceWait: ROW.SINCE_WAIT, betweenWaits: ROW.BETWEEN_WAITS,
    rate: ROW.RATE, cpu: ROW.CPU, crossed: ROW.CROSSED, retired: ROW.RETIRED,
    elsewhere: ROW.ELSEWHERE, had: ROW.HAD, lastRan: ROW.LAST_RAN };

/** One thread and the parts that count it. @param {any} parts @param {Float64Array} row
 * @param {number} turnMs */
function counted({ runQueue, turnChoice, sliceAccount }, row, turnMs){
    const numbers = ()=>row;
    const queue = runQueue(numbers, ROW.HAD);
    /** @type {any} */
    const thread = { id: 1, state: ThreadState.READY, priority: 0, suspendCount: 0, place: null,
        gaveTurn: false, away: false, rejoined: false };
    queue.join(thread);
    const choice = turnChoice({ queue, numbers, clock: new Float64Array(8),
        columns: { had: ROW.HAD, used: ROW.USED, readySince: ROW.READY_SINCE },
        starvation: 4000, quantumMs: 3, leadMs: 5, boostMs: 4 });
    row[ROW.BETWEEN_WAITS] = -1;
    return { queue, thread, row, slices: sliceAccount({ queue, choice, numbers, columns,
        quantum: 5000, soloQuantum: 50_000, turnMs, quantumMs: 3 }) };
}

for (const turnMs of [0, 0.25])
{
    test(`a slice is as long and counted the same in Rust, turns of ${turnMs} ms`, ()=>{
        const rows = testRun.place(COLUMNS * 8);
        const mine = new Float64Array(testRun.memory.buffer, rows, COLUMNS).fill(0);
        const both = [
            counted({ runQueue: createRunQueue, turnChoice: createTurnChoice,
                sliceAccount: createSliceAccount }, new Float64Array(COLUMNS), turnMs),
            counted({ runQueue: rustQueueOver(testRun), turnChoice: rustChoice,
                sliceAccount: rustSlices }, mine, turnMs)];
        const roll = random(turnMs === 0 ? 7 : 8);
        const below = (/** @type {number} */ n)=>Math.floor(roll() * n);
        const reached = { blocked: 0, away: 0, cut: 0, long: 0, called: 0, gaveWay: 0 };
        for (let turn = 0; turn < 20_000; turn++)
        {
            const clear = [Infinity, -1, below(400) / 64, below(4000) / 7][below(4)];
            const [solo, others, away, blocks, gave] = Array.from({ length: 5 },
                ()=>below(3) === 0);
            const did = [0, 1, below(100_000), below(5_000_000)][below(4)];
            const held = [0, below(1000) / 1000, below(64) / 3][below(3)];
            const calls = below(2) * below(300);
            const asked = both.map(({ queue, thread, slices, row })=>{
                const become = (/** @type {string} */ state)=>{
                    thread.state = state;
                    queue.changed(thread, 'state', state);
                };
                become(ThreadState.RUNNING);
                slices.of[CLEAR] = clear;
                const length = slices.asked(thread, solo, others);
                slices.of[HELD] = held;
                slices.of[ENDED] = turn;
                slices.rated(thread, did, length);
                calls > 0 && slices.calledIn(thread, did, calls);
                thread.gaveTurn = gave;
                become(blocks ? ThreadState.BLOCKED : ThreadState.READY);
                slices.ended(thread, did, away, !blocks);
                return [length, ...row, thread.away];
            });
            assert.deepEqual(asked[1], asked[0], `slice ${turn}`);
            reached.blocked += Number(blocks && !gave);
            reached.away += Number(away);
            reached.cut += Number(asked[0][0] < 5000);
            reached.long += Number(asked[0][0] > 5000 && !solo);
            reached.called += Number(calls > 0);
            reached.gaveWay += Number(both[0].row[ROW.USED] === 0 && held > 0);
        }
        const never = Object.entries(reached).filter(([, count])=>count === 0)
            .map(([what])=>what);
        assert.deepEqual(never, turnMs === 0 ? ['long'] : [], 'never met');
        both.forEach(({ queue })=>queue.clear());
        testRun.give(rows);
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
