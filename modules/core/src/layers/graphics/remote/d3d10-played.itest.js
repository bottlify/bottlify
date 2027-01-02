/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A gate for Direct3D 10 drawn elsewhere: a program's calls on a recorded
 * root, played on a twin with a GPU behind it (`remote/d3d10.js`), give the
 * GPU what the same calls give it on a root that draws itself.
 *
 * Each program is drawn from a seed out of what a frame is made of: a
 * dynamic vertex buffer mapped with DISCARD and NO_OVERWRITE and written
 * through the address the map hands out, a constant buffer mapped each draw,
 * an update of a default buffer, a buffer read back through a staging copy, a
 * clear, a viewport, the bindings switched between, an occlusion query, and
 * presents. It runs twice, each on a guest memory of its own: once on a root
 * that draws, once recorded and played at once on a second root of the same
 * build. What is compared is every call's answer, the bytes the program read
 * back, and what every draw the GPU is given reads (`gpuReads`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { createDirect3D10 } from '../d3d10/root.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_DRIVER_TYPE, D3D10_MAP, D3D10_PRIMITIVE_TOPOLOGY,
    D3D10_QUERY, D3D10_SDK_VERSION, D3D10_USAGE, DXGI_FORMAT, IID, S_OK,
} from '../d3d10/constants.js';
import { defaultSwapChainDesc } from '../d3d10/dxgi.js';
import { colouredPixelShader, colouredVertexShader } from '../d3d10/shader-fixtures.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { gpuReads, idle } from '../seam/frames-contract.itest.js';
import { clearsAsSeen, watchDraws } from '../d3d10-core/drawn.fixture.js';
import { rustCensus, rustLive, rustShaders } from '../d3d10-core/rust-shaders.fixture.js';
import { GuestSpan } from '../internal/guest-span.js';
import { COMMAND_RING_BYTES } from '../seam/block.js';
import { playedAtOnce } from './direct3d.js';
import { playedDirect3D10, recordedDirect3D10 } from './d3d10.js';
import {
    constantPixelShader, guestMemory, random, streamedDraws, WIDTHS,
} from './played-fixtures.js';

test('a refused allocation leaves the next address for the same request on both devices', async()=>{
    const guest = await guestMemory();
    /** @type {number[]} */
    const seen = [];
    /** @param {import('../d3d10/device.js').DeviceOptions} options */
    const factory = options=>({
        Make(){
            seen.push(options.guest?.allocate(8) ?? -1, options.guest?.allocate(16) ?? -1);
        },
    });
    const played = playedDirect3D10(factory, { ...deviceRooms(), borrower: guest.shared.borrower,
        writeBack: guest.shared.raw.setBytes });
    const root = recordedDirect3D10(factory, { ...deviceRooms(), guest: { ...guest.storage,
        allocate: size=>size === 8 ? 0 : 0x10000 }, holdPages: guest.shared.holdPages },
    playedAtOnce(played, guest.shared));
    root.Make();
    assert.deepEqual(seen, [0, 0x10000, 0, 0x10000]);
});

test('a ring\'s run is played from a copy, a whole ring\'s too, where an update as long is read in'
    + ' place', async()=>{
    // The ring is cleared as soon as the run was sent, and the played side may read it after: a run
    // of exactly the ring's 64 KB was lent, found cleared, and ended the drawing.
    const guest = await guestMemory();
    const at = guest.storage.allocate(COMMAND_RING_BYTES);
    const { setBytes } = guest.shared.raw;
    /** @type {string[]} */
    const read = [];
    /** @param {import('../d3d10/device.js').DeviceOptions} options */
    const factory = options=>{
        /** @param {string} name @returns {(bytes: import('../internal/guest-span.js').ByteSource,
         *     objects?: any[], from?: number, to?: number) => number} */
        const take = name=>(bytes, _, from = 0, to = bytes.byteLength)=>{
            if (options.side === 'played')
            {
                setBytes(at, new Uint8Array(16));
                read.push(`${name} ${to - from} ${bytes instanceof GuestSpan
                    ? bytes.guest.u8(bytes.address + from) : bytes[from]}`);
            }
            return 0;
        };
        return { commands: take('run'), Update: take('update') };
    };
    const played = playedDirect3D10(factory, { ...deviceRooms(), borrower: guest.shared.borrower,
        writeBack: setBytes });
    const root = recordedDirect3D10(factory, { ...deviceRooms(), guest: guest.storage,
        holdPages: guest.shared.holdPages }, playedAtOnce(played, guest.shared));
    for (const bytes of [COMMAND_RING_BYTES - 4, COMMAND_RING_BYTES])
    {
        setBytes(at, new Uint8Array(16).fill(7));
        root.commands(new GuestSpan(guest.storage.memory, at, bytes), []);
    }
    setBytes(at, new Uint8Array(16).fill(7));
    root.Update(new GuestSpan(guest.storage.memory, at, COMMAND_RING_BYTES));
    assert.deepEqual(read, [`run ${COMMAND_RING_BYTES - 4} 7`, `run ${COMMAND_RING_BYTES} 7`,
        `update ${COMMAND_RING_BYTES} 0`]);
});

