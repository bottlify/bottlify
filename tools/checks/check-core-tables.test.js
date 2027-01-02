/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, tablesOf } from './check-core-tables.mjs';

test('tables of a fixed length are found in fields, types and limits', ()=>{
    assert.deepEqual(tablesOf(`
const LIMIT: usize = 512;
    pub const MOST_NAMES: u32 = 1 << 4;
const OTHER: usize = 9;
type Table = [u32; LIMIT];
type Small = [u32; 4];
pub(super) struct Kept<T> {
    names: [T; NAMES],
    pub(super) spans: [[u32; 2]; 32],
    four: [u32; 4],
    grows: Vec<u32>,
}
fn f() { let local: [u32; 512] = [0; 512]; }
`), ['LIMIT', 'MOST_NAMES', 'Table', 'Kept.names', 'Kept.spans']);
});

test('one that is not listed is told, and one listed that is gone', ()=>{
    assert.deepEqual(compare(['a', 'b'], { a: 'grows', c: 'grows' }),
        { unlisted: ['b'], gone: ['c'] });
});
