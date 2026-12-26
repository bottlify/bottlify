/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMessageQueue } from '../layers/win32/user32/messages.js';
import { answered } from './run-waits.fixture.js';
import { lookingForAnswer, runDeadlines } from './run-waits.js';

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
        const looking = lookingForAnswer({ hostCallOf: ()=>'a call', answeredOutside: ()=>false,
            noteAnswer: ()=>assert.fail('nothing was answered') }, ()=>ended);
        const look = answered(looking, thread);
        await Promise.resolve();
        assert.ok(asked > 0, 'it looks while the run goes on');
        ended = true;
        await look;
    });

const SETTLED = Promise.resolve();

/** The look as one promise and microtasks of one function: the order the loop's own is held to.
 * @param {ReturnType<typeof lookingForAnswer>} looking @param {{ awaitingHost?: boolean }} thread
 * @returns {Promise<number>} */
const byOnePromise = (looking, thread)=>new Promise(settle=>{
    let ticks = 0;
    const look = ()=>{
        if (looking(thread, ticks))
        {
            ticks++;
            queueMicrotask(look);
            return;
        }
        settle(ticks);
    };
    look();
});

test('each look for an answer, and the loop after it, comes at the microtask it always did',
    async()=>{
        /** What happens at each microtask, the answer coming at `at`, the run ending at `end`.
         * @param {typeof answered | null} how  null: in place, as the run loop does
         * @param {number} at @param {number} end
         * @param {boolean} outside */
        const told = async(how, at, end, outside)=>{
            /** @type {string[]} */
            const said = [];
            const thread = { awaitingHost: true };
            let now = 0;
            let over = false;
            const looking = lookingForAnswer({ hostCallOf: ()=>'a call',
                answeredOutside: ()=>outside,
                noteAnswer: (_, late)=>said.push(`${now}: noted ${late}`) }, ()=>over);
            const beside = (async()=>{
                for (; now < 70; now++)
                {
                    thread.awaitingHost &&= now !== at;
                    over ||= now === end;
                    await Promise.resolve();
                }
            })();
            const look = (/** @type {{ awaitingHost?: boolean }} */ one, /** @type {number} */ tick)=>{
                said.push(`${now}: look ${tick}`);
                return looking(one, tick);
            };
            let ticks = 0;
            if (how !== null)
            {
                ticks = await how(look, thread);
            }
            else
            {
                while (look(thread, ticks))
                {
                    ticks++;
                    await SETTLED;
                }
                await SETTLED;
            }
            said.push(`${now}: on after ${ticks}`);
            await beside;
            return said;
        };
        for (const outside of [false, true])
        {
            for (let at = 0; at <= 66; at++)
            {
                for (const end of [-1, at - 1, at, 3])
                {
                    const was = await told(byOnePromise, at, end, outside);
                    assert.ok(was.length >= 2);
                    assert.deepEqual(await told(null, at, end, outside), was);
                    assert.deepEqual(await told(answered, at, end, outside), was);
                }
            }
        }
    });
