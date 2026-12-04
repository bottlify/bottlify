/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region is formed of code that ran (`unrunStops`, translated-once.js): a branch target
 * and a callee the interpreters never jumped to are ways out, not translated, and no
 * callee nobody called is batched with its caller.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';
import { formRegion, formedWith } from '../region.js';
import { unrunStops } from './translated-once.js';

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

// MAIN2: as MAIN, then 200 calls more with eax = 1, each taking RARE
const MAIN2_CODE = [0xb9, ...le32(200), 0x31, 0xc0, ...call(MAIN + 7, F), 0x49, 0x75, 0xf6,
    0xb9, ...le32(200), 0x31, 0xc0, 0x40, ...call(MAIN + 23, F), 0x49, 0x75, 0xf5, 0xf4];

/** @param {Record<string, unknown>} config @param {number[]} [main] */
async function run(config, main = MAIN_CODE){
    const m = createMachine({ ramSize: 4 << 20, config: { hashSlots: 1 << 12, ...config } });
    try
    {
        m.load(MAIN, main);
        m.load(F, F_CODE);
        m.load(H, H_CODE);
        m.load(G, G_CODE);
        m.setReg('esp', STACK);
        m.setReg('eip', MAIN);
        const stop = await m.run({ maxInstructions: 100_000 });
        return { stop: stop.reason, ebx: m.reg('ebx'),
            rare: m.runtime.entryOf(RARE, 0) >= 0, g: m.runtime.entryOf(G, 0) >= 0,
            f: m.runtime.entryOf(F, 0) >= 0,
            regrown: /** @type {any} */ (m.diagnostics()).regrown,
            exits: /** @type {any} */ (m.diagnostics()).exits.untranslated };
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
    assert.equal(formed.rare, false, 'its branch that never ran is a way out');
    assert.equal(formed.g, false, 'the callee only that branch calls is not batched');
});

test('a stop that runs hot is formed into the region that stopped there, once', async()=>{
    // As hot as the machine notes a start (`hotThreshold`, 50 jumps).
    const formed = await run({ regrowHeat: 2 }, MAIN2_CODE);
    const interpreted = await run({ translate: false }, MAIN2_CODE);
    assert.equal((await run({ regrowHeat: 1e9 }, MAIN2_CODE)).regrown, 0, 'never as hot');
    assert.equal(formed.stop, 'halt');
    assert.equal(formed.ebx, interpreted.ebx);
    assert.equal(formed.ebx, 200 + 200 * 100);
    assert.equal(formed.regrown, 1, 'the region formed again with the code it stopped at');
    assert.ok(formed.exits < 200, `${formed.exits} exits: the calls stop leaving once it is in`);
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
    const stops = unrunStops(whole, at=>ran.has(at));
    assert.deepEqual(stops, [RARE]);
    const region = formRegion(read, F, { stops });
    assert.ok(!region.entries.includes(RARE) && !region.entries.includes(G));
    assert.ok(region.entries.includes(H), 'the callee that ran is formed in');
    assert.equal(formRegion(read, F, formedWith({ stops: region.stops })).hash, region.hash);
});
