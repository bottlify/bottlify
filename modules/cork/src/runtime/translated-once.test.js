/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Code another region holds is translated once (`translated-once.js`): a small callee many
 * callers reach is called by the ones formed after it, the loop a function was found
 * hot in first is entered by the function's region rather than copied into it, and a
 * call inside a loop keeps its copy.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';
import { formRegion } from '../region.js';
import { allocationPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { NO_FACTS } from './region-facts.js';
import { stopsOf, unrunStops } from './translated-once.js';

const MAIN = 0x1000;
const CALLERS = 0x2000;
const LOOPING = 0x2800;
const CALLEE = 0x3000;
const OUTER = 0x4000;
const INNER = OUTER + 7;
const STACK = 0xf0000;
const COUNT = 8;

/** @param {number} value */
const le32 = value=>[value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24];
/** `call target` placed at `at`. @param {number} at @param {number} target */
const call = (at, target)=>[0xe8, ...le32(target - (at + 5))];

// CALLEE: add eax, ecx; ret
const CALLEE_CODE = [0x01, 0xc8, 0xc3];
/** A caller with no loop: mov ecx, n; call CALLEE; add esi, eax; ret. @param {number} n */
const callerAt = n=>CALLERS + n * 0x10;
/** @param {number} n */
const callerCode = n=>[0xb9, ...le32(n), ...call(callerAt(n) + 5, CALLEE), 0x01, 0xc6, 0xc3];
// LOOPING: mov edi, 10; L: mov ecx, 1; call CALLEE; dec edi; jnz L; ret
const LOOPING_CODE = [0xbf, ...le32(10), 0xb9, ...le32(1), ...call(LOOPING + 10, CALLEE),
    0x4f, 0x75, 0xf2, 0xc3];
// OUTER: xor eax, eax; mov ecx, 10; INNER: inc eax; dec ecx; jnz INNER; add ebx, eax; ret
const OUTER_CODE = [0x31, 0xc0, 0xb9, ...le32(10), 0x40, 0x49, 0x75, 0xfc, 0x01, 0xc3, 0xc3];
// MAIN: call every caller, LOOPING and OUTER; hlt
const MAIN_CODE = [...Array.from({ length: COUNT }, (_, n)=>call(MAIN + n * 5, callerAt(n))),
    call(MAIN + COUNT * 5, LOOPING), call(MAIN + COUNT * 5 + 5, OUTER), 0xf4].flat();

/**
 * The program run once, then translated callee first, each caller in a batch of its own,
 * the inner loop before the function around it (none of it with `interpret`), and run again.
 * @param {Record<string, unknown>} config @param {boolean} [interpret]
 */
async function run(config, interpret = false){
    const m = createMachine({ ramSize: 4 << 20, config: { hashSlots: 1 << 12, ...config } });
    try
    {
        m.load(MAIN, MAIN_CODE);
        for (let n = 0; n < COUNT; n++)
        {
            m.load(callerAt(n), callerCode(n));
        }
        m.load(LOOPING, LOOPING_CODE);
        m.load(CALLEE, CALLEE_CODE);
        m.load(OUTER, OUTER_CODE);
        // Run once first, nothing near hot: a region is formed of code that ran.
        m.setReg('esp', STACK);
        m.setReg('eip', MAIN);
        await m.run({ maxInstructions: 100_000 });
        m.setReg('esp', STACK);
        m.setReg('eip', MAIN);
        for (const hot of [CALLEE, ...Array.from({ length: COUNT }, (_, n)=>callerAt(n)),
            LOOPING, INNER, OUTER].filter(()=>!interpret))
        {
            m.runtime.noteHot(hot);
            await m.runtime.translatePending();
        }
        const stop = await m.run({ maxInstructions: 100_000 });
        const after = /** @type {any} */ (m.diagnostics());
        return { stop: stop.reason, registers: ['eax', 'ebx', 'esi', 'edi', 'esp'].map(m.reg),
            overlap: after.overlap, onceStops: after.onceStops };
    }
    finally
    {
        m.dispose();
    }
}

test('a callee many callers reach and a loop found hot first are translated once', async()=>{
    const held = await run({});
    const copied = await run({ translateOnce: false });
    const interpreted = await run({ hotThreshold: 1e9 }, true);
    for (const got of [held, copied])
    {
        assert.equal(got.stop, 'halt');
        assert.deepEqual(got.registers, interpreted.registers);
    }
    assert.equal(copied.overlap.bytes - copied.overlap.distinctBytes,
        (COUNT + 1) * CALLEE_CODE.length + 7,
        'without it: the callee in every caller and the loop, the inner loop in the outer');
    assert.equal(held.overlap.bytes - held.overlap.distinctBytes, CALLEE_CODE.length,
        'the callee twice: its own region and the loop calling it, which keeps its copy');
    assert.ok(held.onceStops >= COUNT + 1, 'each caller stopped at the callee, OUTER at INNER');
});

test('a stopped callee is called, and a fall-through into stopped code leaves there', ()=>{
    const bytes = new Uint8Array(0x5000);
    bytes.set(callerCode(0), callerAt(0));
    bytes.set(CALLEE_CODE, CALLEE);
    bytes.set(OUTER_CODE, OUTER);
    const read = (/** @type {number} */ address)=>bytes[address];
    const whole = formRegion(read, callerAt(0));
    assert.ok(whole.blocks.some(block=>block.start === CALLEE), 'formed in');
    const called = formRegion(read, callerAt(0), { stops: [CALLEE] });
    assert.ok(!called.blocks.some(block=>block.start === CALLEE));
    assert.equal(called.blocks[0].exit.apart, 'translated');
    assert.deepEqual(called.stops, [CALLEE]);
    const outer = formRegion(read, OUTER, { stops: [INNER] });
    assert.deepEqual(outer.blocks.map(block=>[block.start, block.end, block.exit.kind]),
        [[OUTER, INNER, 'fallthrough']]);
    assert.notEqual(outer.hash, formRegion(read, OUTER).hash);
});

/** @param {number} maxRegionBlocks */
async function dispatch(maxRegionBlocks){
    const m = createMachine({ ramSize: 4 << 20, config: { hashSlots: 1 << 12, maxRegionBlocks } });
    try
    {
        // Only the cold handler leads from the dispatcher back to the hot one.
        const hot = MAIN + 5;
        const cold = hot + 7;
        m.load(MAIN, [0x85, 0xc9, 0x74, cold - MAIN - 4, 0xf4,
            ...call(hot, CALLEE), 0xeb, MAIN - cold + 256,
            0xff, 0xc1, 0xeb, hot - cold - 4 + 256]);
        m.load(CALLEE, CALLEE_CODE);
        m.setReg('esp', STACK);
        m.setReg('ecx', 1);
        m.setReg('eip', hot);
        assert.equal((await m.run({ maxInstructions: 100 })).reason, 'halt');
        for (const entry of [CALLEE, hot])
        {
            m.runtime.noteHot(entry);
            await m.runtime.translatePending();
            assert.ok(m.runtime.entryOf(entry, 0) >= 0);
        }
        const { overlap, unrunStops: stopped } = /** @type {any} */ (m.diagnostics());
        assert.equal(stopped, 1);
        m.setReg('eip', hot);
        assert.equal((await m.run({ maxInstructions: 100 })).reason, 'halt');
        assert.equal(m.reg('eax'), 2);
        return overlap.bytes - overlap.distinctBytes;
    }
    finally
    {
        m.dispose();
    }
}

// Five blocks fill the cap before the callee fits. Cutting the cold handler frees one.
test('a call off the dispatch loop after an unrun stop uses the held callee', async()=>{
    assert.equal(await dispatch(6), 0);
});

test('a callee that fits only after the unrun stop is checked for a copy too', async()=>{
    assert.equal(await dispatch(5), 0);
});

for (const loops of [true, false])
{
    test(`allocation for ${loops ? 'loop' : 'unrun'} stops`, async()=>{
        const bytes = new Uint8Array(64);
        for (let at = 0; at < bytes.length; at += 2)
        {
            bytes.set([0x75, 0xfe], at);
        }
        bytes[62] = 0xc3;
        const region = formRegion(at=>bytes[at], 0);
        assert.equal(region.blocks.length, 32);
        const holder = ()=>NO_FACTS;
        const seen = ()=>true;
        const analyze = loops ? ()=>stopsOf(region, 0, holder, seen) : ()=>unrunStops(region, seen);
        assert.deepEqual(analyze(), []);
        const { heap } = await allocationPerCall(analyze, { calls: 160 });
        assert.ok(heap < (loops ? 6000 : 3000), `${heap} B/region`);
    });
}
