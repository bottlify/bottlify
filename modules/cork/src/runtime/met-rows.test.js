/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { random } from '../testing/seeded-pieces.js';
import { COUNT, MetRows } from './met-rows.js';

/** Every key with what it has counted. @param {MetRows} table @param {number} counts */
function heldIn(table, counts){
    /** @type {Map<string, number[]>} */
    const held = new Map();
    table.each((eip, top, at)=>held.set(`${eip} ${top}`,
        Array.from({ length: counts }, (_, i)=>table.get(at, COUNT + i))));
    return held;
}

test('with room for every key the table answers as a Map a count does', ()=>{
    const next = random(21);
    const table = new MetRows(null, { rows: 4096, words: 8, counts: 3, fades: true });
    const maps = [0, 1, 2].map(()=>/** @type {Map<string, number>} */ (new Map()));
    const addresses = Array.from({ length: 60 }, ()=>Math.floor(next() * 2 ** 32));
    for (let i = 0; i < 20000; i++)
    {
        const eip = addresses[Math.floor(next() * addresses.length)];
        const top = Math.floor(next() * 8);
        const which = Math.floor(next() * 3);
        const key = `${eip} ${top}`;
        const map = maps[which];
        if (next() < 0.1)
        {
            table.forget(eip, top, COUNT + which);
            map.delete(key);
        }
        else
        {
            map.set(key, (map.get(key) ?? 0) + 1);
            assert.equal(table.add(eip, top, COUNT + which), map.get(key));
        }
        assert.equal(table.countOf(eip, top, COUNT + which), map.get(key) ?? 0);
        assert.equal(table.size, new Set(maps.flatMap(one=>[...one.keys()])).size);
    }
    assert.equal(table.given, 0, 'a place was given up: the keys had no room');
    table.clear();
    assert.equal(table.size, 0);
    assert.equal(table.countOf(addresses[0], 0), 0);
});

test('past its room a key met less gives up its place, never one met more', ()=>{
    const next = random(22);
    const table = new MetRows(null, { rows: 64, words: 4 });
    /** What each key was counted since it last had a row. */
    const counted = new Map();
    let given = 0;
    for (let i = 0; i < 20000; i++)
    {
        const eip = Math.floor(next() ** 3 * 600);
        const before = heldIn(table, 1);
        const count = table.add(eip, 0);
        const after = heldIn(table, 1);
        assert.ok(table.size <= 64 && after.size === table.size);
        const gone = [...before.keys()].filter(key=>!after.has(key));
        const known = before.has(`${eip} 0`);
        assert.ok(gone.length <= (known ? 0 : 1), 'more than one place given up');
        for (const key of gone)
        {
            given++;
            // Those left of its group: the ones the new key's place was looked for among.
            const group = Math.floor(table.find(eip, 0) / 32);
            table.each((_eip, _top, at)=>{
                if (Math.floor(at / 32) === group && _eip !== eip)
                {
                    assert.ok(table.get(at, COUNT) >= /** @type {number[]} */ (
                        before.get(key))[0], 'one met less stayed');
                }
            });
        }
        counted.set(eip, known ? counted.get(eip) + 1 : 1);
        assert.equal(count, counted.get(eip));
    }
    assert.ok(given > 1000);
});

test('a key met often once goes in time where counts fade, and stays where they do not', ()=>{
    for (const fades of [true, false])
    {
        const table = new MetRows(null, { rows: 64, words: 4, fades });
        for (let i = 0; i < 40; i++)
        {
            table.add(0x401000, 3);
        }
        for (let i = 0; i < 64 * 12; i++)
        {
            table.add(0x500000 + i * 16, 0);
        }
        assert.equal(table.countOf(0x401000, 3), fades ? 0 : 40);
    }
});

test('an address met makes nothing, whether it has a row, takes one or gives one up', async()=>{
    const table = new MetRows(null, { rows: 64, words: 4, fades: true });
    let i = 0;
    const made = await bytesPerCall(()=>{
        table.add(0x401000, 1);
        table.add(0x402000 + (i++ & 1023) * 16, 0);
        table.forget(0x401000, 1);
    });
    assert.ok(made < 8, `${made} bytes a call`);
});
