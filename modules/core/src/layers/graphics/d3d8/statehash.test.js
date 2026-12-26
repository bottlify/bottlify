/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { HashedStates } from './statehash.js';

/** @param {HashedStates} states */
const hashOf = states=>{
    const words = new Int32Array(2);
    states.hashInto(words, 0);
    return [...words];
};

test('the hash names the contents, whatever order they were set in', ()=>{
    const a = new HashedStates();
    const b = new HashedStates();
    a.set(7, 1).set(8, 2).set(9, 3);
    b.set(9, 3).set(7, 1).set(8, 2);
    assert.deepEqual(hashOf(a), hashOf(b));
    b.set(8, 4);
    assert.notDeepEqual(hashOf(a), hashOf(b), 'a value changed is a different state');
    b.set(8, 2);
    assert.deepEqual(hashOf(a), hashOf(b), 'and set back, the same one');
});

test('a pair taken away or present at zero is a different state from none', ()=>{
    const states = new HashedStates();
    const empty = hashOf(states);
    states.set(5, 0);
    assert.notDeepEqual(hashOf(states), empty);
    states.delete(5);
    assert.deepEqual(hashOf(states), empty);
    states.set(1, 2).set(3, 4);
    states.clear();
    assert.deepEqual(hashOf(states), [0, 0]);
});

test('every pair of a device\'s worth of states moves the hash', ()=>{
    // Two pairs that hash alike would name two states as one draw's.
    const seen = new Set();
    const states = new HashedStates();
    for (let key = 0; key < 256; key++)
    {
        for (const value of [0, 1, 2, 0xffffffff, 0x3f800000])
        {
            states.set(key, value);
            seen.add(hashOf(states).join(':'));
        }
    }
    assert.equal(seen.size, 256 * 5);
});

test('the count of changes moves with each write that changes a state, and with no other', ()=>{
    const states = new HashedStates();
    /** @type {[() => unknown, number][]} */
    const writes = [[()=>states.set(1, 5), 1], [()=>states.set(1, 5), 0], [()=>states.set(1, 6), 1],
        [()=>states.set(1, 5), 1], [()=>states.delete(2), 0], [()=>states.delete(1), 1],
        [()=>states.clear(), 1]];
    writes.forEach(([write, moves], index)=>{
        const before = states.changes;
        write();
        assert.equal(states.changes - before, moves, `write ${index}`);
    });
});

test('the hash is the same whenever it was first read: before any write, amid them or after', ()=>{
    let state = 9;
    const below = (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * n);
    };
    for (let round = 0; round < 50; round++)
    {
        const [before, amid, after] = [new HashedStates(), new HashedStates(), new HashedStates()];
        hashOf(before);
        const at = below(200);
        for (let step = 0; step < 200; step++)
        {
            const [key, value, how] = [below(12), below(2 ** 32), below(40)];
            for (const states of [before, amid, after])
            {
                how === 0 ? states.clear() : how < 5 ? states.delete(key) : states.set(key, value);
            }
            step === at && hashOf(amid);
        }
        assert.deepEqual(hashOf(amid), hashOf(before));
        assert.deepEqual(hashOf(after), hashOf(before));
        assert.deepEqual([...after], [...before]);
    }
});

test('the hash read again makes nothing: a draw reads it of nine maps', async()=>{
    const states = new HashedStates();
    states.set(7, 1).set(8, 2);
    const words = new Int32Array(2);
    let sum = 0;
    const made = await bytesPerCall(()=>{
        for (let time = 0; time < 100; time++)
        {
            states.hashInto(words, 0);
            sum ^= words[0];
        }
    }, { calls: 2000 });
    assert.ok(Number.isInteger(sum));
    assert.ok(made < 100, `${made} bytes by 100 reads`);
});
