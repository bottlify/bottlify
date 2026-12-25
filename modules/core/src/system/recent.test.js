/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRecent } from './recent.js';

test('the last few answers are kept by what was asked, the oldest given up first', ()=>{
    const recent = createRecent(2);
    assert.equal(recent.get('a'), undefined);
    assert.equal(recent.keep('a', 1), 1);
    recent.keep('b', 2);
    assert.deepEqual([recent.get('a'), recent.get('b')], [1, 2]);
    recent.keep('c', 3);
    assert.deepEqual([recent.get('a'), recent.get('b'), recent.get('c')], [undefined, 2, 3]);
    recent.clear();
    assert.deepEqual([recent.get('b'), recent.get('c')], [undefined, undefined]);
});
