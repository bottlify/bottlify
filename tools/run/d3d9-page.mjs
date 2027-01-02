/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testScratch } from '../../modules/core/src/layers/cache/testing.fixture.js';
import { deviceRooms } from '../../modules/core/src/layers/graphics/device-rooms.fixture.js';
import { portOver } from '../../modules/core/src/layers/memory/pointers.fixture.js';
import { createBackend } from '../../modules/core/src/layers/graphics/webgpu/backend.js';
import { gpuLimitsOf } from '../../modules/core/src/layers/graphics/webgpu/features.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { D3DFMT, D3DSWAPEFFECT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { runCommands } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { edge, scenes as inlineScenes, background } from './d3d9-scenes.mjs';
import { stageScenes } from './d3d9-stage-scenes.mjs';
import { flatScenes } from './d3d9-flat-scenes.mjs';
import { textureScenes } from './d3d9-texture-scenes.mjs';
import { samplerScenes } from './d3d9-sampler-scenes.mjs';
import { resourceScenes } from './d3d9-resource-scenes.mjs';
import { blendScenes, oldLightScene } from './d3d9-xyzb-scenes.mjs';
import { bufferScenes } from './d3d9-buffer-scenes.mjs';

/** @param {any} gpu @param {any} rust */
function reference(gpu, rust){
    let texture;
    const backend = createBackend({ device: gpu, queue: gpu.queue, scratches: testScratch,
        presentTo: ({ surface })=>{ texture = surface.texture; }, now: ()=>performance.now() });
    let cursor = 0x40000000;
    const ram = new Uint8Array(8 << 20);
    const d3d = createDirect3D9({ ...deviceRooms(), backend,
        vertexShaderVersion: { major: 3, minor: 0 }, pixelShaderVersion: { major: 3, minor: 0 },
        guest: portOver(ram, {}, 4, cursor),
        createSampler: descriptor=>gpu.createSampler(descriptor),
        allocate: size=>{
            const result = cursor;
            cursor += size + 256;
            if (cursor > 0x40000000 + ram.length)
            {
                throw new Error('D3D9 fixture ran out of guest memory');
            }
            return result;
        } });
    /** @type {any} */
    const out = {};
    const hr = d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: edge, backBufferHeight: edge, backBufferFormat: D3DFMT.A8R8G8B8,
        enableAutoDepthStencil: true, autoDepthStencilFormat: D3DFMT.D24S8 }, out);
    if (hr !== 0)
    {
        throw new Error('JS CreateDevice failed, HRESULT ' + hr);
    }
    const scenes = [...blendScenes(rust), ...inlineScenes,
        ...bufferScenes(out.device, ram, 0x40000000, rust),
        ...stageScenes(out.device, rust), ...flatScenes(out.device, rust),
        ...resourceScenes(out.device, ram, 0x40000000, rust),
        ...samplerScenes(out.device, ram, 0x40000000, rust),
        ...textureScenes(out.device, ram, 0x40000000, rust), oldLightScene(rust)];
    /** @param {any} scene */
    const js = async scene=>{
        texture = null;
        const { bytes, calls: wanted } = scene.reference ?? scene;
        const calls = runCommands(out.device, bytes, scene.objects ?? [], (name, status)=>{
            throw new Error(name + ' refused, HRESULT ' + status);
        });
        if (calls !== wanted || out.device.Present() !== 0)
        {
            throw new Error('JS replay or Present failed for ' + scene.name);
        }
        await out.device.idle();
        if (!texture)
        {
            throw new Error('Missing reference frame for ' + scene.name);
        }
        return texture;
    };
    return { js, scenes };
}

/** @param {any} gpu @param {any} texture */
async function read(gpu, texture){
    const staging = gpu.createBuffer({ size: edge * edge * 4,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = gpu.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow: edge * 4 },
        [edge, edge]);
    gpu.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8ClampedArray(staging.getMappedRange().slice(0));
    staging.destroy();
    if (texture.format === 'bgra8unorm')
    {
        for (let i = 0; i < bytes.length; i += 4)
        {
            [bytes[i], bytes[i + 2]] = [bytes[i + 2], bytes[i]];
        }
    }
    else if (texture.format !== 'rgba8unorm')
    {
        throw new Error('Unknown readback format ' + texture.format);
    }
    return bytes;
}

