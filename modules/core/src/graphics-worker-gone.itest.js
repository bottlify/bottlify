/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A graphics worker that dies while a program runs: what is drawn and shown from then on is lost,
 * so the run says a loss, whether the program draws through a device or has none to fail.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callProgram } from '../../../tools/fixtures/call-program.mjs';
import { framesProgram } from '../../../tools/fixtures/d3d9-frames-program.mjs';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

const GONE = /the graphics worker's link ended while the run goes on/;
const STOPPED = /the graphics worker stopped playing a device's calls/;

/** A program that only sleeps. */
const asleep = ()=>callProgram({ bits: 32, imports: { 'KERNEL32.dll': ['Sleep'] }, cells: [],
    data: {}, routines: {}, main: p=>p.call('Sleep', 0x7fffffff) });

/**
 * @param {import('node:test').TestContext} t @param {Uint8Array} executable
 * @returns {Promise<any>}  the run, and what it said was lost
 */
async function started(t, executable){
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set() });
    const { thread, openWorker } = graphicsThread({ frames: 'none' });
    t.after(()=>thread.terminate());
    const app = await createApp({ executable, device: { device: gpu.device, queue: gpu.queue,
        screen: gpu.screen, canvas: gpu.canvas, openWorker, adapter: {} } });
    /** @type {string[]} */
    const lost = [];
    app.on('loss', (/** @type {{ detail: string }} */ { detail })=>lost.push(detail));
    const over = app.run().catch(()=>{});
    let ended = false;
    const end = async()=>{
        if (!ended)
        {
            ended = true;
            await app.dispose();
            await over;
        }
    };
    // One whose test failed is not left running.
    t.after(end);
    return { app, thread, lost, end };
}

/** @param {string[]} lost @param {RegExp} what */
async function until(lost, what){
    const deadline = performance.now() + 20_000;
    while (!lost.some(one=>what.test(one)))
    {
        assert.ok(performance.now() < deadline, `said: ${lost.join('; ') || 'nothing'}`);
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
}

/** @param {any} app  whose program sleeps */
const sleeps = async app=>{
    while (!(app.diagnostics().find((/** @type {any} */ layer)=>
        layer.name === 'bridge')?.metrics.calls))
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
};
/** @param {any} app  whose program draws */
const draws = async app=>{
    while (!(app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'graphics')
        ?.metrics.seam?.device?.frames > 2))
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
};

for (const { what, program, working, says } of [
    { what: 'that has no device', program: asleep, working: sleeps, says: [GONE] },
    { what: 'that draws', working: draws, says: [GONE, STOPPED],
        program: ()=>framesProgram({ frames: 0x7fffffff, draws: 5, queries: 0, immediate: true }) },
])
{
    test(`the graphics worker dies under a program ${what}: a loss, said once`, async t=>{
        const { app, thread, lost, end } = await started(t, program());
        // At work: with nothing asked of the worker yet, nobody meets that it is gone.
        await working(app);
        await thread.terminate();
        for (const said of says)
        {
            await until(lost, said);
        }
        assert.equal(lost.length, says.length, lost.join('; '));
        await end();
        assert.equal(lost.length, says.length, 'its end adds none');
    });
}

test('a run that ends says no such loss', async t=>{
    const { app, lost, end } = await started(t, asleep());
    await sleeps(app);
    await end();
    await new Promise(resolve=>setTimeout(resolve, 50));
    assert.deepEqual(lost, []);
});
