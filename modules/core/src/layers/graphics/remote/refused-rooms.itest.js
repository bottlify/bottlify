/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a room of the run's cache refused in the middle of a frame, where the graphics
 * worker draws: a program of a few frames is run once to count its asks for room, then once for
 * each of them with that one refused: until the reserve the worker holds is given up for it, when
 * every frame is drawn as if nothing had been refused; and for good, when the device goes on, says
 * what it lost, and is over it by its last frame. Frames are compared by what the GPU read.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3DFMT_INDEX, D3DLOCK, D3DPT, D3DRS } from '../d3d8/constants.js';
import { RESERVE_BYTES } from '../../cache/scratch.js';
import { devicesRun } from '../../cache/testing.fixture.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { createRenderer } from '../d3d8/render.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } from '../d3d9/constants.js';
import { createDirect3D9 } from '../d3d9/device.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP, D3D10_PRIMITIVE_TOPOLOGY, D3D10_SDK_VERSION,
    D3D10_USAGE, DXGI_FORMAT, IID, S_OK,
} from '../d3d10/constants.js';
import { defaultSwapChainDesc } from '../d3d10/dxgi.js';
import { createDirect3D10 } from '../d3d10/root.js';
import { colouredVertexShader } from '../d3d10/shader-fixtures.js';
import { gpuReads } from '../seam/frames-contract.itest.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { createReceiver, createSender } from './channel.js';
import { playedDirect3D10, recordedDirect3D10 } from './d3d10.js';
import { playedAtOnce, playedDirect3D, recordedDirect3D } from './direct3d.js';
import { glTraffic } from './gl-traffic.fixture.js';
import { sharedGuest } from './lending.fixture.js';
import { constantPixelShader, guestMemory } from './played-fixtures.js';
import { refusingRooms } from './refused-rooms.fixture.js';
import { placeRings } from './ring.js';
import { createValuesInScript } from '../d3d9/values-in-script.fixture.js';
import { drawnInJavaScript } from '../device-rooms.fixture.js';

const FRAMES = 6;
const STRIDE = 24;

/**
 * What a run came to: the rooms asked for and their bytes, how many of them before its first frame
 * for what every frame draws with (`load`), what each frame's draws read, the losses said, and what
 * the GPU found wrong.
 *
 * @typedef {{ asked: string[], sizes: number[], load: number, frames: string[], lost: string[],
 *     errors: any[] }} Ran
 */

/** What a device tells its losses to. @param {string[]} lost */
function losses(lost){
    /** @param {string} _api @param {string} detail @param {string} [severity] */
    return (_api, detail, severity)=>{
        assert.equal(severity, 'loss', detail);
        lost.push(detail);
    };
}

