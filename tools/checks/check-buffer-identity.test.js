/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { comparedIn, comparedPlaces, wrongPlaces } from './check-buffer-identity.mjs';

test('a comparison of two views\' buffers is found, one with a number or a name is not', ()=>{
    assert.deepEqual(comparedIn([
        'if (a.buffer === b.buffer)',
        'return !!x && one.bytes.buffer !== other().bytes.buffer;',
        'if (slot.buffer === 0)',
        'if (views.outOf !== out.buffer)',
        'const same = a.buffer.byteLength === b.buffer.byteLength;',
        'liesIn(view, memory.buffer)'].join('\n')), [1, 2]);
});

test('a new place fails, and so does an entry whose place is gone', ()=>{
    const allowed = { 'a.js': { places: 1, why: 'one' }, 'b.js': { places: 1, why: 'one' } };
    assert.deepEqual(wrongPlaces({ 'a.js': [3], 'b.js': [9] }, allowed), []);
    assert.deepEqual(wrongPlaces({ 'a.js': [3, 7], 'c.js': [1] }, allowed), [
        'a.js: 2 places for the 1 allowed, at line 3, 7', 'c.js: 1 places for the 0 allowed, at'
            + ' line 1', 'b.js: 0 places for the 1 allowed'].sort((x, y)=>
        ['a', 'c', 'b'].indexOf(x[0]) - ['a', 'c', 'b'].indexOf(y[0])));
});

test('the tree has the places listed and no more', ()=>{
    assert.deepEqual(wrongPlaces(comparedPlaces()), []);
});
