/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of calls that are posted and not waited for (`cpu/internal/posts.js`): seeded programs
 * of three threads whose calls are the guest's own code's, else posted, else the host's, and what
 * is posted done late, as another executor's is. What they saw is played again in its order over
 * objects with no words and no posts: every answer and every wake is the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../../../cork/src/testing/sequences.js';
import { placeWords, runWords, wordsAt } from '../../system/placed-words.js';
import { testRun } from '../../system/byte-run.fixture.js';
import { POST_WORDS, Posted, openPosts } from '../cpu/internal/posts.js';
import * as guestCode from '../win32/kernel32/sync-guest.js';
import { schedKernelOf } from './internal/sched-kernel.js';
import { SyncKind, WaitResult, createSyncObjects } from './internal/sync.js';
import { createSyncWords } from './internal/sync-words.js';

const [HANDLES, EVENTS, MUTEXES, SEMAPHORES] = [0x1000, 0x12000, 0x12100, 0x12200];
const TEB = 0x13000;
/** Where a set of handles is written for its wait. */
const SET = 0x13800;
const TAGS = { [SyncKind.EVENT]: 1, [SyncKind.MUTEX]: 2, [SyncKind.SEMAPHORE]: 3 };
const SLOTS = 16;
const HOST = Symbol('the host\'s');
const TIMEOUT = WaitResult.TIMEOUT;
const MOST = 3;

/** The objects, over `words` or none, and their threads' wakes as they come. */
function kernel(/** @type {any} */ words = null){
    /** @type {any[]} */
    const wakes = [];
    /** @type {(thread: any) => void} */
    let stop = ()=>{};
    const threads = [0, 1, 2].map(id=>({ id: id * 4 + 4, name: `t${id}`, state: 'ready',
        waitResult: /** @type {number | null} */ (null), timed: false, suspendCount: 0 }));
    const sync = createSyncObjects({ words, run: testRun, scheduler: {
        block: (/** @type {any} */ thread, /** @type {any} */ _, /** @type {any} */ timed)=>{
            thread.state = 'blocked';
            thread.timed = timed !== undefined;
        },
        wake: (/** @type {any} */ thread)=>{
            thread.state = 'ready';
            wakes.push([thread.name, thread.waitResult]);
            return true;
        },
        onTimeout: (/** @type {(thread: any) => void} */ given)=>{
            stop = given;
        } } });
    const objects = [sync.createEvent({ name: 'auto' }), sync.createEvent({ name: 'other' }),
        sync.createEvent({ name: 'manual', manualReset: true }),
        sync.createSemaphore({ name: 'semaphore', initial: 1, maximum: MOST }),
        sync.createSemaphore({ name: 'empty', initial: 0, maximum: MOST }),
        sync.createMutex({ name: 'mutex' })];
    /** What a call answers of the host. @type {Record<string, (thread: any, call: any) => any>} */
    const answers = {
        set: (_, { which })=>(sync.setEvent(objects[which]), 1),
        reset: (_, { which })=>(sync.resetEvent(objects[which]), 1),
        release: (_, { which, n })=>{
            const object = /** @type {any} */ (objects[which]);
            return object.count + n > object.maximum ? 0 : (sync.releaseSemaphore(object, n), 1);
        },
        unlock: (thread, { which })=>(sync.releaseMutex(objects[which], thread) ? 1 : 0),
        poll: (thread, { which })=>sync.poll(objects[which], thread) ?? TIMEOUT,
        wait: (thread, { which, timed })=>sync.wait(objects[which], thread,
            timed ? { deadline: 0 } : undefined) ?? 'blocked',
        waitSet: (thread, { set, all, timed })=>sync[all ? 'waitAll' : 'waitAny'](
            set.map((/** @type {number} */ which)=>objects[which]), thread,
            timed ? { deadline: 0 } : undefined) ?? 'blocked',
        runsOut: thread=>{
            stop(thread);
            thread.state = 'ready';
            return thread.waitResult ?? TIMEOUT;
        },
    };
    return { threads, objects, wakes, answers, sync };
}

/** A seeded program with posts; what it did and saw, and how many calls were posted.
 * @param {number} seed @param {number} late  how seldom what is posted is done by itself */
