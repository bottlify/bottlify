/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGuestRefusals } from './guest-refusals.js';

test('a call the guest did not answer is counted by why, as the words say', ()=>{
    const TABLE = 0x1000;
    /** @type {Map<number, number>} */
    const words = new Map();
    const refusals = createGuestRefusals({ readU32: at=>words.get(at) ?? 0,
        pointerAt: at=>words.get(at) ?? 0, threadId: ()=>7,
        typeOf: handle=>(handle === 32 ? 'timer' : null) });
    /** A handle whose object's word is `state`. @param {number} handle @param {number} tag
     * @param {number} state */
    const object = (handle, tag, state)=>{
        words.set(TABLE + handle, 0x2000 + handle * 4 | tag);
        words.set(0x2000 + handle * 4, state);
    };
    const note = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
        refusals.note(name, args, TABLE);
    object(4, 1, 0);
    object(8, 1, 0x81);
    object(12, 1, 1);
    object(16, 2, 9 << 8 | 1);
    object(20, 2, 0x80);
    object(24, 3, 0);
    object(28, 3, 1 | 2 << 1);
    [4, 8, 12, 16, 20, 24, 28, 32, 0x10000].forEach(handle=>
        note('WaitForSingleObject', handle, 100));
    words.set(0x500, 4);
    note('WaitForMultipleObjects', 1, 0x500, 0, 100);
    note('WaitForMultipleObjects', 2, 0x500, 0, 100);
    // Milliseconds, which are no handle.
    note('Sleep', 8);
    note('SleepEx', 8, 1);
    note('SetEvent', 8);
    note('SetEvent', 4);
    note('ReleaseMutex', 16);
    assert.deepEqual(refusals.diagnostics(), {
        'WaitForSingleObject: sleeps': 3,
        'WaitForSingleObject: the host keeps it, or a thread waits': 3,
        'WaitForSingleObject: raced': 1,
        'WaitForSingleObject: a handle past the table': 1,
        'WaitForSingleObject: no word of its own': 1,
        'WaitForMultipleObjects: sleeps': 1,
        'WaitForMultipleObjects: several objects': 1,
        'SetEvent: the host keeps it, or a thread waits': 1,
        'SetEvent: raced': 1,
        'ReleaseMutex: not its owner': 1,
        'no word: timer': 1,
    });
});
