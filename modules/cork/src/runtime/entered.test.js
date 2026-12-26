/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { createEntered } from './entered.js';
import { ownLayout, pagesFor, tablesSize, usedAt, usedSlot, ENTERED_NOW } from './layout.js';
import { createMachine } from '../machine.js';

test('the held code is told by the windows since it was last entered, and what came back', ()=>{
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 10 });
    const memory = new Uint8Array(new SharedArrayBuffer(pagesFor(layout, tablesSize(layout))
        * 65536));
    let over = false;
    const [hot, back, gone, unmet] = [0x1000, 0x2000, 0x3000, 0x4000];
    const record = (/** @type {number} */ entry)=>/** @type {any} */ ({ entry });
    const held = (/** @type {number} */ bytes, /** @type {number} */ functions,
        /** @type {number[]} */ entries)=>/** @type {any} */ ({ bytes, functions,
        records: new Set(entries.map(record)) });
    const entered = createEntered({ layout, buffer: ()=>memory.buffer, everyMs: 30,
        due: ()=>over,
        heldModules: new Map([[1, held(4000, 4, [hot, back])], [2, held(600, 2, [gone, unmet])]]),
        spansOf: ({ entry })=>[[entry, entry + 99]] });
    const window = (/** @type {number[]} */ ...entries)=>{
        entries.forEach(entry=>{ memory[usedAt(layout) + usedSlot(entry)] |= ENTERED_NOW; });
        over = true;
        entered.step();
        over = false;
    };
    window(hot, back, gone);
    window(hot);
    window(hot);
    window(hot, back);
    window(hot);
    entered.step();
    const { windows, regions, bytes, dead, returned, modules } = entered.report();
    assert.equal(windows, 5, 'a window not over is not read');
    const none = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, older: 0, never: 0 };
    assert.deepEqual(regions, { ...none, 1: 1, 2: 1, 5: 1, never: 1 });
    // Half of the first module's functions run for no region any more.
    assert.deepEqual(bytes, { ...none, 1: 1000, 2: 1000, 5: 300, never: 300 });
    assert.equal(dead, 2000);
    assert.deepEqual(returned, { ...none, 2: 1 });
    assert.deepEqual(modules.map(one=>one.bytes), [4000, 600]);
    assert.deepEqual([hot, back, gone, unmet].map(entered.lately), [true, false, false, false]);
    window();
    window(gone);
    window();
    assert.equal(entered.report().regions.older, 0, 'one that came back is as young as its last');
    for (let k = 0; k < 9; k++)
    {
        window();
    }
    window(back);
    assert.deepEqual(entered.report().regions, { ...none, 1: 1, older: 2, never: 1 });
    assert.deepEqual(entered.report().returned, { ...none, 2: 1, 5: 1, older: 1 });
    assert.deepEqual([hot, back, gone, unmet].map(entered.ever), [true, true, true, false]);
});

test('a runtime asked tells the loop that runs from one that ran', async()=>{
    let now = 0;
    const machine = await createMachine({ ramSize: 1 << 20, now: ()=>now,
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

test('whether a region was entered lately is looked at with nothing made', async()=>{
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 10 });
    let memory = new Uint8Array(new SharedArrayBuffer(pagesFor(layout, tablesSize(layout))
        * 65536));
    const entered = createEntered({ layout, buffer: ()=>memory.buffer, everyMs: 30,
        due: ()=>false, heldModules: new Map(), spansOf: ()=>[] });
    const made = await bytesPerCall(()=>{
        for (let entry = 0x1000; entry < 0x5000; entry += 16)
        {
            assert.equal(entered.lately(entry), false);
        }
    }, { calls: 200 });
    assert.ok(made / 1024 < 1, `${(made / 1024).toFixed(1)} bytes a look`);
    // A memory that grew answers another buffer.
    memory = new Uint8Array(new SharedArrayBuffer(memory.length + 65536));
    memory[usedAt(layout) + usedSlot(0x1000)] = ENTERED_NOW;
    assert.equal(entered.lately(0x1000), true);
});
