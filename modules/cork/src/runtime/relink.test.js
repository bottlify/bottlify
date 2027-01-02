/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which callees of an indirect call are formed into its region
 * (`calleesWorth`), by the samples of where the call went.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { calleesWorth, createRelink } from './relink.js';

/** @param {number[]} counts */
const total = counts=>counts.reduce((sum, times)=>sum + times, 0);
/** The callees worth it of 0x1000, 0x1004, ... met `counts` times, at most `most`.
 * @param {number[]} counts @param {number} [most] @param {number} [doubt] */
const taken = (counts, most = 32, doubt = 1)=>{
    const targets = Uint32Array.from(counts, (_, k)=>0x1000 + 4 * k);
    return [...targets.subarray(0, calleesWorth(targets, Uint32Array.from(counts), counts.length,
        total(counts), most, doubt))];
};
/** How many they are. @param {Parameters<typeof taken>} of */
const worth = (...of)=>taken(...of).length;

test('a call that goes to one callee, or to a few, has them all formed in', ()=>{
    assert.deepEqual(taken([48]), [0x1000]);
    assert.deepEqual(taken([21, 24, 3]), [0x1000, 0x1004, 0x1008]);
    assert.equal(worth(Array.from({ length: 8 }, ()=>6)), 8, 'eight, a sample in eight each');
});

test('callees are given by address, whichever had more samples', ()=>{
    // The same three methods a third of the calls each, as readings saw them, and two of
    // which one is called twice as often.
    for (const counts of [[21, 24, 19], [24, 19, 21], [19, 21, 24], [30, 16, 18], [13, 3, 0]])
    {
        const given = taken(counts);
        assert.deepEqual(given, [...given].sort((a, b)=>a - b), `${counts}`);
    }
    assert.deepEqual(taken([16, 32]), [0x1000, 0x1004]);
    assert.deepEqual(taken([78, 6, 7, 5]), [0x1000, 0x1004, 0x1008, 0x100c]);
    // Evenly over twenty-four, every reading's samples a different draw: one order.
    let seed = 12345;
    const next = ()=>(seed = seed * 1103515245 + 12345 >>> 0) / 2 ** 32;
    for (let draw = 0; draw < 200; draw++)
    {
        const counts = Array.from({ length: 24 }, ()=>0);
        for (let i = 0; i < 24 * 8; i++)
        {
            counts[Math.floor(next() * 24)]++;
        }
        const given = taken(counts);
        assert.deepEqual(given, [...given].sort((a, b)=>a - b), `draw ${draw}: ${counts}`);
    }
});

test('a call spread evenly over two dozen callees, or over as many as may be formed in, has'
    + ' them all', ()=>{
    assert.equal(worth(Array.from({ length: 24 }, ()=>8)), 24);
    assert.equal(worth(Array.from({ length: 32 }, ()=>8)), 32);
});

test('a call spread over more callees than pay for their compares has none', ()=>{
    // Sixty-four evenly, the thirty-two that may be formed in half the calls: a call to
    // one of them makes sixteen compares, and every other thirty-two before its wasm call.
    assert.equal(worth(Array.from({ length: 64 }, ()=>4)), 0);
    // Five hundred, as a hundred and twenty-eight samples show them: most once, a few
    // twice or three times by chance.
    assert.equal(worth([3, 3, 2, 2, 2, 2, 2, 2, ...Array.from({ length: 110 }, ()=>1)]), 0);
});

test('callees a little above the rest by chance are not formed in for an eighth of the'
    + ' calls between them', ()=>{
    // Sixty-four evenly at four samples each, three of them seen ten times.
    assert.equal(worth([10, 10, 10, ...Array.from({ length: 61 }, ()=>4)]), 0);
});

test('one callee that takes a share of a call spread over many others is formed in alone',
    ()=>{
        assert.deepEqual(taken([60, ...Array.from({ length: 196 }, ()=>1)]), [0x1000]);
    });

test('no more callees than a call may have formed in, and none seen once unless nothing is'
    + ' doubted', ()=>{
    assert.equal(worth(Array.from({ length: 12 }, ()=>16), 8), 8);
    assert.equal(worth([1]), 0);
    assert.equal(worth([1], 32, 0), 1, 'a test that looks after one sample');
});

