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
import { D3DFMT, FORMAT_INFO } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

function depthProbe(){
    /** @type {any[]} */
    const log = [];
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
        [m.name, (/** @type {any[]} */ ...args)=>log.push([m.name, ...args])]));
    const core = /** @type {any} */ (new WebAssembly.Instance(wasm, { gpu }).exports);
    assert.equal(core.reset(16, 16), 0);
    /** @param {string} name @param {...any} args */
    const call = (name, ...args)=>{
        const words = Uint32Array.of(commandSlot(name), 8 + args.length*4, ...args);
        new Uint32Array(core.memory.buffer, core.input(), words.length).set(words);
        return core.replay(words.byteLength);
    };
    return { core, call, log };
}

for (const [name, gpuFormat, unit, webgpu] of [
    ['D24S8', 3, 4, 'depth24plus-stencil8'], ['D24X8', 12, 4, 'depth24plus'],
    ['D16', 13, 2, 'depth16unorm'], ['INTZ', 3, 4, 'depth24plus-stencil8'],
])
{
    test(name + ' matches JS depth metadata and copies only a matching whole surface', ()=>{
        const { core, call, log } = depthProbe();
        const fmt = /** @type {any} */ (D3DFMT)[name];
        assert.equal(FORMAT_INFO[fmt].depth, true);
        assert.equal(FORMAT_INFO[fmt].bytesPerPixel, unit);
        assert.equal(core.default_depth_format(fmt), gpuFormat);
        assert.equal(core.default_surfaces(1, 2), 0);
        const ptr = core.create_image(3, 16, 16, 1, 1, 2, 2, fmt, 0, 0);
        assert.ok(ptr > 0);
        const desc = new Uint32Array(core.memory.buffer, ptr, 14);
        assert.equal(desc[8], gpuFormat);
        assert.equal(desc[10], unit);
        assert.ok(core.surface_level(4, 3, 0, 0) > 0);
        assert.equal(call('SetDepthStencilSurface', 4), 1);
        assert.equal(call('SetRenderTarget', 0, 4), -1);
        assert.equal(call('SetTexture', 0, 3), 1);
        assert.equal(call('StretchRect', 4, 0, 1, 0, 0), -1);
        assert.equal(call('StretchRect', 4, 1, 2, 0, 0, 0, 0, 8, 8, 0, 0, 0, 0), -1);
        assert.equal(log.length, 0);
        assert.equal(call('StretchRect', 4, 0, 2, 0, 0), 1);
        assert.equal(log.filter(c=>c[0] === 'stretch').length, 1);
    });
    test(name + ' allocates the expected default depth attachment and clears it', t=>{
        const { gpuDevice } = setup();
        /** @type {any[]} */
        const textures = [];
        const probe = createProbeSync({ ...gpuDevice, createTexture(/** @type {any} */ desc){
            textures.push(desc);
            return gpuDevice.createTexture(desc);
        } }, wasm, 16, 16, { autoDepthFormat: /** @type {any} */ (D3DFMT)[name] });
        t.after(()=>probe.destroy());
        assert.equal(textures.at(-1).format, webgpu);
        probe.setDefaultSurfaces(1, 2);
        new Uint32Array(probe.input.buffer, probe.input.byteOffset, 8).set([
            commandSlot('Clear'), 32, 0, 0, 3, 0, 0x3f800000, 0]);
        assert.equal(probe.replay(32), 1);
        probe.flush();
        probe.reset(16, 16, true, false, D3DFMT.D16);
        assert.equal(textures.at(-1).format, 'depth16unorm');
    });
}

test('D3D9Ex D24S8 sampled texture does not gain render or depth attachment usage', ()=>{
    const { core, call } = depthProbe();
    assert.ok(core.create_image(7, 16, 16, 1, 1, 2, 0, D3DFMT.D24S8, 0, 0) > 0);
    assert.ok(core.surface_level(8, 7, 0, 0) > 0);
    assert.equal(call('SetTexture', 0, 7), 1);
    assert.equal(call('SetDepthStencilSurface', 8), -1);
    assert.equal(call('SetRenderTarget', 0, 8), -1);
    assert.equal(core.create_image(9, 16, 16, 1, 1, 2, 1, D3DFMT.D16, 0, 0), -2);
    assert.equal(core.create_image(9, 16, 16, 1, 1, 2, 2, D3DFMT.D32, 0, 0), -2);
});

test('INTZ returns a scalar depth in every channel instead of a shadow comparison', ()=>{
    const { core } = depthProbe();
    const tokens = Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0xb02f0000,
        0x0200001f, 0x90000000, 0xa00f0803, 0x03010042, 0x800f0000, 0xb0e40000, 0xa0e40803,
        0x02000001, 0x800f0800, 0x80e40000, 0xffff);
    new Uint32Array(core.memory.buffer, core.token_input(), tokens.length).set(tokens);
    const style = new Uint32Array(core.memory.buffer, core.style_input(), 16);
    for (const mode of [1, 64])
    {
        style[3] = mode;
        const length = core.compile_shader(tokens.length, 0x10000);
        assert.ok(length > 0);
        const code = new TextDecoder().decode(new Uint8Array(core.memory.buffer,
            core.wgsl(), length));
        assert.match(code, /tex3:texture_depth_2d/);
        if (mode === 1)
        {
            assert.match(code, /sampler_comparison/);
            assert.match(code, /textureSampleCompareLevel/);
        }
        else
        {
            assert.match(code, /samp3:sampler;/);
            assert.ok(code.includes('vec4f(textureSampleLevel(tex3,samp3,s0.xy/s0.w,0))'));
        }
    }
});
