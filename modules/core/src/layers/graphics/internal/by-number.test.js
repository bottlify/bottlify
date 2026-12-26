/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ByNumber } from './by-number.js';

test('answers as a Map does to whatever comes and goes, near and far, walked by the number', ()=>{
    let seed = 1;
    const random = ()=>(seed = seed * 48271 % 2147483647) / 2147483647;
    const map = new Map();
    const list = new ByNumber();
    const sorted = ()=>[...map].sort(([a], [b])=>a - b);
    for (let step = 0; step < 20_000; step++)
    {
        const key = random() < 0.9 ? Math.floor(random() * 40)
            : Math.floor(random() * 4) * 1500 + (random() < 0.3 ? 0xfffffff0 : 0);
        const what = random();
        if (what < 0.5)
        {
            // Null is a value: a level to be sent whole.
            const value = random() < 0.2 ? null : step;
            map.set(key, value);
            assert.equal(list.set(key, value), list);
        }
        else if (what < 0.995)
        {
            assert.equal(list.delete(key), map.delete(key));
        }
        else
        {
            map.clear();
            list.clear();
        }
        assert.equal(list.size, map.size);
        assert.equal(list.get(key), map.get(key));
        assert.equal(list.has(key), map.has(key));
        if (step % 50 === 0)
        {
            const all = [...list].sort(([a], [b])=>a - b);
            assert.deepEqual(all, sorted());
            assert.deepEqual([...list.keys()], [...list].map(([at])=>at));
            assert.deepEqual([...list.values()], [...list].map(([, value])=>value));
            /** @type {any[]} */
            const seen = [];
            list.forEach(function(value, at, whole){
                assert.equal(this, seen);
                assert.equal(whole, list);
                seen.push([at, value]);
            }, seen);
            assert.deepEqual(seen, [...list]);
        }
    }
});

test('one taken out while it is walked is not met, and the list stays for the next', ()=>{
    const list = new ByNumber();
    [3, 5, 9].forEach(key=>list.set(key, `${key}`));
    /** @type {number[]} */
    const seen = [];
    list.forEach((_, key)=>{
        seen.push(key);
        list.delete(5);
    });
    assert.deepEqual(seen, [3, 9]);
    const { near } = list;
    list.clear();
    list.set(9, 'again');
    assert.equal(list.near, near);
    assert.deepEqual([...list], [[9, 'again']]);
});
