/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bySize } from './by-size.js';

test('a size met lately answers what was made of it, one long gone is made again, each its'
    + ' own', ()=>{
    let made = 0;
    const of = bySize((width, height)=>({ width, height, made: made++ }));
    const first = of(640, 480);
    assert.ok(of(640, 480) === first && of(480, 640) !== first);
    // Far more sizes than are kept, twice round, the first asked for all the while.
    for (let step = 0; step < 100; step++)
    {
        const size = 1 + step % 50;
        const { width, height } = of(size, 2 * size);
        assert.deepEqual([width, height], [size, 2 * size]);
    }
    assert.ok(of(640, 480) !== first);
    assert.equal(of(640, 480).width, 640);
    assert.ok(made < 110);
});
