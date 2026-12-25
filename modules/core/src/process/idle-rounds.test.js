/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { ROUND, idleRounds, reasonOf } from './idle-rounds.js';

test('a wait says why it ended', ()=>{
    assert.equal(reasonOf('timed-out', 0, ROUND.FETCH), ROUND.DUE, 'a deadline past before it');
    assert.equal(reasonOf('timed-out', 0.4, ROUND.FETCH), ROUND.SLEPT);
    assert.equal(reasonOf('moved', null, ROUND.FETCH), ROUND.RUNG);
    assert.equal(reasonOf('handled', 3, ROUND.WOKEN), ROUND.RUNG);
    assert.equal(reasonOf('woke', 3, ROUND.FETCH), ROUND.FETCH);
    assert.equal(reasonOf('woke', null, ROUND.WOKEN), ROUND.WOKEN);
    assert.equal(reasonOf(undefined, null, ROUND.WOKEN), ROUND.SLEPT, 'a page\'s timer');
    assert.equal(reasonOf(undefined, null, ROUND.WOKEN, false), ROUND.TRIP, 'the event loop\'s');
});

test('the longest row of rounds that never waited is told with what it was made of', ()=>{
    let at = 100;
    const rounds = idleRounds({ now: ()=>at });
    const go = (/** @type {number} */ why, ms = 0.02, ran = false, empty = true)=>{
        at += ms;
        rounds.waited(why);
        rounds.turned(empty, ran);
    };
    for (let n = 0; n < 5; n++)
    {
        go(ROUND.DUE);
    }
    go(ROUND.DUE, 0.02, true, false);
    // Work between rows ends one: a thread that runs is no idle machine.
    for (let n = 0; n < 60; n++)
    {
        go(n % 3 === 0 ? ROUND.FETCH : ROUND.RUNG);
    }
    go(ROUND.FETCH, 0.02, true);
    // One that slept its look out ends one too, and begins the next.
    for (let n = 0; n < 40; n++)
    {
        go(ROUND.SLEPT, 4);
    }
    rounds.turned(true, false);
    assert.deepEqual(rounds.report(), { straight: 1, due: 5, rung: 40, fetch: 20, gave: 1,
        slept: 40 });
    assert.deepEqual(rounds.longest(), { rounds: 61, ms: 1, rung: 40, fetch: 20, gave: 1 });
});

test('a round is counted with nothing made', async()=>{
    const rounds = idleRounds({ now: ()=>1 });
    const made = await bytesPerCall(()=>{
        rounds.waited(reasonOf('woke', null, ROUND.CALL));
        rounds.turned(true, false);
    });
    assert.ok(made < 16, `${made} bytes a round`);
});
