/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDevice } from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { indicesLine, watchIndices } from './indices-past.mjs';

for (const quiet of [true, false])
{
    test(`a draw past its vertices is counted, and the good ones after it, quiet ${quiet}`, ()=>{
        const gpu = createFakeDevice({ quiet });
        const { device, queue } = gpu;
        const counts = watchIndices(gpu);
        assert.match(indicesLine(counts), /not measured/);
        // Four vertices, and one more whose last attribute has no room.
        const vertices = device.createBuffer({ size: 4 * 20 + 16, usage: 0x28 });
        const indices = device.createBuffer({ label: 'indices', size: 32, usage: 0x18 });
        const target = device.createTexture({ size: [4, 4], format: 'rgba8unorm', usage: 0x10 });
        /** @param {string} topology */
        const pipelineOf = topology=>device.createRenderPipeline({ layout: {},
            vertex: { module: {}, buffers: [{ arrayStride: 20, attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x4' },
                { shaderLocation: 1, offset: 16, format: 'unorm8x4' }] }] },
            fragment: { module: {}, targets: [{ format: 'rgba8unorm' }] },
            primitive: { topology } });
        /** @param {[first: number, base: number][]} draws @param {string} [topology] */
        const frame = (draws, topology = 'triangle-list')=>{
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginRenderPass({ colorAttachments: [{
                view: target.createView(), loadOp: 'load', storeOp: 'store' }] });
            pass.setPipeline(pipelineOf(topology));
            pass.setVertexBuffer(0, vertices);
            pass.setIndexBuffer(indices, 'uint16');
            draws.forEach(([first, base])=>pass.drawIndexed(3, 1, first, base));
            pass.end();
            queue.submit([encoder.finish()]);
            return [counts.draws, counts.past, counts.after];
        };
        queue.writeBuffer(indices, 0, new Uint16Array([0, 1, 2, 1, 2, 3, 2, 3, 4, 0, 1, 0xffff]));
        assert.deepEqual(frame([[0, 0], [3, 0]]), [2, 0, 0]);
        assert.deepEqual(frame([[0, 0], [6, 0], [3, 0]]), [5, 1, 1], 'the fifth is not whole');
        assert.deepEqual(frame([[0, 0]]), [6, 1, 2], 'in the next frame as well');
        queue.writeBuffer(indices, 0, new Uint16Array([0, 1]));
        assert.deepEqual(frame([[0, 0]]), [7, 1, 2], 'until it is written');
        assert.deepEqual(frame([[0, 2]]), [8, 2, 2], 'its base counts');
        queue.writeBuffer(indices, 0, new Uint16Array([0, 1]));
        assert.deepEqual(frame([[9, 0]], 'triangle-strip'), [9, 2, 2], 'a restart is no vertex');
        assert.deepEqual(frame([[9, 0]]), [10, 3, 2], 'but in a list');
        assert.match(indicesLine(counts), /^indices past the vertices: 3 of 10 .* from 1 buffers; 2 /);
    });
}
