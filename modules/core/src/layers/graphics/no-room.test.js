/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program asks for where the guest's heap has no room: a heap that refuses the n-th
 * allocation, for every n, over a creation of each kind in every API. Each is refused with its
 * API's out-of-memory code, keeps nothing it took, and the same creation succeeds after.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../cache/testing.fixture.js';
import { deviceRooms } from './device-rooms.fixture.js';
import { D3DERR_TOOMANYVERTICES } from './d3d7/constants.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } from './d3d9/constants.js';
import { createDirect3D8 } from './d3d8/device.js';
import { createDirect3D9 } from './d3d9/device.js';
import { createDirect3D7 } from './d3d7/device.js';
import { createDirectDraw } from './ddraw/table.fixture.js';
import {
    DDPF_ALPHAPIXELS, DDPF_RGB, DDSCAPS2_CUBEMAP, DDSCAPS2_CUBEMAP_ALLFACES, DDSCAPS_COMPLEX,
    DDSCAPS_FLIP, DDSCAPS_MIPMAP, DDSCAPS_OFFSCREENPLAIN, DDSCAPS_PRIMARYSURFACE, DDSCAPS_TEXTURE,
    DDSCL_NORMAL, DDSCL_EXCLUSIVE, DDSCL_FULLSCREEN, DDSD_BACKBUFFERCOUNT, DDSD_CAPS, DDSD_HEIGHT,
    DDSD_MIPMAPCOUNT, DDSD_PIXELFORMAT, DDSD_WIDTH,
} from './ddraw/constants.js';
import { playedAtOnce, playedDirect3D, recordedDirect3D } from './remote/direct3d.js';
import { sharedGuest } from './remote/lending.fixture.js';
import { createBackend } from './webgpu/backend.js';
import { createFakeDevice } from './webgpu/internal/checked-device.fixture.js';
import { portOver } from '../memory/pointers.fixture.js';
import { FVF } from './webgpu/internal/vertexformat.js';

/**
 * Address space or the process's memory exhausted; a card out of video memory, which nothing
 * here runs out of, is D3DERR_OUTOFVIDEOMEMORY (Wine's d3d9 test_vidmem_accounting).
 */
const E_OUTOFMEMORY = 0x8007000e;
const D3DERR_DEVICENOTRESET = 0x88760869;
const { A8R8G8B8, D24S8, DXT1 } = D3DFMT;

/** A heap that refuses the allocation `refuse` counts down to, and what it has handed out. */
function smallHeap(){
    let next = 0x100000;
    /** @type {Map<number, number>} */
    const live = new Map();
    const heap = {
        live,
        /** Which allocation from now is refused, 1 the next; 0 for none. */
        refuse: 0,
        asked: 0,
        /** @param {number} bytes */
        allocate(bytes){
            heap.asked++;
            assert.ok(Number.isSafeInteger(bytes) && bytes > 0, `${bytes} bytes asked for`);
            if (heap.refuse > 0 && --heap.refuse === 0 || bytes > 2 ** 31)
            {
                return 0;
            }
            const at = next;
            next += (bytes + 0xff) & ~0xff;
            live.set(at, bytes);
            return at;
        },
        /** @param {number} address */
        free(address){
            assert.ok(live.delete(address), `0x${address.toString(16)} given back once`);
        },
    };
    return heap;
}

/**
 * `make` with each of its allocations refused in turn.
 *
 * @param {string} what @param {ReturnType<typeof smallHeap>} heap
 * @param {() => number} make  its answer
 * @param {() => number} [held]  a count of references that a refusal leaves as it was
 */
function refusedAtEach(what, heap, make, held = ()=>0){
    for (let n = 1; ; n++)
    {
        const before = [...heap.live.keys()];
        const references = /** @type {number} */ (held());
        heap.refuse = n;
        const hr = make();
        if (heap.refuse > 0)
        {
            heap.refuse = 0;
            assert.equal(hr, D3D_OK, `${what}, nothing refused`);
            assert.ok(n > 1, `${what} asks the heap for something`);
            return;
        }
        assert.equal(hr >>> 0, E_OUTOFMEMORY, `${what}, its allocation ${n} refused`);
        assert.deepEqual([...heap.live.keys()], before, `${what}, ${n}: nothing kept`);
        assert.equal(held(), references, `${what}, ${n}: no reference taken`);
    }
}

