/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the rule that says whose turn it is among threads of one priority, over mixes of
 * threads that wait and threads that compute (`roadmap/decisions.md` A311): a wait's end is not
 * late, nobody has less than its part, and above all no ready thread stands for long. The clock
 * is virtual, so a run is the same on every machine.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { oneExecutorCpu, scheduled } from './cpu.fixture.js';
import { createSwitcher } from './switch.js';
import { ThreadState } from './threads.js';

/**
 * Threads that work and wait by turns beside `equals` that only compute, in slices of a quarter
 * of a virtual ms, on as many executors as asked: how late the waits ended, the longest a ready
 * thread stood, and the share of the processors' time the computing ones had.
 *
 * @param {{ waiters: [work: number, wait: number][], equals: number, idle?: number,
 *     executors?: number, ms?: number, away?: number, gone?: number,
 *     critical?: boolean }} how  Each one's work and its wait, in ms. `idle` more threads
 *     compute at THREAD_PRIORITY_IDLE. `gone` of the computing ones are suspended for the first
 *     `away` ms, and what is said is of the time after. `critical`: one more, of 0.25 ms every
 *     10 at THREAD_PRIORITY_TIME_CRITICAL, as a sound's.
 */
function besideComputing(how){
    const { waiters, equals, idle = 0, executors = 1, ms: length = 2000, away = 0,
        gone = equals, critical = false } = how;
    let wall = 0;
    let waits = 0;
    let late = 0;
    let worst = 0;
    let longest = 0;
    let heard = 0;
    let computed = 0;
    let elsewhere = 0;
    /** What each thread does and since when it is ready. @type {Map<any, any>} */
    const doing = new Map();
    /** @param {any} thread */
    const begins = thread=>{
        const its = doing.get(thread);
        const stood = wall - its.ready;
        if (thread.priority > 0)
        {
            heard = Math.max(heard, stood);
        }
        longest = Math.max(longest, stood);
        if (its.waited && wall < away)
        {
            its.waited = false;
        }
        if (its.waited)
        {
            its.waited = false;
            waits++;
            late += stood > 1 ? 1 : 0;
            worst = Math.max(worst, stood);
        }
    };
    /** @param {any} thread */
    const ends = thread=>{
        const its = doing.get(thread);
        its.ready = wall;
        its.left -= 0.25;
        computed += its.work === Infinity ? 0.25 : 0;
        if (its.left === 0)
        {
            its.left = its.work;
            its.waited = true;
            its.ready = wall + its.wait;
            sched.block(thread, 'a timed wait', { deadline: its.ready });
        }
    };
    /** Until when each other executor's slice lasts, and whose it is. */
    const slices = Array.from({ length: executors - 1 }, ()=>({ end: Infinity,
        thread: /** @type {any} */ (null) }));
    const remotes = slices.map((slice, at)=>({ index: at + 1, busy: ()=>slice.end !== Infinity,
        ending: ()=>false,
        start: ()=>{
            slice.end = wall + 0.25;
            slice.thread = [...doing.keys()].find(thread=>thread.state === ThreadState.RUNNING
                && !slices.some(other=>other.end !== Infinity && other.thread === thread
                    && other !== slice));
            begins(slice.thread);
        },
        step: ()=>{
            if (wall < slice.end)
            {
                return null;
            }
            slice.end = Infinity;
            elsewhere++;
            ends(slice.thread);
            return { instructions: 5000, fault: null };
        } }));
    const bell = { rung: ()=>0, goOn(){}, hold(){},
        wait: (/** @type {number} */ seen, /** @type {number} */ ms)=>{
            wall = Math.min(wall + ms, ...slices.map(slice=>slice.end));
        } };
    /** @type {any} */
    const cpu = { ...oneExecutorCpu, captureContext: ()=>({ saved: true }), restoreContext(){},
        newContext: (/** @type {any} */ { entry, stackTop })=>({ eip: entry, esp: stackTop }),
        ...executors > 1 && { executors: ()=>remotes,
            executorBell: ()=>bell,
            onExecutor: (/** @type {number} */ index, /** @type {() => void} */ run)=>run() } };
    /** @type {any} */
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000, turnMs: 0.25,
        quantumMs: 3, leadMs: 5, boostMs: 62.5, wall: ()=>wall, now: ()=>wall,
        // Nothing to run anywhere: the clock goes to the next deadline.
        skipTo: (/** @type {number} */ deadline)=>{
            const skipped = Math.max(0, deadline - wall);
            wall += skipped;
            return skipped;
        } });
    const computing = Array.from({ length: equals + idle }, ()=>[Infinity, 0]);
    for (const [at, [work, wait]] of [...waiters, ...computing,
        ...critical ? [[0.25, 10]] : []].entries())
    {
        const thread = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000 + at * 0x1000,
            name: `t${at}` });
        thread.priority = at < waiters.length + equals ? 0
            : at < waiters.length + equals + idle ? -15 : 15;
        doing.set(thread, { work, wait, left: work, ready: 0, waited: false });
    }
    cpu.runSlice = (/** @type {number} */ max)=>{
        const thread = sched.current();
        begins(thread);
        wall += 0.25;
        ends(thread);
        return max;
    };
    const goesOn = ()=>wall < length;
    const computes = [...doing].filter(([, its])=>its.work === Infinity).slice(0, gone);
    for (const [thread] of away > 0 ? computes : [])
    {
        thread.suspendCount = 1;
    }
    while (goesOn())
    {
        sched.runOnce();
        for (const [thread, its] of wall >= away ? computes : [])
        {
            its.ready = thread.suspendCount > 0 ? wall : its.ready;
            thread.suspendCount = 0;
        }
    }
    for (const [thread, its] of doing)
    {
        longest = Math.max(longest, thread.state === ThreadState.BLOCKED ? 0 : wall - its.ready);
    }
    return { waits, late, worst, longest, heard, share: computed / (wall * executors), elsewhere };
}

