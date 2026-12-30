/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { HashedStates, RENDER_STATES, StateHash } from './statehash.js';

/** A map with a hash of its own. */
const hashed = ()=>new HashedStates(new StateHash());
/** @param {StateHash} hash */
const read = hash=>{
    const words = new Int32Array(3);
    hash.into(words, 1);
    assert.equal(words[0], 0);
    return [...words.subarray(1)];
};
const hashOf = (/** @type {HashedStates} */ { hash })=>read(/** @type {StateHash} */ (hash));

test('the hash names the contents, whatever order they were set in', ()=>{
    const a = hashed();
    const b = hashed();
    a.set(7, 1).set(8, 2).set(9, 3);
    b.set(9, 3).set(7, 1).set(8, 2);
    assert.deepEqual(hashOf(a), hashOf(b));
    b.set(8, 4);
    assert.notDeepEqual(hashOf(a), hashOf(b), 'a value changed is a different state');
    b.set(8, 2);
    assert.deepEqual(hashOf(a), hashOf(b), 'and set back, the same one');
});

test('a pair taken away or present at zero is a different state from none', ()=>{
    const states = hashed();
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
    const states = hashed();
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
    const states = hashed();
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
        const [before, amid, after] = [hashed(), hashed(), hashed()];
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
    const hash = new StateHash();
    Array.from({ length: 9 }, (_, stage)=>new HashedStates(hash, stage).set(7, 1).set(8, 2));
    const words = new Int32Array(2);
    let sum = 0;
    const made = await bytesPerCall(()=>{
        for (let time = 0; time < 100; time++)
        {
            hash.into(words, 0);
            sum ^= words[0];
        }
    }, { calls: 2000 });
    assert.ok(Number.isInteger(sum));
    assert.ok(made < 100, `${made} bytes by 100 reads`);
});

test('one hash of a device\'s maps tells whose a pair is, and does not ask when a map was made', ()=>{
    /** The maps made one after another, `late` of them after the hash is read. */
    const device = (/** @type {number} */ late)=>{
        const hash = new StateHash();
        /** @type {HashedStates[]} */
        const maps = [];
        [0, 1, 257, RENDER_STATES].forEach((which, k)=>{
            k === 4 - late && read(hash);
            maps.push(new HashedStates(hash, which));
            maps[k].set(5, which);
        });
        return { hash, maps };
    };
    const early = device(0);
    const lasting = read(early.hash);
    for (const late of [1, 2, 4])
    {
        assert.deepEqual(read(device(late).hash), lasting, `${late} made after`);
    }
    // The same pair put in one map or another, or two maps' values changed over.
    const seen = new Set([lasting.join()]);
    early.maps.forEach((map, k)=>{
        map.set(9, 1);
        seen.add(read(early.hash).join());
        map.delete(9);
        assert.deepEqual(read(early.hash), lasting, `map ${k}`);
    });
    early.maps[0].set(5, 1);
    early.maps[1].set(5, 0);
    seen.add(read(early.hash).join());
    assert.equal(seen.size, 6);
    early.maps[0].clear();
    early.maps[0].set(5, 0);
    early.maps[1].set(5, 1);
    assert.deepEqual(read(early.hash), lasting);
});
