/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program is told of its card: the one that draws, the graphics worker's, whichever
 * thread the program runs on.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { callProgram } from '../../../tools/fixtures/call-program.mjs';
import { d3d11FramesProgram } from '../../../tools/fixtures/d3d11-frames-program.mjs';

const NVIDIA = 0x10de;
const ATI = 0x1002;
/** Set in the exit code where the card draws into R11G11B10_FLOAT. */
const DRAWS_R11 = 0x400000;

/** ExitProcess(the vendor Direct3D 9 names, and DRAWS_R11 where Direct3D 11 says so). */
const asksItsCard = ()=>callProgram({
    bits: 32,
    imports: { 'D3D9.dll': ['Direct3DCreate9'], 'D3D11.dll': ['D3D11CreateDevice'] },
    cells: ['vendor', 'draws'],
    variables: ['d3d', 'device', 'support'],
    data: { identifier: new Array(1100).fill(0) },
    routines: {},
    main: ({ call, method, keep, load, at, bytes })=>{
        call('Direct3DCreate9', 32);
        keep('d3d');
        method('d3d', 5, 0, 0, at('identifier')); // GetAdapterIdentifier
        load(0, at('identifier') + 1064);
        bytes.push(0x8b, 0x00); // mov eax, [eax]: VendorId
        keep('vendor');
        call('D3D11CreateDevice', 0, 1, 0, 0, 0, 0, 7, at('device'), 0, 0);
        method('device', 29, 26, at('support')); // CheckFormatSupport(R11G11B10_FLOAT)
        load(0, { of: 'support' });
        bytes.push(0x25, 0x00, 0x40, 0x00, 0x00, // and eax, D3D11_FORMAT_SUPPORT_RENDER_TARGET
            0xc1, 0xe0, 0x08); // shl eax, 8
        keep('draws');
    },
});

/**
 * A run of a program on a graphics worker with that card, the engine's own device another's.
 *
 * @param {import('node:test').TestContext} t @param {Uint8Array} executable
 * @param {{ vendor: string, features: string[] }} card
 * @param {{ concurrency: 1 | 2, gpuProfile?: string }} how
 */
async function run(t, executable, card, how){
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set() });
    const { thread, openWorker } = graphicsThread({ frames: 'none' }, undefined, card);
    t.after(()=>thread.terminate());
    const app = await createApp(/** @type {any} */ ({ executable, ...how,
        device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
            canvas: gpu.canvas, openWorker, adapter: { vendor: 'intel' } } }));
    t.after(()=>app.dispose());
    /** @type {string[]} */
    const divergences = [];
    app.on('divergence', (/** @type {any} */ seen)=>divergences.push(seen.detail));
    return { code: await app.run({ timeoutMs: 50_000 }), divergences };
}

for (const concurrency of /** @type {(1 | 2)[]} */ ([1, 2]))
{
    for (const features of [['depth-clip-control'], []])
    {
        test(`Direct3D 11 with depth clipping off, concurrency ${concurrency}: `
            + (features.length ? 'the card can' : 'it is said that the card cannot'),
        { timeout: 60_000 }, async t=>{
            const { divergences } = await run(t, d3d11FramesProgram({ frames: 2, draws: 2,
                clipsDepth: false }), { vendor: 'nvidia', features }, { concurrency });
            assert.equal(divergences.filter(one=>one.startsWith('depth clipping stays on')).length,
                features.length ? 0 : 1, divergences.join('\n'));
        });
    }
    for (const { how, card, gpuProfile, told } of [
        { how: 'one that draws into R11G11B10_FLOAT', told: NVIDIA + DRAWS_R11,
            card: { vendor: 'nvidia', features: ['rg11b10ufloat-renderable'] } },
        { how: 'one that does not', told: NVIDIA, card: { vendor: 'nvidia', features: [] } },
        { how: 'one shown as another', told: ATI, card: { vendor: 'nvidia', features: [] },
            gpuProfile: 'sm2' }])
    {
        test(`a program is told of the card that draws, concurrency ${concurrency}: ${how}`,
            { timeout: 60_000 }, async t=>{
                const { code } = await run(t, asksItsCard(), card, { concurrency, gpuProfile });
                assert.equal(code.toString(16), told.toString(16));
            });
    }
}
