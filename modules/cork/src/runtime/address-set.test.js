/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAddressSet } from './address-set.js';
import { PAGE_WORDS } from './paged-words.js';

test('a set of addresses answers as a Set would, over its growth', ()=>{
    let seed = 11;
    const next = ()=>{
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
        return seed;
    };
    const addresses = createAddressSet(undefined);
    /** @type {Set<number>} */
    const plain = new Set();
    assert.equal(addresses.has(0x401000), false, 'an empty one takes no page to say so');
    assert.deepEqual(addresses.bytes(), { shared: 0, own: 0 });
    // The ends of the space, neighbours, and any: three times what the first page takes.
    for (const address of [0, 1, 0xffffffff, 0x80000000, 0x9e3779b1, 0x9e3779b1])
    {
        addresses.add(address);
        plain.add(address);
    }
    for (let i = 0; i < 3 * PAGE_WORDS - 8; i++)
    {
        const address = i % 2 === 0 ? 0x401000 + i * 4 : next();
        assert.equal(addresses.has(address), plain.has(address));
        addresses.add(address);
        plain.add(address);
        assert.ok(addresses.has(address));
        const other = next();
        assert.equal(addresses.has(other), plain.has(other));
    }
    assert.equal(addresses.size(), plain.size);
    assert.ok([...plain].every(address=>addresses.has(address)), 'none lost as it grew');
    assert.equal(addresses.bytes().own, 4 * PAGE_WORDS * 4, 'four pages, three quarters full');
    // An address past 32 bits is in no set, and none is kept as another.
    assert.equal(addresses.has(2 ** 32 + 0x401000), false);
    assert.equal(addresses.has(-1), false);
    assert.throws(()=>addresses.add(2 ** 32), RangeError);
    addresses.release();
    assert.equal(addresses.has(0x401000), false);
    assert.equal(addresses.has(0), false);
    assert.deepEqual(addresses.bytes(), { shared: 0, own: 0 });
});
