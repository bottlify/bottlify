/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handTables, pointerFields } from './check-struct-tables.mjs';

const pointers = pointerFields([
    'struct([[\'Internal\', \'ptr\'], [\'InternalHigh\', \'ptr\'], [\'hEvent\', \'handle\']])',
    'struct([[\'ai_flags\', \'i32\'], [\'ai_next\', \'ptr\'], [\'data\', \'ptr\']])',
    'struct([[\'cbData\', \'ptr\']]); struct([[\'cbData\', \'u32\']])',
]);

/** @param {string} source */
const held = source=>handTables(source, pointers).map(table=>table.pointers);

test('a pointer\'s field is one some declaration calls so, and none calls anything else', ()=>{
    assert.deepEqual([...pointers].sort(), ['InternalHigh', 'ai_next', 'hEvent'],
        'a name of one short word is no structure\'s own');
});

test('a table with a pointer at a number is found with no SIZE to close it', ()=>{
    assert.deepEqual(held('const WSAOVERLAPPED = Object.freeze('
        + '{ Internal: 0, InternalHigh: 4, hEvent: 16 });'), [['InternalHigh', 'hEvent']],
    'the one a 64-bit program\'s receives were misread by');
    assert.deepEqual(held('const A = {\n    ai_flags: 0, // none\n    ai_next: 0x1c,\n};'),
        [['ai_next']], 'comments between, offsets in either base');
    assert.deepEqual(held('const B = { dwFlags: 4, lpName: 8 };'), [['lpName']],
        'named as a header names it, declared nowhere');
});

test('a table closed by SIZE is found whatever its fields, with its line', ()=>{
    assert.deepEqual(handTables('\n\nconst C = { x: 0, y: 4, SIZE: 8 };', pointers),
        [{ line: 3, pointers: [] }]);
});

test('numbers that are no offsets are let by', ()=>{
    assert.deepEqual(held('const zeros = { Pitch: 0, pBits: 0 };'), []);
    assert.deepEqual(held('const opcodes = { Name: 5, ai_next: 15 };'), []);
    assert.deepEqual(held('const D = { x: 0, y: 4 };'), []);
    assert.deepEqual(held('const E = { x: 0, hEvent: 4, z: at + 8 };'), []);
});
