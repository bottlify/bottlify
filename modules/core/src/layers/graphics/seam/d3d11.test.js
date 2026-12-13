/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * d3d11.dll as a program reaches it: the exports, then the device and its
 * immediate context by slot number over a flat guest memory, on a recording
 * GPU. Direct3D 11 is the Direct3D 10 renderer under a different set of tables,
 * so what is checked here is the tables: slot order, argument layout, which
 * object answers to which interface, and what is refused out loud.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublisher } from './com.js';
import { machine } from './test-machine.js';
import { createDirect3D10Seam } from './d3d10.js';
import {
    ID3D11DEVICECONTEXT_SLOTS, ID3D11DEVICE_SLOTS, ID3D11RESOURCE_DESC_SLOTS,
} from '../d3d11/vtables.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP, D3D10_PRIMITIVE_TOPOLOGY, D3D10_USAGE,
    D3D11_SDK_VERSION, D3D_FEATURE_LEVEL, DXGI_ERROR_INVALID_CALL, DXGI_FORMAT, DXGI_SWAP_EFFECT,
    DXGI_USAGE, E_INVALIDARG, IID, S_OK,
} from '../d3d10/constants.js';
import { DXGI_SWAP_CHAIN_DESC, writeSwapChainDesc } from '../d3d10/structs.js';
import { passThroughVertexShader, solidPixelShader } from '../d3d10/shader-fixtures.js';
import { IDXGISWAPCHAIN_SLOTS } from './d3d10.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.js';

const E_NOTIMPL = 0x80004001;
const D3D_DRIVER_TYPE_HARDWARE = 1;

/** @param {readonly [string, number][]} slots @param {string} name */
const slot = (slots, name)=>{
    const index = slots.findIndex(([entry])=>entry === name);
    assert.ok(index >= 0, `${name} is a slot`);
    return 3 + index;
};
/** @param {number[]} floats */
const floatBits = floats=>[...new Uint32Array(Float32Array.from(floats).buffer)];

function seamed(){
    const box = machine();
    const gpu = createFakeDevice();
    /** @type {any[]} */
    const presented = [];
    /** @type {string[]} */
    const divergences = [];
    const backend = createBackend({
        device: gpu.device, queue: gpu.queue, presentTo: frame=>presented.push(frame),
        now: ()=>0,
    });
    const publisher = createPublisher({
        publishInterface: box.publishInterface, unpublishInterface: box.unpublishInterface,
    });
    const seam = createDirect3D10Seam({
        publisher, memory: box.services, allocate: box.allocate,
        deviceOptions: ()=>({
            backend,
            createSampler: descriptor=>({ kind: 'sampler', descriptor }),
            createTexture: gpu.device.createTexture,
            divergence: (api, detail)=>divergences.push(`${api}: ${detail}`),
        }),
    });
    const d3d11 = seam.libraries['D3D11.dll'];

    const createDevice = (width = 8, height = 8)=>{
        const descAt = box.allocate(DXGI_SWAP_CHAIN_DESC.SIZE);
        writeSwapChainDesc(box.services, descAt, {
            bufferDesc: {
                width, height, refreshNumerator: 60, refreshDenominator: 1,
                format: DXGI_FORMAT.R8G8B8A8_UNORM, scanlineOrdering: 0, scaling: 0,
            },
            sampleDesc: { count: 1, quality: 0 },
            bufferUsage: DXGI_USAGE.RENDER_TARGET_OUTPUT,
            bufferCount: 1, outputWindow: 0x1234, windowed: true,
            swapEffect: DXGI_SWAP_EFFECT.DISCARD, flags: 0,
        });
        const out = box.place([0xdeadbeef, 0xdeadbeef, 0xdeadbeef, 0xdeadbeef]);
        const levels = box.place([D3D_FEATURE_LEVEL.LEVEL_11_0]);
        const hr = d3d11.D3D11CreateDeviceAndSwapChain.handler([
            0, D3D_DRIVER_TYPE_HARDWARE, 0, 0, levels, 1, D3D11_SDK_VERSION, descAt,
            out, out + 4, out + 8, out + 12,
        ]) >>> 0;
        assert.equal(hr, S_OK);
        return {
            swapChain: box.memory.readU32(out), device: box.memory.readU32(out + 4),
            level: box.memory.readU32(out + 8), context: box.memory.readU32(out + 12),
        };
    };

    return {
        box, gpu, presented, divergences, publisher, seam, d3d11, createDevice,
        /** @param {number} p @param {string} n @param {number[]} a */
        device: (p, n, a = [])=>box.call(p, slot(ID3D11DEVICE_SLOTS, n), a),
        /** @param {number} p @param {string} n @param {number[]} a */
        context: (p, n, a = [])=>box.call(p, slot(ID3D11DEVICECONTEXT_SLOTS, n), a),
        /** @param {number} p @param {string} n @param {number[]} a */
        chain: (p, n, a = [])=>box.call(p, slot(IDXGISWAPCHAIN_SLOTS, n), a),
    };
}

