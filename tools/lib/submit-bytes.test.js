/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDevice } from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { submitsLine, watchSubmits } from './submit-bytes.mjs';

test('what a submit carries is counted by its way, and the most of several in a row', ()=>{
    const gpu = createFakeDevice({ quiet: true });
    const { device, queue } = gpu;
    const { submits, left } = watchSubmits(gpu);
    assert.match(submitsLine(submits), /not measured/);
    const buffer = device.createBuffer({ size: 64, usage: 0x28 });
    const texture = device.createTexture({ size: [4, 4], format: 'rgba8unorm', usage: 0x6 });
    device.createBuffer({ size: 1 << 20, usage: 4, mappedAtCreation: true });
    queue.submit([]);
    // Eight bytes of a view of sixteen floats, and a whole one.
    queue.writeBuffer(buffer, 0, new Float32Array(16), 2, 2);
    queue.writeBuffer(buffer, 0, new Uint8Array(16));
    queue.writeTexture({ texture }, new Uint8Array(256), { offset: 0, bytesPerRow: 16,
        rowsPerImage: 4 }, { width: 4, height: 4, depthOrArrayLayers: 1 });
    queue.submit([]);
    device.createBuffer({ size: 3 << 20, usage: 4, mappedAtCreation: true });
    queue.submit([]);
    device.createBuffer({ size: 32, usage: 4, mappedAtCreation: true });
    assert.deepEqual(submits.map(({ staging, buffers, textures, spans, made })=>
        [staging, buffers, textures, spans, made]),
    [[1 << 20, 0, 0, 0, 1], [0, 24, 64, 336, 0], [3 << 20, 0, 0, 0, 1]]);
    assert.equal(left().staging, 32);
    const lines = submitsLine(submits).split('\n');
    assert.match(lines[0], /3 submits, 4\.0 MB in all/);
    assert.match(lines[1], /1 under way: 3\.0 MB at submit 2/);
    assert.match(lines[2], /2 under way: 3\.0 MB at submit 2/);
    assert.match(lines[3], /4 under way: 4\.0 MB at submit 2 \(staging 4\.0 in 2 buffers/);
});
