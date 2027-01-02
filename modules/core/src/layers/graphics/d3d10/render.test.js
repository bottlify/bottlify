/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two kinds of test, kept apart on purpose, the way the other Direct3D
 * renderers keep them.
 *
 * **Byte-exact.** What this engine computes itself -- the clear colour, the
 * vertices it put on the queue, the viewport mapping -- is evaluated on the
 * processor with the software reference in `webgpu/internal/reference.js` and
 * a rasteriser here, and compared byte for byte against a stored image. No
 * tolerance. The pixel shader's colour is a constant the test knows; nothing
 * here runs a shader, so a shader that computes its colour is out of reach of
 * this kind of test and is pinned by the translator's tests instead.
 *
 * **Recorded commands.** What a GPU would do is checked by what it was asked
 * to do -- which pass, which pipeline with which descriptor, which bind group
 * entries, which draw -- through the recording device in
 * `webgpu/internal/fake-device.fixture.js`. Nothing here judges a frame by looking.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import {
    D3D10_BIND, D3D10_BLEND, D3D10_BLEND_OP, D3D10_CLEAR, D3D10_CPU_ACCESS, D3D10_CULL_MODE,
    D3D10_DRIVER_TYPE, D3D10_FILL_MODE, D3D10_FILTER, D3D10_MAP,
    D3D10_PRIMITIVE_TOPOLOGY, D3D10_QUERY, D3D10_RESOURCE_MISC, D3D10_SDK_VERSION,
    D3D10_TEXTURE_ADDRESS, D3D10_USAGE, D3D11_BIND_UNORDERED_ACCESS, D3D11_DSV_FLAG,
    D3D11_RESOURCE_MISC, D3D_FEATURE_LEVEL, DXGI_FORMAT, S_FALSE, S_OK,
} from './constants.js';
import { D3D10_ASYNC_GETDATA_DONOTFLUSH } from './queries.js';
import { D3D10CreateDeviceAndSwapChain, D3D11CreateDevice } from './device.js';
import { defaultSwapChainDesc } from './dxgi.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from './sm4.js';
import { COMPONENT_TYPE, SHADER_KIND, SYSTEM_VALUE } from './dxbc.js';
import {
    assemble, cb, colouredPixelShader, colouredVertexShader, dclConstantBuffer, dclInput,
    dclInputPs, dclInputSiv, dclOutput, dclOutputSiv, dclResource, dclSampler, dclTemps,
    indexedBy, l, ld, ldMs, lu, mov, o, passThroughVertexShader, quadDomainShader,
    quadHullShader, r, ret, s, sample, solidPixelShader, t, triangleGeometryShader, utof, v,
} from './shader-fixtures.js';
import { createBackend } from '../webgpu/backend.js';
import { QUIET_FRAMES } from '../webgpu/internal/shader-text.js';
import { boundAtDraws } from '../webgpu/internal/bound-at-draws.fixture.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { generationOf } from '../webgpu/internal/object-cache.js';
import { createFrameLatency } from '../webgpu/internal/latency.js';
import { bytesMadeIn } from '../opengl/allocation-by-file.fixture.js';
import {
    clear as referenceClear, createReferenceSurface, toBase64,
} from '../webgpu/internal/reference.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { testSpanSets } from '../../../system/byte-spans.fixture.js';

/**
 * Guest memory as the engine gives it: a bump heap, and a write watch at
 * page grain that a test marks by hand, as a store into a watched page does.
 */
function guestMemory(){
    const memory = new Uint8Array(1 << 20);
    let next = 0x10000;
    /** @type {Set<number>} */
    const written = new Set();
    return {
        memory,
        /** @param {number} address @param {Uint8Array} bytes  the program's store */
        store(address, bytes){
            memory.set(bytes, address);
            for (let page = address >>> 12; page <= (address + bytes.length - 1) >>> 12; page++)
            {
                written.add(page);
            }
        },
        storage: {
            allocate: (/** @type {number} */ bytes)=>{
                const at = next;
                next += (bytes + 0xfff) & ~0xfff;
                return at;
            },
            free: ()=>{},
            memory: portOver(memory),
            watchWrites: ()=>({
                sets: testSpanSets,
                take: (/** @type {number} */ address, /** @type {number} */ length)=>{
                    const pages = [...written].filter(page=>page >= address >>> 12
                        && page <= (address + length - 1) >>> 12);
                    pages.forEach(page=>written.delete(page));
                    return pages;
                },
            }),
        },
    };
}

/**
 * A device with a backend over the recording GPU, and a swap chain to present.
 *
 * @param {{ width?: number, height?: number, compressedTextures?: boolean,
 *           depthClipControl?: boolean, sampleCount?: number, format?: number,
 *           fake?: Parameters<typeof createFakeDevice>[0],
 *           frames?: import('../webgpu/internal/latency.js').FrameBound,
 *           guest?: import('./render.js').GuestStorage,
 *           liveDump?: import('./render.js').RenderServices['liveDump'] }} [options]
 */
function harness(options = {}){
    const gpu = createFakeDevice(options.fake);
    /** @type {any[]} */
    const presented = [];
    /** @type {string[]} */
    const divergences = [];
    const backend = createBackend({
        scratches: testScratch,
        device: gpu.device,
        queue: gpu.queue,
        presentTo: frame=>presented.push({ ...frame }),
        now: ()=>0,
    });
    const desc = defaultSwapChainDesc();
    desc.bufferDesc.width = options.width ?? 8;
    desc.bufferDesc.height = options.height ?? 8;
    desc.sampleDesc.count = options.sampleCount ?? 1;
    desc.bufferDesc.format = options.format ?? desc.bufferDesc.format;
    desc.outputWindow = 0x1234;
    /** @type {{ device?: any }} */
    const deviceOut = {};
    /** @type {{ swapChain?: any }} */
    const chainOut = {};
    assert.equal(D3D10CreateDeviceAndSwapChain(null, D3D10_DRIVER_TYPE.HARDWARE, null, 0,
        D3D10_SDK_VERSION, desc, chainOut, deviceOut, { ...deviceRooms(), backend,
            createSampler: descriptor=>({ kind: 'sampler', descriptor }),
            divergence: (api, detail)=>divergences.push(`${api}: ${detail}`),
            compressedTextures: options.compressedTextures,
            depthClipControl: options.depthClipControl,
            frames: options.frames,
            guest: options.guest,
            liveDump: options.liveDump,
        }), S_OK);
    const device = deviceOut.device;
    const swapChain = chainOut.swapChain;
    /** @type {{ buffer?: any }} */
    const held = {};
    assert.equal(swapChain.GetBuffer(0, '{9B7E4C04-342C-4106-A19F-4F2704F689F0}', held), S_OK);
    const backBuffer = held.buffer;
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateRenderTargetView(backBuffer, null, view), S_OK);

    return {
        gpu,
        backend,
        presented,
        divergences,
        device,
        swapChain,
        backBuffer,
        renderTargetView: view.view,
        width: desc.bufferDesc.width,
        height: desc.bufferDesc.height,
        /** Presents and waits for the frame to reach the queue. */
        async present(){
            assert.equal(swapChain.Present(0, 0), S_OK);
            await device.idle();
        },
    };
}

/** @param {number[]} floats */
const floatBytes = floats=>new Uint8Array(Float32Array.from(floats).buffer);

/**
 * Whether some divergence names the call. Read through a function so that an
 * earlier `deepEqual([], ...)` in the same test cannot narrow the list to
 * nothing for the checker.
 *
 * @param {ReturnType<typeof harness>} h
 * @param {string} call
 */
const diverged = (h, call)=>{
    /** @type {string[]} */
    const lines = h.divergences;
    return lines.some(line=>line.includes(call));
};

const POSITION_ELEMENT = Object.freeze({
    SemanticName: 'POSITION',
    SemanticIndex: 0,
    Format: DXGI_FORMAT.R32G32B32A32_FLOAT,
    InputSlot: 0,
    AlignedByteOffset: 0,
    InputSlotClass: 0,
    InstanceDataStepRate: 0,
});

/**
 * Binds everything a triangle needs: the vertices given, the pass-through
 * vertex shader, a solid pixel shader, a full viewport.
 *
 * @param {ReturnType<typeof harness>} h
 * @param {number[][]} clipPositions  x, y, z, w per vertex.
 * @param {number[]} rgba
 */
function bindTriangle(h, clipPositions, rgba){
    const { device } = h;
    /** @type {{ resource?: any }} */
    const vertices = {};
    assert.equal(device.CreateBuffer({
        ByteWidth: clipPositions.length * 16,
        Usage: D3D10_USAGE.IMMUTABLE,
        BindFlags: D3D10_BIND.VERTEX_BUFFER,
        CPUAccessFlags: 0,
        MiscFlags: 0,
    }, { pSysMem: floatBytes(clipPositions.flat()) }, vertices), S_OK);
    /** @type {{ layout?: any }} */
    const layout = {};
    assert.equal(device.CreateInputLayout([POSITION_ELEMENT], passThroughVertexShader(), layout),
        S_OK);
    /** @type {{ shader?: any }} */
    const vs = {};
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreateVertexShader(passThroughVertexShader(), vs), S_OK);
    assert.equal(device.CreatePixelShader(solidPixelShader(rgba), ps), S_OK);

    device.IASetInputLayout(layout.layout);
    device.IASetVertexBuffers(0, [vertices.resource], [16], [0]);
    device.IASetPrimitiveTopology(D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST);
    device.VSSetShader(vs.shader);
    device.PSSetShader(ps.shader);
    device.RSSetViewports([{
        TopLeftX: 0, TopLeftY: 0, Width: h.width, Height: h.height, MinDepth: 0, MaxDepth: 1,
    }]);
    device.OMSetRenderTargets([h.renderTargetView], null);
    return { vertices: vertices.resource, layout: layout.layout, vs: vs.shader, ps: ps.shader };
}

/**
 * The bytes the queue received for a buffer: the last write that covered it.
 *
 * @param {ReturnType<typeof harness>} h
 * @param {any} gpu
 */
function queuedBytes(h, gpu){
    const writes = h.gpu.of('writeBuffer').filter((/** @type {any} */ call)=>call.buffer === gpu);
    assert.ok(writes.length > 0, 'the buffer reached the queue');
    return writes[writes.length - 1].bytes;
}

/**
 * What each draw read of the first constant buffer of its pixel shader, once the frame is on the
 * GPU's queue.
 *
 * @param {ReturnType<typeof harness>} h
 */
const constantsRead = h=>boundAtDraws(h.gpu.calls).map(groups=>[...groups[1][0].range]);

/** @param {import('../webgpu/internal/reference.js').ReferenceSurface} surface @param {number} x @param {number} y */
const pixelAt = (surface, x, y)=>
    [...surface.bytes.subarray((y * surface.width + x) * 4, (y * surface.width + x) * 4 + 4)];

/**
 * A triangle over pixel centres, the top-left rule for a centre exactly on an
 * edge. The test data never puts a centre on an edge, so the rule is stated
 * rather than exercised.
 *
 * @param {import('../webgpu/internal/reference.js').ReferenceSurface} surface
 * @param {{ x: number, y: number }[]} points  In pixels.
 * @param {{ r: number, g: number, b: number, a: number }} colour
 */
function fillTriangle(surface, points, colour){
    const [a, b, c] = points;
    /** @param {{x:number,y:number}} p @param {{x:number,y:number}} q @param {number} x @param {number} y */
    const edge = (p, q, x, y)=>(q.x - p.x) * (y - p.y) - (q.y - p.y) * (x - p.x);
    const area = edge(a, b, c.x, c.y);
    for (let y = 0; y < surface.height; y++)
    {
        for (let x = 0; x < surface.width; x++)
        {
            const px = x + 0.5;
            const py = y + 0.5;
            const w0 = edge(b, c, px, py) * Math.sign(area);
            const w1 = edge(c, a, px, py) * Math.sign(area);
            const w2 = edge(a, b, px, py) * Math.sign(area);
            if (w0 > 0 && w1 > 0 && w2 > 0)
            {
                const at = (y * surface.width + x) * 4;
                surface.bytes[at] = colour.b;
                surface.bytes[at + 1] = colour.g;
                surface.bytes[at + 2] = colour.r;
                surface.bytes[at + 3] = colour.a;
            }
        }
    }
}

/**
 * The software evaluation of the last frame: the clear from the record, and
 * every triangle from the vertices that reached the queue, mapped through the
 * viewport as the rasteriser would.
 *
 * @param {ReturnType<typeof harness>} h
 * @param {number[]} rgba  The pixel shader's constant, 0..1 each.
 */
function rasterise(h, rgba){
    const surface = createReferenceSurface(h.width, h.height);
    for (const command of h.device.diagnostics().lastFrame)
    {
        if (command.kind === 'clear')
        {
            referenceClear(surface, {
                r: Math.round(command.color[0] * 255),
                g: Math.round(command.color[1] * 255),
                b: Math.round(command.color[2] * 255),
            });
            continue;
        }
        if (command.kind !== 'draw')
        {
            continue;
        }
        assert.equal(command.topology, 'triangle-list', 'the evaluator knows one topology');
        assert.equal(command.indexCount, null, 'and non-indexed draws only');
        const stream = command.vertexBuffers[0];
        assert.equal(stream.stride, 16, 'and one vertex format: a float4 position');
        const bytes = queuedBytes(h, stream.gpu);
        const floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
        const viewport = command.viewport;
        /** @param {number} index */
        const point = index=>{
            const at = (stream.offset / 16 + command.startVertex + index) * 4;
            const w = floats[at + 3];
            return {
                x: viewport.x + (floats[at] / w * 0.5 + 0.5) * viewport.width,
                y: viewport.y + (0.5 - floats[at + 1] / w * 0.5) * viewport.height,
            };
        };
        for (let first = 0; first < command.vertexCount; first += 3)
        {
            fillTriangle(surface, [point(first), point(first + 1), point(first + 2)], {
                r: Math.round(rgba[0] * 255),
                g: Math.round(rgba[1] * 255),
                b: Math.round(rgba[2] * 255),
                a: Math.round(rgba[3] * 255),
            });
        }
    }
    return surface;
}

// --- the first frame ---

test('byte-exact: a cleared back buffer is that colour in every pixel', async()=>{
    const h = harness({ width: 4, height: 4 });
    h.device.OMSetRenderTargets([h.renderTargetView], null);
    // Channels all different, so a channel swap cannot hide in grey.
    h.device.ClearRenderTargetView(h.renderTargetView, [0.2, 0.4, 0.6, 1]);
    await h.present();

    const surface = rasterise(h, [0, 0, 0, 0]);
    assert.deepEqual(pixelAt(surface, 0, 0), [153, 102, 51, 255]);
    assert.deepEqual(pixelAt(surface, 3, 3), [153, 102, 51, 255]);
    assert.equal(toBase64(surface),
        'mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/w==');
});

test('recorded: a clear and a present are one pass that clears and one submit', async()=>{
    const h = harness();
    h.device.ClearRenderTargetView(h.renderTargetView, [0.2, 0.4, 0.6, 1]);
    await h.present();

    const passes = h.gpu.of('beginRenderPass');
    assert.equal(passes.length, 1);
    const attachment = passes[0].descriptor.colorAttachments[0];
    assert.equal(attachment.loadOp, 'clear');
    assert.deepEqual(attachment.clearValue, { r: 0.2, g: 0.4, b: 0.6, a: 1 });
    assert.equal(h.gpu.count('submit'), 1);
    assert.equal(h.presented.length, 1);
    assert.equal(h.presented[0].surface.texture, attachment.view.texture,
        'the frame shown is the texture the pass cleared');
    assert.equal(h.presented[0].surface.format, 'rgba8unorm');
    assert.equal(h.presented[0].surface.width, 8);
    assert.deepEqual(h.divergences, []);
    const diagnostics = h.device.diagnostics();
    assert.equal(diagnostics.frames, 1);
    assert.equal(diagnostics.clears, 1);
    assert.deepEqual(diagnostics.failures, []);
});

test('a frame that draws nothing and clears nothing still presents', async()=>{
    const h = harness();
    await h.present();
    assert.equal(h.gpu.count('beginRenderPass'), 0);
    assert.equal(h.gpu.count('submit'), 1);
    assert.equal(h.presented.length, 1);
});

// --- a triangle ---

/** Corners at pixels (1,1), (7,1) and (1,5) of an 8x8 target; no centre on an edge. */
const TRIANGLE = [
    [-0.75, 0.75, 0.5, 1],
    [0.75, 0.75, 0.5, 1],
    [-0.75, -0.25, 0.5, 1],
];

test('byte-exact: a triangle from an immutable buffer covers the pixels it names', async()=>{
    const h = harness();
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    h.device.ClearRenderTargetView(h.renderTargetView, [0.2, 0.4, 0.6, 1]);
    h.device.Draw(3, 0);
    await h.present();

    assert.deepEqual(h.divergences, []);
    const surface = rasterise(h, [0, 0, 1, 1]);
    assert.deepEqual(pixelAt(surface, 1, 1), [255, 0, 0, 255], 'the corner is covered');
    assert.deepEqual(pixelAt(surface, 5, 1), [255, 0, 0, 255], 'and the far end of the top leg');
    assert.deepEqual(pixelAt(surface, 1, 4), [255, 0, 0, 255], 'and of the left leg');
    assert.deepEqual(pixelAt(surface, 6, 1), [153, 102, 51, 255], 'past the sloped edge');
    assert.deepEqual(pixelAt(surface, 1, 5), [153, 102, 51, 255], 'below the last row');
    assert.deepEqual(pixelAt(surface, 0, 1), [153, 102, 51, 255], 'left of the vertical edge');
    assert.equal(toBase64(surface),
        'mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP//wAA//8AAP//AAD//wAA//8AAP+ZZjP/mWYz/5'
        + 'lmM///AAD//wAA//8AAP//AAD/mWYz/5lmM/+ZZjP/mWYz//8AAP//AAD/mWYz/5lmM/+ZZjP/mWYz/5lmM/+Z'
        + 'ZjP//wAA/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mW'
        + 'Yz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/5lmM/+ZZjP/mWYz/w==',
        'the whole image: the clear, and the triangle over the pixels the reference covers');
});

test('recorded: the triangle is one pipeline, its state, and one draw', async()=>{
    const h = harness();
    const bound = bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    h.device.ClearRenderTargetView(h.renderTargetView, [0.2, 0.4, 0.6, 1]);
    h.device.Draw(3, 0);
    await h.present();

    const pipelines = h.gpu.of('createRenderPipeline');
    assert.equal(pipelines.length, 1);
    const descriptor = pipelines[0].descriptor;
    assert.deepEqual(descriptor.vertex.buffers, [{
        arrayStride: 16,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
    }]);
    assert.equal(descriptor.vertex.entryPoint, 'vertexMain');
    assert.equal(descriptor.fragment.entryPoint, 'fragmentMain');
    assert.deepEqual(descriptor.fragment.targets, [{ format: 'rgba8unorm', writeMask: 0xf }]);
    assert.deepEqual(descriptor.primitive,
        { topology: 'triangle-list', cullMode: 'back', frontFace: 'cw' });
    assert.equal(descriptor.depthStencil, undefined, 'no depth target was bound');
    assert.deepEqual(descriptor.multisample,
        { count: 1, mask: 0xffffffff, alphaToCoverageEnabled: false });
    assert.equal(descriptor.layout.descriptor.bindGroupLayouts.length, 2, 'one group per stage');

    const modules = h.gpu.of('createShaderModule');
    assert.equal(modules.length, 2);
    assert.match(modules[0].descriptor.code, /@vertex fn vertexMain/);
    assert.match(modules[1].descriptor.code, /o0 = vec4<u32>\(0u, 0u, 1065353216u, 1065353216u\);/);

    const passes = h.gpu.of('beginRenderPass');
    assert.equal(passes.length, 1, 'the clear and the draw share a pass');
    assert.equal(passes[0].descriptor.colorAttachments[0].loadOp, 'clear');
    assert.deepEqual(h.gpu.of('setViewport')[0].rect, [0, 0, 8, 8, 0, 1]);
    const vertexBuffers = h.gpu.of('setVertexBuffer');
    assert.equal(vertexBuffers.length, 1);
    assert.equal(vertexBuffers[0].slot, 0);
    assert.equal(vertexBuffers[0].offset, 0);
    assert.deepEqual([...queuedBytes(h, vertexBuffers[0].buffer)],
        [...floatBytes(TRIANGLE.flat())], 'the program\'s vertices are what the queue got');
    assert.deepEqual(h.gpu.of('draw').map((/** @type {any} */ call)=>call.args), [[3, 1, 0, 0]]);
    assert.equal(h.device.diagnostics().draws, 1);

    // Everything made is released, and the device with it.
    h.device.IASetInputLayout(null);
    for (const object of [bound.vertices, bound.layout, bound.vs, bound.ps])
    {
        assert.equal(object.release(), 0);
    }
});

test('each new pipeline of a frame is built from its own draw\'s state, not the last\'s', async()=>{
    // The state is one object filled again at each draw, and a pipeline is built over turns.
    const h = harness();
    const { vertices } = bindTriangle(h, TRIANGLE, [1, 0, 0, 1]);
    const { device } = h;
    const [LINES, STRIP, LIST] = [D3D10_PRIMITIVE_TOPOLOGY.LINELIST,
        D3D10_PRIMITIVE_TOPOLOGY.TRIANGLESTRIP, D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST];
    for (const [topology, stride, mask] of [[LINES, 16, 0xffffffff], [STRIP, 32, 1],
        [LIST, 48, 0xffffffff]])
    {
        device.IASetPrimitiveTopology(topology);
        device.IASetVertexBuffers(0, [vertices], [stride], [0]);
        device.OMSetBlendState(null, null, mask);
        device.Draw(3, 0);
    }
    await h.present();
    assert.deepEqual(h.gpu.of('createRenderPipeline').map(({ descriptor })=>[
        descriptor.primitive.topology, descriptor.vertex.buffers[0].arrayStride,
        descriptor.multisample.mask, descriptor.label.split('|')[6]]), [
        ['line-list', 16, 0xffffffff, 'line-list'], ['triangle-strip', 32, 1, 'triangle-strip'],
        ['triangle-list', 48, 0xffffffff, 'triangle-list']]);
    assert.deepEqual(h.divergences, []);
});

test('a second frame with the same state reuses the pipeline and draws again', async()=>{
    const h = harness();
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    h.device.Draw(3, 0);
    await h.present();
    h.device.Draw(3, 0);
    await h.present();
    assert.equal(h.gpu.count('createRenderPipeline'), 1);
    assert.equal(h.gpu.count('draw'), 2);
    assert.equal(h.gpu.count('submit'), 2);
    assert.equal(h.device.diagnostics().pipelines, 1);
});

test('a draw whose pipeline is made asks the shader translator for nothing: what its stages'
    + ' bind was read once a shader', async()=>{
    // A stride of whole words is fetched by the GPU; one of 18 bytes the vertex stage reads itself.
    for (const stride of [16, 18])
    {
        const h = harness();
        const { vertices } = bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        h.device.IASetVertexBuffers(0, [vertices], [stride], [0]);
        const frame = async()=>{
            for (let draw = 0; draw < 20; draw++)
            {
                h.device.Draw(3, 0);
            }
            await h.present();
        };
        await frame();
        assert.equal(await bytesMadeIn('/d3d10/wgsl.js', frame, { idle: ['/d3d10/wgsl.js'] }), 0,
            `a stride of ${stride}`);
        assert.equal(h.gpu.count('createRenderPipeline'), 1);
        assert.deepEqual(h.divergences, []);
    }
});

test('a draw with no viewport, target or vertex shader draws nothing and is counted', async()=>{
    const h = harness();
    bindTriangle(h, TRIANGLE, [1, 0, 0, 1]);
    h.device.RSSetViewports([]);
    h.device.Draw(3, 0);
    h.device.RSSetViewports([{
        TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0, MaxDepth: 1,
    }]);
    h.device.VSSetShader(null);
    h.device.Draw(3, 0);
    h.device.OMSetRenderTargets([], null);
    h.device.Draw(3, 0);
    await h.present();
    assert.equal(h.gpu.count('draw'), 0);
    assert.deepEqual(h.device.diagnostics().skipped,
        { noViewport: 1, noTarget: 1, noShader: 1, untranslatable: 0, pipeline: 0,
            unpositioned: 0, stage: 0 });
});

// --- constant buffers ---

test('a dynamic constant buffer is mapped, written, and bound at the draw', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    // A pixel shader whose colour is the first register of cb0.
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [dclConstantBuffer(0, 1), dclOutput(o(0)), mov(o(0), cb(0, 0)), ret()],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);

    /** @type {{ resource?: any }} */
    const constants = {};
    assert.equal(device.CreateBuffer({
        ByteWidth: 16,
        Usage: D3D10_USAGE.DYNAMIC,
        BindFlags: D3D10_BIND.CONSTANT_BUFFER,
        CPUAccessFlags: D3D10_CPU_ACCESS.WRITE,
        MiscFlags: 0,
    }, null, constants), S_OK);
    const buffer = constants.resource;
    /** @type {{ data?: Uint8Array | null }} */
    const mapped = {};
    assert.equal(buffer.Map(0, D3D10_MAP.WRITE_DISCARD, 0, mapped), S_OK);
    assert.ok(mapped.data);
    mapped.data.set(floatBytes([1, 0.5, 0, 1]));
    buffer.Unmap(0);
    device.PSSetConstantBuffers(0, [buffer]);
    device.Draw(3, 0);
    await h.present();

    assert.deepEqual(h.divergences, []);
    const layouts = h.gpu.of('createBindGroupLayout');
    const fragmentLayout = layouts.find((/** @type {any} */ call)=>
        call.descriptor.label === 'd3d10:ps');
    assert.deepEqual(fragmentLayout.descriptor.entries, [{ binding: 0, visibility: 2,
        buffer: { type: 'uniform', minBindingSize: 16, hasDynamicOffset: true } }]);
    assert.deepEqual(constantsRead(h), [[...floatBytes([1, 0.5, 0, 1])]],
        'the bytes written through the map are the ones the draw reads');
    assert.deepEqual(h.gpu.of('setBindGroup').map((/** @type {any} */ call)=>call.index), [0, 1]);
});

