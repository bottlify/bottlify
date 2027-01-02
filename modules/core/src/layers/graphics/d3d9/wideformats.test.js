/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The formats of sixteen and thirty-two bits a channel, through a whole device
 * over the recording GPU: what a texture of one puts on the queue, what a
 * target of one is made, cleared and drawn into as, and what a read-back of
 * one leaves in guest memory.
 *
 * The recording GPU keeps a half-float texture's bytes as clears and copies
 * move them, and paints nothing for a draw; so a read-back here reads the
 * clear, and what a draw is asked to do is read off the pipeline it is given.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { drawsSeen } from '../webgpu/internal/draws-seen.fixture.js';
import { D3DFMT, D3DPOOL, D3DRS, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } from './constants.js';
import { D3DBLEND, D3DCLEAR, D3DLOCK, D3DPT, D3DTA, D3DTOP, D3DTSS } from '../d3d8/constants.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';

import { D3DDECLTYPE, D3DDECLUSAGE } from './declaration.js';
import { fromHalf, toHalf } from '../../../system/floats.js';

const RAM_BASE = 0x40000000;
const RAM_SIZE = 4 << 20;

/** @type {{ format: number, gpu: string, channels: 1 | 2 | 4,
 *     stored: 'half' | 'float' | 'unorm16', name: string }[]} */
const WIDE = [
    { format: D3DFMT.A16B16G16R16F, gpu: 'rgba16float', channels: 4, stored: 'half',
        name: 'A16B16G16R16F' },
    { format: D3DFMT.G16R16F, gpu: 'rg16float', channels: 2, stored: 'half', name: 'G16R16F' },
    { format: D3DFMT.A32B32G32R32F, gpu: 'rgba16float', channels: 4, stored: 'float',
        name: 'A32B32G32R32F' },
    { format: D3DFMT.G32R32F, gpu: 'rg16float', channels: 2, stored: 'float', name: 'G32R32F' },
    { format: D3DFMT.A16B16G16R16, gpu: 'rgba16float', channels: 4, stored: 'unorm16',
        name: 'A16B16G16R16' },
    { format: D3DFMT.G16R16, gpu: 'rg16float', channels: 2, stored: 'unorm16', name: 'G16R16' },
    { format: D3DFMT.R16F, gpu: 'r16float', channels: 1, stored: 'half', name: 'R16F' },
    { format: D3DFMT.R32F, gpu: 'r16float', channels: 1, stored: 'float', name: 'R32F' },
];

/**
 * How the core marks a texture of so many channels to its shader, which reads those the format
 * lacks as one: green and blue, or blue (`d3d9-core/fixed.wgsl`, `kReads`).
 *
 * @type {Record<number, number>}
 */
const FILLED = { 1: 2, 2: 3, 4: 0 };

/** @param {'half' | 'float' | 'unorm16'} stored */
const channelBytes = stored=>(stored === 'float' ? 4 : 2);

/**
 * Channel values as a format stores them, red first.
 *
 * @param {'half' | 'float' | 'unorm16'} stored @param {number[]} values
 * @returns {Uint8Array}
 */
function storedBytes(stored, values){
    const view = new DataView(new ArrayBuffer(values.length * channelBytes(stored)));
    values.forEach((value, index)=>{
        if (stored === 'float')
        {
            view.setFloat32(index * 4, value, true);
        }
        else
        {
            view.setUint16(index * 2,
                stored === 'half' ? toHalf(value) : Math.round(value * 0xffff), true);
        }
    });
    return new Uint8Array(view.buffer);
}