/** @param {number} version @param {number} refuse @param {boolean} reserved @returns {Promise<Ran>} */
async function direct3D(version, refuse, reserved){
    const factory = version === 8 ? createDirect3D8 : createDirect3D9;
    const shared = await sharedGuest({ ramBytes: 8 << 20 });
    const gpu = createFakeDevice();
    const reads = gpuReads(gpu);
    const rooms = await refusingRooms(refuse, reserved);
    /** @type {string[]} */
    const lost = [];
    let heap = 0x10000;
    const services = { ...rooms.services, guest: shared.guest, watchWrites: shared.watchWrites,
        direct3dRenderer: createRenderer,
        direct3dValues: createValuesInScript,
        backend: createBackend({ scratches: rooms.backendScratches, device: gpu.device,
            queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }),
        divergence: losses(lost),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        allocate: (/** @type {number} */ bytes)=>{
            const at = heap;
            heap += (bytes + 0xfff) & ~0xfff;
            return at;
        } };
    const rings = placeRings(shared.run);
    const receiver = createReceiver({ rings, run: shared.run, played: playedDirect3D(factory,
        { ...services, borrower: shared.borrower, writeBack: shared.raw.setBytes }) });
    const sender = createSender({ rings, run: shared.run, lending: shared.lent,
        whileFull: ()=>receiver.take() });
    const own = await refusingRooms(0);
    const root = recordedDirect3D(factory, { ...services, ...own.services,
        holdPages: shared.holdPages }, sender);
    const take = ()=>{
        sender.flush();
        receiver.take();
    };
    const ok = (/** @type {number} */ hr)=>assert.equal(hr, D3D_OK);
    /** @type {any} */
    const made = {};
    /** @type {any} */
    const out = {};
    /** @param {number} at @param {number} bytes @param {number} value */
    const fill = (at, bytes, value)=>{
        shared.writing(at, bytes);
        shared.ram.fill(value, at, at + bytes);
    };
    /** @type {string[]} */
    const frames = [];
    try
    {
        ok(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 64, backBufferHeight: 64, backBufferFormat: D3DFMT.X8R8G8B8 }, made));
        const { device } = made;
        /** A buffer written whole. @param {number} usage @param {number} bytes @param {number} value */
        const buffer = (usage, bytes, value)=>{
            ok(device.CreateVertexBuffer(bytes, usage, 0, D3DPOOL.DEFAULT, made));
            const one = made.buffer;
            ok(one.Lock(0, 0, out, usage === 0 ? 0 : D3DLOCK.DISCARD));
            fill(out.pBits, bytes, value);
            ok(one.Unlock());
            return one;
        };
        const still = buffer(0, 90 * STRIDE, 1);
        /** Counted while rooms are refused: a query left open has the GPU refuse the frame. */
        const query = version === 9 ? (ok(device.CreateQuery(9, made)), made.query) : null;
        for (let frame = 0; frame < FRAMES; frame++)
        {
            const from = reads.length;
            ok(device.Clear(0, null, 1, 0xff000000 + frame, 1, 0));
            ok(device.BeginScene());
            const fvf = FVF.XYZ | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT);
            ok(version === 8 ? device.SetVertexShader(fvf) : device.SetFVF(fvf));
            ok(device.SetRenderState(D3DRS.LIGHTING, 0));
            // A buffer and a texture new each frame, so that each frame asks for room.
            const fresh = buffer(D3DUSAGE.DYNAMIC, (90 + frame * 40) * STRIDE, 10 + frame);
            ok(device.CreateTexture(16 << (frame % 4), 16, 1, 0, D3DFMT.R5G6B5, D3DPOOL.MANAGED,
                made));
            const { texture } = made;
            ok(texture.LockRect(0, out, null, 0));
            fill(out.pBits, 16 * out.Pitch, 30 + frame);
            ok(texture.UnlockRect(0));
            query?.Issue(2);
            for (const [vertices, sampled] of [[still, null], [fresh, texture], [still, texture],
                [fresh, null]])
            {
                ok(device.SetTexture(0, sampled));
                ok(version === 8 ? device.SetStreamSource(0, vertices, STRIDE)
                    : device.SetStreamSource(0, vertices, 0, STRIDE));
                ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 30));
            }
            // By index, out of a buffer new each frame too.
            ok(device.CreateIndexBuffer(60 + frame * 512, D3DUSAGE.DYNAMIC, D3DFMT_INDEX.INDEX16,
                D3DPOOL.DEFAULT, made));
            const indices = made.buffer;
            ok(indices.Lock(0, 0, out, D3DLOCK.DISCARD));
            fill(out.pBits, 60 + frame * 512, 0);
            ok(indices.Unlock());
            ok(version === 8 ? device.SetIndices(indices, 0) : device.SetIndices(indices));
            ok(version === 8 ? device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 1, 0, 10)
                : device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 0, 1, 0, 10));
            // Out of the program's own memory, through the renderer's rings.
            ok(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 10,
                new Uint8Array(30 * STRIDE).fill(frame), STRIDE));
            query?.Issue(1);
            ok(device.EndScene());
            const shown = device.Present();
            take();
            await shown;
            const idle = device.idle();
            take();
            await idle;
            frames.push(reads.slice(from).join('\n'));
        }
        // What a lost call was lent is given back, or the program's next store there waits.
        assert.equal(sender.lender?.diagnostics().outstanding, 0, 'every lend given back');
    }
    finally
    {
        sender.close();
        receiver.close();
        shared.borrower.close();
    }
    return { asked: rooms.asked, sizes: rooms.sizes, load: 0, frames, lost, errors: gpu.errors };
}

