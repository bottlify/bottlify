/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { RoomRefused, createMemory } from '@bottlify/cellar';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testRun } from '../../../system/byte-run.fixture.js';
import { bytesMadeIn } from '../../graphics/opengl/allocation-by-file.fixture.js';
import { EVENT_WORD, createSyncWords } from './sync-words.js';
import { EVENT_TAG, HANDLE_WORD, createHandleWords } from './handle-words.js';
import { createHandleTable } from './handles.js';
import { NOBODY, SyncKind, createSyncObjects } from './sync.js';

const BASE = 0x1000;
const TABLE = 0x10000;

/** Whether the host keeps the word at `at`. */
const hostKeeps = (/** @type {Map<number, number>} */ words, /** @type {number} */ at)=>
    ((words.get(at) ?? 0) & EVENT_WORD.HOST) === EVENT_WORD.HOST;

/** A guest memory of words, and the kernel's events over it. */
/** @param {import('@bottlify/cellar').MemoryHandle} [run] */
function machine(run){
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
    const events = createSyncWords(memory, ()=>null, run);
    /** @type {any[]} */
    const blocked = [];
    const scheduler = {
        block: (/** @type {any} */ thread)=>void blocked.push(thread),
        wake(){}, addTimer: ()=>1, removeTimer(){},
    };
    const sync = createSyncObjects({ run: testRun, scheduler, words: events });
    return { words, events, sync };
}

test('an event made before there is room gets its word once there is, in its state, the guest\'s',
    ()=>{
        const { words, events, sync } = machine();
        const auto = /** @type {any} */ (sync.createEvent({ signalled: true }));
        const manual = /** @type {any} */ (sync.createEvent({ manualReset: true }));
        assert.equal(auto.word, undefined);
        assert.equal(manual.word, undefined);
        events.attach(SyncKind.EVENT, BASE, 4);
        assert.equal(auto.word, BASE);
        assert.equal(words.get(BASE), EVENT_WORD.SIGNALLED, 'signalled, and the guest may take it');
        assert.equal(words.get(BASE + 4), EVENT_WORD.MANUAL, 'clear, manual-reset');
        assert.equal(auto.hostKeeps, false);
    });

test('the host reads what the guest left, keeps the word while a thread is queued, and gives it'
    + ' back in the state it left', ()=>{
    const { words, events, sync } = machine();
    events.attach(SyncKind.EVENT, BASE, 4);
    const event = /** @type {any} */ (sync.createEvent({ manualReset: true }));
    // The guest set it.
    words.set(BASE, EVENT_WORD.SIGNALLED | EVENT_WORD.MANUAL);
    assert.equal(event.signalled, true, 'read from the word');
    assert.ok(hostKeeps(words, BASE), 'the host keeps it now');
    sync.resetEvent(event);
    assert.equal(words.get(BASE), EVENT_WORD.MANUAL, 'back, clear, after the call');
    // A thread queued on it: the host keeps the word until the set that releases it.
    const thread = { name: 'waiter', id: 8 };
    assert.equal(sync.wait(event, thread, undefined), null, 'blocked');
    assert.ok(hostKeeps(words, BASE), 'kept while one waits');
    sync.setEvent(event);
    assert.equal(event.waiters.count, 0, 'released');
    assert.equal(words.get(BASE), EVENT_WORD.SIGNALLED | EVENT_WORD.MANUAL,
        'back to the guest, signalled');
    assert.deepEqual(events.diagnostics().event, { words: 1, slots: 4, hostKeeps: 0,
        detached: false,
        givenBack: 3, taken: 2, pastRoom: 0 });
});

test('while the host keeps the word it writes there whether the event is signalled', ()=>{
    const { words, events, sync } = machine();
    events.attach(SyncKind.EVENT, BASE, 4);
    const event = /** @type {any} */ (sync.createEvent());
    // A thread waits for it with another event that stays clear: the set
    // cannot release it, and the event stays signalled with a waiter queued.
    const other = /** @type {any} */ (sync.createEvent());
    const thread = { name: 'waiter', id: 8 };
    assert.equal(sync.waitAll([event, other], thread, undefined), null, 'blocked');
    assert.equal(words.get(BASE), EVENT_WORD.HOST, 'the host keeps it, clear');
    sync.setEvent(event);
    assert.equal(event.waiters.count, 1, 'still queued');
    assert.equal(words.get(BASE), EVENT_WORD.HOST | EVENT_WORD.SIGNALLED, 'signalled, the host\'s');
    sync.resetEvent(event);
    assert.equal(words.get(BASE), EVENT_WORD.HOST, 'clear again');
});