test('D3D11CreateDeviceAndSwapChain hands back a device, a context, the level and a chain',
    ()=>{
        const h = seamed();
        const { swapChain, device, context, level } = h.createDevice();
        assert.notEqual(swapChain, 0);
        assert.notEqual(device, 0);
        assert.notEqual(context, 0);
        assert.equal(level, D3D_FEATURE_LEVEL.LEVEL_11_0);
        assert.equal(h.device(device, 'GetFeatureLevel'), D3D_FEATURE_LEVEL.LEVEL_11_0);

        // The context asked for again is the one the creation handed out.
        const again = h.box.place([0]);
        h.device(device, 'GetImmediateContext', [again]);
        assert.equal(h.box.memory.readU32(again), context);
        const owner = h.box.place([0]);
        h.context(context, 'GetDevice', [owner]);
        assert.equal(h.box.memory.readU32(owner), device);
        assert.equal(h.box.argBytesOf(context, slot(ID3D11DEVICECONTEXT_SLOTS, 'Map')), 24);
        assert.equal(h.box.argBytesOf(device, slot(ID3D11DEVICE_SLOTS, 'CreateInputLayout')),
            24);
    });

test('the exports refuse a wrong SDK version and clear what they would have written', ()=>{
    const h = seamed();
    const out = h.box.place([0xdeadbeef, 0xdeadbeef, 0xdeadbeef]);
    assert.equal(h.d3d11.D3D11CreateDevice.handler([
        0, D3D_DRIVER_TYPE_HARDWARE, 0, 0, 0, 0, 29, out, out + 4, out + 8,
    ]) >>> 0, E_INVALIDARG);
    assert.deepEqual([0, 4, 8].map(at=>h.box.memory.readU32(out + at)), [0, 0, 0]);

    assert.equal(h.d3d11.D3D11CreateDevice.handler([
        0, D3D_DRIVER_TYPE_HARDWARE, 0, 0, 0, 0, D3D11_SDK_VERSION, out, out + 4, out + 8,
    ]) >>> 0, S_OK);
    assert.notEqual(h.box.memory.readU32(out), 0);
    assert.equal(h.box.memory.readU32(out + 4), D3D_FEATURE_LEVEL.LEVEL_11_0);
    assert.notEqual(h.box.memory.readU32(out + 8), 0);
});

test('the first frame: back buffer as ID3D11Texture2D, a view, a clear and a present', async()=>{
    const h = seamed();
    const { device, context, swapChain } = h.createDevice(4, 4);
    const bufferAt = h.box.place([0]);
    assert.equal(h.chain(swapChain, 'GetBuffer',
        [0, h.box.placeGuid(IID.ID3D11Texture2D), bufferAt]), S_OK);
    const buffer = h.box.memory.readU32(bufferAt);
    assert.notEqual(buffer, 0);

    // The texture's table is the resource's and a description: GetDesc is its
    // slot 7 (3 IUnknown + 4 device child + 3 resource), Map is not one.
    assert.equal(ID3D11RESOURCE_DESC_SLOTS.length, 8);
    const descAt = h.box.allocate(0x2c);
    h.box.call(buffer, slot(ID3D11RESOURCE_DESC_SLOTS, 'GetDesc'), [descAt]);
    assert.equal(h.box.memory.readU32(descAt), 4, 'Width');
    assert.equal(h.box.memory.readU32(descAt + 0x10), DXGI_FORMAT.R8G8B8A8_UNORM, 'Format');

    const viewAt = h.box.place([0]);
    assert.equal(h.device(device, 'CreateRenderTargetView', [buffer, 0, viewAt]), S_OK);
    const view = h.box.memory.readU32(viewAt);
    h.context(context, 'OMSetRenderTargets', [1, h.box.place([view]), 0]);
    h.context(context, 'ClearRenderTargetView',
        [view, h.box.place(floatBits([0.2, 0.4, 0.6, 1]))]);
    assert.equal(h.chain(swapChain, 'Present', [0, 0]), S_OK);
    await /** @type {any} */ (h.publisher.objectAt(device)).idle();

    const passes = h.gpu.of('beginRenderPass');
    assert.equal(passes.length, 1);
    assert.deepEqual(passes[0].descriptor.colorAttachments[0].clearValue,
        { r: 0.20000000298023224, g: 0.4000000059604645, b: 0.6000000238418579, a: 1 });
    assert.equal(h.presented.length, 1);
    assert.deepEqual(h.divergences, []);

    const boundAt = h.box.place([0xdeadbeef]);
    h.context(context, 'OMGetRenderTargets', [1, boundAt, 0]);
    assert.equal(h.box.memory.readU32(boundAt), view);
});