test('a default constant buffer updated between two draws of a frame: each draw reads the bytes'
    + ' given before it, by one bind group', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [dclConstantBuffer(0, 1), dclOutput(o(0)), mov(o(0), cb(0, 0)), ret()],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    /** @type {{ resource?: any }} */
    const constants = {};
    assert.equal(device.CreateBuffer({ ByteWidth: 16, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.CONSTANT_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 }, null,
    constants), S_OK);
    device.PSSetConstantBuffers(0, [constants.resource]);
    device.UpdateSubresource(constants.resource, 0, null, floatBytes([1, 0, 0, 1]), 16, 16);
    device.Draw(3, 0);
    device.UpdateSubresource(constants.resource, 0, null, floatBytes([0, 1, 0, 1]), 16, 16);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(constantsRead(h),
        [[...floatBytes([1, 0, 0, 1])], [...floatBytes([0, 1, 0, 1])]]);
    assert.equal(h.gpu.of('createBindGroup').length, 2, 'one a stage');
});

test('a draw whose indices begin inside an index is lost and said, the frame goes on', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ resource?: any }} */
    const made = {};
    assert.equal(device.CreateBuffer({ ByteWidth: 32, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.INDEX_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 },
    { pSysMem: new Uint8Array(32) }, made), S_OK);
    for (const [format, offset, drawn] of [[DXGI_FORMAT.R16_UINT, 3, 0],
        [DXGI_FORMAT.R32_UINT, 6, 0], [DXGI_FORMAT.R16_UINT, 6, 1], [DXGI_FORMAT.R32_UINT, 8, 1]])
    {
        h.gpu.calls.length = h.divergences.length = 0;
        device.IASetIndexBuffer(made.resource, format, offset);
        device.DrawIndexed(3, 0, 0);
        device.Draw(3, 0);
        await h.present();
        assert.equal(h.gpu.count('drawIndexed'), drawn, `byte ${offset}`);
        assert.equal(h.gpu.count('draw') > 0, true, 'the draw after it is made');
        assert.equal(h.divergences.filter(said=>/lost: a draw's indices begin at byte/.test(said))
            .length, 1 - drawn, h.divergences.join());
    }
    assert.deepEqual(h.gpu.errors, []);
});

test('vertices and indices nobody maps, rewritten in part between draws that still wait for their'
    + ' pipeline, reach each draw as they were when it was made', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @param {number} bind @param {Uint8Array} pSysMem */
    const buffer = (bind, pSysMem)=>{
        /** @type {{ resource?: any }} */
        const made = {};
        assert.equal(device.CreateBuffer({ ByteWidth: pSysMem.length, Usage: D3D10_USAGE.DEFAULT,
            BindFlags: bind, CPUAccessFlags: 0, MiscFlags: 0 }, { pSysMem }, made), S_OK);
        return made.resource;
    };
    const vertexBytes = floatBytes(TRIANGLE.flat());
    const indexBytes = Uint8Array.of(0, 0, 1, 0, 2, 0, 0, 0);
    const vertices = buffer(D3D10_BIND.VERTEX_BUFFER, vertexBytes);
    const indices = buffer(D3D10_BIND.INDEX_BUFFER, indexBytes);
    device.IASetVertexBuffers(0, [vertices], [16], [0]);
    device.IASetIndexBuffer(indices, DXGI_FORMAT.R16_UINT, 0);
    // The pipeline comes when the test says, long after the calls.
    const make = h.gpu.device.createRenderPipelineAsync;
    let come = ()=>{};
    const awaited = new Promise(resolve=>{
        come = ()=>resolve(undefined);
    });
    h.gpu.device.createRenderPipelineAsync = async(/** @type {any} */ descriptor)=>{
        await awaited;
        return make.call(h.gpu.device, descriptor);
    };
    /** @type {{ vertices: number[], indices: number[] }[]} */
    const expected = [];
    /** @param {any} resource @param {Uint8Array} kept @param {number} left @param {number} value */
    const update = (resource, kept, left, value)=>{
        const bytes = new Uint8Array(4).fill(value);
        device.UpdateSubresource(resource, 0, { left, right: left + 4, top: 0, bottom: 1, front: 0,
            back: 1 }, bytes, 0, 0);
        kept.set(bytes, left);
    };
    for (let n = 0; n < 4; n++)
    {
        device.DrawIndexed(3, 0, 0);
        expected.push({ vertices: [...vertexBytes], indices: [...indexBytes] });
        if (n === 1)
        {
            // The frame goes, and waits; the next is begun over it.
            assert.equal(h.swapChain.Present(0, 0), S_OK);
        }
        update(vertices, vertexBytes, 16 + 4 * n, n + 1);
        update(indices, indexBytes, 4, n % 3);
    }
    /** What each draw reads as its frame is submitted. @type {typeof expected} */
    const read = [];
    const { submit } = h.gpu.queue;
    let seen = 0;
    h.gpu.queue.submit = (/** @type {any[]} */ buffers)=>{
        submit.call(h.gpu.queue, buffers);
        const bound = [h.gpu.of('setVertexBuffer'), h.gpu.of('setIndexBuffer')];
        for (; seen < h.gpu.count('drawIndexed'); seen++)
        {
            const [vertex, index] = bound.map(calls=>calls[Math.min(seen, calls.length - 1)]);
            read.push({ vertices: [...vertex.buffer.bytes], indices: [...index.buffer.bytes] });
        }
    };
    come();
    await h.present();
    assert.deepEqual(read, expected);
    assert.deepEqual(h.divergences, []);
});

test('a dynamic buffer rewritten in part between draws of a frame reaches each draw as it was'
    + ' when it was made, and a texel by a page\'s edge is the only one that changes', async()=>{
    const guest = guestMemory();
    const h = harness({ guest: guest.storage });
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    const access = { CPUAccessFlags: D3D10_CPU_ACCESS.WRITE, MiscFlags: 0 };
    /** @type {{ resource?: any }} */
    const made = {};
    const kept = new Uint8Array(3 * 4096);
    assert.equal(device.CreateBuffer({ ByteWidth: kept.length, Usage: D3D10_USAGE.DYNAMIC,
        BindFlags: D3D10_BIND.VERTEX_BUFFER, ...access }, null, made), S_OK);
    device.IASetVertexBuffers(0, [made.resource], [16], [0]);
    /** @param {any} resource @param {number} type @param {number} at @param {number[]} bytes */
    const write = (resource, type, at, bytes)=>{
        /** @type {{ pData?: number }} */
        const mapped = {};
        assert.equal(resource.Map(0, type, 0, mapped), S_OK);
        guest.store(/** @type {number} */ (mapped.pData) + at, Uint8Array.from(bytes));
        resource.Unmap(0);
    };
    /** @type {number[][]} */
    const expected = [];
    for (const [type, at] of /** @type {const} */ ([[D3D10_MAP.WRITE_DISCARD, 0],
        [D3D10_MAP.WRITE_NO_OVERWRITE, 4096], [D3D10_MAP.WRITE_DISCARD, 0],
        [D3D10_MAP.WRITE_NO_OVERWRITE, 8192], [null, 0], [D3D10_MAP.WRITE_DISCARD, 4096]]))
    {
        const bytes = [expected.length + 1, 2, 3, 4];
        kept.set(bytes, at);
        if (type === null)
        {
            // As a command list plays what a deferred context mapped.
            device.WriteMapped(made.resource, kept.slice());
        }
        else
        {
            write(made.resource, type, at, bytes);
        }
        device.Draw(3, 0);
        expected.push([0, 4096, 8192].map(place=>kept[place]));
    }
    /** @type {any} */
    const texture = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 80, Height: 40,
        Usage: D3D10_USAGE.DYNAMIC, ...access }, null, texture), S_OK);
    const texels = new Uint8Array(80 * 40 * 4);
    for (const at of [4092, 4096, 8188, 8192, 0, texels.length - 4])
    {
        write(texture.resource, D3D10_MAP.WRITE_DISCARD, at, [at & 255, at >> 8, 7, 9]);
        texels.set([at & 255, at >> 8, 7, 9], at);
    }
    await h.present();
    /** @type {number[][]} */
    const read = [];
    let bound = /** @type {any} */ (null);
    for (const call of h.gpu.calls)
    {
        bound = call.op === 'setVertexBuffer' ? call.buffer : bound;
        call.op === 'draw' && read.push([0, 4096, 8192].map(at=>bound.bytes[at]));
    }
    // What NO_OVERWRITE writes beside a draw's vertices is in the buffer that draw reads.
    expected[0][1] = expected[1][1];
    expected[2][2] = expected[3][2];
    assert.deepEqual(read, expected);
    const gpu = h.gpu.of('createTexture').find((/** @type {any} */ call)=>
        call.descriptor.size.width === 80).texture;
    assert.deepEqual([...gpu.bytes], [...texels]);
    assert.deepEqual(h.divergences, []);
});

test('a vertex slot the layout reads with nothing bound reads zeros: WebGPU refuses a frame'
    + ' with the slot left empty', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ layout?: any }} */
    const layout = {};
    assert.equal(device.CreateInputLayout([POSITION_ELEMENT, {
        SemanticName: 'COLOR', SemanticIndex: 0, Format: DXGI_FORMAT.R32G32B32A32_FLOAT,
        InputSlot: 1, AlignedByteOffset: 0, InputSlotClass: 1, InstanceDataStepRate: 1,
    }], colouredVertexShader(), layout), S_OK);
    /** @type {{ shader?: any }} */
    const vs = {};
    assert.equal(device.CreateVertexShader(colouredVertexShader(), vs), S_OK);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(colouredPixelShader(), ps), S_OK);
    device.VSSetShader(vs.shader);
    device.PSSetShader(ps.shader);
    device.IASetInputLayout(layout.layout);
    device.DrawInstanced(3, 2, 0, 0);
    await h.present();
    assert.deepEqual(h.gpu.errors, [], 'the GPU took the frame');
    assert.deepEqual(h.divergences, []);
    assert.equal(h.gpu.of('draw').length, 1);
    assert.ok(h.gpu.of('setVertexBuffer').some((/** @type {any} */ call)=>call.slot === 1),
        'the empty slot was given zeros');
});

test('constants never written again are read right when the frames\' uniforms have gone round, by'
    + ' the groups of the first frame', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {any} */
    const out = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [dclConstantBuffer(0, 1), dclConstantBuffer(1, 1024), dclOutput(o(0)),
            mov(o(0), cb(0, 0)), mov(o(0), cb(1, 1023)), ret()],
    }), out), S_OK);
    device.PSSetShader(out.shader);
    const [still, large] = [16, 16384].map(ByteWidth=>{
        assert.equal(device.CreateBuffer({ ByteWidth, Usage: D3D10_USAGE.DEFAULT,
            BindFlags: D3D10_BIND.CONSTANT_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 },
        { pSysMem: new Uint8Array(ByteWidth).fill(0xa5) }, out), S_OK);
        return out.resource;
    });
    device.PSSetConstantBuffers(0, [still, large]);
    // The uniforms' ring is 4 MiB: 256 of the large ones go round it.
    for (let frame = 0; frame < 300; frame++)
    {
        device.UpdateSubresource(large, 0, null, new Uint8Array(16384).fill(frame), 16384, 16384);
        device.Draw(3, 0);
        await h.present();
        assert.deepEqual(constantsRead(h).at(-1), new Array(16).fill(0xa5), `frame ${frame}`);
        h.gpu.calls.length = 0;
    }
    assert.deepEqual(h.gpu.errors, []);
    const { created } = h.backend.diagnostics().bindGroups;
    assert.ok(created <= 6, `${created} groups in 300 frames: a stage's for each page of the ring`);
});

test('a constant buffer the GPU filled keeps those bytes where a shader declares more than it'
    + ' holds', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {any} */
    const out = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [dclConstantBuffer(0, 2), dclOutput(o(0)), mov(o(0), cb(0, 1)), ret()],
    }), out), S_OK);
    device.PSSetShader(out.shader);
    const [constants, filled] = [[D3D10_BIND.CONSTANT_BUFFER, 1],
        [D3D10_BIND.STREAM_OUTPUT, 2]].map(([BindFlags, value])=>{
        assert.equal(device.CreateBuffer({ ByteWidth: 16, Usage: D3D10_USAGE.DEFAULT, BindFlags,
            CPUAccessFlags: 0, MiscFlags: 0 },
        { pSysMem: new Uint8Array(16).fill(value) }, out), S_OK);
        return out.resource;
    });
    device.CopyResource(constants, filled);
    device.PSSetConstantBuffers(0, [constants]);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    assert.deepEqual([...boundAtDraws(h.gpu.calls)[0][1][0].range],
        [...new Array(16).fill(2), ...new Array(16).fill(0)]);
});

test('a constant buffer smaller than the shader declares is read as the declaration, zeros past'
    + ' its end: WebGPU refuses the frame over a smaller binding', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    // Two registers declared, the second read; one register's buffer bound.
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [dclConstantBuffer(0, 2), dclOutput(o(0)), mov(o(0), cb(0, 1)), ret()],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    /** @type {{ resource?: any }} */
    const constants = {};
    assert.equal(device.CreateBuffer({ ByteWidth: 16, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.CONSTANT_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 },
    [{ pSysMem: floatBytes([1, 0.5, 0, 1]), SysMemPitch: 0, SysMemSlicePitch: 0 }], constants),
    S_OK);
    device.PSSetConstantBuffers(0, [constants.resource]);
    device.Draw(3, 0);
    device.PSSetConstantBuffers(0, []);
    device.PSSetConstantBuffers(0, [null]);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    assert.deepEqual(constantsRead(h), [[...floatBytes([1, 0.5, 0, 1, 0, 0, 0, 0])],
        new Array(32).fill(0)], 'the buffer, and nothing bound');
});

test('a constant buffer read at a computed register reaches as far as the buffer bound, past'
    + ' what the shader declares (test_cb_relative_addressing)', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [dclConstantBuffer(0, 1), dclConstantBuffer(1, 8), dclOutput(o(0)),
            dclTemps(1), mov(r(0, 'x'), cb(0, 0, 'x')),
            mov(o(0), indexedBy(cb(1, 0), r(0, 'x'))), ret()],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    /** @type {{ resource?: any }} */
    const index = {};
    assert.equal(device.CreateBuffer({ ByteWidth: 16, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.CONSTANT_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 }, null, index),
    S_OK);
    /** @type {{ resource?: any }} */
    const colours = {};
    assert.equal(device.CreateBuffer({ ByteWidth: 160, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.CONSTANT_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 }, null, colours),
    S_OK);
    device.PSSetConstantBuffers(0, [index.resource, colours.resource]);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.divergences, []);
    const fragment = h.gpu.of('createShaderModule').at(-1).descriptor.code;
    assert.match(fragment, /var<uniform> cb1: array<vec4<u32>, 10>;/, 'the ten registers bound');
    assert.match(fragment, /var<uniform> cb0: array<vec4<u32>, 1>;/, 'read at fixed registers');
});

test('a discard map between two draws renames the buffer, so each draw keeps its bytes',
    async()=>{
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ resource?: any }} */
        const constants = {};
        assert.equal(device.CreateBuffer({
            ByteWidth: 16,
            Usage: D3D10_USAGE.DYNAMIC,
            BindFlags: D3D10_BIND.CONSTANT_BUFFER,
            CPUAccessFlags: D3D10_CPU_ACCESS.WRITE,
            MiscFlags: 0,
        }, null, constants), S_OK);
        const buffer = constants.resource;
        device.VSSetConstantBuffers(0, [buffer]);
        /** @type {{ data?: Uint8Array | null }} */
        const mapped = {};
        assert.equal(buffer.Map(0, D3D10_MAP.WRITE_DISCARD, 0, mapped), S_OK);
        /** @type {Uint8Array} */ (mapped.data).fill(1);
        buffer.Unmap(0);
        device.Draw(3, 0);
        assert.equal(buffer.Map(0, D3D10_MAP.WRITE_DISCARD, 0, mapped), S_OK);
        /** @type {Uint8Array} */ (mapped.data).fill(2);
        buffer.Unmap(0);
        device.Draw(3, 0);
        await h.present();

        // Neither draw's shader reads cb0, so no group names the buffer; the
        // renames themselves are what the backend was asked for.
        const backing = h.backend.diagnostics().buffers.find((/** @type {any} */ entry)=>
            entry.label.startsWith('d3d10:buffer#16'));
        assert.ok(backing);
        assert.equal(backing.renames, 2, 'one rename per discard');
        assert.equal(h.gpu.count('draw'), 2);
    });

test('a buffer whose bytes live in guest memory maps to its address, and an unmap sends the'
    + ' pages the program wrote and no others', async()=>{
    const guest = guestMemory();
    const h = harness({ guest: guest.storage });
    const { device } = h;
    /** @type {{ resource?: any }} */
    const made = {};
    assert.equal(device.CreateBuffer({
        ByteWidth: 0x10000,
        Usage: D3D10_USAGE.DYNAMIC,
        BindFlags: D3D10_BIND.VERTEX_BUFFER,
        CPUAccessFlags: D3D10_CPU_ACCESS.WRITE,
        MiscFlags: 0,
    }, null, made), S_OK);
    const buffer = made.resource;
    const gpu = h.backend.diagnostics().buffers.find((/** @type {any} */ entry)=>
        entry.label === 'd3d10:buffer#65536');
    assert.ok(gpu);
    /** @type {{ pData?: number, bytes?: number }} */
    const mapped = {};
    assert.equal(buffer.Map(0, D3D10_MAP.WRITE_NO_OVERWRITE, 0, mapped), S_OK);
    assert.equal(typeof mapped.pData, 'number');
    assert.equal(mapped.bytes, 0x10000);
    const before = h.gpu.of('writeBuffer').length;
    guest.store(/** @type {number} */ (mapped.pData) + 0x3010, Uint8Array.of(1, 2, 3, 4));
    buffer.Unmap(0);
    await h.present();
    const writes = h.gpu.of('writeBuffer').slice(before);
    assert.deepEqual(writes.map((/** @type {any} */ call)=>[call.bufferOffset, call.size]),
        [[0x3000, 0x1000]], 'the page written, at its offset');
    assert.deepEqual([...writes[0].bytes.subarray(0x10, 0x14)], [1, 2, 3, 4]);

    // A map of bytes the device wrote on its side -- a copy into a staging
    // buffer -- hands out what it wrote.
    /** @type {{ resource?: any }} */
    const source = {};
    assert.equal(device.CreateBuffer({ ByteWidth: 16, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 },
    { pSysMem: Uint8Array.from({ length: 16 }, (_, i)=>i + 1), SysMemPitch: 0,
        SysMemSlicePitch: 0 }, source), S_OK);
    /** @type {{ resource?: any }} */
    const staging = {};
    assert.equal(device.CreateBuffer({ ByteWidth: 16, Usage: D3D10_USAGE.STAGING,
        BindFlags: 0, CPUAccessFlags: D3D10_CPU_ACCESS.READ, MiscFlags: 0 }, null, staging),
    S_OK);
    device.CopyResource(staging.resource, source.resource);
    assert.equal(await staging.resource.Map(0, D3D10_MAP.READ, 0, mapped), S_OK);
    assert.deepEqual([...guest.memory.subarray(/** @type {number} */ (mapped.pData),
        /** @type {number} */ (mapped.pData) + 16)], Array.from({ length: 16 }, (_, i)=>i + 1));
    staging.resource.Unmap(0);
    assert.deepEqual(h.divergences, []);
});

test('an unmap takes the pages the program wrote from where it wrote them, copied once', async()=>{
    const guest = guestMemory();
    let copies = 0;
    let largest = 0;
    const storage = {
        ...guest.storage,
        memory: portOver(guest.memory, {
            window: (address, length)=>{
                largest = Math.max(largest, length);
                return guest.memory.subarray(address, address + length);
            },
            readBytes: (address, length)=>{
                copies++;
                return guest.memory.slice(address, address + length);
            },
        }),
    };
    const h = harness({ guest: storage });
    /** @type {{ resource?: any }} */
    const made = {};
    assert.equal(h.device.CreateBuffer({
        ByteWidth: 0x10000,
        Usage: D3D10_USAGE.DYNAMIC,
        BindFlags: D3D10_BIND.VERTEX_BUFFER,
        CPUAccessFlags: D3D10_CPU_ACCESS.WRITE,
        MiscFlags: 0,
    }, null, made), S_OK);
    /** @type {{ pData?: number }} */
    const mapped = {};
    assert.equal(made.resource.Map(0, D3D10_MAP.WRITE_NO_OVERWRITE, 0, mapped), S_OK);
    const before = h.gpu.of('writeBuffer').length;
    guest.store(/** @type {number} */ (mapped.pData) + 0x5ffe, Uint8Array.of(9, 8, 7, 6));
    copies = 0;
    largest = 0;
    made.resource.Unmap(0);
    await h.present();
    const writes = h.gpu.of('writeBuffer').slice(before);
    assert.deepEqual(writes.map((/** @type {any} */ call)=>[call.bufferOffset, call.size]),
        [[0x5000, 0x2000]], 'both pages written');
    assert.deepEqual([...writes[0].bytes.subarray(0xffe, 0x1002)], [9, 8, 7, 6]);
    assert.equal(largest, 0x1000, 'no joined window over separate guest pages');
    assert.equal(copies, 0, 'nothing read through a copy');
});

// --- textures ---

const TEXTURE_2X2 = Object.freeze({
    Width: 2,
    Height: 2,
    MipLevels: 1,
    ArraySize: 1,
    Format: DXGI_FORMAT.R8G8B8A8_UNORM,
    SampleDesc: { Count: 1, Quality: 0 },
    Usage: D3D10_USAGE.DEFAULT,
    BindFlags: D3D10_BIND.SHADER_RESOURCE,
    CPUAccessFlags: 0,
    MiscFlags: 0,
});

/** Four texels, each channel distinct. */
const TEXELS = Uint8Array.from([
    255, 0, 0, 255, 0, 255, 0, 255,
    0, 0, 255, 255, 255, 255, 255, 255,
]);

test('a texture with initial data is uploaded, and a draw binds its view and sampler',
    async()=>{
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ shader?: any }} */
        const ps = {};
        assert.equal(device.CreatePixelShader(assemble({
            kind: SHADER_KIND.PIXEL,
            inputs: [{ name: 'TEXCOORD', register: 0 }],
            outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
            instructions: [
                dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclSampler(0),
                dclInputPs(v(0)), dclOutput(o(0)), sample(o(0), v(0, 'xy'), t(0), s(0)), ret(),
            ],
        }), ps), S_OK);
        device.PSSetShader(ps.shader);

        /** @type {{ resource?: any }} */
        const texture = {};
        assert.equal(device.CreateTexture2D(TEXTURE_2X2, [{ pSysMem: TEXELS, SysMemPitch: 8 }],
            texture), S_OK);
        const uploads = h.gpu.of('writeTexture');
        assert.equal(uploads.length, 1, 'uploaded on creation');
        assert.deepEqual([...uploads[0].bytes], [...TEXELS]);
        assert.deepEqual(uploads[0].layout, { offset: 0, bytesPerRow: 8, rowsPerImage: 2 });
        assert.deepEqual(uploads[0].size, { width: 2, height: 2, depthOrArrayLayers: 1 });
        assert.equal(uploads[0].destination.texture.descriptor.format, 'rgba8unorm');

        /** @type {{ view?: any }} */
        const view = {};
        assert.equal(device.CreateShaderResourceView(texture.resource, null, view), S_OK);
        /** @type {{ state?: any }} */
        const sampler = {};
        assert.equal(device.CreateSamplerState({
            Filter: D3D10_FILTER.MIN_MAG_LINEAR_MIP_POINT,
            AddressU: D3D10_TEXTURE_ADDRESS.CLAMP,
            AddressV: D3D10_TEXTURE_ADDRESS.WRAP,
            AddressW: D3D10_TEXTURE_ADDRESS.MIRROR,
            MipLODBias: 0,
            MaxAnisotropy: 1,
            ComparisonFunc: 0,
            BorderColor: [0, 0, 0, 0],
            MinLOD: 0,
            MaxLOD: 8,
        }, sampler), S_OK);
        device.PSSetShaderResources(0, [view.view]);
        device.PSSetSamplers(0, [sampler.state]);
        device.Draw(3, 0);
        await h.present();

        // The vertex shader writes no TEXCOORD, which the link reports; the
        // draw is refused rather than fed zeros.
        assert.equal(h.gpu.count('draw'), 0);
        assert.ok(h.divergences.some(line=>line.includes('TEXCOORD0 has no vertex output')));
    });

test('a sampled draw binds the texture view and a sampler built from the state', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    // A pixel shader that loads a texel by address needs no coordinate from
    // the vertex stage.
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclSampler(0),
            dclOutput(o(0)), ld(o(0), r(0), t(0)), ret(),
        ],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(device.CreateTexture2D(TEXTURE_2X2, [{ pSysMem: TEXELS, SysMemPitch: 8 }],
        texture), S_OK);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateShaderResourceView(texture.resource, null, view), S_OK);
    /** @type {{ state?: any }} */
    const sampler = {};
    assert.equal(device.CreateSamplerState({
        Filter: D3D10_FILTER.MIN_MAG_LINEAR_MIP_POINT,
        AddressU: D3D10_TEXTURE_ADDRESS.CLAMP,
        AddressV: D3D10_TEXTURE_ADDRESS.WRAP,
        AddressW: D3D10_TEXTURE_ADDRESS.MIRROR,
        MipLODBias: 0,
        MaxAnisotropy: 1,
        ComparisonFunc: 0,
        BorderColor: [0, 0, 0, 0],
        MinLOD: 0,
        MaxLOD: 8,
    }, sampler), S_OK);
    device.PSSetShaderResources(0, [view.view]);
    device.PSSetSamplers(0, [sampler.state]);
    device.Draw(3, 0);
    await h.present();

    assert.deepEqual(h.divergences, []);
    assert.equal(h.gpu.count('draw'), 1);
    const fragmentLayout = h.gpu.of('createBindGroupLayout').find((/** @type {any} */ call)=>
        call.descriptor.label === 'd3d10:ps');
    assert.deepEqual(fragmentLayout.descriptor.entries, [
        // It loads, and samples nothing: what is bound may be of floats the GPU does not filter.
        { binding: 16, visibility: 2, texture: { sampleType: 'unfilterable-float',
            viewDimension: '2d' } },
        { binding: 144, visibility: 2, sampler: { type: 'filtering' } },
    ]);
    const group = h.gpu.of('createBindGroup').find((/** @type {any} */ call)=>
        call.descriptor.layout === fragmentLayout.createBindGroupLayout);
    const [textureEntry, samplerEntry] = group.descriptor.entries;
    assert.equal(textureEntry.binding, 16);
    assert.equal(textureEntry.resource.texture.descriptor.format, 'rgba8unorm');
    assert.equal(textureEntry.resource.viewDescriptor.dimension, '2d');
    assert.equal(samplerEntry.binding, 144);
    assert.deepEqual(samplerEntry.resource.descriptor, {
        label: 'd3d10:sampler:14',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'repeat',
        addressModeW: 'mirror-repeat',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'nearest',
        lodMinClamp: 0,
        lodMaxClamp: 8,
        maxAnisotropy: 1,
    });
});

