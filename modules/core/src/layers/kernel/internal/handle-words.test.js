/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_TAG, HANDLE_WORD, MUTEX_TAG, SEMAPHORE_TAG, createHandleWords }
    from './handle-words.js';
import { createHandleTable } from './handles.js';
import { SyncKind, createSyncObjects } from './sync.js';
import { EVENT_WORD, createSyncWords } from './sync-words.js';

const TABLE = 0x10000;
const EVENTS = 0x1000;
const MUTEXES = 0x2000;
const SEMAPHORES = 0x3000;

/** A kernel's objects, their words and its handles', over a memory of words. */
function machine({ events = 64 } = {}){
    /** @type {Map<number, number>} */
    const memory = new Map();
    const read = (/** @type {number} */ at)=>memory.get(at) ?? 0;
    const write = (/** @type {number} */ at, /** @type {number} */ value)=>
        void memory.set(at, value >>> 0);
    const words = createSyncWords({ readU32: read, writeU32: write,
        compareExchangeU32(at, expected, value){
            const was = read(at);
            if (was === expected >>> 0)
            {
                write(at, value);
            }
            return was;
        } }, ()=>null);
    words.attach(SyncKind.EVENT, EVENTS, events);
    words.attach(SyncKind.MUTEX, MUTEXES, 64);
    words.attach(SyncKind.SEMAPHORE, SEMAPHORES, 64);
    const scheduler = { block(){}, wake(){}, addTimer: ()=>1, removeTimer(){} };
    const sync = createSyncObjects({ scheduler, words });
    const handleWords = createHandleWords(write, sync.owns);
    const handles = createHandleTable({ watch: handleWords });
    /** @param {number} handle */
    const wordOf = handle=>read(TABLE + (handle >>> 2) * 4);
    /** The state the guest reads through a handle. @param {number} handle */
    const signalled = handle=>(read(wordOf(handle) - EVENT_TAG) & EVENT_WORD.SIGNALLED) !== 0;
    return { handleWords, sync, handles, wordOf, signalled, read, words };
}

test('every handle onto an object leads to its one word, so a change writes no handle\'s', ()=>{
    const { handleWords, sync, handles, wordOf, signalled } = machine();
    const before = sync.createEvent({ signalled: true });
    const early = handles.open('event', before);
    assert.equal(wordOf(early), HANDLE_WORD.NONE, 'nothing is written before the table');
    handleWords.attach(TABLE, 1024, handles.visit);
    assert.equal(signalled(early), true, 'a handle open before the table has its word');
    assert.equal(wordOf(0), HANDLE_WORD.INVALID);

    const auto = /** @type {any} */ (sync.createEvent());
    const one = handles.open('event', auto);
    const two = handles.open('event', auto);
    assert.deepEqual([wordOf(one), wordOf(two)], [auto.word | EVENT_TAG, auto.word | EVENT_TAG]);
    sync.setEvent(auto);
    assert.deepEqual([signalled(one), signalled(two)], [true, true]);
    assert.equal(sync.poll(auto, {}), 0, 'taken');
    assert.deepEqual([signalled(one), signalled(two)], [false, false]);
    handles.close(one);
    assert.equal(wordOf(one), HANDLE_WORD.NONE, 'a closed handle has nothing to say');
    sync.setEvent(auto);
    assert.equal(wordOf(one), HANDLE_WORD.NONE, 'and is not written again');
    assert.equal(signalled(two), true);

    const mutex = /** @type {any} */ (sync.createMutex());
    const semaphore = /** @type {any} */ (sync.createSemaphore({ initial: 1, maximum: 2 }));
    assert.equal(wordOf(handles.open('mutex', mutex)), mutex.word | MUTEX_TAG);
    assert.equal(wordOf(handles.open('semaphore', semaphore)), semaphore.word | SEMAPHORE_TAG);
    assert.equal(wordOf(handles.open('file', { word: 'not an address' })), HANDLE_WORD.NONE);
});

