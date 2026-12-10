/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDoorbell, createLinkMemory, openDoorbell, openLink } from '@bottlify/cellar';
import { bellTurn, idleSeen, nextTurn } from './turn.js';

const bell = openDoorbell(createDoorbell());

/**
 * How many turns a timer due now waits for; a turn that settled as a
 * microtask would never let it in.
 *
 * @param {(bell: import('@bottlify/cellar').Doorbell) => Promise<unknown>} turn
 */
const turnsToTimer = async turn=>{
    const timer = { fired: false };
    setTimeout(()=>{
        timer.fired = true;
    }, 0);
    let turns = 0;
    for (; !timer.fired && turns < 1000; turns++)
    {
        await turn(bell);
    }
    return turns;
};

test('a turn is a task: a timer due runs within a few, here and where there is no setImmediate',
    async()=>{
        assert.ok(await turnsToTimer(nextTurn) < 100, 'setImmediate');
        assert.ok(await turnsToTimer(bellTurn) < 100, 'the bell');
    });

test('turns taken at once on one bell all settle', async()=>{
    await Promise.all(Array.from({ length: 16 }, ()=>bellTurn(bell)));
});

test('a 5 ms timer comes due within a few turns of 0.1 ms of work, and no turn takes a timer',
    async()=>{
        // Node hands a port's messages over a thousand at a time, so a loop
        // yielding through a port ran a thousand turns before a timer; a
        // browser clamps a nested zero timeout to 4 ms and more.
        const realTimeout = globalThis.setTimeout;
        for (const turn of [nextTurn, bellTurn])
        {
            await turn(bell);
            const timer = { fired: false };
            realTimeout(()=>{
                timer.fired = true;
            }, 5);
            let timers = 0;
            globalThis.setTimeout = /** @type {any} */ ((/** @type {any[]} */ ...args)=>{
                timers++;
                return realTimeout(...(/** @type {[any, any]} */ (args)));
            });
            let turns = 0;
            try
            {
                for (; !timer.fired && turns < 5000; turns++)
                {
                    const from = performance.now();
                    while (performance.now() - from < 0.1)
                    {
                        // A turn of guest work.
                    }
                    await turn(bell);
                }
            }
            finally
            {
                globalThis.setTimeout = realTimeout;
            }
            assert.ok(timer.fired && turns < 200, `a 5 ms timer waited ${turns} turns`);
            assert.equal(timers, 0, 'no turn took a timer');
        }
    });

test('an idle wait on a link reads what came before its count and wakes for what comes after',
    async()=>{
        const memory = createLinkMemory({ capacity: 4096 });
        /** @type {string[]} */
        const heard = [];
        const idle = openLink(memory.a, { side: { tell: (/** @type {string} */ what)=>{
            heard.push(what);
        } } });
        const other = openLink(memory.b, {});
        // Told while nobody waited: the bell rang before the count a wait starts from.
        other.call('side', 'tell', ['early']).catch(()=>{});
        assert.equal(idleSeen(idle), null, 'what came before is read, not waited past');
        assert.deepEqual(heard, ['early']);
        const seen = idleSeen(idle);
        assert.equal(typeof seen, 'number', 'nothing waiting: a count to wait from');
        other.call('side', 'tell', ['late']).catch(()=>{});
        assert.notEqual(idle.bell.wait(/** @type {number} */ (seen), 1000), 'timed-out',
            'what comes after rings past it');
        assert.equal(idleSeen(idle, ()=>true), null, 'ready: no wait');
        assert.deepEqual(heard, ['early', 'late']);
        idle.close();
        other.close();
    });
