/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two threads of a program on two executors use one Direct3D device at once: nothing either does
 * is lost, one is in the device's routines at a time, and who finds its lock taken by the other
 * waits a moment for it on the spot (`takeHeld`, `seam/routines/assemble.js`; `take`,
 * `seam/d3d10-inguest.js`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { besideProgram } from '../../../tools/fixtures/d3d9-beside-program.mjs';
import { twoThreadsProgram } from '../../../tools/fixtures/direct3d-two-threads-program.mjs';

const ROUNDS = 64 * 2000;
/** The runs looked at before two threads that never met are a fault. */
const RUNS = 8;

/** The program run once: why its routines left for the host, and how often they waited.
 * @param {9 | 10} version @returns {Promise<{ held: number, host: number, waited: number }>} */
async function raced(version){
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ descriptor }) });
    const app = await createApp({ executable: twoThreadsProgram({ rounds: ROUNDS, version }),
        cpu: { cores: 3 }, device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
            canvas: gpu.canvas,
            adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
    try
    {
        assert.equal(await app.run({ timeoutMs: 100_000 }), 0,
            '1: a call refused, 2: a write lost');
        const { metrics } = app.debug.tables().find((/** @type {any} */ one)=>
            one.name === 'graphics');
        if (version === 10)
        {
            const said = /its lock held:(\d+),host:(\d+),waited:(\d+)/.exec(metrics.d3d10Rings);
            assert.ok(said, metrics.d3d10Rings);
            const [held, host, waited] = said.slice(1).map(Number);
            return { held, host, waited };
        }
        const { lockCalls, hostLocks, left } = metrics.shadow;
        // A word two routines count in under the lock with no more than a load and a store.
        assert.equal(lockCalls + Object.values(hostLocks).reduce((sum, one)=>sum + one, 0),
            2 * ROUNDS + 2, 'each thread\'s locks and the two that look, each counted');
        return left;
    }
    finally
    {
        await app.dispose();
    }
}

for (const version of /** @type {const} */ ([9, 10]))
{
    test(`two executors at one device of Direct3D ${version}: no call is refused, no write lost,`
        + ' and the lock is waited for', { timeout: 120_000 }, async t=>{
        let waited = 0;
        for (let run = 0; run < RUNS && waited === 0; run++)
        {
            const left = await raced(version);
            t.diagnostic(JSON.stringify(left));
            waited += left.waited;
        }
        assert.ok(waited > 0, 'who found it taken had it by waiting');
    });
}

test('a thread that draws while the host works at its device for another waits for the lock on the'
    + ' spot, and seldom goes to the host for it', { timeout: 120_000 }, async t=>{
    const [FRAMES, DRAWS] = [100, 200];
    // How often it goes is the machine's to say as well: one run of a few is enough.
    let best = 0;
    for (let run = 0; run < 4 && best < 2; run++)
    {
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { features: new Set(),
            createSampler: (/** @type {any} */ descriptor)=>({ descriptor }) });
        const app = await createApp({ executable: besideProgram({ frames: FRAMES, draws: DRAWS }),
            cpu: { cores: 3, eager: true }, device: { device: gpu.device, queue: gpu.queue,
                screen: gpu.screen, canvas: gpu.canvas,
                adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
        try
        {
            assert.equal(await app.run({ timeoutMs: 100_000 }), 0, 'a call was refused');
            const { left } = app.debug.tables().find((/** @type {any} */ one)=>
                one.name === 'graphics').metrics.shadow;
            t.diagnostic(JSON.stringify(left));
            best = Math.max(best, left.waited / (left.host + left.held + 1));
        }
        finally
        {
            await app.dispose();
        }
    }
    assert.ok(best >= 2, `waited for ${best.toFixed(1)} times as often as left for`);
});
