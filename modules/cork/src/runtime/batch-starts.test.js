/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BatchStarts } from './batch-starts.js';
import { keyOf } from './entries.js';
import { BLOCKS, WIDTHS } from './region-words.js';
import { SUMMARY_PARTS } from './summary-words.js';
import { random } from '../testing/sequences.js';
import { allocationPerCall } from '../../../../tools/fixtures/allocation.mjs';

/** @param {number[]} starts */
function summaryOf(starts){
    const words = new Uint32Array(SUMMARY_PARTS + WIDTHS[BLOCKS] * starts.length);
    words[BLOCKS] = starts.length;
    starts.forEach((start, i)=>words.set([start, start + 1], SUMMARY_PARTS + WIDTHS[BLOCKS] * i));
    return words;
}

/** The rule as it reads: a region is taken over by one that has every start of its own, those no
 * region before it had but such as it took over itself. */
class Model {
    /** @type {{ keys: number[], others: Set<number>, whole: boolean }[]} */
    regions = [];
    covered = new Set();

    /** @param {number[]} keys */
    add(keys){
        const taken = new Set();
        let count = 0;
        for (const one of this.regions)
        {
            const own = one.keys.filter(key=>!one.others.has(key));
            if (!one.whole && own.length > 0 && own.every(key=>keys.includes(key)))
            {
                one.whole = true;
                own.forEach(key=>taken.add(key));
                count++;
            }
        }
        this.regions.push({ keys, whole: false,
            others: new Set(keys.filter(key=>this.covered.has(key) && !taken.has(key))) });
        keys.forEach(key=>this.covered.add(key));
        return count;
    }
}

test('a region is another\'s once that has every start of its own, as the rule reads', ()=>{
    const starts = new BatchStarts();
    let overs = 0, chains = 0;
    for (let seed = 1; seed <= 400; seed++)
    {
        const drawn = random(seed);
        const model = new Model();
        starts.clear();
        const near = 6 + Math.floor(drawn() * 60);
        const regions = 1 + Math.floor(drawn() * (seed % 50 === 0 ? 200 : 40));
        for (let region = 0; region < regions; region++)
        {
            const top = drawn() < 0.8 ? 8 : Math.floor(drawn() * 3);
            const from = Math.floor(drawn() * near);
            const reach = 1 + Math.floor(drawn() * drawn() * 24);
            const own = Array.from({ length: reach }, (_, k)=>0xfffffe00 + (from + k) * 4)
                .filter(()=>drawn() < 0.9);
            // One formed again has none of its starts here.
            const added = own.length === 0 || drawn() < 0.1 ? [] : own;
            const taken = added.length === 0 ? 0 : starts.add(summaryOf(added), top, region);
            const expected = model.add(added.map(start=>keyOf(start, top)));
            assert.equal(taken, expected, `seed ${seed}, region ${region}`);
            overs += taken;
            chains += Number(taken > 1);
        }
        model.regions.forEach(({ whole }, region)=>
            assert.equal(starts.whole[region] ?? 0, Number(whole), `seed ${seed}, ${region}`));
        model.covered.forEach(key=>assert.ok(starts.has(key)));
        assert.equal(starts.size, model.covered.size);
        assert.equal(starts.has(keyOf(0x1000, 8)), false);
    }
    assert.ok(overs > 100 && chains > 10, `${overs} taken over, ${chains} by the same`);
});

test('a batch of regions makes nothing once there is room', async()=>{
    const starts = new BatchStarts();
    const summaries = Array.from({ length: 50 }, (_, k)=>summaryOf(
        Array.from({ length: 12 }, (_one, i)=>0xc0000000 + 8 * k + i)));
    const batch = ()=>{
        starts.clear();
        for (let region = 0; region < summaries.length; region++)
        {
            starts.add(summaries[region], 8, region);
        }
    };
    batch();
    const { heap } = await allocationPerCall(batch, { calls: 400 });
    assert.ok(heap < 64, `${heap} bytes a batch`);
});
