/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the run queue: whole schedulers over the queue that is kept and over the one that
 * walks every thread (`run-queue.before.fixture.js`), run on the same seeded programs, choose
 * the same threads, on the same executors, and report the same. So do they over the queue in
 * Rust with its choice and its slices (`sched-rust/lib.rs`), in a memory of either width. And a
 * turn's cost: what it reads does not grow with the threads a program has made.
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { SlotRecord } from '../../../system/slot-rows.js';
import { oneExecutorCpu, scheduled } from './cpu.fixture.js';
import { createRunQueue } from './run-queue.reference.fixture.js';
import { createWalkedQueue } from './run-queue.before.fixture.js';
import { runProgram } from './run-programs.fixture.js';
import { SCHED_32, SCHED_64, SOURCE_SHA256 } from './sched-kernel.bytes.js';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { referenceOver, referenceScheduling } from './scheduling.reference.fixture.js';
import { processBytes } from '../../../system/byte-range.js';
import { testRun } from '../../../system/byte-run.fixture.js';
import { createSwitcher } from './switch.js';
import { ThreadState } from './thread-state.js';

const SEEDS = 40;
/** And on, while something the programs are to come to has not been met. */
const MOST_SEEDS = 400;
/** How threads are placed: as ever in most programs. */
const PLACEMENTS = [null, null, null, null, 'beside', null, null, 'concentrate', null, null, null];

/** A run with more addresses than 32 bits tell: its memory is of 64-bit ones. */
const far = await createMemory({ memory: { hot: 16 << 20, reserve: 5 * 2 ** 30 } });
const farRun = processBytes(far);
after(()=>{
    farRun.scope.close();
    far.close();
});
/** What is held to the scheduling whose queue walks every thread. */
const KEPT = { 'in JavaScript': { run: testRun, scheduling: referenceScheduling },
    'in Rust': { run: testRun }, 'in Rust, by 64-bit addresses,': { run: farRun } };
const walkedScheduling = referenceOver(createWalkedQueue);

for (const [[which, parts], executors, timed] of Object.entries(KEPT).flatMap(queue=>
    [1, 2, 3, 4].flatMap(count=>[false, true].map(one=>
        /** @type {[[string, object], number, boolean]} */ ([queue, count, one])))))
{
    test(`a queue ${which} answers as one walked, executors: ${executors}, quanta ${
        timed ? 'of host time' : 'of instructions'}`, ()=>{
        /** What the programs came to: a gate is of what they reached. @type {Record<string, number>} */
        const reached = { ...executors > 1 && { elsewhere: 0, asks: 0, hold: 0,
            ...timed && { moves: 0 } },
        // By host time two executors never have one idle long enough.
        ...executors > (timed ? 2 : 1) && { recalls: 0 },
        stopped: 0, boosts: 0, late: 0, continued: 0,
        end: 0, mask: 0, resume: 0, host: 0, make: 0,
        ...timed && { used: 0, waited: 0, replaced: 0 } };
        const missing = ()=>Object.entries(reached).filter(([, count])=>count === 0)
            .map(([what])=>what);
        for (let seed = 1; seed <= SEEDS || missing().length > 0 && seed <= MOST_SEEDS; seed++)
        {
            // By need, which a run does, the choice looks at no list of its own.
            const how = { executors, timed, ends: seed % 2 === 0, byNeed: seed % 3 !== 0,
                calls: executors > 1 && seed % 4 === 3, pins: executors > 2 && seed % 4 === 1,
                // Past the wait after which an idle executor calls a thread back.
                holds: seed % 8 === 3 ? 60 : 5 };
            const placement = PLACEMENTS[seed % PLACEMENTS.length];
            const kept = runProgram(options=>scheduled(
                { ...options, ...parts, placement }), random(seed), how);
            const walked = runProgram(options=>scheduled(
                { ...options, run: testRun, scheduling: walkedScheduling, placement }),
            random(seed), how);
            for (let at = 0; at < walked.picks.length; at++)
            {
                assert.equal(kept.picks[at], walked.picks[at], `seed ${seed}, pick ${at}`);
            }
            assert.equal(kept.picks.length, walked.picks.length);
            const [report, before] = [kept, walked].map(({ sched })=>sched.diagnostics());
            assert.deepEqual(report, before, `seed ${seed}: the report`);
            kept.sched.dispose();
            walked.sched.dispose();
            if (executors > 1)
            {
                reached.elsewhere += kept.picks.filter(pick=>/^e[1-3]/.test(pick)).length;
                reached.asks += kept.picks.filter(pick=>pick.startsWith('asks')).length;
                reached.hold += kept.picks.filter(pick=>pick === 'hold').length;
                'recalls' in reached && (reached.recalls += report.recalls === '{}' ? 0 : 1);
                timed && (reached.moves += report.fills.moves);
            }
            reached.stopped += kept.picks.filter(pick=>pick === 'stopped').length;
            reached.boosts += report.boosts;
            for (const end of timed ? ['used', 'waited', 'replaced'] : [])
            {
                reached[end] += report.raises[end];
            }
            for (const what of ['late', 'continued'])
            {
                reached[what] += report.hostTurns[what];
            }
            for (const what of ['end', 'mask', 'resume', 'host', 'make'])
            {
                reached[what] += kept.did[what] ?? 0;
            }
        }
        assert.deepEqual(missing(), [], 'never met');
    });
}

