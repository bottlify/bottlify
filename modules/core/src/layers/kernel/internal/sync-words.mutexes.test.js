/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testRun } from '../../../system/byte-run.fixture.js';
import { MUTEX_WORD, createSyncWords } from './sync-words.js';
import { NOBODY, SyncKind, createSyncObjects } from './sync.js';

const BASE = 0x1000;

/** A guest memory of words, and threads by id. */
const hostKeeps = (/** @type {Map<number, number>} */ words, /** @type {number} */ at)=>
    ((words.get(at) ?? 0) & MUTEX_WORD.HOST) === MUTEX_WORD.HOST;

function machine(){
    /** @type {Map<number, number>} */
    const words = new Map();
    const memory = {
        readU32: (/** @type {number} */ at)=>words.get(at) ?? 0,
        writeU32: (/** @type {number} */ at, /** @type {number} */ value)=>
            void words.set(at, value >>> 0),
        /** @param {number} at @param {number} expected @param {number} value */
        compareExchangeU32: (at, expected, value)=>{
            const was = words.get(at) ?? 0;
            if (was === expected >>> 0)
            {
                words.set(at, value >>> 0);
            }
            return was;
        },
    };
    const threads = [{ id: 0x2c }, { id: 0x30 }];
    const mutexes = createSyncWords(memory,
        id=>threads.find(thread=>thread.id === id) ?? null);
    /** A mutex as the kernel makes one. */
    const make = (/** @type {any} */ extra = {})=>{
        const mutex = { kind: 'mutex', owner: null, recursion: 0, abandoned: false, waiters: NOBODY,
            ...extra };
        mutexes.made(mutex);
        return /** @type {any} */ (mutex);
    };
    return { words, memory, threads, mutexes, make };
}

test('a mutex made before there is room gets its word once there is, free, the guest\'s', ()=>{
    const { words, mutexes, make } = machine();
    const mutex = make();
    assert.equal(mutex.word, undefined);
    mutexes.attach(SyncKind.MUTEX, BASE, 4);
    assert.equal(mutex.word, BASE);
    assert.equal(words.get(BASE), 0, 'free, and the guest may take it');
    assert.equal(mutex.hostKeeps, false);
});

test('the host reads what the guest left and keeps the word until nobody waits', ()=>{
    const { words, threads, mutexes, make } = machine();
    mutexes.attach(SyncKind.MUTEX, BASE, 4);
    const mutex = make();
    // The guest took it twice.
    words.set(BASE, (0x2c << MUTEX_WORD.OWNER_SHIFT) | 2);
    assert.equal(mutex.owner, threads[0], 'the owner, by its id');
    assert.equal(mutex.recursion, 2);
    assert.ok(hostKeeps(words, BASE), 'the host keeps it now');
    // Another thread waits; the host hands it over on the release.
    mutex.waiters = /** @type {any} */ ({ place: 1 });
    mutexes.settle();
    assert.ok(hostKeeps(words, BASE), 'kept while one waits');
    mutex.waiters = NOBODY;
    mutex.owner = threads[1];
    mutex.recursion = 1;
    mutexes.settle();
    assert.equal(words.get(BASE), (0x30 << MUTEX_WORD.OWNER_SHIFT) | 1, 'the new owner\'s, back');
    assert.equal(mutex.hostKeeps, false);
});

test('an owner the host cannot find left it abandoned, which the host keeps to say', ()=>{
    const { words, mutexes, make } = machine();
    mutexes.attach(SyncKind.MUTEX, BASE, 4);
    const mutex = make();
    words.set(BASE, (0x99 << MUTEX_WORD.OWNER_SHIFT) | 1);
    assert.equal(mutex.owner, null);
    assert.equal(mutex.abandoned, true);
    mutexes.settle();
    assert.ok(hostKeeps(words, BASE), 'the next taker is told');
});

test('a count the word cannot carry, or a mutex another process holds, stays the host\'s', ()=>{
    const { words, threads, mutexes, make } = machine();
    mutexes.attach(SyncKind.MUTEX, BASE, 4);
    const deep = make();
    deep.owner = threads[0];
    deep.recursion = MUTEX_WORD.RECURSION + 1;
    mutexes.settle();
    assert.ok(hostKeeps(words, deep.word));
    const shared = make({ remote: 7 });
    assert.equal(shared.word, undefined, 'no word at all');
    assert.deepEqual(mutexes.diagnostics().mutex, { words: 1, slots: 4, hostKeeps: 1,
        detached: false, givenBack: 1, taken: 1, pastRoom: 0 });
});

