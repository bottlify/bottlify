/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorText } from './error-text.js';

test('an error whose stack holds frames alone (Safari) is said with its name and message', ()=>{
    const e = new RangeError('Out of memory');
    e.stack = 'Memory@[native code]\nboot@https://host/engine/process.worker.js:102:12521';
    assert.equal(errorText(e).split('\n')[0], 'RangeError: Out of memory');
    assert.match(errorText(e), /Memory@\[native code\]/);
});

test('a V8 stack, which says them already, stays as it is; a non-error is its string', ()=>{
    const e = new TypeError('bad');
    assert.equal(errorText(e), e.stack);
    assert.equal(errorText('plain'), 'plain');
});
