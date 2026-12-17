/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStackPool } from './stacks.js';

const GRANULE = 0x10000;

/** The memory layer as the pool uses it: what it zeroes, and what it registers. */
function fakeMemory(){
    /** @type {[number, number][]} */
    const filled = [];
    return {
        filled,
        RegionKind: { STACK: 'stack' },
        Access: { READ_WRITE: 'rw' },
        register: ()=>{},
        unregister: ()=>{},
        release: ()=>{},
        charge: ()=>true,
        /** @param {number} address @param {number} value @param {number} length */
        fillBytes: (address, value, length)=>{
            filled.push([address, length]);
        },
    };
}

test('a stack is taken as it lies, zeroed by nobody: its frames are given zeroed, and one'
    + ' let go of is taken again as its thread left it', ()=>{
    const memory = fakeMemory();
    const base = 0x08000000;
    const pool = createStackPool({ memory, base, size: GRANULE, limit: base + 16 * GRANULE });
    const first = pool.allocate({}, ()=>false);
    const second = pool.allocate({}, ()=>false);
    assert.equal(first?.base, base);
    assert.equal(second?.base, base + GRANULE);
    assert.ok(first && second);
    // The first one's thread gone, the second's not.
    first.owner = 'gone';
    second.owner = 'running';
    const third = pool.allocate({}, owner=>owner === 'gone');
    assert.equal(third?.base, base, 'a stack let go of, taken again');
    assert.deepEqual(memory.filled, [], 'nothing zeroed');
});

test('a stack the pool has no room for is taken from its lender and given back once let go', ()=>{
    const base = 0x08000000;
    const pool = createStackPool({ memory: fakeMemory(), base, size: GRANULE,
        limit: base + 2 * GRANULE });
    assert.equal(pool.allocate({}, ()=>false)?.base, base);
    assert.equal(pool.allocate({}, ()=>false)?.base, base + GRANULE);
    assert.equal(pool.allocate({}, ()=>false), null, 'full, and no lender: no stack');
    /** @type {number[]} */
    const given = [];
    pool.lend({ take: bytes=>(bytes === GRANULE ? 0x20000000 : 0), give: at=>given.push(at) });
    const lent = pool.allocate({}, ()=>false);
    assert.equal(lent?.base, 0x20000000, 'the lender\'s, at the size the pool would have given');
    assert.equal(pool.diagnostics().stacksLent, 1);
    if (lent)
    {
        lent.owner = { gone: true };
    }
    pool.allocate({}, owner=>owner?.gone === true);
    assert.deepEqual(given, [0x20000000], 'given back once its thread let it go');
});