/** @param {boolean} eleven @param {number} refuse @param {boolean} reserved @returns {Promise<Ran>} */
async function direct3D10(eleven, refuse, reserved){
    const gpu = createFakeDevice();
    const reads = gpuReads(gpu);
    const rooms = await refusingRooms(refuse, reserved);
    const own = await refusingRooms(0);
    const guest = await guestMemory();
    /** @type {string[]} */
    const lost = [];
    const root = recordedDirect3D10(createDirect3D10, { ...own.services, guest: guest.storage,
        run: devicesRun, holdPages: guest.shared.holdPages },
    playedAtOnce(playedDirect3D10(createDirect3D10, { ...rooms.services,
        ...drawnInJavaScript,
        backend: createBackend({ scratches: rooms.backendScratches, device: gpu.device,
            queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence: losses(lost), borrower: guest.shared.borrower,
        writeBack: guest.shared.raw.setBytes }), guest.shared));
    const desc = defaultSwapChainDesc();
    desc.bufferDesc.width = desc.bufferDesc.height = 8;
    desc.outputWindow = 0x1234;
    /** @type {any} */
    const made = { wantDevice: true, wantContext: true, wantSwapChain: true };
    /** Direct3D 10's chain comes apart from its device. @type {any} */
    const chain = eleven ? made : {};
    assert.equal(eleven ? root.CreateDeviceAndSwapChain11(null, 1, null, 0, null, desc, made)
        : root.CreateDeviceAndSwapChain(null, 0, null, 0, D3D10_SDK_VERSION, desc, chain, made),
    S_OK);
    const { device } = made;
    const { swapChain } = chain;
    const context = made.context ?? device;
    /** @param {any} on @param {string} method @param {string} what @param {any[]} args */
    const got = (on, method, what, ...args)=>{
        /** @type {any} */
        const out = {};
        assert.equal(on[method](...args, out), S_OK, method);
        return out[what];
    };
    const back = got(swapChain, 'GetBuffer', 'buffer', 0,
        eleven ? IID.ID3D11Texture2D : IID.ID3D10Texture2D);
    const target = got(device, 'CreateRenderTargetView', 'view', back, null);
    const vertexShader = got(device, 'CreateVertexShader', 'shader', colouredVertexShader());
    const pixelShader = got(device, 'CreatePixelShader', 'shader', constantPixelShader());
    const element = { SemanticIndex: 0, Format: DXGI_FORMAT.R32G32B32A32_FLOAT, InputSlot: 0,
        InputSlotClass: 0, InstanceDataStepRate: 0 };
    const layout = got(device, 'CreateInputLayout', 'layout', [
        { ...element, SemanticName: 'POSITION', AlignedByteOffset: 0 },
        { ...element, SemanticName: 'COLOR', AlignedByteOffset: 16 }], colouredVertexShader());
    const load = rooms.asked.length;
    /** A dynamic buffer written whole. @param {number} bind @param {number} bytes @param {number} value */
    const dynamic = async(bind, bytes, value)=>{
        const one = got(device, 'CreateBuffer', 'resource', { ByteWidth: bytes, MiscFlags: 0,
            Usage: D3D10_USAGE.DYNAMIC, BindFlags: bind, CPUAccessFlags: D3D10_CPU_ACCESS.WRITE },
        null);
        /** @type {any} */
        const mapped = {};
        // Refused its room where it is drawn, the map itself was answered here.
        assert.equal(await one.Map(0, D3D10_MAP.WRITE_DISCARD, 0, mapped), S_OK);
        guest.store(mapped.pData, new Uint8Array(bytes).fill(value));
        one.Unmap(0);
        return one;
    };
    /** @type {string[]} */
    const frames = [];
    for (let frame = 0; frame < FRAMES; frame++)
    {
        const from = reads.length;
        context.IASetInputLayout(layout);
        context.VSSetShader(vertexShader);
        context.PSSetShader(pixelShader);
        context.OMSetRenderTargets([target], null);
        context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0,
            MaxDepth: 1 }]);
        context.IASetPrimitiveTopology(D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST);
        context.ClearRenderTargetView(target, [0, 0, frame / 8, 1]);
        const vertices = await dynamic(D3D10_BIND.VERTEX_BUFFER, 4096 * (1 + frame % 3), frame);
        context.IASetVertexBuffers(0, [vertices], [32], [0]);
        for (let draw = 0; draw < 3; draw++)
        {
            context.PSSetConstantBuffers(0,
                [await dynamic(D3D10_BIND.CONSTANT_BUFFER, 16, draw)]);
            context.Draw(6, draw * 6);
        }
        swapChain.Present(0, 0);
        await device.idle();
        frames.push(reads.slice(from).join('\n'));
    }
    return { asked: rooms.asked, sizes: rooms.sizes, load, frames, lost, errors: gpu.errors };
}

/** @param {number} refuse @param {boolean} reserved @returns {Promise<Ran>} */
async function openGL(refuse, reserved){
    const rooms = await refusingRooms(refuse, reserved);
    /** @type {string[]} */
    const lost = [];
    const { drawn } = await glTraffic({ textures: 4, frames: FRAMES, stillBytes: 1 << 14,
        texelCache: rooms.services.texelCache, rooms: { scratches: rooms.backendScratches,
            holds: rooms.services.holds, lose: losses(lost).bind(null, 'OpenGL') } });
    // Its images and stores are the load; the frames ask for the backend's alone.
    const load = rooms.asked.findIndex(key=>key.startsWith('backend/'));
    return { asked: rooms.asked, sizes: rooms.sizes, load, frames: drawn, lost, errors: [] };
}