test('an auto-reset event taken by the host goes clear in its word', ()=>{
    const { words, events, sync } = machine();
    events.attach(SyncKind.EVENT, BASE, 4);
    const event = /** @type {any} */ (sync.createEvent());
    words.set(BASE, EVENT_WORD.SIGNALLED);
    assert.equal(sync.poll(event, {}), 0, 'taken');
    assert.equal(words.get(BASE), 0);
});

test('an event another process holds has no word, nor one past the room', ()=>{
    const { events, sync } = machine();
    events.attach(SyncKind.EVENT, BASE, 1);
    const first = /** @type {any} */ (sync.createEvent());
    const second = /** @type {any} */ (sync.createEvent({ signalled: true }));
    assert.equal(first.word, BASE);
    assert.equal(second.word, undefined, 'past the room');
    assert.equal(second.signalled, true, 'its state the host\'s, as before');
    const standIn = { kind: 'event', manualReset: false, signalled: false, waiters: NOBODY,
        remote: 7 };
    events.made(standIn);
    assert.equal(/** @type {any} */ (standIn).word, undefined);
});

test('detached, the host takes every word the guest has and gives none back until reattached', ()=>{
    // Switched off as a program runs (`app.debug.handleWords(false)`): an event
    // the guest set at that moment stays set, now in the host's hands.
    const { words, events, sync } = machine();
    events.attach(SyncKind.EVENT, BASE, 4);
    const set = /** @type {any} */ (sync.createEvent());
    const clear = /** @type {any} */ (sync.createEvent({ manualReset: true }));
    words.set(BASE, EVENT_WORD.SIGNALLED);
    events.detach();
    assert.ok(hostKeeps(words, BASE) && hostKeeps(words, BASE + 4), 'both words the host\'s');
    assert.deepEqual([set.signalled, clear.signalled], [true, false]);
    sync.resetEvent(set);
    assert.ok(hostKeeps(words, BASE), 'nobody waits, and still the host keeps it');
    const made = /** @type {any} */ (sync.createEvent({ signalled: true }));
    assert.ok(hostKeeps(words, made.word), 'as one made since');
    events.reattach();
    assert.deepEqual([words.get(BASE), words.get(BASE + 4), words.get(made.word)],
        [0, EVENT_WORD.MANUAL, EVENT_WORD.SIGNALLED], 'reattached: each back to the guest');
});

test('a handle onto an event with a word names the word, and one onto another process\'s event'
    + ' none', ()=>{
    const { events, sync } = machine();
    /** @type {Map<number, number>} */
    const table = new Map();
    const handleWords = createHandleWords((address, value)=>void table.set(address, value),
        object=>sync.owns(object));
    const handles = createHandleTable({ watch: handleWords });
    events.attach(SyncKind.EVENT, BASE, 4);
    handleWords.attach(TABLE, 1024, handles.visit);
    /** @param {number} handle */
    const wordOf = handle=>table.get(TABLE + (handle >>> 2) * 4) ?? HANDLE_WORD.NONE;
    const event = /** @type {any} */ (sync.createEvent());
    const handle = handles.open('event', event);
    assert.equal(wordOf(handle), (event.word | EVENT_TAG) >>> 0);
    // An event another kernel on this thread made, found here by its name: its
    // word is in that process's memory.
    const elsewhere = machine();
    elsewhere.events.attach(SyncKind.EVENT, BASE, 4);
    const theirs = /** @type {any} */ (elsewhere.sync.createEvent());
    assert.equal(theirs.word, BASE);
    assert.equal(wordOf(handles.open('event', theirs)), HANDLE_WORD.NONE);
    handles.close(handle);
    assert.equal(wordOf(handle), HANDLE_WORD.NONE, 'closed');
});

