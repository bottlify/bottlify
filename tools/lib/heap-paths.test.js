/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { heapPaths } from './heap-paths.mjs';
import { snapshotOf } from './heap-snapshot.fixture.mjs';

test('the way to an object is the shortest that holds it, never one by a weak edge', ()=>{
    const paths = heapPaths(snapshotOf([
        ['synthetic', '', 0, [['weak', 'w', 4], ['shortcut', '4 / DevTools console', 4],
            ['internal', '3 / part of key (Object @1) -> value', 4], ['shortcut', 'scope', 1]]],
        ['object', 'Module', 0, [['context', 'kept', 2], ['context', 'views', 3]]],
        ['object', 'Object', 0, [['property', 'next', 3]]],
        ['object', 'Int32Array', 0, [['internal', 'buffer', 4]]],
        ['object', 'Memory', 0, []],
        ['string', 'Memory', 0, []],
    ]), /^Memory$/);
    assert.deepEqual(paths, [['scope -> Module', 'views -> Int32Array', 'buffer -> Memory']]);
});