test('each width of memory takes its own build', ()=>{
    for (const [{ memory }, bytes, other] of /** @type {const} */ ([
        [testRun, SCHED_32, SCHED_64], [farRun, SCHED_64, SCHED_32]]))
    {
        const link = (/** @type {any} */ of, /** @type {any} */ zero)=>new WebAssembly.Instance(
            new WebAssembly.Module(of), { env: { memory, __memory_base: zero,
                __table_base: zero } });
        const zeros = bytes === SCHED_64 ? [0n, 0] : [0, 0n];
        link(bytes, zeros[0]);
        assert.throws(()=>link(other, zeros[1]), WebAssembly.LinkError);
    }
});

test('the module in Rust is of its source', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.sched),
        'run `node modules/core/scripts/build-rust-bytes.mjs`');
});

/** Threads of a queue alone, ready, none back from a wait. @param {string} names */
function queued(names){
    const queue = createRunQueue(()=>new Float64Array(1), 0);
    const threads = [...names].map((name, id)=>({ id, name, state: ThreadState.READY,
        priority: 0, suspendCount: 0, rejoined: false, place: null }));
    for (const thread of threads)
    {
        queue.join(thread);
    }
    return { queue, threads, order: ()=>queue.taking().items.slice(0, queue.taking().count)
        .map(({ name })=>name).join('') };
}

test('one back from a wait goes behind those back before it, over one that ended', ()=>{
    const { queue, threads: [a, b, c, d], order } = queued('abcd');
    b.rejoined = true;
    // One that computes stood before `b`, and is gone.
    a.state = ThreadState.TERMINATED;
    queue.changed(a, 'state', ThreadState.TERMINATED);
    queue.toFront(d);
    assert.equal(order(), 'bdc');
    assert.equal(queue.named(c.id), c);
    assert.equal(queue.named(a.id), null);
});

test('the order holds however often threads come back between the same two', ()=>{
    // Each takes the number after the one before it: past 2^20 of them none is left.
    const { queue, threads: [a, b], order } = queued('abx');
    a.rejoined = true;
    b.rejoined = true;
    for (let round = 0; round < 2 ** 19 + 8; round++)
    {
        for (const thread of [a, b])
        {
            queue.toBack(thread);
            queue.toFront(thread);
        }
        if (round % 4096 === 0 || round > 2 ** 19 - 8)
        {
            assert.equal(order(), 'abx', `round ${round}`);
        }
    }
});

test('what a turn reads of its threads does not grow with how many were made', t=>{
    let reads = 0;
    const read = SlotRecord.prototype.read;
    t.mock.method(SlotRecord.prototype, 'read', /** @this {any} @param {number} column */
        function(column){
            reads++;
            return read.call(this, column);
        });
    const readsOf = (/** @type {number} */ count)=>{
        const cpu = { ...oneExecutorCpu, captureContext: ()=>({}), restoreContext(){},
            newContext: ()=>({}), runSlice: (/** @type {number} */ asked)=>asked };
        let ms = 0;
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), turnMs: 0.25,
            quantumMs: 3, readyChanged(){}, now: ()=>ms, wall: ()=>(ms += 0.0625) });
        const threads = Array.from({ length: count }, ()=>sched.create(
            { entry: 1, stackTop: 2, tebAddress: 0xa000 }));
        for (let at = 2; at < count; at++)
        {
            if (at % 3 === 0)
            {
                sched.block(threads[at], 'a wait');
            }
            else
            {
                sched.terminate(threads[at], 0);
            }
        }
        reads = 0;
        for (let turn = 0; turn < 100; turn++)
        {
            sched.runOnce();
        }
        return reads;
    };
    const few = readsOf(10);
    assert.ok(few > 0, 'the count counts');
    assert.equal(readsOf(1000), few);
});