test('sync words share field accessors and keep their own state across guest writes', ()=>{
    const { events, sync, words } = machine();
    events.attach(SyncKind.EVENT, BASE, 2);
    events.attach(SyncKind.MUTEX, BASE + 16, 2);
    events.attach(SyncKind.SEMAPHORE, BASE + 32, 2);
    const pairs = [
        [sync.createEvent(), sync.createEvent()],
        [sync.createMutex(), sync.createMutex()],
        [sync.createSemaphore({ initial: 1, maximum: 3 }),
            sync.createSemaphore({ initial: 0, maximum: 3 })],
    ];
    const fields = [['signalled'], ['owner', 'recursion'], ['count']];
    for (const [i, pair] of pairs.entries())
    {
        for (const field of fields[i])
        {
            const a = Object.getOwnPropertyDescriptor(pair[0], field);
            const b = Object.getOwnPropertyDescriptor(pair[1], field);
            assert.ok(a?.get && a.set);
            assert.equal(a.get, b?.get);
            assert.equal(a.set, b?.set);
        }
    }
    const [one, two] = /** @type {any[]} */ (pairs[0]);
    words.set(one.word, EVENT_WORD.SIGNALLED);
    assert.equal(one.signalled, true);
    assert.equal(two.signalled, false);
    two.signalled = true;
    events.settle();
    assert.equal(words.get(two.word), EVENT_WORD.SIGNALLED);
    sync.settleAll(()=>false, []);
    assert.equal(Object.getOwnPropertyDescriptor(one, 'signalled')?.get, undefined);
    assert.equal(one.signalled, true);
});

test('a guest word needs no shadow record while ownership changes', ()=>{
    const { events, sync } = machine();
    events.attach(SyncKind.EVENT, BASE, 1);
    events.attach(SyncKind.MUTEX, BASE + 16, 1);
    events.attach(SyncKind.SEMAPHORE, BASE + 32, 1);
    const objects = /** @type {any[]} */ ([sync.createEvent(), sync.createMutex(),
        sync.createSemaphore({ initial: 1, maximum: 3 })]);
    const state = ['signalled', 'owner', 'count'];
    /** @param {any} object @param {number} index */
    const inWord = (object, index)=>assert.ok(
        Object.getOwnPropertyDescriptor(object, state[index])?.get, 'read from the word');
    objects.forEach(inWord);
    for (let turn = 0; turn < 3; turn++)
    {
        events.detach();
        objects.forEach((object, index)=>{
            assert.ok(object.hostKeeps);
            inWord(object, index);
        });
        events.reattach();
        assert.ok(objects.every(object=>!object.hostKeeps));
    }
});

test('only the final handle releases a sync word, even if another machine adopted it', ()=>{
    const { sync, events, words } = machine();
    events.attach(SyncKind.EVENT, BASE, 1);
    const a = createHandleTable();
    const b = createHandleTable();
    const make = ()=>/** @type {any} */ (sync.createEvent({ handleOwned: true }));
    const first = make();
    const h = a.open('event', first);
    assert.ok(b.adopt(h, 'event', first));
    a.close(h);
    assert.equal(first.word, BASE);
    words.set(BASE, EVENT_WORD.SIGNALLED);
    b.close(h);
    assert.equal(sync.summary().objects, 0);
    assert.equal(first.word, undefined);
    assert.equal(first.signalled, true, 'the guest change settled on the detached event');
    const next = make();
    assert.equal(next.word, BASE);
    assert.equal(words.get(BASE), 0);
    sync.setEvent(first);
    assert.equal(words.get(BASE), 0, 'a late signal cannot reach the new event');
});

test('release before placement, during a wait, and during detach does not leak guest slots', ()=>{
    const { sync, events, words } = machine();
    const handles = createHandleTable();
    const make = ()=>/** @type {any} */ (sync.createEvent({ handleOwned: true }));
    handles.close(handles.open('event', make()));
    const event = make();
    events.attach(SyncKind.EVENT, BASE, 1);
    assert.equal(event.word, BASE);
    const thread = { id: 8 };
    sync.wait(event, thread);
    handles.close(handles.open('event', event));
    assert.equal(event.word, BASE, 'a queued waiter still holds the object');
    sync.stopWaiting(thread);
    assert.equal(event.word, undefined);
    events.detach();
    const other = make();
    assert.equal(other.word, BASE);
    handles.close(handles.open('event', other));
    assert.equal(events.diagnostics().event.words, 0);
    const last = make();
    events.reattach();
    assert.equal(last.word, BASE);
    assert.equal(words.get(BASE), 0);
    assert.equal(sync.summary().objects, 1);
});

