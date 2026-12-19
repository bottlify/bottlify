/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { attribute, compare, markerLength } from './emit-stages.mjs';

test('one allocation site belongs to different stages in sample order', ()=>{
    const marker = 16 + 8 * markerLength;
    const profile = {
        head: { id: 1, selfSize: 3 * marker, children: [
            { id: 2, selfSize: 400, children: [], callFrame: { functionName: 'toBytes' } },
        ] },
        samples: [marker, 30, marker, 10, marker].map((size, ordinal)=>({
            size, ordinal, nodeId: size === marker ? 1 : 2,
        })).reverse(),
    };
    assert.deepEqual(attribute(profile, ['emit', 'encode', '']), { emit: 300, encode: 100 });
    assert.throws(()=>attribute(profile, ['emit', '']), /not measured/);
});

test('a budget allows its margin and fails on a regression or absent measurement', ()=>{
    assert.deepEqual(compare({}, {}, 0.05), ['not measured']);
    const base = { emit: 100, form: 50 };
    assert.deepEqual(compare(base, { emit: 105, form: 42 }, 0.05), []);
    assert.match(compare(base, { emit: 106, form: 42 }, 0.05)[0], /emit.*exceeds/);
    for (const form of [0, NaN, Infinity])
    {
        assert.match(compare(base, { emit: 100, form }, 0.05)[0], /form not measured/);
    }
    assert.equal(compare(base, { emit: 100 }, 0.05).length, 1);
    assert.equal(compare({ emit: 100 }, base, 0.05).length, 1);
});
