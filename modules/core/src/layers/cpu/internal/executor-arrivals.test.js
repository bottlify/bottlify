/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ARRIVES, TURN_MS, checkArrivals, turnDue } from './executor-arrivals.js';

const handlers = ()=>/** @type {Record<string, Record<string, unknown>>} */ ({
    translator: { lend(){}, recall(){}, cancel(){} }, worker: { diagnostics(){} } });

test('a message the worker answers and the table does not name is refused, or named alone', ()=>{
    checkArrivals(handlers());
    const more = handlers();
    more.worker.pause = ()=>{};
    assert.throws(()=>checkArrivals(more), /worker\.pause is not in ARRIVES/);
    const less = handlers();
    delete less.translator.recall;
    assert.throws(()=>checkArrivals(less), /translator\.recall of ARRIVES is answered by nobody/);
    assert.equal(ARRIVES.ring.length, 4);
});

test('a turn is given at once where something is due, and at the net\'s end where nothing is', ()=>{
    assert.deepEqual([turnDue(true, 0), turnDue(false, TURN_MS - 1), turnDue(false, TURN_MS)],
        [true, false, true]);
});
