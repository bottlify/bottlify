/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMessageQueue } from '../layers/win32/user32/messages.js';
import { answerSoon, runDeadlines, createWakeLists } from './run-waits.js';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';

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

test('a look for an answer is over with the run, and asks nothing of a record given back',
    async()=>{
        let ended = false;
        let asked = 0;
        const thread = { get awaitingHost(){
            assert.equal(ended, false, 'the record was given back as the run ended');
            asked++;
            return true;
        } };
        const answered = answerSoon({ hostCallOf: ()=>'a call', answeredOutside: ()=>false,
            noteAnswer: ()=>assert.fail('nothing was answered') }, ()=>ended);
        const looking = answered(thread);
        await Promise.resolve();
        assert.ok(asked > 0, 'it looks while the run goes on');
        ended = true;
        await looking;
    });

test('a wait is handed its wakes in their order, in a list of its own length that makes nothing',
    async()=>{
        const some = [1, 2, 3].map(value=>Promise.resolve(value));
        const wakes = createWakeLists();
        for (const counts of [[0, 1, 3, 1, 0, 2], [2, 3, 2, 1]])
        {
            for (const count of counts)
            {
                wakes.none();
                const those = some.slice(3 - count);
                those.forEach(wakes.add);
                assert.deepEqual(wakes.list(), those);
            }
        }
        const bytes = await bytesPerCall(()=>{
            wakes.none();
            wakes.add(some[0]);
            wakes.list();
        });
        assert.ok(Number(bytes) < 16, `${bytes} bytes a wait`);
    });
