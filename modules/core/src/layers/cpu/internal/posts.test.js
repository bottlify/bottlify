/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { placeWords, wordsAt } from '../../../system/placed-words.js';
import { PLACE, schedKernelOf } from '../../kernel/internal/sched-kernel.js';
import { testRun } from '../../../system/byte-run.fixture.js';
import { MOST_ARGUMENTS, Word } from './executor-channel.js';
import { FLAG, POST_WORDS, openPosts } from './posts.js';
import { referenceTaker } from './posts.reference.fixture.js';

/** Where things lie in a guest's memory of 128 KiB. */
const HANDLES = 0x1000;
const EVENT = 0x12000;
const SEMAPHORE = 0x12010;
const MUTEX = 0x13000;
const [EVENT_HANDLE, SEMAPHORE_HANDLE, MUTEX_HANDLE] = [4, 8, 12];
const [RELEASE_SEMAPHORE, SET_EVENT, RELEASE_MUTEX] = [41, 42, 43];
/** The thread that calls, by its id, and another. */
const [MINE, OTHERS] = [0x104, 0x108];
const RAM = 0x20000;
const THREAD_WORD = Word.THREAD;
const TABLES = 0x400;
/** Past the tables: a list of the woken. */
const WOKEN = 0x3f0;
const kernel = schedKernelOf(testRun.memory);

/** An executor's record of a call, and the call. @param {number} ring  by word
 * @param {number} record  by word @param {Int32Array} view  its words */
const caller = (ring, record, view)=>(/** @type {number} */ trap,
    /** @type {number[]} */ ...given)=>
{
    view[Word.TRAP - THREAD_WORD] = trap;
    for (let at = 0; at < MOST_ARGUMENTS * 2; at++)
    {
        view[Word.ARGUMENTS - THREAD_WORD + at] = given[at] ?? 0;
    }
    return kernel.answers(ring, record) === 1;
};
/** Handle 4 names an event, 8 a semaphore and 12 a mutex, all the host's. @param {Int32Array} words */
const fill = words=>{
    words.fill(0);
    words[HANDLES / 4 + 1] = EVENT + 1;
    words[HANDLES / 4 + 2] = SEMAPHORE + 3;
    words[HANDLES / 4 + 3] = MUTEX + 2;
    words[EVENT / 4] = 0x80;
    words[SEMAPHORE / 4] = 0 << 1 | 1;
    words[SEMAPHORE / 4 + 1] = 5;
    words[MUTEX / 4] = MINE << 8 | 0x80 | 1;
};

/** A ring over a guest's memory in the run's, its calls and what was done of them.
 * @param {(placed: any, tables: number) => (ring: number) => number} [takerOf] */
function served(takerOf){
    const ram = placeWords(testRun, RAM / 4, 'ram');
    const words = new Int32Array(wordsAt(ram).buffer, ram.at, RAM / 4);
    fill(words);
    const placed = placeWords(testRun, POST_WORDS, 'posts');
    const tables = placeWords(testRun, TABLES, 'posted');
    const at = (/** @type {number} */ address)=>(ram.at + address) / 4;
    // Nobody waits: no object has a place.
    wordsAt(tables).fill(0).set([at(HANDLES), at(EVENT), EVENT, tables.at / 4 + 9, 0x100,
        at(MUTEX), MUTEX, tables.at / 4 + 9, 0x100]);
    const posts = openPosts(placed);
    /** @type {any[]} */
    const did = [];
    const taker = takerOf?.(placed, tables.at / 4) ?? referenceTaker(placed, {
        1: (handle, amount)=>{
            did.push(['semaphore', handle, amount]);
            Atomics.add(words, SEMAPHORE / 4, amount << 1);
        },
        2: handle=>did.push(['event', handle]),
        3: (_, index)=>did.push(['mutex', index]),
    });
    posts.takenBy(taker, tables.at / 4);
    posts.serves(RELEASE_SEMAPHORE, 'semaphore', HANDLES, (to, value)=>{
        words[to / 4] = value;
    });
    posts.serves(SET_EVENT, 'event', HANDLES, (to, value)=>{
        words[to / 4] = value;
    });
    posts.serves(RELEASE_MUTEX, 'mutex', HANDLES, (to, value)=>{
        words[to / 4] = value;
    });
    const record = placeWords(testRun, 64, 'call');
    const thread = placeWords(testRun, PLACE.WORDS, 'thread');
    wordsAt(thread)[PLACE.ID] = MINE;
    const view = wordsAt(record).fill(0);
    view[0] = thread.at / 4;
    return { posts, placed, did, words, thread: wordsAt(thread), view,
        call: caller(placed.at / 4, record.at / 4, view) };
}
/** Taken by the Rust, whoever is woken on a list past the tables. */
const byRust = (/** @type {any} */ _, /** @type {number} */ tables)=>
    (/** @type {number} */ ring)=>kernel.posts_take(ring, tables, tables + WOKEN);

