/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A slice over memory that is out on the disk: a page brought back is no end of it, or a thread
 * runs a few instructions a turn beside one that never stops; nor does it go on past its time,
 * or the thread beside it stands while page after page comes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';

const F = 0x10000;
const CODE = 0x40000;
const DATA = 0x1000000;
const FRAMES = 256;
/** Where the memory is filled from, once. */
const FILL = 0x8000000;
const SLICE_MS = 8;

/**
 * inc dword [ebx]; add ebx, 0x10000; dec ecx; jnz; hlt - each round in a frame of its own, all out.
 *
 * @param {{ long: boolean, window: boolean, readMs: number, translated: boolean }} how  `readMs`:
 *     what a page's read takes
 */
async function overPagesOut({ long, window, readMs, translated }){
    const run = await createMemory({ memory: { hot: 64 << 20, limit: 128 << 20,
        ...window ? { window: 2 ** 32 } : {} }, threads: 2 });
    const disk = testPageFile();
    let read = 0;
    /** @param {string} name @param {Uint8Array} view */
    const restore = (name, view)=>{
        read++;
        const until = performance.now() + readMs;
        while (performance.now() < until)
        {
            // The disk's time.
        }
        return disk.restore(name, view);
    };
    const pageFile = { ...disk, restore };
    /** @type {any} */
    const config = { space: long ? 2 ** 33 : 2 ** 31, memorySize: 64 << 20, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: 0x300000, ...long ? { bits: 64 } : {},
        memoryBudget: testAccount(), cork: { sliceMs: SLICE_MS } };
    await loadHostEngine({ ...config, engine, run });
    const host = createCorkHost({ ...config, engine, run, pageFile });
    assert.ok(host.back(CODE, CODE + F) && host.back(DATA, DATA + FRAMES * F));
    host.writePhysical(CODE, Uint8Array.of(0xff, 0x03, 0x81, 0xc3, 0, 0, 1, 0, 0xff, 0xc9,
        0x75, 0xf4, 0xf4));
    for (let frame = 0; frame < FRAMES; frame++)
    {
        host.writePhysical(DATA + frame * F, Uint8Array.of(frame));
    }
    const begin = ()=>{
        host.writeReg32('ebx', DATA);
        host.writeReg32('ecx', FRAMES);
        host.writeReg32('eip', CODE);
    };
    if (translated)
    {
        host.cork().noteHot(CODE, 0);
        while (await host.cork().translatePending() > 0)
        {
            // Every start the first region leaves for.
        }
    }
    // In one run no page may be away until the memory was once short of them.
    let filled = 0;
    for (; disk.out.size === 0 && host.back(FILL + filled, FILL + filled + F); filled += F)
    {
        host.writePhysical(FILL + filled, Uint8Array.of(1));
    }
    host.unback(FILL, FILL + filled);
    host.frames().evictNow(DATA, FRAMES * F);
    host.frames().settle();
    read = 0;
    begin();
    /** @type {number[]} */
    const bySlice = [];
    while (host.readReg32('ecx') !== 0 && bySlice.length < 2 * FRAMES)
    {
        const before = read;
        host.runSlice(100_000);
        bySlice.push(read - before);
    }
    const sums = Array.from({ length: FRAMES }, (_, frame)=>
        host.readPhysical(DATA + frame * F, 1)[0]);
    assert.deepEqual(sums, sums.map((_, frame)=>frame + 1 & 255), 'each touched once');
    // The code's own page may have been out as well.
    assert.ok(read >= FRAMES && read <= FRAMES + 2, `${read} pages read of ${FRAMES}`);
    run.close();
    return bySlice;
}

for (const long of [false, true])
{
    for (const window of [false, true])
    {
        for (const translated of [false, true])
        {
            const how = `${long ? 64 : 32} bits, ${window ? 'one run' : 'by the table'}, ${
                translated ? 'translated' : 'interpreted'}`;
            test(`a slice goes on past a page brought back: ${how}`, async()=>{
                const slices = await overPagesOut({ long, window, translated, readMs: 0 });
                assert.ok(slices.length <= FRAMES / 8, `${slices.length} slices: ${slices}`);
            });

            test(`and ends once its time is over: ${how}`, async()=>{
                const slices = await overPagesOut({ long, window, translated, readMs: 1 });
                // No sooner than its time makes room for, by the disk's alone.
                assert.ok(Math.max(...slices) <= SLICE_MS + 2, `pages a slice: ${slices}`);
            });
        }
    }
}