test('an unbound slot the shader declares is fed a placeholder rather than refused',
    async()=>{
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ shader?: any }} */
        const ps = {};
        assert.equal(device.CreatePixelShader(assemble({
            kind: SHADER_KIND.PIXEL,
            outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
            instructions: [dclConstantBuffer(3, 2), dclOutput(o(0)), mov(o(0), cb(3, 1)), ret()],
        }), ps), S_OK);
        device.PSSetShader(ps.shader);
        device.Draw(3, 0);
        await h.present();
        assert.equal(h.gpu.count('draw'), 1);
        const group = h.gpu.of('createBindGroup').find((/** @type {any} */ call)=>
            call.descriptor.entries.some((/** @type {any} */ entry)=>entry.binding === 3));
        assert.ok(group);
        assert.equal(group.descriptor.entries[0].resource.buffer.descriptor.label,
            'd3d10:unbound-constants#0');
    });

// --- depth ---

test('a depth stencil view attaches to the pass and shapes the pipeline', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ resource?: any }} */
    const depth = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2,
        Width: 8,
        Height: 8,
        Format: DXGI_FORMAT.D24_UNORM_S8_UINT,
        BindFlags: D3D10_BIND.DEPTH_STENCIL,
    }, null, depth), S_OK);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateDepthStencilView(depth.resource, null, view), S_OK);
    device.OMSetRenderTargets([h.renderTargetView], view.view);
    device.ClearDepthStencilView(view.view, D3D10_CLEAR.DEPTH | D3D10_CLEAR.STENCIL, 0.75, 3);
    device.Draw(3, 0);
    await h.present();

    assert.deepEqual(h.divergences, []);
    const pass = h.gpu.of('beginRenderPass')[0].descriptor;
    assert.equal(pass.depthStencilAttachment.view.texture.descriptor.format,
        'depth24plus-stencil8');
    assert.equal(pass.depthStencilAttachment.depthLoadOp, 'clear');
    assert.equal(pass.depthStencilAttachment.depthClearValue, 0.75);
    assert.equal(pass.depthStencilAttachment.stencilLoadOp, 'clear');
    assert.equal(pass.depthStencilAttachment.stencilClearValue, 3);
    const descriptor = h.gpu.of('createRenderPipeline')[0].descriptor;
    assert.deepEqual(descriptor.depthStencil, {
        format: 'depth24plus-stencil8',
        depthWriteEnabled: true,
        depthCompare: 'less',
        depthBias: 0,
        depthBiasSlopeScale: 0,
        depthBiasClamp: 0,
    });
});

test('a depth buffer of another size than the targets is drawn with stand-ins of its size, the'
    + ' overlap copied in once and back once; one the draw does not test is left out',
async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ resource?: any }} */
    const depth = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Width: 16, Height: 16, Format: DXGI_FORMAT.D24_UNORM_S8_UINT,
        BindFlags: D3D10_BIND.DEPTH_STENCIL,
    }, null, depth), S_OK);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateDepthStencilView(depth.resource, null, view), S_OK);
    device.OMSetRenderTargets([h.renderTargetView], view.view);
    device.Draw(3, 0);
    device.Draw(3, 0);
    /** @type {{ state?: any }} */
    const untested = {};
    assert.equal(device.CreateDepthStencilState({
        DepthEnable: false, DepthWriteMask: 0, DepthFunc: 1, StencilEnable: false,
        StencilReadMask: 0, StencilWriteMask: 0,
        FrontFace: { StencilFailOp: 1, StencilDepthFailOp: 1, StencilPassOp: 1, StencilFunc: 1 },
        BackFace: { StencilFailOp: 1, StencilDepthFailOp: 1, StencilPassOp: 1, StencilFunc: 1 },
    }, untested), S_OK);
    device.OMSetDepthStencilState(untested.state, 0);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    assert.equal(h.gpu.count('draw'), 3);
    const copies = h.gpu.of('copyTextureToTexture');
    assert.equal(copies.length, 2, 'in before the first draw and out after the second');
    assert.deepEqual(copies[0].size, { width: 8, height: 8, depthOrArrayLayers: 1 });
    const standIn = copies[0].destination.texture;
    assert.deepEqual(standIn.descriptor.size, { width: 16, height: 16, depthOrArrayLayers: 1 });
    assert.equal(copies[1].source.texture, standIn);
    const [drawn, untestedPass] = h.gpu.of('beginRenderPass').map(call=>call.descriptor);
    assert.equal(drawn.colorAttachments[0].view.texture, standIn);
    assert.ok(drawn.depthStencilAttachment);
    assert.ok(h.gpu.of('setScissorRect').some(call=>call.rect.join() === '0,0,8,8'));
    assert.equal(untestedPass.depthStencilAttachment, undefined, 'no depth where none is tested');
    device.OMSetRenderTargets([], null);
    view.view.release();
    depth.resource.release();
    await h.device.idle();
    assert.ok(standIn.destroyed, 'the stand-ins go with the depth buffer they are the size of');
});

// --- resource traffic ---

test('two depth buffers of one size, one after the other over one target: the picture leaves the'
    + ' first one\'s stand-in before the second one\'s takes it', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    for (let index = 0; index < 2; index++)
    {
        /** @type {{ resource?: any }} */
        const depth = {};
        assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 16, Height: 16,
            Format: DXGI_FORMAT.D24_UNORM_S8_UINT, BindFlags: D3D10_BIND.DEPTH_STENCIL }, null,
        depth), S_OK);
        /** @type {{ view?: any }} */
        const view = {};
        assert.equal(device.CreateDepthStencilView(depth.resource, null, view), S_OK);
        device.OMSetRenderTargets([h.renderTargetView], view.view);
        device.Draw(3, 0);
    }
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    const [first, second] = h.gpu.of('beginRenderPass').map(call=>
        call.descriptor.colorAttachments[0].view.texture);
    assert.notEqual(first, second);
    // Every draw reaches the target: a copy into a stand-in, its draw, a copy out, in turn.
    const target = h.gpu.of('copyTextureToTexture')[0].source.texture;
    const steps = h.gpu.calls.filter(call=>call.op === 'copyTextureToTexture' || call.op === 'draw')
        .map(call=>(call.op === 'draw' ? ['draw']
            : [call.source.texture, call.destination.texture]));
    assert.deepEqual(steps, [[target, first], ['draw'], [first, target],
        [target, second], ['draw'], [second, target]]);
});

test('a frame is written down on asking: each clear and draw a line, handed over at the present'
    + ' that ends the count', ()=>{
    /** @type {{ lines: string[], frame: number }[]} */
    const handed = [];
    const liveDump = { dumpFrames: 0,
        written: (/** @type {string[]} */ lines, /** @type {number} */ frame)=>
            handed.push({ lines, frame }) };
    const h = harness({ liveDump });
    const { device } = h;
    bindTriangle(h, [[-1, -1, 0, 1], [3, -1, 0, 1], [-1, 3, 0, 1]], [1, 0, 0, 1]);
    /** @type {{ resource?: any }} */
    const constants = {};
    assert.equal(device.CreateBuffer({ ByteWidth: 16, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.CONSTANT_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 },
    { pSysMem: floatBytes([0.5, 0, 0, 1]) }, constants), S_OK);
    device.PSSetConstantBuffers(0, [constants.resource]);
    /** @type {{ state?: any }} */
    const blend = {};
    assert.equal(device.CreateBlendState({ AlphaToCoverageEnable: false,
        BlendEnable: [true, false, false, false, false, false, false, false],
        SrcBlend: 5, DestBlend: 6, BlendOp: 1, SrcBlendAlpha: 2, DestBlendAlpha: 1,
        BlendOpAlpha: 1, RenderTargetWriteMask: [15, 15, 15, 15, 15, 15, 15, 15] }, blend),
    S_OK);
    device.OMSetBlendState(blend.state, [0.25, 0.5, 0.75, 1], 0xffffffff);
    const frame = ()=>{
        device.ClearRenderTargetView(h.renderTargetView, [0, 0, 1, 1]);
        device.Draw(3, 0);
        assert.equal(h.swapChain.Present(0, 0), S_OK);
    };
    frame();
    assert.equal(handed.length, 0, 'nobody asked');
    liveDump.dumpFrames = 1;
    frame();
    frame();
    assert.equal(handed.length, 1);
    const shaders = handed[0].lines.filter(line=>line.startsWith('shader '));
    assert.equal(shaders.length, 2, 'each shader once, before the draw that first uses it');
    assert.match(shaders[1], /^shader ps\d+: in .* out SV_TARGET0@o0\n/);
    const lines = handed[0].lines.filter(line=>!line.startsWith('shader '));
    assert.match(lines[0], /^clear t\d+:\S+:8x8:on the GPU colour=0,0,1,1$/);
    assert.match(lines[1],
        /^draw 3 x1 topology=\d+ vs=vs\d+ gs=- ps=ps\d+ rt=\[t\d+:\S+:8x8:on the GPU\]/);
    assert.match(lines[1], / blend=5\/6\/1,2\/1\/1:m15 factor=0\.25,0\.5,0\.75,1 cb0=0\.5,0,0,1 vb0=on the GPU$/,
        'the blend, its factor and the constants the pixel shader is given');
    assert.match(lines.at(-1) ?? '', /^frame \d+: presents back buffer t\d+:/);
    assert.equal(liveDump.dumpFrames, 0);
});

test('a texture of three 32-bit channels is kept in four, the fourth what sampling one answers',
    ()=>{
        for (const [format, kept, fourth] of /** @type {[number, string, number][]} */ ([
            [DXGI_FORMAT.R32G32B32_FLOAT, 'rgba32float', 0x3f800000],
            [DXGI_FORMAT.R32G32B32_UINT, 'rgba32uint', 1],
            [DXGI_FORMAT.R32G32B32_SINT, 'rgba32sint', 1]]))
        {
            const h = harness();
            /** @type {{ resource?: any }} */
            const texture = {};
            const words = Uint32Array.of(1, 2, 3, 4, 5, 6);
            assert.equal(h.device.CreateTexture1D({
                Width: 2, MipLevels: 1, ArraySize: 1, Format: format,
                Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.SHADER_RESOURCE,
                CPUAccessFlags: 0, MiscFlags: 0,
            }, [{ pSysMem: new Uint8Array(words.buffer), SysMemPitch: 24 }], texture), S_OK);
            assert.equal(h.gpu.of('createTexture').at(-1).descriptor.format, kept);
            const [upload] = h.gpu.of('writeTexture');
            assert.deepEqual([...new Uint32Array(upload.bytes.slice().buffer)],
                [1, 2, 3, fourth, 4, 5, 6, fourth]);
            assert.equal(upload.layout.bytesPerRow, 32);
            assert.ok(!h.divergences.some(line=>/cannot be backed|did not make/.test(line)),
                h.divergences.join(' / '));
        }
    });

test('a 16-bit normalised texture on a GPU without texture-formats-tier1 is kept in floats of its'
    + ' codes', ()=>{
    const h = harness();
    /** @type {{ resource?: any }} */
    const texture = {};
    const codes = Uint16Array.of(0, 65535, 32768, 1);
    assert.equal(h.device.CreateTexture2D({ ...TEXTURE_2X2, Format: DXGI_FORMAT.R16_UNORM },
        [{ pSysMem: new Uint8Array(codes.buffer), SysMemPitch: 4 }], texture), S_OK);
    const made = h.gpu.of('createTexture').at(-1);
    assert.equal(made.descriptor.format, 'r32float');
    const [upload] = h.gpu.of('writeTexture');
    assert.deepEqual([...new Float32Array(upload.bytes.slice().buffer)],
        [0, 1, Math.fround(32768 / 65535), Math.fround(1 / 65535)]);
    assert.equal(upload.layout.bytesPerRow, 8);
    assert.ok(!h.divergences.some(line=>/did not make|cannot be made/.test(line)),
        h.divergences.join(' / '));
});

test('a 16-bit normalised volume is converted slice by slice, each in its place, in one upload',
    ()=>{
        const h = harness();
        /** @type {{ resource?: any }} */
        const volume = {};
        // 2 by 1 by 3: a slice's codes are its index's, so a slice out of place shows.
        const codes = Uint16Array.of(0, 65535, 1, 2, 32768, 3);
        assert.equal(h.device.CreateTexture3D({ Width: 2, Height: 1, Depth: 3, MipLevels: 1,
            Format: DXGI_FORMAT.R16_UNORM, Usage: D3D10_USAGE.DEFAULT, BindFlags: 0,
            CPUAccessFlags: 0, MiscFlags: 0 },
        [{ pSysMem: new Uint8Array(codes.buffer), SysMemPitch: 4, SysMemSlicePitch: 4 }], volume),
        S_OK);
        const [upload] = h.gpu.of('writeTexture');
        assert.deepEqual([...new Float32Array(upload.bytes.slice().buffer)],
            [...codes].map(code=>Math.fround(code / 65535)));
        assert.equal(upload.layout.bytesPerRow, 8);
        assert.deepEqual(upload.size, { width: 2, height: 1, depthOrArrayLayers: 3 });
    });

/**
 * A quad drawn with a texture bound, read whole.
 *
 * @param {ReturnType<typeof harness>} h @param {any} texture
 */
function drawnWith(h, texture){
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclOutput(o(0)),
            dclTemps(1), mov(r(0), l(0, 0, 0, 0)), ld(o(0), r(0), t(0)), ret(),
        ],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateShaderResourceView(texture, null, view), S_OK);
    device.PSSetShaderResources(0, [view.view]);
}

test('a texture updated between two draws of a frame is written between them, and one no'
    + ' recorded command reads at once', async()=>{
    for (const [Format, size, pitch, compressed] of /** @type {const} */ ([
        [DXGI_FORMAT.R8G8B8A8_UNORM, 8, 32, false],
        [DXGI_FORMAT.BC1_UNORM, 8, 16, true],
    ]))
    {
        const h = harness({ compressedTextures: true });
        const { device } = h;
        /** @type {{ resource?: any }} */
        const texture = {};
        assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: size, Height: size, Format },
            null, texture), S_OK);
        const length = pitch * size / (compressed ? 4 : 1);
        /** @param {number} value */
        const update = value=>device.UpdateSubresource(texture.resource, 0, null,
            new Uint8Array(length).fill(value), pitch, 0);
        drawnWith(h, texture.resource);
        update(1);
        if (!compressed)
        {
            assert.equal(h.gpu.of('writeTexture').length, 1, 'nothing recorded reads it');
        }
        device.Draw(3, 0);
        update(2);
        device.Draw(3, 0);
        await h.present();
        const order = h.gpu.calls.map((/** @type {any} */ call)=>call.op)
            .filter((/** @type {string} */ name)=>name === 'draw' || name === 'copyBufferToTexture');
        assert.deepEqual(order, [...compressed ? ['copyBufferToTexture'] : [], 'draw',
            'copyBufferToTexture', 'draw'], `format ${Format}`);
        const copy = h.gpu.of('copyBufferToTexture').at(-1);
        assert.deepEqual([copy.source.bytesPerRow, copy.source.rowsPerImage, copy.size],
            [256, length / pitch, { width: size, height: size, depthOrArrayLayers: 1 }]);
        const bytes = queuedBytes(h, copy.source.buffer);
        for (let row = 0; row < length / pitch; row++)
        {
            const at = (copy.source.offset ?? 0) + row * 256;
            assert.ok(bytes.subarray(at, at + pitch)
                .every((/** @type {number} */ byte)=>byte === 2));
        }
        assert.deepEqual(h.divergences, []);
        // Once that frame is on the queue a write is behind it by itself: the queue's own, or
        // blocks' one copy, which only a buffer can bring.
        const writes = h.gpu.of('copyBufferToTexture').length;
        update(3);
        // The copy is encoded as its submit is made, a frame's at the latest.
        await h.present();
        assert.equal(h.gpu.of('copyBufferToTexture').length, writes + (compressed ? 1 : 0));
    }
});

test('UpdateSubresource lands a box at its offset and uploads that box alone', ()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 4, Height: 4 }, null, texture),
        S_OK);
    device.UpdateSubresource(texture.resource, 0,
        { left: 1, top: 2, front: 0, right: 3, bottom: 3, back: 1 },
        Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), 8, 0);
    const uploads = h.gpu.of('writeTexture');
    assert.equal(uploads.length, 1);
    // The rest of the level may hold what the GPU drew; only the box travels.
    assert.deepEqual([...uploads[0].bytes], [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(uploads[0].destination.origin, { x: 1, y: 2, z: 0 });
    assert.deepEqual(uploads[0].size, { width: 2, height: 1, depthOrArrayLayers: 1 });
    assert.equal(uploads[0].layout.bytesPerRow, 8);
    assert.deepEqual(h.divergences, []);

    // Not a default resource: ignored, and said so.
    /** @type {{ resource?: any }} */
    const dynamic = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Usage: D3D10_USAGE.DYNAMIC, CPUAccessFlags: D3D10_CPU_ACCESS.WRITE,
    }, null, dynamic), S_OK);
    device.UpdateSubresource(dynamic.resource, 0, null, TEXELS, 8, 0);
    assert.equal(h.gpu.count('writeTexture'), 1);
    assert.ok(diverged(h, 'UpdateSubresource'));
});

test('CopyResource between textures is the GPU\'s, and into a staging one a read-back', async()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const source = {};
    assert.equal(device.CreateTexture2D(TEXTURE_2X2, [{ pSysMem: TEXELS, SysMemPitch: 8 }],
        source), S_OK);
    /** @type {{ resource?: any }} */
    const destination = {};
    assert.equal(device.CreateTexture2D(TEXTURE_2X2, null, destination), S_OK);
    device.CopyResource(destination.resource, source.resource);
    await h.present();
    const uploads = h.gpu.of('writeTexture');
    assert.equal(uploads.length, 1, 'the GPU has the only copy, and makes the other');
    const [made] = h.gpu.of('copyTextureToTexture');
    assert.equal(made.source.texture, uploads[0].destination.texture);
    assert.notEqual(made.destination.texture, uploads[0].destination.texture);
    assert.deepEqual([...made.destination.texture.bytes], [...TEXELS]);
    assert.deepEqual(h.divergences, []);

    // A staging copy is readable back through a map.
    /** @type {{ resource?: any }} */
    const staging = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Usage: D3D10_USAGE.STAGING, BindFlags: 0,
        CPUAccessFlags: D3D10_CPU_ACCESS.READ,
    }, null, staging), S_OK);
    device.CopyResource(staging.resource, source.resource);
    /** @type {{ data?: Uint8Array | null, rowPitch?: number }} */
    const mapped = {};
    assert.equal(await staging.resource.Map(0, D3D10_MAP.READ, 0, mapped), S_OK);
    assert.deepEqual([...(/** @type {Uint8Array} */ (mapped.data))], [...TEXELS]);
    assert.equal(mapped.rowPitch, 8);
    staging.resource.Unmap(0);
    assert.equal(h.gpu.count('writeTexture'), 1, 'a staging resource is never uploaded');

    // Out of a render target, the GPU copies what it drew, in its turn.
    /** @type {{ resource?: any }} */
    const target = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, BindFlags: D3D10_BIND.RENDER_TARGET },
        null, target), S_OK);
    device.CopyResource(destination.resource, target.resource);
    await h.present();
    const copies = h.gpu.of('copyTextureToTexture');
    assert.equal(copies.length, 2);
    assert.equal(copies[1].destination.texture, made.destination.texture);
    assert.deepEqual(copies[1].size, { width: 2, height: 2, depthOrArrayLayers: 1 });
    assert.ok(!diverged(h, 'copy out of a render target'));

    // A copy between resources of different extents is not a copy.
    device.CopyResource(destination.resource, h.backBuffer);
    assert.ok(diverged(h, 'different extents'));
});

test('CopySubresourceRegion places a box at the destination offset', async()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const source = {};
    assert.equal(device.CreateTexture2D(TEXTURE_2X2, [{ pSysMem: TEXELS, SysMemPitch: 8 }],
        source), S_OK);
    /** @type {{ resource?: any }} */
    const destination = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 4, Height: 4 }, null,
        destination), S_OK);
    device.CopySubresourceRegion(destination.resource, 0, 2, 1, 0, source.resource, 0,
        { left: 1, top: 0, front: 0, right: 2, bottom: 2, back: 1 });
    // And one out of a staging texture, whose bytes are here.
    /** @type {{ resource?: any }} */
    const staging = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Usage: D3D10_USAGE.STAGING, BindFlags: 0,
        CPUAccessFlags: D3D10_CPU_ACCESS.WRITE }, [{ pSysMem: TEXELS, SysMemPitch: 8 }], staging),
    S_OK);
    device.CopySubresourceRegion(destination.resource, 0, 0, 0, 0, staging.resource, 0,
        { left: 1, top: 0, front: 0, right: 2, bottom: 2, back: 1 });
    await h.present();
    const [copy] = h.gpu.of('copyTextureToTexture');
    assert.deepEqual(copy.source.origin, { x: 1, y: 0, z: 0 });
    assert.deepEqual(copy.destination.origin, { x: 2, y: 1, z: 0 });
    assert.deepEqual(copy.size, { width: 1, height: 2, depthOrArrayLayers: 1 });
    const column = [[0, 255, 0, 255], [255, 255, 255, 255]];
    const none = [0, 0, 0, 0];
    assert.deepEqual([...copy.destination.texture.bytes], [column[0], none, none, none,
        column[1], none, column[0], none, none, none, column[1], none, none,
        none, none, none].flat(),
    'each column where it was asked, and no more');
});

test('a render target view of a volume\'s W slices clears each of them, through a view of the'
    + ' volume whole', async()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const volume = {};
    assert.equal(device.CreateTexture3D({ Width: 4, Height: 4, Depth: 4, MipLevels: 1,
        Format: DXGI_FORMAT.R8G8B8A8_UNORM, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.RENDER_TARGET, CPUAccessFlags: 0, MiscFlags: 0 }, null, volume),
    S_OK);
    /** @type {{ view?: any }} */
    const rtv = {};
    assert.equal(device.CreateRenderTargetView(volume.resource, { Format: 0, ViewDimension: 8,
        MipSlice: 0, FirstWSlice: 1, WSize: 2 }, rtv), S_OK);
    device.ClearRenderTargetView(rtv.view, [1, 0, 0, 1]);
    await h.present();
    const slices = h.gpu.of('beginRenderPass').map((/** @type {any} */ call)=>{
        const [attachment] = call.descriptor.colorAttachments;
        return [attachment.view.viewDescriptor.dimension, attachment.depthSlice];
    });
    assert.deepEqual(slices, [['3d', 1], ['3d', 2]], 'the slices the view names, and no others');
    assert.deepEqual(h.divergences, []);
});

test('GenerateMips draws each level from the one above on the GPU', async()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2,
        Width: 4,
        Height: 4,
        MipLevels: 3,
        ArraySize: 2,
        BindFlags: D3D10_BIND.SHADER_RESOURCE | D3D10_BIND.RENDER_TARGET,
        MiscFlags: D3D10_RESOURCE_MISC.GENERATE_MIPS,
    }, null, texture), S_OK);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateShaderResourceView(texture.resource, null, view), S_OK);
    device.GenerateMips(view.view);
    await h.present();
    const passes = h.gpu.of('beginRenderPass').map((/** @type {any} */ call)=>{
        const target = call.descriptor.colorAttachments[0].view.viewDescriptor;
        return [target.baseArrayLayer, target.baseMipLevel];
    });
    assert.deepEqual(passes, [[0, 1], [0, 2], [1, 1], [1, 2]],
        'every level below the top, slice by slice');
    assert.equal(h.gpu.count('draw'), 4);
    const pipeline = h.gpu.of('createRenderPipeline').at(-1);
    assert.equal(pipeline.descriptor.fragment.targets[0].format, 'rgba8unorm');
    const sources = h.gpu.of('createBindGroup').map((/** @type {any} */ call)=>
        call.descriptor.entries[0].resource.viewDescriptor.baseMipLevel);
    assert.deepEqual(sources.slice(0, 2), [0, 1], 'each drawn from the level above it');
    assert.deepEqual(h.divergences, []);
});

test('GenerateMips draws a volume\'s levels slice by slice, and a texture\'s of one dimension',
    async()=>{
        // Wine's d3d11 test_generate_mips: a volume's levels came out empty.
        const h = harness();
        const bits = { Format: TEXTURE_2X2.Format, Usage: D3D10_USAGE.DEFAULT, CPUAccessFlags: 0,
            BindFlags: D3D10_BIND.SHADER_RESOURCE | D3D10_BIND.RENDER_TARGET,
            MiscFlags: D3D10_RESOURCE_MISC.GENERATE_MIPS, Width: 4, MipLevels: 3 };
        /** @type {{ resource?: any, view?: any }} */
        const out = {};
        assert.equal(h.device.CreateTexture3D({ ...bits, Height: 4, Depth: 4 }, null, out), S_OK);
        assert.equal(h.device.CreateShaderResourceView(out.resource, null, out), S_OK);
        h.device.GenerateMips(out.view);
        await h.present();
        const passes = ()=>h.gpu.of('beginRenderPass').map((/** @type {any} */ call)=>{
            const { view, depthSlice } = call.descriptor.colorAttachments[0];
            return [view.viewDescriptor.dimension, view.viewDescriptor.baseMipLevel, depthSlice];
        });
        assert.deepEqual(passes(), [['3d', 1, 0], ['3d', 1, 1], ['3d', 2, 0]]);
        assert.deepEqual(h.gpu.of('draw').map((/** @type {any} */ call)=>call.args.at(-1)),
            [0, 1, 0], 'the slice each draw reads for');
        assert.equal(h.device.CreateTexture1D({ ...bits, ArraySize: 1 }, null, out), S_OK);
        assert.equal(h.device.CreateShaderResourceView(out.resource, null, out), S_OK);
        h.device.GenerateMips(out.view);
        await h.present();
        assert.deepEqual(passes().slice(3).map(([dimension, level])=>[dimension, level]),
            [['2d', 1], ['2d', 2]]);
        assert.deepEqual(h.divergences, []);
    });

