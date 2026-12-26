/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placesIn, written } from './check-emit-places.mjs';

const PLACES = placesIn('pub mod reach {\n    pub const WIDEST: i64 = 16;\n}\n'
    + 'pub mod entry_hash {\n    pub const FACTOR: i32 = -1640531535;\n}\n');

test('an access\'s place by its number is found in the JavaScript, a named one is not', ()=>{
    for (const line of ['b.localGet(slotAt).loadAt(\'i32\', 4)', '.storeAt(\'i32\', at + 8);',
        'b.loadV128At(layout.xmm + 16)', 'x.loadAt(\'i32_8u\', 11).localTee(code);'])
    {
        assert.equal(written('a.js', line).length, 1, line);
    }
    for (const line of ['b.localGet(slotAt).loadAt(\'i32\', EntrySlot.INDEX)',
        'b.loadAt(\'i32\', 0)', '.storeAt(\'i32\', at + BlockSlot.COUNT);',
        ' * `loadAt(\'i32\', 4)` in a comment',
        'b.localGet(1).localGet(6).storeAt(\'i32_16\', 8);'])
    {
        assert.deepEqual(written('a.js', line), [], line);
    }
});

test('so in the Rust, and a constant with the name and the value of a generated one', ()=>{
    for (const line of ['self.b.get(slot).at(LOAD, 4)', 'self.push_state().at(LOAD, at + 4)',
        'self.load_state(LOAD, self.esp_at() + 4)', 'e.record_word(FAULT_REGION + 8, |e| {',
        'const WIDEST: i64 = 16;', 'const WIDEST: i32 = 0x10;',
        'pub const FACTOR: i32 = 0x9e3779b1u32 as i32;'])
    {
        assert.equal(written('a.rs', line, PLACES).length, 1, line);
    }
    for (const line of ['self.b.get(slot).at(LOAD, entry_slot::INDEX)', '.at(LOAD, 0)',
        'const WIDEST: i32 = 8;', '/// const WIDEST: i64 = 16;'])
    {
        assert.deepEqual(written('a.rs', line, PLACES), [], line);
    }
});
