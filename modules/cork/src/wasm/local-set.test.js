/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalSet, localSet } from './local-set.js';
import { closeTables, openTables } from '../emit/workspace.js';

// A set's words are rows of a translation's workspace.
test.beforeEach(openTables);
test.afterEach(closeTables);

/** A seeded xorshift, so a failing sequence is the same again. @param {number} seed */
const random = seed=>{
    let x = seed >>> 0 || 1;
    return (/** @type {number} */ below)=>{
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        return (x >>> 0) % below;
    };
};

test('a set of locals answers as a Set of the same numbers, seeded operations', ()=>{
    for (let seed = 1; seed <= 200; seed++)
    {
        const next = random(seed);
        // Past the first two words too: a region's xmm and x87 locals run past 64.
        const span = [8, 40, 70, 300][seed % 4];
        const sets = Array.from({ length: 4 }, ()=>({ bits: new LocalSet(), plain: new Set() }));
        for (let step = 0; step < 60; step++)
        {
            const one = sets[next(4)];
            const other = sets[next(4)];
            const kill = sets[next(4)];
            const op = next(6);
            if (op <= 1)
            {
                const local = next(span);
                one.bits.add(local);
                one.plain.add(local);
            }
            else if (op === 2)
            {
                const before = one.plain.size;
                for (const local of [...other.plain])
                {
                    one.plain.add(local);
                }
                assert.equal(one.bits.addAll(other.bits), one.plain.size !== before);
            }
            else if (op === 3)
            {
                const before = one.plain.size;
                for (const local of [...other.plain])
                {
                    if (!kill.plain.has(local))
                    {
                        one.plain.add(local);
                    }
                }
                assert.equal(one.bits.addAllBut(other.bits, kill.bits), one.plain.size !== before);
            }
            else if (op === 4)
            {
                one.bits.retainAll(other.bits);
                one.plain = new Set([...one.plain].filter(local=>other.plain.has(local)));
            }
            else
            {
                const copy = one.bits.copy();
                copy.add(span);
                assert.equal(one.bits.has(span), one.plain.has(span), 'a copy is its own');
            }
            for (const { bits, plain } of sets)
            {
                assert.deepEqual([...bits], [...plain].sort((a, b)=>a - b), `seed ${seed}`);
                const local = next(span + 40);
                assert.equal(bits.has(local), plain.has(local));
            }
        }
    }
});

test('a set given its locals holds them, and none killed stays out', ()=>{
    const set = new LocalSet([3, 64, 99]);
    assert.deepEqual([...set], [3, 64, 99]);
    const into = new LocalSet([1]);
    assert.equal(into.addAllBut(set, new LocalSet([64])), true);
    assert.deepEqual([...into], [1, 3, 99]);
    assert.equal(into.addAllBut(set, new LocalSet([64])), false);
    assert.equal(into.addAllBut(set, undefined), true);
    assert.deepEqual([...into], [1, 3, 64, 99]);
});

test('two sets joined into each other again and again grow to the larger, not without end', ()=>{
    // Four words and five, as a block's writes and the next block's on a loop: each join
    // doubled the set it grew (to 8, 10, 16, 20, ... 65536 words in a region of 312 blocks).
    const a = new LocalSet([0], 4);
    const b = new LocalSet([129], 5);
    for (let turn = 0; turn < 32; turn++)
    {
        a.addAll(b);
        b.addAll(a);
    }
    assert.equal(a.words, 5);
    assert.equal(b.words, 5);
    assert.ok(a.has(129) && b.has(0));
});

test('a set handed out again is empty, and those of one translation stay apart', ()=>{
    const next = random(0x5e7);
    for (let translation = 0; translation < 12; translation++)
    {
        // The hooks' own scope closed, so each turn is a translation of its own.
        closeTables();
        openTables();
        const made = Array.from({ length: 300 }, ()=>{
            const set = localSet(1 + next(3));
            assert.deepEqual([...set], []);
            const local = next(400);
            set.add(local);
            return { set, local };
        });
        assert.equal(new Set(made.map(({ set })=>set)).size, made.length);
        for (const { set, local } of made)
        {
            assert.deepEqual([...set], [local]);
            assert.deepEqual([...set.copy()], [local]);
        }
    }
});
