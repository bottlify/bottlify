/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import test from 'node:test';
import { regionModule } from '../../modules/cork/src/region-module.js';
import { placeTestWorkspace } from '../../modules/cork/src/testing/workspace.fixture.js';
import { corpus, OPTIONS } from '../lib/emit-corpus.mjs';
import { clocks, timeLookup } from './emit-probes.mjs';
import { countExternal } from './external-bytes.mjs';
import { attribute, compare, margin, markerLength, sampleCompilation, stageTime }
    from './emit-stages.mjs';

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
    const averaged = {};
    assert.deepEqual(attribute(profile, ['emit', 'encode', ''], averaged, 2),
        { emit: 150, encode: 50 });
    assert.deepEqual(averaged, { 'emit wasm/encoder.js:24 toBytes': 150,
        'encode wasm/encoder.js:24 toBytes': 50 });
    assert.throws(()=>attribute(profile, ['emit', '']), /not measured/);
    const empty = profile.samples.filter(sample=>sample.size !== 10);
    assert.throws(()=>attribute({ ...profile, samples: empty }, ['emit', 'encode', '']),
        /encode not measured/);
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

test('buffers behind arrays are counted as made and copied, views are not, and none is an error',
    async()=>{
        const Real = globalThis.Uint8Array;
        const { set, slice } = Object.getPrototypeOf(Real.prototype);
        const counted = await countExternal(async()=>{
            const made = new Uint8Array(100);
            const view = new Uint8Array(made.buffer, 10, 50);
            made.set(view.subarray(0, 20), 40);
            new Uint8Array(new Uint8Array(made.buffer, 0, 30));
            view.slice(0, 5);
        });
        assert.equal(counted.made, 100 + 30 + 5);
        assert.equal(counted.copied, 20 + 30 + 5);
        assert.equal(Object.values(counted.sites).reduce((a, b)=>a + b, 0), 190);
        assert.equal(globalThis.Uint8Array, Real);
        const after = Object.getPrototypeOf(Real.prototype);
        assert.ok(after.set === set && after.slice === slice, 'the methods are back');
        await assert.rejects(countExternal(async()=>{}), /not measured/);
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

test('compilation rejects one extra array per region', async t=>{
    await placeTestWorkspace();
    const modules = [];
    for (const { code, at, entry } of corpus(64))
    {
        for (const options of OPTIONS)
        {
            modules.push(regionModule({ code, at, entry, bits: 64, ...options }).wasm);
        }
    }
    const session = new Session();
    session.connect();
    t.after(()=>session.disconnect());
    // Let each pair escape without keeping the whole corpus in the engine's cache.
    const kept = { last: /** @type {unknown} */ (null) };
    /** @param {boolean} inject */
    const measure = async inject=>{
        let passes = 0;
        const bytes = await sampleCompilation(session, ()=>{
            passes++;
            for (const wasm of modules)
            {
                const module = new WebAssembly.Module(wasm);
                kept.last = inject ? [module, passes] : module;
            }
        });
        assert.equal(passes, 3);
        return { compile: bytes.compile / modules.length };
    };
    const base = await measure(false);
    const extra = await measure(true);
    t.diagnostic(`compile ${base.compile.toFixed(1)} -> ${extra.compile.toFixed(1)} B/region`);
    assert.match(compare(base, extra, margin)[0], /compile .*exceeds/);
    assert.ok(Array.isArray(kept.last));
});
