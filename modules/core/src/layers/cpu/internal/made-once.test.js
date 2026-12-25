/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A loop that begins with an instruction the interpreter runs is translated once: its region
 * has no entry at its own start, which the program goes on arriving at, and made again for that
 * it is the same, a module each time.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000, CODE = 0x20000, DATA = 0x30000;
const STACK = /** @type {[number, number]} */ ([0x700000, 0x710000]);
/** Each reads or writes at esi, whose block is DATA. @type {Record<string, number[]>} */
const FIRST = { nop: [0x90], fxsave: [0x0f, 0xae, 0x06],
    'fbld and its pop': [0xdf, 0x26, 0xdd, 0xd8],
    'a nested enter and leave': [0xc8, 8, 0, 1, 0xc9] };

for (const [what, code] of Object.entries(FIRST))
{
    test(`a loop that begins with ${what} is translated once`, async t=>{
        const run = await createMemory({ memory: { hot: 2 ** 29, window: 2 ** 31 } });
        t.after(()=>run.close());
        const h = createCorkHost({ memoryBudget: testAccount(), engine, run,
            memorySize: 2 ** 29, space: 2 ** 31, trapPort: 0x1234, entryVector: 0x7000,
            initialStack: STACK[1], stack: STACK, closedBelow: FRAME,
            cork: { sliceMs: Infinity, worker: false, clock: 'virtual' } });
        for (const at of [CODE, DATA, STACK[0]])
        {
            assert.ok(h.back(at, at + FRAME));
        }
        // L: the instruction; inc edx; dec ecx; jnz L; hlt
        const loop = [...code, 0x42, 0x49, 0x75, -(code.length + 4) & 0xff, 0xf4];
        h.writePhysical(CODE, Uint8Array.from(loop));
        h.writeReg32('esi', DATA);
        h.writeReg32('ebp', STACK[1] - 0x100);
        h.writeReg32('esp', STACK[1] - 0x200);
        h.writeReg32('ecx', 50_000);
        h.writeReg32('eip', CODE);
        for (let slices = 0; slices < 200 && !h.halted(); slices++)
        {
            h.runSlice(20_000);
            await h.cork().translatePending();
        }
        assert.ok(h.halted() && h.fault() === null);
        assert.equal(h.readReg32('edx'), 50_000);
        const { modules } = h.corkDiagnostics();
        assert.ok(modules >= 1 && modules <= 2, `${modules} modules`);
    });
}
