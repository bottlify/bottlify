/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded programs in a space of the run's memory, their regions formed and emitted by the Rust on
 * translators (`emitRust`), leave what the interpreter leaves.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './cork-host.js';
import { testAccount } from '../testing.fixture.js';
import * as engine from '../../../../../cork/src/index.js';
import { CODE, DATA, functionProgram } from '../../../../../cork/src/testing/function-programs.js';

const IMAGE = 0x100000, STACK = 0x300000, TURNS = 40;
const NAMES = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
/** pushfd; pop esi; hlt */
const END = [0x9c, 0x5e, 0xf4];

/** @param {number} seed @param {Record<string, unknown>} cork */
async function leaves(seed, cork){
    const run = await createMemory({ memory: { hot: 2 ** 28 } });
    const host = /** @type {any} */ (createCorkHost({ memoryBudget: testAccount(), engine,
        memorySize: 2 ** 28, space: 2 ** 31, run, trapPort: 0xb077, entryVector: 0x7000,
        initialStack: STACK,
        cork: { sliceMs: Infinity, hotThreshold: 2, hashSlots: 1 << 12, ...cork } }));
    try
    {
        const { code, data } = functionProgram(seed, 32, IMAGE, END);
        for (const at of [0, IMAGE, STACK - 0x10000, STACK])
        {
            assert.ok(host.back(at, at + 0x10000));
        }
        host.writePhysical(IMAGE + CODE, Uint8Array.from(code));
        host.writePhysical(IMAGE + DATA, Uint8Array.from(data));
        // Until then what runs hot is formed here.
        while (cork.emitRust !== undefined && host.corkDiagnostics().translatorsReady === 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        /** @type {unknown[]} */
        const seen = [];
        for (let turn = 0; turn < TURNS; turn++)
        {
            NAMES.forEach((name, k)=>host.writeReg32(name, k === 4 ? STACK : seed * 7919 + k));
            host.writeReg32('eip', IMAGE + CODE);
            host.wake();
            for (let slices = 0; !host.halted(); slices++)
            {
                assert.ok(slices < 100_000, 'it ends');
                host.runSlice(20_000);
            }
            await host.cork()?.translatePending();
            await new Promise(resolve=>setTimeout(resolve, 2));
            seen.push(NAMES.map(name=>host.readReg32(name) >>> 0),
                Buffer.from(host.readPhysical(IMAGE + DATA, 0x1000)).toString('hex'));
        }
        return { seen, emitters: host.corkDiagnostics?.()?.emitters };
    }
    finally
    {
        await host.cork()?.flush();
    }
}

for (const [seed, emitRust] of /** @type {[number, boolean | string][]} */ ([[1, true], [2, true],
    [3, true], [4, true], [1, 'alone'], [2, 'alone'], [5, 'alone']]))
{
    test(`a program the Rust forms does as interpreted (seed ${seed}, ${emitRust})`, async t=>{
        const model = await leaves(seed, { translate: false, wasmInterpreter: false });
        const { seen, emitters } = await leaves(seed, { worker: true, emitRust });
        assert.deepEqual(seen, model.seen);
        t.diagnostic(JSON.stringify(emitters));
        assert.ok(emitters.formed.regions >= 10, 'the Rust formed them');
        assert.ok(emitRust !== 'alone' || emitters.left.regions === 0, 'none is left out');
        assert.deepEqual(Object.keys(emitters.why).filter(why=>why.startsWith('forming')), []);
    });
}