/**
 * The longest a ready thread may stand: a quantum of each other thread's, and of each that waits
 * again for every quantum the computing ones had meanwhile.
 * @param {number} waiting @param {number} equals
 */
const bound = (waiting, equals)=>5 * (waiting + equals + waiting * equals);

/** The longest in the drawn mixes under the rule before, by executors: none is longer now. */
const LONGEST = [40, 20, 10];

/**
 * @param {[number, number][]} waiters @param {number} equals @param {number} executors
 * @param {number} ms @param {number} [atMost]  A closer bound than the rule's own.
 */
function standsNoLonger(waiters, equals, executors, ms, atMost = Infinity){
    const { longest } = besideComputing({ waiters, equals, executors, ms });
    const most = Math.min(bound(waiters.length, equals), atMost);
    assert.ok(longest <= most, `${longest} ms of ${most} on ${executors} executors: ${
        equals} computing beside ${JSON.stringify(waiters)}`);
}

for (const executors of [1, 2])
{
    test(`a thread that asks for no more than its part runs when its wait ends, executors: ${
        executors}`, ()=>{
        for (const equals of [1, 2, 3, 7].slice(executors - 1))
        {
            for (const [work, wait] of [[0.25, 10], [1, 10], [2.5, 10], [1, 1], [3, 1]])
            {
                const { waits, late, worst, share, elsewhere } = besideComputing({
                    waiters: [[work, wait]], equals, executors });
                const which = `${equals} computing, ${work} ms of work, ${wait} of wait`;
                const part = Math.min(1, executors / (equals + 1));
                assert.ok(waits > 50, `${which}: ${waits} waits`);
                assert.equal(elsewhere > 0, executors > 1, `${which}: what the second one ran`);
                assert.ok(late === 0 || work / (work + wait) > part,
                    `${which}: late of ${waits}, the worst ${worst} ms`);
                assert.ok(share >= 1 - part / executors - 0.05, `${which}: the others had ${
                    share}`);
            }
        }
    });
}

test('threads below its priority are none of its equals: they make no wait late', ()=>{
    const alone = besideComputing({ waiters: [[1, 5]], equals: 1 });
    const { waits, late, share } = besideComputing({ waiters: [[1, 5]], equals: 1, idle: 12 });
    assert.ok(waits > 50);
    assert.equal(late, 0, `late of ${waits}`);
    assert.equal(share, alone.share);
});

