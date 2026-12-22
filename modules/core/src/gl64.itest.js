/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OpenGL from a 64-bit program through `createApp` over the recording device
 * (`test/fixtures/src/gl64.c` says which calls): floats and doubles from XMM
 * registers and single stack slots, read back through the getters, a pointer
 * a query writes whole, an extension's entry point, and a frame - the clear
 * colour and two triangles' colours and corners reaching the device, one from
 * arrays in memory past 4 GiB. Once where the loader moves the image, below
 * 4 GiB, and once held at its own base past it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.js';

const FIXTURE = new URL('../test/fixtures/gl64.exe', import.meta.url);

/** @param {number[]} values */
const floatBytes = values=>new Uint8Array(Float32Array.from(values).buffer);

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

/**
 * The program with no relocations, as its header says it: it runs at its own base alone.
 *
 * @param {Uint8Array} image
 */
const heldAtItsBase = image=>{
    const view = new DataView(image.buffer, image.byteOffset);
    const header = view.getUint32(0x3c, true);
    // IMAGE_FILE_RELOCS_STRIPPED, in the file header's characteristics.
    view.setUint16(header + 22, view.getUint16(header + 22, true) | 1, true);
    assert.ok(view.getBigUint64(header + 48, true) >= 2n ** 32n, 'its base is past 4 GiB');
    return image;
};

for (const [where, placed] of /** @type {const} */ ([
    ['moved below 4 GiB', (/** @type {Uint8Array} */ image)=>image],
    ['at its base past 4 GiB', heldAtItsBase],
]))
{
    test(`a 64-bit program ${where} draws with OpenGL: a clear and two triangles, swapped`,
        { timeout: 120000 }, t=>draws(t, placed(new Uint8Array(readFileSync(FIXTURE)))));
}

/** @param {import('node:test').TestContext} t @param {Uint8Array} executable */
async function draws(t, executable){
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set();
    gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler',
        descriptor });
    const app = await createApp({ executable,
        commandLine: '"C:\\gl64.exe"',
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
    assert.equal(lines.length, 18, `every check was reached:\n${text}`);
    assert.equal(code, 0, text);

    /** @param {number[]} values */
    const reached = values=>gpu.of('writeBuffer').some((/** @type {any} */ call)=>
        holds(call.bytes, floatBytes(values)));
    assert.ok(reached([0.2, 0.4, 0.6, 1]), 'the clear colour reaches the device');
    assert.ok(reached([1, 0.5, 0.25]), 'and the triangle\'s colour');
    assert.ok(reached([0.5, -0.5]), 'and its corners');
    assert.ok(reached([0.625, -0.625]), 'the corners of the one drawn from arrays');
    assert.ok(reached([0.125, 0.375, 0.875, 1]), 'and its colour');
    assert.ok(gpu.of('draw').length >= 2, 'the clear and the triangles are drawn');
}

test('a 64-bit program\'s memory past 4 GiB is read by the graphics worker where it lies',
    { timeout: 120000 }, async()=>{
        const gpu = createFakeDevice();
        const gpuDevice = /** @type {any} */ (gpu.device);
        gpuDevice.features = new Set();
        gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            descriptor });
        const { thread, openWorker } = graphicsThread({ frames: 'none' });
        try
        {
            const app = await createApp({ executable: new Uint8Array(readFileSync(FIXTURE)),
                device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                    canvas: gpu.canvas, openWorker,
                    adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
            /** @type {string[]} */
            const said = [];
            app.on('divergence', (/** @type {any} */ seen)=>said.push(seen.detail));
            /** @type {string[]} */
            const output = [];
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                output.push(text));
            const code = await app.run({ timeoutMs: 100000 });
            const graphics = app.diagnostics().find((/** @type {any} */ layer)=>
                layer.name === 'graphics')?.metrics;
            await app.dispose();
            assert.deepEqual(said, []);
            const text = output.join('');
            assert.equal(code, 0, text);
            assert.ok(!text.includes('FAIL'), text);
            assert.ok(graphics?.worker?.lent.lent > 0, 'its memory was lent to the worker');
            assert.equal(graphics.worker.lent.unplaced, 0, JSON.stringify(graphics.worker.lent));
        }
        finally
        {
            await thread.terminate();
        }
    });
