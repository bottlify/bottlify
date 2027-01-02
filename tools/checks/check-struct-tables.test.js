/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handTables, pointerFields, strayFields } from './check-struct-tables.mjs';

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

/** A handler of `sig` whose body is `body`. @param {string} sig @param {string} body */
const strays = (sig, body)=>strayFields('layers/x.js',
    `const t = { F: { sig: '${sig}', handler: ([a, b])=>{ ${body} } } };`).wrong.length;

test('a structure with a pointer is not read by a number past what both widths share', ()=>{
    assert.equal(strays('HRESULT F(DISPPARAMS *p, UINT i)', 'return guest.u32(a + 8);'), 1,
        'one not said to be plain');
    assert.equal(strays('HRESULT F(void *o, const QITAB *t)',
        'for (let at = wholeAddress(b); ; at += 8) { guest.u32(at + 4); }'), 1, 'by another name');
    assert.equal(strays('BOOL F(SAFEARRAY *psa)', 'return guest.u32(a + 8);'), 0);
    assert.equal(strays('BOOL F(SAFEARRAY *psa)', 'return guest.u32(a + 12);'), 1, 'pvData');
    assert.equal(strays('BOOL F(LPSTGMEDIUM m)', 'guest.set32s(a, [1, b, 0]);'), 1,
        'a row of them');
    assert.equal(strays('BOOL F(LPRECT r)', 'guest.set32s(a + 4, [1, 2]); guest.u32(a + 12);'), 0);
});

test('what it cannot read it counts', ()=>{
    const source = 'const t = { F: { handler: ([a])=>guest.u32(a + 4) },'
        + ' G: { sig: \'BOOL G(LPBYTE b)\', handler: ([a])=>guest.u32(a + 4) } };';
    assert.deepEqual(strayFields('layers/x.js', source), { wrong: [], unread: 1, untyped: 1 });
});