test('a thread that was suspended has saved no time up: the waits beside it are not late', ()=>{
    const { waits, late, worst } = besideComputing({ waiters: [[1, 10]], equals: 1, away: 1000 });
    assert.ok(waits > 50);
    assert.equal(late, 0, `late of ${waits}, the worst ${worst} ms`);
});

test('nor where one of the lowest priority is always ready and others left it nothing', ()=>{
    for (const executors of [1, 2])
    {
        for (const [equals, gone] of [[1, 1], [2, 1], [3, 1], [3, 3]])
        {
            const { waits, late, worst } = besideComputing({ waiters: [[1, 10]], equals, gone,
                idle: 1, away: 1000, executors });
            const which = `${gone} of ${equals} back on ${executors}`;
            assert.ok(waits > 50, `${which}: ${waits} waits`);
            assert.equal(late, 0, `${which}: late of ${waits}, the worst ${worst} ms`);
        }
    }
});

test('no ready thread stands long in the mixes that a wait paid for by its length left one in',
    ()=>{
        for (const [executors, waiters] of /** @type {[number, [number, number][]][]} */ ([
            [2, [[2.5, 0], [0.5, 2], [1, 2], [2.5, 0.5]]],
            [3, [[2.5, 0], [4.75, 0.25], [12, 0.5], [0.5, 0]]],
            [2, [[2.5, 10], [4.75, 0], [0.25, 10], [0.5, 2]]],
            [3, [[1, 0.25], [0.25, 0], [0.25, 0.5], [2.5, 0]]],
            [3, [[0.25, 2], [0.25, 0], [12, 0], [2.5, 2]]],
            [2, [[12, 0.5], [0.5, 1], [2.5, 2], [12, 0.25]]],
            [2, [[4.75, 0], [0.5, 2], [0.25, 0], [2.5, 0]]]]))
        {
            standsNoLonger(waiters, 1, executors, 2000);
        }
    });

test('a thread of time-critical priority, a sound\'s, does not stand for those below it', ()=>{
    const next = random(9);
    const one = (/** @type {number[]} */ of)=>of[Math.floor(next() * of.length)];
    for (const executors of [1, 2, 3])
    {
        for (let mix = 0; mix < 100; mix++)
        {
            const waiters = Array.from({ length: one([1, 2, 3, 4]) }, ()=>
                /** @type {[number, number]} */ ([one([0.25, 1, 4.75, 12]), one([0, 0.5, 2, 10])]));
            const { heard } = besideComputing({ waiters, equals: one([1, 3, 5]), executors,
                ms: 400, critical: true });
            // The turn that runs when it wakes, no more.
            assert.ok(heard <= 0.25, `${heard} ms on ${executors} beside ${
                JSON.stringify(waiters)}`);
        }
    }
});

for (const executors of [1, 2, 3])
{
    test(`no ready thread stands long, whatever waits and computes together, executors: ${
        executors}`, ()=>{
        const next = random(executors);
        const one = (/** @type {number[]} */ of)=>of[Math.floor(next() * of.length)];
        // A wait paid for by its length failed in one or two of 2400 such.
        for (let mix = 0; mix < 800; mix++)
        {
            const equals = one([1, 2, 3, 5]);
            const waiters = Array.from({ length: one([1, 2, 3, 4]) }, ()=>
                /** @type {[number, number]} */ ([one([0.25, 0.5, 1, 2.5, 4.75, 12]),
                    one([0, 0.25, 0.5, 1, 2, 10])]));
            standsNoLonger(waiters, equals, executors, 400, LONGEST[executors - 1]);
        }
        // Threads that fill the processors between them, each one's wait another's work.
        for (const work of [0.25, 1, 2.5])
        {
            for (const turns of [2, 3])
            {
                standsNoLonger(Array.from({ length: turns * executors }, ()=>
                    [work, work * (turns - 1)]), one([1, 2, 3, 5]), executors, 2000);
            }
        }
    });
}