test('a scene that stands, its calls sampled and looked at over and over, makes nothing', async()=>{
    const words = new DataView(new ArrayBuffer(0x100));
    const SITES = 40, CALLEES = 3, AT = 0x20;
    const callee = (/** @type {number} */ k)=>0x90001000 + 16 * k;
    // Regions that hold every call with all it goes to: all there is to do was done.
    const records = Array.from({ length: 3 }, ()=>({ facts: {}, targets: Array.from(
        { length: SITES }, (_, i)=>[0x80001000 + 8 * i, Array.from({ length: CALLEES },
            (_unused, k)=>callee(k))]) }));
    const counts = { predictDue: 0, predictNoShare: 0, predictReformsOut: 0, predictNoRegion: 0,
        predictHeld: 0 };
    const { sampleCalls, reformStep } = createRelink({ settings: { callTargets: true,
        predictAfter: 48, callWindow: 1024, reformWait: 0, maxRegionBlocks: 64, batchRegions: 8 },
    table: {}, layout: { callProfile: AT }, view: ()=>words, counts, CALL_SITES_CAP: 16384,
    byPage: new Map([[0x80001, new Set(records)]]), regions: new Set(records), corkRetired: 0,
    retiredThen: 0,
    facts: { holds: ()=>true }, logOf: ()=>undefined, mayHaveTables: ()=>true });
    let turn = 0;
    const bytes = await bytesPerCall(()=>{
        sampleCalls();
        for (let i = 0; i < 16; i++, turn++)
        {
            words.setUint32(AT + 8 + i * 8, 0x80001000 + 8 * (turn % SITES), true);
            words.setUint32(AT + 12 + i * 8, callee(turn % CALLEES), true);
        }
        sampleCalls();
        assert.equal(reformStep(null), false);
    }, { calls: 20_000 });
    assert.ok(counts.predictHeld > 1000 && counts.predictHeld === counts.predictDue,
        JSON.stringify(counts));
    // The address of each call looked at, a third of one a reading, is a number on the heap.
    assert.ok(bytes < 24, `${bytes.toFixed(1)} bytes a reading`);
});

test('modules with too few functions gone to be worth a relink are looked at with nothing made',
    async()=>{
        const held = Array.from({ length: 200 }, (_, i)=>({ functions: 16, records: new Set(
            Array.from({ length: 12 }, (_unused, k)=>({ linked: i === 0 || k < 11 }))) }));
        const state = { settings: { mergeAfter: 0, relinkAfter: 0, deadShare: 0.2,
            relinkRegions: 512, relinkQuiet: 0 }, codeShared: null, table: null, layout: {},
        corkRetired: 0,
        get retiredThen(){ return this.corkRetired; },
        modulePublishedAt: 0, translatorReady: ()=>true, regions: new Set(),
        counts: {}, heldModules: new Map(held.map((one, i)=>[i, one])) };
        const { relinkStep } = createRelink(state);
        const bytes = await bytesPerCall(()=>{
            state.corkRetired += 2 ** 26;
            assert.equal(relinkStep(null), false);
        }, { calls: 5000 });
        assert.ok(bytes < 400, `${bytes.toFixed(0)} bytes a look at ${held.length}`);
    });

test('a cold module there is no room to gather anew is weighed once a window, not at every look',
    ()=>{
        let now = 0, spans = 0;
        const held = { functions: 8, since: 0, bytes: 100, records: new Set(
            Array.from({ length: 8 }, (_, k)=>({ entry: k, linked: true, facts: k }))) };
        const { relinkStep } = createRelink({ settings: { mergeAfter: 0, relinkAfter: 0,
            deadShare: 0, coldShare: 0.75, enteredMs: 1000, relinkRegions: 512, relinkLive: 40 },
        codeShared: null, table: null, layout: {}, corkRetired: 0, retiredThen: 0,
        modulePublishedAt: 0,
        translatorReady: ()=>true, freeTranslator: ()=>null, emitter: null, holding: ()=>false,
        nowMs: ()=>now, regions: new Set(), counts: {}, heldModules: new Map([[0, held]]),
        // The first alone runs.
        entered: { coldFor: (/** @type {number} */ entry)=>entry > 0 }, goneRegions: { times: ()=>0 },
        facts: { guestBytes: ()=>(spans++, 16) } });
        const looks = ()=>{
            const before = spans;
            for (let k = 0; k < 50; k++)
            {
                assert.equal(relinkStep(null), false);
            }
            return spans - before;
        };
        now = 3000;
        const once = looks();
        assert.ok(once > 0 && once <= 2 * held.records.size, `${once} spans read`);
        assert.equal(looks(), 0, 'till the window is over');
        now = 4000;
        assert.equal(looks(), once);
        assert.equal(held.records.size, 8, 'nothing let go for a module that did not come');
    });

test('the modules held are weighed for what of them is cold with nothing made', async()=>{
    const held = Array.from({ length: 100 }, (_, i)=>({ functions: 12, since: 0, bytes: 100,
        records: new Set(Array.from({ length: 12 }, (_unused, k)=>({ entry: i * 12 + k,
            linked: true, facts: k }))) }));
    let now = 0;
    const { relinkStep } = createRelink({ settings: { mergeAfter: 0, relinkAfter: 0, deadShare: 0,
        coldShare: 0.75, enteredMs: 1000, relinkRegions: 512, relinkLive: 40 }, codeShared: null,
    table: null, layout: {}, corkRetired: 0, retiredThen: 0,
    modulePublishedAt: 0, translatorReady: ()=>true,
    holding: ()=>false, nowMs: ()=>now, regions: new Set(), counts: {},
    heldModules: new Map(held.map((one, i)=>[i, one])),
    // Half of each runs: none is thinned.
    entered: { coldFor: (/** @type {number} */ entry)=>(entry & 1) === 0 },
    goneRegions: { times: ()=>0 },
    facts: { guestBytes: (/** @type {number} */ facts)=>16 + facts } });
    const bytes = await bytesPerCall(()=>{
        now += 5000;
        assert.equal(relinkStep(null), false);
    }, { calls: 2000 });
    assert.ok(bytes < 200, `${bytes.toFixed(0)} bytes a window for ${held.length} modules`);
});
