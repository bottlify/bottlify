/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of calls that are posted and not waited for (`cpu/internal/posts.js`): seeded programs
 * of three threads whose calls are the guest's own code's, else posted, else the host's, and what
 * is posted done late, as another executor's is; waits are slept through by their own threads too
 * (`sched-rust/sleeps.rs`). What they saw is played again in its order over
 * objects with no words and no posts: every answer and every wake is the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../../../cork/src/testing/sequences.js';
import * as guestCode from '../win32/kernel32/sync-guest.js';
import { SyncKind } from './internal/sync.js';
import { HOST, kernel, postedKernel } from './posted.fixture.js';

/** A seeded program with posts; what it did and saw, and how many calls were posted.
 * @param {number} seed @param {number} late  how seldom what is posted is done by itself */
function play(seed, late){
    const next = random(seed);
    const pick = (/** @type {any[]} */ list)=>list[Math.floor(next() * list.length)];
    const { threads, objects, wakes, answers, posts, table, taker, tables, byTable, inGuest,
        falls, wakesByTime, close } = postedKernel(guestCode);
    const kept = ()=>objects.filter(table.keeps).length;
    posts.takenBy((/** @type {number} */ ring)=>{
        const before = kept();
        const did = taker(ring);
        assert.ok(!posts.waiting() || kept() >= before, `seed ${seed}: one went back too soon`);
        return did;
    }, tables);
    /** @type {{ thread: number, call: any, answer: any }[]} */
    const history = [];
    /** @type {Record<string, number>} */
    const posted = {};
    let setsInGuest = 0;
    // Slept through by their own threads, and of them those with something of others' posted.
    let sleeps = 0;
    let beside = 0;
    for (let step = 0; step < 300; step++)
    {
        if (next() < late)
        {
            posts.take();
        }
        let ready = threads.filter((/** @type {any} */ one)=>one.state === 'ready');
        if (ready.length === 0 && posts.take() > 0)
        {
            ready = threads.filter((/** @type {any} */ one)=>one.state === 'ready');
        }
        const timed = threads.filter((/** @type {any} */ one)=>one.state === 'blocked' && one.timed);
        if (timed.length > 0 && (ready.length === 0 || next() < 0.05))
        {
            const thread = pick(timed);
            posts.take();
            // One that was woken by what was posted is no longer waiting.
            if (thread.state === 'blocked')
            {
                const ends = { op: 'runsOut' };
                history.push({ thread: threads.indexOf(thread), call: ends,
                    answer: thread.asleep ? wakesByTime(thread) : answers.runsOut(thread, ends) });
            }
            continue;
        }
        if (ready.length === 0)
        {
            break;
        }
        const thread = pick(ready);
        const which = Math.floor(next() * objects.length);
        const { kind } = objects[which];
        const op = next() < 0.1 ? 'waitSet' : pick(kind === SyncKind.EVENT
            ? ['set', 'set', 'set', 'reset', 'poll', 'wait', 'wait']
            : kind === SyncKind.SEMAPHORE ? ['release', 'release', 'poll', 'wait', 'wait']
                : ['unlock', 'unlock', 'poll', 'wait']);
        // A wait for good now and then: the last that can wake has to be left.
        const asked = { op, which, n: 1 + Math.floor(next() * 2), timed: next() < 0.9,
            all: next() < 0.5, set: [...new Set([which, Math.floor(next() * objects.length)])] };
        let answer = inGuest(thread, asked);
        setsInGuest += op === 'waitSet' && answer !== HOST ? 1 : 0;
        if (answer === HOST && byTable(thread, asked))
        {
            answer = 1;
            posted[op] = (posted[op] ?? 0) + 1;
        }
        if (answer === HOST && op.startsWith('wait') && next() < 0.7 && falls(thread, asked))
        {
            sleeps++;
            beside += posts.waiting() ? 1 : 0;
            history.push({ thread: threads.indexOf(thread), call: asked, answer: 'blocked' });
            continue;
        }
        if (answer === HOST)
        {
            posts.take();
            thread.waitResult = null;
            answer = answers[op](thread, asked);
        }
        history.push({ thread: threads.indexOf(thread), call: asked, answer });
        table.settle();
    }
    posts.take();
    close();
    return { history, wakes, posted, setsInGuest, sleeps, beside };
}

for (const [name, late] of /** @type {[string, number][]} */ ([['seldom', 0.05], ['soon', 0.5]]))
{
    test(`what is posted, done ${name}, is seen by nobody but as done at once`, ()=>{
        /** @type {Record<string, number>} */
        const all = { set: 0, release: 0, unlock: 0 };
        let sets = 0;
        let slept = 0;
        let passed = 0;
        for (let seed = 1; seed <= 1500; seed++)
        {
            const { history, wakes, posted, setsInGuest, sleeps, beside } = play(seed, late);
            slept += sleeps;
            passed += beside;
            for (const [op, count] of Object.entries(posted))
            {
                all[op] += count;
            }
            sets += setsInGuest;
            const plain = kernel();
            history.forEach(({ thread, call, answer }, step)=>{
                const own = plain.threads[thread];
                assert.equal(own.state, call.op === 'runsOut' ? 'blocked' : 'ready',
                    `seed ${seed}, step ${step}: ${call.op}`);
                own.waitResult = null;
                assert.deepEqual(plain.answers[call.op](own, call), answer,
                    `seed ${seed}, step ${step}: ${JSON.stringify(call)}`);
            });
            assert.deepEqual(wakes, plain.wakes, `seed ${seed}: the wakes`);
        }
        for (const [op, count] of Object.entries(all))
        {
            assert.ok(count > 1000, `${op}: ${count} posted`);
        }
        assert.ok(slept > 5000 && passed > 500,
            `${slept} slept through, ${passed} beside what was posted`);
        assert.ok(sets > 3000, `${sets} waits for a set answered in the guest`);
    });
}
