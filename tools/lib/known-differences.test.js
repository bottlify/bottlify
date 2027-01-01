/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unexpected } from './known-differences.mjs';

const KNOWN = { soft: { light: { different: 31, maxDelta: 1 } } };
const row = (/** @type {string} */ name, different = 0, maxDelta = 0)=>
    ({ name, different, maxDelta });

test('a known difference passes on its adapter alone, and no larger', ()=>{
    const of = (/** @type {any[]} */ rows, architecture = 'soft')=>
        unexpected(rows, architecture, KNOWN).length;
    assert.equal(of([row('clear'), row('light', 31, 1)]), 0);
    assert.equal(of([row('light', 32, 1)]), 1, 'more pixels');
    assert.equal(of([row('light', 31, 2)]), 1, 'further apart');
    assert.equal(of([row('light', 31, 1)], 'card'), 1, 'another adapter');
    assert.equal(of([row('clear', 1, 1), row('light', 31, 1)]), 1, 'another scene');
});

test('one that is gone, and a scene apart from its independent draw, are said', ()=>{
    assert.match(unexpected([row('light')], 'soft', KNOWN)[0], /take it off/);
    assert.equal(unexpected([{ ...row('clear'), equivalent: { different: 1 } }], 'soft',
        KNOWN).length, 1);
});

test('a scene named by its seed is said by it', ()=>{
    assert.deepEqual(unexpected([{ version: 8, seed: 3, different: 5 }], 'soft', KNOWN),
        ['Direct3D 8, seed 3: 5 pixels apart']);
});