test('levels made and targets resolved every frame make no view and no bind group after the first',
    async()=>{
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 1, 0, 1]);
        /** @type {any} */
        const out = {};
        const made = { ...TEXTURE_2X2, Width: 16, Height: 16, MipLevels: 5,
            BindFlags: D3D10_BIND.SHADER_RESOURCE | D3D10_BIND.RENDER_TARGET,
            MiscFlags: D3D10_RESOURCE_MISC.GENERATE_MIPS };
        const mips = ['CreateTexture2D', 'CreateTexture3D'].map(create=>{
            assert.equal(device[create]({ ...made, ArraySize: 2, Depth: 4 }, null, out), S_OK);
            assert.equal(device.CreateShaderResourceView(out.resource, null, out), S_OK);
            return out.view;
        });
        const [RGBA8, SRGB] = [DXGI_FORMAT.R8G8B8A8_UNORM, DXGI_FORMAT.R8G8B8A8_UNORM_SRGB];
        const sampled = sampledTarget(h, DXGI_FORMAT.R8G8B8A8_TYPELESS, 4);
        const resolved = sampledTarget(h, DXGI_FORMAT.R8G8B8A8_TYPELESS);
        assert.equal(device.CreateRenderTargetView(sampled, { Format: RGBA8, ViewDimension: 6 },
            out), S_OK);
        device.OMSetRenderTargets([out.view], null);
        /** @type {number[][]} */
        const counts = [];
        for (let frame = 0; frame < 6; frame++)
        {
            device.Draw(3, 0);
            mips.forEach(view=>device.GenerateMips(view));
            // One texture seen in two formats: a view of each, both kept.
            device.ResolveSubresource(resolved, 0, sampled, 0, RGBA8);
            device.ResolveSubresource(resolved, 0, sampled, 0, SRGB);
            await h.present();
            counts.push([h.gpu.count('createView'), h.gpu.count('createBindGroup')]);
        }
        const formats = h.gpu.of('beginRenderPass').filter((/** @type {any} */ { descriptor })=>
            descriptor.label === 'pass:d3d10:resolve').map((/** @type {any} */ { descriptor })=>
            descriptor.colorAttachments[0].view.viewDescriptor.format);
        assert.deepEqual(formats.slice(-2), ['rgba8unorm', 'rgba8unorm-srgb']);
        assert.ok(counts[0][0] >= 19 && counts[0][1] >= 14, `${counts[0]}: some were made`);
        assert.deepEqual(counts, counts.map(()=>counts[0]), 'and none after');
        assert.deepEqual(h.divergences, []);
    });

test('GenerateMips on the processor filters a texture made for it and leaves any other alone',
    ()=>{
        // Without a GPU the host copy is the texture, and the filter runs there.
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(D3D10CreateDeviceAndSwapChain(null, D3D10_DRIVER_TYPE.HARDWARE, null, 0,
            D3D10_SDK_VERSION, null, {}, out, deviceRooms()), S_OK);
        const device = out.device;
        /** @type {{ resource?: any }} */
        const texture = {};
        assert.equal(device.CreateTexture2D({
            ...TEXTURE_2X2,
            MipLevels: 2,
            BindFlags: D3D10_BIND.SHADER_RESOURCE | D3D10_BIND.RENDER_TARGET,
            MiscFlags: D3D10_RESOURCE_MISC.GENERATE_MIPS,
        }, [{ pSysMem: TEXELS, SysMemPitch: 8 }], texture), S_OK);
        /** @type {{ view?: any }} */
        const view = {};
        assert.equal(device.CreateShaderResourceView(texture.resource, null, view), S_OK);
        device.GenerateMips(view.view);
        /** @type {{ resource?: any }} */
        const staging = {};
        assert.equal(device.CreateTexture2D({
            ...TEXTURE_2X2, MipLevels: 2, Usage: D3D10_USAGE.STAGING, BindFlags: 0,
            CPUAccessFlags: D3D10_CPU_ACCESS.READ,
        }, null, staging), S_OK);
        device.CopyResource(staging.resource, texture.resource);
        /** @type {{ data?: Uint8Array | null }} */
        const mapped = {};
        assert.equal(staging.resource.Map(1, D3D10_MAP.READ, 0, mapped), S_OK);
        // The average of red, green, blue and white: (255+0+0+255)/4 rounded.
        assert.deepEqual([...(mapped.data ?? [])], [128, 128, 128, 255]);
        staging.resource.Unmap(1);
    });

test('GenerateMips leaves a texture not made for it alone', ()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const plain = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, MipLevels: 2 },
        [{ pSysMem: TEXELS, SysMemPitch: 8 }, { pSysMem: new Uint8Array(4) }], plain), S_OK);
    /** @type {{ view?: any }} */
    const plainView = {};
    assert.equal(device.CreateShaderResourceView(plain.resource, null, plainView), S_OK);
    device.GenerateMips(plainView.view);
    assert.equal(h.gpu.count('writeTexture'), 2, 'two levels of initial data, nothing more');
    assert.equal(h.device.diagnostics().draws, 0);
});

// --- formats ---

/** One BC1 block of red: both endpoints 0xf800, every index zero. */
const RED_BLOCK = Object.freeze([0x00, 0xf8, 0x00, 0xf8, 0, 0, 0, 0]);

test('a block-compressed texture is decoded for a GPU without BC sampling', ()=>{
    const h = harness();
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(h.device.CreateTexture2D({
        ...TEXTURE_2X2, Width: 4, Height: 4, Format: DXGI_FORMAT.BC1_UNORM,
        Usage: D3D10_USAGE.IMMUTABLE,
    }, [{ pSysMem: Uint8Array.from(RED_BLOCK), SysMemPitch: 8 }], texture), S_OK);
    const uploads = h.gpu.of('writeTexture');
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].destination.texture.descriptor.format, 'rgba8unorm');
    assert.deepEqual(uploads[0].layout, { offset: 0, bytesPerRow: 16, rowsPerImage: 4 });
    assert.deepEqual([...uploads[0].bytes.subarray(0, 8)], [255, 0, 0, 255, 255, 0, 0, 255],
        'the block\'s red, texel by texel');
    assert.deepEqual(h.divergences, []);
});

test('a GPU with BC sampling keeps the blocks, sent through a staging buffer', async()=>{
    const h = harness({ compressedTextures: true });
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(h.device.CreateTexture2D({
        ...TEXTURE_2X2, Width: 8, Height: 4, Format: DXGI_FORMAT.BC1_TYPELESS,
        Usage: D3D10_USAGE.IMMUTABLE,
    }, [{ pSysMem: Uint8Array.from([...RED_BLOCK, ...RED_BLOCK]), SysMemPitch: 16 }], texture),
    S_OK);
    const made = h.gpu.of('createTexture').find((/** @type {any} */ call)=>
        call.descriptor.format.startsWith('bc1'));
    assert.ok(made, 'a BC1 texture');
    assert.equal(made.descriptor.format, 'bc1-rgba-unorm');
    assert.deepEqual(made.descriptor.viewFormats, ['bc1-rgba-unorm-srgb'],
        'a typeless one may be viewed as sRGB');
    assert.equal(h.gpu.count('writeTexture'), 0, 'blocks are never written directly');
    await h.present();
    const copy = h.gpu.of('copyBufferToTexture').find((/** @type {any} */ call)=>
        call.destination.texture === made.texture);
    assert.ok(copy, 'the blocks are copied in with the next frame');
    assert.deepEqual(copy.size, { width: 8, height: 4, depthOrArrayLayers: 1 });
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(h.device.CreateShaderResourceView(texture.resource,
        { Format: DXGI_FORMAT.BC1_UNORM_SRGB, ViewDimension: 4, MostDetailedMip: 0,
            MipLevels: 1 }, view), S_OK);
});

test('a buffer bound as a shader resource is storage, read through a uniform of its view',
    async()=>{
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ resource?: any }} */
        const data = {};
        assert.equal(device.CreateBuffer({
            ByteWidth: 48, Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.SHADER_RESOURCE,
            CPUAccessFlags: 0, MiscFlags: 0,
        }, { pSysMem: floatBytes([0, 0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 1]) }, data), S_OK);
        const made = h.gpu.of('createBuffer').at(-1);
        assert.ok((made.descriptor.usage & 0x80) !== 0, 'STORAGE');
        /** @type {{ view?: any }} */
        const view = {};
        assert.equal(device.CreateShaderResourceView(data.resource, {
            Format: DXGI_FORMAT.R32G32B32A32_FLOAT, ViewDimension: 1, ElementOffset: 1,
            ElementWidth: 2,
        }, view), S_OK);
        /** @type {{ shader?: any }} */
        const ps = {};
        assert.equal(device.CreatePixelShader(assemble({
            kind: SHADER_KIND.PIXEL,
            outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
            instructions: [
                dclResource(0, RESOURCE_DIMENSION.BUFFER, RETURN_TYPE.FLOAT),
                dclOutput(o(0)),
                ld(o(0), lu(0), t(0)),
                ret(),
            ],
        }), ps), S_OK);
        device.PSSetShader(ps.shader);
        device.PSSetShaderResources(0, [view.view]);
        device.Draw(3, 0);
        await h.present();
        assert.deepEqual(h.divergences, []);
        assert.equal(h.gpu.count('draw'), 1);
        const layout = h.gpu.of('createBindGroupLayout').find((/** @type {any} */ call)=>
            call.descriptor.label === 'd3d10:ps');
        assert.deepEqual(layout.descriptor.entries, [
            { binding: 16, visibility: 2, buffer: { type: 'read-only-storage' } },
            { binding: 160, visibility: 2, buffer: { type: 'uniform' } },
        ]);
        const group = h.gpu.of('createBindGroup').find((/** @type {any} */ call)=>
            call.descriptor.layout === layout.createBindGroupLayout);
        const [storage, uniform] = group.descriptor.entries;
        assert.equal(storage.resource.buffer, made.createBuffer, 'the buffer itself');
        assert.equal(storage.resource.size, 48);
        assert.deepEqual([...new Uint32Array(queuedBytes(h, uniform.resource.buffer).slice()
            .buffer)], [DXGI_FORMAT.R32G32B32A32_FLOAT, 1, 2, 16],
        'format, first element, element count, element size');
    });

test('buffer views that say the same read one uniform, however many a program makes', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ resource?: any }} */
    const data = {};
    assert.equal(device.CreateBuffer({
        ByteWidth: 48, Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.SHADER_RESOURCE,
        CPUAccessFlags: 0, MiscFlags: 0,
    }, { pSysMem: floatBytes([0, 0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 1]) }, data), S_OK);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.BUFFER, RETURN_TYPE.FLOAT),
            dclOutput(o(0)),
            ld(o(0), lu(0), t(0)),
            ret(),
        ],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    /** @param {number} first */
    const drawThrough = first=>{
        /** @type {{ view?: any }} */
        const view = {};
        assert.equal(device.CreateShaderResourceView(data.resource, {
            Format: DXGI_FORMAT.R32G32B32A32_FLOAT, ViewDimension: 1, ElementOffset: first,
            ElementWidth: 2,
        }, view), S_OK);
        device.PSSetShaderResources(0, [view.view]);
        device.Draw(3, 0);
    };
    const uniforms = ()=>h.gpu.of('createBuffer').filter((/** @type {any} */ call)=>
        String(call.descriptor.label).startsWith('d3d10:buffer-view')).length;
    drawThrough(1);
    drawThrough(1);
    drawThrough(1);
    await h.present();
    assert.equal(uniforms(), 1, 'three views of one description');
    drawThrough(0);
    await h.present();
    assert.equal(uniforms(), 2, 'and one more for another');
    assert.deepEqual(h.divergences, []);
});

test('however many distinct buffer views a program makes, their uniforms stay bounded, and'
    + ' none a frame reads is destroyed before it is submitted',
{ timeout: 60_000 }, async()=>{
    const h = harness();
    const MOST = 2 * generationOf('uniform');
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ resource?: any }} */
    const data = {};
    assert.equal(device.CreateBuffer({
        ByteWidth: 16 * (3 * MOST), Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.SHADER_RESOURCE,
        CPUAccessFlags: 0, MiscFlags: 0,
    }, null, data), S_OK);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.BUFFER, RETURN_TYPE.FLOAT),
            dclOutput(o(0)),
            ld(o(0), lu(0), t(0)),
            ret(),
        ],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    /** @param {number} first */
    const drawThrough = first=>{
        /** @type {{ view?: any }} */
        const view = {};
        assert.equal(device.CreateShaderResourceView(data.resource, {
            Format: DXGI_FORMAT.R32G32B32A32_FLOAT, ViewDimension: 1, ElementOffset: first,
            ElementWidth: 2,
        }, view), S_OK);
        device.PSSetShaderResources(0, [view.view]);
        device.Draw(3, 0);
        view.view.release();
    };
    let read = 0;
    const submit = h.gpu.queue.submit;
    h.gpu.queue.submit = buffers=>{
        for (const { descriptor } of h.gpu.of('createBindGroup'))
        {
            for (const { resource } of descriptor.entries)
            {
                assert.ok(!resource.buffer?.destroyed);
                read += resource.buffer?.descriptor.label.startsWith('d3d10:buffer-view') ? 1 : 0;
            }
        }
        submit(buffers);
        h.gpu.reset();
    };
    /** @type {Set<any>} */
    const alive = new Set();
    const made = h.gpu.device.createBuffer;
    h.gpu.device.createBuffer = descriptor=>{
        const buffer = made(descriptor);
        if (descriptor.label.startsWith('d3d10:buffer-view'))
        {
            const { destroy } = buffer;
            alive.add(buffer);
            buffer.destroy = ()=>{
                alive.delete(buffer);
                destroy();
            };
        }
        return buffer;
    };
    for (let first = 0; first < 2 * MOST; first += 1)
    {
        drawThrough(first);
        if (first % 500 === 499)
        {
            await h.present();
        }
    }
    await h.present();
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    assert.ok(read >= 2 * MOST, `every view drawn through (${read})`);
    // Two generations, and what the frames before the last turn may still ask for.
    assert.ok(alive.size <= MOST + 4 * 500, `held ${alive.size}`);
});

test('a buffer view in a format with no decoding reads zeros and says so', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ resource?: any }} */
    const data = {};
    assert.equal(device.CreateBuffer({
        ByteWidth: 16, Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.SHADER_RESOURCE,
        CPUAccessFlags: 0, MiscFlags: 0,
    }, { pSysMem: new Uint8Array(16) }, data), S_OK);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateShaderResourceView(data.resource, {
        Format: DXGI_FORMAT.R8G8B8A8_UNORM_SRGB, ViewDimension: 1, ElementOffset: 0,
        ElementWidth: 4,
    }, view), S_OK);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.BUFFER, RETURN_TYPE.FLOAT),
            dclOutput(o(0)),
            ld(o(0), lu(0), t(0)),
            ret(),
        ],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    device.PSSetShaderResources(0, [view.view]);
    device.Draw(3, 0);
    await h.present();
    assert.ok(diverged(h, 'no decoding is kept'), h.divergences.join('\n'));
    assert.equal(h.gpu.count('draw'), 1, 'the draw still happens');
});

/**
 * A render target view over a texture of its own.
 *
 * @param {ReturnType<typeof harness>} h
 * @param {number} [size]
 * @param {number} [format]
 */
function renderTarget(h, size = 8, format = DXGI_FORMAT.R8G8B8A8_UNORM){
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(h.device.CreateTexture2D({
        ...TEXTURE_2X2, Width: size, Height: size, Format: format,
        BindFlags: D3D10_BIND.RENDER_TARGET,
    }, null, texture), S_OK);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(h.device.CreateRenderTargetView(texture.resource, null, view), S_OK);
    return { texture: texture.resource, view: view.view,
        made: h.gpu.of('createTexture').at(-1) };
}

/**
 * A pixel shader writing a constant colour to each of the targets named.
 *
 * @param {number[]} indices
 */
function multiTargetPixelShader(indices){
    return assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: indices.map(index=>({ name: 'SV_TARGET', index,
            systemValue: SYSTEM_VALUE.TARGET, register: index })),
        instructions: [
            ...indices.map(index=>dclOutput(o(index))),
            ...indices.map(index=>mov(o(index), l(index, 0, 0, 1))),
            ret(),
        ],
    });
}

test('several render targets are drawn into at once, each at its slot', async()=>{
    // After Wine's d3d10core test_multiple_render_targets.
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    const first = renderTarget(h);
    const second = renderTarget(h);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(multiTargetPixelShader([0, 1]), ps), S_OK);
    device.PSSetShader(ps.shader);
    device.OMSetRenderTargets([first.view, second.view], null);
    device.ClearRenderTargetView(second.view, [1, 0, 0, 1]);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.divergences, []);
    const pass = h.gpu.of('beginRenderPass').find((/** @type {any} */ call)=>
        call.descriptor.colorAttachments.length === 2);
    assert.ok(pass, 'one pass with both targets attached');
    const [zero, one] = pass.descriptor.colorAttachments;
    assert.equal(zero.view.texture, first.made.texture);
    assert.equal(zero.loadOp, 'load');
    assert.equal(one.view.texture, second.made.texture);
    assert.deepEqual([one.loadOp, one.clearValue], ['clear', { r: 1, g: 0, b: 0, a: 1 }],
        'the clear still waiting on the second target is made by the pass');
    const pipeline = h.gpu.of('createRenderPipeline').at(-1);
    assert.deepEqual(pipeline.descriptor.fragment.targets.map((/** @type {any} */ target)=>
        [target.format, target.writeMask]), [['rgba8unorm', 0xf], ['rgba8unorm', 0xf]]);
    const fragment = h.gpu.of('createShaderModule').at(-1).descriptor.code;
    assert.match(fragment, /@location\(0\) target0/);
    assert.match(fragment, /@location\(1\) target1/);
    assert.equal(h.gpu.count('draw'), 1);
});

test('a slot the shader does not write keeps what it holds, and an output with no target'
    + ' is left out', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    const second = renderTarget(h);
    device.OMSetRenderTargets([null, second.view], null);
    device.Draw(3, 0);
    await h.present();
    const [pass] = h.gpu.of('beginRenderPass');
    assert.equal(pass.descriptor.colorAttachments[0], null, 'nothing bound in slot zero');
    assert.equal(pass.descriptor.colorAttachments[1].view.texture, second.made.texture);
    const pipeline = h.gpu.of('createRenderPipeline').at(-1);
    const [zero, one] = pipeline.descriptor.fragment.targets;
    assert.equal(zero, null);
    assert.equal(one.writeMask, 0, 'the shader writes target zero only');
    const fragment = h.gpu.of('createShaderModule').at(-1).descriptor.code;
    assert.doesNotMatch(fragment, /FragmentOut/, 'its one output has nowhere to go');
    assert.match(fragment, /@fragment fn fragmentMain\(\) \{/);
});

test('a draw with a depth target and no render target draws depth alone', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ resource?: any }} */
    const depth = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Width: 8, Height: 8, Format: DXGI_FORMAT.D32_FLOAT,
        BindFlags: D3D10_BIND.DEPTH_STENCIL,
    }, null, depth), S_OK);
    /** @type {{ view?: any }} */
    const dsv = {};
    assert.equal(device.CreateDepthStencilView(depth.resource, null, dsv), S_OK);
    device.OMSetRenderTargets([], dsv.view);
    device.ClearDepthStencilView(dsv.view, 1, 0.5, 0);
    device.Draw(3, 0);
    await h.present();
    assert.equal(h.gpu.count('draw'), 1, 'drawn, not skipped for want of a colour target');
    const pass = h.gpu.of('beginRenderPass').find((/** @type {any} */ call)=>
        call.descriptor.depthStencilAttachment);
    assert.deepEqual(pass.descriptor.colorAttachments, []);
    assert.equal(pass.descriptor.depthStencilAttachment.depthLoadOp, 'clear');
    assert.deepEqual(h.gpu.of('createRenderPipeline').at(-1).descriptor.fragment.targets, []);
    assert.deepEqual(h.device.diagnostics().skipped.noTarget, 0);
});

test('a 10.1 blend state blends each target by its own description', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    const first = renderTarget(h);
    const second = renderTarget(h);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(multiTargetPixelShader([0, 1]), ps), S_OK);
    device.PSSetShader(ps.shader);
    const plain = { BlendEnable: false, SrcBlend: D3D10_BLEND.ONE, DestBlend: D3D10_BLEND.ZERO,
        BlendOp: D3D10_BLEND_OP.ADD, SrcBlendAlpha: D3D10_BLEND.ONE,
        DestBlendAlpha: D3D10_BLEND.ZERO, BlendOpAlpha: D3D10_BLEND_OP.ADD,
        RenderTargetWriteMask: 0xf };
    /** @type {{ state?: any }} */
    const blend = {};
    assert.equal(device.CreateBlendState1({
        AlphaToCoverageEnable: false, IndependentBlendEnable: true,
        RenderTarget: [plain, { ...plain, BlendEnable: true, SrcBlend: D3D10_BLEND.SRC_ALPHA,
            DestBlend: D3D10_BLEND.INV_SRC_ALPHA, RenderTargetWriteMask: 0x7 },
        plain, plain, plain, plain, plain, plain],
    }, blend), S_OK);
    device.OMSetBlendState(blend.state, null, 0xffffffff);
    device.OMSetRenderTargets([first.view, second.view], null);
    device.Draw(3, 0);
    await h.present();
    const [zero, one] = h.gpu.of('createRenderPipeline').at(-1).descriptor.fragment.targets;
    assert.equal(zero.blend, undefined);
    assert.deepEqual(one.blend.color, { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha',
        operation: 'add' });
    assert.equal(one.writeMask, 0x7);

    // MIN and MAX take no factors, whichever the program set: WebGPU refuses any but one.
    assert.equal(device.CreateBlendState1({
        AlphaToCoverageEnable: false, IndependentBlendEnable: false,
        RenderTarget: [{ ...plain, BlendEnable: true, SrcBlend: D3D10_BLEND.INV_DEST_COLOR,
            BlendOp: D3D10_BLEND_OP.MAX, SrcBlendAlpha: D3D10_BLEND.SRC1_ALPHA,
            BlendOpAlpha: D3D10_BLEND_OP.MIN }, plain, plain, plain, plain, plain, plain, plain],
    }, blend), S_OK);
    device.OMSetBlendState(blend.state, null, 0xffffffff);
    device.Draw(3, 0);
    await h.present();
    assert.equal(h.gpu.count('draw'), 2, h.divergences.join('; '));
    const [extreme] = h.gpu.of('createRenderPipeline').at(-1).descriptor.fragment.targets;
    assert.deepEqual(extreme.blend, {
        color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
        alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'min' } });
});

test('a blend by the shader\'s second output takes both outputs to the first target where the'
    + ' GPU has dual-source-blending, and is refused by name where not (test_dual_source_blend)',
async()=>{
    /** @param {string[]} features */
    const drawn = async features=>{
        const h = harness({ fake: { features } });
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        const first = renderTarget(h);
        /** @type {{ shader?: any }} */
        const ps = {};
        assert.equal(device.CreatePixelShader(multiTargetPixelShader([0, 1]), ps), S_OK);
        device.PSSetShader(ps.shader);
        const plain = { BlendEnable: false, SrcBlend: D3D10_BLEND.ONE,
            DestBlend: D3D10_BLEND.ZERO, BlendOp: D3D10_BLEND_OP.ADD,
            SrcBlendAlpha: D3D10_BLEND.ONE, DestBlendAlpha: D3D10_BLEND.ZERO,
            BlendOpAlpha: D3D10_BLEND_OP.ADD, RenderTargetWriteMask: 0xf };
        /** @type {{ state?: any }} */
        const blend = {};
        assert.equal(device.CreateBlendState1({
            AlphaToCoverageEnable: false, IndependentBlendEnable: false,
            RenderTarget: [{ ...plain, BlendEnable: true, SrcBlend: D3D10_BLEND.SRC1_COLOR,
                DestBlend: D3D10_BLEND.INV_SRC1_ALPHA }, plain, plain, plain, plain, plain, plain,
            plain],
        }, blend), S_OK);
        device.OMSetBlendState(blend.state, null, 0xffffffff);
        device.OMSetRenderTargets([first.view], null);
        device.Draw(3, 0);
        await h.present();
        return h;
    };
    const dual = await drawn(['dual-source-blending']);
    const pipeline = dual.gpu.of('createRenderPipeline').at(-1).descriptor;
    assert.deepEqual(pipeline.fragment.targets[0].blend.color, { srcFactor: 'src1',
        dstFactor: 'one-minus-src1-alpha', operation: 'add' });
    const fragment = dual.gpu.of('createShaderModule').at(-1).descriptor.code;
    assert.match(fragment, /enable dual_source_blending;/);
    assert.match(fragment, /@location\(0\) @blend_src\(0\) target0: /);
    assert.match(fragment, /@location\(0\) @blend_src\(1\) target1: /);
    assert.equal(dual.gpu.count('draw'), 1);
    const single = await drawn([]);
    assert.equal(single.gpu.count('draw'), 0);
    assert.ok(single.divergences.some(said=>/without dual-source-blending/.test(said)),
        single.divergences.join('\n'));
});

test('a render target of another size than the first is not drawn into, and says so',
    async()=>{
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        const first = renderTarget(h, 8);
        const small = renderTarget(h, 4);
        device.OMSetRenderTargets([first.view, small.view], null);
        device.Draw(3, 0);
        await h.present();
        assert.ok(diverged(h, 'another size than the first'));
        const [pass] = h.gpu.of('beginRenderPass');
        assert.equal(pass.descriptor.colorAttachments.length, 1);
    });

test('a target in a format this GPU does not draw into is lost alone, not with the frame',
    async()=>{
        // R8G8B8A8_SNORM is a render target at feature level 10.0; WebGPU draws
        // into rgba8snorm only with texture-formats-tier1, and refused the
        // texture, and every pass into it, without.
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        const snorm = renderTarget(h, 8, DXGI_FORMAT.R8G8B8A8_SNORM);
        assert.equal(snorm.made.descriptor.usage & 0x10, 0, 'made without RENDER_ATTACHMENT');
        device.OMSetRenderTargets([h.renderTargetView, snorm.view], null);
        device.Draw(3, 0);
        await h.present();
        assert.ok(diverged(h, 'lost: a draw into a rgba8snorm target'));
        const [pass] = h.gpu.of('beginRenderPass');
        assert.equal(pass.descriptor.colorAttachments.filter(Boolean).length, 1);
        assert.deepEqual(h.gpu.errors, [], 'the GPU took the frame');

        const tier1 = harness({ fake: { features: ['texture-formats-tier1'] } });
        const drawn = renderTarget(tier1, 8, DXGI_FORMAT.R8G8B8A8_SNORM);
        assert.ok(drawn.made.descriptor.usage & 0x10, 'with tier1, a target');
    });

