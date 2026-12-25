/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Forming keeps its numbers small integers (`whole.js`). A file of its own: code formed at the end
 * of the 32-bit space leaves every field after it a double's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { formRegion } from './region.js';

test('a region formed from an address out of a table of doubles is all small integers', ()=>{
    // One boxed number makes each sum it goes into another, and a field that held one is a
    // double's for good (`whole`): the engine is asked, as no value tells.
    setFlagsFromString('--allow-natives-syntax');
    const small = /** @type {(value: number) => boolean} */ (
        new Function('value', 'return %IsSmi(value)'));
    // add eax, 1; jnz back; call +0; mov eax, 1; ret
    const code = [0x83, 0xc0, 0x01, 0x75, 0xfb, 0xe8, 0x06, 0, 0, 0, 0xb8, 1, 0, 0, 0, 0xc3,
        0x90, 0xc3];
    const table = Float64Array.of(0x401000);
    const entryIn = (/** @type {number} */ at)=>table[at];
    assert.equal(small(entryIn(0)), false);
    for (const records of [true, false])
    {
        const region = formRegion(address=>code[address - 0x401000] ?? 0xcc, entryIn(0),
            { records });
        assert.ok(region.blocks.length > 2);
        assert.ok([region.entry, region.bytes].every(one=>small(one)));
        for (const { start, end, exit } of region.blocks)
        {
            assert.ok([start, end, exit.next, ...exit.targets].every(one=>small(one)),
                `the block at 0x${start.toString(16)}`);
        }
        assert.ok(region.entries?.every(one=>small(one)));
    }
});