/** @param {string[]} [features]  the optional features the device was made with */
function harness(features = []){
    const gpu = createFakeDevice({ features });
    const backend = createBackend({
        scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0,
    });
    const here = machineHere({ gpu, ramBytes: RAM_SIZE, base: RAM_BASE });
    let next = RAM_BASE;
    /** @type {string[]} */
    const reports = [];
    const d3d = here.createDirect3D9({ backend,
        allocate: (/** @type {number} */ bytes)=>{
            const address = next;
            next += bytes + 0x100;
            return address;
        },
        divergence: (/** @type {string} */ _api, /** @type {string} */ detail)=>
            reports.push(detail),
    });
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 4,
        backBufferHeight: 4, backBufferFormat: D3DFMT.X8R8G8B8,
    }, out), D3D_OK);
    const device = out.device;
    return {
        gpu,
        device,
        reports,
        /** @param {number} address @param {Uint8Array} bytes */
        write: (address, bytes)=>here.guest.setBytes(address, bytes),
        /** @param {number} address @param {number} length */
        read: (address, length)=>here.ram.slice(address - RAM_BASE,
            address - RAM_BASE + length),
        /** A surface's bytes as the program has them: by a lock, which waits for what is coming.
         * @param {any} surface @param {number} length */
        async locked(surface, length){
            /** @type {{ pBits?: number }} */
            const lock = {};
            assert.equal(await surface.LockRect(lock, null, D3DLOCK.READONLY), D3D_OK);
            const bytes = here.ram.slice(/** @type {number} */ (lock.pBits) - RAM_BASE,
                /** @type {number} */ (lock.pBits) - RAM_BASE + length);
            assert.equal(surface.UnlockRect(), D3D_OK);
            return bytes;
        },
        /** The texture the last draw reads. */
        sampled: ()=>drawsSeen(gpu).at(-1)?.textures.at(-1),
        /** A triangle of the one stage's texture, the frame presented. */
        async drawTextured(){
            assert.equal(device.SetTextureStageState(0, D3DTSS.COLOROP, D3DTOP.SELECTARG1),
                D3D_OK);
            assert.equal(device.SetTextureStageState(0, D3DTSS.COLORARG1, D3DTA.TEXTURE), D3D_OK);
            assert.equal(device.SetFVF(FVF.XYZRHW | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT)),
                D3D_OK);
            assert.equal(device.BeginScene(), D3D_OK);
            assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(84), 28),
                D3D_OK);
            assert.equal(device.EndScene(), D3D_OK);
            assert.equal(device.Present(), D3D_OK);
            await device.idle();
        },
    };
}