/** @type {[string, (refuse: number, reserved: boolean) => Promise<Ran>][]} */
const PROGRAMS = [
    ['Direct3D 8', (...how)=>direct3D(8, ...how)],
    ['Direct3D 9', (...how)=>direct3D(9, ...how)],
    ['Direct3D 10', (...how)=>direct3D10(false, ...how)],
    ['Direct3D 11', (...how)=>direct3D10(true, ...how)],
    ['OpenGL', openGL],
];
for (const [name, run] of PROGRAMS)
{
    test(`${name}: a room refused in the middle of a frame costs nothing while the reserve is`
        + ' there for it', async()=>{
        const whole = await run(0, true);
        assert.deepEqual([whole.lost, whole.errors], [[], []]);
        assert.ok(whole.asked.length > 4 && whole.frames.every(frame=>frame !== ''),
            `${whole.asked.length} rooms asked`);
        assert.ok(whole.sizes.every(size=>size <= RESERVE_BYTES), `${whole.sizes}`);
        for (let refuse = 1; refuse <= whole.asked.length; refuse++)
        {
            const what = `${name}, ask ${refuse}, ${whole.asked[refuse - 1]}`;
            const ran = await run(refuse, true).catch(e=>assert.fail(`${what}: ${e.stack}`));
            assert.deepEqual([ran.lost, ran.errors], [[], []], what);
            assert.deepEqual(ran.frames, whole.frames, what);
        }
    });

    test(`${name}: a room refused for good at any point of a frame loses no more than it was for:`
        + ' the device goes on, and says the loss', async()=>{
        const whole = await run(0, false);
        for (let refuse = 1; refuse <= whole.asked.length; refuse++)
        {
            const what = `${name}, ask ${refuse}, ${whole.asked[refuse - 1]}`;
            const ran = await run(refuse, false).catch(e=>assert.fail(`${what}: ${e.stack}`));
            assert.equal(ran.asked[refuse - 1], whole.asked[refuse - 1], what);
            // What another way was found for is no loss, and then nothing is missing.
            assert.ok(ran.lost.length > 0 || ran.frames.join() === whole.frames.join(),
                `${what}: a loss is said`);
            assert.deepEqual(ran.errors, [], what);
            assert.equal(ran.frames.length, FRAMES, what);
            // A shader refused as it is made, or OpenGL's image and store, whose bytes were the
            // call's, is missing from every draw after: said, and lived with. Every other
            // refusal is over by the last frame.
            if (refuse > whole.load)
            {
                assert.equal(ran.frames.at(-1), whole.frames.at(-1), `${what}: the last frame`);
            }
        }
    });
}

test('a device that stopped says so in its part of the report, and a call of the program\'s on it'
    + ' throws', async()=>{
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    const rooms = await refusingRooms(0);
    const rings = placeRings(shared.run);
    // A fault of ours, which is no refusal of room: nothing after it can be trusted.
    const receiver = createReceiver({ rings, run: shared.run, played: playedDirect3D(
        (/** @type {any} */ services)=>{
            const root = createDirect3D9(services);
            root.CreateDevice = ()=>{
                throw new TypeError('ours');
            };
            return root;
        }, { ...rooms.services, borrower: shared.borrower, writeBack: shared.raw.setBytes }) });
    const sender = createSender({ rings, run: shared.run, lending: shared.lent,
        whileFull: ()=>receiver.take() });
    let heap = 0x10000;
    const root = recordedDirect3D(createDirect3D9, { ...rooms.services, guest: shared.guest,
        direct3dValues: createValuesInScript,
        watchWrites: shared.watchWrites, holdPages: shared.holdPages,
        allocate: (/** @type {number} */ bytes)=>{
            heap += (bytes + 0xfff) & ~0xfff;
            return heap - bytes;
        } }, sender);
    try
    {
        /** @type {any} */
        const made = {};
        assert.equal(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 64, backBufferHeight: 64, backBufferFormat: D3DFMT.X8R8G8B8 }, made),
        D3D_OK);
        assert.equal(made.device.diagnostics(), null, 'nothing said yet');
        sender.flush();
        receiver.take();
        for (let turn = 0; turn < 5; turn++)
        {
            await new Promise(resolve=>setImmediate(resolve));
        }
        assert.match(made.device.diagnostics().stopped, /ours/);
        assert.throws(()=>made.device.Clear(0, null, 1, 0, 1, 0), /the played device stopped/);
    }
    finally
    {
        sender.close();
        receiver.close();
        shared.borrower.close();
    }
});
