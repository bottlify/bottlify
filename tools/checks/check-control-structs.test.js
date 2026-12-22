/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byNumber, unexplained } from './check-control-structs.mjs';

test('a field read or written by a number is found, a text, a block and a comment are not', ()=>{
    const source = [
        'const mask = guest.u32(at + 4);', 'guest.setPtr(at + 8, text);',
        'host.guest.set32s(at, [1]);',
        'const word = guest.iptr(at); guest.set16(at, 2);',
        '// guest.u32(at)', '/* guest.i32(at)', 'guest.u8(at) */',
        'guest.fill(at, 0, SIZE); guest.setBytes(at, bytes); guest.text(at, wide);',
        'get(at, ITEM, \'mask\'); view.setUint32(0, 1, true);'].join('\n');
    assert.deepEqual(byNumber(source), [1, 2, 3, 4, 4]);
});

test('a place more, a place fewer and a kind with no reason each fail', ()=>{
    const known = { kinds: { pointer: 'a pointer alone' }, files: { 'a.js': { pointer: 2 } } };
    assert.deepEqual(unexplained({ 'a.js': 2 }, known), []);
    assert.match(unexplained({ 'a.js': 3 }, known).join(), /^a\.js: 3 .* 2 explained/);
    assert.match(unexplained({ 'a.js': 1 }, known).join(), /^a\.js: 1, fewer/);
    assert.match(unexplained({ 'a.js': 2, 'b.js': 1 }, known).join(), /^b\.js: 1 /);
    assert.match(unexplained({ 'a.js': 2 }, { ...known, kinds: {} }).join(), /no reason given/);
});
