/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { placeWords, wordsAt } from '../../../system/placed-words.js';
import { schedKernelOf } from '../../kernel/internal/sched-kernel.js';
import { testRun } from '../../../system/byte-run.fixture.js';
import { POST_WORDS, Posted, openPosts } from './posts.js';
import { referenceTaker } from './posts.reference.fixture.js';

const HANDLES = 0x1000;
const EVENT = 0x2000;
const SEMAPHORE = 0x2010;
const flag = ()=>{};
/** Handles 4 and 8: an event and a semaphore the host keeps, its count and its maximum. */
const guest = ()=>{
    const words = new Int32Array(0x4000);
    words[HANDLES / 4 + 1] = EVENT + 1;
    words[HANDLES / 4 + 2] = SEMAPHORE + 3;
    words[EVENT / 4] = 0x80;
    words[SEMAPHORE / 4] = 0 << 1 | 1;
    words[SEMAPHORE / 4 + 1] = 5;
    return words;
};

/** @param {Int32Array} words @param {() => void} [beforeClaim] */
function served(words, beforeClaim){
    const placed = placeWords(testRun, POST_WORDS, 'posts');
    const posts = openPosts(placed, beforeClaim);
    /** @type {any[]} */
    const did = [];
    posts.takenBy(referenceTaker(placed, {
        [Posted.SEMAPHORE]: (handle, amount)=>{
            did.push(['semaphore', handle, amount]);
            Atomics.add(words, SEMAPHORE / 4, amount << 1);
        },
        [Posted.EVENT]: handle=>did.push(['event', handle]),
    }));
    posts.serves(41, 'semaphore', HANDLES, ()=>{});
    posts.serves(42, 'event', HANDLES, ()=>{});
    return { posts, placed, did, word: (/** @type {number} */ at)=>Atomics.load(words, at / 4) };
}