const PARAMETERS = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 2, backBufferWidth: 32,
    backBufferHeight: 32, backBufferFormat: D3DFMT.X8R8G8B8, enableAutoDepthStencil: true,
    autoDepthStencilFormat: D24S8, windowed: true };

for (const [version, create] of /** @type {const} */ ([[8, createDirect3D8],
    [9, createDirect3D9]]))
{
    test(`Direct3D ${version}: what the heap has no room for is refused, and nothing of it kept`,
        ()=>{
            const heap = smallHeap();
            const root = /** @type {any} */ (create({ ...deviceRooms(),
                allocate: heap.allocate, free: heap.free }));
            /** @type {any} */
            const out = {};
            refusedAtEach('CreateDevice', heap, ()=>root.CreateDevice({ ...PARAMETERS }, out),
                ()=>root.refCount);
            const { device } = out;
            const { DEFAULT, MANAGED, SYSTEMMEM } = D3DPOOL;
            /** @type {Record<string, () => number>} */
            const makes = {
                CreateTexture: ()=>device.CreateTexture(16, 16, 0, 0, A8R8G8B8, MANAGED, out),
                'CreateTexture of blocks': ()=>device.CreateTexture(16, 16, 0, 0, DXT1, DEFAULT,
                    out),
                'CreateTexture drawn into': ()=>device.CreateTexture(16, 16, 1,
                    D3DUSAGE.RENDERTARGET, A8R8G8B8, DEFAULT, out),
                CreateCubeTexture: ()=>device.CreateCubeTexture(8, 0, 0, A8R8G8B8, SYSTEMMEM, out),
                CreateVolumeTexture: ()=>device.CreateVolumeTexture(8, 8, 4, 0, 0, A8R8G8B8,
                    MANAGED, out),
                CreateRenderTarget: ()=>device.CreateRenderTarget(16, 16, A8R8G8B8, true, out),
                CreateDepthStencilSurface: ()=>device.CreateDepthStencilSurface(16, 16, D24S8, out),
                ...version === 8
                    ? { CreateImageSurface: ()=>device.CreateImageSurface(16, 16, A8R8G8B8, out) }
                    : { CreateOffscreenPlainSurface: ()=>device.CreateOffscreenPlainSurface(16, 16,
                        A8R8G8B8, SYSTEMMEM, out) },
                CreateVertexBuffer: ()=>device.CreateVertexBuffer(1000, D3DUSAGE.DYNAMIC, 0,
                    DEFAULT, out),
                CreateIndexBuffer: ()=>device.CreateIndexBuffer(1000, 0, 101, MANAGED, out),
                CreateAdditionalSwapChain: ()=>device.CreateAdditionalSwapChain({ ...PARAMETERS },
                    out),
            };
            for (const [name, make] of Object.entries(makes))
            {
                refusedAtEach(name, heap, make, ()=>device.refCount);
            }
            assert.equal(device.CreateVertexBuffer(2 ** 32 - 1, 0, 0, MANAGED, out) >>> 0,
                E_OUTOFMEMORY, 'more than the heap has at all');
            // A Reset beside what it replaces: refused, the device keeps what it had.
            for (const name of ['out', 'buffer', 'surface', 'texture', 'swapChain'])
            {
                out[name] = null;
            }
            const plain = /** @type {any} */ (create({ ...deviceRooms(), allocate: heap.allocate,
                free: heap.free }));
            assert.equal(plain.CreateDevice({ ...PARAMETERS }, out), D3D_OK);
            const other = out.device;
            const wider = { ...PARAMETERS, backBufferWidth: 64 };
            refusedAtEach('Reset', heap, ()=>other.Reset(wider), ()=>other.refCount);
            heap.refuse = 1;
            other.Reset({ ...PARAMETERS });
            assert.equal(other.TestCooperativeLevel() >>> 0, D3DERR_DEVICENOTRESET,
                'to be reset again');
            assert.equal(other.Reset(wider), D3D_OK);
            assert.equal(other.TestCooperativeLevel(), D3D_OK);
            /** @type {any} */
            const back = {};
            other.GetBackBuffer(...version === 8 ? [0, 0] : [0, 0, 0], back);
            /** @type {{ desc?: any }} */
            const described = {};
            back.surface.GetDesc(described);
            assert.equal(described.desc.Width, 64);
            // A buffer whose spare storages find no room stays on the ones it has.
            assert.equal(device.CreateVertexBuffer(1000, D3DUSAGE.DYNAMIC, 0, DEFAULT, out),
                D3D_OK);
            heap.refuse = 1;
            assert.equal(out.buffer.AddStorage(), 0);
            assert.notEqual(out.buffer.AddStorage(), 0);
        });
}

