/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 11 from a 64-bit program whose every pointer lies past 4 GiB
 * (`test/fixtures/src/d3d11_64.c` says which calls), over the recording device and in the
 * graphics worker: its shaders compiled and made, its structures read with the pointers in
 * them, the lists it binds from, and a frame's vertices and constants in the device.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

const FIXTURE = new URL('../test/fixtures/d3d11_64.exe', import.meta.url);
const CHECKS = 10;

/** The buffer's first vertex, and the constants an update wrote. */
const FAR_BYTES = [[0, 0.4375, 0.5, 1], [0.0625, 0, 0, 0]].map(floats=>
    Buffer.from(Float32Array.of(...floats).buffer));

/** @param {string} text @param {number} code */
const passed = (text, code)=>{
    const lines = text.split('\r\n').filter(Boolean);
    assert.deepEqual(lines.filter(line=>!line.startsWith('ok   ')), [], text);
    assert.equal(lines.length, CHECKS, `every check was reached:\n${text}`);
    assert.equal(code, 0, text);
};

test('a 64-bit program draws with Direct3D 11 from memory past 4 GiB', { timeout: 120000 },
    async t=>{
        const gpu = createFakeDevice();
        const gpuDevice = /** @type {any} */ (gpu.device);
        gpuDevice.features = new Set();
        gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            descriptor });
        // Looked at as the frame is submitted: the program's end frees what its device made.
        const seen = FAR_BYTES.map(()=>false);
        const submit = gpu.queue.submit.bind(gpu.queue);
        gpu.queue.submit = (/** @type {any} */ buffers)=>{
            for (const { createBuffer } of gpu.of('createBuffer'))
            {
                FAR_BYTES.forEach((bytes, i)=>{
                    seen[i] ||= Buffer.from(createBuffer.bytes ?? []).includes(bytes);
                });
            }
            submit(buffers);
        };
        const app = await createApp({ executable: new Uint8Array(await readFile(FIXTURE)),
            device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                canvas: gpu.canvas,
                adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
        t.after(()=>app.dispose());
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 100000 });
        passed(output.join(''), code);
        const colours = gpu.of('beginRenderPass').flatMap((/** @type {any} */ call)=>
            call.descriptor.colorAttachments ?? []).map((/** @type {any} */ attachment)=>
            attachment?.clearValue);
        assert.ok(colours.some((/** @type {any} */ colour)=>colour
            && Math.abs(colour.r - 0.2) < 1e-6 && Math.abs(colour.b - 0.6) < 1e-6),
        `the colour the program cleared to: ${JSON.stringify(colours)}`);
        assert.equal(gpu.of('draw').length, 1);
        assert.deepEqual(seen, FAR_BYTES.map(()=>true),
            'the vertices and the constants reach the device');
    });

test('and in the graphics worker', { timeout: 120000 }, async()=>{
    const { code, text, divergences, seen } = await runInGraphicsThread(
        new Uint8Array(await readFile(FIXTURE)), FAR_BYTES);
    assert.deepEqual(divergences, []);
    passed(text, code);
    assert.deepEqual(seen, FAR_BYTES.map(()=>true));
});