test('a float target\'s slice past the first is read back through a staging copy', async()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const target = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Width: 4, Height: 4, ArraySize: 2,
        Format: DXGI_FORMAT.R16G16B16A16_FLOAT, BindFlags: D3D10_BIND.RENDER_TARGET,
    }, null, target), S_OK);
    const made = h.gpu.of('createTexture').at(-1);
    /** @type {{ resource?: any }} */
    const staging = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Width: 4, Height: 4, Format: DXGI_FORMAT.R16G16B16A16_FLOAT,
        Usage: D3D10_USAGE.STAGING, BindFlags: 0, CPUAccessFlags: D3D10_CPU_ACCESS.READ,
    }, null, staging), S_OK);
    // Subresource 1 of a one-level, two-slice texture is its second slice.
    device.CopySubresourceRegion(staging.resource, 0, 0, 0, 0, target.resource, 1, null);
    assert.ok(!diverged(h, 'copy out of'), h.divergences.join('\n'));
    await h.present();
    const copy = h.gpu.of('copyTextureToBuffer').find((/** @type {any} */ call)=>
        call.source.texture === made.texture);
    assert.ok(copy, 'read back on the GPU');
    assert.deepEqual(copy.source.origin, { x: 0, y: 0, z: 1 });
    assert.equal(copy.destination.bytesPerRow, 256);
    /** @type {{ data?: Uint8Array | null }} */
    const mapped = {};
    assert.equal(staging.resource.Map(0, D3D10_MAP.READ, 0, mapped), S_OK);
    assert.equal(mapped.data?.length, 4 * 4 * 8);
    staging.resource.Unmap(0);
});

test('a B8G8R8X8 target keeps its unused byte an alpha of one: cleared so, never drawn into,'
    + ' uploaded so (test_blend)', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    const bytes = new Uint8Array(64).fill(0x11);
    /** @type {{ resource?: any }} */
    const target = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 4, Height: 4,
        Format: DXGI_FORMAT.B8G8R8X8_UNORM,
        BindFlags: D3D10_BIND.RENDER_TARGET | D3D10_BIND.SHADER_RESOURCE },
    [{ pSysMem: bytes, SysMemPitch: 16, SysMemSlicePitch: 0 }], target), S_OK);
    /** @type {{ view?: any }} */
    const rtv = {};
    assert.equal(device.CreateRenderTargetView(target.resource, null, rtv), S_OK);
    device.OMSetRenderTargets([rtv.view], null);
    device.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 4, Height: 4, MinDepth: 0,
        MaxDepth: 1 }]);
    device.ClearRenderTargetView(rtv.view, [0.5, 0.5, 0.5, 0]);
    device.Draw(3, 0);
    await h.present();
    const upload = h.gpu.of('writeTexture').find((/** @type {any} */ call)=>
        call.bytes?.length === 64);
    assert.ok(upload, 'the texels sent');
    assert.deepEqual([...upload.bytes.subarray(0, 8)], [0x11, 0x11, 0x11, 0xff, 0x11, 0x11, 0x11,
        0xff]);
    const pass = h.gpu.of('beginRenderPass').find((/** @type {any} */ call)=>
        call.descriptor.colorAttachments[0]?.loadOp === 'clear');
    assert.equal(pass.descriptor.colorAttachments[0].clearValue.a, 1);
    const pipeline = h.gpu.of('createRenderPipeline').at(-1);
    assert.equal(pipeline.descriptor.fragment.targets[0].writeMask, 0x7);
});

test('a part of a B8G8R8X8 texture is uploaded with its unused byte an alpha of one too', async()=>{
    const h = harness();
    /** @type {{ resource?: any }} */
    const made = {};
    assert.equal(h.device.CreateTexture2D({ ...TEXTURE_2X2, Format: DXGI_FORMAT.B8G8R8X8_UNORM,
        BindFlags: D3D10_BIND.SHADER_RESOURCE },
    [{ pSysMem: new Uint8Array(16).fill(0x11), SysMemPitch: 8, SysMemSlicePitch: 0 }], made), S_OK);
    h.device.UpdateSubresource(made.resource, 0, { left: 1, top: 0, front: 0, right: 2, bottom: 1,
        back: 1 }, new Uint8Array(4).fill(0x22), 4, 0);
    await h.present();
    const { texture } = h.gpu.of('createTexture').find((/** @type {any} */ call)=>
        call.descriptor.format === 'bgra8unorm' && call.texture.bytes?.length === 16
        && call.texture.bytes[0] === 0x11);
    assert.deepEqual([...texture.bytes.subarray(0, 8)], [0x11, 0x11, 0x11, 0xff,
        0x22, 0x22, 0x22, 0xff]);
});

test('a part written into an A8 target leaves the rest as it was drawn', async()=>{
    const h = harness();
    /** @type {{ resource?: any }} */
    const made = {};
    assert.equal(h.device.CreateTexture2D({ ...TEXTURE_2X2, Format: DXGI_FORMAT.A8_UNORM,
        BindFlags: D3D10_BIND.RENDER_TARGET }, null, made), S_OK);
    /** @type {{ view?: any }} */
    const rtv = {};
    assert.equal(h.device.CreateRenderTargetView(made.resource, null, rtv), S_OK);
    h.device.ClearRenderTargetView(rtv.view, [1, 1, 1, 1]);
    h.device.UpdateSubresource(made.resource, 0, { left: 1, top: 0, front: 0, right: 2, bottom: 1,
        back: 1 }, Uint8Array.of(0x22), 1, 0);
    await h.present();
    const { texture } = h.gpu.of('createTexture').find((/** @type {any} */ call)=>
        call.texture.bytes?.length === 16);
    assert.deepEqual([...texture.bytes.filter((/** @type {number} */ _, /** @type {number} */ at)=>
        at % 4 === 3)],
    [0xff, 0x22, 0xff, 0xff]);
});

test('an A8 target comes back to a staging copy as the alpha of the RGBA it is kept as'
    + ' (test_render_a8)', async()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const target = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 4, Height: 4,
        Format: DXGI_FORMAT.A8_UNORM, BindFlags: D3D10_BIND.RENDER_TARGET }, null, target), S_OK);
    /** @type {{ view?: any }} */
    const rtv = {};
    assert.equal(device.CreateRenderTargetView(target.resource, null, rtv), S_OK);
    device.ClearRenderTargetView(rtv.view, [1, 1, 1, 0.5]);
    /** @type {{ resource?: any }} */
    const staging = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 4, Height: 4,
        Format: DXGI_FORMAT.A8_UNORM, Usage: D3D10_USAGE.STAGING, BindFlags: 0,
        CPUAccessFlags: D3D10_CPU_ACCESS.READ }, null, staging), S_OK);
    device.CopyResource(staging.resource, target.resource);
    assert.ok(!diverged(h, 'copy out of'), h.divergences.join('\n'));
    await h.present();
    /** @type {{ data?: Uint8Array | null, rowPitch?: number }} */
    const mapped = {};
    assert.equal(await staging.resource.Map(0, D3D10_MAP.READ, 0, mapped), S_OK);
    assert.deepEqual([...(mapped.data ?? new Uint8Array(4)).subarray(0, 4)], [128, 128, 128, 128]);
    staging.resource.Unmap(0);
});

test('a one-dimensional texture is kept as one row of a two-dimensional one', ()=>{
    // WebGPU's 1D texture has one level and one layer; Direct3D's has both.
    const h = harness();
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(h.device.CreateTexture1D({
        Width: 8, MipLevels: 4, ArraySize: 2, Format: DXGI_FORMAT.R8G8B8A8_UNORM,
        Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.SHADER_RESOURCE, CPUAccessFlags: 0,
        MiscFlags: 0,
    }, null, texture), S_OK);
    const made = h.gpu.of('createTexture').at(-1);
    assert.equal(made.descriptor.dimension, '2d');
    assert.deepEqual(made.descriptor.size, { width: 8, height: 1, depthOrArrayLayers: 2 });
    assert.equal(made.descriptor.mipLevelCount, 4);
});

test('a typeless depth buffer is kept as depth, drawn through one view and read through'
    + ' another', async()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const shadow = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Width: 8, Height: 8, Format: DXGI_FORMAT.R24G8_TYPELESS,
        BindFlags: D3D10_BIND.DEPTH_STENCIL | D3D10_BIND.SHADER_RESOURCE,
    }, null, shadow), S_OK);
    const made = h.gpu.of('createTexture').at(-1);
    assert.equal(made.descriptor.format, 'depth24plus-stencil8');
    /** @type {{ view?: any }} */
    const dsv = {};
    assert.equal(device.CreateDepthStencilView(shadow.resource,
        { Format: DXGI_FORMAT.D24_UNORM_S8_UINT, ViewDimension: 3, MipSlice: 0 }, dsv), S_OK);
    /** @type {{ view?: any }} */
    const srv = {};
    assert.equal(device.CreateShaderResourceView(shadow.resource,
        { Format: DXGI_FORMAT.R24_UNORM_X8_TYPELESS, ViewDimension: 4, MostDetailedMip: 0,
            MipLevels: 1 }, srv), S_OK);

    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    device.OMSetRenderTargets([h.renderTargetView], dsv.view);
    device.ClearDepthStencilView(dsv.view, D3D10_CLEAR.DEPTH, 1, 0);
    device.Draw(3, 0);
    await h.present();
    const pass = h.gpu.of('beginRenderPass')[0];
    const depth = pass.descriptor.depthStencilAttachment;
    assert.equal(depth.view.viewDescriptor.format, 'depth24plus-stencil8');
    assert.equal(depth.depthLoadOp, 'clear');
    assert.equal(depth.stencilLoadOp, 'load');
    assert.deepEqual(h.divergences, []);
});

test('a depth buffer read through a float view, on a device that filters no 32-bit float, is'
    + ' read as a depth texture', async()=>{
    // A shadow map or a depth read back: the shader declares a float texture,
    // which binds no depth texture in WebGPU; it was read as an empty one.
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const depth = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Width: 8, Height: 8, Format: DXGI_FORMAT.R24G8_TYPELESS,
        BindFlags: D3D10_BIND.DEPTH_STENCIL | D3D10_BIND.SHADER_RESOURCE,
    }, null, depth), S_OK);
    /** @type {{ view?: any }} */
    const srv = {};
    assert.equal(device.CreateShaderResourceView(depth.resource,
        { Format: DXGI_FORMAT.R24_UNORM_X8_TYPELESS, ViewDimension: 4, MostDetailedMip: 0,
            MipLevels: 1 }, srv), S_OK);
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
            dclOutput(o(0)), ld(o(0), r(0), t(0)), ret(),
        ],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    device.PSSetShaderResources(0, [srv.view]);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.divergences.filter(detail=>/empty texture/.test(detail)), []);
    assert.ok(h.gpu.of('createShaderModule').some(call=>
        /var t0: texture_depth_2d;/.test(call.descriptor.code)), 'declared as a depth texture');
    assert.deepEqual(h.gpu.errors, []);
    assert.equal(h.gpu.count('draw'), 1);
});

for (const shape of [
    { name: 'R24G8_TYPELESS through D24_UNORM_S8_UINT, read as R24_UNORM_X8_TYPELESS',
        typeless: DXGI_FORMAT.R24G8_TYPELESS, dsv: DXGI_FORMAT.D24_UNORM_S8_UINT,
        srv: DXGI_FORMAT.R24_UNORM_X8_TYPELESS, slices: 1 },
    { name: 'R32_TYPELESS through D32_FLOAT, read as R32_FLOAT',
        typeless: DXGI_FORMAT.R32_TYPELESS, dsv: DXGI_FORMAT.D32_FLOAT,
        srv: DXGI_FORMAT.R32_FLOAT, slices: 1 },
    { name: 'R16_TYPELESS through D16_UNORM, read as R16_UNORM',
        typeless: DXGI_FORMAT.R16_TYPELESS, dsv: DXGI_FORMAT.D16_UNORM,
        srv: DXGI_FORMAT.R16_UNORM, slices: 1 },
    { name: 'an array of two R32_TYPELESS slices, read as an R32_FLOAT array',
        typeless: DXGI_FORMAT.R32_TYPELESS, dsv: DXGI_FORMAT.D32_FLOAT,
        srv: DXGI_FORMAT.R32_FLOAT, slices: 2 },
])
{
    test('a depth buffer drawn into and sampled as floats through a filtering sampler reads its'
        + ` depth: ${shape.name}`, async()=>{
        // Shadow maps, SSAO and soft particles: depth drawn through a
        // depth-stencil view, then sampled, filtered, as a float texture.
        // WebGPU binds a depth texture to no float binding: it was read as an
        // empty texture, or at its nearest texel through a depth declaration.
        // The draw reads a float twin, filled from the depth before each read
        // that follows a write into it.
        const h = harness({ fake: { features: ['float32-filterable'] } });
        const { device } = h;
        const array = shape.slices > 1;
        /** @type {{ resource?: any }} */
        const depth = {};
        assert.equal(device.CreateTexture2D({
            ...TEXTURE_2X2, Width: 8, Height: 8, ArraySize: shape.slices, Format: shape.typeless,
            BindFlags: D3D10_BIND.DEPTH_STENCIL | D3D10_BIND.SHADER_RESOURCE,
        }, null, depth), S_OK);
        const made = h.gpu.of('createTexture').at(-1);
        assert.match(made.descriptor.format, /^depth/);
        /** @type {{ view?: any }} */
        const dsv = {};
        assert.equal(device.CreateDepthStencilView(depth.resource, array
            ? { Format: shape.dsv, ViewDimension: 4, MipSlice: 0, FirstArraySlice: 1,
                ArraySize: 1 }
            : { Format: shape.dsv, ViewDimension: 3, MipSlice: 0 }, dsv), S_OK);
        /** @type {{ view?: any }} */
        const srv = {};
        assert.equal(device.CreateShaderResourceView(depth.resource, array
            ? { Format: shape.srv, ViewDimension: 5, MostDetailedMip: 0, MipLevels: 1,
                FirstArraySlice: 0, ArraySize: 2 }
            : { Format: shape.srv, ViewDimension: 4, MostDetailedMip: 0, MipLevels: 1 },
        srv), S_OK);
        /** @type {{ state?: any }} */
        const sampler = {};
        assert.equal(device.CreateSamplerState({
            Filter: D3D10_FILTER.MIN_MAG_MIP_LINEAR,
            AddressU: D3D10_TEXTURE_ADDRESS.CLAMP, AddressV: D3D10_TEXTURE_ADDRESS.CLAMP,
            AddressW: D3D10_TEXTURE_ADDRESS.CLAMP, MipLODBias: 0, MaxAnisotropy: 1,
            ComparisonFunc: 0, BorderColor: [0, 0, 0, 0], MinLOD: 0, MaxLOD: 8,
        }, sampler), S_OK);
        const drawn = bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ shader?: any }} */
        const reader = {};
        assert.equal(device.CreatePixelShader(assemble({
            kind: SHADER_KIND.PIXEL,
            outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
            instructions: [
                dclResource(0, array ? RESOURCE_DIMENSION.TEXTURE2DARRAY
                    : RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclSampler(0),
                dclOutput(o(0)), sample(o(0), r(0), t(0), s(0)), ret(),
            ],
        }), reader), S_OK);
        const write = ()=>{
            device.PSSetShaderResources(0, [null]);
            device.PSSetShader(drawn.ps);
            device.OMSetRenderTargets([h.renderTargetView], dsv.view);
            device.Draw(3, 0);
        };
        const read = ()=>{
            device.OMSetRenderTargets([h.renderTargetView], null);
            device.PSSetShader(reader.shader);
            device.PSSetShaderResources(0, [srv.view]);
            device.PSSetSamplers(0, [sampler.state]);
            device.Draw(3, 0);
        };
        device.ClearDepthStencilView(dsv.view, D3D10_CLEAR.DEPTH, 0.5, 0);
        write();
        read();
        write();
        read();
        // Nothing drawn into the depth since: the twin holds it already.
        read();
        await h.present();

        assert.deepEqual(h.divergences.filter(detail=>/empty texture|nearest texel/.test(detail)),
            []);
        assert.deepEqual(h.gpu.errors, []);
        const draws = h.gpu.calls.flatMap((/** @type {any} */ call, /** @type {number} */ at)=>
            (call.op === 'draw' ? [at] : []));
        assert.equal(draws.length, 5);
        const fills = h.gpu.calls.flatMap((/** @type {any} */ call, /** @type {number} */ at)=>
            (call.op === 'dispatchWorkgroups' && (call.group?.entries ?? []).some(
                (/** @type {any} */ entry)=>entry.resource?.texture === made.texture) ? [at] : []));
        assert.equal(fills.length, 2, 'filled after each draw into the depth, and only then');
        assert.ok(draws[0] < fills[0] && fills[0] < draws[1], 'the first read sees the first draw');
        assert.ok(draws[2] < fills[1] && fills[1] < draws[3], 'the second read sees the second');
        const fill = h.gpu.calls[fills[0]];
        const twin = fill.group.entries.find((/** @type {any} */ entry)=>
            entry.resource?.texture && entry.resource.texture !== made.texture).resource.texture;
        assert.equal(twin.descriptor.format, 'r32float');
        assert.equal(twin.descriptor.size.depthOrArrayLayers ?? 1, shape.slices);
        // Each read binds a view of the twin where the shader samples t0, and
        // the depth texture itself is bound to no draw.
        const groups = h.gpu.of('createBindGroup').map((/** @type {any} */ call)=>
            call.descriptor.entries);
        assert.ok(groups.some((/** @type {any[]} */ entries)=>entries.some(entry=>
            entry.resource?.texture === twin)), 'the twin is bound');
        assert.ok(!groups.some((/** @type {any[]} */ entries)=>entries.some(entry=>
            entry.resource?.texture === made.texture)
            && !entries.some(entry=>entry.resource?.texture === twin)),
        'the depth texture is bound only where its twin is filled');
        assert.ok(h.gpu.of('createShaderModule').some(call=>
            new RegExp(`var t0: texture_${array ? '2d_array' : '2d'}<f32>;`)
                .test(call.descriptor.code)), 'declared as a float texture');
    });
}

test('a depth buffer cleared and then read through a view, not bound, is cleared before the draw'
    + ' reads it (test_depth_stencil_sampling, d3d11.c:10676)', async()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const depth = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Width: 8, Height: 8, Format: DXGI_FORMAT.R32_TYPELESS,
        BindFlags: D3D10_BIND.DEPTH_STENCIL | D3D10_BIND.SHADER_RESOURCE,
    }, null, depth), S_OK);
    const made = h.gpu.of('createTexture').at(-1);
    /** @type {{ view?: any }} */
    const dsv = {};
    assert.equal(device.CreateDepthStencilView(depth.resource,
        { Format: DXGI_FORMAT.D32_FLOAT, ViewDimension: 3, MipSlice: 0 }, dsv), S_OK);
    /** @type {{ view?: any }} */
    const srv = {};
    assert.equal(device.CreateShaderResourceView(depth.resource,
        { Format: DXGI_FORMAT.R32_FLOAT, ViewDimension: 4, MostDetailedMip: 0, MipLevels: 1 },
        srv), S_OK);
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
            dclOutput(o(0)), ld(o(0), r(0), t(0)), ret()],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    device.PSSetShaderResources(0, [srv.view]);
    device.ClearDepthStencilView(dsv.view, D3D10_CLEAR.DEPTH, 0.25, 0);
    device.Draw(3, 0);
    await h.present();
    const passes = h.gpu.of('beginRenderPass');
    const clearing = passes.findIndex((/** @type {any} */ call)=>
        call.descriptor.depthStencilAttachment?.view.texture === made.texture
        && call.descriptor.depthStencilAttachment.depthLoadOp === 'clear');
    assert.ok(clearing >= 0, 'the clear made in a pass of its own');
    assert.equal(passes[clearing].descriptor.depthStencilAttachment.depthClearValue, 0.25);
    const drawn = h.gpu.calls.findIndex((/** @type {any} */ call)=>call.op === 'draw');
    assert.ok(h.gpu.calls.indexOf(passes[clearing]) < drawn, 'before the draw that reads it');
});

test('a depth buffer bound through a read-only view is tested and read in one pass, and never'
    + ' written', async()=>{
    // Soft particles and deferred lighting test against the depth they read:
    // Direct3D 11 binds both through a view with D3D11_DSV_READ_ONLY_*, and the
    // runtime then leaves the shader's view bound. The read went missing,
    // unbound as a target's, and WebGPU takes it only in a read-only pass.
    const gpu = createFakeDevice();
    /** @type {string[]} */
    const said = [];
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** @type {any} */
    const out = { wantDevice: true, wantContext: true };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, [D3D_FEATURE_LEVEL.LEVEL_11_0], out,
        { ...deviceRooms(), backend, createSampler: descriptor=>({ kind: 'sampler', descriptor }),
            divergence: (api, detail)=>said.push(detail),
        }), S_OK);
    const { device, context } = out;
    /** @param {any} desc @returns {any} */
    const texture = desc=>{
        /** @type {{ resource?: any }} */
        const made = {};
        assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 8, Height: 8, ...desc },
            null, made), S_OK);
        return made.resource;
    };
    const colour = texture({ Format: DXGI_FORMAT.R8G8B8A8_UNORM,
        BindFlags: D3D10_BIND.RENDER_TARGET });
    const depth = texture({ Format: DXGI_FORMAT.R24G8_TYPELESS,
        BindFlags: D3D10_BIND.DEPTH_STENCIL | D3D10_BIND.SHADER_RESOURCE });
    /** @type {any} */
    const views = {};
    assert.equal(device.CreateRenderTargetView(colour, null, views), S_OK);
    const rtv = views.view;
    assert.equal(device.CreateDepthStencilView(depth, { Format: DXGI_FORMAT.D24_UNORM_S8_UINT,
        ViewDimension: 3, Flags: D3D11_DSV_FLAG.READ_ONLY_DEPTH
            | D3D11_DSV_FLAG.READ_ONLY_STENCIL, MipSlice: 0 }, views), S_OK);
    const dsv = views.view;
    assert.equal(device.CreateShaderResourceView(depth, {
        Format: DXGI_FORMAT.R24_UNORM_X8_TYPELESS, ViewDimension: 4, MostDetailedMip: 0,
        MipLevels: 1 }, views), S_OK);
    const srv = views.view;
    /** @type {any} */
    const made = {};
    assert.equal(device.CreateBuffer({ ByteWidth: 48, Usage: D3D10_USAGE.IMMUTABLE,
        BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 },
    { pSysMem: floatBytes(TRIANGLE.flat()) }, made), S_OK);
    const vertices = made.resource;
    assert.equal(device.CreateInputLayout([POSITION_ELEMENT], passThroughVertexShader(), made),
        S_OK);
    context.IASetInputLayout(made.layout);
    assert.equal(device.CreateVertexShader(passThroughVertexShader(), made), S_OK);
    context.VSSetShader(made.shader);
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
            dclOutput(o(0)), ld(o(0), r(0), t(0)), ret(),
        ],
    }), made), S_OK);
    context.PSSetShader(made.shader);
    context.IASetVertexBuffers(0, [vertices], [16], [0]);
    context.IASetPrimitiveTopology(D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST);
    context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0,
        MaxDepth: 1 }]);
    context.OMSetRenderTargets([rtv], dsv);
    context.PSSetShaderResources(0, [srv]);
    /** @type {any} */
    const bound = {};
    context.PSGetShaderResources(0, 1, bound);
    assert.deepEqual(bound.views, [srv], 'left bound beside a read-only depth view');
    context.Draw(3, 0);
    context.Flush();
    await device.idle();
    const attachment = gpu.of('beginRenderPass')[0].descriptor.depthStencilAttachment;
    assert.equal(attachment.depthReadOnly, true);
    assert.equal(attachment.stencilReadOnly, true);
    assert.equal(attachment.depthLoadOp, undefined);
    const pipeline = gpu.of('createRenderPipeline').at(-1).descriptor;
    assert.equal(pipeline.depthStencil.depthWriteEnabled, false);
    assert.deepEqual(gpu.errors, [], 'the GPU took the frame');
    assert.equal(gpu.count('draw'), 1);
    assert.deepEqual(said.filter(detail=>/unbound|set as none|empty/.test(detail)), []);
});

test('a view of a typeless texture is cast where WebGPU allows it, and read through a texture of'
    + ' its own format given the texture\'s bytes where it does not', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
            dclResource(1, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.UINT),
            dclOutput(o(0)), ld(o(0), r(0), t(0)), ld(o(0), r(0), t(1)), ret(),
        ],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Format: DXGI_FORMAT.R8G8B8A8_TYPELESS,
    }, [{ pSysMem: TEXELS, SysMemPitch: 8 }], texture), S_OK);
    const made = h.gpu.of('createTexture').at(-1);
    assert.equal(made.descriptor.format, 'rgba8unorm');
    assert.deepEqual(made.descriptor.viewFormats, ['rgba8unorm-srgb']);
    /** @param {number} format */
    const viewAs = format=>{
        /** @type {{ view?: any }} */
        const view = {};
        assert.equal(device.CreateShaderResourceView(texture.resource,
            { Format: format, ViewDimension: 4, MostDetailedMip: 0, MipLevels: 1 }, view),
        S_OK);
        return view.view;
    };
    device.PSSetShaderResources(0, [viewAs(DXGI_FORMAT.R8G8B8A8_UNORM_SRGB),
        viewAs(DXGI_FORMAT.R8G8B8A8_UINT)]);
    device.Draw(3, 0);
    await h.present();
    const twin = h.gpu.of('createTexture').find((/** @type {any} */ call)=>
        call.descriptor.format === 'rgba8uint');
    assert.ok(twin, 'a texture of the view\'s format');
    const viewsOf = (/** @type {any} */ of)=>h.gpu.of('createView').filter((/** @type {any} */
        call)=>call.texture === of && call.view.viewDescriptor.label.startsWith('d3d10:view'))
        .map((/** @type {any} */ call)=>call.view.viewDescriptor.format);
    assert.deepEqual(viewsOf(made.texture), ['rgba8unorm-srgb']);
    assert.deepEqual(viewsOf(twin.texture), ['rgba8uint']);
    // Its bytes carried over before the draw, and nothing back after a read.
    const out = h.gpu.of('copyTextureToBuffer');
    const into = h.gpu.of('copyBufferToTexture');
    assert.equal(out.filter((/** @type {any} */ call)=>call.source.texture === made.texture)
        .length, 1);
    assert.equal(out.filter((/** @type {any} */ call)=>call.source.texture === twin.texture)
        .length, 0);
    const carried = into.find((/** @type {any} */ call)=>call.destination.texture
        === twin.texture);
    assert.ok(carried);
    assert.ok(h.gpu.calls.indexOf(carried) < h.gpu.calls.findIndex((/** @type {any} */ call)=>
        call.op === 'beginRenderPass'), 'carried before the draw\'s pass');
    // A program that draws so does at every frame: the copy is asked by the same record.
    const asked = ()=>device.diagnostics().lastFrame.find((/** @type {any} */ command)=>
        command.kind === 'reinterpret').destination;
    const first = asked();
    device.Draw(3, 0);
    await h.present();
    const carries = h.gpu.of('copyBufferToTexture').filter((/** @type {any} */ call)=>
        call.destination.texture === twin.texture);
    assert.equal(carries.length, 2, 'carried again');
    assert.equal(asked(), first);
    assert.ok(!diverged(h, 'reads it as'), h.divergences.join('\n'));
});

