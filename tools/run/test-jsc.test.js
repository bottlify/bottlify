/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** test-jsc.mjs: which tests it takes, and what it calls passed. The engine is the gate's own. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namedTests, passed } from './test-jsc.mjs';

test('the tests taken are those whose name says so, a quote in it as it is', ()=>{
    assert.deepEqual(namedTests([
        "test('a matrix keeps a NaN\\'s bits', ()=>{});",
        'test("a colour keeps a NaN\'s bits, all of them", ()=>{});',
        "test('a matrix is multiplied', ()=>{});",
        "    // test('a comment keeps a NaN\\'s bits')",
    ].join('\n')), ["a matrix keeps a NaN's bits", "a colour keeps a NaN's bits, all of them"]);
});

test('one test run and none failed is passed; none run is not', ()=>{
    assert.ok(passed({ status: 0, output: ' 1 pass\n 52 filtered out\n 0 fail\n' }));
    assert.ok(!passed({ status: 0, output: ' 0 pass\n 53 filtered out\n 0 fail\n' }));
    assert.ok(!passed({ status: 1, output: ' 0 pass\n 1 fail\n' }));
    assert.ok(!passed({ status: null, output: '' }));
});
