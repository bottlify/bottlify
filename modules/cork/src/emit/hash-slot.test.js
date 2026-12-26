/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The entry hash's formula stands three times: in JavaScript, in the code the translator
 * emits and in the interpreter's C. They are asked of the same addresses here.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Body, ModuleBuilder } from '../wasm/encoder.js';
import { ValType } from '../wasm/types.js';
import { firstSlot, stepSlot } from './hash-slot.js';
import { nextSlot, slotOf } from '../runtime/entries.js';
import { HASH_NEAR, HASH_WITHIN } from '../runtime/layout.js';
import { random } from '../testing/seeded-pieces.js';

/** The emitted formulas as functions: the first slot, and the one after `looks` more.
 * @param {number} shift */
function emitted(shift){
    const m = new ModuleBuilder();
    const layout = { hashShift: shift };
    const { i32 } = ValType;
    const first = new Body();
    firstSlot(first, 0, layout);
    const step = new Body();
    stepSlot(step, 0, 1, layout).localGet(0);
    m.exportFunction('first', m.function(m.type({ params: [i32], results: [i32] }), [], first));
    m.exportFunction('step', m.function(m.type({ params: [i32, i32], results: [i32] }), [], step));
    const bytes = /** @type {Uint8Array<ArrayBuffer>} */ (m.toBytes());
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes));
    return /** @type {Record<string, (...args: number[]) => number>} */ (exports);
}

for (const bits of [10, 16, 20])
{
    test(`translated code finds the slots the entries were put in, a hash of 2^${bits}`, ()=>{
        const shift = 32 - bits, slots = 2 ** bits, next = random(bits);
        const code = emitted(shift);
        for (let k = 0; k < 1000; k++)
        {
            const eip = Math.floor(next() * 2 ** 32);
            let slot = slotOf(eip, shift);
            assert.ok(slot >= 0 && slot < slots);
            assert.equal(code.first(eip | 0), slot);
            const block = slot & ~HASH_WITHIN;
            assert.equal(slotOf((eip & ~0x1fff) >>> 0, shift) & ~HASH_WITHIN, block);
            for (let looks = 1; looks < HASH_NEAR + 4; looks++)
            {
                const then = nextSlot(slot, looks, slots - 1);
                assert.equal(code.step(slot, looks - 1), then);
                slot = then;
            }
        }
    });
}

test('a search meets every slot of the hash', ()=>{
    const mask = 1023, met = new Set();
    for (let slot = 5, looks = 1; looks <= mask + 1 + HASH_NEAR; looks++)
    {
        met.add(slot);
        slot = nextSlot(slot, looks, mask);
    }
    assert.equal(met.size, mask + 1);
});
