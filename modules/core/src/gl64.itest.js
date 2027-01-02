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
import { fixedPastFourGiB } from './fixed-base.fixture.js';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { glFramesProgram } from '../../../tools/fixtures/gl-frames-program.mjs';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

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

for (const [where, placed] of /** @type {const} */ ([
    ['moved below 4 GiB', (/** @type {Uint8Array} */ image)=>image],
    ['at its base past 4 GiB', fixedPastFourGiB],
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
    // The thread's context found behind GS: its calls ride the ring, none of them a crossing.
    const graphics = app.debug.tables().find((/** @type {any} */ layer)=>layer.name === 'graphics');
    const bridge = app.debug.tables().find((/** @type {any} */ layer)=>layer.name === 'bridge');
    assert.ok(graphics.metrics.seam.openglCommandCalls >= 25,
        `${graphics.metrics.seam.openglCommandCalls} calls carried by the ring`);
    assert.deepEqual(bridge.metrics.byFunction.filter((/** @type {string} */ line)=>
        /!gl(Vertex2f|Begin|End|MatrixMode|LoadIdentity|Viewport|Clear|ClearColor|DepthRange) /
            .test(line)), [], 'and none of them crossed');

    /** @param {number[]} values */
    const reached = values=>gpu.of('writeBuffer').some((/** @type {any} */ call)=>
        holds(call.bytes, floatBytes(values)));
    // As a pass's own clear in Rust; drawn by the JavaScript an image past 4 GiB keeps to here.
    const cleared = gpu.of('beginRenderPass').some((/** @type {any} */ { descriptor })=>{
        const value = descriptor.colorAttachments[0].clearValue;
        return Array.isArray(value) && holds(floatBytes(value), floatBytes([0.2, 0.4, 0.6, 1]));
    });
    assert.ok(cleared || reached([0.2, 0.4, 0.6, 1]), 'the clear colour reaches the device');
    assert.ok(reached([1, 0.5, 0.25]), 'and the triangle\'s colour');
    assert.ok(reached([0.5, -0.5]), 'and its corners');
    assert.ok(reached([0.625, -0.625]), 'the corners of the one drawn from arrays');
    assert.ok(reached([0.125, 0.375, 0.875, 1]), 'and its colour');
    const vertices = [...gpu.of('draw'), ...gpu.of('drawIndexed')].reduce((sum, one)=>
        sum + one.args[0], 0);
    assert.ok(vertices >= 6, `the triangles are drawn: ${vertices} vertices`);
}

for (const rust of [false, true])
{
    test(`a 64-bit program's memory past 4 GiB is read by the graphics worker where it lies, ${rust
        ? 'by the renderer in Rust' : 'in JavaScript'}`,
    { timeout: 120000 }, async()=>{
        // The corners of the triangle drawn from arrays, and its colour.
        const { code, text, divergences, graphics, seen } = await runInGraphicsThread(
            new Uint8Array(readFileSync(FIXTURE)),
            [floatBytes([0.625, -0.625]), floatBytes([0.125, 0.375, 0.875, 1])], 1,
            { graphics: { rust } });
        assert.deepEqual(divergences, []);
        assert.equal(code, 0, text);
        assert.ok(!text.includes('FAIL'), text);
        assert.deepEqual(seen, [true, true], 'the triangle reaches the device');
        assert.ok(graphics?.worker?.lent.lent > 0, 'its memory was lent to the worker');
        assert.equal(graphics.worker.lent.unplaced, 0, JSON.stringify(graphics.worker.lent));
    });
}

test('a program writes its ring round and round while the graphics worker plays it where it lies',
    { timeout: 120000 }, async()=>{
        // Lists of indices of every length, and stores: twenty times what the ring holds.
        const executable = glFramesProgram({ frames: 10, draws: 200, buffered: true, lists: true,
            stream: true });
        for (const [ringReads, said] of /** @type {const} */ ([['copy', /^null$/],
            ['compare', /[1-9]\d* runs of [1-9]\d{6,} bytes compared, 0 others$/],
            ['place', /^[1-9]\d{6,} bytes played where they lie$/]]))
        {
            const { code, text, divergences, graphics } = await runInGraphicsThread(executable,
                undefined, 0, { graphics: { ringReads } });
            assert.equal(code, 0, text);
            // A run that differs from its copy is a loss.
            assert.deepEqual(divergences, [], ringReads);
            assert.match(String(graphics.worker.ringCheck), said, ringReads);
            const told = Number(/ runs of (\d+) bytes told of/.exec(
                String(graphics.ringReads))?.[1] ?? 0);
            assert.ok(ringReads === 'copy' ? told === 0 : told > 20 * 2 ** 20,
                `${ringReads}: ${told} bytes told of`);
        }
    });
