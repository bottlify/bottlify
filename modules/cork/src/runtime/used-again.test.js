/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usedAgain } from './used-again.js';

test('one given back is cleared and taken again, and no two takers have the same', ()=>{
    let made = 0;
    const pool = usedAgain(()=>({ id: ++made, names: /** @type {object | null} */ (null) }),
        one=>{
            one.names = null;
        });
    const first = pool.take(), second = pool.take();
    assert.notEqual(first, second);
    first.names = {};
    pool.give(first);
    assert.equal(first.names, null, 'names nothing while it is kept');
    assert.equal(pool.take(), first);
    assert.notEqual(pool.take(), first);
    assert.equal(made, 3);
});