for (const [version, create] of /** @type {const} */ ([[8, createDirect3D8],
    [9, createDirect3D9]]))
{
    test(`Direct3D ${version}: a device that draws, refused for its surfaces, leaves nothing of its`
        + ' renderer, and the refusal is said once', async()=>{
        const heap = smallHeap();
        const gpu = createFakeDevice();
        const rooms = deviceRooms();
        const holding = new Set();
        /** @param {string} name @param {number} bytes */
        const holds = (name, bytes)=>{
            const held = rooms.holds(name, bytes);
            holding.add(held);
            return { ...held, release(){
                assert.ok(holding.delete(held), `${name} let go of once`);
                held.release();
            } };
        };
        /** @type {string[]} */
        const lost = [];
        const root = /** @type {any} */ (create({ ...rooms, holds, allocate: heap.allocate,
            free: heap.free, guest: portOver(new Uint8Array(0x10000)),
            createSampler: ()=>({ kind: 'sampler' }),
            divergence: (_, detail, severity)=>void (severity === 'loss' && lost.push(detail)),
            backend: createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
                presentTo: ()=>{}, now: ()=>0 }) }));
        for (let n = 1; n <= 3; n++)
        {
            heap.refuse = n;
            assert.equal(root.CreateDevice({ ...PARAMETERS }, {}) >>> 0, E_OUTOFMEMORY);
        }
        // What it holds on the GPU goes once what it queued is submitted.
        for (let turn = 0; turn < 8; turn++)
        {
            await new Promise(resolve=>setImmediate(resolve));
        }
        const count = (/** @type {string} */ op)=>gpu.calls.filter(
            (/** @type {any} */ call)=>call.op === op).length;
        assert.ok(count('createBuffer') > 0);
        assert.equal(count('destroy'), count('createBuffer'), 'every buffer of it destroyed');
        assert.equal(holding.size, 0, 'nor anything of the run\'s cache');
        assert.equal(lost.length, 1, lost.join('; '));
        assert.match(lost[0], /^CreateDevice refused/);
    });
}

