/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Long mode's branches by the Rust: seeded programs of them over every layout, option set and host,
 * each region taken by it and the batch's answer the JavaScript's, byte for byte.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { batchesOf, compareEmitters } from '../../../tools/lib/two-emitters.mjs';
import { emitBatch } from './runtime/emit-built.js';
import { wordsOf } from './testing/branching-program.js';
import { emitBatch as byRust, left, taken } from './testing/emit-rust.other.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

const BASE = 0x401000;

before(placeTestWorkspace);

/**
 * Blocks of `nop`s that branch among themselves by any condition, jump inside and out, or halt.
 * @param {number} seed
 */
function branches(seed){
    const next = wordsOf(seed);
    const count = 1 + next() % 12;
    /** @type {number[]} */
    const code = [];
    /** @type {number[]} */
    const starts = [];
    /** @type {[number, number][]} */
    const jumps = [];
    for (let i = 0; i < count; i++)
    {
        starts.push(code.length);
        code.push(...new Array(next() % 6).fill(0x90));
        const how = next() % 10;
        if (how === 9)
        {
            code.push(0xf4);
            continue;
        }
        code.push(...how < 7 ? [0x0f, 0x80 + next() % 16] : [0xe9], 0, 0, 0, 0);
        jumps.push([code.length, next() % (count + 1)]);
    }
    code.push(0x90, 0xf4);
    const bytes = Uint8Array.from(code);
    for (const [end, to] of jumps)
    {
        // One past the last block is out of the region.
        new DataView(bytes.buffer).setInt32(end - 4, (starts[to] ?? 0x8000) - end, true);
    }
    return { name: `branches${seed}`, code: bytes, at: BASE, entry: BASE };
}

/** The reasons the Rust left regions for since `had`, but the two it has no code for whatever the
 * region. @param {[string, number][]} had */
function leftSince(had){
    const earlier = new Map(had);
    return [...left()].filter(([why, times])=>times > (earlier.get(why) ?? 0)
        && why !== 'blockProfile' && why !== 'long mode: a memory64').map(([why])=>why);
}

test('seeded programs that only branch, over the layouts: every one taken, the same', t=>{
    const had = [...left()];
    const programs = Array.from({ length: 400 }, (_, seed)=>branches(seed + 1));
    const { regions, taken: own, differ, differences } = compareEmitters(emitBatch, byRust,
        batchesOf(64, { programs }), { took: taken });
    t.diagnostic(`${own} of ${regions} regions`);
    assert.equal(differ, 0, differences.join('\n'));
    assert.deepEqual(leftSince(had), []);
    assert.ok(own > regions / 2, `${own} of ${regions}`);
});
