/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DFMT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

test('ColorFill produces bounded native stripes, including 16-bit channel formats', ()=>{
    const core = /** @type {any} */ (new WebAssembly.Instance(wasm, { gpu: Object.fromEntries(
        WebAssembly.Module.imports(wasm).map(m=>[m.name, assert.fail])) }).exports);
    for (const [gpu, expected] of [
        [1, [0xef, 0xbe, 0xad, 0xde]], [2, [0xad, 0xbe, 0xef, 0xde]],
        [4, [0x6d, 0x39, 0xf6, 0x39]], [14, [0x6d, 0x39]],
        [5, [0x6d, 0x39, 0xf6, 0x39, 0x7f, 0x3b, 0xf7, 0x3a]],
        [6, [...new Uint8Array(Float32Array.of(0xad/255).buffer)]],
        [15, [...new Uint8Array(Float32Array.of(0xad/255, 0xbe/255).buffer)]],
        [16, [...new Uint8Array(Float32Array.of(0xad/255, 0xbe/255, 0xef/255, 0xde/255).buffer)]],
    ])
    {
        const unit = core.fill_unit(gpu);
        assert.equal(unit, /** @type {any} */ (expected).length);
        const size = unit*27;
        const ptr = core.fill_color(gpu, 0xdeadbeef, size);
        assert.ok(ptr > 0);
        const actual = new Uint8Array(core.memory.buffer, ptr, size);
        assert.equal(actual.every((v, i)=>v === /** @type {any} */ (expected)[i % unit]), true);
        assert.equal(core.fill_color(gpu, 1, size-1), -1);
        assert.equal(core.fill_color(gpu, 1, core.texel_capacity()+unit), -1);
    }
    assert.equal(core.fill_color(3, 0, 4), -2);
});

test('partial ColorFill streams stripes from the same WASM memory with correct pitch', t=>{
    const { gpuDevice } = setup();
    /** @type {any[]} */
    const writes = [];
    const queue = { ...gpuDevice.queue, writeTexture(/** @type {any} */ to, /** @type {any} */ data, /** @type {any} */ layout, /** @type {any} */ extent){
        writes.push({ at: [...to.origin], buffer: data.buffer, pitch: layout.bytesPerRow,
            size: [...extent] });
    } };
    const p = createProbeSync({ ...gpuDevice, queue }, wasm, 16, 16);
    t.after(()=>p.destroy());
    p.createRenderTarget(17, 256, 265, D3DFMT.A16B16G16R16);
    p.colorFill(17, [0, 2, 256, 261], 0xdeadbeef);
    assert.deepEqual(writes.map(r=>r.size), [[256, 128], [256, 128], [256, 3]]);
    assert.deepEqual(writes.map(r=>r.at[1]), [2, 130, 258]);
    assert.ok(writes.every(r=>r.pitch === 2048 && r.buffer === p.input.buffer));
});

test('NULL color target with depth unbound does not begin a pass without attachments', t=>{
    const { gpuDevice } = setup();
    const p = createProbeSync(gpuDevice, wasm, 16, 16);
    t.after(()=>p.destroy());
    p.setDefaultSurfaces(1, 0);
    p.createRenderTarget(17, 16, 16, D3DFMT.NULL);
    new Uint32Array(p.input.buffer, p.input.byteOffset, 12).set([
        commandSlot('SetRenderTarget'), 16, 0, 17,
        commandSlot('Clear'), 32, 0, 0, 1, 0, 0x3f800000, 0]);
    assert.equal(p.replay(48), 2);
    p.flush();
    assert.equal(p.stats.submits, 0);
});
