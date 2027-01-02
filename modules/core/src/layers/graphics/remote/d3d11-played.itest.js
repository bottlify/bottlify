/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A gate for Direct3D 11 drawn elsewhere: the same root Direct3D 10's is
 * (`d3d10/root.js`), its devices made at a feature level, the pipeline set
 * through the immediate context and through a deferred context's command
 * list. A program drawn from a seed runs on a root that draws itself and on
 * one recorded and played at once; every answer, the bytes read back, and
 * what every draw the GPU is given reads must agree.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { createDirect3D10 } from '../d3d10/root.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP, D3D10_PRIMITIVE_TOPOLOGY, D3D10_USAGE,
    D3D10_QUERY, D3D_FEATURE_LEVEL, DXGI_FORMAT, IID, S_OK,
} from '../d3d10/constants.js';
import { defaultSwapChainDesc } from '../d3d10/dxgi.js';
import { colouredPixelShader, colouredVertexShader } from '../d3d10/shader-fixtures.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { gpuReads, idle } from '../seam/frames-contract.itest.js';
import { clearsAsSeen, watchDraws } from '../d3d10-core/drawn.fixture.js';
import { rustCensus, rustLive, rustShaders } from '../d3d10-core/rust-shaders.fixture.js';
import { playedAtOnce } from './direct3d.js';
import { playedDirect3D10, recordedDirect3D10 } from './d3d10.js';
import {
    constantPixelShader, guestMemory, random, streamedDraws, WIDTHS,
} from './played-fixtures.js';

const S_FALSE = 1;
const STRIDE = 32;
const VERTICES = 128;
const BUFFER_BYTES = VERTICES * STRIDE;

/** @param {number[]} floats */
const floatBytes = floats=>new Uint8Array(Float32Array.from(floats).buffer);

/**
 * One program run on one root, its answers and what the GPU read.
 *
 * @param {number} seed @param {number} steps @param {boolean} recorded
 * @param {32 | 64} bits  the process's width
 * @param {typeof rustShaders} [shaders]  the played device's, in Rust
 * @param {typeof rustLive} [live]  the played device drawn by the core alone
 */
