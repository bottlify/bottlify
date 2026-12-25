/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { random } from '../testing/seeded-pieces.js';
import { BUCKETS, Candidates, bucketOf } from './candidates.js';

/** The same kept in Maps: each bucket in the order its keys came, and what each page has. */
function model(){
    /** @type {Map<number, number>[]} */
    const buckets = Array.from({ length: BUCKETS }, ()=>new Map());
    /** @type {Map<number, number>} */
    const heat = new Map();
    /** @type {Map<number, string>} */
    const barren = new Map();
    /** @type {Set<number>} */
    const flying = new Set();
    /** @type {Map<number, number>} */
    const covers = new Map();
    /** Of those that wait, the ones looked for in the store. @type {Set<number>} */
    const looked = new Set();
    const pageOf = (/** @type {number} */ key)=>Math.floor(key / 65536);
    const noted = ()=>new Set([...heat.keys(), ...barren.keys()]);
    const unqueue = (/** @type {number} */ key)=>{
        buckets[heat.get(key) ?? 0].delete(key);
        heat.delete(key);
        looked.delete(key);
    };
    return { heat, barren, flying, covers, looked, unqueue,
        enqueue(/** @type {number} */ key, /** @type {number} */ bucket){
            if ((heat.get(key) ?? -1) < bucket)
            {
                const was = looked.has(key);
                unqueue(key);
                was && looked.add(key);
                flying.delete(key);
                heat.set(key, bucket);
                buckets[bucket].set(key, 1);
            }
        },
        evict: ()=>{
            const coldest = buckets.find(({ size })=>size > 0);
            coldest && unqueue([...coldest.keys()][0]);
        },
        hottest: (/** @type {number} */ count, unlooked = false)=>[...buckets].reverse()
            .flatMap(one=>[...one.keys()]).filter(key=>!unlooked || !looked.has(key))
            .slice(0, count),
        forget(/** @type {number} */ page, /** @type {boolean} */ all){
            const keys = [...noted()].filter(key=>pageOf(key) === page);
            for (const key of keys)
            {
                barren.delete(key);
                all && unqueue(key);
            }
            return keys.length;
        },
        pages: ()=>[...new Set([...noted()].map(pageOf))].sort((a, b)=>a - b) };
}

test('candidates are as Maps of them would be, over seeded steps', async t=>{
    const run = await createMemory({ memory: { hot: 16 << 20 } });
    t.after(()=>run.close());
    const free = run.pages.free();
    for (const seed of [1, 2, 3, 4, 5, 6])
    {
        const next = random(seed);
        const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
        /** @type {Set<number>} */
        const watched = new Set();
        const those = new Candidates(seed % 2 === 0 ? run : undefined, (page, noted)=>{
            assert.equal(watched.has(page), !noted, 'told once');
            noted ? watched.add(page) : watched.delete(page);
        });
        const kept = model();
        // Pages 2,048 apart share a list, and addresses reach the top of the space.
        const bases = [0x400000, 0xc00000, 0x401000, 0xfffff000, 0x7ff80000];
        for (let step = 0; step < 6000; step++)
        {
            const eip = bases[pick(5)] + pick(seed < 3 ? 40 : 900);
            const top = pick(8);
            const key = eip * 16 + top;
            const does = pick(24);
            if (does < 8)
            {
                const bucket = bucketOf(pick(2 ** pick(11)));
                those.enqueue(eip, top, bucket);
                kept.enqueue(key, bucket);
            }
            else if (does < 11)
            {
                those.unqueue(eip, top);
                kept.unqueue(key);
            }
            else if (does < 13)
            {
                const why = `reason ${pick(3)}`;
                those.setBarren(eip, top, why);
                kept.barren.set(key, why);
            }
            else if (does < 15)
            {
                those.fly(eip, top, those.from + step);
                kept.unqueue(key);
                kept.flying.add(key);
                assert.ok(Math.abs(those.flyingSince(eip, top) - those.from - step) < 1,
                    'to the millisecond');
            }
            else if (does < 17)
            {
                those.land(eip, top);
                kept.flying.delete(key);
            }
            else if (does < 18)
            {
                those.evict();
                kept.evict();
            }
            else if (does < 19 && pick(8) === 0)
            {
                const all = pick(3) > 0;
                assert.equal(those.forget(eip >>> 12, all), kept.forget(eip >>> 12, all));
            }
            else if (does >= 22 || does >= 20 && (kept.covers.get(key) ?? 0) === 0)
            {
                const covered = kept.covers.get(key) ?? 0;
                assert.equal(those.uncover(eip, top), covered <= 1);
                covered <= 1 ? kept.covers.delete(key) : kept.covers.set(key, covered - 1);
            }
            if (does % 5 === 0)
            {
                those.looked(eip, top);
                kept.heat.has(key) && kept.looked.add(key);
            }
            assert.equal(those.unlooked, kept.heat.size - kept.looked.size);
            if (does >= 20)
            {
                those.cover(eip, top);
                kept.covers.set(key, (kept.covers.get(key) ?? 0) + 1);
            }
            assert.equal(those.coversOf(eip, top), kept.covers.get(key) ?? 0);
            assert.equal(those.covered, kept.covers.size);
            assert.equal(those.heatOf(eip, top), kept.heat.get(key) ?? -1);
            assert.equal(those.barrenWhy(eip, top), kept.barren.get(key) ?? null);
            assert.equal(those.flying(eip, top), kept.flying.has(key));
            assert.deepEqual([those.queued, those.barren], [kept.heat.size, kept.barren.size]);
            if (step % 50 === 0)
            {
                const count = pick(60);
                assert.deepEqual(those.hottest(count), kept.hottest(count), `step ${step}`);
                assert.deepEqual(those.hottest(count, true), kept.hottest(count, true));
                assert.deepEqual([...watched].sort((a, b)=>a - b), kept.pages());
                const from = pick(BUCKETS);
                assert.equal(those.anyFrom(from), kept.hottest(1)
                    .some(one=>(kept.heat.get(one) ?? -1) >= from));
            }
        }
        those.release();
    }
    assert.equal(run.pages.free(), free, 'given back');
});

