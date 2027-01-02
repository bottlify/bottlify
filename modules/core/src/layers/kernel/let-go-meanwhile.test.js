/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An object let go of by its word on another executor after the process looked at it and before
 * its thread is in the queue: the thread has it, and waits for nothing. Nobody else would tell.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testRun } from '../../system/byte-run.fixture.js';
import { placeWords, wordsAt } from '../../system/placed-words.js';
import { SyncKind, createSyncObjects } from './internal/sync.js';
import { createSyncWords, pinWords } from './internal/sync-words.js';

const [EVENTS, SEMAPHORES, MUTEXES] = [0x200, 0x300, 0x400];
const SLOTS = 16;

/** Objects nobody can have yet, a thread that waits, and what it was told. */
function setUp(){
    const ram = placeWords(testRun, 0x600 / 4, 'ram');
    const view = wordsAt(ram).fill(0);
    const memory = {
        readU32: (/** @type {number} */ at)=>Atomics.load(view, at / 4) >>> 0,
        writeU32: (/** @type {number} */ at, /** @type {number} */ value)=>
            void Atomics.store(view, at / 4, value | 0),
        compareExchangeU32: (/** @type {number} */ at, /** @type {number} */ was,
            /** @type {number} */ value)=>
            Atomics.compareExchange(view, at / 4, was | 0, value | 0) >>> 0,
    };
    const holder = { id: 8, name: 'holder', state: 'ready', suspendCount: 0 };
    /** Run once, as the thread is about to join a queue. @type {(() => void) | null} */
    let meanwhile = null;
    const waiter = { id: 4, name: 'waiter', state: 'ready', suspendCount: 0,
        waitResult: /** @type {number | null} */ (null), set: /** @type {any} */ (null),
        get waitSet(){
            return this.set;
        },
        set waitSet(set){
            this.set = set;
            const now = meanwhile;
            meanwhile = null;
            now?.();
        } };
    const words = createSyncWords(memory, id=>[waiter, holder].find(one=>one.id === id) ?? null);
    const sync = createSyncObjects({ words, run: testRun, scheduler: {
        block: (/** @type {any} */ thread)=>{
            thread.state = 'blocked';
        },
        wake: (/** @type {any} */ thread)=>{
            thread.state = 'ready';
            return true;
        } } });
    pinWords(testRun, words, { at: ram.at / 4, count: 16 }, [
        { from: EVENTS, at: (ram.at + EVENTS) / 4, count: (SEMAPHORES - EVENTS) / 4 + SLOTS * 2,
            kinds: [[SyncKind.EVENT, SLOTS], [SyncKind.SEMAPHORE, SLOTS]] },
        { from: MUTEXES, at: (ram.at + MUTEXES) / 4, count: SLOTS,
            kinds: [[SyncKind.MUTEX, SLOTS]] }], sync.queues());
    words.attach(SyncKind.EVENT, EVENTS, SLOTS);
    words.attach(SyncKind.SEMAPHORE, SEMAPHORES, SLOTS);
    words.attach(SyncKind.MUTEX, MUTEXES, SLOTS);
    const mutex = sync.createMutex({});
    sync.wait(mutex, holder);
    const objects = { event: sync.createEvent({}), mutex,
        semaphore: sync.createSemaphore({ initial: 0, maximum: 5 }) };
    return { sync, waiter, objects, never: sync.createEvent({}), view,
        before: (/** @type {() => void} */ work)=>{
            meanwhile = work;
        } };
}

/** As an executor lets go of each: its word alone. @type {Record<string, (word: number) => number>} */
const LET_GO = { event: word=>word | 1, semaphore: word=>word + 2, mutex: word=>word & 0x80 };

for (const kind of /** @type {const} */ (['event', 'mutex', 'semaphore']))
{
    /** @type {Record<string, (sync: any, object: any, never: any, thread: any) => any>} */
    const ways = {
        'for it alone': (sync, object, _, thread)=>sync.wait(object, thread),
        'for any of two': (sync, object, never, thread)=>
            sync.waitAny([never, object], thread)?.index,
        'for all of a set': (sync, object, _, thread)=>sync.waitAll([object], thread),
    };
    for (const [how, waits] of Object.entries(ways))
    {
        for (const waitedFor of [false, true])
        {
            test(`${kind} let go of between the look and the queue, a wait ${how}, `
                + `${waitedFor ? 'waited for before' : 'the first to wait'}`, ()=>{
                const { sync, waiter, objects, never, view, before } = setUp();
                const object = /** @type {any} */ (objects[kind]);
                if (waitedFor)
                {
                    sync.wait(object, waiter);
                    sync.stopWaiting(waiter);
                    waiter.state = 'ready';
                }
                let did = 0;
                before(()=>{
                    did++;
                    view[object.word / 4] = LET_GO[kind](view[object.word / 4]);
                });
                assert.equal(waits(sync, object, never, waiter), how === 'for any of two' ? 1 : 0);
                assert.equal(did, 1);
                assert.equal(waiter.state, 'ready');
                assert.deepEqual([object.waiters.count, never.waiters.count], [0, 0]);
                // Taken by it, and once.
                kind === 'mutex' ? assert.equal(object.owner, waiter)
                    : assert.equal(sync.poll(object, waiter), null);
            });
        }
    }
}
