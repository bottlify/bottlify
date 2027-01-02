/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a level's load leaves in the run's cache as the game is played: large textures and
 * buffers go up, the first frames wait for their pipelines, and then frames of play follow.
 * The rooms the load needed go back, play asks for none, and every draw reads its constants.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETTLE_FRAMES, createScratches } from '../../cache/scratch.js';
import { testCache } from '../../cache/testing.fixture.js';
import { D3DPT } from '../d3d8/constants.js';
import { sharedGuest } from '../remote/lending.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } from './constants.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from './declaration.js';
import { createDirect3D9 } from './device.js';
import { createRenderer } from '../d3d8/render.js';
import { createValuesInScript } from './values-in-script.fixture.js';

/** vs_2_0: dcl_position v0, dcl_texcoord v1, m4x4 oPos, v0, c0, mov oT0, v1. */
const VERTEX_SHADER = [0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x80000005,
    0x900f0001, 0x03000014, 0xc00f0000, 0x90e40000, 0xa0e40000, 0x02000001, 0xe00f0000,
    0x90e40001, 0x0000ffff];
/** ps_2_0: dcl t0.xy, dcl_2d s0, texld r0, t0, s0, mul r0, r0, c0, mov oC0, r0. */
const PIXEL_SHADER = [0xffff0200, 0x0200001f, 0x80000000, 0xb0030000, 0x0200001f, 0x90000000,
    0xa00f0800, 0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800, 0x03000005, 0x800f0000,
    0x80e40000, 0xa0e40000, 0x02000001, 0x800f0800, 0x80e40000, 0x0000ffff];
const MIB = 1 << 20;
const STRIDE = 20;

const ok = (/** @type {number} */ hr)=>assert.equal(hr, D3D_OK);