test('a typeless render target drawn through views of two types holds what the last wrote:'
    + ' the other type\'s clear made on a texture of its format and its bytes carried back'
    + ' (test_uav_load, d3d11.c:22301)', async()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 4, Height: 4,
        Format: DXGI_FORMAT.R32_TYPELESS, BindFlags: D3D10_BIND.RENDER_TARGET }, null, texture),
    S_OK);
    const made = h.gpu.of('createTexture').at(-1);
    assert.equal(made.descriptor.format, 'r32float');
    /** @param {number} format */
    const targetAs = format=>{
        /** @type {{ view?: any }} */
        const view = {};
        assert.equal(device.CreateRenderTargetView(texture.resource,
            { Format: format, ViewDimension: 4, Texture2D: { MipSlice: 0 } }, view), S_OK);
        return view.view;
    };
    device.ClearRenderTargetView(targetAs(DXGI_FORMAT.R32_FLOAT), [0.5, 0, 0, 0]);
    device.ClearRenderTargetView(targetAs(DXGI_FORMAT.R32_UINT), [7, 0, 0, 0]);
    await h.present();
    const twin = h.gpu.of('createTexture').find((/** @type {any} */ call)=>
        call.descriptor.format === 'r32uint');
    assert.ok(twin);
    const passes = h.gpu.of('beginRenderPass').map((/** @type {any} */ call)=>
        call.descriptor.colorAttachments[0]);
    const onTwin = passes.find((/** @type {any} */ attachment)=>attachment.view.texture
        === twin.texture);
    assert.ok(onTwin, 'the uint clear is made on the twin');
    assert.deepEqual([...Object.values(onTwin.clearValue)].slice(0, 1), [7]);
    // A clear writes the whole slice: nothing is carried into the twin first,
    // and its bytes are carried back after.
    assert.equal(h.gpu.of('copyBufferToTexture').filter((/** @type {any} */ call)=>
        call.destination.texture === twin.texture).length, 0);
    const back = h.gpu.of('copyTextureToBuffer').find((/** @type {any} */ call)=>
        call.source.texture === twin.texture);
    const home = h.gpu.of('copyBufferToTexture').find((/** @type {any} */ call)=>
        call.destination.texture === made.texture);
    assert.ok(back && home);
    assert.equal(home.source.buffer, back.destination.buffer);
    assert.ok(h.gpu.calls.indexOf(home) > h.gpu.calls.indexOf(h.gpu.of('beginRenderPass')
        .find((/** @type {any} */ call)=>call.descriptor.colorAttachments[0] === onTwin)));
});

test('a render target view draws into its own level, and an alpha target keeps only alpha',
    async()=>{
        const h = harness();
        const { device } = h;
        /** @type {{ resource?: any }} */
        const chain = {};
        assert.equal(device.CreateTexture2D({
            ...TEXTURE_2X2, Width: 8, Height: 8, MipLevels: 2, Format: DXGI_FORMAT.A8_UNORM,
            BindFlags: D3D10_BIND.RENDER_TARGET,
        }, null, chain), S_OK);
        /** @type {{ view?: any }} */
        const rtv = {};
        assert.equal(device.CreateRenderTargetView(chain.resource,
            { Format: DXGI_FORMAT.A8_UNORM, ViewDimension: 4, MipSlice: 1 }, rtv), S_OK);
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        device.OMSetRenderTargets([rtv.view], null);
        device.RSSetViewports([{
            TopLeftX: 0, TopLeftY: 0, Width: 4, Height: 4, MinDepth: 0, MaxDepth: 1,
        }]);
        device.Draw(3, 0);
        await h.present();
        const pass = h.gpu.of('beginRenderPass')[0];
        const view = pass.descriptor.colorAttachments[0].view;
        assert.equal(view.viewDescriptor.baseMipLevel, 1);
        assert.equal(view.viewDescriptor.mipLevelCount, 1);
        assert.equal(view.viewDescriptor.format, 'rgba8unorm');
        const pipeline = h.gpu.of('createRenderPipeline').at(-1);
        assert.equal(pipeline.descriptor.fragment.targets[0].writeMask, 0x8);
        assert.deepEqual(h.gpu.of('setViewport')[0].rect.slice(2, 4), [4, 4],
            'the pass is the size of the level');
    });

test('an unbound or mistyped slot is fed a texture of the type and shape the shader declared',
    async()=>{
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ shader?: any }} */
        const ps = {};
        assert.equal(device.CreatePixelShader(assemble({
            kind: SHADER_KIND.PIXEL,
            outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
            instructions: [
                dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.UINT),
                dclResource(1, RESOURCE_DIMENSION.TEXTURECUBE, RETURN_TYPE.FLOAT),
                dclOutput(o(0)), ld(o(0), r(0), t(0)), ret(),
            ],
        }), ps), S_OK);
        device.PSSetShader(ps.shader);
        /** @type {{ resource?: any }} */
        const texture = {};
        assert.equal(device.CreateTexture2D(TEXTURE_2X2, [{ pSysMem: TEXELS, SysMemPitch: 8 }],
            texture), S_OK);
        /** @type {{ view?: any }} */
        const view = {};
        assert.equal(device.CreateShaderResourceView(texture.resource, null, view), S_OK);
        device.PSSetShaderResources(0, [view.view]);
        device.Draw(3, 0);
        await h.present();
        assert.equal(h.gpu.count('draw'), 1);
        const group = h.gpu.of('createBindGroup').find((/** @type {any} */ call)=>
            call.descriptor.label === 'd3d10:ps');
        assert.ok(group, 'the pixel stage has a group');
        /** @param {number} binding */
        const bound = binding=>group.descriptor.entries
            .find((/** @type {any} */ entry)=>entry.binding === binding).resource;
        assert.equal(bound(16).texture.descriptor.format, 'rgba8uint',
            'a float texture is not read where the shader reads integers');
        assert.equal(bound(17).viewDescriptor.dimension, 'cube');
        assert.equal(bound(17).texture.descriptor.size.depthOrArrayLayers, 6);
        assert.ok(diverged(h, 'where the shader reads a uint one'), h.divergences.join('\n'));
    });

test('a stage reading more textures than the GPU binds is not drawn, and says why', async()=>{
    const h = harness({ fake: { limits: { maxSampledTexturesPerShaderStage: 2 } } });
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
            dclResource(1, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
            dclResource(2, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
            dclOutput(o(0)), ld(o(0), r(0), t(0)), ld(o(0), r(0), t(1)), ld(o(0), r(0), t(2)),
            ret(),
        ],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    device.Draw(3, 0);
    await h.present();
    assert.equal(h.gpu.count('draw'), 0);
    assert.ok(h.divergences.some(line=>line.includes('reads 3 textures, past the 2')),
        h.divergences.join('\n'));
    assert.equal(h.gpu.of('createBindGroupLayout').length, 0, 'no layout the device refuses');
});

test('an instanced draw starts its per-instance streams at the first instance asked for',
    async()=>{
        // After Wine's d3d10core test_instanced_draw: the second draw starts at
        // instance four, and SV_InstanceID still counts from zero.
        const h = harness();
        const { device } = h;
        const { vertices } = bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ resource?: any }} */
        const colours = {};
        assert.equal(device.CreateBuffer({
            ByteWidth: 8 * 16, Usage: D3D10_USAGE.IMMUTABLE, BindFlags: D3D10_BIND.VERTEX_BUFFER,
            CPUAccessFlags: 0, MiscFlags: 0,
        }, { pSysMem: new Uint8Array(8 * 16) }, colours), S_OK);
        /** @param {number} stepRate */
        const layoutStepping = stepRate=>{
            /** @type {{ layout?: any }} */
            const layout = {};
            assert.equal(device.CreateInputLayout([POSITION_ELEMENT, {
                SemanticName: 'COLOR', SemanticIndex: 0, Format: DXGI_FORMAT.R32G32B32A32_FLOAT,
                InputSlot: 1, AlignedByteOffset: 0, InputSlotClass: 1,
                InstanceDataStepRate: stepRate,
            }], colouredVertexShader(), layout), S_OK);
            return layout.layout;
        };
        /** @type {{ shader?: any }} */
        const vs = {};
        assert.equal(device.CreateVertexShader(colouredVertexShader(), vs), S_OK);
        /** @type {{ shader?: any }} */
        const ps = {};
        assert.equal(device.CreatePixelShader(colouredPixelShader(), ps), S_OK);
        device.VSSetShader(vs.shader);
        device.PSSetShader(ps.shader);
        device.IASetInputLayout(layoutStepping(1));
        device.IASetVertexBuffers(0, [vertices, colours.resource], [16, 16], [0, 0]);
        device.DrawInstanced(3, 4, 0, 0);
        device.DrawInstanced(3, 4, 0, 4);
        device.IASetInputLayout(layoutStepping(0));
        device.DrawIndexedInstanced(3, 2, 0, 0, 2);
        await h.present();

        const draws = h.gpu.of('draw').map((/** @type {any} */ call)=>call.args);
        assert.deepEqual(draws, [[3, 4, 0, 0], [3, 4, 0, 0]],
            'WebGPU draws from instance zero, as SV_InstanceID counts');
        const streams = h.gpu.of('setVertexBuffer')
            .filter((/** @type {any} */ call)=>call.slot === 1)
            .map((/** @type {any} */ call)=>call.offset);
        assert.deepEqual(streams.slice(0, 2), [0, 64],
            'the second draw reads its per-instance data from the fifth element');
        const pipelines = h.gpu.of('createRenderPipeline');
        assert.equal(pipelines.at(-1).descriptor.vertex.buffers[1].arrayStride, 0,
            'a step rate of zero feeds every instance one element');
        assert.equal(pipelines[0].descriptor.vertex.buffers[1].stepMode, 'instance');
        assert.ok(!diverged(h, 'instance zero'));
    });

test('the stencil reference reaches the pass, once per change', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    device.OMSetDepthStencilState(null, 5);
    device.Draw(3, 0);
    device.Draw(3, 0);
    device.OMSetDepthStencilState(null, 0);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.gpu.of('setStencilReference').map((/** @type {any} */ call)=>
        call.reference), [5, 0]);
    assert.ok(!diverged(h, 'stencil reference'));
});

test('a blend by the constant factor blends by the device\'s factor, set on the pass',
    async()=>{
        // WebGPU's constant is black until a pass sets it; Direct3D's is
        // white until a program does.
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ state?: any }} */
        const blend = {};
        assert.equal(device.CreateBlendState({
            AlphaToCoverageEnable: false,
            BlendEnable: [true, false, false, false, false, false, false, false],
            SrcBlend: D3D10_BLEND.BLEND_FACTOR, DestBlend: D3D10_BLEND.INV_BLEND_FACTOR,
            BlendOp: D3D10_BLEND_OP.ADD, SrcBlendAlpha: D3D10_BLEND.BLEND_FACTOR,
            DestBlendAlpha: D3D10_BLEND.ZERO, BlendOpAlpha: D3D10_BLEND_OP.ADD,
            RenderTargetWriteMask: new Array(8).fill(15),
        }, blend), S_OK);
        device.OMSetBlendState(blend.state, null, 0xffffffff);
        device.Draw(3, 0);
        await h.present();
        const pipeline = h.gpu.of('createRenderPipeline').at(-1);
        assert.deepEqual(pipeline.descriptor.fragment.targets[0].blend, {
            color: { srcFactor: 'constant', dstFactor: 'one-minus-constant', operation: 'add' },
            alpha: { srcFactor: 'constant', dstFactor: 'zero', operation: 'add' },
        });
        assert.deepEqual(h.gpu.of('setBlendConstant').map((/** @type {any} */ c)=>c.color),
            [{ r: 1, g: 1, b: 1, a: 1 }], 'the default, white, on the pass');

        device.OMSetBlendState(blend.state, [0.5, 0.25, 0.125, 1], 0xffffffff);
        device.Draw(3, 0);
        device.Draw(3, 0);
        device.OMSetBlendState(blend.state, [0, 0, 0, 0], 0xffffffff);
        device.Draw(3, 0);
        await h.present();
        assert.deepEqual(h.gpu.of('setBlendConstant').slice(1).map((/** @type {any} */ c)=>
            c.color), [{ r: 0.5, g: 0.25, b: 0.125, a: 1 }, { r: 0, g: 0, b: 0, a: 0 }],
        'once per change');
        assert.ok(!diverged(h, 'blend factor'));
    });

test('depth clipping turned off leaves a primitive unclipped where the device can', async()=>{
    // Direct3D 10 with DepthClipEnable FALSE clamps depth to the viewport's
    // range instead of clipping; WebGPU clamps always, and leaves clipping
    // off only on a device made with depth-clip-control.
    for (const depthClipControl of [true, false])
    {
        const h = harness({ depthClipControl });
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ state?: any }} */
        const rasterizer = {};
        assert.equal(device.CreateRasterizerState({
            FillMode: D3D10_FILL_MODE.SOLID, CullMode: D3D10_CULL_MODE.NONE,
            FrontCounterClockwise: false, DepthBias: 0, DepthBiasClamp: 0,
            SlopeScaledDepthBias: 0, DepthClipEnable: false, ScissorEnable: false,
            MultisampleEnable: false, AntialiasedLineEnable: false,
        }, rasterizer), S_OK);
        device.RSSetState(rasterizer.state);
        device.Draw(3, 0);
        device.RSSetState(null);
        device.Draw(3, 0);
        await h.present();
        const [unclipped, clipped] = h.gpu.of('createRenderPipeline')
            .slice(-2).map((/** @type {any} */ call)=>call.descriptor.primitive);
        assert.equal(unclipped.unclippedDepth, depthClipControl ? true : undefined,
            depthClipControl ? 'with the feature' : 'without it');
        assert.equal(clipped.unclippedDepth, undefined, 'the default state clips');
        assert.equal(diverged(h, 'depth clipping'), !depthClipControl);
    }
});

// --- queries ---

test('an occlusion query answers the samples the GPU counted for its draws', async()=>{
    // After Wine's d3d10core test_occlusion_query: the GPU's own count, by
    // way of an occlusion query around each draw the query spans.
    const h = harness({ fake: { occlusionSamples: (/** @type {number} */ slot)=>
        (slot + 1) * 100 } });
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ query?: any }} */
    const made = {};
    assert.equal(device.CreateQuery({ Query: D3D10_QUERY.OCCLUSION, MiscFlags: 0 }, made), S_OK);
    const query = made.query;
    /** @type {{ query?: any }} */
    const madePredicate = {};
    assert.equal(device.CreatePredicate({ Query: D3D10_QUERY.OCCLUSION_PREDICATE,
        MiscFlags: 0 }, madePredicate), S_OK);
    const predicate = madePredicate.query;
    device.Draw(3, 0);
    query.Begin();
    predicate.Begin();
    device.Draw(3, 0);
    device.Draw(3, 0);
    predicate.End();
    query.End();
    device.Draw(3, 0);
    /** @type {{ data?: Uint8Array | null }} */
    const out = {};
    assert.equal(query.GetData(true, 8, D3D10_ASYNC_GETDATA_DONOTFLUSH, out), S_FALSE,
        'nothing has been sent');
    assert.equal(query.GetData(true, 8, 0, out), S_FALSE, 'sent, and not yet counted');
    await h.device.idle();
    assert.equal(query.GetData(true, 8, 0, out), S_OK);
    const count = new DataView((out.data ?? new Uint8Array(8)).buffer).getBigUint64(0, true);
    assert.equal(count, 100n + 200n, 'the two draws inside, and not the ones around them');
    assert.equal(predicate.GetData(true, 4, 0, out), S_OK);
    assert.deepEqual([...(out.data ?? [])], [1, 0, 0, 0]);
    assert.equal(h.gpu.count('beginOcclusionQuery'), 2);
    assert.equal(h.gpu.count('endOcclusionQuery'), 2);
    assert.ok(!diverged(h, 'occlusion'), h.divergences.join('\n'));

    // Nothing drawn inside: nothing counted, with no query on the GPU.
    query.Begin();
    query.End();
    await h.present();
    assert.equal(query.GetData(true, 8, 0, out), S_OK);
    assert.deepEqual([...(out.data ?? [])], [0, 0, 0, 0, 0, 0, 0, 0]);
    query.release();
    predicate.release();
});

test('an event ended after a draw waits for the draw to be sent, and polling sends it',
    async()=>{
        const h = harness();
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ query?: any }} */
        const made = {};
        assert.equal(h.device.CreateQuery({ Query: D3D10_QUERY.EVENT, MiscFlags: 0 }, made),
            S_OK);
        const event = made.query;
        h.device.Draw(3, 0);
        event.End();
        /** @type {{ data?: Uint8Array | null }} */
        const out = {};
        assert.equal(event.GetData(true, 4, D3D10_ASYNC_GETDATA_DONOTFLUSH, out), S_FALSE,
            'the draw before it has not reached the GPU');
        assert.equal(h.gpu.count('submit'), 0);
        assert.equal(event.GetData(true, 4, 0, out), S_OK, 'a poll that may flush, flushes');
        assert.deepEqual([...(out.data ?? [])], [1, 0, 0, 0]);
        await h.device.idle();
        assert.equal(h.gpu.count('submit'), 1, 'the draw went in a frame of its own');
        assert.equal(h.gpu.count('draw'), 1);
        assert.equal(h.presented.length, 0, 'and nothing was shown');

        // Ended with nothing recorded before it, the event has nothing to wait on.
        await h.present();
        event.End();
        assert.equal(event.GetData(false, 0, D3D10_ASYNC_GETDATA_DONOTFLUSH, out), S_OK);
        h.device.Draw(3, 0);
        h.device.Flush();
        event.End();
        assert.equal(event.GetData(false, 0, D3D10_ASYNC_GETDATA_DONOTFLUSH, out), S_OK,
            'Flush sends the recording as a poll does');
        await h.device.idle();
        assert.equal(h.gpu.count('draw'), 2);
        assert.deepEqual(h.device.diagnostics().failures, []);
        event.release();
    });

test('DrawAuto with no buffer at the first vertex slot draws nothing, and a stream-output'
    + ' shader of no bytecode is refused', async()=>{
    const h = harness();
    const { device } = h;
    device.DrawAuto();
    await h.present();
    assert.equal(h.gpu.count('draw') + h.gpu.count('drawIndirect'), 0);
    /** @type {{ shader?: any }} */
    const shader = {};
    assert.equal(device.CreateGeometryShaderWithStreamOutput(new Uint8Array(0), [], null, 0,
        shader), 0x80070057);
    assert.equal(shader.shader, null);
});

test('a vertex shader made a geometry shader to stream out is no stage: the draw goes on,'
    + ' and its vertices are streamed out first', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const gs = {};
    assert.equal(device.CreateGeometryShaderWithStreamOutput(passThroughVertexShader(),
        [{ Stream: 0, SemanticName: 'SV_POSITION', SemanticIndex: 0, StartComponent: 0,
            ComponentCount: 4, OutputSlot: 0 }], [16], 0, gs), S_OK);
    device.GSSetShader(gs.shader);
    device.Draw(3, 0);
    await h.present();
    assert.equal(h.gpu.count('draw'), 1);
    assert.deepEqual(h.gpu.of('dispatchWorkgroups').map((/** @type {any} */ call)=>
        call.pipeline.descriptor.label.replace(/#\d+$/, '')),
    ['d3d11:vs-geometry', 'd3d11:gs', 'd3d11:geometry-scan', 'd3d11:geometry-list',
        'd3d11:stream-out', 'd3d11:stream-out-done']);
    assert.deepEqual(h.gpu.errors, []);
});

test('a shader with an instruction that has no translation refuses its draws by name',
    async()=>{
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ shader?: any }} */
        const ps = {};
        assert.equal(device.CreatePixelShader(assemble({
            kind: SHADER_KIND.PIXEL,
            outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
            instructions: [
                dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
                dclSampler(0),
                dclOutput(o(0)),
                { opcode: 213, operands: [o(0), r(0), r(1), r(2)] },
                ret(),
            ],
        }), ps), S_OK, 'the create accepts it: the refusal is the draw\'s');
        device.PSSetShader(ps.shader);
        device.Draw(3, 0);
        await h.present();
        assert.equal(h.gpu.count('draw'), 0);
        assert.deepEqual([h.device.diagnostics().skipped.untranslatable,
            h.device.diagnostics().skipped.pipeline], [1, 0],
        'counted as untranslatable, apart from a pipeline the GPU refused');
        assert.ok(h.divergences.some(line=>line.includes('msad')), h.divergences.join('\n'));
        assert.ok(h.divergences.some(line=>line.includes('lost: a draw was skipped')),
            'a draw not made is a loss, not a warning');
    });

test('a swap chain\'s present past the bound waits for the oldest frame to finish', async()=>{
    /** @type {ReturnType<typeof createFrameLatency> | null} */
    let latency = null;
    const h = harness({
        fake: { workDone: true },
        frames: { recorded: ()=>latency?.frames.recorded() ?? 0,
            submitted: ticket=>latency?.frames.submitted(ticket),
            dropped: ticket=>latency?.frames.dropped(ticket),
            held: ()=>latency?.frames.held() ?? null },
    });
    latency = createFrameLatency({ queue: h.gpu.queue, limit: 1, now: ()=>0 });
    assert.equal(h.swapChain.Present(0, 0), S_OK);
    const second = h.swapChain.Present(0, 0);
    assert.ok(second instanceof Promise, 'one frame is the bound, and a second waits');
    let answered = null;
    second.then((/** @type {number} */ hr)=>{
        answered = hr;
    });
    await h.device.idle();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(answered, null, 'both frames are on the queue and neither is finished');
    h.gpu.finish(1);
    await second;
    assert.equal(answered, S_OK);
});

test('a shader-resource view binds the levels and slices its dimension names, and no others',
    async()=>{
        const h = harness();
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        /** @type {{ shader?: any }} */
        const ps = {};
        assert.equal(device.CreatePixelShader(assemble({
            kind: SHADER_KIND.PIXEL,
            outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
            instructions: [
                dclResource(0, RESOURCE_DIMENSION.TEXTURE2DARRAY, RETURN_TYPE.FLOAT),
                dclResource(1, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
                dclOutput(o(0)), ld(o(0), r(0), t(0)), ret(),
            ],
        }), ps), S_OK);
        device.PSSetShader(ps.shader);
        /** @type {{ resource?: any }} */
        const texture = {};
        assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 8, Height: 8, MipLevels: 4,
            ArraySize: 4 }, null, texture), S_OK);
        /** @type {{ view?: any }} */
        const array = {};
        assert.equal(device.CreateShaderResourceView(texture.resource, {
            Format: 0, ViewDimension: 5, MostDetailedMip: 1, MipLevels: 2, FirstArraySlice: 1,
            ArraySize: 2,
        }, array), S_OK);
        // A two-dimensional view of an array has no slice range in its union:
        // it views the first slice, whatever else the description held.
        /** @type {{ view?: any }} */
        const single = {};
        assert.equal(device.CreateShaderResourceView(texture.resource, {
            Format: 0, ViewDimension: 4, MostDetailedMip: 2, MipLevels: 1, FirstArraySlice: 3,
            ArraySize: 0,
        }, single), S_OK);
        /** @type {{ desc?: any }} */
        const reported = {};
        single.view.GetDesc(reported);
        assert.deepEqual(reported.desc, { Format: DXGI_FORMAT.R8G8B8A8_UNORM, ViewDimension: 4,
            MostDetailedMip: 2, MipLevels: 1 }, 'its own members and no others');
        device.PSSetShaderResources(0, [array.view, single.view]);
        device.Draw(3, 0);
        await h.present();
        assert.equal(h.gpu.count('draw'), 1);
        const group = h.gpu.of('createBindGroup').find((/** @type {any} */ call)=>
            call.descriptor.label === 'd3d10:ps');
        /** @param {number} binding */
        const bound = binding=>group.descriptor.entries
            .find((/** @type {any} */ entry)=>entry.binding === binding).resource.viewDescriptor;
        assert.deepEqual([bound(16).dimension, bound(16).baseMipLevel, bound(16).mipLevelCount,
            bound(16).baseArrayLayer, bound(16).arrayLayerCount], ['2d-array', 1, 2, 1, 2]);
        assert.deepEqual([bound(17).dimension, bound(17).baseMipLevel, bound(17).mipLevelCount,
            bound(17).baseArrayLayer, bound(17).arrayLayerCount], ['2d', 2, 1, 0, 1]);
        assert.deepEqual(h.divergences, []);
    });

