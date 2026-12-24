/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEntered } from './entered.js';
import { ENTERED_NOW, executorBytes, executorLayout, ownLayout, pagesFor, tablesSize, usedAt,
    usedSlot } from './layout.js';
import { createSharedCode, sharedCodeBytes } from './shared-code.js';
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
    assert.deepEqual([hot, back, gone, unmet].map(entry=>entered.lately(entry)),
        [true, false, false, false]);
    assert.deepEqual([hot, back, gone, unmet].map(entry=>entered.lately(entry, 2)),
        [true, true, false, false], 'of two windows over');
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

test('an executor\'s windows are its own, that one entered a region at all the process\'s', ()=>{
    const own = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 10, processors: 2 });
    const base = pagesFor(own, tablesSize(own)) * 65536;
    const at = base + executorBytes(own);
    const pages = Math.ceil((at + sharedCodeBytes(2)) / 65536);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const [first, second] = [own, executorLayout(own, base)].map((layout, index)=>{
        let over = false;
        const entered = createEntered({ layout, buffer: ()=>memory.buffer, everyMs: 30,
            due: ()=>over, heldModules: new Map(), spansOf: ()=>[],
            shared: createSharedCode(memory, at, index) });
        return { entered, window(/** @type {number[]} */ ...entries){
            const bytes = new Uint8Array(memory.buffer, usedAt(layout));
            entries.forEach(entry=>{ bytes[usedSlot(entry)] |= ENTERED_NOW; });
            over = true;
            entered.step();
            over = false;
        } };
    });
    second.window(0x1000);
    assert.equal(second.entered.lately(0x1000), true);
    assert.equal(first.entered.lately(0x1000), false, 'not by this one');
    assert.equal(first.entered.ever(0x1000), true, 'but by one of the process');
    assert.equal(first.entered.ever(0x2000), false);
    for (let k = 0; k < 9; k++)
    {
        first.window(0x1000);
    }
    assert.equal(second.entered.lately(0x1000), true, 'the windows of another age nothing here');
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
        for (let idle = 0; idle < 9; idle++)
        {
            now += 1000;
            await machine.runtime.translatePending();
        }
        const { entered, heldBytes } = /** @type {any} */ (machine.runtime.diagnostics());
        assert.ok(entered.regions[1] >= 1, 'the loop that ran last: time it slept ages nothing');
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
