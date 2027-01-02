/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a level's load leaves of the GPU's memory as the game is played: large textures and buffers
 * go up, and then frames of play follow. What the load needed goes back, play asks for no buffer,
 * and every draw reads its constants.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { D3DPT } from '../d3d8/constants.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } from './constants.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from './declaration.js';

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
/** What uploads go through, of which one goes back after 120 submits it was not needed in. */
const ARENA = 2 * MIB, PLAYED = 9 * 120;

const ok = (/** @type {number} */ hr)=>assert.equal(hr, D3D_OK);

for (const compressedTextures of [true, false])
{
    test(`a level's load leaves the GPU no buffer that play does not need, textures ${
        compressedTextures ? 'kept in blocks' : 'decoded'}`, async()=>{
        const gpu = createFakeDevice();
        const here = machineHere({ gpu, ramBytes: 32 * MIB });
        const { queue } = gpu;
        /** What went up to the GPU's buffers: each draw's constants are its number. @type {Set<number>} */
        const constants = new Set();
        const { writeBuffer } = queue;
        queue.writeBuffer = (/** @type {Parameters<typeof writeBuffer>} */ ...args)=>{
            const [, , data, from = 0, size = data.byteLength - from] = args;
            const bytes = ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset + from, size)
                : new Uint8Array(data, from, size);
            // The vertices are all zero.
            new Float32Array(bytes.slice().buffer, 0, size >> 2)
                .forEach((/** @type {number} */ value)=>void constants.add(value));
            return writeBuffer.apply(queue, args);
        };
        /** The buffers the GPU has now, and how many were ever made. */
        const live = new Set();
        let buffers = 0;
        const { createBuffer } = gpu.device;
        gpu.device.createBuffer = (/** @type {any} */ descriptor)=>{
            const buffer = createBuffer.call(gpu.device, descriptor);
            const { destroy } = buffer;
            buffers++;
            live.add(buffer);
            buffer.destroy = ()=>{
                live.delete(buffer);
                return destroy.call(buffer);
            };
            return buffer;
        };
        const bytes = ()=>[...live].reduce((sum, one)=>sum + one.size, 0);
        let heap = 0x10000;
        const d3d = here.createDirect3D9({ compressedTextures,
            backend: createBackend({ scratches: testScratch, device: gpu.device, queue,
                presentTo: ()=>{}, now: ()=>0 }),
            allocate: (/** @type {number} */ length)=>{
                const at = heap;
                heap += (length + 0xfff) & ~0xfff;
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
        here.writing(out.pBits, 4 * MIB);
        ok(vertices.Unlock());
        ok(device.CreateTexture(2048, 2048, 1, 0, D3DFMT.DXT5, D3DPOOL.MANAGED, made));
        const { texture } = made;
        ok(texture.LockRect(0, out, null, 0));
        here.writing(out.pBits, 4 * MIB);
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
        for (const draws of [30000, 30000])
        {
            await frame(draws);
        }
        await device.idle();
        const loaded = bytes();
        assert.ok(loaded > 4 * MIB + 4 * ARENA, `the load held ${loaded}`);
        const play = async()=>{
            for (let shown = 0; shown < PLAYED; shown++)
            {
                await frame(40);
                await device.idle();
            }
        };
        await play();
        assert.ok(bytes() <= 4 * MIB + 2 * ARENA, `${bytes()} bytes are left`);
        const before = buffers;
        await play();
        assert.equal(buffers, before, 'play asks for no buffer');
        const missing = Array.from({ length: drawn }, (_, k)=>k + 1)
            .filter(number=>!constants.has(number));
        assert.deepEqual(missing.slice(0, 5), [], `${missing.length} of ${drawn} draws' constants`);
        assert.deepEqual(gpu.errors, []);
    });
}