test('a mutex a thread of another process holds is that thread\'s until it lets go or ends', ()=>{
    // One table of threads a process: this one's word names a thread by its id, and the
    // other's is none of its own - or, the ids being few, one of its own by chance.
    for (const id of [0x40, 0x2c])
    {
        const { words, threads, mutexes } = machine();
        mutexes.attach(SyncKind.MUTEX, BASE, 4);
        const scheduler = { block(){}, wake(){}, onTimeout(){} };
        const maker = createSyncObjects({ run: testRun, scheduler, words: mutexes });
        const other = createSyncObjects({ run: testRun, scheduler });
        const mutex = maker.createMutex();
        /** @type {any} */
        const holder = { id };
        for (const end of [()=>other.releaseMutex(mutex, holder),
            ()=>other.abandonMutexesOwnedBy(holder),
            ()=>other.settleAll((/** @type {any} */ one)=>one === holder, [holder])])
        {
            assert.equal(Number(other.wait(mutex, holder)) & ~0x80, 0);
            mutexes.settle();
            assert.ok(hostKeeps(words, BASE), 'no word of the maker\'s can name it');
            assert.equal(mutex.owner, holder);
            assert.equal(maker.poll(mutex, threads[0]), null, 'it is held');
            end();
            assert.deepEqual([mutex.owner, holder.held ?? null], [null, null]);
        }
        assert.equal(maker.poll(mutex, threads[0]), 0x80, 'and its end is told: abandoned');
    }
});

test('a mutex another process hands to a thread of its maker is the host\'s while held', ()=>{
    // Given to the guest, it was released there, and stayed in the thread's chain with no owner.
    const { words, threads, mutexes } = machine();
    mutexes.attach(SyncKind.MUTEX, BASE, 4);
    const scheduler = { block(){}, wake(){}, onTimeout(){} };
    const maker = createSyncObjects({ run: testRun, scheduler, words: mutexes });
    const other = createSyncObjects({ run: testRun, scheduler });
    const mutex = maker.createMutex();
    const holder = { id: 0x40 };
    /** @type {any} */
    const waiter = threads[0];
    assert.equal(other.wait(mutex, holder), 0);
    assert.equal(maker.wait(mutex, waiter), null, 'queued');
    assert.equal(other.releaseMutex(mutex, holder), true);
    mutexes.settle();
    assert.equal(mutex.owner, waiter);
    assert.ok(hostKeeps(words, BASE));
    assert.equal(maker.releaseMutex(mutex, waiter), true);
    mutexes.settle();
    assert.deepEqual([words.get(BASE), waiter.held ?? null], [0, null], 'free, the guest\'s again');
    maker.abandonMutexesOwnedBy(waiter);
});

test('past the room, a mutex has no word and the host keeps it as before', ()=>{
    const { mutexes, make } = machine();
    mutexes.attach(SyncKind.MUTEX, BASE, 1);
    const first = make();
    const second = make();
    assert.equal(first.word, BASE);
    assert.equal(second.word, undefined);
    second.owner = null;
    assert.equal(second.owner, null);
});

test('detached, the host takes every word the guest has and gives none back until reattached', ()=>{
    // Switched off as a program runs (`app.debug.handleWords(false)`): a mutex
    // the guest holds at that moment keeps its owner and count, now the host's.
    const { words, threads, mutexes, make } = machine();
    mutexes.attach(SyncKind.MUTEX, BASE, 4);
    const held = make();
    const free = make();
    words.set(BASE, (0x30 << MUTEX_WORD.OWNER_SHIFT) | 3);
    mutexes.detach();
    assert.ok(hostKeeps(words, BASE) && hostKeeps(words, BASE + 4), 'both words the host\'s');
    assert.deepEqual([held.owner, held.recursion, free.owner], [threads[1], 3, null]);
    held.owner = null;
    held.recursion = 0;
    mutexes.settle();
    assert.ok(hostKeeps(words, BASE), 'nobody waits, and still the host keeps it');
    const made = make();
    assert.ok(hostKeeps(words, made.word), 'as one made since');
    mutexes.reattach();
    assert.deepEqual([words.get(BASE), words.get(BASE + 4), words.get(made.word)], [0, 0, 0],
        'reattached: each back to the guest, free');
});

test('a mutex made before there is room, owned past what the word carries, is the host\'s once'
    + ' it has its word: the guest does not find it free', ()=>{
    const { words, threads, mutexes, make } = machine();
    const deep = make({ owner: threads[0], recursion: MUTEX_WORD.RECURSION + 1 });
    mutexes.attach(SyncKind.MUTEX, BASE, 4);
    assert.equal(deep.word, BASE);
    assert.ok(hostKeeps(words, BASE), 'the host keeps it, owned');
    assert.deepEqual([deep.owner, deep.recursion], [threads[0], MUTEX_WORD.RECURSION + 1]);
});