for (const compressedTextures of [true, false])
{
    test(`a level's load leaves nothing in the cache that play does not need, textures ${
        compressedTextures ? 'kept in blocks' : 'decoded'}`, async()=>{
        const shared = await sharedGuest({ ramBytes: 32 * MIB });
        const cache = await testCache({ budget: 256 * MIB, segmentBytes: 64 * MIB });
        const rooms = createScratches(cache.space('scratch').hold);
        const gpu = createFakeDevice({ quiet: true });
        const { queue } = gpu;
        const { createRenderPipelineAsync } = gpu.device;
        /** The pipelines a level's first frames wait for. @type {(() => void)[] | null} */
        let waiting = [];
        gpu.device.createRenderPipelineAsync = (/** @type {any} */ descriptor)=>{
            const build = ()=>createRenderPipelineAsync.call(gpu.device, descriptor);
            return waiting ? new Promise(done=>waiting?.push(()=>done(build()))) : build();
        };
        /** What went up to the GPU's buffers: each draw's constants are its number. @type {Set<number>} */
        const constants = new Set();
        const { writeBuffer } = queue;
        queue.writeBuffer = (/** @type {Parameters<typeof writeBuffer>} */ ...args)=>{
            const [, , data, from = 0, size = data.byteLength - from] = args;
            // The ring's writes start on a block's alignment; the vertices are all zero.
            new Float32Array(data.slice(from, from + size).buffer, 0, size >> 2)
                .forEach((/** @type {number} */ value)=>void constants.add(value));
            return writeBuffer.apply(queue, args);
        };
        let heap = 0x10000;
        const scratches = (/** @type {string} */ name)=>rooms.scratch(name);
        const d3d = createDirect3D9({ guest: shared.guest, direct3dValues: createValuesInScript,
            direct3dRenderer: createRenderer,
            watchWrites: shared.watchWrites,
            texelCache: cache.api.owner('texels'), compressedTextures, scratches,
            holds: rooms.hold,
            backend: createBackend({ scratches, device: gpu.device, queue, presentTo: ()=>{},
                now: ()=>0 }),
            createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
            allocate: (/** @type {number} */ bytes)=>{
                const at = heap;
                heap += (bytes + 0xfff) & ~0xfff;
                return at;
            } });
        /** @type {any} */
        const made = {};
        ok(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 64, backBufferHeight: 64, backBufferFormat: D3DFMT.X8R8G8B8 },
        made));
        const { device } = made;
        ok(device.CreateVertexBuffer(4 * MIB, D3DUSAGE.WRITEONLY, 0, D3DPOOL.DEFAULT, made));
        const vertices = made.buffer;
        /** @type {any} */
        const out = {};
        ok(vertices.Lock(0, 0, out, 0));
        shared.writing(out.pBits, 4 * MIB);
        ok(vertices.Unlock());
        ok(device.CreateTexture(2048, 2048, 1, 0, D3DFMT.DXT5, D3DPOOL.MANAGED, made));
        const { texture } = made;
        ok(texture.LockRect(0, out, null, 0));
        shared.writing(out.pBits, 4 * MIB);
        ok(texture.UnlockRect(0));
        ok(device.CreateVertexShader(VERTEX_SHADER, made));
        const vertexShader = made.shader;
        ok(device.CreatePixelShader(PIXEL_SHADER, made));
        const pixelShader = made.shader;
        ok(device.CreateVertexDeclaration([
            { Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT3, Method: 0,
                Usage: D3DDECLUSAGE.POSITION, UsageIndex: 0 },
            { Stream: 0, Offset: 12, Type: D3DDECLTYPE.FLOAT2, Method: 0,
                Usage: D3DDECLUSAGE.TEXCOORD, UsageIndex: 0 },
        ], made));
        const { declaration } = made;
        let drawn = 0;
        /** @param {number} draws */
        const frame = draws=>{
            ok(device.BeginScene());
            ok(device.SetVertexDeclaration(declaration));
            ok(device.SetVertexShader(vertexShader));
            ok(device.SetPixelShader(pixelShader));
            ok(device.SetTexture(0, texture));
            ok(device.SetStreamSource(0, vertices, 0, STRIDE));
            for (let draw = 0; draw < draws; draw++)
            {
                ok(device.SetVertexShaderConstantF(0, new Float32Array(16).fill(++drawn), 4));
                ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, draw * 3, 1));
            }
            ok(device.EndScene());
            return device.Present();
        };
        const first = [1, 2, 3, 4].map(()=>frame(2500));
        // As long as they wait, however many frames are shown, their draws keep their blocks.
        const later = Array.from({ length: 2 * SETTLE_FRAMES + 2 }, ()=>frame(2));
        const loaded = rooms.figures().heldBytes;
        assert.ok(loaded > 8 * MIB, `the load held ${loaded}`);
        const built = waiting;
        waiting = null;
        built.forEach(build=>build());
        await Promise.all([...first, ...later]);
        await device.idle();
        for (let shown = 0; shown < 3 * SETTLE_FRAMES; shown++)
        {
            await frame(40);
            await device.idle();
        }
        const { byName, spare, grows } = rooms.figures();
        assert.deepEqual(Object.keys(byName).sort(), ['d3d/uniforms', 'webgpu/uniforms']);
        assert.equal(byName['d3d/uniforms'].held, 1, 'one frame\'s arena');
        assert.ok(byName['d3d/uniforms'].bytes <= MIB / 4, `${byName['d3d/uniforms'].bytes}`);
        for (let shown = 0; shown < 3 * SETTLE_FRAMES; shown++)
        {
            await frame(40);
            await device.idle();
        }
        const after = rooms.figures();
        assert.deepEqual([after.grows, after.spare.asked], [grows, spare.asked],
            'play asks the cache for no room');
        const missing = Array.from({ length: drawn }, (_, k)=>k + 1)
            .filter(number=>!constants.has(number));
        assert.deepEqual(missing.slice(0, 5), [], `${missing.length} of ${drawn} draws' constants`);
        assert.deepEqual(gpu.errors, []);
    });
}
