/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placesAnswered, takenSigned } from './check-unsigned-places.mjs';

test('an export that answers a place is known, one that answers a number is not', ()=>{
    assert.deepEqual(placesAnswered(`
        pub unsafe extern "C" fn entriesTaken(e: *mut Entries) -> Place {
        pub extern "C" fn entriesPage(e: *mut Entries,
            keys: u32, at: u32) -> Place {
        pub extern "C" fn entriesCount(e: *mut Entries) -> u32 {`),
    ['entriesTaken', 'entriesPage']);
});

test('a place taken as it comes is told by its line, one read unsigned is not', ()=>{
    const text = 'a();\nrun.give(Number(rust.taken(map)));\nrun.give(placeFrom(rust.taken(map)));'
        + '\nat = placeFrom(\n    rust.taken(map));\nrust.takenAll(map);';
    assert.deepEqual(takenSigned(text, ['taken']), [{ line: 2, name: 'taken' }]);
});