test('a cube texture\'s view binds as a cube of six faces, and a view of another shape than'
    + ' the shader reads is replaced', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.TEXTURECUBE, RETURN_TYPE.FLOAT),
            dclResource(1, RESOURCE_DIMENSION.TEXTURECUBE, RETURN_TYPE.FLOAT),
            dclResource(2, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
            dclOutput(o(0)), ld(o(0), r(0), t(2)), ret(),
        ],
    }), ps), S_OK);
    device.PSSetShader(ps.shader);
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, MipLevels: 2, ArraySize: 6,
        MiscFlags: D3D10_RESOURCE_MISC.TEXTURECUBE }, null, texture), S_OK);
    /** @type {{ view?: any }} */
    const whole = {};
    assert.equal(device.CreateShaderResourceView(texture.resource, null, whole), S_OK);
    /** @type {{ view?: any }} */
    const level = {};
    assert.equal(device.CreateShaderResourceView(texture.resource, { Format: 0,
        ViewDimension: 9, MostDetailedMip: 1, MipLevels: 1 }, level), S_OK);
    device.PSSetShaderResources(0, [whole.view, level.view, whole.view]);
    device.Draw(3, 0);
    await h.present();
    assert.equal(h.gpu.count('draw'), 1);
    const group = h.gpu.of('createBindGroup').find((/** @type {any} */ call)=>
        call.descriptor.label === 'd3d10:ps');
    /** @param {number} binding */
    const bound = binding=>group.descriptor.entries
        .find((/** @type {any} */ entry)=>entry.binding === binding).resource;
    assert.deepEqual([bound(16).viewDescriptor.dimension, bound(16).viewDescriptor.baseMipLevel,
        bound(16).viewDescriptor.mipLevelCount, bound(16).viewDescriptor.arrayLayerCount],
    ['cube', 0, 2, 6]);
    assert.equal(bound(16).texture, bound(17).texture, 'the program\'s texture');
    assert.deepEqual([bound(17).viewDescriptor.dimension, bound(17).viewDescriptor.baseMipLevel,
        bound(17).viewDescriptor.mipLevelCount], ['cube', 1, 1]);
    assert.notEqual(bound(18).texture, bound(16).texture,
        'a cube where the shader reads a plane is not bound');
    assert.equal(bound(18).viewDescriptor.dimension, '2d');
    assert.ok(diverged(h, 'a cube view bound where the shader reads a 2d one'),
        h.divergences.join('\n'));
});

test('a draw with no pixel shader writes depth and no render target (test_depth_bias,'
    + ' d3d10core.c:16160-16169)', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [1, 0, 0, 1]);
    /** @type {{ resource?: any }} */
    const depth = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: h.width, Height: h.height,
        Format: DXGI_FORMAT.D32_FLOAT, BindFlags: D3D10_BIND.DEPTH_STENCIL }, null, depth),
    S_OK);
    /** @type {{ view?: any }} */
    const dsv = {};
    assert.equal(device.CreateDepthStencilView(depth.resource, null, dsv), S_OK);
    // As Wine's test binds them: the back buffer's view stays, beside the depth.
    device.OMSetRenderTargets([h.renderTargetView], dsv.view);
    device.PSSetShader(null);
    device.Draw(3, 0);
    await h.present();
    assert.equal(h.gpu.count('draw'), 1, 'the draw runs');
    assert.deepEqual(h.device.diagnostics().skipped,
        { noViewport: 0, noTarget: 0, noShader: 0, untranslatable: 0, pipeline: 0,
            unpositioned: 0, stage: 0 });
    const pipeline = h.gpu.of('createRenderPipeline').at(-1).descriptor;
    assert.equal(pipeline.depthStencil.format, 'depth32float');
    assert.equal(pipeline.depthStencil.depthWriteEnabled, true);
    assert.deepEqual(pipeline.fragment.targets.map((/** @type {any} */ target)=>
        target.writeMask), [0], 'the render target is bound and not written');
    const fragment = h.gpu.of('createShaderModule').find((/** @type {any} */ call)=>
        call.module === pipeline.fragment.module).descriptor.code;
    assert.equal(fragment,
        'diagnostic(off, derivative_uniformity);\n@fragment fn fragmentMain() {\n    return;\n}',
        'a fragment stage that reads and writes nothing');
    assert.deepEqual(h.divergences, []);
});

test('a draw with no input layout runs on what the vertex shader makes of SV_VertexID'
    + ' (test_shader_stage_input_output_matching, d3d10core.c:11895-11902)', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 1, 0, 1]);
    /** @type {{ shader?: any }} */
    const vs = {};
    assert.equal(device.CreateVertexShader(assemble({
        kind: SHADER_KIND.VERTEX,
        inputs: [{ name: 'SV_VERTEXID', systemValue: SYSTEM_VALUE.VERTEX_ID, register: 0,
            componentType: COMPONENT_TYPE.UINT }],
        outputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 }],
        instructions: [dclInputSiv(v(0), SYSTEM_VALUE.VERTEX_ID),
            dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), utof(o(0), v(0)), ret()],
    }), vs), S_OK);
    device.VSSetShader(vs.shader);
    device.IASetInputLayout(null);
    device.Draw(3, 0);
    await h.present();
    assert.equal(h.gpu.count('draw'), 1, 'the draw runs');
    assert.deepEqual(h.gpu.of('draw').map((/** @type {any} */ call)=>call.args), [[3, 1, 0, 0]]);
    const pipeline = h.gpu.of('createRenderPipeline').at(-1).descriptor;
    assert.deepEqual(pipeline.vertex.buffers, [], 'no stream feeds it');
    assert.deepEqual(h.divergences, []);
});

test('a draw through a geometry shader is compute passes and an indexed draw of what it made,'
    + ' its count on the GPU', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [1, 0, 0, 1]);
    const gs = triangleGeometryShader();
    /** @type {{ shader?: any }} */
    const out = { shader: 'untouched' };
    assert.equal(device.CreateGeometryShader(gs, out), S_OK);
    device.GSSetShader(out.shader);
    device.Draw(3, 0);
    device.GSSetShader(null);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    assert.deepEqual(h.divergences, []);
    assert.deepEqual(device.diagnostics().failures, []);
    assert.equal(h.gpu.count('draw'), 1, 'the draw without the stage');
    assert.equal(h.gpu.count('drawIndexedIndirect'), 1, 'the one through it');
    assert.deepEqual(h.gpu.of('dispatchWorkgroups').map((/** @type {any} */ call)=>
        call.pipeline.descriptor.label.replace(/#\d+$/, '')),
    ['d3d11:vs-geometry', 'd3d11:gs', 'd3d11:geometry-scan', 'd3d11:geometry-list'],
    'no stream output where none is declared');
    assert.equal(device.diagnostics().geometry.draws, 1);
    assert.equal(device.diagnostics().skipped.stage, 0);
    // What is not a geometry shader is the bad argument Windows answers.
    assert.equal(device.CreateGeometryShader(passThroughVertexShader(), out), 0x80070057);
    assert.equal(device.CreateGeometryShader(null, out), 0x80070057);
});

// --- tessellation ---

/**
 * A Direct3D 11 device and its context with a triangle's state, a quad hull
 * shader and its domain shader bound, and the topology a list of one-point
 * patches.
 */
function quadPatches(){
    const gpu = createFakeDevice();
    /** @type {string[]} */
    const divergences = [];
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** @type {any} */
    const out = { wantDevice: true, wantContext: true };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, [D3D_FEATURE_LEVEL.LEVEL_11_0], out,
        { ...deviceRooms(), backend, createSampler: descriptor=>({ kind: 'sampler', descriptor }),
            divergence: (api, detail)=>divergences.push(`${api}: ${detail}`),
        }), S_OK);
    const { device, context } = out;
    /** @type {any} */
    const made = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 8, Height: 8,
        Format: DXGI_FORMAT.R8G8B8A8_UNORM, BindFlags: D3D10_BIND.RENDER_TARGET }, null, made),
    S_OK);
    assert.equal(device.CreateRenderTargetView(made.resource, null, made), S_OK);
    context.OMSetRenderTargets([made.view], null);
    assert.equal(device.CreateBuffer({ ByteWidth: 48, Usage: D3D10_USAGE.IMMUTABLE,
        BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 },
    { pSysMem: floatBytes(TRIANGLE.flat()) }, made), S_OK);
    context.IASetVertexBuffers(0, [made.resource], [16], [0]);
    assert.equal(device.CreateInputLayout([POSITION_ELEMENT], passThroughVertexShader(), made),
        S_OK);
    context.IASetInputLayout(made.layout);
    /** @type {any} */
    const shaders = {};
    for (const [stage, create, bytes] of /** @type {const} */ ([
        ['vs', 'CreateVertexShader', passThroughVertexShader()],
        ['hs', 'CreateHullShader', quadHullShader({ factor: 3 })],
        ['ds', 'CreateDomainShader', quadDomainShader()],
        ['ps', 'CreatePixelShader', colouredPixelShader()]]))
    {
        assert.equal(device[create](bytes, made), S_OK, create);
        shaders[stage] = made.shader;
    }
    context.VSSetShader(shaders.vs);
    context.HSSetShader(shaders.hs);
    context.DSSetShader(shaders.ds);
    context.PSSetShader(shaders.ps);
    context.IASetPrimitiveTopology(33);
    context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0,
        MaxDepth: 1 }]);
    return { gpu, device, context, shaders, divergences };
}

test('draws through the tessellator write their uniforms in place, a backing a frame: no'
    + ' frame left one behind for each draw', async()=>{
    const { gpu, device, context, divergences } = quadPatches();
    /** @param {any} call */
    const params = call=>/^d3d11:tessellation:params#/.test(call.descriptor.label);
    for (let draw = 0; draw < 40; draw++)
    {
        context.Draw(3, 0);
    }
    const inFrame = gpu.of('createBuffer').filter(params).length;
    assert.ok(inFrame <= 8,
        `${inFrame} uniform backings for 40 draws of one frame, grown four times`);
    for (let frame = 0; frame < 4; frame++)
    {
        context.Flush();
        await device.idle();
        for (let draw = 0; draw < 40; draw++)
        {
            context.Draw(3, 0);
        }
    }
    context.Flush();
    await device.idle();
    assert.deepEqual(divergences, []);
    assert.deepEqual(gpu.errors, []);
    // Flushes are no frames: the slots go on until a present, the buffer
    // grown by doubling, never a backing a draw.
    const made = gpu.of('createBuffer').filter(params).length;
    assert.ok(made <= 10, `${made} uniform backings for 200 draws over five flushes`);
    assert.equal(device.diagnostics().tessellation.draws, 200);
});

test('a draw through a geometry shader past the room between the passes is drawn in runs that'
    + ' fit, each numbering its primitives on from the last', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [1, 0, 0, 1]);
    /** @type {{ shader?: any }} */
    const out = {};
    assert.equal(device.CreateGeometryShader(triangleGeometryShader(), out), S_OK);
    device.GSSetShader(out.shader);
    const triangles = 3 << 20;
    device.Draw(triangles * 3, 0);
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    assert.deepEqual(h.divergences, [], 'nothing lost');
    const runs = h.gpu.of('dispatchWorkgroups').filter((/** @type {any} */ call)=>
        call.pipeline.descriptor.label.startsWith('d3d11:gs#'));
    assert.ok(runs.length > 1, `${runs.length} runs`);
    assert.equal(device.diagnostics().geometry.cut, 1);
    assert.equal(device.diagnostics().geometry.invocations, triangles, 'every primitive, once');
    assert.equal(h.gpu.count('drawIndexedIndirect'), runs.length, 'a draw a run, in order');
    // Each run's parameters (six 256-byte slots a draw): its first vertex
    // (the vertex slot's fifth word) and its first primitive id (the
    // geometry slot's eighth).
    const params = h.gpu.of('createBuffer').filter((/** @type {any} */ call)=>
        /^d3d11:geometry:params#/.test(call.descriptor.label)).at(-1).createBuffer;
    const words = new Uint32Array(params.bytes.buffer, params.bytes.byteOffset,
        params.bytes.byteLength >> 2);
    const bases = runs.map((_, k)=>words[(k * 6 * 256 + 2 * 256) / 4 + 7]);
    const firsts = runs.map((_, k)=>words[(k * 6 * 256) / 4 + 4]);
    const step = bases[1];
    assert.ok(step > 0);
    assert.deepEqual(bases, runs.map((_, k)=>k * step), 'primitive ids go on run after run');
    assert.deepEqual(firsts, bases.map(base=>base * 3), 'each run starts at its vertices');
    assert.equal(triangles - (bases.at(-1) ?? 0) <= step, true, 'the last run ends the draw');
    const code = h.gpu.of('createShaderModule').map((/** @type {any} */ call)=>
        call.descriptor.code).find((/** @type {string} */ text)=>text.includes('geometryMain'));
    assert.match(code, /primitiveId = gsPrim \+ gsParams\.primitiveBase;/);
});

test('the pass that runs a vertex shader before a geometry shader binds the buffer it reads, at'
    + ' every draw its own', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [1, 0, 0, 1]);
    /** @type {{ shader?: any, resource?: any }} */
    const out = {};
    const moved = assemble({
        kind: SHADER_KIND.VERTEX,
        inputs: [{ name: 'POSITION', register: 0 }],
        outputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 }],
        instructions: [dclConstantBuffer(0, 1), dclInput(v(0)),
            dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), mov(o(0), cb(0, 0)), ret()],
    });
    assert.equal(device.CreateVertexShader(moved, out), S_OK);
    device.VSSetShader(out.shader);
    assert.equal(device.CreateGeometryShader(triangleGeometryShader(), out), S_OK);
    device.GSSetShader(out.shader);
    const buffers = [32, 48].map(ByteWidth=>{
        assert.equal(device.CreateBuffer({ ByteWidth, Usage: D3D10_USAGE.DEFAULT,
            BindFlags: D3D10_BIND.CONSTANT_BUFFER, CPUAccessFlags: 0, MiscFlags: 0 },
        null, out), S_OK);
        return out.resource;
    });
    for (const buffer of buffers)
    {
        device.VSSetConstantBuffers(0, [buffer]);
        device.Draw(3, 0);
    }
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    assert.deepEqual(h.divergences, []);
    const runs = h.gpu.of('dispatchWorkgroups').filter((/** @type {any} */ call)=>
        call.pipeline.descriptor.label.startsWith('d3d11:vs-geometry#'));
    assert.equal(runs.length, 2);
    const bound = h.gpu.of('createBindGroup').filter((/** @type {any} */ call)=>
        /^d3d11:vs-geometry#.*:0$/.test(call.descriptor.layout.descriptor.label))
        .map((/** @type {any} */ call)=>call.descriptor.entries[0].resource.buffer.descriptor.label);
    assert.deepEqual(bound.map((/** @type {string} */ label)=>/buffer#(\d+)/.exec(label)?.[1]),
        ['32', '48'], 'each draw\'s own buffer');
});

test('draws through a geometry shader write their uniforms in place, a backing a'
    + ' frame', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [1, 0, 0, 1]);
    /** @type {{ shader?: any }} */
    const out = {};
    assert.equal(device.CreateGeometryShader(triangleGeometryShader(), out), S_OK);
    device.GSSetShader(out.shader);
    for (let draw = 0; draw < 40; draw++)
    {
        device.Draw(3, 0);
    }
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    assert.deepEqual(h.divergences, []);
    const made = h.gpu.of('createBuffer').filter((/** @type {any} */ call)=>
        /^d3d11:geometry:params#/.test(call.descriptor.label)).length;
    assert.ok(made <= 8, `${made} uniform backings for 40 draws of one frame, grown four times`);
    assert.equal(device.diagnostics().geometry.draws, 40);
});

test('a draw through the tessellator is five compute passes and a draw of the domain shader'
    + ' over what they made, its count on the GPU', async()=>{
    const { gpu, device, context, divergences } = quadPatches();
    context.Draw(3, 0);
    context.Flush();
    await device.idle();
    assert.deepEqual(divergences, []);
    assert.deepEqual(gpu.errors, [], 'the GPU took the frame');
    const passes = gpu.of('dispatchWorkgroups');
    assert.deepEqual(passes.map((/** @type {any} */ call)=>
        call.pipeline.descriptor.label.replace(/#\d+$/, '')),
    ['d3d11:vs-patches', 'd3d11:hs', 'd3d11:tessellator', 'd3d11:tessellator-scan',
        'd3d11:tessellator'], 'in the order they run');
    assert.deepEqual(passes.map((/** @type {any} */ call)=>call.grid),
        [[1, 1, 1], [1, 1, 1], [1, 1, 1], [1, 1, 1], [1, 1, 1]],
        'three points, three patches: a group each pass');
    assert.deepEqual(passes.map((/** @type {any} */ call)=>call.groups.length),
        [2, 2, 1, 1, 1], 'the shaders\' own resources, then the stage\'s');
    assert.equal(gpu.count('draw'), 0, 'no draw with a count of its own');
    assert.equal(gpu.count('drawIndirect'), 1);
    const pipeline = gpu.of('createRenderPipeline').at(-1).descriptor;
    assert.equal(pipeline.primitive.topology, 'triangle-list');
    assert.deepEqual(pipeline.vertex.buffers, [], 'the domain shader reads storage, no stream');
    const vertex = gpu.of('createShaderModule').find((/** @type {any} */ call)=>
        call.module === pipeline.vertex.module).descriptor.code;
    assert.match(vertex, /@builtin\(vertex_index\) dsVertex: u32/);
    assert.match(vertex, /@builtin\(position\) @invariant position/);
    assert.match(vertex, /dsDomain = /);
    assert.equal(device.diagnostics().tessellation.draws, 1);
    assert.equal(device.diagnostics().tessellation.patches, 3);
});

test('an indirect draw through the tessellator makes its arguments, which only the GPU has,'
    + ' into the passes\' uniforms and dispatch counts before them', async()=>{
    const { gpu, device, context, divergences } = quadPatches();
    /** @type {any} */
    const made = {};
    assert.equal(device.CreateBuffer({ ByteWidth: 64, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D11_BIND_UNORDERED_ACCESS, CPUAccessFlags: 0, MiscFlags: 0,
        MiscFlags11: D3D11_RESOURCE_MISC.DRAWINDIRECT_ARGS }, null, made), S_OK);
    const argsGpu = gpu.of('createBuffer').filter((/** @type {any} */ call)=>
        call.descriptor.label.startsWith('d3d10:buffer#')).at(-1).createBuffer;
    context.DrawInstancedIndirect(made.resource, 12);
    context.Flush();
    await device.idle();
    assert.deepEqual(divergences, []);
    assert.deepEqual(gpu.errors, [], 'the GPU took the frame');
    const passes = gpu.of('dispatchWorkgroups');
    assert.deepEqual(passes.map((/** @type {any} */ call)=>
        call.pipeline.descriptor.label.replace(/#\d+$/, '')),
    ['d3d11:tessellation-indirect', 'd3d11:vs-patches', 'd3d11:hs', 'd3d11:tessellator',
        'd3d11:tessellator-scan', 'd3d11:tessellator'], 'in the order they run');
    const block = passes[0].groups[0].descriptor.entries[0].resource;
    const copied = gpu.of('copyBufferToBuffer').find((/** @type {any} */ call)=>
        call.source === argsGpu);
    assert.ok(copied, 'the arguments copied in');
    assert.deepEqual([copied.sourceOffset, copied.destination, copied.destinationOffset,
        copied.size], [12, block.buffer, block.offset + 328 * 4, 16]);
    assert.deepEqual(passes.slice(1).map((/** @type {any} */ call)=>call.indirect && {
        buffer: call.indirect.buffer === block.buffer,
        offset: call.indirect.offset - block.offset }),
    [{ buffer: true, offset: 320 * 4 }, { buffer: true, offset: 324 * 4 },
        { buffer: true, offset: 324 * 4 }, undefined, { buffer: true, offset: 324 * 4 }],
    'the vertex program\'s count, then the patches\', the sums one group');
    // The hull pass reads the patches the first pass wrote, as a uniform.
    const hullParams = passes[2].groups[1].descriptor.entries.at(-1).resource;
    assert.deepEqual([hullParams.buffer === block.buffer, hullParams.offset - block.offset],
        [true, 128 * 4]);
    assert.equal(gpu.count('drawIndirect'), 1);
    assert.equal(device.diagnostics().tessellation.indirect, 1);
});

test('a draw through the tessellator and a geometry shader runs the domain shader over the'
    + ' indices the tessellator wrote, and the geometry shader over them as a list, both counted'
    + ' on the GPU (test_clip_distance)', async()=>{
    const { gpu, device, context, divergences } = quadPatches();
    /** @type {any} */
    const made = {};
    assert.equal(device.CreateGeometryShader(triangleGeometryShader(), made), S_OK);
    context.GSSetShader(made.shader);
    assert.equal(device.CreatePixelShader(solidPixelShader([0, 1, 0, 1]), made), S_OK);
    context.PSSetShader(made.shader);
    context.Draw(3, 0);
    context.Flush();
    await device.idle();
    assert.deepEqual(divergences, []);
    assert.deepEqual(gpu.errors, [], 'the GPU took the frame');
    assert.equal(device.diagnostics().skipped.stage, 0);
    const passes = gpu.of('dispatchWorkgroups');
    assert.deepEqual(passes.map((/** @type {any} */ call)=>
        call.pipeline.descriptor.label.replace(/#\d+$/, '')),
    ['d3d11:vs-patches', 'd3d11:hs', 'd3d11:tessellator', 'd3d11:tessellator-scan',
        'd3d11:tessellator', 'd3d11:ds-geometry', 'd3d11:gs', 'd3d11:geometry-scan',
        'd3d11:geometry-list'], 'in the order they run');
    assert.equal(gpu.count('drawIndexedIndirect'), 1, 'what the geometry shader made');
    assert.equal(gpu.count('drawIndirect'), 0, 'and no draw of the domain shader');
    // The tessellator's own count is what both passes stop at.
    const counted = passes[3].groups[0].descriptor.entries.find((/** @type {any} */ entry)=>
        entry.binding === 3).resource;
    /** @param {any} pass @param {number} binding */
    const bound = (pass, binding)=>pass.groups[1].descriptor.entries.find(
        (/** @type {any} */ entry)=>entry.binding === binding).resource;
    assert.equal(bound(passes[5], 7).buffer, counted.buffer);
    assert.equal(bound(passes[5], 7).offset, counted.offset);
    assert.equal(bound(passes[6], 6).buffer, counted.buffer);
    /** @param {any} pass */
    const code = pass=>gpu.of('createShaderModule').find((/** @type {any} */ call)=>
        call.module === pass.pipeline.descriptor.compute.module).descriptor.code;
    assert.match(code(passes[5]), /if \(id\.x >= dsCount\[0\]\) \{ return; \}/);
    assert.match(code(passes[5]), /let dsVertex = id\.x;/);
    assert.match(code(passes[6]), /if \(gsPrim \+ gsParams\.primitiveBase >= gsHeld\) \{\s*gsWhole = false; \}/);
    // Sized by the most the tessellator may write: 3 patches of 3x3 quads.
    assert.ok(passes[6].grid[0] >= 1);
    assert.equal(device.diagnostics().geometry.draws, 1);
});

test('stream output after the tessellator streams the domain shader\'s triangles out, and the'
    + ' draw of them goes on (test_quad_tessellation)', async()=>{
    const { gpu, device, context, divergences } = quadPatches();
    /** @type {any} */
    const made = {};
    assert.equal(device.CreateGeometryShaderWithStreamOutput(quadDomainShader(),
        [{ Stream: 0, SemanticName: 'SV_POSITION', SemanticIndex: 0, StartComponent: 0,
            ComponentCount: 4, OutputSlot: 0 }], [16], 0, made), S_OK);
    context.GSSetShader(made.shader);
    assert.equal(device.CreateBuffer({ ByteWidth: 1024, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.STREAM_OUTPUT, CPUAccessFlags: 0, MiscFlags: 0 }, null, made),
    S_OK);
    context.SOSetTargets([made.resource], [0]);
    context.Draw(3, 0);
    context.Flush();
    await device.idle();
    assert.deepEqual(divergences, []);
    assert.deepEqual(gpu.errors, []);
    assert.deepEqual(gpu.of('dispatchWorkgroups').map((/** @type {any} */ call)=>
        call.pipeline.descriptor.label.replace(/#\d+$/, '')),
    ['d3d11:stream-out-set', 'd3d11:vs-patches', 'd3d11:hs', 'd3d11:tessellator',
        'd3d11:tessellator-scan', 'd3d11:tessellator', 'd3d11:ds-geometry', 'd3d11:gs',
        'd3d11:geometry-scan', 'd3d11:geometry-list', 'd3d11:stream-out', 'd3d11:stream-out-done',
        'd3d11:vs-patches', 'd3d11:hs', 'd3d11:tessellator', 'd3d11:tessellator-scan',
        'd3d11:tessellator']);
    assert.equal(gpu.count('drawIndirect'), 1, 'the domain shader drawn as without the stage');
});

test('a draw through the tessellator Direct3D would not draw is skipped and said: one of the'
    + ' two stages, patches of another size, no patches', async()=>{
    const { gpu, device, context, shaders, divergences } = quadPatches();
    context.DSSetShader(null);
    context.Draw(3, 0);
    context.DSSetShader(shaders.ds);
    context.IASetPrimitiveTopology(35);
    context.Draw(3, 0);
    context.IASetPrimitiveTopology(D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST);
    context.Draw(3, 0);
    context.Flush();
    await device.idle();
    assert.equal(gpu.count('dispatchWorkgroups'), 0);
    assert.equal(gpu.count('drawIndirect') + gpu.count('draw'), 0);
    assert.equal(device.diagnostics().skipped.stage, 3);
    const said = divergences.join('\n');
    assert.match(said, /a hull shader and no domain shader/);
    assert.match(said, /3-point patches through a hull shader that takes 1/);
    assert.match(said, /no patches through a hull shader that takes 1/);
});

// --- multisampling ---

/**
 * @param {ReturnType<typeof harness>} h
 * @param {number} format
 * @param {number} [sampleCount]
 * @param {number} [bind]
 */
function sampledTarget(h, format, sampleCount = 1, bind = D3D10_BIND.RENDER_TARGET){
    /** @type {{ resource?: any }} */
    const out = {};
    assert.equal(h.device.CreateTexture2D({ ...TEXTURE_2X2, Width: h.width, Height: h.height,
        Format: format, SampleDesc: { Count: sampleCount, Quality: 0 }, BindFlags: bind },
    null, out), S_OK);
    return out.resource;
}

test('a draw into a four-sample target is a four-sample pipeline, and a resolve averages the'
    + ' samples in the format it names (test_multisample_resolve, d3d10core.c:18312-18344)',
async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 1, 0, 1]);
    const RGBA8 = DXGI_FORMAT.R8G8B8A8_UNORM;
    const SRGB = DXGI_FORMAT.R8G8B8A8_UNORM_SRGB;
    const TYPELESS = DXGI_FORMAT.R8G8B8A8_TYPELESS;
    // Wine's rows: source, destination, the resolve's format, the view drawn through.
    for (const [source, destination, format, drawn] of [
        [RGBA8, RGBA8, RGBA8, RGBA8],
        [SRGB, TYPELESS, SRGB, SRGB],
        [TYPELESS, TYPELESS, RGBA8, SRGB],
        [TYPELESS, TYPELESS, SRGB, RGBA8],
    ])
    {
        const ms = sampledTarget(h, source, 4);
        const resolved = sampledTarget(h, destination);
        /** @type {{ view?: any }} */
        const rtv = {};
        assert.equal(device.CreateRenderTargetView(ms, { Format: drawn, ViewDimension: 6 }, rtv),
            S_OK);
        device.OMSetRenderTargets([rtv.view], null);
        device.ClearRenderTargetView(rtv.view, [1, 1, 1, 1]);
        device.Draw(3, 0);
        device.ResolveSubresource(resolved, 0, ms, 0, format);
    }
    await h.present();
    assert.deepEqual(h.divergences, []);
    const made = h.gpu.of('createTexture').filter((/** @type {any} */ call)=>
        call.descriptor.sampleCount === 4);
    assert.equal(made.length, 4);
    assert.ok(made.every((/** @type {any} */ call)=>(call.descriptor.usage & 0x10) !== 0),
        'RENDER_ATTACHMENT');
    const drawn = h.gpu.of('createRenderPipeline').filter((/** @type {any} */ call)=>
        call.descriptor.label.startsWith('d3d10:') && !call.descriptor.label.includes('resolve'));
    assert.ok(drawn.length > 0 && drawn.every((/** @type {any} */ call)=>
        call.descriptor.multisample.count === 4), 'the draws are four-sample pipelines');
    const resolves = h.gpu.of('createRenderPipeline').filter((/** @type {any} */ call)=>
        call.descriptor.label.startsWith('d3d10:resolve:'));
    assert.deepEqual(resolves.map((/** @type {any} */ call)=>call.descriptor.label).sort(),
        ['d3d10:resolve:rgba8unorm', 'd3d10:resolve:rgba8unorm-srgb']);
    const passes = h.gpu.of('beginRenderPass').filter((/** @type {any} */ pass)=>
        pass.descriptor.label === 'pass:d3d10:resolve');
    assert.deepEqual(passes.map((/** @type {any} */ pass)=>
        pass.descriptor.colorAttachments[0].view.viewDescriptor.format),
    ['rgba8unorm', 'rgba8unorm-srgb', 'rgba8unorm', 'rgba8unorm-srgb'],
    'each resolve writes in its own format');
    const module = h.gpu.of('createShaderModule').find((/** @type {any} */ call)=>
        call.descriptor.label === 'd3d10:resolve');
    assert.match(module.descriptor.code, /texture_multisampled_2d<f32>/);
    assert.equal(h.gpu.count('draw'), 4 + 4, 'four draws and four resolves');
});

test('a resolve that breaks the rules is dropped, and one the GPU cannot view is said', async()=>{
    const h = harness();
    const { device } = h;
    const ms = sampledTarget(h, DXGI_FORMAT.R8G8B8A8_UNORM, 4);
    const plain = sampledTarget(h, DXGI_FORMAT.R8G8B8A8_UNORM);
    const before = h.gpu.count('createRenderPipeline');
    // Not multisampled, into a multisampled one, and a typed source named as sRGB.
    device.ResolveSubresource(ms, 0, plain, 0, DXGI_FORMAT.R8G8B8A8_UNORM);
    device.ResolveSubresource(plain, 0, plain, 0, DXGI_FORMAT.R8G8B8A8_UNORM);
    device.ResolveSubresource(plain, 0, ms, 0, DXGI_FORMAT.R8G8B8A8_UNORM_SRGB);
    device.ResolveSubresource(plain, 1, ms, 0, DXGI_FORMAT.R8G8B8A8_UNORM);
    await h.present();
    assert.equal(h.gpu.count('createRenderPipeline'), before, 'nothing resolved');
    assert.deepEqual(h.divergences, []);
});

test('a four-sample swap chain is drawn at four samples and shown resolved', async()=>{
    const h = harness({ sampleCount: 4 });
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    h.device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.divergences, []);
    const backBuffer = h.gpu.of('createTexture').find((/** @type {any} */ call)=>
        call.descriptor.sampleCount === 4);
    assert.ok(backBuffer, 'the back buffer has four samples');
    assert.equal(h.gpu.of('createRenderPipeline').find((/** @type {any} */ call)=>
        call.descriptor.label.startsWith('d3d10:resolve')) === undefined, false);
    const shown = h.presented[0].surface;
    assert.notEqual(shown.texture, backBuffer.texture, 'what is shown is the resolve');
    assert.equal(shown.texture.sampleCount, 1);
    assert.equal(shown.format, 'rgba8unorm');
    const passes = h.gpu.of('beginRenderPass');
    assert.equal(passes.at(-1).descriptor.colorAttachments[0].view.texture, shown.texture,
        'the frame\'s last pass resolves into it');
});

test('a shader reads a multisampled texture by sample only where one is bound, and makes the'
    + ' same WGSL as before where none is', async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    const bytecode = assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.TEXTURE2DMS, RETURN_TYPE.FLOAT),
            dclOutput(o(0)), ldMs(o(0), r(0), t(0), lu(2, 2, 2, 2)), ret(),
        ],
    });
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader(bytecode, ps), S_OK);
    device.PSSetShader(ps.shader);
    const single = sampledTarget(h, DXGI_FORMAT.R8G8B8A8_UNORM, 1,
        D3D10_BIND.RENDER_TARGET | D3D10_BIND.SHADER_RESOURCE);
    const ms = sampledTarget(h, DXGI_FORMAT.R8G8B8A8_UNORM, 4,
        D3D10_BIND.RENDER_TARGET | D3D10_BIND.SHADER_RESOURCE);
    /** @param {any} resource */
    const viewOf = resource=>{
        /** @type {{ view?: any }} */
        const out = {};
        assert.equal(device.CreateShaderResourceView(resource, null, out), S_OK);
        return out.view;
    };
    device.PSSetShaderResources(0, [viewOf(single)]);
    device.Draw(3, 0);
    device.PSSetShaderResources(0, [viewOf(ms)]);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.divergences, []);
    assert.equal(h.gpu.count('draw'), 2);
    const fragments = h.gpu.of('createShaderModule').map((/** @type {any} */ call)=>
        call.descriptor.code).filter((/** @type {string} */ code)=>code.includes('fragmentMain')
        && code.includes('t0'));
    assert.equal(fragments.length, 2, 'two translations of one shader');
    assert.match(fragments[0], /var t0: texture_2d<f32>;/);
    assert.match(fragments[0], /textureLoad\(t0, held\d+, held\d+\)/);
    assert.match(fragments[1], /var t0: texture_multisampled_2d<f32>;/);
    assert.match(fragments[1], /textureLoad\(t0, [^;]*\.xy, [^;]*vec4<u32>\(2u, 2u, 2u, 2u\)\)\.x\)/,
        'sample two, by its index');
    const layouts = h.gpu.of('createBindGroupLayout').filter((/** @type {any} */ call)=>
        call.descriptor.label === 'd3d10:ps');
    assert.deepEqual(layouts.map((/** @type {any} */ call)=>call.descriptor.entries[0].texture),
        [{ sampleType: 'unfilterable-float', viewDimension: '2d' },
            { sampleType: 'unfilterable-float', viewDimension: '2d', multisampled: true }]);
});

