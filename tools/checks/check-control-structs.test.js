/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byNumber } from './check-control-structs.mjs';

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
