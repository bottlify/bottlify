/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the waiters' queues in Rust (`sched-rust/waits.rs`, `wait-rows.js`): seeded programs
 * of several threads over `sync.js` as it was with lists and as it is, every answer, every wake in
 * its order, every queue and every object's state alike.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { testRun } from '../../../system/byte-run.fixture.js';
import { createSyncObjects } from './sync.js';
import { createSyncObjects as withLists } from './sync.reference.fixture.js';

const [THREADS, MOST, STEPS] = [5, 3, 400];
const QUEUED = 0xffffffff;
const TIMEOUT = 0x102;
const KINDS = ['', 'event', 'mutex', 'semaphore'];
/** What is made: its kind, whether it stays signalled, its state at first. */
const MADE = [[1, 0, 0], [1, 0, 1], [1, 1, 0], [2, 0, 0], [3, 0, 1], [3, 0, 0], [2, 0, 0],
    [1, 1, 1]];

/** A process's objects and threads. @param {typeof createSyncObjects} create */
function machine(create){
    /** @type {any[]} */
    const wakes = [];
    /** @type {any[]} */
    const threads = Array.from({ length: THREADS }, (_, at)=>({ id: at * 4 + 4, name: `t${at}`,
        state: 'ready', waitResult: null, suspendCount: 0 }));
    const sync = create({ run: testRun, scheduler: {
        block: (/** @type {any} */ thread)=>{
            thread.state = 'blocked';
        },
        wake: (/** @type {any} */ thread)=>{
            thread.state = 'ready';
            wakes.push([threads.indexOf(thread), thread.waitResult]);
            return true;
        } } });
    /** @type {any[]} */
    const objects = MADE.map(([kind, stays, first])=>(kind === 1
        ? sync.createEvent({ manualReset: stays === 1, signalled: first === 1 })
        : kind === 2 ? sync.createMutex()
            : sync.createSemaphore({ initial: first, maximum: MOST })));
    return {
        wakes,
        wait(/** @type {number} */ at, /** @type {number[]} */ set, /** @type {boolean} */ all){
            const ones = set.map(one=>objects[one]);
            const answer = set.length === 1 && !all ? sync.wait(ones[0], threads[at])
                : all ? sync.waitAll(ones, threads[at]) : sync.waitAny(ones, threads[at]);
            return answer === null ? QUEUED
                : typeof answer === 'object' ? answer.index + answer.result : answer;
        },
        poll(/** @type {number} */ at, /** @type {number[]} */ set){
            const answer = sync.pollAny(set.map(one=>objects[one]), threads[at]);
            return answer === null ? QUEUED : answer.index + answer.result;
        },
        set: (/** @type {number} */ one)=>void sync.setEvent(objects[one]),
        reset: (/** @type {number} */ one)=>void sync.resetEvent(objects[one]),
        release(/** @type {number} */ one, /** @type {number} */ count){
            const object = /** @type {any} */ (objects[one]);
            return object.count + count > object.maximum ? 0
                : (sync.releaseSemaphore(object, count), 1);
        },
        unlock: (/** @type {number} */ at, /** @type {number} */ one)=>
            Number(sync.releaseMutex(objects[one], threads[at])),
        runsOut(/** @type {number} */ at){
            sync.stopWaiting(threads[at]);
            threads[at].state = 'ready';
        },
        suspend(/** @type {number} */ at, /** @type {boolean} */ on){
            threads[at].suspendCount = Number(on);
            on || sync.retry(threads[at]);
        },
        end(/** @type {number} */ at){
            sync.stopWaiting(threads[at]);
            threads[at].state = 'ready';
            sync.abandonMutexesOwnedBy(threads[at]);
        },
        waits: (/** @type {number} */ at)=>threads[at].state === 'blocked',
        queues: ()=>objects.map((/** @type {any} */ one)=>
            one.waiters.list().map((/** @type {any} */ waiting)=>waiting.name)),
        close: ()=>sync.settleAll(()=>true, threads),
        states: ()=>objects.map((/** @type {any} */ one)=>(one.kind === KINDS[1]
            ? Number(one.signalled) : one.kind === KINDS[2]
                ? [one.owner === null ? -1 : threads.indexOf(one.owner), one.recursion]
                : one.count)),
    };
}

test('a program\'s waits end the same, in the same order, in Rust', ()=>{
    /** What each was seen to do, so that none of it is a program nobody waited in. */
    const seen = { steps: 0, queued: 0, wakes: 0, abandoned: 0, sets: 0, resumed: 0 };
    for (let seed = 1; seed <= 1000; seed++)
    {
        const next = random(seed);
        const below = (/** @type {number} */ count)=>Math.floor(next() * count);
        const [one, other] = [machine(/** @type {any} */ (withLists)), machine(createSyncObjects)];
        const suspended = new Array(THREADS).fill(false);
        /** @type {string[]} */
        const said = [];
        const both = (/** @type {string} */ name, /** @type {any[]} */ ...args)=>{
            seen.steps++;
            said.push(`${name} ${JSON.stringify(args)}`);
            const [was, is] = [one, other].map(each=>
                /** @type {any} */ (each)[name](...args));
            const where = `seed ${seed}: ${said.slice(-6).join('; ')}`;
            assert.deepEqual(is, was, where);
            assert.deepEqual(other.wakes, one.wakes, where);
            assert.deepEqual(other.states(), one.states(), where);
            assert.deepEqual(other.queues(), one.queues(), where);
            return was;
        };
        for (let step = 0; step < STEPS; step++)
        {
            const at = below(THREADS);
            const roll = next();
            const object = below(MADE.length);
            if (roll < 0.05)
            {
                suspended[at] = !suspended[at];
                const before = one.wakes.length;
                both('suspend', at, suspended[at]);
                seen.resumed += one.wakes.length - before;
            }
            else if (one.waits(at))
            {
                roll < 0.12 && both('runsOut', at);
            }
            else if (roll < 0.07)
            {
                both('end', at);
            }
            else if (roll < 0.5)
            {
                const set = [...new Set([object, ...next() < 0.5 ? []
                    : [below(MADE.length), below(MADE.length)]])];
                const all = set.length > 1 && next() < 0.5;
                seen.sets += Number(all);
                const answer = roll < 0.12 ? both('poll', at, set) : both('wait', at, set, all);
                seen.queued += Number(answer === QUEUED);
                seen.abandoned += Number(answer !== QUEUED && answer >= 0x80);
            }
            else
            {
                const [kind] = MADE[object];
                kind === 1 ? both(next() < 0.7 ? 'set' : 'reset', object)
                    : kind === 2 ? both('unlock', at, object)
                        : both('release', object, 1 + below(MOST + 1));
            }
        }
        one.close();
        other.close();
        seen.wakes += one.wakes.length;
        seen.abandoned += one.wakes.filter(([, answer])=>answer >= 0x80 && answer < TIMEOUT).length;
    }
    for (const [name, count] of Object.entries(seen))
    {
        assert.ok(count > 500, `${name}: ${count}`);
    }
});