test('mutex and two-word semaphore slots return with fresh state after fragmented closes', ()=>{
    const { sync, events, words } = machine();
    events.attach(SyncKind.MUTEX, BASE, 1);
    events.attach(SyncKind.SEMAPHORE, TABLE, 4);
    const handles = createHandleTable();
    const mutex = sync.createMutex({ handleOwned: true });
    const handle = handles.open('mutex', mutex);
    sync.wait(mutex, { id: 12 });
    handles.close(handle);
    const next = /** @type {any} */ (sync.createMutex({ handleOwned: true }));
    assert.equal(next.word, BASE);
    assert.equal(words.get(BASE), 0);
    const make = (initial = 1, maximum = 3)=>/** @type {any} */ (
        sync.createSemaphore({ initial, maximum, handleOwned: true }));
    const live = Array.from({ length: 4 }, ()=>handles.open('semaphore', make()));
    handles.close(live[0]);
    handles.close(live[2]);
    assert.equal(make(4, 8).word, TABLE);
    assert.equal(make(5, 9).word, TABLE + 16);
    assert.deepEqual(Array.from({ length: 8 }, (_, i)=>words.get(TABLE + i * 4)),
        [4 << 1, 8, 1 << 1, 3, 5 << 1, 9, 1 << 1, 3]);
    assert.equal(sync.summary().objects, 5);
});

test('disposing a borrowing handle table releases its duplicate exactly once', ()=>{
    const { sync } = machine();
    const creator = createHandleTable();
    const borrower = createHandleTable();
    const event = sync.createEvent({ handleOwned: true });
    const first = creator.open('event', event);
    borrower.open('event', event);
    borrower.dispose();
    borrower.dispose();
    assert.equal(sync.summary().objects, 1);
    creator.close(first);
    assert.equal(sync.summary().objects, 0);
});

test('a duplicate replacing the only handle keeps its word while the rights change', ()=>{
    const { sync, events, words } = machine();
    events.attach(SyncKind.EVENT, BASE, 1);
    const handleWords = createHandleWords((at, value)=>words.set(at, value), sync.owns);
    const handles = createHandleTable({ watch: handleWords });
    handleWords.attach(TABLE, 128, handles.visit);
    const event = /** @type {any} */ (sync.createEvent({ handleOwned: true }));
    const h = handles.open('event', event);
    assert.equal(words.get(TABLE + h), BASE | EVENT_TAG);
    assert.ok(handles.replace(h, 0, 0));
    assert.equal(words.get(TABLE + h), HANDLE_WORD.NONE);
    assert.equal(event.word, BASE);
    assert.ok(handles.replace(h, null, 2));
    assert.equal(words.get(TABLE + h), BASE | EVENT_TAG);
    assert.equal(handles.replace(h, 0, 0), false);
    assert.equal(event.word, BASE);
    handles.close(h, true);
    assert.equal(sync.summary().objects, 0);
});

test('fragmented sync slots need no new allocation at close and leave the run at disposal',
    async t=>{
        const run = await createMemory({ memory: { hot: 8 << 20 } });
        t.after(()=>run.close());
        const retained = new Set();
        let closing = false;
        const owner = /** @type {any} */ ({
            memory: run.memory,
            place(/** @type {number} */ size){
                assert.ok(!closing, 'allocated during close');
                const at = run.place(size);
                retained.add(at);
                return at;
            },
            give(/** @type {number} */ at){
                assert.ok(retained.delete(at));
                run.give(at);
            },
        });
        const { sync, events } = machine(owner);
        events.attach(SyncKind.EVENT, BASE, 65);
        const make = ()=>/** @type {any} */ (sync.createEvent({ handleOwned: true }));
        const handles = Array.from({ length: 65 }, ()=>{
            const table = createHandleTable();
            const event = make();
            return { table, event, h: table.open('event', event) };
        });
        assert.equal(make().word, undefined);
        closing = true;
        for (const index of [1, 31, 32, 63, 64])
        {
            handles[index].table.close(handles[index].h);
        }
        assert.equal(events.diagnostics().event.words, 60);
        for (const index of [1, 31, 32, 63, 64])
        {
            assert.equal(make().word, BASE + index * 4);
        }
        assert.equal(make().word, undefined);
        assert.equal(retained.size, 1);
        sync.settleAll(()=>true, []);
        assert.equal(retained.size, 0);
    });