test('a block a call reads and lets go of is read before the heap has it, whatever records it',
    async()=>{
        const guest = await guestMemory();
        const { memory } = guest.storage;
        /** @type {string[]} */
        const seen = [];
        let at = 0;
        // What a ring's run does that draws from a buffer and unbinds it, its last holder.
        /** @param {import('../d3d10/device.js').DeviceOptions} options */
        const factory = options=>({
            Make(){
                at = options.guest?.allocate(64) ?? 0;
            },
            Draw(){
                seen.push((options.guest?.memory.u32(at) ?? 0).toString(16));
                options.guest?.free?.(at);
            },
        });
        const root = recordedDirect3D10(factory, { ...deviceRooms(), guest: { ...guest.storage,
            free: address=>{
                seen.push('freed');
                memory.set32(address, 0xdddddddd);
            } }, holdPages: guest.shared.holdPages },
        playedAtOnce(playedDirect3D10(factory, { ...deviceRooms(),
            borrower: guest.shared.borrower, writeBack: guest.shared.raw.setBytes }),
        guest.shared));
        root.Make();
        memory.set32(at, 0x7070707);
        root.Draw();
        root.Make();
        assert.deepEqual(seen, ['7070707', '7070707', 'freed']);
    });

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
    const gpu = createFakeDevice();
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
    /** @type {{ device?: any }} */
    const deviceOut = {};
    /** @type {{ swapChain?: any }} */
    const chainOut = {};
    // On an odd seed the device is made on an adapter the program enumerated.
    /** @type {{ object?: any }} */
    const factory = {};
    /** @type {{ adapter?: any }} */
    const adapter = {};
    if (seed % 2 === 1)
    {
        assert.equal(root.CreateDXGIFactory(IID.IDXGIFactory, factory), S_OK);
        assert.equal(factory.object.EnumAdapters(0, adapter), S_OK);
    }
    assert.equal(root.CreateDeviceAndSwapChain(adapter.adapter ?? null,
        D3D10_DRIVER_TYPE.HARDWARE, null, 0, D3D10_SDK_VERSION, desc, chainOut, deviceOut), S_OK);
    const device = deviceOut.device;
    const swapChain = chainOut.swapChain;
    /** @type {{ buffer?: any }} */
    const held = {};
    assert.equal(swapChain.GetBuffer(0, '{9B7E4C04-342C-4106-A19F-4F2704F689F0}', held), S_OK);
    /** @type {{ view?: any }} */
    const view = {};
    assert.equal(device.CreateRenderTargetView(held.buffer, null, view), S_OK);

    /** @param {any} bufferDesc @param {any} [data] */
    const buffer = (bufferDesc, data = null)=>{
        /** @type {{ resource?: any }} */
        const made = {};
        assert.equal(device.CreateBuffer({ MiscFlags: 0, ...bufferDesc }, data, made), S_OK);
        return made.resource;
    };
    const dynamic = buffer({ ByteWidth: BUFFER_BYTES, Usage: D3D10_USAGE.DYNAMIC,
        BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: D3D10_CPU_ACCESS.WRITE });
    const initial = floatBytes(Array.from({ length: BUFFER_BYTES / 4 }, ()=>pick.float()));
    const fixed = buffer({ ByteWidth: BUFFER_BYTES, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: 0 },
    { pSysMem: initial, SysMemPitch: 0, SysMemSlicePitch: 0 });
    const constants = buffer({ ByteWidth: 16, Usage: D3D10_USAGE.DYNAMIC,
        BindFlags: D3D10_BIND.CONSTANT_BUFFER, CPUAccessFlags: D3D10_CPU_ACCESS.WRITE });
    const staging = buffer({ ByteWidth: BUFFER_BYTES, Usage: D3D10_USAGE.STAGING, BindFlags: 0,
        CPUAccessFlags: D3D10_CPU_ACCESS.READ });
    /** @param {any} fields @param {any} data */
    const texture = (fields, data)=>{
        /** @type {{ resource?: any }} */
        const made = {};
        assert.equal(device.CreateTexture2D({ Width: 4, Height: 4, MipLevels: 1, ArraySize: 1,
            Format: DXGI_FORMAT.R8G8B8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 }, MiscFlags: 0,
            ...fields }, data, made), S_OK);
        return made.resource;
    };
    const target = texture({ Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.RENDER_TARGET,
        CPUAccessFlags: 0 }, [{ pSysMem: Uint8Array.from({ length: 64 }, (_, at)=>at + 1),
        SysMemPitch: 16 }]);
    /** @type {{ view?: any }} */
    const targetView = {};
    assert.equal(device.CreateRenderTargetView(target, null, targetView), S_OK);
    const late = texture({ Usage: D3D10_USAGE.STAGING, BindFlags: 0,
        CPUAccessFlags: D3D10_CPU_ACCESS.READ }, null);
    /** @param {(bytecode: Uint8Array, out: any) => number} make @param {Uint8Array} code */
    const shader = (make, code)=>{
        /** @type {{ shader?: any }} */
        const out = {};
        assert.equal(make.call(device, code, out), S_OK);
        return out.shader;
    };
    const vs = shader(device.CreateVertexShader, colouredVertexShader());
    const pixelShaders = [shader(device.CreatePixelShader, colouredPixelShader()),
        shader(device.CreatePixelShader, constantPixelShader())];
    /** @type {{ layout?: any }} */
    const layout = {};
    assert.equal(device.CreateInputLayout([
        { SemanticName: 'POSITION', SemanticIndex: 0, Format: DXGI_FORMAT.R32G32B32A32_FLOAT,
            InputSlot: 0, AlignedByteOffset: 0, InputSlotClass: 0, InstanceDataStepRate: 0 },
        { SemanticName: 'COLOR', SemanticIndex: 0, Format: DXGI_FORMAT.R32G32B32A32_FLOAT,
            InputSlot: 0, AlignedByteOffset: 16, InputSlotClass: 0, InstanceDataStepRate: 0 },
    ], colouredVertexShader(), layout), S_OK);
    /** @type {{ query?: any }} */
    const query = {};
    assert.equal(device.CreateQuery({ Query: D3D10_QUERY.OCCLUSION, MiscFlags: 0 }, query), S_OK);

    device.IASetInputLayout(layout.layout);
    device.VSSetShader(vs);
    device.PSSetShader(pixelShaders[0]);
    device.PSSetConstantBuffers(0, [constants]);
    device.OMSetRenderTargets([view.view], null);
    device.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0,
        MaxDepth: 1 }]);
    device.IASetPrimitiveTopology(D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST);
    device.IASetVertexBuffers(0, [dynamic], [STRIDE], [0]);

    /** @param {any} resource @param {number} type @returns {Promise<{ pData?: number }>} */
    const map = async(resource, type)=>{
        /** @type {{ pData?: number, rowPitch?: number, bytes?: number }} */
        const out = {};
        const hr = await resource.Map(0, type, 0, out);
        answered('Map', [hr, out.pData, out.rowPitch, out.bytes]);
        assert.equal(hr, S_OK);
        return out;
    };
    /** The vertices drawn since the dynamic buffer was last written anew. @type {number[][]} */
    let reading = [];
    const draw = ()=>{
        const count = 3 * (1 + pick.below(4));
        const first = pick.below(VERTICES - count);
        reading.push([first, first + count]);
        device.Draw(count, first);
    };
    /** A query's answer once it is known. @param {any} of @param {number} size */
    const poll = async(of, size)=>{
        /** @type {{ data?: Uint8Array | null }} */
        const counted = {};
        let hr;
        for (let tries = 0; tries < 64; tries++)
        {
            hr = await of.GetData(true, size, 0, counted);
            if (hr === S_OK)
            {
                break;
            }
            await idle(gpu);
        }
        answered('GetData', [hr, ...counted.data ?? []]);
    };
    const actions = {
        mapDynamic: async()=>{
            const first = pick.below(VERTICES - 8);
            const count = 1 + pick.below(8);
            // What a draw may be reading yet is overwritten by none that says it does not.
            const anew = pick.below(2) === 0
                || reading.some(([from, to])=>first < to && from < first + count);
            reading = anew ? [] : reading;
            const out = await map(dynamic, anew ? D3D10_MAP.WRITE_DISCARD
                : D3D10_MAP.WRITE_NO_OVERWRITE);
            guest.store(/** @type {number} */ (out.pData) + first * STRIDE,
                floatBytes(Array.from({ length: count * STRIDE / 4 }, ()=>pick.float())));
            dynamic.Unmap(0);
        },
        mapConstants: async()=>{
            const out = await map(constants, D3D10_MAP.WRITE_DISCARD);
            guest.store(/** @type {number} */ (out.pData),
                floatBytes([pick.float(), pick.float(), pick.float(), 1]));
            constants.Unmap(0);
        },
        update: async()=>{
            const first = pick.below(VERTICES - 4);
            const count = 1 + pick.below(4);
            device.UpdateSubresource(fixed, 0, { left: first * STRIDE,
                right: (first + count) * STRIDE, top: 0, bottom: 1, front: 0, back: 1 },
            floatBytes(Array.from({ length: count * STRIDE / 4 }, ()=>pick.float())), 0, 0);
        },
        bind: async()=>{
            device.IASetVertexBuffers(0, [pick.pick([dynamic, fixed])], [STRIDE],
                [STRIDE * pick.below(8)]);
            device.PSSetShader(pick.pick(pixelShaders));
            device.IASetPrimitiveTopology(pick.pick([D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST,
                D3D10_PRIMITIVE_TOPOLOGY.TRIANGLESTRIP]));
        },
        viewport: async()=>{
            const x = pick.below(4);
            const y = pick.below(4);
            device.RSSetViewports([{ TopLeftX: x, TopLeftY: y, Width: 8 - x, Height: 8 - y,
                MinDepth: 0, MaxDepth: 1 }]);
        },
        draw: async()=>draw(),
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
            device.ClearDepthStencilView(into.view, 3, pick.float(), pick.below(256));
            // Cleared alone, or drawn into after it.
            if (pick.below(2))
            {
                device.OMSetRenderTargets([], into.view);
                draw();
                device.OMSetRenderTargets([view.view], null);
            }
            device.CopyResource(back, depth);
            device.Flush();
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
            device.Flush();
            /** @type {{ resource?: any }} */
            const again = {};
            first.view.GetResource(again);
            /** @type {{ view?: any }} */
            const into = {};
            assert.equal(device.CreateRenderTargetView(again.resource, null, into), S_OK);
            first.view.release();
            device.ClearRenderTargetView(into.view, [pick.float(), 0, 0, 1]);
            device.OMSetRenderTargets([into.view], null);
            draw();
            device.CopyResource(again.resource, target);
            draw();
            device.OMSetRenderTargets([view.view], null);
            [again.resource, into.view].forEach(one=>one.release());
        },
        // What a program lets go of as it is bound yet, or seen through a view.
        brief: async()=>{
            const made = buffer({ ByteWidth: BUFFER_BYTES, Usage: D3D10_USAGE.DEFAULT,
                BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: 0 },
            { pSysMem: floatBytes(Array.from({ length: BUFFER_BYTES / 4 }, ()=>pick.float())),
                SysMemPitch: 0, SysMemSlicePitch: 0 });
            device.IASetVertexBuffers(0, [made], [STRIDE], [0]);
            /** @type {{ state?: any }} */
            const raster = {};
            assert.equal(device.CreateRasterizerState({ FillMode: 3, CullMode: 1 + pick.below(3),
                FrontCounterClockwise: false, DepthBias: pick.below(9), DepthBiasClamp: 0,
                SlopeScaledDepthBias: 0, DepthClipEnable: true, ScissorEnable: false,
                MultisampleEnable: false, AntialiasedLineEnable: false }, raster), S_OK);
            device.RSSetState(raster.state);
            /** @type {{ resource?: any }} */
            const image = {};
            assert.equal(device.CreateTexture2D({ Width: 8, Height: 8, MipLevels: 1, ArraySize: 1,
                Format: DXGI_FORMAT.R8G8B8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 },
                Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.RENDER_TARGET,
                CPUAccessFlags: 0, MiscFlags: 0 }, null, image), S_OK);
            /** @type {{ view?: any }} */
            const into = {};
            assert.equal(device.CreateRenderTargetView(image.resource, null, into), S_OK);
            device.OMSetRenderTargets([into.view], null);
            [made, raster.state, image.resource].forEach(one=>one.release());
            draw();
            into.view.release();
            draw();
            device.RSSetState(null);
            device.OMSetRenderTargets([view.view], null);
            draw();
            device.IASetVertexBuffers(0, [dynamic], [STRIDE], [0]);
        },
        clear: async()=>device.ClearRenderTargetView(view.view,
            [pick.float(), pick.float(), pick.float(), 1]),
        readBack: async()=>{
            device.CopyResource(staging, fixed);
            const out = await map(staging, D3D10_MAP.READ);
            answered('read', [...guest.load(/** @type {number} */ (out.pData), 64)]);
            staging.Unmap(0);
        },
        // Copied in one frame and mapped after it, as a program that will not wait reads back.
        copyOut: async()=>{
            device.UpdateSubresource(fixed, 0, { left: 0, right: 16, top: 0, bottom: 1, front: 0,
                back: 1 }, floatBytes([pick.float(), pick.float(), 0, 1]), 0, 0);
            device.ClearRenderTargetView(targetView.view, [pick.below(2), pick.below(2), 1, 1]);
            device.CopyResource(late, target);
            device.CopyResource(staging, fixed);
            device.Flush();
            await idle(gpu);
            for (const [resource, length] of [[late, 64], [staging, 64]])
            {
                const out = await map(resource, D3D10_MAP.READ);
                answered('read later', [...guest.load(
                    /** @type {number} */ (out.pData), length)]);
                resource.Unmap(0);
            }
        },
        geometry: async()=>{
            // Written in the order of the calls, as what a map may overwrite is not.
            device.IASetVertexBuffers(0, [fixed], [STRIDE], [0]);
            await poll(streamedDraws(device, device, draw, 32), 16);
            device.IASetVertexBuffers(0, [dynamic], [STRIDE], [0]);
        },
        occlusion: async()=>{
            query.query.Begin();
            draw();
            query.query.End();
            await poll(query.query, 8);
        },
        present: async()=>{
            answered('Present', await swapChain.Present(0, 0));
        },
    };
    const names = /** @type {(keyof typeof actions)[]} */ (Object.keys(actions));
    for (let step = 0; step < steps; step++)
    {
        const name = pick.pick(names);
        await actions[name]();
    }
    await swapChain.Present(0, 0);
    await idle(gpu);
    return { answers, reads, drawn: clearsAsSeen()(drawn()), divergences };
}

