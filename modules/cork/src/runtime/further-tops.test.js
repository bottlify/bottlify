/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A function called now and then with a value on the x87 stack (`arrivalsAt` in runtime.js):
 * its second form is made of the function, not of each of its blocks.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';

const MAIN = 0x1000;
const F = 0x4000;
const OUT = 0x9000;
const BLOCKS = 10;
/** One turn in so many calls F a second time, at the other top. */
const EVERY = 64;

/** @param {number} value */
const le32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24];
/** @param {number} at */
const callF = at=>[0xe8, ...le32(F - (at + 5))];

test('a further x87 top gets the function whole, once it is met often', async()=>{
    // F: fld1; ten times: test ebx, bit; jz +2; fadd st0, st0; then fstp [OUT]; ret
    const f = [0xd9, 0xe8, ...Array.from({ length: BLOCKS }, (_, bit)=>
        [0xf7, 0xc3, ...le32(1 << bit), 0x74, 0x02, 0xd8, 0xc0]).flat(),
    0xd9, 0x1d, ...le32(OUT), 0xc3];
    // MAIN: mov ecx, -1; L: inc ebx; call F; test ebx, EVERY - 1; jnz N; fld1; call F;
    // fstp st0; N: dec ecx; jnz L; hlt
    const main = [0xb9, ...le32(-1), 0x43, ...callF(MAIN + 6), 0xf7, 0xc3, ...le32(EVERY - 1),
        0x75, 0x09, 0xd9, 0xe8, ...callF(MAIN + 21), 0xdd, 0xd8, 0x49, 0x75, 0xe6, 0xf4];
    const m = await createMachine({ ramSize: 4 << 20,
        config: { hashSlots: 1 << 14, worker: false, leafCalls: false } });
    try
    {
        m.load(MAIN, main);
        m.load(F, f);
        m.setReg('esp', 0x80000);
        m.setReg('eip', MAIN);
        const few = await m.run({ maxInstructions: 40_000 });
        assert.equal(few.reason, 'limit');
        assert.equal(m.runtime.entryOf(F, 7), -1, 'met some twenty times');
        assert.ok(m.runtime.entryOf(F, 0) >= 0);
        await m.run({ maxInstructions: 1_000_000 });
        assert.ok(m.runtime.entryOf(F, 7) >= 0, 'met hundreds of times');
        const { regions } = /** @type {any} */ (m.diagnostics());
        assert.ok(regions <= 5, `${regions} regions`);
    }
    finally
    {
        m.dispose();
    }
});
