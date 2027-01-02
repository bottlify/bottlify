/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of executors that put their threads to sleep themselves (`sched-rust/sleeps.rs`), over
 * the process's own queues and beside its own waits: nothing given twice, nothing lost, nobody left
 * asleep, and the queues and the lock as they were.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { random } from '../../../../cork/src/testing/sequences.js';
import { testRun } from '../../system/byte-run.fixture.js';
import { placeWords, runWords, wordsAt } from '../../system/placed-words.js';
import { Word } from '../cpu/internal/executor-channel.js';
import { POST_WORDS, openPosts } from '../cpu/internal/posts.js';
import { SyncKind, createSyncObjects } from './internal/sync.js';
import { createSyncWords, pinWords } from './internal/sync-words.js';

const [HANDLES, EVENTS, SEMAPHORES] = [0x100, 0x200, 0x300];
const SLOTS = 16;
const MOST = 1000;
const WAITS = 20_000;
const LAST = 4;
const [LOCK, BROKEN] = [8, 9];

for (const count of [1, 2, 4])
{
    test(`executors that sleep by themselves, ${count} beside the process's own waits: each signal`
        + ' is given once, and nobody is left asleep', { timeout: 120_000 }, async()=>{
        const ram = placeWords(testRun, 0x400 / 4, 'ram');
        wordsAt(ram).fill(0);
        const all = new Int32Array(testRun.memory.buffer);
        const at = (/** @type {number} */ address)=>(ram.at + address) / 4;
        const memory = { readU32: (/** @type {number} */ address)=>Atomics.load(all, at(address)) >>> 0,
            writeU32: (/** @type {number} */ address, /** @type {number} */ value)=>
                void Atomics.store(all, at(address), value | 0),
            compareExchangeU32: (/** @type {number} */ address, /** @type {number} */ was,
                /** @type {number} */ value)=>
                Atomics.compareExchange(all, at(address), was | 0, value | 0) >>> 0 };
        const words = createSyncWords(memory, ()=>null);
        const given = [0, 0, 0, 0, 0];
        /** @type {any} */
        let waiting = null;
        const sync = createSyncObjects({ words, run: testRun, scheduler: {
            block: (/** @type {any} */ thread)=>{
                thread.state = 'blocked';
            },
            wake: (/** @type {any} */ thread)=>{
                thread.state = 'ready';
                given[waiting]++;
                return true;
            } } });
        const woken = sync.queues();
        const pinned = pinWords(testRun, words, { at: at(HANDLES), count: 16 }, [{ from: EVENTS,
            at: at(EVENTS), count: (SEMAPHORES - EVENTS) / 4 + SLOTS * 2,
            kinds: [[SyncKind.EVENT, SLOTS], [SyncKind.SEMAPHORE, SLOTS]] }], woken);
        words.attach(SyncKind.EVENT, EVENTS, SLOTS);
        words.attach(SyncKind.SEMAPHORE, SEMAPHORES, SLOTS);
        /** @type {any[]} */
        const objects = [sync.createEvent({}), sync.createEvent({}),
            sync.createSemaphore({ initial: 0, maximum: MOST }),
            sync.createSemaphore({ initial: 0, maximum: MOST }),
            sync.createSemaphore({ initial: 0, maximum: MOST })];
        const seats = placeWords(testRun, 64, 'seats');
        wordsAt(seats).fill(0);
        const own = { name: 'own', state: 'ready', suspendCount: 0, waitResult: null,
            seat: { place: seats.at / 4 } };
        objects.forEach((object, which)=>{
            all[at(HANDLES) + which + 1] = object.word + (object.kind === SyncKind.EVENT ? 1 : 3);
            // Its place is made by its first waiter, and stays.
            sync.wait(object, own);
            sync.stopWaiting(own);
            own.state = 'ready';
        });
        words.settle();
        // An executor's calls come by the table; nothing is posted here.
        const ring = placeWords(testRun, POST_WORDS, 'posts');
        const posts = openPosts(ring);
        posts.takenBy(()=>0, pinned.tables);
        posts.serves(1, 'wait', HANDLES, memory.writeU32);
        posts.serves(2, 'waitSet', HANDLES, memory.writeU32);
        const records = placeWords(testRun, count * Word.CLOCK, 'records');
        wordsAt(records).fill(0);
        const bells = placeWords(testRun, count * 16, 'bells');
        wordsAt(bells).fill(0);
        const sleepers = Array.from({ length: count }, (_, which)=>sync.sleeper(own, ()=>{
            Atomics.add(all, bells.at / 4 + which * 16, 1);
            Atomics.notify(all, bells.at / 4 + which * 16);
        }));
        const reached = { last: 0 };
        /** @type {any[]} */
        const told = [];
        const workers = sleepers.map((sleeper, which)=>{
            const worker = new Worker(new URL('sleeps.worker.fixture.js', import.meta.url), {
                workerData: { memory: testRun.memory, ring: ring.at / 4,
                    record: records.at / 4 + which * Word.CLOCK,
                    sleeper: sleeper.place, bell: bells.at / 4 + which * 16, seed: which + 1,
                    waits: WAITS, last: LAST, objects: objects.map((object, one)=>({
                        at: at(object.word), event: object.kind === SyncKind.EVENT,
                        handle: (one + 1) * 4 })) } });
            worker.on('message', one=>(one === 'last' ? reached.last++ : told.push(one)));
            return worker;
        });
        const put = [0, 0, 0, 0, 0];
        const next = random(count);
        let rounds = 0;
        const ends = ()=>reached.last === count;
        while (!ends())
        {
            // Mostly in the thick of it, where a change half made would be met; then so slow that
            // waits run out.
            const slow = ++rounds % 50 > 40;
            for (let step = 0; step < (slow ? count : 2000); step++)
            {
                const which = Math.floor(next() * LAST);
                const what = next();
                if (own.state === 'blocked' && what < 0.1)
                {
                    sync.stopWaiting(own);
                    own.state = 'ready';
                }
                else if (own.state === 'ready' && what < 0.2)
                {
                    waiting = which;
                    sync.wait(objects[which], own) !== null && given[which]++;
                }
                else if (what < 0.3)
                {
                    words.settle();
                }
                else if (which < 2)
                {
                    put[which]++;
                    sync.setEvent(objects[which]);
                }
                else if (objects[which].count < MOST / 2)
                {
                    put[which]++;
                    sync.releaseSemaphore(objects[which], 1);
                }
            }
            await new Promise(resolve=>(slow ? setTimeout(resolve, 1) : setImmediate(resolve)));
        }
        sync.stopWaiting(own);
        own.state = 'ready';
        // All of them wait for the last one now, with no time to run out.
        for (let one = 0; one < count; one++)
        {
            await new Promise(resolve=>setTimeout(resolve, 10));
            sync.releaseSemaphore(objects[LAST], 1);
        }
        while (told.length < count)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        await Promise.all(workers.map(worker=>worker.terminate()));
        const sum = (/** @type {(one: any) => number} */ of)=>told.reduce((all_, one)=>
            all_ + of(one), 0);
        assert.ok(told.every(one=>one.woke), 'each was woken');
        assert.ok(sum(one=>one.sets) > 10 && sum(one=>one.wholes) > 10, JSON.stringify(told));
        assert.ok(sum(one=>one.handed) > 100 && sum(one=>one.timedOut) > 10 * count,
            JSON.stringify(told));
        for (const which of [2, 3])
        {
            assert.equal(given[which] + sum(one=>one.given[which]) + objects[which].count,
                put[which], `semaphore ${which}: what was put is given or there`);
        }
        for (const which of [0, 1])
        {
            assert.ok(given[which] + sum(one=>one.given[which])
                + Number(objects[which].signalled) <= put[which],
            `event ${which}: none given twice`);
        }
        const reach = runWords(testRun);
        assert.deepEqual(objects.map(object=>object.waiters.count), objects.map(()=>0));
        assert.deepEqual([reach(woken)[woken], reach(woken)[woken + 1], reach(woken)[woken + LOCK],
            reach(woken)[woken + BROKEN]], [0, 0, 0, 0], 'nobody on the list, the lock given back');
        sleepers.forEach(sleeper=>sync.unsleeper(sleeper));
        sync.settleAll(()=>true, [own]);
        [pinned.at, ring.at, records.at, seats.at, bells.at, ram.at]
            .forEach(one=>testRun.give(one));
    });
}