test('a heat is of the bucket its power of two names', ()=>{
    assert.deepEqual([0, 1, 2, 3, 4, 7, 8, 127, 128, 255, 256, 1e6].map(bucketOf),
        [0, 0, 1, 1, 2, 2, 3, 6, 7, 7, 8, 8]);
});

test('a key that is asked for, taken and published makes nothing', async()=>{
    const those = new Candidates(undefined);
    for (let i = 0; i < 40; i++)
    {
        those.enqueue(0x401000 + i, 0, i % 4);
    }
    let step = 0;
    const bytes = await bytesPerCall(()=>{
        const eip = 0x500000 + (step++ & 4095);
        those.enqueue(eip, 0, 1);
        those.enqueue(eip, 0, 3);
        those.fly(eip, 0, 0);
        those.cover(eip, 0);
        those.land(eip, 0);
        those.uncover(eip, 0);
        those.setBarren(eip, 1, 'formed nothing');
        those.forget(eip >>> 12);
    });
    assert.ok(bytes < 8, `${bytes} bytes a key`);
});

test('what the store has none of is told by how it was asked, and all are forgotten at once', ()=>{
    const those = new Candidates(null);
    for (let i = 0; i < 40; i++)
    {
        those.enqueue(0x1000 + i * 16, i % 8, i % BUCKETS);
        those.cover(0x1000 + i * 16, i % 8);
        those.looked(0x1000 + i * 16, i % 8);
        i % 2 === 0 && those.notStored(0x1000 + i * 16, i % 8, i % 4 === 0);
    }
    for (let i = 0; i < 40; i++)
    {
        const was = (/** @type {boolean} */ byMap)=>those.isNotStored(0x1000 + i * 16, i % 8, byMap);
        assert.deepEqual([was(true), was(false)], [i % 4 === 0, i % 4 === 2]);
        assert.equal(those.coversOf(0x1000 + i * 16, i % 8), 1);
    }
    assert.equal(those.unlooked, 0);
    those.unqueue(0x1000, 0);
    assert.equal(those.isNotStored(0x1000, 0, true), false, 'it waits no more');
    those.relook();
    assert.equal(those.unlooked, 39);
    assert.equal(those.hottest(100, true).length, 39);
    assert.equal(those.isNotStored(0x1000 + 2 * 16, 2, false), false);
});
