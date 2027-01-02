/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page's side of the shader gate (`shader-gate.mjs`): a Direct3D 9 device over the core in
 * Rust, as a program has it, on a real GPU. Each shader is made, drawn into a target of floats and
 * read back.
 */

import { deviceRooms } from '../../modules/core/src/layers/graphics/device-rooms.fixture.js';
import { testScratch } from '../../modules/core/src/layers/cache/testing.fixture.js';
import { sharedGuest } from '../../modules/core/src/layers/graphics/remote/lending.fixture.js';
import { createBackend } from '../../modules/core/src/layers/graphics/webgpu/backend.js';
import { gpuFeaturesOf, gpuLimitsOf } from '../../modules/core/src/layers/graphics/webgpu/features.js';
import { D3DFMT, D3DSWAPEFFECT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { playedAtOnce, recordedDirect3D }
    from '../../modules/core/src/layers/graphics/remote/direct3d.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { playRust } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';

const BASE = 0x40000000;
const RAM_BYTES = 64 << 20;
/** The target's side; the pixel read is `DRAWN_PIXEL`, in its middle. */
const SIZE = 4;
const STRIDE = 64;
/** What the target holds where nothing is drawn: no channel is another's. */
const CLEARED = 0x3f5f7f9f;
const [POSITION, TEXCOORD, COLOUR, FLOAT4] = [0, 5, 10, 3];
const [CULLMODE, CLIPPLANEENABLE, CULL_NONE] = [22, 152, 1];
/** @type {[string, number][]} */
const BUMP_STATES = [['m00', 7], ['m01', 8], ['m10', 9], ['m11', 10], ['lscale', 22],
    ['loffset', 23]];
const CORNERS = [[-1, -1, 0.5, 1], [-1, 3, 0.5, 1], [3, -1, 0.5, 1]];

/** @param {number} hr @param {string} what */
const ok = (hr, what)=>{
    if (hr !== 0)
    {
        throw new Error(`${what} answers 0x${(hr >>> 0).toString(16)}`);
    }
};

async function open(){
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter)
    {
        throw new Error('no adapter');
    }
    const gpu = await adapter.requestDevice({ requiredFeatures: gpuFeaturesOf(adapter),
        requiredLimits: gpuLimitsOf(adapter) });
    /** @type {string[]} */
    const errors = [];
    gpu.onuncapturederror = (/** @type {any} */ event)=>errors.push(event.error.message);
    const module = await WebAssembly.compile(await (await fetch(new URL(
        '/src/layers/graphics/d3d9-core/d3d9.wasm', location.href))).arrayBuffer());
    const shared = await sharedGuest({ ramBytes: RAM_BYTES, base: BASE });
    const { guest } = shared;
    let cursor = BASE;
    const backend = createBackend({ device: gpu, queue: gpu.queue, scratches: testScratch,
        presentTo: ()=>{}, now: ()=>performance.now() });
    const services = { ...deviceRooms(), backend, gpuDevice: gpu, guest,
        watchWrites: shared.watchWrites, lastWrite: shared.lastWrite, holdPages: shared.holdPages,
        vertexShaderVersion: { major: 3, minor: 0 }, pixelShaderVersion: { major: 3, minor: 0 },
        createSampler: (/** @type {any} */ descriptor)=>gpu.createSampler(descriptor),
        allocate: (/** @type {number} */ size)=>{
            const at = cursor;
            cursor += size + 255 & ~255;
            return at;
        } };
    const played = playRust({ ...services, writeBack: shared.raw.setBytes,
        borrower: shared.borrower }, (/** @type {any} */ device, /** @type {number} */ width,
        /** @type {number} */ height, /** @type {any} */ options)=>createProbeSync(device, module,
        width, height, options), (/** @type {any} */ status)=>{
        const what = status.error ?? (status.refusedDraw ? JSON.stringify(status.refusedDraw) : '');
        what && errors.push(`the core: ${what}`);
    });
    const root = recordedDirect3D(createDirect3D9, services, playedAtOnce(played, shared));
    /** @type {any} */
    const out = {};
    ok(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: SIZE, backBufferHeight: SIZE, backBufferFormat: D3DFMT.A8R8G8B8,
        windowed: true }, out, 0x40), 'CreateDevice');
    return { adapter, guest, errors, device: out.device, room: ()=>RAM_BYTES - (cursor - BASE) };
}

