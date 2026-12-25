/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compared, offsetsIn, tablesIn } from './check-struct-tables.mjs';
import { sourceOf } from './handler-parameters.mjs';

test('a field at a number is found, by a constant too; one a layout names is not', ()=>{
    const source = sourceOf('a.js', [
        'const FLAGS = 8;', 'const INFO = Object.freeze({ size: 0, name: 12 });',
        'const at = MSG.at(guest.pointerSize);',
        'guest.u32(info + 4); guest.u32(info);',
        'host.guest.setPtr(info + INFO.name, 1);',
        'guest.set32(info + (FLAGS), 0);',
        'guest.ptr(info + at.name); guest.u32(info + offset); guest.u8(text + 1);',
        'view.getUint32(info + 4, true);'].join('\n'));
    assert.deepEqual(offsetsIn(source), [4, 5, 6]);
});

test('a table of offsets is one closed by its size', ()=>{
    assert.equal(tablesIn('{ a: 0, b: 0x4, SIZE: 8 }; { a: 0, b: 4 }; { A: 1, SIZE: 4 }'), 1);
});

test('a count over the baseline fails, and one under it', ()=>{
    const was = { 'a.js': { tables: 1, offsets: 2 } };
    assert.deepEqual(compared(was, was), []);
    assert.match(compared({ 'a.js': { tables: 1, offsets: 3 } }, was).join(), /declare/);
    assert.match(compared({}, was).join('\n'), /0 tables.*--write[^]*0 offsets.*--write/);
    assert.match(compared({ ...was, 'b.js': { tables: 0, offsets: 1 } }, was).join(), /^b\.js/);
});