test('a back buffer a canvas cannot take is shown through one it can: sRGB bytes copied as they'
    + ' are, ten bits a channel drawn into half floats', async()=>{
    for (const [format, kept, shown, how] of [
        [DXGI_FORMAT.R8G8B8A8_UNORM, 'rgba8unorm', 'rgba8unorm', 'as it is'],
        [DXGI_FORMAT.R8G8B8A8_UNORM_SRGB, 'rgba8unorm-srgb', 'rgba8unorm', 'copyTexture'],
        [DXGI_FORMAT.B8G8R8A8_UNORM_SRGB, 'bgra8unorm-srgb', 'bgra8unorm', 'copyTexture'],
        [DXGI_FORMAT.R16G16B16A16_FLOAT, 'rgba16float', 'rgba16float', 'as it is'],
        [DXGI_FORMAT.R10G10B10A2_UNORM, 'rgb10a2unorm', 'rgba16float', 'd3d10:copy'],
    ])
    {
        const h = harness({ format: Number(format) });
        h.device.ClearRenderTargetView(h.renderTargetView, [0, 0, 1, 1]);
        await h.present();
        assert.deepEqual(h.divergences, [], String(kept));
        const backBuffer = h.gpu.of('createTexture').find((/** @type {any} */ call)=>
            call.descriptor.format === kept);
        const surface = h.presented[0].surface;
        assert.equal(surface.format, shown, `${kept} is shown as ${shown}`);
        if (how === 'as it is')
        {
            assert.equal(surface.texture, backBuffer.texture);
            continue;
        }
        assert.notEqual(surface.texture, backBuffer.texture);
        if (how === 'copyTexture')
        {
            const copy = h.gpu.of('copyTextureToTexture').at(-1);
            assert.deepEqual([copy.source.texture, copy.destination.texture],
                [backBuffer.texture, surface.texture], `${kept}: the bytes, copied`);
        }
        else
        {
            const pass = h.gpu.of('beginRenderPass').at(-1);
            assert.equal(pass.descriptor.label, `pass:${how}`);
            assert.equal(pass.descriptor.colorAttachments[0].view.texture, surface.texture);
        }
    }
});

test('a stencil test over a depth buffer with no stencil is left out of the pipeline', async()=>{
    // Direct3D ignores the stencil operations on D16; WebGPU refused the
    // pipeline, and with it every frame the program drew.
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ resource?: any }} */
    const depth = {};
    assert.equal(device.CreateTexture2D({
        ...TEXTURE_2X2, Format: DXGI_FORMAT.D16_UNORM, BindFlags: D3D10_BIND.DEPTH_STENCIL,
    }, null, depth), S_OK);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateDepthStencilView(depth.resource, null, view), S_OK);
    device.OMSetRenderTargets([h.renderTargetView], view.view);
    /** @type {{ state?: any }} */
    const stencilled = {};
    assert.equal(device.CreateDepthStencilState({
        DepthEnable: true, DepthWriteMask: 1, DepthFunc: 2, StencilEnable: true,
        StencilReadMask: 0xff, StencilWriteMask: 0xff,
        FrontFace: { StencilFailOp: 1, StencilDepthFailOp: 1, StencilPassOp: 3, StencilFunc: 8 },
        BackFace: { StencilFailOp: 1, StencilDepthFailOp: 1, StencilPassOp: 3, StencilFunc: 8 },
    }, stencilled), S_OK);
    device.OMSetDepthStencilState(stencilled.state, 1);
    device.Draw(3, 0);
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    const { depthStencil } = h.gpu.of('createRenderPipeline')[0].descriptor;
    assert.equal(depthStencil.format, 'depth16unorm');
    assert.equal(depthStencil.stencilFront, undefined, 'passOp replace on depth16unorm before');
    assert.equal(depthStencil.depthCompare, 'less');
});

test('a draw whose vertices name a render target array index is drawn once a layer of the'
    + ' target array, each drawing into its own layer (test_layered_rendering, d3d11.c:11754)',
async()=>{
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const vs = {};
    assert.equal(device.CreateVertexShader(assemble({
        kind: SHADER_KIND.VERTEX,
        inputs: [{ name: 'POSITION', register: 0 }],
        outputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
            { name: 'SV_RenderTargetArrayIndex', systemValue:
                SYSTEM_VALUE.RENDER_TARGET_ARRAY_INDEX, register: 1, mask: 0x1,
            componentType: COMPONENT_TYPE.UINT }],
        instructions: [dclInput(v(0)), dclOutputSiv(o(0), SYSTEM_VALUE.POSITION),
            dclOutputSiv(o(1, 'x'), SYSTEM_VALUE.RENDER_TARGET_ARRAY_INDEX),
            mov(o(0), v(0)), mov(o(1, 'x'), l(2, 2, 2, 2)), ret()],
    }), vs), S_OK);
    device.VSSetShader(vs.shader);
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 8, Height: 8, ArraySize: 3,
        BindFlags: D3D10_BIND.RENDER_TARGET }, null, texture), S_OK);
    const made = h.gpu.of('createTexture').at(-1);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateRenderTargetView(texture.resource, null, view), S_OK);
    device.OMSetRenderTargets([view.view], null);
    device.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0,
        MaxDepth: 1 }]);
    device.Draw(3, 0);
    await h.present();
    const layers = h.gpu.of('beginRenderPass').map((/** @type {any} */ call)=>
        call.descriptor.colorAttachments[0]?.view)
        .filter((/** @type {any} */ drawn)=>drawn?.texture === made.texture)
        .map((/** @type {any} */ drawn)=>drawn.viewDescriptor.baseArrayLayer);
    assert.deepEqual(layers, [0, 1, 2]);
    const fragments = h.gpu.of('createShaderModule').map((/** @type {any} */ call)=>
        call.descriptor.code).filter((/** @type {string} */ code)=>code.includes('rtLayer != '));
    assert.equal(fragments.length, 3, 'one pipeline a layer, each keeping its own');
});

test('a multisampled render target can be read by the shader that resolves it, whatever the'
    + ' program binds it as (test_multisample_resolve, d3d11.c:31565)', ()=>{
    const h = harness();
    /** @type {{ resource?: any }} */
    const texture = {};
    assert.equal(h.device.CreateTexture2D({ ...TEXTURE_2X2, Width: 8, Height: 8,
        SampleDesc: { Count: 4, Quality: 0 }, BindFlags: D3D10_BIND.RENDER_TARGET }, null,
    texture), S_OK);
    const made = h.gpu.of('createTexture').at(-1);
    assert.equal(made.descriptor.sampleCount, 4);
    assert.ok((made.descriptor.usage & 0x04) !== 0, 'TEXTURE_BINDING');
});

test('a texture past the device\'s limits is never asked of it: it is lost, and the frames it'
    + ' is used in are drawn', async()=>{
    for (const layers of [256, 2048])
    {
        const h = harness({ fake: { limits: { maxTextureArrayLayers: layers } } });
        const { device } = h;
        /** @type {{ resource?: any }} */
        const texture = {};
        assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, ArraySize: 768,
            Format: DXGI_FORMAT.R32_FLOAT,
            BindFlags: D3D10_BIND.SHADER_RESOURCE | D3D10_BIND.RENDER_TARGET }, null, texture),
        S_OK);
        /** @type {{ view?: any }} */
        const target = {};
        assert.equal(device.CreateRenderTargetView(texture.resource, null, target), S_OK);
        device.ClearRenderTargetView(target.view, [1, 0, 0, 0]);
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        device.Draw(3, 0);
        await h.present();
        const made = h.gpu.of('createTexture').some((/** @type {any} */ call)=>
            call.descriptor.size.depthOrArrayLayers === 768);
        assert.equal(made, layers >= 768, `with ${layers} layers a texture`);
        assert.deepEqual(h.gpu.errors, [], 'no frame refused');
        assert.equal(h.divergences.some(line=>line.includes('lost: a r32float texture of 2x2x768,'
            + ' past its 8192 texels a side and 256 layers cannot be made')), layers < 768);
        assert.equal(h.gpu.count('draw'), 1, 'the back buffer is drawn');
    }
});

test('a 32-bit float target is blended on a device made with float32-blendable, and drawn'
    + ' unblended, said, on one without', async()=>{
    for (const features of [['float32-blendable'], []])
    {
        const h = harness({ fake: { features } });
        const { device } = h;
        bindTriangle(h, TRIANGLE, [0.5, 0, 0, 0.5]);
        /** @type {any} */
        const made = {};
        assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Format:
            DXGI_FORMAT.R32G32B32A32_FLOAT, BindFlags: D3D10_BIND.RENDER_TARGET }, null, made),
        S_OK);
        assert.equal(device.CreateRenderTargetView(made.resource, null, made), S_OK);
        device.OMSetRenderTargets([made.view], null);
        assert.equal(device.CreateBlendState({ AlphaToCoverageEnable: false,
            BlendEnable: [true, false, false, false, false, false, false, false],
            SrcBlend: 5, DestBlend: 6, BlendOp: 1, SrcBlendAlpha: 2, DestBlendAlpha: 1,
            BlendOpAlpha: 1, RenderTargetWriteMask: [15, 15, 15, 15, 15, 15, 15, 15] }, made),
        S_OK);
        device.OMSetBlendState(made.state, [1, 1, 1, 1], 0xffffffff);
        device.Draw(3, 0);
        await h.present();
        const [target] = h.gpu.of('createRenderPipeline').at(-1).descriptor.fragment.targets;
        assert.equal(target.format, 'rgba32float');
        const blended = features.length > 0;
        assert.equal(target.blend !== undefined, blended, `${features}`);
        assert.equal(h.divergences.some(line=>/rgba32float target is drawn unblended/.test(line)),
            !blended);
    }
});

test('a 16-bit normalised target kept in floats comes back to a staging copy in its own codes'
    + ' (test_alpha_to_coverage)', async()=>{
    const h = harness();
    const { device } = h;
    /** @type {any} */
    const target = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 4, Height: 4,
        Format: DXGI_FORMAT.R16G16_UNORM, BindFlags: D3D10_BIND.RENDER_TARGET }, null, target),
    S_OK);
    assert.equal(h.gpu.of('createTexture').at(-1).descriptor.format, 'rg32float');
    assert.equal(device.CreateRenderTargetView(target.resource, null, target), S_OK);
    device.ClearRenderTargetView(target.view, [1, 0.5, 1, 1]);
    /** @type {any} */
    const staging = {};
    assert.equal(device.CreateTexture2D({ ...TEXTURE_2X2, Width: 4, Height: 4,
        Format: DXGI_FORMAT.R16G16_UNORM, Usage: D3D10_USAGE.STAGING, BindFlags: 0,
        CPUAccessFlags: D3D10_CPU_ACCESS.READ }, null, staging), S_OK);
    device.CopyResource(staging.resource, target.resource);
    await h.present();
    /** @type {{ data?: Uint8Array | null }} */
    const mapped = {};
    assert.equal(await staging.resource.Map(0, D3D10_MAP.READ, 0, mapped), S_OK);
    const codes = new Uint16Array((mapped.data ?? new Uint8Array(4)).slice(0, 4).buffer);
    assert.deepEqual([...codes], [65535, 32768], 'red and green as their 16-bit codes');
    staging.resource.Unmap(0);
});

test('a 16-bit normalised texture is kept in 32-bit floats where those filter: a browser\'s'
    + ' tier1 formats sample unfiltered alone', async()=>{
    for (const { features, format } of [
        { features: ['texture-formats-tier1', 'float32-filterable'], format: 'rg32float' },
        { features: ['texture-formats-tier1'], format: 'rg16unorm' },
    ])
    {
        const h = harness({ fake: { features } });
        sampledTarget(h, DXGI_FORMAT.R16G16_UNORM, 1, D3D10_BIND.SHADER_RESOURCE);
        assert.equal(h.gpu.of('createTexture').at(-1).descriptor.format, format,
            features.join(', '));
    }
});

test('a BC volume stays compressed only where the GPU has sliced-3d BC; it is decoded where not',
    ()=>{
        for (const { features, format } of [
            { features: ['texture-compression-bc', 'texture-compression-bc-sliced-3d'],
                format: 'bc1-rgba-unorm' },
            { features: ['texture-compression-bc'], format: 'rgba8unorm' },
        ])
        {
            const h = harness({ fake: { features }, compressedTextures: true });
            /** @type {{ resource?: any }} */
            const volume = {};
            assert.equal(h.device.CreateTexture3D({ Width: 4, Height: 4, Depth: 4, MipLevels: 1,
                Format: DXGI_FORMAT.BC1_UNORM, Usage: D3D10_USAGE.DEFAULT,
                BindFlags: D3D10_BIND.SHADER_RESOURCE, CPUAccessFlags: 0, MiscFlags: 0 },
            [{ pSysMem: new Uint8Array(32), SysMemPitch: 8, SysMemSlicePitch: 8 }], volume), S_OK);
            const made = h.gpu.of('createTexture').filter((/** @type {any} */ call)=>
                call.descriptor.dimension === '3d');
            assert.deepEqual(made.map((/** @type {any} */ call)=>call.descriptor.format), [format],
                features.join(', '));
        }
    });

test('a frame\'s replay is timed, and how much of it waited on its pipelines', async()=>{
    const h = harness();
    h.device.ClearRenderTargetView(h.renderTargetView, [0, 0, 0, 1]);
    await h.present();
    const { replayMs, pipelineWaitMs } = h.device.diagnostics();
    assert.equal(typeof replayMs, 'number');
    assert.ok(pipelineWaitMs >= 0 && pipelineWaitMs <= replayMs + 1, 'the wait is part of it');
});

test('a draw\'s pipeline is built off the queue: one the device refuses loses that draw alone',
    async()=>{
        const h = harness({ fake: { refusePipeline: ()=>'the pipeline is refused' } });
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        h.device.Draw(3, 0);
        await h.present();
        const diagnostics = h.device.diagnostics();
        assert.equal(diagnostics.skipped.pipeline, 1, 'the draw skipped');
        assert.deepEqual(diagnostics.failures, [], 'and the frame not lost with it');
        assert.equal(h.gpu.count('draw'), 0);
    });

test('a draw whose vertices carry no SV_Position rasterizes nothing and loses nothing', async()=>{
    // Direct3D 10 turns the rasterizer off this way: the vertex shader writes
    // what is streamed out and no position, and nothing reaches a target.
    const h = harness();
    const { device } = h;
    bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
    /** @type {{ shader?: any }} */
    const vs = {};
    assert.equal(device.CreateVertexShader(assemble({
        kind: SHADER_KIND.VERTEX,
        inputs: [{ name: 'POSITION', systemValue: SYSTEM_VALUE.UNDEFINED, register: 0 }],
        outputs: [{ name: 'TEXCOORD', systemValue: SYSTEM_VALUE.UNDEFINED, register: 0 }],
        instructions: [dclInput(v(0)), dclOutput(o(0)), mov(o(0), v(0)), ret()],
    }), vs), S_OK);
    device.VSSetShader(vs.shader);
    device.Draw(3, 0);
    await h.present();
    assert.equal(h.gpu.count('draw'), 0);
    assert.equal(h.device.diagnostics().skipped.unpositioned, 1);
    assert.equal(h.device.diagnostics().skipped.untranslatable, 0);
    assert.ok(!h.divergences.some(line=>line.includes('lost:')), h.divergences.join('\n'));
});

test('a shader\'s text goes when no pipeline was linked for long, and a new one links the same',
    async()=>{
        const h = harness();
        bindTriangle(h, TRIANGLE, [0, 0, 1, 1]);
        const frames = async(/** @type {number} */ count)=>{
            for (let frame = 0; frame < count; frame++)
            {
                h.device.Draw(3, 0);
                await h.present();
            }
        };
        await frames(1);
        const texts = ()=>h.device.diagnostics().shaderTexts;
        assert.deepEqual([texts().living, texts().held, texts().madeAnew], [2, 2, 0]);
        await frames(QUIET_FRAMES + 60);
        assert.deepEqual([texts().living, texts().held, texts().madeAnew], [2, 0, 0],
            'drawn with in every frame, and nothing linked');
        /** @type {{ state?: any }} */
        const state = {};
        assert.equal(h.device.CreateRasterizerState({ FillMode: 3, CullMode: 1,
            FrontCounterClockwise: false, DepthBias: 0, DepthBiasClamp: 0,
            SlopeScaledDepthBias: 0, DepthClipEnable: true, ScissorEnable: false,
            MultisampleEnable: false, AntialiasedLineEnable: false }, state), S_OK);
        h.device.RSSetState(state.state);
        await frames(1);
        assert.equal(h.gpu.count('createRenderPipeline'), 2);
        assert.deepEqual([texts().held, texts().madeAnew], [2, 2]);
        const codes = h.gpu.of('createShaderModule').map((/** @type {any} */ { descriptor })=>
            descriptor.code);
        assert.equal(new Set(codes).size, 2, 'the texts the first pipeline was linked of');
        assert.deepEqual(h.divergences, []);
    });

test('a frame lost in the middle of its replay loses none after it, its clears waiting or not',
    async()=>{
        const h = harness();
        const { device, renderTargetView: view, backend } = h;
        bindTriangle(h, TRIANGLE, [1, 0, 0, 1]);
        /** A frame of a clear and a draw, and a second clear no draw meets. @param {number} red */
        const frame = async red=>{
            device.ClearRenderTargetView(view, [red, 0, 0, 1]);
            device.Draw(3, 0);
            device.ClearRenderTargetView(view, [red, 1, 0, 1]);
            await h.present();
        };
        await frame(0.25);
        const { beginFrame } = backend;
        for (const failing of ['beginPass', 'end'])
        {
            h.divergences.length = 0;
            backend.beginFrame = (/** @type {any[]} */ ...asked)=>{
                const begun = beginFrame.apply(backend, asked);
                const kept = begun[failing];
                begun[failing] = (/** @type {any[]} */ ...args)=>{
                    begun[failing] = kept;
                    failing === 'end' && kept.apply(begun, args);
                    throw new Error('lost here');
                };
                return begun;
            };
            await frame(0.5);
            backend.beginFrame = beginFrame;
            assert.deepEqual(h.divergences, ['Direct3D 10: lost a frame: lost here']);
            const shown = h.presented.length;
            for (let after = 0; after < 5; after++)
            {
                const from = h.gpu.of('beginRenderPass').length;
                await frame(0.75);
                const cleared = h.gpu.of('beginRenderPass').slice(from)
                    .map((/** @type {any} */ call)=>call.descriptor.colorAttachments[0]?.clearValue);
                assert.deepEqual(cleared.filter((/** @type {any} */ value)=>value?.r === 0.75)
                    .map((/** @type {any} */ value)=>value.g), [0, 1], `${failing}, ${after}`);
            }
            assert.equal(h.presented.length, shown + 5, 'every frame after it is shown');
            assert.equal(h.divergences.length, 1, h.divergences.join(' / '));
        }
        assert.deepEqual(h.gpu.errors, []);
    });
