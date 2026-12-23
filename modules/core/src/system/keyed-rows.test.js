/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { KeyedRows } from './keyed-rows.js';

/** A run whose places are counted and can be refused. @param {import('node:test').TestContext} t */
async function counted(t){
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const state = { refuse: false, held: new Set() };
    return { state, run: /** @type {any} */ ({
        memory: run.memory,
        place(/** @type {number} */ size){
            if (state.refuse)
            {
                throw new RangeError('no room');
            }
            const at = run.place(size);
            state.held.add(at);
            return at;
        },
        give(/** @type {number} */ at){
            assert.ok(state.held.delete(at), 'given back once');
            run.give(at);
        },
    }) };
}

test('records are found by their number as in a Map, through growth, removal and shrinking',
    async t=>{
        const { run, state } = await counted(t);
        let seed = 0x2468ace1;
        /** @param {number} n */
        const pick = n=>{
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return Math.floor(seed * n / 2 ** 32);
        };
        // Handles in a row, a stride that a plain mask would pile up, and any DWORD.
        const keys = [()=>4 + 4 * pick(300), ()=>4096 * (1 + pick(300)), ()=>1 + pick(2 ** 32 - 1)];
        for (const key of keys)
        {
            const rows = new KeyedRows(run, ['value']);
            /** @type {Map<number, { value: number }>} */
            const map = new Map();
            let most = 0;
            // Filled, then emptied: each half leans one way.
            for (let turn = 0; turn < 4000; turn++)
            {
                const number = key();
                const known = [...map.keys()];
                if (pick(10) < (turn < 2000 ? 7 : 3))
                {
                    if (!map.has(number))
                    {
                        const object = { value: pick(2 ** 32) - 2 ** 31 };
                        rows.set(rows.add(number, object), 1, object.value);
                        map.set(number, object);
                    }
                }
                else if (known.length > 0)
                {
                    const gone = known[pick(known.length)];
                    assert.equal(rows.remove(gone), map.get(gone));
                    map.delete(gone);
                }
                most = Math.max(most, rows.rows);
                assert.equal(rows.size, map.size);
                if (turn % 50 === 0)
                {
                    for (const [one, object] of map)
                    {
                        const row = rows.find(one);
                        assert.equal(rows.objects[row], object);
                        assert.equal(rows.get(row, 1), object.value);
                    }
                    /** @type {number[]} */
                    const seen = [];
                    rows.forEach(row=>seen.push(rows.get(row, 0)));
                    assert.deepEqual(seen.sort(), [...map.keys()].sort());
                    assert.equal(rows.objects.filter(Boolean).length, map.size,
                        'no object is held past its record');
                }
                assert.equal(state.held.size, rows.rows > 0 ? 1 : 0, 'one table at a time');
            }
            assert.ok(most > 16);
            for (const one of map.keys())
            {
                rows.remove(one);
            }
            assert.equal(rows.find(4), -1);
            assert.equal(rows.find(0), -1);
            for (let turn = 0; turn < 10; turn++)
            {
                rows.add(4);
                rows.remove(4);
            }
            assert.equal(rows.rows, 16, 'what the peak took is given back');
            rows.dispose();
            rows.dispose();
            assert.equal(state.held.size, 0);
        }
    });

test('a refusal of room changes nothing, and taking less in never needs it', async t=>{
    const { run, state } = await counted(t);
    const rows = new KeyedRows(run, []);
    for (let key = 1; key <= 12; key++)
    {
        rows.add(key, key);
    }
    state.refuse = true;
    assert.throws(()=>rows.add(13, 13), /no room/);
    assert.equal(rows.size, 12);
    assert.equal(rows.find(13), -1);
    for (let key = 1; key <= 12; key++)
    {
        assert.equal(rows.objects[rows.find(key)], key);
    }
    state.refuse = false;
    for (let key = 13; key <= 60; key++)
    {
        rows.add(key, key);
    }
    state.refuse = true;
    for (let key = 2; key <= 60; key++)
    {
        assert.equal(rows.remove(key), key, 'a removal asks for none');
    }
    rows.add(2, 2);
    assert.deepEqual([rows.objects[rows.find(1)], rows.objects[rows.find(2)]], [1, 2]);
    rows.dispose();
});
