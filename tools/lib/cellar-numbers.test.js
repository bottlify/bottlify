/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cellarNumbers, constantOf } from './cellar-numbers.mjs';

const CELLAR = {
    'space.rs': 'const TABLE: u32 = 1;\nconst MASK: i32 = (1 << 30) - 1;\n'
        + 'const PAGE: f64 = 65536.0;',
    'ring.js': 'const RING = 0x524e4707;\nexport const BYTES = RING | 0x40;\n'
        + 'const QUARTER = 2 ** 30;\nconst SHIFT = Math.log2(4096);',
};
const cellar = (/** @type {string} */ file)=>
    /** @type {Record<string, string>} */ (CELLAR)[file] ?? null;
const problemsOf = (/** @type {string} */ source)=>cellarNumbers(source, cellar).problems;

test('a constant is read as what it comes to, in Rust and in JavaScript', ()=>{
    assert.equal(constantOf(CELLAR['space.rs'], 'MASK'), 0x3fffffff);
    assert.equal(constantOf(CELLAR['space.rs'], 'PAGE'), 65536);
    assert.equal(constantOf(CELLAR['ring.js'], 'BYTES'), 0x524e4747);
    assert.equal(constantOf(CELLAR['ring.js'], 'QUARTER'), 2 ** 30);
    assert.equal(constantOf(CELLAR['ring.js'], 'SHIFT'), null, 'a call is no number');
    assert.equal(constantOf(CELLAR['ring.js'], 'NONE'), null);
});

test('a number that is Cellar\'s passes, and one that is not any more is named', ()=>{
    assert.deepEqual(cellarNumbers('const T: u32 = 1; // Cellar: space.rs TABLE\n'
        + 'const B: i32 = 0x524e_4747; // Cellar: ring.js BYTES\n', cellar),
    { problems: [], counted: 2 });
    assert.match(problemsOf('const T: u32 = 2; // Cellar: space.rs TABLE')[0], /is 2, .* is 1$/);
});

test('a number nobody can hold to Cellar is refused', ()=>{
    for (const source of ['const T: u32 = 1; // Cellar: space.rs GONE',
        'const T: u32 = 1; // Cellar: gone.rs TABLE', 'const T: u32 = 1; // Cellar: ring.js SHIFT',
        '/// A word of Cellar\'s.\nconst T: u32 = 1;', 'let t = 1; // Cellar: space.rs TABLE'])
    {
        assert.notEqual(problemsOf(source).length, 0, source);
    }
    assert.deepEqual(problemsOf('const T: u32 = 1;'), [], 'nor is one that is none of its');
});
