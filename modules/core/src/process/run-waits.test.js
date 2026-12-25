/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMessageQueue } from '../layers/win32/user32/messages.js';
import { answerSoon, runDeadlines } from './run-waits.js';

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

/** A thread's record that is given back with its run, a call of its out. */
function released(){
    let gone = false;
    const thread = { get awaitingHost(){
        if (gone)
        {
            throw new Error('Record already released');
        }
        return true;
    } };
    const bridge = { hostCallOf: ()=>'Present', answeredOutside: ()=>false, noteAnswer(){} };
    return { thread, bridge, end(){
        gone = true;
    }, over: ()=>gone };
}

test('a run that ends while an answer is looked for: the look ends, no thread read', async()=>{
    const { thread, bridge, end, over } = released();
    const ticks = answerSoon(bridge, over)(thread);
    await Promise.resolve();
    end();
    assert.ok(await ticks < 8, 'at the next microtask');
});

test('what a look throws is the run\'s to fail with, not nobody\'s', async()=>{
    const { thread, bridge, end } = released();
    const ticks = answerSoon(bridge, ()=>false)(thread);
    end();
    await assert.rejects(ticks, /already released/);
});