test('a triangle, drawn by the context from a buffer, layout and shaders the device made',
    async()=>{
        const h = seamed();
        const { device, context, swapChain } = h.createDevice();
        const bufferAt = h.box.place([0]);
        h.chain(swapChain, 'GetBuffer', [0, h.box.placeGuid(IID.ID3D11Texture2D), bufferAt]);
        const viewAt = h.box.place([0]);
        h.device(device, 'CreateRenderTargetView', [h.box.memory.readU32(bufferAt), 0, viewAt]);
        const view = h.box.memory.readU32(viewAt);

        const vertices = floatBits([
            -0.75, 0.75, 0.5, 1, 0.75, 0.75, 0.5, 1, -0.75, -0.25, 0.5, 1,
        ]);
        const bufferDesc = h.box.place([
            48, D3D10_USAGE.IMMUTABLE, D3D10_BIND.VERTEX_BUFFER, 0, 0, 0,
        ]);
        const initial = h.box.place([h.box.place(vertices), 0, 0]);
        const vertexBufferAt = h.box.place([0]);
        assert.equal(h.device(device, 'CreateBuffer', [bufferDesc, initial, vertexBufferAt]), S_OK);
        const vertexBuffer = h.box.memory.readU32(vertexBufferAt);

        const vsBytes = passThroughVertexShader();
        const vsAt = h.box.placeBytes(vsBytes);
        const element = h.box.place([
            h.box.placeString('POSITION'), 0, DXGI_FORMAT.R32G32B32A32_FLOAT, 0, 0, 0, 0,
        ]);
        const layoutAt = h.box.place([0]);
        assert.equal(h.device(device, 'CreateInputLayout',
            [element, 1, vsAt, vsBytes.length, layoutAt]), S_OK);
        const shaderAt = h.box.place([0]);
        // 11's shader creation has a class linkage between the length and the out.
        assert.equal(h.device(device, 'CreateVertexShader', [vsAt, vsBytes.length, 0, shaderAt]),
            S_OK);
        const vs = h.box.memory.readU32(shaderAt);
        const psBytes = solidPixelShader([0, 0, 1, 1]);
        assert.equal(h.device(device, 'CreatePixelShader',
            [h.box.placeBytes(psBytes), psBytes.length, 0, shaderAt]), S_OK);
        const ps = h.box.memory.readU32(shaderAt);

        h.context(context, 'IASetInputLayout', [h.box.memory.readU32(layoutAt)]);
        h.context(context, 'IASetVertexBuffers',
            [0, 1, h.box.place([vertexBuffer]), h.box.place([16]), h.box.place([0])]);
        h.context(context, 'IASetPrimitiveTopology', [D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST]);
        h.context(context, 'VSSetShader', [vs, 0, 0]);
        h.context(context, 'PSSetShader', [ps, 0, 0]);
        h.context(context, 'RSSetViewports', [1, h.box.place([0, 0, 8, 8, ...floatBits([0, 1])])]);
        h.context(context, 'OMSetRenderTargets', [1, h.box.place([view]), 0]);
        h.context(context, 'Draw', [3, 0]);
        assert.equal(h.chain(swapChain, 'Present', [0, 0]), S_OK);
        await /** @type {any} */ (h.publisher.objectAt(device)).idle();

        assert.deepEqual(h.divergences, []);
        assert.deepEqual(h.gpu.of('draw').map((/** @type {any} */ call)=>call.args), [[3, 1, 0, 0]]);

        const shaderBack = h.box.place([0]);
        const instances = h.box.place([0xdeadbeef]);
        h.context(context, 'PSGetShader', [shaderBack, 0, instances]);
        assert.equal(h.box.memory.readU32(shaderBack), ps);
        assert.equal(h.box.memory.readU32(instances), 0, 'no class instances');
    });

