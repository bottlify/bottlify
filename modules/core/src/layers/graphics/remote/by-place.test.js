/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ByPlace } from './by-place.js';
import { seeded } from '../gpu-programs.fixture.js';

test('ranges are found by an address as by a look at each, by seeds, two of one list among them',
    ()=>{
        for (let seed = 1; seed <= 60; seed++)
        {
            const below = seeded(seed);
            // Some 256 MB apart, which one list holds, and past 4 GiB.
            const place = ()=>below(4) * 0x10000000 + (seed % 3 === 0 ? 2 ** 32 : 0)
                + below(5 * 0x10000);
            const length = ()=>1 + below(below(3) === 0 ? 0x30000 : 0x3000);
            const index = new ByPlace();
            /** @type {{ address: number, length: number }[]} */
            const all = [];
            for (let step = 0; step < 300; step++)
            {
                if (all.length > 0 && below(3) === 0)
                {
                    index.remove(all.splice(below(all.length), 1)[0]);
                }
                else
                {
                    const one = { address: place(), length: length() };
                    all.push(one);
                    index.add(one);
                }
                const at = place();
                const end = at + (below(8) === 0 ? 0x20000000 : length());
                const over = all.filter(one=>one.address <= at && one.address + one.length > at)
                    .map(one=>Math.min(end, one.address + one.length));
                const next = Math.min(end, ...all.map(one=>one.address).filter(from=>from > at));
                const reach = index.reach(at, end);
                assert.ok(over.length > 0 ? over.includes(reach) : reach === -next,
                    `seed ${seed}, step ${step}: ${reach}`);
                const found = index.first(at, end);
                assert.equal(found !== null, all.some(one=>one.address < end
                    && one.address + one.length > at), `seed ${seed}, step ${step}`);
                assert.ok(found === null || (all.includes(found) && found.address < end
                    && found.address + found.length > at));
            }
            assert.equal(index.size, all.length);
        }
    });

test('each that meets a range is told of, and none beside it', ()=>{
    const places = new ByPlace();
    const ranges = Array.from({ length: 40 }, (_, k)=>({ address: k * 0x9000, length: 0x8000 }));
    ranges.forEach(range=>places.add(range));
    for (const [from, to] of [[0, 1], [0x8000, 0x9000], [0x8fff, 0x9001], [0x20000, 0x90000]])
    {
        /** @type {Set<any>} */
        const told = new Set();
        places.each(from, to, one=>void told.add(one));
        assert.deepEqual([...told].sort((a, b)=>a.address - b.address),
            ranges.filter(({ address, length })=>address < to && address + length > from));
    }
});
