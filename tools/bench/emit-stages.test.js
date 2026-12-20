/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { clocks, timeLookup } from './emit-probes.mjs';
import { attribute, compare, markerLength, stageTime } from './emit-stages.mjs';

test('one allocation site belongs to different stages in sample order', ()=>{
    const marker = 16 + 8 * markerLength;
    const profile = {
        head: { id: 1, selfSize: 3 * marker, children: [
            { id: 3, selfSize: 0, callFrame: { url: 'file:///cork/src/wasm/encoder.js',
                functionName: 'toBytes', lineNumber: 23 }, children: [
                { id: 2, selfSize: 400, children: [], callFrame: { functionName: 'set' } },
            ] },
        ] },
        samples: [marker, 30, marker, 10, marker].map((size, ordinal)=>({
            size, ordinal, nodeId: size === marker ? 1 : 2,
        })).reverse(),
    };
    const sites = {};
    assert.deepEqual(attribute(profile, ['emit', 'encode', ''], sites), { emit: 300, encode: 100 });
    assert.deepEqual(sites, { 'emit wasm/encoder.js:24 toBytes': 300,
        'encode wasm/encoder.js:24 toBytes': 100 });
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

test('a missing stage in any sweep leaves the clock unanswered', ()=>{
    assert.equal(stageTime([2, 1, 3], 100), '20.00');
    for (const absent of [null, 0, NaN, Infinity])
    {
        assert.equal(stageTime([1, absent, 3], 100), 'not measured');
    }
});

test('lookup stops when the loan arrives and measures a miss to its return', t=>{
    let now = 0;
    t.mock.method(performance, 'now', ()=>now);
    const cache = {
        /** @param {string} key @param {number[]} shape @param {() => number} consume */
        withFunction(key, shape, consume){
            now += shape.length;
            return key === 'hit' ? consume() : undefined;
        },
    };
    timeLookup(/** @type {any} */ (cache));
    const before = clocks.lookup;
    const install = ()=>{
        now += 20;
        return 42;
    };
    assert.equal(cache.withFunction('hit', [1, 2], install), 42);
    assert.equal(clocks.lookup - before, 2);
    assert.equal(cache.withFunction('miss', [3], install), undefined);
    assert.equal(clocks.lookup - before, 3);
    assert.equal(now, 23);
});