if (isMainThread)
{
    test('a call is posted where the host keeps its object and has room, and done in order', ()=>{
        const words = guest();
        const { posts, did, word } = served(words);
        assert.deepEqual([40, 41, 42].map(posts.kindOf),
            [Posted.NOTHING, Posted.SEMAPHORE, Posted.EVENT]);
        assert.equal(posts.waiting(), false);
        assert.ok(posts.post(Posted.SEMAPHORE, 8, 2, word, flag));
        assert.ok(posts.post(Posted.EVENT, 4, 0, word, flag));
        assert.ok(posts.post(Posted.SEMAPHORE, 8, 3, word, flag), 'up to its maximum');
        assert.equal(posts.post(Posted.SEMAPHORE, 8, 1, word, flag), false, 'not past it');
        assert.deepEqual(did, [], 'nothing before it is taken');
        assert.ok(posts.waiting());
        assert.equal(posts.take(), 3);
        assert.deepEqual(did, [['semaphore', 8, 2], ['event', 4], ['semaphore', 8, 3]]);
        assert.equal(posts.waiting(), false);
        assert.equal(posts.post(Posted.SEMAPHORE, 8, 1, word, flag), false, 'it is there by now');

        for (const [handle, amount, why] of /** @type {[number, number, string][]} */ ([
            [12, 1, 'no such handle'], [4, 1, 'of another kind'], [0x10000, 1, 'past the words'],
            [8, 0, 'no amount'], [8, -1, 'a negative one'], [8, 0x10000, 'one too large']]))
        {
            assert.equal(posts.post(Posted.SEMAPHORE, handle, amount, word, flag), false, why);
        }
        words[EVENT / 4] = 0;
        assert.equal(posts.post(Posted.EVENT, 4, 0, word, flag), false, 'the guest has its word');
        assert.equal(posts.take(), 0, 'what was refused is none');
    });

    test('a word goes back to the guest while nothing is posted, and nothing is meanwhile', ()=>{
        const words = guest();
        let between = ()=>{};
        const { posts, word } = served(words, ()=>between());
        assert.ok(posts.post(Posted.EVENT, 4, 0, word, flag));
        assert.equal(posts.whileEmpty(()=>assert.fail('something waits')), false);
        posts.take();
        assert.ok(posts.whileEmpty(()=>{
            assert.equal(posts.post(Posted.EVENT, 4, 0, word, flag), false, 'shut');
        }));
        // Handed back between a look at the ring and the claim of a place in it.
        between = ()=>{
            between = ()=>{};
            assert.ok(posts.whileEmpty(()=>{
                words[EVENT / 4] = 0;
            }));
        };
        assert.equal(posts.post(Posted.EVENT, 4, 0, word, flag), false, 'looked at after');
        assert.equal(posts.take(), 0);
    });

    test('the ring holds no more than it has room for, and goes round', ()=>{
        const { posts, did, word } = served(guest());
        let sent = 0;
        while (posts.post(Posted.EVENT, 4, 0, word, flag))
        {
            sent++;
        }
        assert.ok(sent > 200 && sent < 256, `${sent}`);
        for (let round = 0; round < 5; round++)
        {
            assert.equal(posts.take(), sent);
            for (let n = 0; n < sent; n++)
            {
                assert.ok(posts.post(Posted.EVENT, 4, 0, word, flag));
            }
        }
        assert.equal(did.length, sent * 5);
    });

    test('what is posted of a handle closed meanwhile does nothing, and is off the ring', ()=>{
        const ram = placeWords(testRun, 0x10000 / 4, 'ram');
        const words = new Int32Array(wordsAt(ram).buffer, ram.at, 0x10000 / 4);
        words.fill(0).set(guest());
        const placed = placeWords(testRun, POST_WORDS, 'posts');
        const tables = placeWords(testRun, 0x400, 'posted');
        const posts = openPosts(placed);
        const own = wordsAt(tables).fill(0);
        own.set([(ram.at + HANDLES) / 4, (ram.at + EVENT) / 4, EVENT, tables.at / 4 + 5, 0x300]);
        const { posts_take: take } = schedKernelOf(testRun.memory);
        posts.takenBy(ring=>take(ring, tables.at / 4, tables.at / 4 + 0x3f0));
        posts.serves(41, 'semaphore', HANDLES, ()=>{});
        const word = (/** @type {number} */ at)=>Number(Atomics.load(words, at / 4));
        // Closed, and another kind's since; past the objects' words; of less room than asked.
        for (const [said, most] of [[0, 5], [EVENT + 1, 5], [0xf000 + 3, 5], [SEMAPHORE + 3, 1]])
        {
            words.set(guest());
            assert.ok(posts.post(Posted.SEMAPHORE, 8, 2, word, flag));
            assert.ok(posts.post(Posted.EVENT, 4, 0, word, flag));
            words[HANDLES / 4 + 2] = said;
            words[HANDLES / 4 + 1] = said === EVENT + 1 ? SEMAPHORE + 3 : 0;
            words[SEMAPHORE / 4 + 1] = most;
            assert.equal(posts.take(), 2, 'both are off the ring');
            assert.deepEqual([words[SEMAPHORE / 4], words[EVENT / 4]], [1, 0x80], 'nothing moved');
            assert.equal(wordsAt(placed)[2], 0, 'nothing is still said to be posted');
        }
    });

    for (const rust of [false, true])
    {
        test('of three threads that post at once nothing is lost, nothing is done twice and each'
            + ` one's is in its order, taken by ${rust ? 'the Rust' : 'the reference'}`,
        { timeout: 60_000 }, async()=>{
            const ram = placeWords(testRun, 0x10000 / 4, 'ram');
            const shared = new Int32Array(wordsAt(ram).buffer, ram.at, 0x10000 / 4);
            shared.fill(0).set(guest());
            shared[SEMAPHORE / 4 + 1] = 0x3fffffff;
            const placed = placeWords(testRun, POST_WORDS, 'posts');
            const posts = openPosts(placed);
            const SENT = 5000;
            /** What each has sent so far, by the amount: its number in the low two bits. */
            const last = [0, 0, 0];
            let released = 0;
            if (rust)
            {
                const { posts_take: take } = schedKernelOf(testRun.memory);
                const tables = placeWords(testRun, 0x400, 'posted');
                // Nobody waits: the count is all there is.
                wordsAt(tables).fill(0).set([(ram.at + HANDLES) / 4, (ram.at + EVENT) / 4, EVENT,
                    tables.at / 4 + 5, 0x300]);
                posts.takenBy(ring=>{
                    const did = take(ring, tables.at / 4, tables.at / 4 + 0x3f0);
                    released += did & 0x7fffffff;
                    return did;
                });
            }
            else
            {
                posts.takenBy(referenceTaker(placed, { [Posted.SEMAPHORE]: (_, amount)=>{
                    assert.equal(amount >> 2, last[amount & 3] + 1, `of ${amount & 3}, in order`);
                    last[amount & 3]++;
                    Atomics.add(shared, SEMAPHORE / 4, amount << 1);
                    released++;
                } }));
            }
            posts.serves(41, 'semaphore', HANDLES, ()=>{});
            const workers = last.map((_, which)=>new Worker(new URL(import.meta.url),
                { workerData: { which, memory: testRun.memory, at: placed.at, count: placed.count,
                    shared, sent: SENT } }));
            const ended = Promise.all(workers.map(worker=>new Promise((resolve, reject)=>{
                worker.on('message', resolve);
                worker.on('error', reject);
            })));
            const running = new Set(workers);
            workers.forEach(worker=>worker.on('exit', ()=>running.delete(worker)));
            while (running.size > 0)
            {
                posts.take();
                // Now and then shut, as words go back to the guest.
                posts.whileEmpty(()=>{});
                await new Promise(resolve=>setImmediate(resolve));
            }
            await ended;
            posts.take();
            rust || assert.deepEqual(last, [SENT, SENT, SENT]);
            assert.equal(released, 3 * SENT);
            // Each amount is four times its turn and its thread's number.
            assert.equal(shared[SEMAPHORE / 4] >>> 1,
                last.reduce((sum, _, which)=>sum + 2 * SENT * (SENT + 1) + which * SENT, 0));
            assert.equal(wordsAt(placed)[2], 0, 'nothing is still said to be posted');
        });
    }
}
else
{
    const { which, memory, at, count, shared, sent } = workerData;
    const posts = openPosts({ memory, at, count });
    const word = (/** @type {number} */ where)=>Number(Atomics.load(shared, where / 4));
    for (let n = 1; n <= sent;)
    {
        n += posts.post(Posted.SEMAPHORE, 8, n << 2 | which, word, flag) ? 1 : 0;
    }
    parentPort?.postMessage('sent');
    parentPort?.close();
}
