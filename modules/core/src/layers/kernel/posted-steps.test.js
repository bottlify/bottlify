/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Another executor gives up a mutex, sets an event or releases a semaphore in the middle of what
 * the process does with it: between every two of its looks at the object's word, one after another,
 * and then from a thread of its own with pauses of any length. Nobody sleeps past what was given.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { random } from '../../../../cork/src/testing/sequences.js';
import * as guestCode from '../win32/kernel32/sync-guest.js';
import { WaitResult } from './internal/sync.js';
import { HOST, TIMEOUT, executorOver, postedKernel } from './posted.fixture.js';

/** The objects by what gives them, and how a taker finds one that is there. */
const KINDS = { mutex: { which: 5, op: 'unlock' }, event: { which: 0, op: 'set' },
    semaphore: { which: 4, op: 'release' } };
const ROUNDS = 20_000;
/** Words the two threads meet by: the round begun, the round given, a call left to the host. */
const [BEGUN, GIVEN, ASKS] = [0, 1, 2];
const HUNG_MS = 5000;

/** A turn of a loop that looks at a word. */
const idle = ()=>/** @type {any} */ (Atomics).pause();

/** @param {number} times */
function pause(times){
    for (let left = times; left > 0; left--)
    {
        idle();
    }
}
/** Mostly none, now and then a long one. @param {() => number} next */
const someTime = next=>(next() < 0.5 ? 0 : Math.floor(next() ** 4 * 3000));

