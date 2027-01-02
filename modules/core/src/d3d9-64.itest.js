/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 9 from a 64-bit program through `createApp` over the recording
 * device (`test/fixtures/src/d3d9_64.c` says which calls): its interfaces
 * called through tables of eight-byte slots, the structures with a handle in
 * them in their 64-bit layouts, every interface and locked pointer written
 * whole, a float argument and answer in XMM registers, and a frame -- the
 * clear and its triangles, from a vertex buffer the program filled through
 * Lock and from its own memory, below and past 4 GiB -- reaching the device.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

const FIXTURE = new URL('../test/fixtures/d3d9_64.exe', import.meta.url);

/** The first vertex the program writes through Lock: x, y, z, rhw. */
const FIRST_VERTEX = new Uint8Array(Float32Array.of(32, 4, 0.5, 1).buffer);
/** What the device is given of memory past 4 GiB: the first vertex of a draw by order, by
 *  indices and of a thousand triangles, and the shader's constant. */
const FAR_BYTES = [[8.25, 8, 0.5, 1], [8.5, 8, 0.5, 1], [8.75, 8, 0.5, 1],
    [4.2125, 5.2125, 6.2125, 7.2125]].map(floats=>
    new Uint8Array(Float32Array.of(...floats).buffer));

/** @param {Uint8Array} bytes @param {Uint8Array} part */
const holds = (bytes, part)=>{
    for (let at = 0; at + part.length <= bytes.length; at += 4)
    {
        if (part.every((byte, index)=>bytes[at + index] === byte))
        {
            return true;
        }
    }
    return false;
};

test('a 64-bit program draws with Direct3D 9: a clear and triangles, presented',
    { timeout: 120000 }, async t=>{
        const gpu = createFakeDevice();
        const gpuDevice = /** @type {any} */ (gpu.device);
        gpuDevice.features = new Set();
        gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            descriptor });
        // Looked at as the frame is submitted: the program's end frees what its device made.
        let vertices = false;
        const far = FAR_BYTES.map(()=>false);
        const submit = gpu.queue.submit.bind(gpu.queue);
        gpu.queue.submit = (/** @type {any} */ buffers)=>{
            /** @param {Uint8Array} vertex */
            const held = vertex=>gpu.of('createBuffer').some((/** @type {any} */ call)=>
                holds(call.createBuffer.bytes ?? new Uint8Array(0), vertex));
            vertices ||= held(FIRST_VERTEX);
            FAR_BYTES.forEach((vertex, i)=>{
                far[i] ||= held(vertex);
            });
            submit(buffers);
        };
        const app = await createApp({ executable: new Uint8Array(await readFile(FIXTURE)),
            commandLine: '"C:\\d3d9_64.exe"',
            device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                canvas: gpu.canvas,
                adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
        t.after(()=>app.dispose());
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 100000 });
        const text = output.join('');
        const lines = text.split('\r\n').filter(Boolean);
        assert.deepEqual(lines.filter(line=>!line.startsWith('ok   ')), [], text);
        assert.equal(lines.length, 22, `every check was reached:\n${text}`);
        assert.equal(code, 0, text);

        const clears = gpu.of('beginRenderPass').flatMap((/** @type {any} */ call)=>
            call.descriptor.colorAttachments ?? []).filter((/** @type {any} */ attachment)=>
            attachment?.loadOp === 'clear');
        assert.ok(clears.some((/** @type {any} */ attachment)=>
            Math.abs(attachment.clearValue.r - 0x33 / 255) < 1e-6
            && Math.abs(attachment.clearValue.g - 0x66 / 255) < 1e-6
            && Math.abs(attachment.clearValue.b - 0x99 / 255) < 1e-6),
        `the colour the program cleared to: ${JSON.stringify(clears.map((
            /** @type {any} */ attachment)=>attachment.clearValue))}`);
        assert.equal(gpu.of('draw').length + gpu.of('drawIndexed').length, 6, 'every draw');
        assert.deepEqual(far, FAR_BYTES.map(()=>true), 'what lies past 4 GiB reaches the device');
        assert.ok(vertices, 'the vertices written through the locked pointer reach the device');
    });

test('a 64-bit program draws with Direct3D 9 in the graphics worker, from memory past 4 GiB too',
    { timeout: 120000 }, async()=>{
        for (const rust of /** @type {const} */ ([undefined, false]))
        {
            await drawnFar(rust);
        }
    });

test('a 64-bit program\'s ring is read by the graphics worker where it lies as it was copied',
    { timeout: 120000 }, async()=>{
        for (const ringReads of ['compare', 'place'])
        {
            const { code, divergences, graphics, seen } = await runInGraphicsThread(
                new Uint8Array(await readFile(FIXTURE)), FAR_BYTES, 0, { graphics: { ringReads } });
            assert.equal(code, 0);
            // One that differs is said as a loss.
            assert.deepEqual(divergences, [], ringReads);
            assert.match(graphics.ringReads, /^[1-9]\d* runs of [1-9]\d* bytes told of/);
            assert.deepEqual(seen, FAR_BYTES.map(()=>true), ringReads);
        }
    });

/** The program drawn by the core in Rust, or in JavaScript. @param {false | undefined} rust */
async function drawnFar(rust){
    const { code, text, divergences, seen, by } = await runInGraphicsThread(
        new Uint8Array(await readFile(FIXTURE)), FAR_BYTES, 0, { graphics: { rust } });
    assert.deepEqual(divergences, []);
    assert.equal(code, 0, text);
    assert.ok(!text.includes('FAIL'), text);
    assert.deepEqual(seen, FAR_BYTES.map(()=>true), 'and reaches the worker\'s device');
    assert.equal(by, `d3d9 in ${rust === false ? 'JavaScript' : 'Rust'}: 1`);
}
