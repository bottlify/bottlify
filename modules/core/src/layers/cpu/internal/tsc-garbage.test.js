/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './cork-host.js';
import { placeTsc } from './tsc.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { settledBytes } from '../../graphics/opengl/allocation.fixture.js';

const CODE = 0x401000;
const READS = 2000;
/** mov ecx, READS; L: rdtsc; dec ecx; jnz L; jmp CODE, the same at either width. */
const LOOP = [0xb9, ...new Uint8Array(Uint32Array.of(READS).buffer), 0x0f, 0x31, 0xff, 0xc9,
    0x75, 0xfa, 0xeb, 0xf3];

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const alone of [true, false])
    {
        test(`a program that reads the counter in a loop makes nothing, ${bits} bits, ${
            alone ? 'one executor' : 'a counter shared by several'}`, async t=>{
            await engine.loadInterpreter();
            const run = await createMemory({ memory: { hot: 2 ** 26, window: 2 ** 31 } });
            const h = createCorkHost(/** @type {any} */ ({ memoryBudget: testAccount(), run, engine,
                bits, memorySize: 2 ** 24, initialStack: 0x800000,
                ...alone ? {} : { tsc: placeTsc(run) },
                cork: { sliceMs: Infinity, hotThreshold: 2, worker: false } }));
            // Past the counts that are small integers to V8, the first 0.7 s of a run.
            h.useGuestClock(()=>performance.now() + 1e6);
            h.writePhysical(CODE, Uint8Array.from(LOOP));
            bits === 64 ? h.writeReg64('rip', BigInt(CODE)) : h.writeReg32('eip', CODE);
            const work = ()=>h.runSlice(READS * 3 * 20);
            for (let k = 0; k < 60; k++)
            {
                work();
            }
            await h.cork().translatePending?.();
            const bytes = await settledBytes(work, READS * 20) / (READS * 20);
            t.diagnostic(`${bytes.toFixed(2)} bytes a read`);
            assert.ok(bytes < 1, `${bytes.toFixed(1)} bytes a read`);
        });
    }
}