function play(seed, late){
    const next = random(seed);
    const pick = (/** @type {any[]} */ list)=>list[Math.floor(next() * list.length)];
    // The program's memory, in the run's as a process's is.
    const ram = placeWords(testRun, 0x14000 / 4, 'ram');
    const words = /** @type {any} */ (new Uint32Array(wordsAt(ram).buffer, ram.at, 0x14000 / 4))
        .fill(0);
    const u32 = (/** @type {number} */ at)=>Number(Atomics.load(words, at >>> 2));
    const memory = { readU32: u32, writeU32: (/** @type {number} */ at, /** @type {number} */ value)=>
        void Atomics.store(words, at >>> 2, value),
    compareExchangeU32: (/** @type {number} */ at, /** @type {number} */ was,
        /** @type {number} */ value)=>Number(Atomics.compareExchange(words, at >>> 2, was, value)) };
    const placed = placeWords(testRun, POST_WORDS, 'posts');
    const posts = openPosts(placed);
    /** @type {any} */
    let made = null;
    const table = createSyncWords(memory, id=>made.threads.find((/** @type {any} */ one)=>
        one.id === id) ?? null, undefined, ()=>posts);
    // As the kernel's `placeWords` has them.
    const room = (SEMAPHORES - EVENTS) / 4 + SLOTS * 2;
    const placedTables = placeWords(testRun, 10 + room * 2, 'owned');
    const tables = placedTables.at / 4;
    wordsAt(placedTables).fill(0).set([(ram.at + HANDLES) / 4, (ram.at + EVENTS) / 4, EVENTS,
        tables + 10, room, (SEMAPHORES - EVENTS) / 4, tables + 10 + room]);
    const reach = runWords(testRun);
    table.pin({ from: EVENTS, at: (ram.at + EVENTS) / 4, places: tables + 10, count: room, tables,
        kernel: schedKernelOf(testRun.memory), read: index=>reach(index)[index] >>> 0 });
    table.attach(SyncKind.EVENT, EVENTS, SLOTS);
    table.attach(SyncKind.MUTEX, MUTEXES, SLOTS);
    table.attach(SyncKind.SEMAPHORE, SEMAPHORES, SLOTS);
    made = kernel(table);
    const { threads, objects, wakes, answers } = made;
    objects.forEach((/** @type {any} */ object, /** @type {number} */ which)=>{
        words[(HANDLES >>> 2) + which + 1] = object.word + TAGS[object.kind];
    });
    const kept = ()=>objects.filter(table.keeps).length;
    posts.takenBy((/** @type {number} */ ring)=>{
        const before = kept();
        const did = made.sync.takePosts(ring, tables);
        table.settle();
        assert.ok(!posts.waiting() || kept() >= before, `seed ${seed}: one went back too soon`);
        return did;
    });
    posts.serves(1, 'semaphore', HANDLES, memory.writeU32);
    posts.serves(2, 'event', HANDLES, memory.writeU32);
    guestCode.HANDLE_WORDS[0] = HANDLES;

    /** What the guest's own code answers, or `HOST`. @param {any} thread @param {any} call */
    const inGuest = (thread, { op, which, n, set, all, timed })=>{
        const guest = /** @type {any} */ ({ u32, setU32: memory.writeU32,
            compareExchange: memory.compareExchangeU32, host: ()=>HOST, tscLow: ()=>0,
            pointerBytes: 4, teb: ()=>TEB, ptr: u32 });
        words[TEB + 0x24 >>> 2] = thread.id;
        const handle = which * 4 + 4;
        switch (op)
        {
            case 'set': return guestCode.SetEvent(guest, handle);
            case 'reset': return guestCode.ResetEvent(guest, handle);
            case 'release': return guestCode.ReleaseSemaphore(guest, handle, n, 0);
            case 'unlock': return guestCode.ReleaseMutex(guest, handle);
            case 'poll': return guestCode.WaitForSingleObject(guest, handle, 0);
            case 'wait': return guestCode.WaitForSingleObject(guest, handle, 0xffffffff);
            case 'waitSet': {
                set.forEach((/** @type {number} */ one, /** @type {number} */ at)=>{
                    words[(SET >>> 2) + at] = one * 4 + 4;
                });
                /** @type {any} */
                const answer = guestCode.WaitForMultipleObjects(guest, set.length, SET,
                    all ? 1 : 0, timed ? 1000 : 0xffffffff);
                // As `sync.js` answers: of one handle alone it is a wait for all as well.
                return answer === HOST ? HOST : all ? answer : { index: answer, result: 0 };
            }
            default: return HOST;
        }
    };
    /** @type {{ thread: number, call: any, answer: any }[]} */
    const history = [];
    let posted = 0;
    let setsInGuest = 0;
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
                const call = { op: 'runsOut' };
                history.push({ thread: threads.indexOf(thread), call,
                    answer: answers.runsOut(thread, call) });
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
        const call = { op, which, n: 1 + Math.floor(next() * 2), timed: next() < 0.9,
            all: next() < 0.5, set: [...new Set([which, Math.floor(next() * objects.length)])] };
        let answer = inGuest(thread, call);
        setsInGuest += op === 'waitSet' && answer !== HOST ? 1 : 0;
        if (answer === HOST && (op === 'set' || op === 'release')
            && posts.post(op === 'set' ? Posted.EVENT : Posted.SEMAPHORE, which * 4 + 4,
                op === 'set' ? 0 : call.n, u32, memory.writeU32))
        {
            answer = 1;
            posted++;
        }
        if (answer === HOST)
        {
            posts.take();
            thread.waitResult = null;
            answer = answers[op](thread, call);
        }
        history.push({ thread: threads.indexOf(thread), call, answer });
        table.settle();
    }
    posts.take();
    made.sync.settleAll(()=>true, threads);
    for (const { at } of [ram, placedTables, placed])
    {
        testRun.give(at);
    }
    return { history, wakes, posted, setsInGuest };
}

for (const [name, late] of /** @type {[string, number][]} */ ([['seldom', 0.05], ['soon', 0.5]]))
{
    test(`what is posted, done ${name}, is seen by nobody but as done at once`, ()=>{
        let all = 0;
        let sets = 0;
        for (let seed = 1; seed <= 1500; seed++)
        {
            const { history, wakes, posted, setsInGuest } = play(seed, late);
            all += posted;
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
        assert.ok(all > 5000, `${all} posted`);
        assert.ok(sets > 5000, `${sets} waits for a set answered in the guest`);
    });
}
