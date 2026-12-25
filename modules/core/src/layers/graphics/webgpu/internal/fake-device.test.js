/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDevice, fillWith, pipelineRefusal, textureRefusal }
    from './fake-device.fixture.js';

/** The fill a pixel at a time, as the clear was written first. */
function slowFill(/** @type {Uint8Array} */ bytes, /** @type {number[]} */ pixel){
    for (let at = 0; at + pixel.length <= bytes.length; at += pixel.length)
    {
        bytes.set(pixel, at);
    }
}

test('a fill lays the pixel over every whole pixel of the bytes, as one a pixel at a time', ()=>{
    for (const size of [1, 2, 3, 4, 8, 16])
    {
        const pixel = Array.from({ length: size }, (_, k)=>k * 37 + 11 & 0xff);
        for (const count of [0, 1, 2, 3, 5, 7, 64, 1000, 1023])
        {
            for (const extra of [0, 1])
            {
                const fast = new Uint8Array(count * size + extra).fill(0xee);
                const slow = fast.slice();
                fillWith(fast, pixel);
                slowFill(slow, pixel);
                assert.deepEqual(fast, slow, `${count} pixels of ${size} bytes, ${extra} over`);
            }
        }
    }
});

test('a render pass that clears a kept texture fills it at submit, in each kept format', ()=>{
    const gpu = createFakeDevice();
    const value = { r: 0.25, g: 0.5, b: 1, a: 0.75 };
    const expected = /** @type {Record<string, number[]>} */ ({
        bgra8unorm: [255, 128, 64, 191],
        rgba8unorm: [64, 128, 255, 191],
        r32float: [...new Uint8Array(Float32Array.of(0.25).buffer)],
        rgba32float: [...new Uint8Array(Float32Array.of(0.25, 0.5, 1, 0.75).buffer)],
    });
    for (const [format, pixel] of Object.entries(expected))
    {
        const texture = gpu.device.createTexture({ size: [33, 7], format, usage: 0x10 });
        const encoder = gpu.device.createCommandEncoder();
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: texture.createView(),
            loadOp: 'clear', storeOp: 'store', clearValue: value }] });
        pass.end();
        assert.ok(texture.bytes.every((/** @type {number} */ b)=>b === 0), 'nothing before submit');
        gpu.queue.submit([encoder.finish()]);
        const want = new Uint8Array(texture.bytes.length);
        slowFill(want, pixel);
        assert.deepEqual(texture.bytes, want, format);
    }
});

test('the double refuses what WebGPU refuses: formats, blends, stencil, limits', ()=>{
    const none = new Set();
    const tier1 = new Set(['texture-formats-tier1']);
    const target = (/** @type {any} */ fields)=>({ fragment: { targets: [fields] } });
    assert.match(String(pipelineRefusal({ vertex: { buffers: [{ arrayStride: 36,
        attributes: [{ format: 'float32x5', offset: 0 }] }] } }, none)), /float32x5/);
    assert.match(String(pipelineRefusal({ vertex: { buffers: [{ arrayStride: 12,
        attributes: [{ format: 'float32x4', offset: 0 }] }] } }, none)), /past a stride/);
    assert.equal(pipelineRefusal({ vertex: { buffers: [{ arrayStride: 16,
        attributes: [{ format: 'float32x4', offset: 0 }] }] } }, none), null);
    assert.match(String(pipelineRefusal({ vertex: { buffers: Array.from({ length: 9 },
        ()=>({ arrayStride: 4, attributes: [] })) } }, none)), /9 vertex buffers/);
    assert.match(String(pipelineRefusal(target({ format: 'bgra8unorm',
        blend: { color: { operation: 'max', srcFactor: 'src-alpha', dstFactor: 'one' },
            alpha: {} } }), none)), /max blend/);
    assert.equal(pipelineRefusal(target({ format: 'bgra8unorm',
        blend: { color: { operation: 'max', srcFactor: 'one', dstFactor: 'one' },
            alpha: { operation: 'add' } } }), none), null);
    assert.match(String(pipelineRefusal(target({ format: 'r32float', blend: { color: {},
        alpha: {} } }), none)), /not blendable/);
    assert.equal(pipelineRefusal(target({ format: 'r32float', blend: { color: {}, alpha: {} } }),
        new Set(['float32-blendable'])), null);
    assert.match(String(pipelineRefusal(target({ format: 'rg11b10ufloat' }), none)),
        /not a renderable/);
    assert.equal(pipelineRefusal(target({ format: 'rg11b10ufloat' }),
        new Set(['rg11b10ufloat-renderable'])), null);
    assert.match(String(pipelineRefusal({ depthStencil: { format: 'depth32float',
        stencilFront: { compare: 'equal' } } }, none)), /no stencil/);
    assert.equal(pipelineRefusal({ depthStencil: { format: 'depth24plus-stencil8',
        stencilFront: { compare: 'equal' } } }, none), null);
    assert.match(String(textureRefusal({ format: 'rgba16unorm', usage: 4 }, none)), /tier1/);
    assert.equal(textureRefusal({ format: 'rgba16unorm', usage: 0x10 }, tier1), null);
    assert.match(String(textureRefusal({ format: 'rgba8snorm', usage: 0x10 }, none)),
        /not a renderable/);
    // And the device says so, as a validation error, when one is made.
    const gpu = createFakeDevice();
    gpu.device.createRenderPipeline(target({ format: 'rg11b10ufloat' }));
    assert.match(gpu.errors[0], /createRenderPipeline: rg11b10ufloat/);
});

