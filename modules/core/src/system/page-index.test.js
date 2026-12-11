/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PageIndex } from './page-index.js';

test('a page index finds the ranges a span overlaps by the byte, each once, past 4 GiB too,'
    + ' and says which pages any range reaches', ()=>{
    for (const base of [0x10000, 0x7ff600000000])
    {
        /** @type {PageIndex<{ address: number, length: number, name: string }>} */
        const index = new PageIndex();
        const a = { address: base + 0x0ff0, length: 0x20, name: 'a' };
        const b = { address: base + 0x1800, length: 0x3000, name: 'b' };
        index.add(a);
        index.add(b);
        assert.deepEqual([index.size, index.pages], [2, 5]);
        const names = (/** @type {number} */ address, /** @type {number} */ length)=>index
            .overlapping(base + address, length).map(range=>range.name).sort().join('');
        assert.equal(names(0x1000, 0x1000), 'ab', 'a page both reach');
        assert.equal(names(0x1010, 0x100), '', 'the same page, between them');
        assert.equal(names(0x0000, 0x8000), 'ab', 'many pages, each range once');
        assert.equal(names(0x47ff, 1), 'b');
        assert.equal(names(0x4800, 1), '');
        index.remove(a);
        assert.deepEqual([index.covers(base / 4096), index.covers(base / 4096 + 1),
            index.covers(base / 4096 + 4)], [false, true, true]);
        index.remove(b);
        assert.deepEqual([index.size, index.pages, names(0, 0x8000)], [0, 0, '']);
    }
});
