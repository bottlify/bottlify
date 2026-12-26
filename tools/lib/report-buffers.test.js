/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackend } from '../../modules/core/src/layers/graphics/webgpu/backend.js';
import { createFakeDevice } from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { testScratch } from '../../modules/core/src/layers/cache/testing.fixture.js';
import { buffersOf, byKind, describeKinds } from './report-buffers.mjs';

test('a report\'s buffers are told by their labels, and what a later one has more', ()=>{
    const gpu = createFakeDevice({ quiet: true });
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{} });
    const make = (/** @type {string} */ label, /** @type {number} */ size)=>
        backend.createDynamicBuffer({ label, size, usage: 0x28 });
    const report = ()=>JSON.parse(JSON.stringify({ graphics: [{
        backend: backend.diagnostics() }] }));
    make('gl-buffer:1', 1 << 20);
    const before = byKind(buffersOf(report()));
    make('gl-buffer:22', 2 << 20);
    make('scratch', 1 << 20);
    const after = byKind(buffersOf(report()));
    assert.deepEqual([...after].map(([name, { count, asked }])=>[name, count, asked]),
        [['gl-buffer:N', 2, 3 << 20], ['scratch', 1, 1 << 20]]);
    const more = describeKinds(after, before);
    assert.match(more[1], /^ +2 +3\.00 .* all$/);
    assert.match(more[2], /^ +1 +2\.00 .* gl-buffer:N$/);
});

test('a report with no buffer in it is not measured', ()=>{
    assert.deepEqual(describeKinds(byKind(buffersOf({ graphics: [] }))),
        ['not measured: the report lists no buffer']);
});