test('an event past the room for words is the host\'s, and one of the run is asked there', ()=>{
    const { handleWords, sync, handles, wordOf, words } = machine({ events: 1 });
    handleWords.attach(TABLE, 1024, handles.visit);
    const placed = sync.createEvent();
    const past = sync.createEvent();
    const handle = handles.open('event', past);
    sync.setEvent(past);
    assert.equal(wordOf(handle), HANDLE_WORD.NONE, 'no second copy of its state');
    assert.equal(sync.poll(past, {}), 0, 'the host has it');
    assert.equal(sync.poll(past, {}), null);
    sync.setEvent(placed);
    sync.resetEvent(past);
    assert.equal(words.diagnostics().event.pastRoom, 4, 'each crossing it cost is counted');
    const shared = sync.createEvent({ runOwned: true });
    sync.setEvent(shared);
    assert.equal(words.diagnostics().event.pastRoom, 4);
    assert.equal(wordOf(handles.open('event', shared)), HANDLE_WORD.NONE);
});

test('a handle past the table has no word', ()=>{
    const { handleWords, sync, handles, wordOf } = machine();
    const handle = handles.open('event', sync.createEvent());
    handleWords.attach(TABLE, (handle >>> 2) + 1, handles.visit);
    const past = handles.open('event', sync.createEvent());
    assert.notEqual(wordOf(handle), HANDLE_WORD.NONE);
    assert.equal(wordOf(past), HANDLE_WORD.NONE);
    assert.equal(handleWords.wordOf(past), null);
});

test('a table detached says nothing for any handle until it is attached again', ()=>{
    // Switched off as a program runs (`app.debug.handleWords(false)`): every
    // guest wait and SetEvent crosses from then on, as with no table.
    const { handleWords, sync, handles, wordOf, signalled } = machine();
    const event = sync.createEvent({ signalled: true });
    const open = handles.open('event', event);
    handleWords.attach(TABLE, 1024, handles.visit);
    assert.equal(handleWords.attached(), true);
    handleWords.detach(handles.visit);
    assert.equal(handleWords.attached(), false);
    const later = handles.open('event', sync.createEvent());
    assert.deepEqual([wordOf(0), wordOf(open), wordOf(later)],
        [HANDLE_WORD.NONE, HANDLE_WORD.NONE, HANDLE_WORD.NONE], 'nor a handle opened since');
    sync.resetEvent(event);
    handleWords.reattach(handles.visit);
    assert.equal(handleWords.attached(), true);
    assert.equal(wordOf(0), HANDLE_WORD.INVALID);
    assert.deepEqual([signalled(open), signalled(later)], [false, false],
        'attached again: every open handle as its event stands now');
    sync.setEvent(event);
    assert.equal(signalled(open), true, 'and every change after');
});

test('a handle granted fewer than all rights has no word: its calls are the host\'s to check',
    ()=>{
        // An OpenEvent without SYNCHRONIZE cannot be waited on, which only the
        // host can refuse; a word would let the guest take the event anyway.
        const { handleWords, sync, handles, wordOf, signalled } = machine();
        handleWords.attach(TABLE, 1024, handles.visit);
        const event = sync.createEvent({ signalled: true });
        const all = handles.open('event', event);
        const narrow = handles.open('event', event, 0x20002);
        assert.equal(signalled(all), true);
        assert.equal(wordOf(narrow), HANDLE_WORD.NONE);
        assert.deepEqual([handles.access(all), handles.access(narrow)], [null, 0x20002]);
    });

test('a table placed again clears the old one and writes only the new', ()=>{
    const { handleWords, handles, sync, wordOf, read } = machine();
    const first = handles.open('event', sync.createEvent());
    handleWords.attach(TABLE, 1024, handles.visit);
    const word = wordOf(first);
    handleWords.attach(TABLE + 0x10000, 1024, handles.visit);
    assert.deepEqual([wordOf(0), wordOf(first)], [HANDLE_WORD.NONE, HANDLE_WORD.NONE]);
    assert.equal(read(TABLE + 0x10000 + first), word);
    handles.close(first);
    assert.equal(read(TABLE + 0x10000 + first), HANDLE_WORD.NONE);
});