for (const { format, gpu, channels, stored, name } of WIDE)
{
    test(`${name}: a texture goes up to an ${gpu} as half floats, red first`, async()=>{
        const h = harness();
        const { device } = h;
        /** @type {{ texture?: any }} */
        const out = {};
        assert.equal(device.CreateTexture(2, 2, 1, 0, format, D3DPOOL.MANAGED, out), D3D_OK);
        // Every channel of every texel its own value, so a channel moved or a
        // texel misplaced arrives as another one.
        const values = Array.from({ length: 4 * channels }, (_, index)=>(index + 1) / 32);
        /** @type {{ pBits?: number }} */
        const locked = {};
        assert.equal(out.texture.LockRect(0, locked, null, 0), D3D_OK);
        h.write(/** @type {number} */ (locked.pBits), storedBytes(stored, values));
        assert.equal(out.texture.UnlockRect(0), D3D_OK);
        assert.equal(device.SetTexture(0, out.texture), D3D_OK);
        await h.drawTextured();

        const sampled = h.sampled();
        assert.equal(sampled.format, gpu);
        assert.deepEqual([...new Uint16Array(sampled.bytes.slice().buffer)], values.map(toHalf),
            'n/32 is a half exactly, whatever the format held it as');

        const narrowed = h.reports.filter(report=>report.includes(` of ${name} `));
        assert.equal(narrowed.some(report=>report.includes('half precision')), stored === 'float');
        assert.equal(narrowed.some(report=>report.includes('eleven significant bits')),
            stored === 'unorm16');
        assert.ok(!h.reports.some(report=>report.includes('lacks')),
            'a channel the format lacks is no longer a divergence');
        // Direct3D samples the channels the format lacks as one; the GPU's texture has zero there.
        const [last] = drawsSeen(h.gpu).slice(-1);
        const { code } = last.pipeline.fragment.module.descriptor;
        const [, reads] = /** @type {RegExpExecArray} */ (/kReads=array<vec4u,8>\(vec4u\((\d+)u/
            .exec(code));
        assert.equal(Number(reads) >> 17 & 3, FILLED[channels]);
        assert.equal(device.SetTexture(0, null), D3D_OK);
        out.texture.release();
    });

    test(`${name}: a target is cleared, blended into and read back as its own format`, async()=>{
        const h = harness();
        const { device } = h;
        /** @type {{ surface?: any }} */
        const back = {};
        assert.equal(device.GetRenderTarget(0, back), D3D_OK);
        /** @type {{ texture?: any }} */
        const out = {};
        assert.equal(device.CreateTexture(4, 4, 1, D3DUSAGE.RENDERTARGET, format,
            D3DPOOL.DEFAULT, out), D3D_OK);
        /** @type {{ surface?: any }} */
        const level = {};
        assert.equal(out.texture.GetSurfaceLevel(0, level), D3D_OK);
        assert.equal(device.SetRenderTarget(0, level.surface), D3D_OK);
        // Red 255, green 128, blue 0, alpha 128: a format with alpha keeps it.
        const colour = 0x80ff8000;
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, colour, 1, 0), D3D_OK);
        assert.equal(device.SetRenderState(D3DRS.ALPHABLENDENABLE, 1), D3D_OK);
        assert.equal(device.SetRenderState(D3DRS.SRCBLEND, D3DBLEND.SRCALPHA), D3D_OK);
        assert.equal(device.SetRenderState(D3DRS.DESTBLEND, D3DBLEND.INVSRCALPHA), D3D_OK);
        assert.equal(device.SetFVF(FVF.XYZRHW | FVF.DIFFUSE), D3D_OK);
        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(60), 20),
            D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        /** @type {{ surface?: any }} */
        const twin = {};
        assert.equal(device.CreateOffscreenPlainSurface(4, 4, format, D3DPOOL.SYSTEMMEM, twin),
            D3D_OK);
        assert.equal(await device.GetRenderTargetData(level.surface, twin.surface), D3D_OK);

        const pass = h.gpu.of('beginRenderPass').find((/** @type {any} */ call)=>
            call.descriptor.colorAttachments[0].view.texture.format === gpu);
        assert.ok(pass, `the target is an ${gpu}`);
        // One without alpha is read as opaque by the blend, whatever it was cleared with.
        channels === 4 && assert.ok(Math.abs(pass.descriptor.colorAttachments[0].clearValue.a
            - 128 / 255) < 1e-6);
        const pipeline = h.gpu.of('createRenderPipeline').find((/** @type {any} */ call)=>
            call.descriptor.fragment?.targets?.[0]?.format === gpu);
        assert.ok(pipeline, 'the draw has a pipeline for the target');
        assert.deepEqual(pipeline.descriptor.fragment.targets[0].blend.color,
            { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' });

        // What the clear left, through a half and into the format's own channels.
        const kept = [1, 128 / 255, 0, 128 / 255].slice(0, channels)
            .map(value=>fromHalf(toHalf(value)));
        const pixel = stored === 'half' ? storedBytes('half', kept)
            : stored === 'float' ? storedBytes('float', kept) : storedBytes('unorm16', kept);
        const read = await h.locked(twin.surface, 16 * pixel.length);
        for (let at = 0; at < 16; at++)
        {
            assert.deepEqual([...read.subarray(at * pixel.length, (at + 1) * pixel.length)],
                [...pixel], `pixel ${at}`);
        }
        twin.surface.release();
        assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
        back.surface.release();
        level.surface.release();
        out.texture.release();
    });
}

test('a lockable HDR target locks as its own format, and a stretch takes it to the screen',
    async()=>{
        const h = harness();
        const { device } = h;
        /** @type {{ surface?: any }} */
        const back = {};
        assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);
        /** @type {{ surface?: any }} */
        const hdr = {};
        assert.equal(device.CreateRenderTarget(4, 4, D3DFMT.A32B32G32R32F, true, hdr), D3D_OK);
        /** @type {{ surface?: any }} */
        const half = {};
        assert.equal(device.CreateRenderTarget(4, 4, D3DFMT.A16B16G16R16F, false, half), D3D_OK);
        assert.equal(device.SetRenderTarget(0, hdr.surface), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0x00ff0000, 1, 0), D3D_OK);
        /** @type {{ pBits?: number, Pitch?: number }} */
        const locked = {};
        assert.equal(await hdr.surface.LockRect(locked, null, 0), D3D_OK);
        assert.equal(locked.Pitch, 64);
        assert.deepEqual([...new Float32Array(h.read(/** @type {number} */ (locked.pBits), 16)
            .buffer)], [1, 0, 0, 0], 'red, and the alpha the clear gave');
        assert.equal(hdr.surface.UnlockRect(), D3D_OK);

        // Between two formats kept alike on the GPU a copy; to the back buffer a
        // draw, the tone-mapped scene's way to the screen.
        assert.equal(device.StretchRect(hdr.surface, null, half.surface, null, 0), D3D_OK);
        assert.equal(device.StretchRect(half.surface, null, back.surface, null, 2), D3D_OK);
        assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
        assert.equal(device.Present(), D3D_OK);
        await device.idle();
        const copy = h.gpu.of('copyTextureToTexture').find((/** @type {any} */ call)=>
            call.source.texture.format === 'rgba16float'
                && call.destination.texture.format === 'rgba16float');
        assert.ok(copy, 'A32B32G32R32F into A16B16G16R16F is a copy');
        assert.ok(drawsSeen(h.gpu).some(({ targets, textures })=>targets[0].format === 'bgra8unorm'
            && textures.includes(copy.destination.texture)),
        'A16B16G16R16F onto the back buffer is drawn');
        back.surface.release();
        hdr.surface.release();
        half.surface.release();
    });

