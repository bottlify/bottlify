/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuiet } from './quiet.js';

test('work runs at once where no other executor is inside a slice', ()=>{
    const epochs = [4, 2, 6];
    const quiet = createQuiet(executor=>epochs[executor], [1, 2]);
    let ran = 0;
    quiet.after(()=>ran++);
    assert.equal(ran, 1);
    assert.equal(quiet.waiting(), 0);
});

test('work waits until every executor inside a slice has ended it, whatever they do next', ()=>{
    const epochs = [4, 3, 7];
    const quiet = createQuiet(executor=>epochs[executor], [1, 2]);
    let ran = 0;
    quiet.after(()=>ran++);
    quiet.settle();
    assert.equal(ran, 0, 'both inside the slice they were in');
    // The first ends its slice and starts another: it holds nothing from before.
    epochs[1] = 5;
    quiet.settle();
    assert.equal(ran, 0, 'the second still inside');
    epochs[2] = 8;
    quiet.settle();
    assert.equal(ran, 1);
    quiet.settle();
    assert.equal(ran, 1, 'once');
    assert.equal(quiet.waiting(), 0);
});

test('work asked later waits for the slices running then, not those before', ()=>{
    const epochs = [0, 1];
    const quiet = createQuiet(executor=>epochs[executor], [1]);
    /** @type {string[]} */
    const ran = [];
    quiet.after(()=>ran.push('first'));
    epochs[1] = 3;
    quiet.after(()=>ran.push('second'));
    quiet.settle();
    assert.deepEqual(ran, ['first']);
    epochs[1] = 4;
    quiet.settle();
    assert.deepEqual(ran, ['first', 'second']);
});
