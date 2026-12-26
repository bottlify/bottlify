/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../cache/testing.fixture.js';
import { buffersHeldLine } from './buffer-totals.js';
import { createBackend } from './webgpu/backend.js';
import { createFakeDevice } from './webgpu/internal/fake-device.fixture.js';

test('the buffers held are told by their labels: what their owners have, and our room past it', ()=>{
    const gpu = createFakeDevice({ quiet: true });
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{} });
    // A store of 1.5 MiB in a room of 2, as OpenGL makes one that grew.
    const store = new Uint8Array(3 << 19);
    backend.createDynamicBuffer({ label: 'gl-buffer:7', size: 2 << 20, usage: 0x28,
        source: ()=>store, sourceSize: ()=>store.length });
    backend.createDynamicBuffer({ label: 'gl-buffer:12', size: 1 << 20, usage: 0x28 });
    backend.createDynamicBuffer({ label: 'scratch', size: 1 << 19, usage: 0x28 });
    assert.equal(buffersHeldLine(backend.diagnostics()),
        'all 3: 3.00 MiB asked, 0.50 past it, 0.00 spare; '
        + 'gl-buffer:N 2: 2.50 MiB asked, 0.50 past it, 0.00 spare; '
        + 'scratch 1: 0.50 MiB asked, 0.00 past it, 0.00 spare');
    assert.match(buffersHeldLine(null), /^all 0:/);
});
