/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region is formed of code that ran (`first-form.js`): a branch target
 * and a callee the interpreters never jumped to are ways out, not translated, and no
 * callee nobody called is batched with its caller.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';
import { formRegion } from '../region.js';
import { formedWith } from '../region-told.js';

const MAIN = 0x1000;
const F = 0x3000;
const RARE = F + 10;
const H = 0x3800;
const G = 0x3900;
const STACK = 0xf0000;

/** @param {number} value */
const le32 = value=>[value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24];
/** `call target` placed at `at`. @param {number} at @param {number} target */
const call = (at, target)=>[0xe8, ...le32(target - (at + 5))];

// MAIN: mov ecx, 200; L: xor eax, eax; call F; dec ecx; jnz L; inc eax; call F; hlt
const MAIN_CODE = [0xb9, ...le32(200), 0x31, 0xc0, ...call(MAIN + 7, F), 0x49, 0x75, 0xf6,
    0x40, ...call(MAIN + 16, F), 0xf4];
// F: test eax, eax; jnz RARE; call H; ret / RARE: call G; ret
const F_CODE = [0x85, 0xc0, 0x75, 0x06, ...call(F + 4, H), 0xc3, ...call(RARE, G), 0xc3];
// H: inc ebx; ret / G: add ebx, 100; ret
const H_CODE = [0x43, 0xc3];
const G_CODE = [0x83, 0xc3, 0x64, 0xc3];

/** @param {Record<string, unknown>} config */
async function run(config){
    const m = await createMachine({ ramSize: 4 << 20, config: { hashSlots: 1 << 12, ...config } });
    try
    {
        m.load(MAIN, MAIN_CODE);
        m.load(F, F_CODE);
        m.load(H, H_CODE);
        m.load(G, G_CODE);
        m.setReg('esp', STACK);
        m.setReg('eip', MAIN);
        const stop = await m.run({ maxInstructions: 100_000 });
        return { stop: stop.reason, ebx: m.reg('ebx'),
            stops: /** @type {any} */ (m.runtime.diagnostics()).unrunStops, g: m.runtime.entryOf(G, 0) >= 0,
            f: m.runtime.entryOf(F, 0) >= 0 };
    }
    finally
    {
        m.dispose();
    }
}

test('a branch target and a callee that never ran are neither formed in nor batched', async()=>{
    const formed = await run({});
    const interpreted = await run({ translate: false });
    assert.equal(formed.stop, 'halt');
    assert.equal(formed.ebx, interpreted.ebx);
    assert.equal(formed.ebx, 300);
    assert.ok(formed.f, 'the hot function is translated');
    assert.equal(formed.stops, 2, 'its branch that never ran is a way out, and G where it is'
        + ' formed into its caller');
    assert.equal(formed.g, false, 'the callee only that branch calls is not batched');
});

test('the stops of code that never ran re-form the same region from its record', ()=>{
    const bytes = new Uint8Array(0x4000);
    bytes.set(F_CODE, F);
    bytes.set(H_CODE, H);
    bytes.set(G_CODE, G);
    const read = (/** @type {number} */ address)=>bytes[address];
    const whole = formRegion(read, F);
    assert.ok(whole.entries.includes(RARE) && whole.entries.includes(G));
    const ran = new Set([F, H, F + 9]);
    const region = formRegion(read, F, { ran: at=>ran.has(at) });
    assert.deepEqual(region.stops, [RARE]);
    assert.ok(!region.entries.includes(RARE) && !region.entries.includes(G));
    assert.ok(region.entries.includes(H), 'the callee that ran is formed in');
    assert.equal(formRegion(read, F, formedWith({ stops: region.stops })).hash, region.hash);
});
