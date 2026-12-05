/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-comment-length.mjs's reading of one file and how its counts are held
 * to the baseline. The sweep over core and cork is the check itself.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, longBlocks } from './check-comment-length.mjs';

/** @param {string} opening @param {number} count @param {string} [closing] */
const block = (opening, count, closing = '')=>
    [opening, ...Array.from({ length: count - 2 }, ()=>' * why'), ` */${closing}`].join('\n');

test('a block or a run of line comments past the limit is long, one at it is not', ()=>{
    const runOf = (/** @type {number} */ count)=>Array.from({ length: count }, ()=>'    // why')
        .join('\n');
    assert.deepEqual(longBlocks([block('/**', 10), 'code();', block('    /**', 11)].join('\n')),
        [11]);
    assert.deepEqual(longBlocks([runOf(10), 'code();', runOf(12)].join('\n')), [12]);
    assert.deepEqual(longBlocks([runOf(6), '', runOf(6)].join('\n')), [],
        'a blank line ends a run');
});

test('the licence header, a one-line block and code after a block are not counted', ()=>{
    const licence = ['/*', ' * Copyright © 2026 Bottlify Project',
        ...Array.from({ length: 12 }, ()=>' * text'), ' */'].join('\n');
    assert.deepEqual(longBlocks([licence, '/* short */ code();', 'const a = 1; // why'].join('\n')),
        []);
    assert.deepEqual(longBlocks(block('/**', 11, ' const after = 1;')), [11]);
});

test('a file past its baseline grows, one under it fell, a new file counts from none', ()=>{
    assert.deepEqual(compare({ a: 3, b: 1, c: 1 }, { a: 2, b: 2 }), {
        grown: ['a: 3 blocks over 10 lines (2 allowed)', 'c: 1 blocks over 10 lines (0 allowed)'],
        fell: ['b: 1, the baseline says 2'],
    });
    assert.deepEqual(compare({ a: 2 }, { a: 2 }), { grown: [], fell: [] });
});
