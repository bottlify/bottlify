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
import { D3D7_COMMANDS } from '../../modules/core/src/layers/graphics/d3d7/commands.js';
import { createDirect3D7 } from '../../modules/core/src/layers/graphics/d3d7/device.js';
import { DEVICE_IDS } from '../../modules/core/src/layers/graphics/d3d7/constants.js';
import { createDirectDraw }
    from '../../modules/core/src/layers/graphics/ddraw/objects.reference.fixture.js';
import { DDSD_CAPS, DDSD_WIDTH, DDSD_HEIGHT, DDSCAPS_3DDEVICE, DDSCL_NORMAL,
    DDSCAPS_TEXTURE, DDSD_PIXELFORMAT, DDCKEY_SRCBLT, DDPF_RGB, DDPF_ALPHAPIXELS,
    DDSCAPS_OFFSCREENPLAIN } from '../../modules/core/src/layers/graphics/ddraw/constants.js';
import { D3D8_COMMANDS } from '../../modules/core/src/layers/graphics/d3d8/commands.js';
import { createDirect3D8 } from '../../modules/core/src/layers/graphics/d3d8/device.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { sevenServices } from '../../modules/core/src/layers/graphics/d3d9-core/live/seven.mjs';
import { eightRoot } from '../../modules/core/src/layers/graphics/d3d9-core/legacy.mjs';
import { testSpanSets } from '../../modules/core/src/system/byte-spans.fixture.js';

const edge = 64;
const base = 0x40000000;

/** @param {any} gpu @param {any} texture */
async function pixels(gpu, texture){
    const staging = gpu.createBuffer({ size: edge * edge * 4,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = gpu.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow: edge * 4 },
        [edge, edge]);
    gpu.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const bytes = new Uint32Array(staging.getMappedRange().slice(0));
    staging.destroy();
    return bytes;
}

/** @param {number} seed @param {number} version @param {any} set */
function program(seed, version, set){
    let state = seed;
    const next = ()=>state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    /** @type {number[]} */
    const words = [];
    /** @param {string} name @param {number[]} args */
    const record = (name, args)=>words.push(set.commandSlot(name), 8 + args.length * 4, ...args);
    record('BeginScene', []);
    record('Clear', [0, 0, 1, 0xff000000, 0x3f800000, 0]);
    record('SetRenderState', [22, 1]);
    record('SetRenderState', [137, 0]);
    record('SetRenderState', [7, 0]);
    if (version === 8)
    {
        record('SetVertexShader', [0x44]);
    }
    for (let i = 0; i < 12; i++)
    {
        const vertices = new Float32Array(15);
        const bits = new Uint32Array(vertices.buffer);
        const x = next() % 48, y = next() % 48, size = 6 + next() % 10;
        vertices.set([x, y, 0.4, 1, 0, x + size, y, 0.4, 1, 0, x, y + size, 0.4, 1, 0]);
        bits[4] = bits[9] = bits[14] = next() | 0xff000000;
        if (version === 8)
        {
            record('DrawPrimitiveUP', [4, 1, 1, 20, ...bits]);
        }
        else
        {
            record('DrawPrimitive', [4, 0x44, 1, 3, 0, ...bits]);
        }
    }
    if (version === 8)
    {
        record('SetStreamSource', [0, 1, 20]);
        record('DrawPrimitive', [4, 0, 1]);
    }
    else
    {
        record('DrawPrimitiveVB', [4, 1, 0, 3, 0]);
    }
    record('EndScene', []);
    return new Uint8Array(new Uint32Array(words).buffer);
}

/** @param {string} message */
function fail(message){
    throw new Error(message);
}

