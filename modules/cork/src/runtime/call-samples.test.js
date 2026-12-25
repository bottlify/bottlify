/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The samples of indirect calls in columns of words, against maps of maps under one seeded order
 * of samples, windows and calls taken; and what they make once they are as wide as they get.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../testing/seeded-pieces.js';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { CallSamples } from './call-samples.js';

/** A sample as translated code leaves it. */
const pair = new DataView(new ArrayBuffer(8));
const SHAPE = { cap: 700, after: 12, each: 4, most: 8 };

/** The same by maps. @param {typeof SHAPE} shape */
function byMaps({ cap, after, each, most }){
    /** @type {Map<number, { total: number, targets: Map<number, number> }>} */
    const calls = new Map();
    /** @type {Set<number>} */
    const due = new Set();
    return {
        calls, due,
        /** @param {number} site @param {number} target */
        add(site, target){
            if (!calls.has(site) && calls.size >= cap)
            {
                calls.clear();
                due.clear();
            }
            const seen = calls.get(site) ?? { total: 0, targets: new Map() };
            calls.set(site, seen);
            seen.targets.set(target, (seen.targets.get(target) ?? 0) + 1);
            if (++seen.total >= after && seen.total >= each * Math.min(seen.targets.size, most))
            {
                due.add(site);
            }
        },
        sweep: ()=>[...calls.keys()].filter(site=>!due.has(site)).forEach(site=>
            calls.delete(site)),
    };
}

test('calls sampled come due and are let go as by maps', ()=>{
    for (let seed = 1; seed <= 12; seed++)
    {
        const drawn = random(seed);
        const pick = (/** @type {number} */ most)=>Math.floor(drawn() * most);
        const wanted = byMaps(SHAPE);
        const samples = new CallSamples(SHAPE);
        const targets = new Uint32Array(4096), counts = new Uint32Array(4096);
        let taken = 0;
        for (let step = 0; step < 40_000; step++)
        {
            // Addresses above 2^31 too, a few calls met often, and by turns more than are kept.
            const site = (pick(pick(3) > 0 ? 60 : seed % 2 === 0 ? 3000 : 600) * 0x1b873593
                >>> 0) + 1;
            const target = pick(1 + site % 40) * 0x10000001 >>> 0;
            wanted.add(site, target);
            pair.setUint32(0, site, true);
            pair.setUint32(4, target, true);
            samples.add(pair, 0);
            if (pick(4000) === 0)
            {
                wanted.sweep();
                samples.sweep();
            }
            while (pick(300) === 0 && wanted.due.size > 0)
            {
                const [first] = wanted.due;
                const seen = wanted.calls.get(first);
                wanted.due.delete(first);
                wanted.calls.delete(first);
                const call = samples.nextDue();
                assert.equal(samples.calls.of.site[call], first);
                assert.equal(samples.calls.of.total[call], seen?.total);
                samples.read(call, targets, counts);
                assert.deepEqual(Array.from({ length: samples.calls.of.kinds[call] },
                    (_, k)=>[targets[k], counts[k]]), [...seen?.targets ?? []]);
                samples.drop(call);
                taken++;
            }
            assert.equal(samples.due, wanted.due.size);
            assert.equal(samples.size, wanted.calls.size);
        }
        assert.ok(taken > 20, `seed ${seed}: ${taken} taken`);
    }
});

test('calls sampled over and over make nothing', async()=>{
    const samples = new CallSamples({ ...SHAPE, cap: 16384 });
    let turn = 0;
    const bytes = await bytesPerCall(()=>{
        for (let i = 0; i < 16; i++)
        {
            pair.setUint32(0, 0x80401000 + turn % 500 * 8, true);
            pair.setUint32(4, 0x80500000 + turn * 7 % 24 * 16, true);
            samples.add(pair, 0);
            turn++;
        }
        for (let call = samples.nextDue(); call !== 0; call = samples.nextDue())
        {
            samples.drop(call);
        }
        if (turn % 16384 === 0)
        {
            samples.sweep();
        }
    }, { calls: 20_000 });
    assert.ok(bytes < 1, `${bytes.toFixed(2)} bytes for sixteen samples`);
});