/** @param {any} scene @param {any} expected @param {any} actual */
function compare(scene, expected, actual){
    // A skipped draw in both implementations must not make an MRT test pass.
    const center = 4 * (edge / 2 * edge + edge / 2);
    if (scene.center?.some((/** @type {any} */ value, /** @type {number} */ i)=>expected[center + i] !== value))
    {
        throw new Error('Unexpected reference center pixel for ' + scene.name + ': '
            + expected.slice(center, center + 4));
    }
    for (const { x, y, rgba } of scene.probes ?? [])
    {
        const offset = (y * edge + x) * 4;
        if (rgba.some((/** @type {any} */ v, /** @type {number} */ i)=>v !== expected[offset + i]))
        {
            throw new Error('Unexpected reference pixel for ' + scene.name + ' at ' + x + ',' + y
                + ': ' + expected.slice(offset, offset + 4));
        }
    }
    /** @type {any} */
    const row = { name: scene.name, commands: scene.calls, covered: 0, different: 0, maxDelta: 0 };
    const rgba = [background >> 16 & 255, background >> 8 & 255, background & 255, 255];
    for (let p = 0; p < expected.length; p += 4)
    {
        let delta = 0;
        let covered = false;
        for (let channel = 0; channel < 4; channel++)
        {
            const i = p + channel;
            covered ||= expected[i] !== rgba[channel];
            delta = Math.max(delta, Math.abs(expected[i] - actual[i]));
        }
        if (covered)
        {
            row.covered++;
        }
        if (delta)
        {
            row.different++;
            row.maxDelta = Math.max(row.maxDelta, delta);
            row.first ??= { x: p / 4 % edge, y: Math.floor(p / 4 / edge),
                js: [...expected.slice(p, p + 4)], rust: [...actual.slice(p, p + 4)] };
        }
    }
    if (!scene.equivalent && (row.covered === 0) !== (scene.name === 'clear'))
    {
        throw new Error('Unexpected reference coverage for ' + scene.name);
    }
    return row;
}

export async function run(){
    const adapter = await navigator.gpu.requestAdapter();
    // The game's raised limits cover interstage locations above the
    // portable default, including DEPTH at location 22 in Shader Model 3.
    const gpu = await adapter.requestDevice({ requiredLimits: gpuLimitsOf(adapter) });
    /** @type {any[]} */
    const errors = [];
    gpu.onuncapturederror = (/** @type {any} */ event)=>errors.push(event.error.message);
    /** @param {any} scene */
    const validate = async scene=>{
        const validation = await gpu.popErrorScope();
        if (validation || errors.length)
        {
            throw new Error(scene.name + ' ' + (validation?.message ?? errors[0]));
        }
    };
    const results = [];
    const wasm = await (await fetch('/d3d9.wasm')).arrayBuffer();
    gpu.pushErrorScope('validation');
    const rust = createProbeSync(gpu, await WebAssembly.compile(wasm), edge, edge);
    const { js, scenes } = reference(gpu, rust);
    const gallery = document.createElement('canvas');
    gallery.width = edge * 6;
    gallery.height = edge * Math.ceil(scenes.length / 3);
    /** @type {any} */
    const ctx = gallery.getContext('2d');
    document.body.append(gallery);
    for (const [i, scene] of scenes.entries())
    {
        scene.prepare?.();
        const expected = await read(gpu, await js(scene));
        const measurement = scene.name === 'short2-point' ? rust.createOcclusionQuery() : null;
        if (measurement)
        {
            rust.beginOcclusion(measurement);
        }
        rust.input.set(scene.bytes);
        if (rust.replay(scene.bytes.length, scene.ids) !== scene.calls)
        {
            throw new Error('Rust command count differs for ' + scene.name);
        }
        if (measurement)
        {
            rust.endOcclusion(measurement);
            const counted = await rust.occlusionResult(measurement, true).settled;
            if (!(counted > 0))
            {
                throw new Error('Expected non-empty occlusion result');
            }
            rust.stats.samples = counted;
        }
        const actual = await read(gpu, rust.texture);
        await validate(scene);
        /** @type {any} */
        const row = compare(scene, expected, actual);
        if (scene.equivalent)
        {
            gpu.pushErrorScope('validation');
            const direct = await read(gpu, await js(scene.equivalent));
            await validate(scene);
            row.equivalent = compare(scene.equivalent, direct, actual);
        }
        results.push(row);
        const x = i % 3 * edge * 2;
        const y = Math.floor(i / 3) * edge;
        ctx.putImageData(new ImageData(expected, edge), x, y);
        ctx.putImageData(new ImageData(actual, edge), x + edge, y);
        if (i + 1 < scenes.length)
        {
            gpu.pushErrorScope('validation');
        }
    }
    rust.destroy();
    const { maxInterStageShaderVariables } = gpu.limits;
    gpu.destroy();
    return { browser: navigator.userAgent,
        maxInterStageShaderVariables, width: edge, height: edge, results, rust: rust.stats,
        preview: gallery.toDataURL('image/png').split(',')[1] };
}
