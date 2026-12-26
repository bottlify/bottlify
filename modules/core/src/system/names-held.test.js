/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { NamesHeld } from './names-held.js';

test('names held and let go of are as a map has them, thousands idle or none', ()=>{
    const names = new NamesHeld();
    /** @type {Map<string, number>} */
    const map = new Map();
    let seed = 11;
    const next = (/** @type {number} */ below)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % below;
    };
    for (let step = 0; step < 40_000; step++)
    {
        const name = `n${next(step < 20_000 ? 50 : 5000)}`;
        if (next(2))
        {
            names.set(name, step);
            map.set(name, step);
        }
        else
        {
            assert.equal(names.delete(name), map.delete(name));
        }
        assert.equal(names.size, map.size);
        assert.equal(names.get(name), map.get(name) ?? null);
    }
    /** @type {number[]} */
    const held = [];
    names.forEach(value=>held.push(value));
    assert.deepEqual(held.sort(), [...map.values()].sort());
    assert.ok(names.places.size <= map.size + 1024, 'the idle are bounded');
    names.clear();
    assert.equal(names.size, 0);
    assert.equal(names.get('n1'), null);
});

test('a name held again and again makes nothing', async()=>{
    const names = new NamesHeld();
    const value = {};
    const made = await bytesPerCall(()=>{
        names.set('room/1', value);
        names.delete('room/1');
    });
    assert.ok(made < 1, `${made} bytes a time`);
});