test('a refused slot index leaves the objects usable through the host', ()=>{
    const run = /** @type {any} */ ({ place(){
        throw new RoomRefused('no more room', 'short');
    } });
    const { sync, events } = machine(run);
    const event = /** @type {any} */ (sync.createEvent({ handleOwned: true }));
    events.attach(SyncKind.EVENT, BASE, 65);
    assert.equal(event.word, undefined);
    sync.setEvent(event);
    assert.equal(sync.poll(event, { id: 8 }), 0);
    const handles = createHandleTable();
    handles.close(handles.open('event', event));
    assert.equal(sync.summary().objects, 0);
});

test('events and counts keep their only state in the word even while the kernel owns it', ()=>{
    const { events, sync, words } = machine();
    const event = sync.createEvent({ manualReset: true });
    const semaphore = sync.createSemaphore({ initial: 1, maximum: 6 });
    events.attach(SyncKind.EVENT, BASE, 1);
    events.attach(SyncKind.SEMAPHORE, BASE + 16, 1);
    events.detach();
    event.signalled = true;
    semaphore.count = 3;
    assert.equal(words.get(BASE), EVENT_WORD.HOST | EVENT_WORD.MANUAL | EVENT_WORD.SIGNALLED);
    assert.equal(words.get(BASE + 16), 3 << 1 | 1);
    words.set(BASE, EVENT_WORD.HOST | EVENT_WORD.MANUAL);
    words.set(BASE + 16, 5 << 1 | 1);
    assert.equal(event.signalled, false);
    assert.equal(semaphore.count, 5);
    events.reattach();
    assert.equal(words.get(BASE), EVENT_WORD.MANUAL);
    assert.equal(words.get(BASE + 16), 5 << 1);
    sync.settleAll(()=>false, []);
    words.clear();
    assert.equal(event.signalled, false);
    assert.equal(semaphore.count, 5);
});

test('a semaphore of the largest count is held, taken and given back whole', ()=>{
    const { events, sync, words } = machine();
    const most = 0x7fffffff;
    const semaphore = sync.createSemaphore({ initial: most - 1, maximum: most });
    events.attach(SyncKind.SEMAPHORE, BASE, 1);
    assert.equal(words.get(BASE), (most - 1) * 2);
    assert.equal(sync.releaseSemaphore(semaphore, 1), most - 1);
    assert.equal(semaphore.count, most);
    assert.throws(()=>sync.releaseSemaphore(semaphore, 1), /past its maximum/);
    assert.equal(words.get(BASE), most * 2);
    events.detach();
    semaphore.count = most;
    assert.equal(words.get(BASE), 0xffffffff, 'all of it, the host keeping it');
});

test('a word taken and given back makes nothing', async()=>{
    const ROUNDS = 10_000;
    const { events, sync } = machine();
    events.attach(SyncKind.EVENT, BASE, 8);
    const [event] = Array.from({ length: 8 }, ()=>/** @type {any} */ (sync.createEvent({})));
    const taken = ()=>events.diagnostics()[SyncKind.EVENT].taken;
    const before = taken();
    const made = await bytesMadeIn('internal/sync-words.js', ()=>{
        for (let round = 0; round < ROUNDS; round++)
        {
            sync.setEvent(event);
            sync.resetEvent(event);
        }
    }, { windows: 4 }) / ROUNDS;
    assert.ok(taken() - before >= 2 * ROUNDS, 'both crossed to the host each round');
    assert.ok(made < 8, `${made} bytes a round`);
});

test('an object held past the end of its words keeps its state, and writes none of them', ()=>{
    const { words, events, sync } = machine();
    events.attach(SyncKind.EVENT, BASE, 4);
    const [set, clear] = [true, false].map(signalled=>/** @type {any} */ (
        sync.createEvent({ manualReset: true, signalled })));
    const before = new Map(words);
    events.dispose();
    assert.deepEqual([set.signalled, clear.signalled], [true, false]);
    events.settle();
    assert.deepEqual(words, before);
});

test('a call through the objects\' words is passed on whole, a timer\'s own routine with it', ()=>{
    // The wrapper that settles the words once passed three of armTimer's four, and no waitable
    // timer ran its completion routine.
    const { sync } = machine();
    const timer = sync.createTimer({ manualReset: true });
    const fired = ()=>{};
    sync.armTimer(timer, 100, 0, fired);
    assert.equal(timer.fired, fired);
    assert.throws(()=>/** @type {any} */ (sync).armTimer(timer, 100, 0, fired, 1), /more than/);
});