test('DirectDraw and Direct3D 7: what the heap has no room for is refused, and nothing of it kept',
    ()=>{
        const heap = smallHeap();
        /** @type {string[]} */
        const lost = [];
        const ddraw = createDirectDraw({ version: 7, screenWidth: 16, screenHeight: 16,
            allocate: heap.allocate, free: heap.free,
            divergence: (_, detail)=>void lost.push(detail) });
        ddraw.setCooperativeLevel(0x00010044, DDSCL_NORMAL);
        const SIZED = DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT;
        const pixelFormat = { size: 0x20, flags: DDPF_RGB | DDPF_ALPHAPIXELS, fourCC: 0,
            bitCount: 32, redMask: 0xff0000, greenMask: 0xff00, blueMask: 0xff,
            alphaMask: 0xff000000 };
        const requests = {
            'a plain surface': { flags: SIZED, caps: DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8 },
            'a texture of four levels': { flags: SIZED | DDSD_PIXELFORMAT | DDSD_MIPMAPCOUNT,
                caps: DDSCAPS_TEXTURE | DDSCAPS_COMPLEX | DDSCAPS_MIPMAP, width: 8, height: 8,
                mipMapCount: 4, pixelFormat },
            'a cube map': { flags: SIZED | DDSD_PIXELFORMAT, caps: DDSCAPS_TEXTURE
                | DDSCAPS_COMPLEX, caps2: DDSCAPS2_CUBEMAP | DDSCAPS2_CUBEMAP_ALLFACES, width: 8,
            height: 8, pixelFormat },
            'a primary and its back buffers': { flags: DDSD_CAPS | DDSD_BACKBUFFERCOUNT,
                caps: DDSCAPS_PRIMARYSURFACE | DDSCAPS_COMPLEX | DDSCAPS_FLIP,
                backBufferCount: 2 },
        };
        const references = ()=>ddraw.refCount('IDirectDraw7') + ddraw.allSurfaces().length;
        for (const [name, request] of Object.entries(requests))
        {
            if ('backBufferCount' in request)
            {
                ddraw.setCooperativeLevel(0x00010044, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN);
            }
            refusedAtEach(name, heap, ()=>{
                const { hr, surface } = ddraw.createSurface(request);
                assert.equal(surface === null, hr !== D3D_OK);
                return hr;
            }, references);
        }
        const d3d = createDirect3D7(ddraw, deviceRooms());
        const buffers = (/** @type {number} */ numVertices)=>
            d3d.createVertexBuffer({ caps: 0, fvf: FVF.XYZ | FVF.DIFFUSE, numVertices });
        refusedAtEach('a vertex buffer', heap, ()=>buffers(100).hr, references);
        // More than an index reaches is refused as that, and the heap is not asked: past 4 GiB,
        // and the most a description can name (ddraw7 of Wine's asks for 64 GiB).
        const { asked } = heap;
        for (const count of [2 ** 28 + 1, 2 ** 32 - 1])
        {
            const before = references();
            const { hr, buffer } = buffers(count);
            assert.deepEqual([hr, buffer], [D3DERR_TOOMANYVERTICES, null], `${count} of them`);
            assert.equal(references(), before);
        }
        assert.equal(heap.asked, asked);
        /** @type {{ data?: number, size?: number }} */
        const lock = {};
        assert.equal(buffers(100).buffer.Lock(0, lock), D3D_OK, 'and a smaller one is made');
        assert.ok(heap.live.get(Number(lock.data)) === 1600);
        assert.deepEqual(lost.map(detail=>detail.split(' refused')[0]), ['a surface', 'a buffer']);
    });

for (const [version, create] of /** @type {const} */ ([[8, createDirect3D8],
    [9, createDirect3D9]]))
{
    test(`Direct3D ${version} played from a record refuses what the recorded device refused, and`
        + ' makes what comes after', async()=>{
        const shared = await sharedGuest({ ramBytes: 4 << 20 });
        const heap = smallHeap();
        const gpu = createFakeDevice();
        const drawing = { guest: shared.guest, createSampler: ()=>({ kind: 'sampler' }),
            backend: createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
                presentTo: ()=>{}, now: ()=>0 }) };
        const root = recordedDirect3D(create, { ...deviceRooms(), guest: shared.guest,
            allocate: heap.allocate, free: heap.free, holdPages: shared.holdPages,
            watchWrites: null },
        playedAtOnce(playedDirect3D(create, { ...deviceRooms(), ...drawing,
            borrower: shared.borrower, writeBack: shared.raw.setBytes }), shared));
        /** @type {any} */
        const out = {};
        refusedAtEach('CreateDevice', heap, ()=>root.CreateDevice({ ...PARAMETERS }, out));
        const { device } = out;
        refusedAtEach('Reset', heap, ()=>device.Reset({ ...PARAMETERS, backBufferWidth: 64 }));
        refusedAtEach('CreateVolumeTexture', heap, ()=>device.CreateVolumeTexture(8, 8, 4, 0, 0,
            A8R8G8B8, D3DPOOL.MANAGED, out));
        refusedAtEach('CreateTexture', heap, ()=>device.CreateTexture(16, 16, 1, 0, A8R8G8B8,
            D3DPOOL.MANAGED, out));
        /** @type {any} */
        const rect = {};
        assert.equal(out.texture.LockRect(0, rect, null, 0), D3D_OK);
        assert.ok(heap.live.has(rect.pBits));
        assert.equal(out.texture.UnlockRect(0), D3D_OK);
    });
}
