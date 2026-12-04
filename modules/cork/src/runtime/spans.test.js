/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flatSpans, spanCount, spanPairs, spansHold } from './spans.js';

test('spans flat as pairs read back as they were, and hold what their blocks hold', ()=>{
    const pairs = /** @type {[number, number][]} */ ([[0x1000, 0x1008], [0x1010, 0x1020],
        [0x2000, 0x2001]]);
    const spans = flatSpans(pairs);
    assert.ok(spans instanceof Uint32Array);
    assert.equal(spanCount(spans), 3);
    assert.deepEqual([...spanPairs(spans)], pairs);
    for (const [address, held, start] of /** @type {const} */ ([[0x0fff, false, false],
        [0x1000, true, true], [0x1007, true, false], [0x1008, false, false],
        [0x1010, true, true], [0x101f, true, false], [0x2000, true, true],
        [0x2001, false, false]]))
    {
        assert.equal(spansHold(spans, address), held, `0x${address.toString(16)}`);
        assert.equal(spansHold(spans, address, true), start, `start 0x${address.toString(16)}`);
    }
    assert.equal(spansHold(flatSpans([]), 0x1000), false);
});