async function run(seed, steps, recorded, bits, shaders, live){
    const gpu = createFakeDevice({ occlusionSamples: (/** @type {number} */ slot)=>slot + 5 });
    const gpuDevice = Object.assign(gpu.device, { queue: gpu.queue, createSampler:
        (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const reads = gpuReads(gpu);
    const drawn = watchDraws(gpu, ()=>undefined);
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0 });
    const guest = await guestMemory(bits);
    /** @type {string[]} */
    const divergences = [];
    const drawing = {
        backend, shaders, live, gpuDevice,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            divergences.push(`${api}: ${detail}`),
    };
    const root = recorded
        ? recordedDirect3D10(createDirect3D10, { ...deviceRooms(), guest: guest.storage,
            holdPages: guest.shared.holdPages },
        playedAtOnce(playedDirect3D10(createDirect3D10, { ...deviceRooms(), ...drawing,
            borrower: guest.shared.borrower, writeBack: guest.shared.raw.setBytes }),
        guest.shared))
        : createDirect3D10({ ...deviceRooms(), ...drawing, guest: guest.storage });
    const pick = random(seed);
    /** @type {any[]} */
    const answers = [];
    /** @param {string} what @param {any} answer */
    const answered = (what, answer)=>{
        answers.push(`${what} ${JSON.stringify(answer)}`);
        return answer;
    };

    const desc = defaultSwapChainDesc();
    desc.bufferDesc.width = 8;
    desc.bufferDesc.height = 8;
    desc.outputWindow = 0x1234;
    /** @type {any} */
    const made = { wantDevice: true, wantContext: true, wantSwapChain: true, device: null,
        context: null, swapChain: null, featureLevel: 0 };
    assert.equal(root.CreateDeviceAndSwapChain11(null, 1, null, 0, null, desc, made), S_OK);
    answered('level', made.featureLevel);
    const { device, context, swapChain } = made;
    /** @type {{ context?: any }} */
    const again = {};
    device.GetImmediateContext?.(again);
    /** @type {{ buffer?: any }} */
    const held = {};
    assert.equal(swapChain.GetBuffer(0, IID.ID3D11Texture2D, held), S_OK);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateRenderTargetView(held.buffer, null, view), S_OK);

    /** @param {any} bufferDesc @param {any} [data] */
    const buffer = (bufferDesc, data = null)=>{
        /** @type {{ resource?: any }} */
        const out = {};
        assert.equal(device.CreateBuffer({ MiscFlags: 0, ...bufferDesc }, data, out), S_OK);
        return out.resource;
    };
    const dynamic = buffer({ ByteWidth: BUFFER_BYTES, Usage: D3D10_USAGE.DYNAMIC,
        BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: D3D10_CPU_ACCESS.WRITE });
    const fixed = buffer({ ByteWidth: BUFFER_BYTES, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: 0 },
    { pSysMem: floatBytes(Array.from({ length: BUFFER_BYTES / 4 }, ()=>pick.float())),
        SysMemPitch: 0, SysMemSlicePitch: 0 });
    const constants = buffer({ ByteWidth: 16, Usage: D3D10_USAGE.DYNAMIC,
        BindFlags: D3D10_BIND.CONSTANT_BUFFER, CPUAccessFlags: D3D10_CPU_ACCESS.WRITE });
    const staging = buffer({ ByteWidth: BUFFER_BYTES, Usage: D3D10_USAGE.STAGING, BindFlags: 0,
        CPUAccessFlags: D3D10_CPU_ACCESS.READ });
    /** @param {string} method @param {Uint8Array} code */
    const shader = (method, code)=>{
        /** @type {{ shader?: any }} */
        const out = {};
        assert.equal(device[method](code, out), S_OK);
        return out.shader;
    };
    const vs = shader('CreateVertexShader', colouredVertexShader());
    const pixelShaders = [shader('CreatePixelShader', colouredPixelShader()),
        shader('CreatePixelShader', constantPixelShader())];
    /** @type {{ layout?: any }} */
    const layout = {};
    assert.equal(device.CreateInputLayout([
        { SemanticName: 'POSITION', SemanticIndex: 0, Format: DXGI_FORMAT.R32G32B32A32_FLOAT,
            InputSlot: 0, AlignedByteOffset: 0, InputSlotClass: 0, InstanceDataStepRate: 0 },
        { SemanticName: 'COLOR', SemanticIndex: 0, Format: DXGI_FORMAT.R32G32B32A32_FLOAT,
            InputSlot: 0, AlignedByteOffset: 16, InputSlotClass: 0, InstanceDataStepRate: 0 },
    ], colouredVertexShader(), layout), S_OK);
    /** @type {{ context?: any }} */
    const deferredOut = {};
    assert.equal(device.CreateDeferredContext(0, deferredOut), S_OK);
    const deferred = deferredOut.context;

    /**
     * The pipeline a frame draws with, set on a context.
     *
     * @param {any} target
     */
    const setUp = target=>{
        target.IASetInputLayout(layout.layout);
        target.VSSetShader(vs);
        target.PSSetShader(pixelShaders[0]);
        target.PSSetConstantBuffers(0, [constants]);
        target.OMSetRenderTargets([view.view], null);
        target.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0,
            MaxDepth: 1 }]);
        target.IASetPrimitiveTopology(D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST);
        target.IASetVertexBuffers(0, [dynamic], [STRIDE], [0]);
    };
    setUp(context);

    /** @param {any} resource @param {number} type @returns {Promise<{ pData?: number }>} */
    const map = async(resource, type)=>{
        /** @type {{ pData?: number, rowPitch?: number, bytes?: number }} */
        const out = {};
        const hr = await resource.Map(0, type, 0, out);
        answered('Map', [hr, out.pData, out.rowPitch, out.bytes]);
        assert.equal(hr, S_OK);
        return out;
    };
    /** @param {any} target */
    const draw = target=>{
        const count = 3 * (1 + pick.below(4));
        target.Draw(count, pick.below(VERTICES - count));
    };
    const queries = [D3D10_QUERY.OCCLUSION, D3D10_QUERY.OCCLUSION,
        D3D10_QUERY.OCCLUSION_PREDICATE].map(Query=>{
        /** @type {{ query?: any }} */
        const out = {};
        assert.equal(device.CreateQuery({ Query, MiscFlags: 0 }, out), S_OK);
        return out.query;
    });
    /** A query's answer once it is known, however many polls that takes. @param {any} query */
    const poll = async query=>{
        const size = query.GetDataSize();
        for (let polls = 0; polls < 200; polls++)
        {
            /** @type {{ data?: Uint8Array | null }} */
            const into = {};
            const hr = query.GetData(true, size, 0, into);
            if (hr !== S_FALSE)
            {
                answered('GetData', [hr, ...into.data ?? []]);
                return;
            }
            await idle(gpu);
        }
        answered('GetData', 'never');
    };
    /** @param {(target: any) => void} record */
    const inList = record=>{
        setUp(deferred);
        record(deferred);
        /** @type {{ list?: any }} */
        const list = {};
        answered('Finish', deferred.FinishCommandList(false, list));
        return list.list;
    };
    const actions = {
        // A measurement begun and ended on the immediate context, in a list, or in a list
        // played from another, the one before it asked for or not.
        measure: async()=>{
            const query = pick.pick(queries);
            const where = pick.below(4);
            if (where === 0)
            {
                query.Begin();
                draw(context);
                query.End();
            }
            else
            {
                const list = inList(target=>{
                    target.Begin(query);
                    draw(target);
                    if (where !== 1)
                    {
                        target.End(query);
                    }
                });
                const outer = where === 3
                    ? inList(target=>target.ExecuteCommandList(list, false)) : list;
                context.ExecuteCommandList(outer, true);
                if (where === 1)
                {
                    query.End();
                }
            }
            if (pick.below(3) === 0)
            {
                await poll(query);
            }
        },
        poll: async()=>poll(pick.pick(queries)),
        mapDynamic: async()=>{
            const out = await map(dynamic, pick.pick([D3D10_MAP.WRITE_DISCARD,
                D3D10_MAP.WRITE_NO_OVERWRITE]));
            const first = pick.below(VERTICES - 8);
            guest.store(/** @type {number} */ (out.pData) + first * STRIDE,
                floatBytes(Array.from({ length: STRIDE / 4 }, ()=>pick.float())));
            dynamic.Unmap(0);
        },
        mapConstants: async()=>{
            const out = await map(constants, D3D10_MAP.WRITE_DISCARD);
            guest.store(/** @type {number} */ (out.pData),
                floatBytes([pick.float(), pick.float(), pick.float(), 1]));
            constants.Unmap(0);
        },
        bind: async()=>{
            context.IASetVertexBuffers(0, [pick.pick([dynamic, fixed])], [STRIDE],
                [STRIDE * pick.below(8)]);
            context.PSSetShader(pick.pick(pixelShaders));
        },
        draw: async()=>draw(context),
        depthOut: async()=>{
            // Of its stencil's format and of none: each read by a program of its own.
            const [format, family] = pick.pick([[DXGI_FORMAT.D24_UNORM_S8_UINT,
                DXGI_FORMAT.R24G8_TYPELESS], [DXGI_FORMAT.D32_FLOAT, DXGI_FORMAT.R32_TYPELESS]]);
            const [depth, back] = [{ Format: format, Usage: D3D10_USAGE.DEFAULT, CPUAccessFlags: 0,
                BindFlags: D3D10_BIND.DEPTH_STENCIL }, { Format: family, BindFlags: 0,
                Usage: D3D10_USAGE.STAGING, CPUAccessFlags: D3D10_CPU_ACCESS.READ }].map(one=>{
                /** @type {{ resource?: any }} */
                const out = {};
                assert.equal(device.CreateTexture2D({ Width: 8, Height: 8, MipLevels: 1,
                    ArraySize: 1, SampleDesc: { Count: 1, Quality: 0 }, MiscFlags: 0, ...one },
                null, out), S_OK);
                return out.resource;
            });
            /** @type {{ view?: any }} */
            const into = {};
            assert.equal(device.CreateDepthStencilView(depth, { Format: format === DXGI_FORMAT
                .D32_FLOAT ? format : DXGI_FORMAT.D24_UNORM_S8_UINT, ViewDimension: 3,
            MipSlice: 0 }, into), S_OK);
            context.ClearDepthStencilView(into.view, 3, pick.float(), pick.below(256));
            // Cleared alone, or drawn into after it.
            if (pick.below(2))
            {
                context.OMSetRenderTargets([], into.view);
                draw(context);
                context.OMSetRenderTargets([view.view], null);
            }
            context.CopyResource(back, depth);
            context.Flush();
            await idle(gpu);
            const found = await map(back, D3D10_MAP.READ);
            answered('depth read', [...guest.load(/** @type {number} */ (found.pData), 256)]);
            back.Unmap(0);
            [into.view, depth, back].forEach(one=>one.release());
        },
        // Let go of and had again through its view: the same texture, seen and copied as before.
        hadAgain: async()=>{
            /** @type {{ resource?: any }} */
            const image = {};
            assert.equal(device.CreateTexture2D({ Width: 4, Height: 4, MipLevels: 1, ArraySize: 1,
                Format: DXGI_FORMAT.R8G8B8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 },
                Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.RENDER_TARGET
                    | D3D10_BIND.SHADER_RESOURCE, CPUAccessFlags: 0, MiscFlags: 0 }, null, image),
            S_OK);
            /** @type {{ view?: any }} */
            const first = {};
            assert.equal(device.CreateShaderResourceView(image.resource, null, first), S_OK);
            image.resource.release();
            context.Flush();
            /** @type {{ resource?: any }} */
            const back = {};
            first.view.GetResource(back);
            /** @type {{ view?: any }} */
            const into = {};
            assert.equal(device.CreateRenderTargetView(back.resource, null, into), S_OK);
            first.view.release();
            context.ClearRenderTargetView(into.view, [pick.float(), 0, 0, 1]);
            context.OMSetRenderTargets([into.view], null);
            draw(context);
            context.UpdateSubresource(back.resource, 0, null, Uint8Array.from({ length: 64 },
                ()=>pick.below(256)), 16, 0);
            draw(context);
            context.OMSetRenderTargets([view.view], null);
            [back.resource, into.view].forEach(one=>one.release());
        },
        geometry: async()=>{
            // Written in the order of the calls, as what a map may overwrite is not.
            context.IASetVertexBuffers(0, [fixed], [STRIDE], [0]);
            await poll(streamedDraws(device, context, ()=>draw(context), 40));
            context.IASetVertexBuffers(0, [dynamic], [STRIDE], [0]);
        },
        // What a program lets go of as it is bound yet, or seen through a view.
        brief: async()=>{
            const stream = buffer({ ByteWidth: BUFFER_BYTES, Usage: D3D10_USAGE.DEFAULT,
                BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: 0 },
            { pSysMem: floatBytes(Array.from({ length: BUFFER_BYTES / 4 }, ()=>pick.float())),
                SysMemPitch: 0, SysMemSlicePitch: 0 });
            context.IASetVertexBuffers(0, [stream], [STRIDE], [0]);
            /** @type {{ state?: any }} */
            const raster = {};
            assert.equal(device.CreateRasterizerState({ FillMode: 3, CullMode: 1 + pick.below(3),
                FrontCounterClockwise: false, DepthBias: pick.below(9), DepthBiasClamp: 0,
                SlopeScaledDepthBias: 0, DepthClipEnable: true, ScissorEnable: false,
                MultisampleEnable: false, AntialiasedLineEnable: false }, raster), S_OK);
            context.RSSetState(raster.state);
            /** @type {{ resource?: any }} */
            const image = {};
            assert.equal(device.CreateTexture2D({ Width: 8, Height: 8, MipLevels: 1, ArraySize: 1,
                Format: DXGI_FORMAT.R8G8B8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 },
                Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.RENDER_TARGET,
                CPUAccessFlags: 0, MiscFlags: 0 }, null, image), S_OK);
            /** @type {{ view?: any }} */
            const into = {};
            assert.equal(device.CreateRenderTargetView(image.resource, null, into), S_OK);
            context.OMSetRenderTargets([into.view], null);
            [stream, raster.state, image.resource].forEach(one=>one.release());
            draw(context);
            into.view.release();
            draw(context);
            context.RSSetState(null);
            context.OMSetRenderTargets([view.view], null);
            draw(context);
            context.IASetVertexBuffers(0, [dynamic], [STRIDE], [0]);
        },
        clear: async()=>context.ClearRenderTargetView(view.view,
            [pick.float(), pick.float(), pick.float(), 1]),
        // A frame's draws recorded on a deferred context and played on the
        // immediate one, its own pipeline kept or cleared after.
        commandList: async()=>{
            setUp(deferred);
            deferred.PSSetShader(pick.pick(pixelShaders));
            draw(deferred);
            draw(deferred);
            /** @type {{ list?: any }} */
            const list = {};
            answered('Finish', deferred.FinishCommandList(false, list));
            const restore = pick.below(2) === 1;
            context.ExecuteCommandList(list.list, restore);
            list.list.release();
            /** @type {{ shader?: any }} */
            const bound = {};
            context.PSGetShader(bound);
            answered('after', [restore, bound.shader === null]);
            bound.shader?.release();
            if (!restore)
            {
                setUp(context);
            }
        },
        readBack: async()=>{
            context.CopyResource(staging, fixed);
            const out = await map(staging, D3D10_MAP.READ);
            answered('read', [...guest.load(/** @type {number} */ (out.pData), 64)]);
            staging.Unmap(0);
        },
        present: async()=>{
            answered('Present', await swapChain.Present(0, 0));
        },
    };
    const names = /** @type {(keyof typeof actions)[]} */ (Object.keys(actions));
    for (let step = 0; step < steps; step++)
    {
        await actions[pick.pick(names)]();
    }
    await swapChain.Present(0, 0);
    await idle(gpu);
    return { answers, reads, drawn: clearsAsSeen()(drawn()), divergences,
        level: made.featureLevel };
}