/** What a device with float32-filterable and float32-blendable keeps 32-bit floats as. */
const WHOLE = [
    { format: D3DFMT.R32F, gpu: 'r32float', channels: 1, name: 'R32F' },
    { format: D3DFMT.G32R32F, gpu: 'rg32float', channels: 2, name: 'G32R32F' },
    { format: D3DFMT.A32B32G32R32F, gpu: 'rgba32float', channels: 4, name: 'A32B32G32R32F' },
];
const FLOAT32 = ['float32-filterable', 'float32-blendable'];

for (const { format, gpu, channels, name } of WHOLE)
{
    test(`${name}: on a device that filters and blends 32-bit floats, a texture keeps its bits`,
        async()=>{
            const h = harness(FLOAT32);
            const { device } = h;
            /** @type {{ texture?: any }} */
            const out = {};
            assert.equal(device.CreateTexture(2, 2, 1, 0, format, D3DPOOL.MANAGED, out), D3D_OK);
            // A shadow map's depth and the bias it is compared with: a half
            // steps by 0.0005 here and would lose the bias.
            const values = Array.from({ length: 4 * channels },
                (_, index)=>0.728 + index * 0.00005);
            /** @type {{ pBits?: number }} */
            const locked = {};
            assert.equal(out.texture.LockRect(0, locked, null, 0), D3D_OK);
            const bytes = storedBytes('float', values);
            h.write(/** @type {number} */ (locked.pBits), bytes);
            assert.equal(out.texture.UnlockRect(0), D3D_OK);
            assert.equal(device.SetTexture(0, out.texture), D3D_OK);
            await h.drawTextured();

            const sampled = h.sampled();
            assert.equal(sampled.format, gpu);
            assert.deepEqual([...sampled.bytes], [...bytes]);
            assert.ok(!h.reports.some(report=>report.includes(` of ${name} `)),
                'nothing is narrowed, so nothing is reported');
            assert.equal(device.SetTexture(0, null), D3D_OK);
            out.texture.release();
        });

    test(`${name}: on such a device a target is read back as the 32-bit floats it holds`,
        async()=>{
            const h = harness(FLOAT32);
            const { device } = h;
            /** @type {{ surface?: any }} */
            const back = {};
            assert.equal(device.GetRenderTarget(0, back), D3D_OK);
            /** @type {{ texture?: any }} */
            const out = {};
            assert.equal(device.CreateTexture(4, 4, 1, D3DUSAGE.RENDERTARGET, format,
                D3DPOOL.DEFAULT, out), D3D_OK);
            /** @type {{ surface?: any }} */
            const level = {};
            assert.equal(out.texture.GetSurfaceLevel(0, level), D3D_OK);
            assert.equal(device.SetRenderTarget(0, level.surface), D3D_OK);
            assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0x80ff8000, 1, 0), D3D_OK);
            /** @type {{ surface?: any }} */
            const twin = {};
            assert.equal(device.CreateOffscreenPlainSurface(4, 4, format, D3DPOOL.SYSTEMMEM,
                twin), D3D_OK);
            assert.equal(await device.GetRenderTargetData(level.surface, twin.surface), D3D_OK);

            assert.ok(h.gpu.of('beginRenderPass').some((/** @type {any} */ call)=>
                call.descriptor.colorAttachments[0].view.texture.format === gpu));
            // 128/255 as a float, not as the half it was narrowed to before.
            const pixel = storedBytes('float', [1, 128 / 255, 0, 128 / 255].slice(0, channels));
            const read = await h.locked(twin.surface, 16 * pixel.length);
            for (let at = 0; at < 16; at++)
            {
                assert.deepEqual([...read.subarray(at * pixel.length, (at + 1) * pixel.length)],
                    [...pixel], `pixel ${at}`);
            }
            twin.surface.release();
            assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
            back.surface.release();
            level.surface.release();
            out.texture.release();
        });
}

