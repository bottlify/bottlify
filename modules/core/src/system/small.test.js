/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SmallMap, SmallSet } from './small.js';

/** A seeded generator. @param {number} seed */
const random = seed=>{
    let s = seed >>> 0;
    return (/** @type {number} */ n)=>{
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        return (s >>> 8) % n;
    };
};

test('a small map and a small set answer what a Map and a Set do', ()=>{
    for (let seed = 1; seed <= 20; seed++)
    {
        const next = random(seed);
        const [map, plainMap] = [new SmallMap(), new Map()];
        const [set, plainSet] = [new SmallSet(), new Set()];
        for (let step = 0; step < 400; step++)
        {
            const key = [0, 1, 'a', '', 'b', undefined, null, plainMap][next(8)];
            const act = next(20);
            if (act === 0)
            {
                [map, plainMap, set, plainSet].forEach(one=>one.clear());
            }
            else if (act < 10)
            {
                assert.equal(map.set(key, step), map);
                plainMap.set(key, step);
                assert.equal(set.add(key), set);
                plainSet.add(key);
            }
            else
            {
                assert.equal(map.delete(key), plainMap.delete(key));
                assert.equal(set.delete(key), plainSet.delete(key));
            }
            assert.equal(map.has(key), plainMap.has(key));
            assert.equal(map.get(key), plainMap.get(key));
            assert.equal(set.has(key), plainSet.has(key));
            assert.deepEqual([map.size, set.size], [plainMap.size, plainSet.size]);
            assert.deepEqual([...map], [...plainMap]);
            assert.deepEqual([...map.keys()], [...plainMap.keys()]);
            assert.deepEqual([...map.values()], [...plainMap.values()]);
            assert.deepEqual([...set], [...plainSet]);
            const [each, plainEach] = [map, plainMap].map(one=>{
                /** @type {any[]} */
                const met = [];
                one.forEach((value, at)=>met.push([value, at]));
                return met;
            });
            assert.deepEqual(each, plainEach);
        }
    }
});

test('what a walk deletes behind and before itself does not disturb it', ()=>{
    const [map, set] = [new SmallMap(), new SmallSet()];
    ['a', 'b', 'c'].forEach((key, index)=>{
        map.set(key, index);
        set.add(key);
    });
    const met = [];
    for (const [key] of map)
    {
        map.delete(key);
        met.push(key);
    }
    for (const key of set)
    {
        set.clear();
        met.push(key);
    }
    assert.deepEqual(met, ['a', 'b', 'c', 'a', 'b', 'c']);
    assert.deepEqual([map.size, set.size], [0, 0]);
});

test('the last one deleted and the next set are told apart, and a walk ends with what it began',
    ()=>{
        const map = new SmallMap();
        map.set('a', 1);
        const walked = [];
        for (const [key, value] of map)
        {
            walked.push([key, value]);
            map.delete('a');
            map.set('b', 2);
        }
        assert.deepEqual(walked, [['a', 1]]);
        assert.deepEqual([...map], [['b', 2]]);
        assert.deepEqual([map.delete('b'), map.size, map.has('b'), map.has(undefined)],
            [true, 0, false, false]);
        map.set('c', 3).set('d', 4);
        assert.deepEqual([...map], [['c', 3], ['d', 4]]);
        const other = new SmallMap();
        assert.equal(other.size, 0, 'the empty list is every map\'s');
    });
