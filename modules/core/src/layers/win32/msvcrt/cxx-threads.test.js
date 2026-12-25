/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a thread asked to have done as it ends is done in the one order no waiter
 * can miss, whatever the scheduler does. The threads themselves are
 * `vc2013.itest.js`'s.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createCxxThreadFunctions } from './cxx-threads.js';

const [CONDITION, MUTEX, DONE, SLEEPERS, BLOCK] = [0x10, 0x20, 0x30, 0x40, 0x80];
/** Where a 32-bit mutex's owner and count are. */
const [OWNER, COUNT] = [BLOCK + 36, BLOCK + 40];

test('as a thread ends its word is set before its mutex is let go of, and then all are woken', ()=>{
    const guest = guestOver(new Uint8Array(0x200));
    /** @type {string[]} */
    const did = [];
    const seen = (/** @type {string} */ what)=>
        void did.push(`${what}, done ${guest.u32(DONE)}, owner ${guest.i32(OWNER)}`);
    let thread = 7;
    const table = createCxxThreadFunctions({}, /** @type {any} */ ({ guest, kernel32: ()=>({
        GetCurrentThreadId: { handler: ()=>thread },
        ReleaseSRWLockExclusive: { handler: (/** @type {number[]} */ [lock])=>
            seen(`let go of ${lock.toString(16)}`) },
        WakeAllConditionVariable: { handler: (/** @type {number[]} */ [sleepers])=>
            seen(`woke ${sleepers.toString(16)}`) },
    }) }), { vtable: '', addressOf: ()=>0, named: name=>name, cannotStart: ()=>0 });
    guest.set32(CONDITION, SLEEPERS);
    guest.set32(MUTEX, BLOCK);
    guest.set32(OWNER, thread);
    guest.set32(COUNT, 1);
    table._Cnd_register_at_thread_exit.handler([CONDITION, MUTEX, DONE]);
    thread = 8;
    table._Cnd_do_broadcast_at_thread_exit.handler([]);
    assert.deepEqual(did, [], 'another thread ends: nothing of this one\'s');
    thread = 7;
    table._Cnd_do_broadcast_at_thread_exit.handler([]);
    assert.deepEqual(did, ['let go of 84, done 1, owner -1', 'woke 40, done 1, owner -1']);
    table._Cnd_do_broadcast_at_thread_exit.handler([]);
    assert.equal(did.length, 2, 'once');
});