test('a narrow format\'s rows go up without the gap its pitch leaves', async()=>{
    // An L8 row of three texels takes four bytes (test_surface_alignment);
    // the texture is given the three, not the byte between rows.
    const h = harness();
    const { device } = h;
    /** @type {{ texture?: any }} */
    const out = {};
    assert.equal(device.CreateTexture(3, 2, 1, 0, D3DFMT.L8, D3DPOOL.MANAGED, out), D3D_OK);
    /** @type {{ pBits?: number, Pitch?: number }} */
    const locked = {};
    assert.equal(out.texture.LockRect(0, locked, null, 0), D3D_OK);
    assert.equal(locked.Pitch, 4);
    h.write(/** @type {number} */ (locked.pBits), Uint8Array.of(10, 20, 30, 0xee, 40, 50, 60, 0xee));
    assert.equal(out.texture.UnlockRect(0), D3D_OK);
    assert.equal(device.SetTexture(0, out.texture), D3D_OK);
    await h.drawTextured();
    const { bytes } = h.sampled();
    assert.deepEqual(Array.from({ length: 6 }, (_, texel)=>bytes[texel * 4]),
        [10, 20, 30, 40, 50, 60]);
});

test('a colour of a wide declaration type reaches the fixed-function stage red first', async()=>{
    // Wine's fixed_function_decl_test: a FLOAT4 colour (1, 0, 0, 0) draws red,
    // where a D3DCOLOR's bytes come blue first.
    const h = harness();
    const { device } = h;
    /** @type {{ declaration?: any }} */
    const made = {};
    assert.equal(device.CreateVertexDeclaration([
        { Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT3, Method: 0,
            Usage: D3DDECLUSAGE.POSITION, UsageIndex: 0 },
        { Stream: 0, Offset: 12, Type: D3DDECLTYPE.FLOAT4, Method: 0,
            Usage: D3DDECLUSAGE.COLOR, UsageIndex: 0 },
    ], made), D3D_OK);
    assert.equal(device.SetVertexDeclaration(made.declaration), D3D_OK);
    assert.equal(device.SetRenderState(D3DRS.LIGHTING, 0), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(84), 28), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    assert.equal(device.Present(), D3D_OK);
    await device.idle();
    const { vertex } = /** @type {any} */ (drawsSeen(h.gpu).at(-1)).pipeline;
    // The core's shader turns a D3DCOLOR's round, and is told of one that is red first.
    assert.equal(vertex.constants?.rgbaDiffuse, true);
    assert.ok(vertex.buffers[0].attributes.some((/** @type {any} */ one)=>
        one.format === 'float32x4' && one.offset === 12));
    made.declaration.release();
});