test('a dynamic buffer is mapped on the context, discarded and then appended to', ()=>{
    const h = seamed();
    const { device, context } = h.createDevice();
    const desc = h.box.place([64, D3D10_USAGE.DYNAMIC, D3D10_BIND.CONSTANT_BUFFER,
        D3D10_CPU_ACCESS.WRITE, 0, 0]);
    const out = h.box.place([0]);
    assert.equal(h.device(device, 'CreateBuffer', [desc, 0, out]), S_OK);
    const buffer = h.box.memory.readU32(out);

    const mapped = h.box.place([0xdeadbeef, 0xdeadbeef, 0xdeadbeef]);
    assert.equal(h.context(context, 'Map', [buffer, 0, D3D10_MAP.WRITE_DISCARD, 0, mapped]), S_OK);
    const data = h.box.memory.readU32(mapped);
    assert.notEqual(data, 0xdeadbeef);
    assert.notEqual(data, 0);
    h.box.memory.writeU32(data, 0x12345678);
    h.context(context, 'Unmap', [buffer, 0]);
    assert.equal(h.context(context, 'Map', [buffer, 0, D3D10_MAP.WRITE_NO_OVERWRITE, 0, mapped]),
        S_OK);
    h.context(context, 'Unmap', [buffer, 0]);
    assert.deepEqual(h.divergences, []);

    // A mapped default-usage buffer is refused, as in 10.
    const plain = h.box.place([64, D3D10_USAGE.DEFAULT, D3D10_BIND.CONSTANT_BUFFER, 0, 0, 0]);
    h.device(device, 'CreateBuffer', [plain, 0, out]);
    assert.notEqual(h.context(context, 'Map',
        [h.box.memory.readU32(out), 0, D3D10_MAP.WRITE_DISCARD, 0, mapped]), S_OK);
});

test('UpdateSubresource, CopyResource and CopySubresourceRegion go through the context', ()=>{
    const h = seamed();
    const { device, context } = h.createDevice();
    const make = (/** @type {number} */ usage, /** @type {number} */ cpu)=>{
        const out = h.box.place([0]);
        assert.equal(h.device(device, 'CreateBuffer',
            [h.box.place([16, usage, 0, cpu, 0, 0]), 0, out]), S_OK);
        return h.box.memory.readU32(out);
    };
    const source = make(D3D10_USAGE.DEFAULT, 0);
    const target = make(D3D10_USAGE.DEFAULT, 0);
    h.context(context, 'UpdateSubresource', [source, 0, 0, h.box.place([1, 2, 3, 4]), 0, 0]);
    h.context(context, 'CopyResource', [target, source]);
    h.context(context, 'CopySubresourceRegion', [target, 0, 4, 0, 0, source, 0, 0]);
    h.context(context, 'Flush');
    assert.deepEqual(h.divergences, []);
});

test('what is not built answers E_NOTIMPL and says so, never crashes', ()=>{
    const h = seamed();
    const { device, context } = h.createDevice();
    const out = h.box.place([0xdeadbeef]);
    assert.equal(h.device(device, 'CreateDeferredContext', [0, out]), E_NOTIMPL);
    assert.equal(h.device(device, 'CreateComputeShader', [0, 0, 0, out]), E_NOTIMPL);
    assert.equal(h.context(context, 'Dispatch', [1, 1, 1]), E_NOTIMPL);
    assert.equal(h.context(context, 'FinishCommandList', [0, out]), DXGI_ERROR_INVALID_CALL);
    assert.equal(h.context(context, 'GetType'), 0, 'immediate');
    assert.ok(h.divergences.some(line=>line.includes('CreateDeferredContext')));
    assert.ok(h.divergences.some(line=>line.includes('Dispatch')));
});

test('CheckFormatSupport and the multisample query answer on the device', ()=>{
    const h = seamed();
    const { device } = h.createDevice();
    const out = h.box.place([0]);
    assert.equal(h.device(device, 'CheckFormatSupport', [DXGI_FORMAT.R8G8B8A8_UNORM, out]), S_OK);
    assert.notEqual(h.box.memory.readU32(out), 0);
    assert.equal(h.device(device, 'CheckMultisampleQualityLevels',
        [DXGI_FORMAT.R8G8B8A8_UNORM, 1, out]), S_OK);
    assert.equal(h.box.memory.readU32(out), 1);
});