/** @param {any} gpu @param {any} module @param {number} version @param {number} seed */
async function frame(gpu, module, version, seed){
    const set = version === 7 ? D3D7_COMMANDS : D3D8_COMMANDS;
    /** @param {any} device @param {number} w @param {number} h @param {any} opts */
    const create = (device, w, h, opts)=>createProbeSync(device, module, w, h, opts);
    let texture;
    let cursor = base;
    const ram = new Uint8Array(1 << 20);
    const backend = createBackend({ device: gpu, queue: gpu.queue, scratches: testScratch,
        presentTo: ({ surface })=>{ texture = surface.texture; }, now: ()=>performance.now() });
    const services = { ...deviceRooms(), backend, guest: portOver(ram, {}, 4, base),
        createSampler: (/** @type {any} */ desc)=>gpu.createSampler(desc),
        allocate: (/** @type {number} */ size)=>{
            const at = cursor;
            cursor += size + 256;
            return at;
        },
        gpuDevice: gpu, watchWrites: ()=>({ sets: testSpanSets, take: ()=>[], brought: ()=>0 }),
        divergence: (/** @type {string} */ api, /** @type {string} */ reason)=>fail(api + reason),
    };
    /** @type {any} */
    const out = {};
    const answers = [];
    let surface, buffer, keyed;
    if (version === 7)
    {
        const draw = createDirectDraw({ version: 7, screenWidth: edge, screenHeight: edge,
            allocate: services.allocate });
        draw.setCooperativeLevel(0x10044, DDSCL_NORMAL);
        const made = draw.createSurface({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
            caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: edge, height: edge });
        surface = made.surface;
        const pixelFormat = { size: 32, flags: DDPF_RGB | DDPF_ALPHAPIXELS, bitCount: 32,
            fourCC: 0, redMask: 0xff0000, greenMask: 0xff00, blueMask: 255, alphaMask: 0xff000000 };
        keyed = draw.createSurface({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
            caps: DDSCAPS_TEXTURE | DDSCAPS_OFFSCREENPLAIN, width: 2, height: 2, pixelFormat
        }).surface;
        if (!keyed)
        {
            throw new Error('Could not create the color key texture');
        }
        const color = 0xffa0b000 + seed;
        const texels = new Uint32Array(4).fill(color);
        services.guest.setBytes(keyed.buffer, new Uint8Array(texels.buffer));
        answers.push(keyed.setColorKey(DDCKEY_SRCBLT, { low: color, high: color }));
        const root = createDirect3D7(draw, module ? sevenServices(services, create) : services);
        const result = root.createDevice(DEVICE_IDS.TNLHAL, surface);
        answers.push(made.hr, result.hr);
        out.device = result.device;
        const vertices = root.createVertexBuffer({ caps: 0, fvf: 0x44, numVertices: 3 });
        answers.push(vertices.hr);
        buffer = vertices.buffer;
    }
    else
    {
        const root = module ? eightRoot(services, create) : createDirect3D8(services);
        answers.push(root.CreateDevice({ swapEffect: 1, backBufferCount: 1,
            backBufferWidth: edge, backBufferHeight: edge, backBufferFormat: 22 }, out));
        answers.push(out.device.CreateVertexBuffer(60, 0, 0x44, 1, out));
        buffer = out.buffer;
    }
    const device = out.device;
    /** @type {any} */
    const lock = {};
    answers.push(surface ? buffer.Lock(0, lock) : buffer.Lock(0, 60, lock, 0));
    const tail = Float32Array.of(54, 54, 0, 1, 0, 63, 54, 0, 1, 0, 54, 63, 0, 1, 0);
    const bits = new Uint32Array(tail.buffer);
    bits[4] = bits[9] = bits[14] = 0xff00ff00 | seed;
    services.guest.setBytes(lock.data ?? lock.pBits, new Uint8Array(tail.buffer));
    answers.push(buffer.Unlock());
    const count = device.commands(program(seed, version, set), [buffer]);
    if (count !== (version === 8 ? 21 : 19))
    {
        fail('Incomplete replay ' + count);
    }
    // A direct draw following a ring must see the same state and target.
    answers.push(device.BeginScene());
    const face = Uint16Array.of(0, 1, 2);
    const indices = new Uint8Array(face.buffer);
    tail[0] = tail[10] = 2;
    tail[5] = 11;
    const vertices = new Uint8Array(tail.buffer);
    answers.push(surface ? device.DrawIndexedPrimitive(4, 0x44, vertices, 3, indices, 3)
        : device.DrawIndexedPrimitiveUP(4, 0, 3, 1, indices, 101, vertices, 20));
    if (keyed)
    {
        answers.push(device.SetTexture(0, keyed));
        for (const enabled of [0, 1])
        {
            const x = 20 + 12 * enabled;
            const data = Float32Array.of(x, 54, 0, 1, 0, 0, 0, x + 10, 54, 0, 1, 0, 1, 0,
                x, 63, 0, 1, 0, 0, 1);
            const colors = new Uint32Array(data.buffer);
            colors[4] = colors[11] = colors[18] = 0xffffffff;
            answers.push(device.SetRenderState(41, enabled),
                device.DrawPrimitive(4, 0x144, new Uint8Array(data.buffer), 3));
        }
        answers.push(device.SetTexture(0, null));
        keyed.release();
    }
    answers.push(device.EndScene());
    /** @type {any} */
    const viewport = {}, state = {};
    answers.push(device.GetViewport(viewport), device.GetRenderState(22, state));
    if (surface)
    {
        await device.present(surface.buffer);
    }
    else
    {
        answers.push(device.Present());
    }
    await device.idle();
    if (module && device.countedBy?.stats.draws !== (surface ? 16 : 14))
    {
        fail('Missing Rust draws ' + JSON.stringify(device.diagnostics()));
    }
    const image = await pixels(gpu, texture);
    if (surface && !module && (image[56 * edge + 22] !== 0xffa0b000 + seed
        || image[56 * edge + 34] === 0xffa0b000 + seed))
    {
        fail('Colour key control pixels missing ' + image[56 * edge + 22].toString(16));
    }
    if (answers.some(code=>code !== 0) || image.every(pixel=>pixel === image[0]))
    {
        fail('Rejected command or blank reference, seed ' + seed);
    }
    answers.push(buffer.release(), device.release());
    return { image, ram, answers: JSON.stringify([answers, viewport, state, lock]) };
}

export async function run(){
    const adapter = await navigator.gpu.requestAdapter();
    const gpu = await adapter.requestDevice({ requiredLimits: gpuLimitsOf(adapter) });
    const module = await WebAssembly.compileStreaming(fetch('/d3d9.wasm'));
    const results = [];
    for (const version of [7, 8])
    {
        for (let seed = 1; seed <= 8; seed++)
        {
            gpu.pushErrorScope('validation');
            const js = await frame(gpu, null, version, seed);
            const rust = await frame(gpu, module, version, seed);
            const error = await gpu.popErrorScope();
            if (error || js.answers !== rust.answers || js.ram.some((v, i)=>v !== rust.ram[i]))
            {
                fail(error?.message ?? 'Output mismatch ' + version + ', seed ' + seed);
            }
            const different = js.image.filter((v, i)=>v !== rust.image[i]).length;
            results.push({ version, seed, different, pixels: js.image.length,
                bytes: js.ram.length });
        }
    }
    gpu.destroy();
    return { results };
}