if (isMainThread)
{
    /** What the process may be at, and what its caller makes of the answer: whether it has the
     * object now. @type {Record<string, (kernel: any, thread: any, which: number) => boolean>} */
    const AT = {
        'a wait': ({ answers }, thread, which)=>
            answers.wait(thread, { which }) === 0,
        'a wait for any of two': ({ answers }, thread, which)=>
            answers.waitSet(thread, { set: [1, which], all: false }) !== 'blocked',
        'a wait for all of two': ({ answers, objects, sync }, thread, which)=>{
            sync.setEvent(objects[2]);
            return answers.waitSet(thread, { set: [2, which], all: true }) !== 'blocked';
        },
        'a poll and then a wait': ({ answers }, thread, which)=>
            answers.poll(thread, { which }) === 0 || answers.wait(thread, { which }) === 0,
        'a poll of two and then a wait': ({ answers, objects, sync }, thread, which)=>
            sync.pollAny([objects[1], objects[which]], thread) !== null
                || answers.wait(thread, { which }) === 0,
        'a report and then a wait': ({ answers, sync }, thread, which)=>{
            sync.diagnostics();
            return answers.wait(thread, { which }) === 0;
        },
        'a wait, and a report': ({ answers, sync }, thread, which)=>{
            const has = answers.wait(thread, { which }) === 0;
            sync.diagnostics();
            return has;
        },
        'a wait of one suspended, who goes on': ({ answers, sync }, thread, which)=>{
            const has = answers.wait(thread, { which }) === 0;
            thread.suspendCount = 1;
            sync.retry(thread);
            thread.suspendCount = 0;
            return sync.retry(thread) || has;
        },
        'another that does not own it gives it up, and a wait': ({ answers, threads, sync,
            objects }, thread, which)=>
        {
            objects[which].kind === 'mutex'
                && assert.equal(sync.releaseMutex(objects[which], threads[2]), false);
            return answers.wait(thread, { which }) === 0;
        },
        'a process that ends leaves it, and a wait': ({ answers, threads, sync, objects }, thread,
            which)=>
        {
            sync.forsake(objects[which], (/** @type {any} */ one)=>one === threads[2]);
            return answers.wait(thread, { which }) === 0;
        },
        'a thread ends, and a wait': ({ answers, threads, sync }, thread, which)=>{
            sync.abandonMutexesOwnedBy(threads[2]);
            return answers.wait(thread, { which }) === 0;
        },
        'its owner being ended, and a wait': ({ answers, threads, sync }, thread, which)=>{
            sync.abandonMutexesOwnedBy(threads[0]);
            const answer = answers.wait(thread, { which });
            return answer === 0 || answer === WaitResult.ABANDONED;
        },
    };

    /** The object given by another executor at the process's step `at`; how many steps there were.
     * @param {string} name @param {{ which: number, op: string }} kind @param {number} at */
    const given = (name, { which, op }, at)=>{
        let step = 0;
        /** @type {string | null} */
        let by = null;
        /** @type {any} */
        let kernel = null;
        const give = ()=>{
            const call = { op, which, n: 1 };
            by = kernel.inGuest(kernel.threads[0], call) !== HOST ? 'guest'
                : kernel.byTable(kernel.threads[0], call) ? 'table' : 'host';
        };
        let counting = false;
        kernel = postedKernel(guestCode, ()=>{
            if (counting && step++ === at)
            {
                give();
            }
        });
        const { threads, objects, answers, posts, sync, table } = kernel;
        const [owner, thread] = threads;
        op === 'unlock' && assert.equal(answers.wait(owner, { which }), 0);
        const where = `${name}, ${objects[which].kind}, given at step ${at}`;
        counting = true;
        const has = AT[name](kernel, thread, which);
        counting = false;
        by ?? give();
        // As the process's thread does between turns; what the table refused is asked of it.
        posts.take();
        if (by === 'host')
        {
            const did = answers[op](owner, { which, n: 1 });
            // One taken from a thread that is ended is no more its own.
            assert.ok(did === 1 || name.startsWith('its owner'), where);
        }
        table.settle();
        assert.ok(has || thread.state === 'ready', `${where} by the ${by}: it sleeps for good`);
        assert.equal(answers.poll(threads[2], { which }), TIMEOUT, `${where}: given once`);
        op === 'unlock' && assert.equal(sync.releaseMutex(objects[which], thread), true, where);
        kernel.close();
        return { steps: step, by };
    };

    for (const name of Object.keys(AT))
    {
        test(`what is given in the middle of ${name} is had, at every step`, ()=>{
            /** @type {Record<string, number>} */
            const ways = { guest: 0, table: 0, host: 0 };
            for (const kind of Object.values(KINDS))
            {
                for (let at = 0, steps = 1; at <= steps; at++)
                {
                    const said = given(name, kind, at);
                    ({ steps } = said);
                    ways[/** @type {string} */ (/** @type {unknown} */ (said.by))]++;
                }
            }
            assert.ok(ways.table > 5, `${JSON.stringify(ways)}: by the table`);
        });
    }

    for (const [name, { which, op }] of Object.entries(KINDS))
    {
        test(`${name}: two threads, one that gives and one that waits for good, ${ROUNDS} times`,
            { timeout: 120_000 }, async()=>{
                const next = random(7);
                let pausing = false;
                const kernel = postedKernel(guestCode, ()=>{
                    pausing && pause(someTime(next));
                });
                const { threads, objects, answers, posts, table, places } = kernel;
                const [owner, thread] = threads;
                const meet = new Int32Array(new SharedArrayBuffer(16));
                const other = new Worker(new URL(import.meta.url), { workerData: { places, meet,
                    which, op } });
                const ended = new Promise((resolve, reject)=>{
                    other.on('exit', resolve);
                    other.on('error', reject);
                });
                let queued = 0;
                /** As the process's thread does between turns. @param {() => boolean} until
                 * @param {string} what */
                const turns = (until, what)=>{
                    const since = performance.now();
                    for (let looks = 0; !until(); looks++)
                    {
                        posts.waiting() && posts.take();
                        if (Atomics.load(meet, ASKS) === 1)
                        {
                            posts.take();
                            assert.equal(answers[op](owner, { which, n: 1 }), 1, what);
                            Atomics.store(meet, ASKS, 0);
                        }
                        if ((looks & 1023) === 0 && performance.now() - since > HUNG_MS)
                        {
                            assert.fail(what);
                        }
                    }
                };
                try
                {
                    for (let round = 1; round <= ROUNDS; round++)
                    {
                        op === 'unlock' && assert.equal(answers.wait(owner, { which }), 0);
                        table.settle();
                        Atomics.store(meet, BEGUN, round);
                        pause(someTime(next));
                        pausing = true;
                        posts.waiting() && posts.take();
                        const has = answers.wait(thread, { which }) === 0;
                        pausing = false;
                        queued += has ? 0 : 1;
                        turns(()=>thread.state === 'ready', `round ${round}: it sleeps for good`);
                        turns(()=>Atomics.load(meet, GIVEN) === round, `round ${round}: not given`);
                        posts.take();
                        op === 'unlock'
                            && assert.ok(kernel.sync.releaseMutex(objects[which], thread));
                    }
                }
                finally
                {
                    Atomics.store(meet, BEGUN, -1);
                    Atomics.store(meet, ASKS, 0);
                    await ended;
                }
                const posted = posts.answered()[name];
                assert.ok(queued > ROUNDS / 100 && posted > ROUNDS / 50,
                    `${queued} stood in the queue, ${posted} were given by the table`);
                kernel.close();
            });
    }
}
else
{
    const { places, which, op } = workerData;
    const meet = /** @type {Int32Array} */ (workerData.meet);
    const { byTable, inGuest } = executorOver(places, guestCode);
    const next = random(11);
    const thread = { id: 4 };
    for (let round = 1; ; round++)
    {
        // Begun, or over (-1).
        while (Atomics.load(meet, BEGUN) < round && Atomics.load(meet, BEGUN) >= 0)
        {
            idle();
        }
        if (Atomics.load(meet, BEGUN) < 0)
        {
            break;
        }
        pause(someTime(next));
        const call = { op, which, n: 1 };
        if (inGuest(thread, call) === HOST && !byTable(thread, call))
        {
            Atomics.store(meet, ASKS, 1);
            while (Atomics.load(meet, ASKS) === 1)
            {
                idle();
            }
        }
        Atomics.store(meet, GIVEN, round);
    }
}
