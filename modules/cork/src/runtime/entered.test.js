/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEntered } from './entered.js';
import { ownLayout, pagesFor, tablesSize, usedAt, usedSlot } from './layout.js';
import { createMachine } from '../machine.js';

test('the held code is told by the windows since it was last entered, and what came back', ()=>{
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 10 });
    const memory = new Uint8Array(new SharedArrayBuffer(pagesFor(layout, tablesSize(layout))
        * 65536));
    let now = 0;
    const [hot, back, gone, unmet] = [0x1000, 0x2000, 0x3000, 0x4000];
    const record = (/** @type {number} */ entry)=>/** @type {any} */ ({ entry });
    const held = (/** @type {number} */ bytes, /** @type {number} */ functions,
        /** @type {number[]} */ entries)=>/** @type {any} */ ({ bytes, functions,
        records: new Set(entries.map(record)) });
    const entered = createEntered({ layout, bytes: ()=>memory, nowMs: ()=>now, everyMs: 30,
        heldModules: new Map([[1, held(4000, 4, [hot, back])], [2, held(600, 2, [gone, unmet])]]),
        spansOf: ({ entry })=>[[entry, entry + 99]] });
    const window = (/** @type {number[]} */ ...entries)=>{
        entries.forEach(entry=>{ memory[usedAt(layout) + usedSlot(entry)] = 1; });
        now += 30;
        entered.step();
    };
    window(hot, back, gone);
    window(hot);
    window(hot);
    window(hot, back);
    window(hot);
    entered.step();
    const { windows, regions, bytes, dead, returned, modules } = entered.report();
    assert.equal(windows, 5, 'a window not over is not read');
    assert.deepEqual(regions, { 1: 1, 2: 1, 4: 0, 8: 1, 16: 0, older: 0, never: 1 });
    // Half of the first module's functions run for no region any more.
    assert.deepEqual(bytes, { 1: 1000, 2: 1000, 4: 0, 8: 300, 16: 0, older: 0, never: 300 });
    assert.equal(dead, 2000);
    assert.deepEqual(returned, { 1: 0, 2: 1, 4: 0, 8: 0, 16: 0, older: 0, never: 0 });
    assert.deepEqual(modules.map(one=>one.bytes), [4000, 600]);
    assert.equal(entered.before(gone), true);
    assert.equal(entered.before(unmet), false);
});

test('a runtime asked tells the loop that runs from one that ran', async()=>{
    let now = 0;
    const machine = createMachine({ ramSize: 1 << 20, now: ()=>now,
        config: { hashSlots: 1 << 12, enteredMs: 1000, hotThreshold: 2 } });
    try
    {
        // mov ecx, 100000; L: inc eax; dec ecx; jnz L; hlt
        const loop = [0xb9, 0xa0, 0x86, 0x01, 0, 0x40, 0x49, 0x75, 0xfc, 0xf4];
        const run = async(/** @type {number} */ at)=>{
            machine.setReg('eip', at);
            assert.equal((await machine.run({ maxInstructions: 1_000_000 })).reason, 'halt');
            now += 1000;
            await machine.runtime.translatePending();
        };
        machine.load(0x1000, loop);
        machine.load(0x3000, loop);
        await run(0x1000);
        await run(0x1000);
        await run(0x3000);
        await run(0x3000);
        await run(0x3000);
        const { entered, heldBytes } = /** @type {any} */ (machine.runtime.diagnostics());
        assert.ok(entered.regions[1] >= 1, 'the loop that runs');
        assert.ok(entered.regions[4] >= 1, 'the one that ran three windows ago');
        assert.equal(entered.regions.never, 0);
        const told = Object.values(entered.bytes).reduce((sum, one)=>sum + one, entered.dead);
        assert.ok(Math.abs(told - heldBytes) <= 8, `${told} of ${heldBytes} bytes`);
    }
    finally
    {
        machine.dispose();
    }
});
