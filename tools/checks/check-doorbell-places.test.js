/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main, wrongPlaces, wrongWords } from './check-doorbell-places.mjs';

test('a view over a doorbell\'s own place is told, one past it is not', ()=>{
    const over = (/** @type {string} */ view)=>wrongPlaces(
        `const bell = openDoorbell({ buffer, index: at / 4 });\nconst word = ${view};`);
    assert.deepEqual(over('new Int32Array(buffer, at + doorbellBytes(), 1)'), []);
    assert.deepEqual(over('new Float64Array(buffer, at + doorbellBytes() + 8, 7)'), []);
    assert.equal(over('new Int32Array(buffer, at + 8, 1)').length, 1);
    assert.equal(over('new Int32Array(buffer, at + 8, doorbellBytes())').length, 1);
});

test('a doorbell of its own needs no place, one told with no view seen is told', ()=>{
    assert.deepEqual(wrongPlaces('openDoorbell(createDoorbell({ memory, at }))'), []);
    assert.deepEqual(wrongPlaces('/** openDoorbell(memory) */'), []);
    assert.equal(wrongPlaces('openDoorbell(memory)').length, 1);
});

test('a word by its name is told in the place, as the executors\' was', ()=>{
    assert.equal(wrongWords({ SLEEPING: 1, GO_ON: 2, RUNNING: 3 }).length, 3);
    assert.deepEqual(wrongWords({ GO_ON: 16, RUNNING: 17 }), []);
});

test('the modules as they are have none', async()=>assert.equal(await main(), 0));