for (const [bits, seed] of WIDTHS.flatMap(width=>[1, 2, 3, 4].map(
    one=>/** @type {const} */ ([width, one]))))
{
    test(`Direct3D 11 at ${bits} bits recorded and played elsewhere gives the GPU what drawing`
        + ` itself does, its command lists too, seed ${seed}`, async()=>{
        const own = await run(seed, 140, false, bits);
        const played = await run(seed, 140, true, bits);
        const inRust = await run(seed, 140, true, bits, rustShaders);
        assert.equal(own.level, D3D_FEATURE_LEVEL.LEVEL_11_0);
        assert.ok(own.reads.length > 0, 'the GPU drew something');
        assert.ok(own.answers.some(line=>line.startsWith('Finish')), 'a command list was played');
        assert.ok(own.answers.filter(line=>/^GetData \[0,(?!0,0)/.test(line)).length > 5,
            'queries were counted');
        assert.deepEqual(played.answers, own.answers, 'every answer');
        assert.deepEqual(played.reads, own.reads, 'what every draw read');
        assert.deepEqual(played.divergences, own.divergences);
        assert.deepEqual(inRust, own, 'its shaders in Rust');
        const byCore = await run(seed, 140, true, bits, undefined, rustLive);
        assert.deepEqual(byCore.answers, own.answers, 'every answer, drawn by the core');
        byCore.drawn.forEach((/** @type {any} */ one, /** @type {number} */ at)=>
            assert.deepEqual(one, own.drawn[at], `${at}: what every draw the core made read`));
        assert.equal(byCore.drawn.length, own.drawn.length);
        // What the core has not is counted beside the JavaScript, which draws as it did.
        const counted = await run(seed, 140, true, bits, undefined, rustCensus);
        assert.deepEqual(counted, own);
        assert.deepEqual(byCore.divergences, own.divergences);
    });
}