for (const [bits, seed] of WIDTHS.flatMap(width=>[1, 2, 3, 4, 5].map(
    one=>/** @type {const} */ ([width, one]))))
{
    test(`Direct3D 10 at ${bits} bits recorded and played elsewhere gives the GPU what drawing`
        + ` itself does, seed ${seed}`, async()=>{
        const own = await run(seed, 160, false, bits);
        const played = await run(seed, 160, true, bits);
        const inRust = await run(seed, 160, true, bits, rustShaders);
        assert.ok(own.reads.length > 0, 'the GPU drew something');
        assert.deepEqual(played.answers, own.answers, 'every answer');
        assert.deepEqual(played.reads, own.reads, 'what every draw read');
        assert.deepEqual(played.divergences, own.divergences);
        assert.deepEqual(inRust, own, 'its shaders in Rust');
        const byCore = await run(seed, 160, true, bits, undefined, rustLive);
        assert.deepEqual(byCore.answers, own.answers, 'every answer, drawn by the core');
        byCore.drawn.forEach((/** @type {any} */ one, /** @type {number} */ at)=>
            assert.deepEqual(one, own.drawn[at], `${at}: what every draw the core made read`));
        assert.equal(byCore.drawn.length, own.drawn.length);
        // What the core has not is counted beside the JavaScript, which draws as it did.
        const counted = await run(seed, 160, true, bits, undefined, rustCensus);
        assert.deepEqual(counted, own);
        assert.deepEqual(byCore.divergences, own.divergences);
    });
}
