/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The slices that end in translated x87 code are told by the precision it is compiled for
 * (`x87Ends`), and those that end in code without any are not among them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from './cork-host.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';

const CODE = 0x40000, DATA = 0x30000;
/** @param {number} at */
const le = at=>[at & 255, at >> 8 & 255, at >> 16 & 255, at >>> 24];
// L: fld dword [DATA]; fmul dword [DATA + 4]; fstp dword [DATA + 8]; jmp L
const X87 = [0xd9, 0x05, ...le(DATA), 0xd8, 0x0d, ...le(DATA + 4), 0xd9, 0x1d, ...le(DATA + 8),
    0xeb, 0xec];
// L: inc eax; jmp L
const INTEGER = [0x40, 0xeb, 0xfd];

for (const [what, control, code, kind, cork] of
    /** @type {[string, number, number[], string, Record<string, any>][]} */ ([
        ['single', 0x07f, X87, 'floats', {}],
        ['single, from doubles', 0x07f, X87, 'single', { floatSingles: false }],
        ['double', 0x27f, X87, 'wide', {}], ['extended', 0x37f, X87, 'wide', {}],
        ['no x87', 0x07f, INTEGER, '', {}]]))
{
    test(`slices that end in translated code are told by its x87 precision: ${what}`, async()=>{
        const host = createCorkHost({ engine, memoryBudget: testAccount(), memorySize: 4 << 20,
            trapPort: 0xb077, entryVector: 0x7000, initialStack: 0x300000,
            cork: { hotThreshold: 2, clock: 'virtual', worker: false, sliceMs: Infinity,
                ...cork } });
        host.writePhysical(DATA, new Uint8Array(new Float32Array([3, 5]).buffer));
        // fldcw [DATA + 12], then the loop
        host.writePhysical(DATA + 12, Uint8Array.of(control & 255, control >> 8));
        host.writePhysical(CODE, Uint8Array.from([0xd9, 0x2d, ...le(DATA + 12), ...code]));
        host.writeReg32('eip', CODE);
        for (let slice = 0; slice < 40; slice++)
        {
            host.runSlice(1000);
            await host.cork().translatePending();
        }
        const { x87Ends, sliceEnds } = host.corkFigures();
        const met = Object.entries(x87Ends).filter(([, count])=>count > 0);
        assert.deepEqual(met.map(([name])=>name), kind === '' ? [] : [kind]);
        assert.ok(sliceEnds.flat + sliceEnds.table > 20, JSON.stringify(sliceEnds));
        met.forEach(([, count])=>assert.ok(count > 20, JSON.stringify(x87Ends)));
    });
}