test('a queue write needs only its log snapshot, and quiet writes need none', ()=>{
    const memory = new Uint8Array(new SharedArrayBuffer(32));
    const data = new Uint16Array(memory.buffer, 4, 6);
    const original = Uint8Array.prototype.slice;
    for (const quiet of [false, true])
    {
        const gpu = createFakeDevice({ quiet });
        const buffer = gpu.device.createBuffer({ size: 8 });
        const texture = gpu.device.createTexture({ size: [1, 1], format: 'rgba8unorm' });
        memory.set([9, 8, 7, 6], 8);
        let copies = 0;
        /** @this {Uint8Array} @param {number} [start] @param {number} [end] */
        Uint8Array.prototype.slice = function(start, end){
            copies++;
            return original.call(this, start, end);
        };
        try
        {
            // writeBuffer offsets in typed-array elements, texture offsets in bytes.
            gpu.queue.writeBuffer(buffer, 4, data, 2, 2);
            gpu.queue.writeTexture({ texture }, data, { offset: 4, bytesPerRow: 4 },
                { width: 1, height: 1 });
        }
        finally
        {
            Uint8Array.prototype.slice = original;
        }
        assert.equal(copies, quiet ? 0 : 2);
        memory.fill(0);
        assert.deepEqual([...buffer.bytes], [0, 0, 0, 0, 9, 8, 7, 6]);
        assert.deepEqual([...texture.bytes], [9, 8, 7, 6]);
        if (!quiet)
        {
            buffer.bytes.fill(0);
            texture.bytes.fill(0);
            assert.deepEqual([...gpu.of('writeBuffer')[0].bytes], [9, 8, 7, 6]);
            assert.deepEqual([...gpu.of('writeTexture')[0].bytes.subarray(4, 8)], [9, 8, 7, 6]);
        }
    }
});

test('an empty device takes what a real one takes and holds no bytes but a mapped buffer\'s', ()=>{
    const { device, queue, errors } = createFakeDevice({ quiet: true, empty: true,
        features: ['texture-compression-bc'] });
    const size = { width: 4, height: 4 };
    const filled = device.createBuffer({ size: 64, usage: 4, mappedAtCreation: true });
    assert.equal(filled.getMappedRange().byteLength, 64);
    filled.unmap();
    const read = device.createBuffer({ size: 64, usage: 1 });
    const colour = device.createTexture({ size, format: 'rgba8unorm' });
    const blocks = device.createTexture({ size, format: 'bc1-rgba-unorm' });
    queue.writeBuffer(filled, 0, new Uint8Array(64).fill(7));
    queue.writeTexture({ texture: colour }, new Uint8Array(64).fill(7), { bytesPerRow: 16 }, size);
    queue.writeTexture({ texture: blocks }, new Uint8Array(8).fill(7), { bytesPerRow: 8 }, size);
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(filled, 0, read, 0, 64);
    encoder.copyTextureToBuffer({ texture: colour }, { buffer: read, bytesPerRow: 16 }, size);
    queue.submit([encoder.finish()]);
    assert.deepEqual(errors, []);
    assert.equal(filled.bytes, null);
    assert.equal(colour.bytes, undefined);
    assert.equal(blocks.blocks.size, 0);
    assert.deepEqual(new Uint8Array(read.getMappedRange()), new Uint8Array(64));
    filled.destroy();
    const late = device.createCommandEncoder();
    late.copyBufferToBuffer(filled, 0, read, 0, 64);
    queue.submit([late.finish()]);
    assert.equal(errors.length, 1, 'a destroyed buffer is still refused');
});

test('a range handed out is detached at unmap and at destroy, as a browser detaches it', async()=>{
    const [MAP_READ, COPY_SRC, COPY_DST] = [1, 4, 8];
    for (const options of [{}, { quiet: true, empty: true }])
    {
        const { device } = createFakeDevice(options);
        const staging = device.createBuffer({ size: 16, usage: COPY_SRC, mappedAtCreation: true });
        const range = staging.getMappedRange();
        const view = new Uint8Array(range).fill(7);
        staging.unmap();
        assert.equal(range.byteLength, 0, 'its memory waits for no collection');
        assert.equal(view.length, 0);
        const told = device.calls.find((/** @type {any} */ call)=>call.op === 'unmap');
        staging.destroy();
        assert.deepEqual(told && [...told.bytes], options.quiet ? undefined : Array(16).fill(7),
            'what the log keeps is its own');

        const dropped = device.createBuffer({ size: 16, usage: COPY_SRC, mappedAtCreation: true });
        const mapped = dropped.getMappedRange();
        dropped.destroy();
        assert.equal(mapped.byteLength, 0, 'destroyed while mapped');

        const read = device.createBuffer({ size: 4, usage: MAP_READ | COPY_DST });
        await read.mapAsync();
        const first = read.getMappedRange();
        new Uint8Array(first).fill(9);
        read.unmap();
        assert.equal(first.byteLength, 0);
        await read.mapAsync();
        assert.deepEqual([...new Uint8Array(read.getMappedRange())], [9, 9, 9, 9],
            'a buffer mapped again still has its bytes');
    }
});
