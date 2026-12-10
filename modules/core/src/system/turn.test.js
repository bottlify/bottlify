/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDoorbell, openDoorbell } from '@bottlify/cellar';
import { bellTurn, nextTurn } from './turn.js';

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
