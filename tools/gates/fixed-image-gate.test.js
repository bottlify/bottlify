/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wrongWith } from './fixed-image-gate.mjs';

test('a run passes by the exit code alone that says no check failed', ()=>{
    const ended = (/** @type {number} */ code)=>`  [guest] [2] ok\n  [exit] {"code":${code}}\n`;
    assert.deepEqual(wrongWith(ended(0)), []);
    assert.deepEqual(wrongWith(ended(2)), ['2 of its checks failed']);
    assert.deepEqual(wrongWith('  [guest] [2] ok\n'), ['not measured: the program did not end']);
    assert.deepEqual(wrongWith(''), ['not measured: the program did not end']);
    assert.deepEqual(wrongWith(`  [guest] [2] FAIL\n${ended(1)}`),
        ['  [guest] [2] FAIL', '1 of its checks failed']);
    assert.deepEqual(wrongWith(`${ended(0)}errors -- what the engine did not do:\n`
        + '  graphics: a draw\n\n'
        + 'messages -- what it did otherwise than Windows:\n  a clock\n'), ['  graphics: a draw']);
});
