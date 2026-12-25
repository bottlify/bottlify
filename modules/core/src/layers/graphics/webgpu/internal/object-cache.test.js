/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectCache, generationOf } from './object-cache.js';
import { Cuts } from './scope.js';

/** @param {number} seed @returns {(below: number) => number} */
const seeded = seed=>below=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * below);
};

test('one limit in bytes: a dearer kind keeps fewer', ()=>{
    assert.equal(generationOf('bind group'), 4096);
    assert.equal(generationOf('pipeline'), 320);
    assert.ok(generationOf('sampler') > generationOf('layout'));
    assert.throws(()=>generationOf(/** @type {any} */ ('teapot')), /teapot/);
});

/** Frames cut, submitted and presented as they are asked for. */
const frames = ()=>{
    const cuts = new Cuts(null);
    return { cuts, end: ()=>cuts.submitted(cuts.mark(), true) };
};

test('what every frame asks for is built once, however many generations of it there are', ()=>{
    for (const wanted of [10, 21, 30, 100])
    {
        const { cuts, end } = frames();
        const cache = new ObjectCache('pipeline', { generation: 10, frames: cuts });
        const built = Array.from({ length: 8 }, ()=>{
            const before = cache.made;
            for (let key = 0; key < wanted; key++)
            {
                cache.get(key) ?? cache.set(key, key);
            }
            end();
            return cache.made - before;
        });
        assert.deepEqual(built, [wanted, 0, 0, 0, 0, 0, 0, 0], `${wanted} a frame`);
    }
});

test('a working set replaced by another goes within two turns', ()=>{
    const { cuts, end } = frames();
    /** @type {number[]} */
    const gone = [];
    const cache = new ObjectCache('pipeline', { generation: 10, frames: cuts,
        letGo: (/** @type {number} */ value)=>gone.push(value) });
    /** @param {number} from @param {number} count */
    const frame = (from, count)=>{
        for (let key = from; key < from + count; key++)
        {
            cache.get(key) ?? cache.set(key, key);
        }
        end();
    };
    frame(0, 40);
    frame(0, 40);
    const before = cache.turns;
    for (let from = 1000; cache.turns < before + 2; from += 5)
    {
        frame(from, 5);
    }
    assert.deepEqual(gone.filter(key=>key < 40).length, 40);
});

test('seeded: nothing the last whole frame asked for goes, however frames are recorded ahead,'
    + ' and what none asks for does', ()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        const next = seeded(seed * 7919);
        const generation = 1 + next(8);
        const cuts = new Cuts(null);
        cuts.submitted(cuts.mark(), true);
        /** @type {Set<number>} */
        const gone = new Set();
        const cache = new ObjectCache('pipeline', { generation, frames: cuts,
            letGo: (/** @type {number} */ value)=>{
                assert.ok(!gone.has(value), 'let go of once');
                gone.add(value);
            } });
        /** The cuts recorded and not submitted: a present, or a flush in the middle of a frame.
         * @type {{ cut: number, shown: boolean }[]} */
        const queued = [];
        /** What this frame and the whole one before it asked for. @type {[Set<number>, Set<number>]} */
        let asked = [new Set(), new Set()];
        let made = 0;
        for (let step = 0; step < 1500; step++)
        {
            const choice = next(20);
            if (choice === 0)
            {
                queued.push({ cut: cuts.mark(), shown: false });
            }
            else if (choice === 1)
            {
                queued.push({ cut: cuts.mark(), shown: true });
                asked = [new Set(), asked[0]];
            }
            else if (choice < 4 && queued.length > 0)
            {
                const { cut, shown } = /** @type {typeof queued[number]} */ (queued.shift());
                cuts.submitted(cut, shown);
            }
            else
            {
                const key = next(30) + (step >> 6) * 10;
                const value = cache.get(key) ?? cache.set(key, ++made);
                assert.ok(!gone.has(value));
                asked[0].add(value);
            }
            asked.forEach(set=>set.forEach(value=>assert.ok(!gone.has(value), `seed ${seed}`)));
        }
        assert.ok(gone.size > 0, 'and what no recent frame asked for went');
        const { made: counted, letGo, held } = cache.stats();
        assert.deepEqual([counted, letGo], [made, made - held]);
        cache.clear();
        assert.equal(gone.size, made, 'all of them at the end');
    }
});

test('a program that never presents turns by its submits, and one that does by its presents', ()=>{
    for (const presents of [false, true])
    {
        const cuts = new Cuts(null);
        const cache = new ObjectCache('pipeline', { generation: 1, frames: cuts });
        if (presents)
        {
            cuts.submitted(cuts.mark(), true);
        }
        for (let key = 0; key < 20; key++)
        {
            cache.set(key, key);
            cuts.submitted(cuts.mark(), false);
        }
        assert.equal(cache.turns > 5, !presents);
    }
});

test('a pipeline kept and refused before a frame asks for it is no error of nobody\'s', async()=>{
    /** @type {unknown[]} */
    const unheard = [];
    const hear = (/** @type {unknown} */ why)=>unheard.push(why);
    process.on('unhandledRejection', hear);
    try
    {
        const cache = new ObjectCache('pipeline');
        cache.set('key', Promise.reject(new Error('lost')));
        await new Promise(resolve=>setTimeout(resolve, 10));
        assert.deepEqual(unheard, []);
        await assert.rejects(cache.get('key'), /lost/);
    }
    finally
    {
        process.off('unhandledRejection', hear);
    }
});
