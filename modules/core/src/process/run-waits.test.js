/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMessageQueue } from '../layers/win32/user32/messages.js';
import { dueEvery, runDeadlines } from './run-waits.js';

/** The machine's deadlines over the window half's own queue, at a time the test sets. */
function machine(){
    /** @type {{ now: number, thread: number | null, feeding: boolean }} */
    const at = { now: 0, thread: null, feeding: false };
    const idlers = { asking: 0, looked: new Float64Array([-Infinity]) };
    const queue = createMessageQueue({ now: ()=>at.now });
    return { at, idlers, queue, ...runDeadlines({ idlers, now: ()=>at.now,
        threadDue: ()=>at.thread, queue: ()=>queue, feeding: ()=>at.feeding }) };
}

test('a window timer is the machine\'s deadline while somebody waits for messages', ()=>{
    const { at, idlers, queue, nextDeadlineMs, nextTimerDue } = machine();
    assert.equal(nextDeadlineMs(), null, 'nothing is due');
    queue.setTimer(0x40, 1, 50, 0);
    assert.equal(nextDeadlineMs(), null, 'nobody reads its messages');
    idlers.asking = 1;
    assert.equal(nextDeadlineMs(), 50, 'the timer\'s own time, of one who does');
    assert.equal(nextTimerDue(), 50);
    at.now = 20;
    assert.equal(nextDeadlineMs(), 30);
    // Come due since that caller looked, it is to be taken now.
    idlers.looked[0] = 20;
    at.now = 51;
    assert.equal(nextDeadlineMs(), 0);
    // Left there by a look past its time, it is another thread's, who does not look.
    idlers.looked[0] = 51;
    assert.equal(nextDeadlineMs(), null);
    queue.setTimer(0x40, 2, 40, 0);
    assert.equal(nextDeadlineMs(), 40, 'and hides none after it');
});

test('the soonest of a thread\'s wait, a timer and a device\'s look bounds a wait', ()=>{
    const { at, idlers, queue, nextDeadlineMs } = machine();
    idlers.asking = 1;
    queue.setTimer(0x40, 1, 50, 0);
    at.thread = 80;
    assert.equal(nextDeadlineMs(), 50);
    at.thread = 5;
    assert.equal(nextDeadlineMs(), 5);
    at.feeding = true;
    assert.equal(nextDeadlineMs(), 5);
    at.thread = null;
    assert.equal(nextDeadlineMs(), 10, 'a device is looked at every 10 ms');
    idlers.asking = 0;
    assert.equal(nextDeadlineMs(), 10);
});

test('what is due every so often is due at once, and then by the clock it is given', ()=>{
    let at = 5;
    const due = dueEvery(1, ()=>at);
    assert.equal(due(), true);
    assert.equal(due(), false);
    at = 5.9;
    assert.equal(due(), false);
    at = 6;
    assert.equal(due(), true, 'from the time it was, not from the last ask');
    at = 6.5;
    assert.equal(due(), false);
});
