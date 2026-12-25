/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runWords } from './placed-words.js';
import { tableViews } from './table-views.js';

const F = 65536;

test('a memory has one set of views, made again only for a place past their end', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 8, shared: true });
    const views = tableViews(memory);
    assert.equal(tableViews(memory), views);
    views.reach(F);
    const { doubles, signed } = views;
    doubles[8191] = 2.5;
    signed[3] = -7;
    memory.grow(2);
    views.reach(F);
    assert.equal(views.doubles, doubles, 'they reach: nothing is made');
    views.reach(3 * F);
    assert.notEqual(views.doubles, doubles);
    assert.deepEqual([views.doubles[8191], views.signed[3]], [2.5, -7], 'the same bytes');
    views.doubles[3 * 8192 - 1] = 1;
    assert.equal(new Float64Array(memory.buffer)[3 * 8192 - 1], 1);
    assert.equal(views.signed.buffer, views.doubles.buffer, 'one buffer for all of them');
    assert.equal(views.words.buffer, views.doubles.buffer);
    assert.equal(runWords({ memory })(5), views.words, 'the words of a run are these');
    assert.throws(()=>views.reach(4 * F), RangeError);
    assert.equal(views.doubles[3 * 8192 - 1], 1, 'a refusal leaves them as they were');
    const other = new WebAssembly.Memory({ initial: 1, maximum: 8, shared: true });
    assert.notEqual(tableViews(other), views);
});
