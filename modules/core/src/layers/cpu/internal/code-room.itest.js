/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * With the engine's room for machine code used up, a warm loop stays with the interpreter and one
 * that runs on and on is translated yet; with room, both are; and the program computes the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FIRST = 0x20000, WARM = 0x24000, HOT = 0x28000;
const LONG = 400_000, SHORT = 6000;

/** @param {32 | 64} bits @param {boolean} wasmInterpreter @param {number} codeRoom */
async function run(bits, wasmInterpreter, codeRoom){
    const h = createCorkHost({ memoryBudget: testAccount(), engine, memorySize: 16 << 20, bits,
        trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x80000,
        cork: { sliceMs: Infinity, worker: false, clock: 'virtual', wasmInterpreter, codeRoom } });
    h.writeReg32('ebx', 1);
    /** A loop run to its end, and whether it has an entry then.
     * @param {number} at @param {number} turns */
    const loop = async(at, turns)=>{
        // L: add ebx, ecx; rol ebx, 3; dec ecx; jnz L; hlt
        h.writePhysical(at, Uint8Array.of(0x01, 0xcb, 0xc1, 0xc3, 3, 0xff, 0xc9, 0x0f, 0x85,
            ...le(-13), 0xf4));
        h.writeReg32('ecx', turns);
        h.writeReg32('eip', at);
        for (let slices = 0; slices === 0 || !h.halted(); slices++)
        {
            h.runSlice(4000);
            // A frame's end, which looks at the room.
            h.formPending();
            await h.cork().translatePending();
        }
        return h.cork().entryOf(at, 0) >= 0;
    };
    const translated = [await loop(FIRST, LONG), await loop(WARM, SHORT), await loop(HOT, LONG)];
    return { translated, ebx: h.readReg32('ebx') >>> 0 };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const wasmInterpreter of [true, false])
    {
        test(`the last room for code goes to what runs most: ${bits} bits, ${
            wasmInterpreter ? 'wasm' : 'JavaScript'} interpreter`, async()=>{
            const free = await run(bits, wasmInterpreter, Infinity);
            assert.deepEqual(free.translated, [true, true, true]);
            const full = await run(bits, wasmInterpreter, 1);
            assert.deepEqual(full.translated, [true, false, true]);
            assert.equal(full.ebx, free.ebx);
        });
    }
}