if (isMainThread)
{
    test('a call is answered where the host keeps its object and has room, and done in order', ()=>{
        const { posts, did, call, view, words } = served();
        assert.deepEqual([40, 41, 42, 43].map(posts.argumentsOf), [-1, 3, 1, 1]);
        assert.equal(posts.waiting(), false);
        assert.ok(call(RELEASE_SEMAPHORE, SEMAPHORE_HANDLE, 0, 2));
        assert.deepEqual([view[Word.ANSWER - THREAD_WORD], view[Word.ANSWER - THREAD_WORD + 1]],
            [1, 0], 'TRUE');
        assert.equal(words[(HANDLES + FLAG) / 4], 1, 'and the guest is told to ask');
        assert.ok(call(SET_EVENT, EVENT_HANDLE));
        assert.ok(call(RELEASE_SEMAPHORE, SEMAPHORE_HANDLE, 0, 3), 'up to its maximum');
        assert.equal(call(RELEASE_SEMAPHORE, SEMAPHORE_HANDLE, 0, 1), false, 'not past it');
        assert.ok(call(RELEASE_MUTEX, MUTEX_HANDLE));
        assert.deepEqual(did, [], 'nothing before it is taken');
        assert.ok(posts.waiting());
        assert.equal(posts.take(), 4);
        assert.deepEqual(did, [['semaphore', 8, 2], ['event', 4], ['semaphore', 8, 3],
            ['mutex', 0]]);
        assert.deepEqual(posts.answered(), { semaphore: 2, event: 1, mutex: 1, wait: 0,
            waitSet: 0, sleep: 0 });
        assert.equal(words[(HANDLES + FLAG) / 4], 0, 'nothing is posted');
        assert.equal(posts.waiting(), false);
        assert.equal(call(RELEASE_SEMAPHORE, SEMAPHORE_HANDLE, 0, 1), false, 'it is there by now');
        assert.equal(call(40, EVENT_HANDLE), false, 'a call of no row');

        for (const [given, why] of /** @type {[number[], string][]} */ ([
            [[16, 0, 1], 'no such handle'], [[EVENT_HANDLE, 0, 1], 'of another kind'],
            [[0x10000, 0, 1], 'past the words'], [[8, 0, 0], 'no amount'],
            [[8, 0, -1], 'a negative one'], [[8, 0, 0x10000], 'one too large'],
            [[8, 0, 1, 0, 0x5000], 'its count before asked for'],
            [[8, 0, 1, 0, 0, 1], 'asked for past 4 GiB']]))
        {
            words[SEMAPHORE / 4] = 1;
            assert.equal(call(RELEASE_SEMAPHORE, ...given), false, why);
        }
        words[EVENT / 4] = 0;
        assert.equal(call(SET_EVENT, EVENT_HANDLE), false, 'the guest has its word');
        assert.equal(posts.take(), 0, 'what was refused is none');
    });

    test('a mutex is given up by its owner alone, once for each time it was taken', ()=>{
        const { posts, call, words, thread, did } = served();
        const at = MUTEX / 4;
        words[at] = MINE << 8 | 0x80 | 3;
        assert.ok(call(RELEASE_MUTEX, MUTEX_HANDLE) && call(RELEASE_MUTEX, MUTEX_HANDLE));
        assert.equal(words[at], MINE << 8 | 0x80 | 1, 'its own still');
        assert.equal(posts.waiting(), false, 'nobody is to be woken');
        assert.ok(call(RELEASE_MUTEX, MUTEX_HANDLE));
        assert.equal(words[at], 0x80, 'nobody\'s, and the host\'s word');
        assert.equal(call(RELEASE_MUTEX, MUTEX_HANDLE), false, 'not its own before it is taken');
        assert.equal(posts.take(), 1);
        assert.deepEqual(did, [['mutex', 0]]);
        for (const [word, why] of /** @type {[number, string][]} */ ([
            [OTHERS << 8 | 0x80 | 1, 'another\'s'], [MINE << 8 | 1, 'the guest has its word'],
            [0x81, 'abandoned'], [0xffffff00 | 0x80, 'whose owner the word does not name']]))
        {
            words[at] = word;
            assert.equal(call(RELEASE_MUTEX, MUTEX_HANDLE), false, why);
            assert.equal(words[at], word | 0, `${why}: left as it was`);
        }
        words[at] = MINE << 8 | 0x80 | 1;
        thread[PLACE.ID] = OTHERS;
        assert.equal(call(RELEASE_MUTEX, MUTEX_HANDLE), false, 'by another thread');
        assert.equal(posts.take(), 0);
    });

    test('a word goes back to the guest while nothing is posted, and nothing is meanwhile', ()=>{
        const { posts, call, words } = served();
        assert.ok(call(SET_EVENT, EVENT_HANDLE));
        assert.equal(posts.whileEmpty(()=>assert.fail('something waits')), false);
        posts.take();
        assert.ok(posts.whileEmpty(()=>{
            assert.equal(call(SET_EVENT, EVENT_HANDLE), false, 'shut');
            assert.equal(call(RELEASE_MUTEX, MUTEX_HANDLE), false, 'shut');
            assert.equal(words[MUTEX / 4], MINE << 8 | 0x80 | 1, 'and its own still');
        }));
        assert.ok(call(SET_EVENT, EVENT_HANDLE), 'open again');
        assert.equal(posts.take(), 1);
    });

    test('the ring holds no more than it has room for, and goes round', ()=>{
        const { posts, did, call } = served();
        let sent = 0;
        while (call(SET_EVENT, EVENT_HANDLE))
        {
            sent++;
        }
        assert.ok(sent > 200 && sent < 256, `${sent}`);
        for (let round = 0; round < 5; round++)
        {
            assert.equal(posts.take(), sent);
            for (let n = 0; n < sent; n++)
            {
                assert.ok(call(SET_EVENT, EVENT_HANDLE));
            }
        }
        assert.equal(did.length, sent * 5);
    });

    test('what is posted of a handle closed meanwhile does nothing, and is off the ring', ()=>{
        const { posts, placed, call, words } = served(byRust);
        // Closed, and another kind's since; past the objects' words; of less room than asked.
        for (const [said, most] of [[0, 5], [EVENT + 1, 5], [0x1f000 + 3, 5], [SEMAPHORE + 3, 1]])
        {
            fill(words);
            assert.ok(call(RELEASE_SEMAPHORE, SEMAPHORE_HANDLE, 0, 2));
            assert.ok(call(SET_EVENT, EVENT_HANDLE));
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
            const SENT = 5000;
            /** What each has sent so far, by the amount: its number in the low two bits. */
            const last = [0, 0, 0];
            let released = 0;
            const { posts, placed, words } = served((ring, tables)=>{
                if (rust)
                {
                    return at=>{
                        const did = kernel.posts_take(at, tables, tables + WOKEN);
                        released += did & 0x7fffffff;
                        return did;
                    };
                }
                return referenceTaker(ring, { 1: (_, amount)=>{
                    assert.equal(amount >> 2, last[amount & 3] + 1, `of ${amount & 3}, in order`);
                    last[amount & 3]++;
                    Atomics.add(words, SEMAPHORE / 4, amount << 1);
                    released++;
                } });
            });
            words[SEMAPHORE / 4 + 1] = 0x3fffffff;
            const workers = last.map((_, which)=>new Worker(new URL(import.meta.url),
                { workerData: { which, memory: testRun.memory, ring: placed.at / 4,
                    record: placeWords(testRun, 64, 'call'), sent: SENT } }));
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
            assert.equal(words[SEMAPHORE / 4] >>> 1,
                last.reduce((sum, _, which)=>sum + 2 * SENT * (SENT + 1) + which * SENT, 0));
            assert.equal(wordsAt(placed)[2], 0, 'nothing is still said to be posted');
        });
    }
}
else
{
    const { which, memory, ring, record, sent } = workerData;
    const { answers } = schedKernelOf(memory);
    const view = wordsAt(record).fill(0);
    view[Word.TRAP - THREAD_WORD] = RELEASE_SEMAPHORE;
    view[Word.ARGUMENTS - THREAD_WORD] = SEMAPHORE_HANDLE;
    for (let n = 1; n <= sent;)
    {
        view[Word.ARGUMENTS - THREAD_WORD + 2] = n << 2 | which;
        n += answers(ring, record.at / 4);
    }
    parentPort?.postMessage('sent');
    parentPort?.close();
}