/** @param {Awaited<ReturnType<typeof open>>} opened */
function stand({ device, guest, errors }){
    /** @type {any} */
    const [declaration, target, back, vertices] = [{}, {}, {}, {}];
    const elements = [POSITION, TEXCOORD, COLOUR, TEXCOORD].map((Usage, at)=>({ Stream: 0,
        Offset: at * 16, Type: FLOAT4, Method: 0, Usage, UsageIndex: at === 3 ? 1 : 0 }));
    ok(device.CreateVertexDeclaration(elements, declaration), 'CreateVertexDeclaration');
    ok(device.SetVertexDeclaration(declaration.declaration), 'SetVertexDeclaration');
    ok(device.CreateRenderTarget(SIZE, SIZE, D3DFMT.A32B32G32R32F, false, target),
        'CreateRenderTarget');
    ok(device.CreateOffscreenPlainSurface(SIZE, SIZE, D3DFMT.A32B32G32R32F, 2, back),
        'CreateOffscreenPlainSurface');
    ok(device.CreateVertexBuffer(3 * STRIDE, 0, 0, 0, vertices), 'CreateVertexBuffer');
    ok(device.SetStreamSource(0, vertices.buffer, 0, STRIDE), 'SetStreamSource');
    ok(device.SetRenderTarget(0, target.surface), 'SetRenderTarget');
    ok(device.SetRenderState(CULLMODE, CULL_NONE), 'CULLMODE');
    /** @type {Map<string, any>} */
    const shaders = new Map();
    /** @param {string} stage @param {number[]} tokens @param {boolean} [kept] */
    const shaderOf = (stage, tokens, kept = false)=>{
        const key = `${stage} ${tokens}`;
        /** @type {any} */
        const made = { shader: shaders.get(key) };
        made.shader ?? ok(device[`Create${stage}Shader`](Uint32Array.from(tokens), made),
            `Create${stage}Shader`);
        kept && shaders.set(key, made.shader);
        return made.shader;
    };
    /** @param {any} lock @param {number[]} bytes @param {number} side */
    const write = (lock, bytes, side)=>{
        const row = bytes.length / side;
        for (let y = 0; y < side; y++)
        {
            guest.setBytes(lock.pBits + y * lock.Pitch,
                Uint8Array.from(bytes.slice(y * row, (y + 1) * row)));
        }
    };
    /** @param {any} texel  a `SamplerTexel` */
    const textureOf = ({ size, levels, format, dimension = '2d' })=>{
        /** @type {any} */
        const [made, lock] = [{}, {}];
        if (dimension === 'volume')
        {
            ok(device.CreateVolumeTexture(size, size, levels.length, 1, 0, format, 1, made),
                'CreateVolumeTexture');
            ok(made.texture.LockBox(0, lock), 'LockBox');
            levels.forEach((/** @type {number[]} */ bytes, /** @type {number} */ z)=>write({
                pBits: lock.pBits + z * lock.SlicePitch, Pitch: lock.RowPitch }, bytes, size));
            ok(made.texture.UnlockBox(0), 'UnlockBox');
            return made.texture;
        }
        ok(dimension === 'cube' ? device.CreateCubeTexture(size, 1, 0, format, 1, made)
            : device.CreateTexture(size, size, levels.length, 0, format, 1, made), 'CreateTexture');
        levels.forEach((/** @type {number[]} */ bytes, /** @type {number} */ at)=>{
            /** @type {any} */
            const out = {};
            ok(dimension === 'cube' ? made.texture.GetCubeMapSurface(at, 0, out)
                : made.texture.GetSurfaceLevel(at, out), 'GetSurfaceLevel');
            ok(out.surface.LockRect(lock), 'LockRect');
            write(lock, bytes, dimension === 'cube' ? size : size >> at);
            ok(out.surface.UnlockRect(), 'UnlockRect');
            out.surface.Release?.();
        });
        return made.texture;
    };
    /** @param {any} plan */
    return async plan=>{
        errors.length = 0;
        const given = Float32Array.from(CORNERS.flatMap(corner=>plan.vertex.flatMap(
            (/** @type {number[] | null} */ one)=>one ?? corner)));
        /** @type {any} */
        const lock = {};
        ok(vertices.buffer.Lock(0, 0, lock, 0), 'Lock');
        guest.setBytes(lock.pBits, new Uint8Array(given.buffer));
        ok(vertices.buffer.Unlock(), 'Unlock');
        for (const [stage, { floats, ints, bools }] of /** @type {[string, any][]} */ (
            Object.entries(plan.constants)))
        {
            ok(device[`Set${stage}ShaderConstantF`](0, Float32Array.from(floats),
                floats.length / 4), `Set${stage}ShaderConstantF`);
            ints && ok(device[`Set${stage}ShaderConstantI`](0, Int32Array.from(ints),
                ints.length / 4), `Set${stage}ShaderConstantI`);
            bools && ok(device[`Set${stage}ShaderConstantB`](0, Uint32Array.from(bools),
                bools.length), `Set${stage}ShaderConstantB`);
        }
        plan.planes.forEach((/** @type {number[]} */ plane, /** @type {number} */ at)=>
            ok(device.SetClipPlane(at, Float32Array.from(plane)), 'SetClipPlane'));
        ok(device.SetRenderState(CLIPPLANEENABLE, 2 ** plan.planes.length - 1), 'CLIPPLANEENABLE');
        plan.bump.forEach((/** @type {any} */ one, /** @type {number} */ stage)=>{
            for (const [name, state] of BUMP_STATES)
            {
                ok(device.SetTextureStageState(stage, state,
                    new Uint32Array(Float32Array.of(one[name]).buffer)[0]), 'SetTextureStageState');
            }
        });
        const textures = plan.texels.map(textureOf);
        textures.forEach((/** @type {any} */ texture, /** @type {number} */ at)=>{
            const sampler = plan.samplersFrom + at;
            ok(device.SetTexture(sampler, texture), 'SetTexture');
            const defaults = [[1, 1], [2, 1], [3, 1], [4, 0], [5, 2], [6, 2], [7, 0], [8, 0]];
            for (const [state, value] of [...defaults, ...plan.texels[at].states])
            {
                ok(device.SetSamplerState(sampler, state, value), 'SetSamplerState');
            }
        });
        /** @type {(number[] | null)[]} */
        const read = [];
        for (const [vertex, pixel] of plan.draws)
        {
            ok(device.SetVertexShader(shaderOf('Vertex', vertex, pixel !== plan.own)),
                'SetVertexShader');
            ok(device.SetPixelShader(shaderOf('Pixel', pixel, vertex !== plan.own)),
                'SetPixelShader');
            ok(device.Clear(0, null, 1, CLEARED, 1, 0), 'Clear');
            ok(device.BeginScene(), 'BeginScene');
            const drawn = device.DrawPrimitive(4, 0, 1);
            ok(device.EndScene(), 'EndScene');
            ok(drawn, 'DrawPrimitive');
            ok(await device.GetRenderTargetData(target.surface, back.surface),
                'GetRenderTargetData');
            /** @type {any} */
            const bits = {};
            ok(await back.surface.LockRect(bits, null, 16), 'LockRect');
            const pixelAt = bits.pBits + plan.pixel * (bits.Pitch + 16);
            const floats = [...new Float32Array(guest.snapshot(pixelAt, 16).slice().buffer)];
            ok(back.surface.UnlockRect(), 'UnlockRect');
            read.push(floats.every((value, at)=>Math.abs(value
                - (CLEARED >>> [16, 8, 0, 24][at] & 0xff) / 255) < 1e-6) ? null : floats);
        }
        textures.forEach((/** @type {any} */ texture, /** @type {number} */ at)=>{
            ok(device.SetTexture(plan.samplersFrom + at, null), 'SetTexture');
            texture.Release?.();
        });
        if (errors.length > 0)
        {
            throw new Error(errors.join('; '));
        }
        return read;
    };
}

/** @type {Promise<{ run: ReturnType<typeof stand>, info: any }> | null} */
let opened = null;
const begin = async()=>{
    const one = await open();
    const { vendor, architecture, description } = one.adapter.info ?? {};
    return { run: stand(one), info: { vendor, architecture, description } };
};

/** @param {any[]} plans */
export async function runShaders(plans){
    const { run: draw, info } = await (opened ??= begin());
    const results = [];
    for (const plan of plans)
    {
        try
        {
            results.push({ read: await draw(plan) });
        }
        catch (e){
            results.push({ error: e instanceof Error ? e.message : String(e) });
        }
    }
    return { adapter: info, results };
}
