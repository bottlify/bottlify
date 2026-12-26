/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A hot loop whose two reads lie on both sides of a change of frame, tested by a region as one
 * window: the region leaves held at its entry until it is made otherwise - stopped at the seam
 * where the thread forms regions, each access a window of its own where it forms none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as usual from '../../../../../cork/src/index.js';
import * as apart from '../../../../../cork/src/index-rust.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const CODE = 0x20000, STACK = 0x80000, OUT = 0x30000, SEAM = 0x410000, ROUNDS = 20_000;

/** @param {any} engine @param {Record<string, unknown>} cork */
async function hostOf(engine, cork){
    const run = await createMemory({ memory: { hot: 2 ** 27 } });
    const host = /** @type {any} */ (createCorkHost({ memoryBudget: testAccount(), engine, run,
        memorySize: 2 ** 26, space: 2 ** 31, trapPort: 0xb077, entryVector: 0x7000,
        initialStack: STACK, cork: { sliceMs: Infinity, hotThreshold: 2, hashSlots: 1 << 16,
            worker: true, ...cork } }));
    for (const at of [0, CODE, OUT, STACK - 0x10000])
    {
        assert.ok(host.back(at, at + 0x10000));
    }
    while (host.corkDiagnostics().translatorsReady === 0)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
    // Every page taken but two apart: the frames beside the seam lie there.
    const { pages } = /** @type {any} */ (run);
    /** @type {number[]} */
    const taken = [];
    for (let one = pages.take(); one !== null; one = pages.take())
    {
        taken.push(one.page);
    }
    const [low, high] = [taken[10], taken[20]];
    pages.give(low);
    assert.ok(host.back(SEAM - 0x10000, SEAM));
    pages.give(high);
    assert.ok(host.back(SEAM, SEAM + 0x10000));
    taken.forEach(page=>page === low || page === high || pages.give(page));
    assert.notEqual(host.placed(SEAM), host.placed(SEAM - 1) + 1, 'apart');
    return { host, run };
}

for (const [name, engine, cork] of /** @type {const} */ ([['forms regions', usual, {}],
    ['forms none', apart, { emitRust: 'alone' }]]))
{
    test(`a hot loop across separated frames runs translated on a thread that ${name}`,
        { timeout: 60_000 }, async t=>{
            const { host, run } = await hostOf(engine, cork);
            // mov ecx, ROUNDS; L: fld [eax+4]; fadd [eax+8]; fstp [ebx]; dec ecx; jnz L; hlt
            host.writePhysical(CODE, Uint8Array.of(0xb9, ROUNDS & 0xff, ROUNDS >> 8, 0, 0, 0xd9,
                0x40, 4, 0xd8, 0x40, 8, 0xd9, 0x1b, 0x49, 0x75, 0xf5, 0xf4));
            host.writePhysical(SEAM - 4, new Uint8Array(Float32Array.of(1.5, 2.25).buffer));
            let interpreted = Infinity;
            for (let turn = 0; turn < 400 && interpreted > 100; turn++)
            {
                const before = host.interpretedSteps();
                host.writeReg32('eax', SEAM - 8);
                host.writeReg32('ebx', OUT);
                host.writeReg32('esp', STACK);
                host.writeReg32('eip', CODE);
                host.runSlice(100);
                while (!host.halted())
                {
                    host.runSlice(1_000_000);
                }
                assert.equal(new Float32Array(host.readPhysical(OUT, 4).slice().buffer)[0], 3.75);
                interpreted = host.interpretedSteps() - before;
                host.formPending();
                await new Promise(resolve=>setTimeout(resolve, 5));
            }
            const did = host.corkDiagnostics();
            t.diagnostic(`${interpreted} of ${6 * ROUNDS} interpreted; own windows`
                + ` ${did.windowsOwn}, held ${did.heldEntries}`);
            assert.equal(did.refused?.batch ?? 0, 0, 'no module refused');
            assert.ok(interpreted <= 100, `${interpreted} still interpreted`);
            await host.cork().flush();
            host.cork().dispose?.();
            run.close();
        });
}