test('the states a 2D renderer makes: blend, depth, rasterizer and sampler', ()=>{
    const h = seamed();
    const { device, context } = h.createDevice();
    const out = h.box.place([0]);

    // D3D11_BLEND_DESC: two flags, then eight render-target blends of eight words.
    const blend = new Array(2 + 8 * 8).fill(0);
    blend[2] = 1; blend[3] = 5; blend[4] = 6; blend[5] = 1; blend[6] = 2; blend[7] = 1;
    blend[8] = 1; blend[9] = 0xf;
    assert.equal(h.device(device, 'CreateBlendState', [h.box.place(blend), out]), S_OK);
    const blendState = h.box.memory.readU32(out);
    const back = h.box.allocate(2 * 4 + 8 * 32);
    h.box.call(blendState, 7 /* IUnknown, four of the child, then GetDesc */, [back]);
    assert.equal(h.box.memory.readU32(back + 8), 1, 'BlendEnable of target 0');
    assert.equal(h.box.memory.readU32(back + 12), 5, 'SrcBlend');

    assert.equal(h.device(device, 'CreateRasterizerState',
        [h.box.place([3, 1, 0, 0, 0, 0, 1, 0, 0, 0]), out]), S_OK);
    const raster = h.box.memory.readU32(out);
    assert.equal(h.device(device, 'CreateDepthStencilState',
        [h.box.place(new Array(14).fill(0)), out]), S_OK);
    const depth = h.box.memory.readU32(out);
    assert.equal(h.device(device, 'CreateSamplerState',
        [h.box.place([0, 3, 3, 3, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0]), out]), S_OK);
    const sampler = h.box.memory.readU32(out);

    h.context(context, 'RSSetState', [raster]);
    h.context(context, 'OMSetBlendState', [blendState, h.box.place(floatBits([1, 1, 1, 1])),
        0xffffffff]);
    h.context(context, 'OMSetDepthStencilState', [depth, 0]);
    h.context(context, 'PSSetSamplers', [0, 1, h.box.place([sampler])]);
    const boundAt = h.box.place([0]);
    h.context(context, 'RSGetState', [boundAt]);
    assert.equal(h.box.memory.readU32(boundAt), raster);
    assert.deepEqual(h.divergences, []);
});

test('depth-stencil and shader-resource views are read and written in 11\'s layout', ()=>{
    const h = seamed();
    const { device } = h.createDevice();
    const out = h.box.place([0]);
    const texture = (/** @type {number} */ format, /** @type {number} */ bind)=>{
        assert.equal(h.device(device, 'CreateTexture2D',
            [h.box.place([4, 4, 1, 1, format, 1, 0, D3D10_USAGE.DEFAULT, bind, 0, 0]), 0, out]),
        S_OK);
        return h.box.memory.readU32(out);
    };

    // D3D11_DEPTH_STENCIL_VIEW_DESC: format, dimension, a word of flags, the mip.
    const depth = texture(DXGI_FORMAT.D24_UNORM_S8_UINT, D3D10_BIND.DEPTH_STENCIL);
    assert.equal(h.device(device, 'CreateDepthStencilView',
        [depth, h.box.place([DXGI_FORMAT.D24_UNORM_S8_UINT, 3, 0, 0]), out]), S_OK);
    const dsv = h.box.memory.readU32(out);
    const back = h.box.allocate(0x18);
    h.box.call(dsv, 3 + 4 + 1, [back]);
    assert.equal(h.box.memory.readU32(back), DXGI_FORMAT.D24_UNORM_S8_UINT, 'Format');
    assert.equal(h.box.memory.readU32(back + 4), 3, 'ViewDimension');

    // A shader-resource view of a texture, from NULL and from a description.
    const colour = texture(DXGI_FORMAT.R8G8B8A8_UNORM, D3D10_BIND.SHADER_RESOURCE);
    assert.equal(h.device(device, 'CreateShaderResourceView', [colour, 0, out]), S_OK);
    const srv = h.box.memory.readU32(out);
    h.box.call(srv, 3 + 4 + 1, [back]);
    assert.equal(h.box.memory.readU32(back), DXGI_FORMAT.R8G8B8A8_UNORM, 'Format');
    assert.equal(h.box.memory.readU32(back + 4), 4, 'TEXTURE2D');
    // Its resource is asked for as an ID3D11Resource and is the same object.
    const resourceAt = h.box.place([0]);
    h.box.call(srv, 3 + 4, [resourceAt]);
    assert.equal(h.box.memory.readU32(resourceAt), colour);
    assert.deepEqual(h.divergences, []);
});

test('the device is an IDXGIDevice and its swap chain answers for it', ()=>{
    const h = seamed();
    const { device, swapChain } = h.createDevice();
    const out = h.box.place([0]);
    // QueryInterface is slot 0.
    assert.equal(h.box.call(device, 0, [h.box.placeGuid(IID.IDXGIDevice), out]), S_OK);
    assert.notEqual(h.box.memory.readU32(out), 0);
    assert.equal(h.chain(swapChain, 'GetDevice', [h.box.placeGuid(IID.ID3D11Device), out]), S_OK);
    assert.equal(h.box.memory.readU32(out), device);
});
