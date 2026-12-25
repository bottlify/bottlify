/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A loop reached with the x87 stack at two depths, one of the ways from the middle of the loop
 * about it, where a region's function of copies is entered. Going back into the region's own
 * function by the address alone, the copies had it run at the other depth.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000;
const CODE = 0x20000, DATA = 0x30000, STACK = /** @type {[number, number]} */ ([0x700000, 0x710000]);
const LOOP = 0, DRIVER = 0x1000;
/** L: dec edx; jz M; jmp H */
const head = [0xff, 0xca, 0x74, 2, 0xeb, 7];
const middle = LOOP + head.length;
/** M: mov edx, 2; fld1; H: add eax, ecx; dec ecx; jnz H; fnstsw word [rdi]; add eax, [rdi]; fninit;
 * mov ecx, 3; dec esi; jnz L; ret - so the top H's loop ran with goes into eax */
const loop = [...head, 0xba, 2, 0, 0, 0, 0xd9, 0xe8, 0x01, 0xc8, 0xff, 0xc9, 0x75, 0xfa,
    0xdd, 0x3f, 0x03, 0x07, 0xdb, 0xe3, 0xb9, 3, 0, 0, 0, 0xff, 0xce, 0x75, 0, 0xc3];
loop[loop.length - 2] = -(loop.length - 1) & 0xff;
/** A: mov esi, 4; call ebp, as no region follows; dec ebx; jnz A; hlt */
const driver = [0xbe, 4, 0, 0, 0, 0xff, 0xd5, 0xff, 0xcb, 0x75, 0xf5, 0xf4];

/** What the program leaves. @param {32 | 64} bits @param {object} cork */
async function leaves(bits, cork){
    const memory = await createMemory({ memory: { hot: 2 ** 29, window: 2 ** 31 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        memorySize: 2 ** 29, ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
        trapPort: 0x1234, entryVector: 0x7000, initialStack: STACK[1], stack: STACK,
        closedBelow: FRAME, cork: { sliceMs: Infinity, hashSlots: 1 << 12, hotThreshold: 1,
            worker: false, clock: 'virtual', ...cork } });
    for (const at of [CODE, DATA, STACK[0]])
    {
        assert.ok(h.back(at, at + FRAME));
    }
    h.writePhysical(CODE + LOOP, Uint8Array.from(loop));
    h.writePhysical(CODE + DRIVER, Uint8Array.from(driver));
    for (const [into, times] of [[LOOP, 200], [middle, 4000]])
    {
        h.writeReg32('ebp', CODE + into);
        h.writeReg32('esp', STACK[1] - 0x100);
        h.writeReg32('edi', DATA);
        h.writeReg32('ebx', times);
        h.writeReg32('ecx', 3);
        h.writeReg32('eip', CODE + DRIVER);
        for (let slices = 0; slices < 5000 && !h.halted(); slices++)
        {
            h.runSlice(700);
            await h.cork().translatePending();
        }
        assert.ok(h.halted() && h.fault() === null);
        h.wake();
    }
    const { x87Top, x87Empty } = h.blockLayout();
    const left = { eax: h.readReg32('eax'), stored: h.readU32(DATA), top: h.block()[x87Top],
        empty: h.block()[x87Empty] };
    const { copied } = h.corkDiagnostics();
    memory.close();
    return { left, copied };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a loop entered in its middle runs another with the x87 stack one deeper: ${bits}`
        + ' bits', async()=>{
        const { left, copied } = await leaves(bits, {});
        assert.ok(copied > 0, 'entered by copies');
        assert.deepEqual(left, (await leaves(bits, { translate: false })).left);
    });
}
