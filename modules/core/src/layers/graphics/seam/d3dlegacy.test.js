/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Direct3D of DirectX 3, 5 and 6, driven the way a guest drives it:
 * through interface pointers the bridge's own vtable publisher laid out, by
 * slot number, over a flat buffer standing in for guest memory, with
 * DDRAW.dll as the way in.
 *
 * What is checked is translation: which interfaces an object answers and
 * with which count, how large a structure is read and written, what is
 * refused before anything happens. The model behind it has its own tests in
 * `d3d7/legacy.test.js`. The expectations are Wine's ddraw4.c conformance
 * tests, each named where it is used, and every test ends with the DirectDraw
 * object at zero.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVtables } from '../../bridge/internal/vtable.js';
import { createPublisher } from './com.js';
import { createGraphicsLibraries } from './exports.js';
import {
    IDIRECTDRAW2_SLOTS, IDIRECTDRAW4_SLOTS, IDIRECTDRAWSURFACE4_SLOTS, IDIRECTDRAWSURFACE_SLOTS,
    IDIRECTDRAW_SLOTS,
} from './vtables.js';
import {
    IDIRECT3D2_SLOTS, IDIRECT3D3_SLOTS, IDIRECT3D_SLOTS, IDIRECT3DDEVICE2_SLOTS,
    IDIRECT3DDEVICE3_SLOTS, IDIRECT3DDEVICE_SLOTS, IDIRECT3DEXECUTEBUFFER_SLOTS,
    IDIRECT3DLIGHT_SLOTS, IDIRECT3DMATERIAL3_SLOTS, IDIRECT3DTEXTURE2_SLOTS,
    IDIRECT3DVERTEXBUFFER_SLOTS, IDIRECT3DVIEWPORT3_SLOTS,
} from './vtables-ddraw.js';
import {
    IID_IDirect3D, IID_IDirect3D2, IID_IDirect3D3, IID_IDirect3D7, IID_IDirect3DDevice,
    IID_IDirect3DDevice2, IID_IDirect3DDevice3, IID_IDirect3DDevice7, IID_IDirectDraw2,
    IID_IDirectDrawSurface,
    IID_IDirect3DMaterial, IID_IDirect3DMaterial2, IID_IDirect3DTexture, IID_IDirect3DTexture2,
    IID_IDirect3DVertexBuffer, IID_IDirect3DVertexBuffer7, IID_IDirect3DViewport,
    IID_IDirect3DViewport2, IID_IDirect3DViewport3, IID_IDirectDraw4,
    IID_IDirectDrawGammaControl,
} from './iids.js';
import {
    D3DDEVICEDESC, D3DEXECUTEBUFFERDESC, D3DEXECUTEDATA, D3DFINDDEVICERESULT,
    D3DFINDDEVICESEARCH, D3DLIGHT, D3DMATERIAL, D3DSTATS, D3DVIEWPORT, D3DVIEWPORT2,
} from './structs-legacy.js';
import { D3DPRIMCAPS, D3DVERTEXBUFFERDESC } from './structs.js';
import { guidBytes } from '../../../system/guid.js';
import { bufferPort } from '../../../system/port.js';
import { COMMAND_RING_BYTES, SHADOW } from './block.js';
import { createDirectDraw } from '../ddraw/table.fixture.js';
import { DDSURFACEDESC, DDSURFACEDESC2, readSurfaceDesc, writeSurfaceDesc }
    from '../ddraw/structs.js';
import { d3dFormatOf } from '../d3d7/device.js';
import { D3DFMT } from '../d3d7/constants.js';
import {
    DDCKEY_SRCBLT, DDERR_INVALIDCAPS, DDERR_INVALIDPIXELFORMAT, DDERR_NOCOLORKEY,
    DDERR_NOPALETTEATTACHED, DDERR_OUTOFMEMORY, DDPCAPS_8BIT, DDPF_PALETTEINDEXED8, DDPF_RGB,
    DDSCAPS_3DDEVICE,
    DDPF_ZBUFFER, DDSCAPS_OFFSCREENPLAIN, DDSCAPS_SYSTEMMEMORY, DDSCAPS_TEXTURE,
    DDSCAPS_ZBUFFER, DDSCL_NORMAL, DDSD_CAPS, DDSD_HEIGHT, DDSD_PIXELFORMAT, DDSD_WIDTH, DD_OK,
} from '../ddraw/constants.js';
import {
    D3DDEB_BUFSIZE, D3DDEB_CAPS, DDERR_ALREADYINITIALIZED,
    D3DDEVCAPS_DRAWPRIMITIVES2EX, D3DDEVCAPS_HWRASTERIZATION, D3DERR_NOCURRENTVIEWPORT,
    D3DERR_SURFACENOTINVIDMEM,
    D3DERR_VIEWPORTDATANOTSET, D3DERR_VIEWPORTHASNODEVICE, D3DFDS_GUID, D3DLIGHTSTATE,
    D3DLIGHT_ACTIVE, D3DPTEXTURECAPS_POW2, D3D_OK, DDERR_INVALIDPARAMS, DDERR_NOTFOUND,
    DEVICE_IDS,
} from '../d3d7/constants.js';
import { D3DCLEAR, D3DPT } from '../d3d8/constants.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { NAN_BITS, withPointers } from '../../memory/pointers.fixture.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { stagingRun } from './staging.fixture.js';
import { videoCard } from '../../win32/devices.js';
import { bringDrawingApis } from '../api-code.fixture.js';

await bringDrawingApis();

const HWND = 0x00010044;
const SCREEN = { width: 16, height: 16, bitsPerPixel: 32 };
const E_NOINTERFACE = 0x80004002;
const CLASS_E_NOAGGREGATION = 0x80040110;
const RS_SPECULARENABLE = 29;

const XRGB32 = Object.freeze({
    size: 0x20, flags: DDPF_RGB, fourCC: 0, bitCount: 32,
    redMask: 0xff0000, greenMask: 0xff00, blueMask: 0xff, alphaMask: 0,
});

/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slot = (slots, name)=>{
    const index = slots.findIndex(([entry])=>entry === name);
    assert.ok(index >= 0, `${name} is a slot`);
    return 3 + index;
};

/** A flat address space with the bridge's vtable publisher over it. */
function machine(){
    const bytes = new Uint8Array(4 << 20);
    const view = new DataView(bytes.buffer);
    let next = 0x100;
    const memory = withPointers({ run: stagingRun,
        /** @param {number} at @param {number} length */
        readBytes: (at, length)=>bytes.slice(at, at + length),
        /** @param {number} at @param {Uint8Array} value */
        writeBytes: (at, value)=>bytes.set(value, at),
        /** @param {number} at */
        readU32: at=>view.getUint32(at, true),
        /** @param {number} at @param {number} value */
        writeU32: (at, value)=>view.setUint32(at, value >>> 0, true),
    });
    /** @type {Map<number, any>} */
    const registered = new Map();
    let nextTrap = 1;
    const vtables = createVtables({
        memory,
        /** @param {string} name @param {any} fn */
        register: (name, fn)=>{
            const id = nextTrap++;
            registered.set(id, { name, fn });
            return id;
        },
        heap: {
            /** @param {number} size */
            allocate: size=>{
                const at = next;
                next += size + 16 & ~15;
                return at;
            },
        },
    });
    let storageNext = 0x80000;

    return {
        bytes,
        view,
        memory,
        services: {
            run: stagingRun,
            guest: memory.guest,
            /** @param {number} at @param {number} length */
            readMemory: (at, length)=>bytes.slice(at, at + length),
            windowMemory: (/** @type {number} */ at, /** @type {number} */ length)=>bytes.subarray(at, at + length),
            /** @param {number} at @param {Uint8Array} value */
            writeMemory: (at, value)=>bytes.set(value, at),
        },
        /** @param {number} size */
        allocateStorage: size=>{
            if (size > bytes.length)
            {
                return 0;
            }
            const at = storageNext;
            storageNext += size + 0xfff & ~0xfff;
            return at;
        },
        /** @param {any} object @param {string} id */
        publishInterface: (object, id)=>vtables.publish(object, id),
        /**
         * A slot's answer as the bridge has it: a dword, or the promise a
         * call into guest code parks the caller on.
         *
         * @param {number} pointer @param {number} index @param {number[]} args
         */
        callRaw(pointer, index, args = []){
            const table = memory.readU32(pointer);
            const entry = registered.get(memory.readU32(table + index * 4));
            assert.ok(entry, `slot ${index} has an implementation`);
            return entry.fn.handler([pointer, ...args]);
        },
        /** Whether a table's entry is a trap rather than guest code. @param {number} entry */
        isTrap: (/** @type {number} */ entry)=>registered.has(entry),
        /** @param {number} pointer @param {number} index @param {number[]} args */
        call(pointer, index, args = []){
            return this.callRaw(pointer, index, args) >>> 0;
        },
        /** @param {number} at */
        stringAt(at){
            let end = at;
            while (bytes[end] !== 0)
            {
                end++;
            }
            return String.fromCharCode(...bytes.slice(at, end));
        },
        /** @param {number} at @param {string} guid */
        putGuid(at, guid){
            bytes.set(guidBytes(guid), at);
            return at;
        },
        /** @param {number} at @param {number[]} values */
        putFloats(at, values){
            values.forEach((value, k)=>view.setFloat32(at + k * 4, value, true));
        },
        /** @param {number} at @param {number} count @returns {number[]} */
        floatsAt: (at, count)=>Array.from({ length: count }, (_, k)=>
            view.getFloat32(at + k * 4, true)),
    };
}

/**
 * The whole assembly, as a program reaches it, with an IDirectDraw4 made the
 * way DirectX 6 programs make one: DirectDrawCreate, then a query.
 *
 * @param {(box: any, args: number[]) => any} [observe]  What a callback saw.
 * @param {{ guest?: boolean }} [assembly]  `guest`: guest memory for a device's block and routines
 */
function seamed(observe = ()=>null, assembly = {}){
    const box = machine();
    /** Guest memory for the blocks, the rings and the routines, apart from the rest. */
    let guestNext = 0x200000;
    const allocateGuest = (/** @type {number} */ size)=>{
        const at = guestNext;
        guestNext += size + 0xfff & ~0xfff;
        guestHeld.add(at);
        return at;
    };
    /** What is out of it. @type {Set<number>} */
    const guestHeld = new Set();
    /** @type {any[]} */
    const roots = [];
    /** @type {{ entry: number, args: number[], seen: any }[]} */
    const callbacks = [];
    const publisher = createPublisher({ publishInterface: box.publishInterface });
    const libraries = createGraphicsLibraries({
        scratches: testScratch,
        graphics: {
            /** @param {string} name @param {any} options */
            create: (name, options)=>{
                if (name !== 'ddraw')
                {
                    return null;
                }
                const root = createDirectDraw({ ...options, allocate: box.allocateStorage });
                roots.push(root);
                return root;
            },
            available: ()=>false,
            card: ()=>videoCard(),
        },
        memory: assembly.guest ? { ...box.services, readU32: box.memory.readU32 } : box.services,
        publishInterface: box.publishInterface,
        screen: ()=>SCREEN,
        publisher,
        present: ()=>{},
        allocate: assembly.guest ? allocateGuest : undefined,
        free: at=>assert.ok(guestHeld.delete(at), 'what is freed was held'),
        ringBytes: COMMAND_RING_BYTES,
        /** @param {{ entry: number, args: number[] }} call */
        callGuest: async({ entry, args })=>{
            callbacks.push({ entry, args: [...args], seen: observe(box, args) });
            return 1;
        },
        scratch: { allocate: box.allocateStorage },
    });
    const ddrawDll = libraries.libraries['DDRAW.dll'];

    /** @param {number} pointer @param {string} iid @returns {{ hr: number, pointer: number }} */
    const query = (pointer, iid)=>{
        const riid = box.putGuid(0x4000, iid);
        box.memory.writeU32(0x4010, 0xdeadbeef);
        const hr = box.call(pointer, 0, [riid, 0x4010]);
        return { hr, pointer: box.memory.readU32(0x4010) };
    };

    const h = {
        box,
        guestHeld,
        roots,
        publisher,
        callbacks,
        query,
        /** @param {number} pointer */
        release: pointer=>box.call(pointer, 2, []),
        /** @param {number} pointer */
        addRef: pointer=>box.call(pointer, 1, []),
        /** @param {number} pointer the count after an AddRef and a Release */
        countOf: pointer=>{
            box.call(pointer, 1, []);
            return box.call(pointer, 2, []);
        },

        /** An IDirectDraw4 under a cooperative level, holding the object's only reference. */
        create4(){
            assert.equal(ddrawDll.DirectDrawCreate.handler([0, 0x4100, 0]), DD_OK);
            const first = box.memory.readU32(0x4100);
            const fourth = query(first, IID_IDirectDraw4);
            assert.equal(fourth.hr, DD_OK);
            assert.equal(h.release(first), 0);
            assert.equal(box.call(fourth.pointer, slot(IDIRECTDRAW4_SLOTS, 'SetCooperativeLevel'),
                [HWND, DDSCL_NORMAL]), DD_OK);
            return fourth.pointer;
        },
        /** An IDirectDraw under a cooperative level, as DirectX 3 programs have one. */
        create1(){
            assert.equal(ddrawDll.DirectDrawCreate.handler([0, 0x4100, 0]), DD_OK);
            const first = box.memory.readU32(0x4100);
            assert.equal(box.call(first, slot(IDIRECTDRAW_SLOTS, 'SetCooperativeLevel'),
                [HWND, DDSCL_NORMAL]), DD_OK);
            return first;
        },
        /** @param {number} ddraw an IDirectDraw @returns {number} an IDirectDrawSurface */
        surface1(ddraw){
            const at = 0x5000;
            box.bytes.fill(0, at, at + DDSURFACEDESC.SIZE);
            writeSurfaceDesc(box.services.guest, at, DDSURFACEDESC, {
                flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
                width: 8, height: 8, pitch: 0, backBufferCount: 0, mipMapCount: 0,
                caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, caps2: 0, pixelFormat: XRGB32,
            });
            assert.equal(box.call(ddraw, slot(IDIRECTDRAW_SLOTS, 'CreateSurface'),
                [at, 0x5100, 0]), DD_OK);
            return box.memory.readU32(0x5100);
        },
        /** @param {number} device @param {string} name @param {number[]} args */
        device1: (device, name, args = [])=>
            box.call(device, slot(IDIRECT3DDEVICE_SLOTS, name), args),
        /** @param {number} d3d an IDirect3D @param {string} method @returns {number} */
        make1(d3d, method){
            box.memory.writeU32(0x4400, 0);
            assert.equal(box.call(d3d, slot(IDIRECT3D_SLOTS, method), [0x4400, 0]), D3D_OK);
            return box.memory.readU32(0x4400);
        },
        /** An IDirectDraw2 under a cooperative level, as DirectX 5 programs make one. */
        create2(){
            assert.equal(ddrawDll.DirectDrawCreate.handler([0, 0x4100, 0]), DD_OK);
            const first = box.memory.readU32(0x4100);
            const second = query(first, IID_IDirectDraw2);
            assert.equal(second.hr, DD_OK);
            assert.equal(h.release(first), 0);
            assert.equal(box.call(second.pointer, slot(IDIRECTDRAW2_SLOTS, 'SetCooperativeLevel'),
                [HWND, DDSCL_NORMAL]), DD_OK);
            return second.pointer;
        },
        /** @param {number} ddraw an IDirectDraw2 @returns {number} an IDirectDrawSurface */
        surface2(ddraw){
            const at = 0x5000;
            box.bytes.fill(0, at, at + DDSURFACEDESC.SIZE);
            writeSurfaceDesc(box.services.guest, at, DDSURFACEDESC, {
                flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
                width: 8, height: 8, pitch: 0, backBufferCount: 0, mipMapCount: 0,
                caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, caps2: 0, pixelFormat: XRGB32,
            });
            assert.equal(box.call(ddraw, slot(IDIRECTDRAW2_SLOTS, 'CreateSurface'),
                [at, 0x5100, 0]), DD_OK);
            return box.memory.readU32(0x5100);
        },
        /** @param {number} ddraw an IDirectDraw2 */
        createDevice2(ddraw){
            const d3d = query(ddraw, IID_IDirect3D2).pointer;
            const target = h.surface2(ddraw);
            const riid = box.putGuid(0x4300, DEVICE_IDS.HAL);
            assert.equal(box.call(d3d, slot(IDIRECT3D2_SLOTS, 'CreateDevice'),
                [riid, target, 0x4400]), D3D_OK);
            return { d3d, target, device: box.memory.readU32(0x4400) };
        },
        /** @param {number} device @param {string} name @param {number[]} args */
        device2: (device, name, args = [])=>
            box.call(device, slot(IDIRECT3DDEVICE2_SLOTS, name), args),
        /** @param {number} ddraw */
        direct3D(ddraw){
            const made = query(ddraw, IID_IDirect3D3);
            assert.equal(made.hr, DD_OK, 'QueryInterface for IDirect3D3');
            return made.pointer;
        },
        /**
         * @param {number} ddraw @param {number} caps @param {any} [format]
         * @param {number} [width] @param {number} [height]
         */
        surface(ddraw, caps = DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, format = XRGB32,
            width = 8, height = 8)
        {
            const at = 0x5000;
            box.bytes.fill(0, at, at + DDSURFACEDESC2.SIZE);
            writeSurfaceDesc(box.services.guest, at, DDSURFACEDESC2, {
                flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
                width, height, pitch: 0, backBufferCount: 0, mipMapCount: 0,
                caps, caps2: 0, pixelFormat: format,
            });
            assert.equal(box.call(ddraw, slot(IDIRECTDRAW4_SLOTS, 'CreateSurface'),
                [at, 0x5100, 0]), DD_OK, 'the fixture surface is created');
            return box.memory.readU32(0x5100);
        },
        /** @param {number} d3d @param {string} name @param {number[]} args */
        d3d: (d3d, name, args = [])=>box.call(d3d, slot(IDIRECT3D3_SLOTS, name), args),
        /** @param {number} device @param {string} name @param {number[]} args */
        device: (device, name, args = [])=>
            box.call(device, slot(IDIRECT3DDEVICE3_SLOTS, name), args),
        /** @param {number} viewport @param {string} name @param {number[]} args */
        viewport: (viewport, name, args = [])=>
            box.call(viewport, slot(IDIRECT3DVIEWPORT3_SLOTS, name), args),
        /** @param {number} d3d @param {string} method @returns {number} what it made */
        make(d3d, method){
            box.memory.writeU32(0x4400, 0);
            assert.equal(h.d3d(d3d, method, [0x4400, 0]), D3D_OK);
            return box.memory.readU32(0x4400);
        },
        /**
         * A HAL device on a new target, the way Wine's ddraw4.c create_device
         * makes one: the IDirect3D3 it came through is released afterwards.
         *
         * @param {number} ddraw @param {number} [width] @param {number} [height]
         */
        createDevice(ddraw, width = 8, height = 8){
            const d3d = h.direct3D(ddraw);
            const target = h.surface(ddraw, undefined, undefined, width, height);
            const riid = box.putGuid(0x4300, DEVICE_IDS.HAL);
            assert.equal(h.d3d(d3d, 'CreateDevice', [riid, target, 0x4400, 0]), D3D_OK);
            h.release(d3d);
            return { device: box.memory.readU32(0x4400), target };
        },
        /**
         * @param {number} d3d @param {number} device
         * @returns {number} a viewport added to the device over the whole target
         */
        addViewport(d3d, device){
            const viewport = h.make(d3d, 'CreateViewport');
            assert.equal(h.device(device, 'AddViewport', [viewport]), D3D_OK);
            const at = 0x6000;
            box.bytes.fill(0, at, at + D3DVIEWPORT2.SIZE);
            box.memory.writeU32(at, D3DVIEWPORT2.SIZE);
            box.memory.writeU32(at + D3DVIEWPORT2.dwWidth, 8);
            box.memory.writeU32(at + D3DVIEWPORT2.dwHeight, 8);
            box.putFloats(at + D3DVIEWPORT2.dvClipX, [-1, 1, 2, 2, 0, 1]);
            assert.equal(h.viewport(viewport, 'SetViewport2', [at]), D3D_OK);
            return viewport;
        },
        /** Every root the seam made is dead. */
        assertAllReleased(){
            for (const root of roots)
            {
                assert.ok(root.destroyed, 'the DirectDraw object reached zero');
            }
        },
    };
    return h;
}

// --- the object ---

test('with guest memory, a third-generation device\'s setters run in the guest, into the block of'
    + ' the Direct3D 7 device under it, and what the legacy device keeps stays the host\'s', ()=>{
    // The routines run on the processor in d3dlegacy-ring.itest.js; here the
    // device is made with its block, its table and its host paths.
    const h = seamed(undefined, { guest: true });
    const ddraw = h.create4();
    const { device, target } = h.createDevice(ddraw);
    const table = h.box.memory.readU32(device);
    /** @param {string} name */
    const guest = name=>!h.box.isTrap(h.box.memory.readU32(table
        + slot(IDIRECT3DDEVICE3_SLOTS, name) * 4));
    for (const name of ['SetRenderState', 'SetTransform', 'SetTextureStageState', 'SetTexture'])
    {
        assert.ok(guest(name), `${name} is guest code`);
    }
    for (const name of ['MultiplyTransform', 'DrawIndexedPrimitiveVB', 'GetRenderState',
        'SetLightState', 'DrawPrimitive'])
    {
        assert.ok(!guest(name), `${name} is a trap`);
    }
    const block = h.box.memory.readU32(device + 4);
    assert.notEqual(block, 0, 'the block is one word past the interface');
    /** @param {number} state */
    const valid = state=>(h.box.bytes[block + SHADOW.RENDER_STATE_VALID + (state >>> 3)]
        >>> (state & 7) & 1) === 1;
    assert.ok(valid(7), 'ZENABLE is the Direct3D 7 device\'s, which the routine may set');
    for (const state of [1, 17, 21, 137])
    {
        assert.ok(!valid(state), `render state ${state} is the legacy device's, left to the host`);
    }
    assert.equal(h.release(device), 0);
    assert.equal(h.release(target), 0);
});

test('IDirect3D3 is a query away from IDirectDraw4, and keeps the object alive with its count',
    ()=>{
        const h = seamed();
        const ddraw = h.create4();
        const model = h.roots[0];
        const d3d = h.direct3D(ddraw);
        assert.notEqual(d3d, ddraw);
        assert.equal(model.refCount('IDirectDraw4'), 2,
            'the older Direct3D interfaces count with the generation that asked for them');

        // Wine's ddraw4.c create_device releases IDirectDraw4 as soon as it
        // has IDirect3D3, and goes back for it later through the Direct3D one.
        assert.equal(h.release(ddraw), 1);
        assert.equal(model.destroyed, false);
        const again = h.query(d3d, IID_IDirectDraw4);
        assert.equal(again.hr, DD_OK);
        assert.equal(again.pointer, ddraw, 'one object, one pointer per interface');
        assert.equal(h.release(again.pointer), 1);

        const seventh = h.query(d3d, IID_IDirect3D7);
        assert.equal(seventh.hr >>> 0, 0x80004002,
            'an older Direct3D gives no newer one (Wine\'s refcount test_d3d_ifaces)');
        assert.equal(model.refCount('IDirectDraw4'), 1);
        assert.equal(h.release(d3d), 0);
        h.assertAllReleased();
    });

test('a third-generation device let go gives back the memory of the one under it', ()=>{
    const h = seamed(undefined, { guest: true });
    const given = [0, 1, 2].map(()=>{
        const { device } = h.createDevice(h.create4());
        assert.notEqual(h.box.memory.readU32(device + 4), 0, 'it has a block');
        const during = h.guestHeld.size;
        assert.equal(h.release(device), 0);
        return during - h.guestHeld.size;
    });
    assert.deepEqual(given, [2, 2, 2], 'its block and its ring, each time');
});

test('CreateDevice makes a third-generation device that answers only its own interfaces', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const d3d = h.direct3D(ddraw);
    const target = h.surface(ddraw);
    const riid = h.box.putGuid(0x4300, DEVICE_IDS.HAL);

    assert.equal(h.d3d(d3d, 'CreateDevice', [riid, target, 0x4400, 0x1234]),
        CLASS_E_NOAGGREGATION);
    h.box.putGuid(0x4300, DEVICE_IDS.TNLHAL);
    assert.equal(h.d3d(d3d, 'CreateDevice', [riid, target, 0x4400, 0]), DDERR_NOTFOUND >>> 0,
        'the T&L device is Direct3D 7\'s');
    assert.equal(h.box.memory.readU32(0x4400), 0);
    h.box.putGuid(0x4300, DEVICE_IDS.HAL);
    assert.equal(h.d3d(d3d, 'CreateDevice', [riid, target, 0x4400, 0]), D3D_OK);
    const device = h.box.memory.readU32(0x4400);
    assert.equal(h.countOf(device), 1);

    // Wine's ddraw4.c test_device_qi, as far as the third generation goes.
    const unknown = h.query(device, '{00000000-0000-0000-C000-000000000046}');
    assert.equal(unknown.hr, DD_OK);
    assert.equal(h.countOf(device), 2, 'IUnknown is the device, with the device\'s count');
    h.release(unknown.pointer);
    for (const iid of [IID_IDirect3DDevice7, IID_IDirect3DViewport3, IID_IDirect3D3,
        IID_IDirectDraw4, IID_IDirect3DTexture2])
    {
        const refused = h.query(device, iid);
        assert.equal(refused.hr, E_NOINTERFACE, iid);
        assert.equal(refused.pointer, 0, 'and the out-pointer is zeroed');
    }

    assert.equal(h.device(device, 'GetDirect3D', [0x4500]), D3D_OK);
    assert.equal(h.box.memory.readU32(0x4500), d3d, 'the object it was made through');
    assert.equal(h.device(device, 'GetRenderTarget', [0x4500]), D3D_OK);
    assert.equal(h.box.memory.readU32(0x4500), target);
    h.release(target);

    assert.equal(h.device(device, 'GetRenderState', [RS_SPECULARENABLE, 0x4600]), D3D_OK);
    assert.equal(h.box.memory.readU32(0x4600), 0, 'specular starts off on the third generation');

    assert.equal(h.release(device), 0);
    h.release(d3d);
    h.release(d3d);
    h.release(target);
    h.release(ddraw);
    h.assertAllReleased();
});

// --- viewports (Wine's ddraw4.c test_viewport_object) ---

test('a viewport answers all three of its generations with one count, and sizes are exact', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const { device, target } = h.createDevice(ddraw, 64, 48);
    h.device(device, 'GetDirect3D', [0x4500]);
    const d3d = h.box.memory.readU32(0x4500);

    const viewport = h.make(d3d, 'CreateViewport');
    assert.equal(h.countOf(viewport), 1);
    assert.equal(h.d3d(d3d, 'CreateViewport', [0x4400, 0x1234]), CLASS_E_NOAGGREGATION);
    for (const [iid, expected] of /** @type {const} */ ([
        [IID_IDirect3DViewport, DD_OK], [IID_IDirect3DViewport2, DD_OK],
        [IID_IDirect3DViewport3, DD_OK], [IID_IDirectDrawGammaControl, E_NOINTERFACE],
    ]))
    {
        const got = h.query(viewport, iid);
        assert.equal(got.hr, expected, iid);
        if (got.hr === DD_OK)
        {
            assert.equal(h.countOf(viewport), 2, 'one count for every generation');
            h.release(got.pointer);
        }
    }

    const at = 0x6000;
    h.box.bytes.fill(0, at, at + 0x40);
    for (const size of [0, D3DVIEWPORT.SIZE + 1, D3DVIEWPORT.SIZE - 1])
    {
        h.box.memory.writeU32(at, size);
        assert.equal(h.viewport(viewport, 'GetViewport', [at]), DDERR_INVALIDPARAMS >>> 0);
    }
    h.box.memory.writeU32(at, D3DVIEWPORT.SIZE);
    assert.equal(h.viewport(viewport, 'GetViewport', [at]), D3DERR_VIEWPORTDATANOTSET >>> 0);
    assert.equal(h.box.memory.readU32(at), D3DVIEWPORT.SIZE);
    assert.equal(h.viewport(viewport, 'GetViewport2', [at]), D3DERR_VIEWPORTDATANOTSET >>> 0);

    // The device's list and its current viewport each hold a reference.
    assert.equal(h.device(device, 'DeleteViewport', [0]), DDERR_INVALIDPARAMS >>> 0);
    assert.equal(h.device(device, 'GetCurrentViewport', [0]), D3DERR_NOCURRENTVIEWPORT >>> 0);
    assert.equal(h.device(device, 'SetCurrentViewport', [viewport]), DDERR_INVALIDPARAMS >>> 0);
    assert.equal(h.device(device, 'AddViewport', [viewport]), D3D_OK);
    assert.equal(h.countOf(viewport), 2);
    h.box.memory.writeU32(0x4700, 0xbaadc0de);
    assert.equal(h.device(device, 'GetCurrentViewport', [0x4700]), D3DERR_NOCURRENTVIEWPORT >>> 0);
    assert.equal(h.box.memory.readU32(0x4700), 0xbaadc0de, 'and the pointer is left alone');
    assert.equal(h.device(device, 'SetCurrentViewport', [viewport]), D3D_OK);
    assert.equal(h.countOf(viewport), 3);
    assert.equal(h.device(device, 'GetCurrentViewport', [0x4700]), D3D_OK);
    assert.equal(h.box.memory.readU32(0x4700), viewport);
    assert.equal(h.release(viewport), 3);

    // The clip volume, written as D3DVIEWPORT2 and read as D3DVIEWPORT.
    h.box.bytes.fill(0, at, at + 0x40);
    h.box.memory.writeU32(at, 0);
    assert.equal(h.viewport(viewport, 'SetViewport2', [at]), DDERR_INVALIDPARAMS >>> 0);
    h.box.memory.writeU32(at, D3DVIEWPORT2.SIZE);
    // Wine's numbers on a 640x480 target, a tenth the size on this one.
    h.box.memory.writeU32(at + D3DVIEWPORT2.dwX, 16);
    h.box.memory.writeU32(at + D3DVIEWPORT2.dwY, 12);
    h.box.memory.writeU32(at + D3DVIEWPORT2.dwWidth, 48);
    h.box.memory.writeU32(at + D3DVIEWPORT2.dwHeight, 36);
    h.box.putFloats(at + D3DVIEWPORT2.dvClipX, [2, -1.75, 2.5, -1.5, 0.5, 2]);
    assert.equal(h.viewport(viewport, 'SetViewport2', [at]), D3D_OK);
    h.box.bytes.fill(0xff, at, at + D3DVIEWPORT.SIZE);
    h.box.memory.writeU32(at, D3DVIEWPORT.SIZE);
    assert.equal(h.viewport(viewport, 'GetViewport', [at]), D3D_OK);
    assert.deepEqual(h.box.floatsAt(at + D3DVIEWPORT.dvScaleX, 6).map(v=>Math.fround(v)),
        [19.2, -24, 4.5, -1.75, 0, 1].map(v=>Math.fround(v)));

    // And back: D3DVIEWPORT's scale names a volume centred on the origin.
    h.box.putFloats(at + D3DVIEWPORT.dvScaleX, [-32, 18, -3, 1.75, 0.5, 2]);
    assert.equal(h.viewport(viewport, 'SetViewport', [at]), D3D_OK);
    h.box.bytes.fill(0xff, at, at + D3DVIEWPORT2.SIZE);
    h.box.memory.writeU32(at, D3DVIEWPORT2.SIZE);
    assert.equal(h.viewport(viewport, 'GetViewport2', [at]), D3D_OK);
    assert.deepEqual(h.box.floatsAt(at + D3DVIEWPORT2.dvClipX, 6), [0.75, 1, -1.5, 2, 0, 1]);

    // Destroying the device removes the viewport and gives both references back.
    assert.equal(h.release(device), 0);
    assert.equal(h.countOf(viewport), 1);
    assert.equal(h.viewport(viewport, 'SetViewport', [at]), D3DERR_VIEWPORTHASNODEVICE >>> 0);
    assert.equal(h.release(viewport), 0);
    h.release(target);
    h.release(d3d);
    h.release(ddraw);
    h.assertAllReleased();
});

test('a light is set as D3DLIGHT or D3DLIGHT2 by its size, and reads back as large as asked', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const d3d = h.direct3D(ddraw);
    const light = h.make(d3d, 'CreateLight');
    const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>
        h.box.call(light, slot(IDIRECT3DLIGHT_SLOTS, name), args);

    const at = 0x6000;
    h.box.bytes.fill(0, at, at + 0x60);
    h.box.memory.writeU32(at + D3DLIGHT.dltType, 3);
    h.box.putFloats(at + D3DLIGHT.dcvColor, [1, 1, 1, 0.5]);
    h.box.putFloats(at + D3DLIGHT.dvDirection, [0, 0, 1]);
    h.box.memory.writeU32(at + D3DLIGHT.dwFlags, D3DLIGHT_ACTIVE);
    assert.equal(call('SetLight', [at]), DDERR_INVALIDPARAMS >>> 0, 'no size');
    assert.equal(call('SetLight', [0]), DDERR_INVALIDPARAMS >>> 0);
    h.box.memory.writeU32(at, D3DLIGHT.SIZE2);
    assert.equal(call('SetLight', [at]), D3D_OK);

    const out = 0x6100;
    h.box.bytes.fill(0xcd, out, out + 0x60);
    h.box.memory.writeU32(out, D3DLIGHT.SIZE2);
    assert.equal(call('GetLight', [out]), D3D_OK);
    assert.equal(h.box.memory.readU32(out + D3DLIGHT.dltType), 3);
    assert.deepEqual(h.box.floatsAt(out + D3DLIGHT.dcvColor, 4), [1, 1, 1, 0.5]);
    assert.equal(h.box.memory.readU32(out + D3DLIGHT.dwFlags), D3DLIGHT_ACTIVE);
    assert.equal(h.box.bytes[out + D3DLIGHT.SIZE2], 0xcd, 'nothing past the structure');
    h.box.bytes.fill(0xcd, out, out + 0x60);
    h.box.memory.writeU32(out, D3DLIGHT.SIZE);
    assert.equal(call('GetLight', [out]), D3D_OK);
    assert.equal(h.box.memory.readU32(out + D3DLIGHT.dwFlags), 0xcdcdcdcd,
        'a D3DLIGHT has no flags to write');

    assert.equal(h.release(light), 0);
    h.release(d3d);
    h.release(ddraw);
    h.assertAllReleased();
});

test('a material answers three generations, and its handle is what a light state names', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const { device, target } = h.createDevice(ddraw);
    h.device(device, 'GetDirect3D', [0x4500]);
    const d3d = h.box.memory.readU32(0x4500);
    const material = h.make(d3d, 'CreateMaterial');
    const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>
        h.box.call(material, slot(IDIRECT3DMATERIAL3_SLOTS, name), args);
    for (const iid of [IID_IDirect3DMaterial, IID_IDirect3DMaterial2])
    {
        const got = h.query(material, iid);
        assert.equal(got.hr, DD_OK);
        h.release(got.pointer);
    }

    const at = 0x6000;
    h.box.bytes.fill(0, at, at + D3DMATERIAL.SIZE);
    h.box.putFloats(at + D3DMATERIAL.emissive, [0, 1, 0, 0]);
    assert.equal(call('SetMaterial', [at]), DDERR_INVALIDPARAMS >>> 0, 'no size');
    h.box.memory.writeU32(at, D3DMATERIAL.SIZE);
    assert.equal(call('SetMaterial', [at]), D3D_OK);
    h.box.bytes.fill(0, at, at + D3DMATERIAL.SIZE);
    assert.equal(call('GetMaterial', [at]), D3D_OK);
    assert.deepEqual(h.box.floatsAt(at + D3DMATERIAL.emissive, 4), [0, 1, 0, 0]);

    assert.equal(call('GetHandle', [device, 0x4600]), D3D_OK);
    const handle = h.box.memory.readU32(0x4600);
    assert.notEqual(handle, 0);
    assert.equal(call('GetHandle', [0, 0x4600]), DDERR_INVALIDPARAMS >>> 0);

    // Wine's ddraw4.c test_material.
    h.box.memory.writeU32(0x4700, 0xcdcdcdcd);
    assert.equal(h.device(device, 'GetLightState', [D3DLIGHTSTATE.MATERIAL, 0x4700]), D3D_OK);
    assert.equal(h.box.memory.readU32(0x4700), 0);
    assert.equal(h.device(device, 'SetLightState', [D3DLIGHTSTATE.MATERIAL, handle]), D3D_OK);
    h.device(device, 'GetLightState', [D3DLIGHTSTATE.MATERIAL, 0x4700]);
    assert.equal(h.box.memory.readU32(0x4700), handle);

    const viewport = h.addViewport(d3d, device);
    assert.equal(h.viewport(viewport, 'SetBackground', [handle]), D3D_OK);
    assert.equal(h.viewport(viewport, 'SetBackground', [0]), DDERR_INVALIDPARAMS >>> 0);
    assert.equal(h.viewport(viewport, 'GetBackground', [0x4700, 0x4704]), D3D_OK);
    assert.deepEqual([h.box.memory.readU32(0x4700), h.box.memory.readU32(0x4704)], [handle, 1]);

    assert.equal(h.release(material), 0);
    assert.equal(h.release(viewport), 1, 'the device holds the viewport');
    assert.equal(h.release(device), 0);
    h.release(target);
    h.release(d3d);
    h.release(ddraw);
    h.assertAllReleased();
});

// --- finding and enumerating devices ---

test('FindDevice checks both sizes, finds by GUID or hardware, and ignores the colour model', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const d3d = h.direct3D(ddraw);
    const search = 0x6000;
    const result = 0x6100;
    const fullResult = D3DFINDDEVICERESULT.ddHwDesc + 2 * D3DDEVICEDESC.SIZE;
    /** @param {number} resultSize @param {number} flags @param {string} [guid] */
    const find = (resultSize, flags, guid)=>{
        h.box.bytes.fill(0, search, search + D3DFINDDEVICESEARCH.SIZE);
        h.box.bytes.fill(0, result, result + fullResult + 4);
        h.box.memory.writeU32(search, D3DFINDDEVICESEARCH.SIZE);
        h.box.memory.writeU32(search + D3DFINDDEVICESEARCH.dwFlags, flags);
        if (guid)
        {
            h.box.putGuid(search + D3DFINDDEVICESEARCH.guid, guid);
        }
        h.box.memory.writeU32(result, resultSize);
        return h.d3d(d3d, 'FindDevice', [search, result]);
    };
    const hwSize = ()=>h.box.memory.readU32(result + D3DFINDDEVICERESULT.ddHwDesc);

    assert.equal(h.d3d(d3d, 'FindDevice', [0, 0]), DDERR_INVALIDPARAMS >>> 0);
    assert.equal(h.d3d(d3d, 'FindDevice', [0, result]), DDERR_INVALIDPARAMS >>> 0);
    assert.equal(find(fullResult, 0), D3D_OK);
    assert.equal(hwSize(), D3DDEVICEDESC.SIZE);
    assert.equal(h.box.memory.readU32(result + D3DFINDDEVICERESULT.ddHwDesc
        + D3DDEVICEDESC.SIZE), D3DDEVICEDESC.SIZE, 'and the software description\'s');
    assert.equal(find(fullResult + 1, 0), DDERR_INVALIDPARAMS >>> 0);
    h.box.memory.writeU32(search, 0);
    assert.equal(h.d3d(d3d, 'FindDevice', [search, result]), DDERR_INVALIDPARAMS >>> 0);

    // A result laid out for an older header: its descriptions sit where
    // that size puts them, and each still says this version's size.
    const v1 = D3DFINDDEVICERESULT.ddHwDesc + 2 * D3DDEVICEDESC.SIZE_V1;
    assert.equal(find(v1, 0), D3D_OK);
    assert.equal(hwSize(), D3DDEVICEDESC.SIZE);
    assert.equal(h.box.memory.readU32(result + D3DFINDDEVICERESULT.ddHwDesc
        + D3DDEVICEDESC.SIZE_V1), D3DDEVICEDESC.SIZE);
    assert.equal(h.box.memory.readU32(result + v1), 0, 'nothing past the smaller result');

    for (const [guid, expected] of /** @type {const} */ ([
        [IID_IDirect3D, DDERR_NOTFOUND], [DEVICE_IDS.RAMP, DDERR_NOTFOUND],
        [DEVICE_IDS.RGB, D3D_OK], [DEVICE_IDS.HAL, D3D_OK], [DEVICE_IDS.MMX, DDERR_NOTFOUND],
        [DEVICE_IDS.REF, DDERR_NOTFOUND], [DEVICE_IDS.TNLHAL, DDERR_NOTFOUND],
        [DEVICE_IDS.NULL, DDERR_NOTFOUND],
    ]))
    {
        assert.equal(find(fullResult, D3DFDS_GUID, guid), expected >>> 0, guid);
        assert.equal(hwSize(), expected === D3D_OK ? D3DDEVICEDESC.SIZE : 0,
            'a device not found writes no description');
    }
    assert.equal(find(fullResult, D3DFDS_GUID, DEVICE_IDS.HAL), D3D_OK);
    assert.deepEqual([...h.box.bytes.slice(result + D3DFINDDEVICERESULT.guid,
        result + D3DFINDDEVICERESULT.guid + 16)], [...guidBytes(DEVICE_IDS.HAL)]);
    assert.equal(find(fullResult, 1), D3D_OK, 'D3DFDS_COLORMODEL alone finds a device');

    h.release(d3d);
    h.release(ddraw);
    h.assertAllReleased();
});

test('EnumDevices names the software device and then the hardware one', async()=>{
    const h = seamed((box, [guid, text, name, hal, hel])=>{
        const at = (/** @type {number} */ base, /** @type {number} */ offset)=>
            box.memory.readU32(base + offset);
        return {
            guid: [...box.bytes.slice(guid, guid + 16)],
            text: box.stringAt(text),
            name: box.stringAt(name),
            sizes: [at(hal, 0), at(hel, 0)],
            nested: [at(hal, 0x10), at(hal, 0x1c), at(hal, D3DDEVICEDESC.dpcLineCaps),
                at(hal, D3DDEVICEDESC.dpcTriCaps)],
            halFlags: at(hal, D3DDEVICEDESC.dwFlags),
            halCaps: at(hal, D3DDEVICEDESC.dwDevCaps),
            helFlags: at(hel, D3DDEVICEDESC.dwFlags),
            helCaps: at(hel, D3DDEVICEDESC.dwDevCaps),
            helModel: at(hel, D3DDEVICEDESC.dcmColorModel),
            helTexture: at(hel, D3DDEVICEDESC.dpcTriCaps + D3DPRIMCAPS.dwTextureCaps),
            helVertices: at(hel, D3DDEVICEDESC.dwMaxVertexCount),
            halVertices: at(hal, D3DDEVICEDESC.dwMaxVertexCount),
        };
    });
    const ddraw = h.create4();
    const d3d = h.direct3D(ddraw);
    assert.equal(h.d3d(d3d, 'EnumDevices', [0, 0]), DDERR_INVALIDPARAMS >>> 0);
    assert.equal(await h.box.callRaw(d3d, slot(IDIRECT3D3_SLOTS, 'EnumDevices'), [0x1234, 0x77]),
        D3D_OK);
    const seen = h.callbacks.map(call=>call.seen);
    assert.deepEqual(seen.map(device=>device.name), ['RGB Emulation', 'Direct3D HAL']);
    assert.deepEqual(seen[0].guid, [...guidBytes(DEVICE_IDS.RGB)]);
    assert.equal(h.callbacks[0].args[5], 0x77, 'the context travels last');
    for (const device of seen)
    {
        assert.deepEqual(device.sizes, [D3DDEVICEDESC.SIZE, D3DDEVICEDESC.SIZE]);
        assert.deepEqual(device.nested, [8, 16, D3DPRIMCAPS.SIZE, D3DPRIMCAPS.SIZE],
            'even an empty description carries its parts\' sizes');
    }
    const [rgb, hal] = seen;
    assert.equal(rgb.halFlags, 0, 'the software device has no hardware side');
    assert.equal(rgb.helModel, 2, 'D3DCOLOR_RGB');
    assert.equal(rgb.helCaps & (D3DDEVCAPS_HWRASTERIZATION | D3DDEVCAPS_DRAWPRIMITIVES2EX), 0);
    assert.equal(rgb.helTexture & D3DPTEXTURECAPS_POW2, D3DPTEXTURECAPS_POW2);
    assert.notEqual(hal.halFlags, 0);
    assert.equal(hal.halCaps & D3DDEVCAPS_DRAWPRIMITIVES2EX, D3DDEVCAPS_DRAWPRIMITIVES2EX);
    assert.equal(hal.helModel, 0, 'the hardware device\'s software side reports little');
    assert.equal(hal.helVertices, hal.halVertices);

    h.release(d3d);
    h.release(ddraw);
    h.assertAllReleased();
});

test('GetCaps writes each description as large as its caller said, and GetStats counts', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const { device, target } = h.createDevice(ddraw);
    const hal = 0x6000;
    const hel = 0x6200;
    h.box.bytes.fill(0xcd, hal, hal + 0x400);
    h.box.memory.writeU32(hal, D3DDEVICEDESC.SIZE_V2);
    h.box.memory.writeU32(hel, D3DDEVICEDESC.SIZE);
    assert.equal(h.device(device, 'GetCaps', [hal, hel]), D3D_OK);
    assert.equal(h.box.memory.readU32(hal), D3DDEVICEDESC.SIZE_V2, 'the size is the caller\'s');
    assert.equal(h.box.memory.readU32(hal + D3DDEVICEDESC.dwDevCaps)
        & D3DDEVCAPS_HWRASTERIZATION, D3DDEVCAPS_HWRASTERIZATION);
    assert.equal(h.box.bytes[hal + D3DDEVICEDESC.SIZE_V2], 0xcd, 'and nothing past it');
    h.box.memory.writeU32(hal, D3DDEVICEDESC.SIZE + 4);
    assert.equal(h.device(device, 'GetCaps', [hal, hel]), DDERR_INVALIDPARAMS >>> 0);
    assert.equal(h.device(device, 'GetCaps', [0, hel]), DDERR_INVALIDPARAMS >>> 0);

    const d3d = (()=>{
        h.device(device, 'GetDirect3D', [0x4500]);
        return h.box.memory.readU32(0x4500);
    })();
    const viewport = h.addViewport(d3d, device);
    h.device(device, 'SetCurrentViewport', [viewport]);
    const vertices = 0x7000;
    h.box.bytes.fill(0, vertices, vertices + 4 * 24);
    assert.equal(h.device(device, 'DrawPrimitive', [D3DPT.TRIANGLESTRIP,
        FVF.XYZRHW | FVF.DIFFUSE | FVF.SPECULAR, vertices, 4, 0]), D3D_OK,
    'outside a scene: the draw was read and handed down, and drawn');
    h.device(device, 'BeginScene');
    assert.equal(h.device(device, 'DrawPrimitive', [D3DPT.TRIANGLESTRIP,
        FVF.XYZRHW | FVF.DIFFUSE | FVF.SPECULAR, vertices, 4, 0]), D3D_OK);
    h.device(device, 'EndScene');
    const stats = 0x6400;
    h.box.memory.writeU32(stats, 0);
    assert.equal(h.device(device, 'GetStats', [stats]), DDERR_INVALIDPARAMS >>> 0);
    h.box.memory.writeU32(stats, D3DSTATS.SIZE);
    assert.equal(h.device(device, 'GetStats', [stats]), D3D_OK);
    // Both strips, the one outside the scene too.
    assert.equal(h.box.memory.readU32(stats + D3DSTATS.dwTrianglesDrawn), 4);
    assert.equal(h.box.memory.readU32(stats + D3DSTATS.dwVerticesProcessed), 8);

    h.release(viewport);
    assert.equal(h.release(device), 0);
    h.release(target);
    h.release(d3d);
    h.release(ddraw);
    h.assertAllReleased();
});

// --- vertex buffers and textures ---

test('a DirectX 6 vertex buffer counts on its own and is no IDirect3DVertexBuffer7', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const { device, target } = h.createDevice(ddraw);
    h.device(device, 'GetDirect3D', [0x4500]);
    const d3d = h.box.memory.readU32(0x4500);
    const d3dCount = h.countOf(d3d);
    const deviceCount = h.countOf(device);

    const desc = 0x6000;
    h.box.bytes.fill(0, desc, desc + D3DVERTEXBUFFERDESC.SIZE);
    h.box.memory.writeU32(desc + D3DVERTEXBUFFERDESC.dwFVF, FVF.XYZ);
    h.box.memory.writeU32(desc + D3DVERTEXBUFFERDESC.dwNumVertices, 4);
    assert.equal(h.d3d(d3d, 'CreateVertexBuffer', [desc, 0x4400, 0, 0]),
        DDERR_INVALIDPARAMS >>> 0, 'no size');
    h.box.memory.writeU32(desc, D3DVERTEXBUFFERDESC.SIZE);
    assert.equal(h.d3d(d3d, 'CreateVertexBuffer', [desc, 0x4400, 0, 0]), D3D_OK);
    const buffer = h.box.memory.readU32(0x4400);

    // Wine's ddraw4.c test_vb_refcount.
    assert.equal(h.countOf(d3d), d3dCount);
    assert.equal(h.countOf(device), deviceCount);
    assert.equal(h.query(buffer, IID_IDirect3DVertexBuffer).hr, DD_OK);
    h.release(buffer);
    assert.equal(h.query(buffer, IID_IDirect3DVertexBuffer7).hr, E_NOINTERFACE);
    const unknown = h.query(buffer, '{00000000-0000-0000-C000-000000000046}');
    assert.equal(unknown.pointer, buffer, 'IUnknown is the buffer\'s own pointer');
    h.release(unknown.pointer);

    const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>
        h.box.call(buffer, slot(IDIRECT3DVERTEXBUFFER_SLOTS, name), args);
    assert.equal(call('Lock', [0, 0x4600, 0x4604]), D3D_OK);
    assert.notEqual(h.box.memory.readU32(0x4600), 0);
    assert.equal(h.box.memory.readU32(0x4604), 4 * 12);
    assert.equal(call('Unlock', []), D3D_OK);

    assert.equal(h.release(buffer), 0);
    assert.equal(h.release(device), 0);
    h.release(target);
    h.release(d3d);
    h.release(ddraw);
    h.assertAllReleased();
});

test('a surface is a texture too, whose Load keeps its colour key when the source has none', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const { device, target } = h.createDevice(ddraw);
    const source = h.surface(ddraw, DDSCAPS_TEXTURE);
    const dest = h.surface(ddraw, DDSCAPS_TEXTURE);
    const sourceTexture = h.query(source, IID_IDirect3DTexture2).pointer;
    const destTexture = h.query(dest, IID_IDirect3DTexture2).pointer;
    assert.notEqual(destTexture, 0);
    assert.equal(h.countOf(dest), 2, 'the texture interface shares the surface\'s count');
    const older = h.query(dest, IID_IDirect3DTexture);
    assert.equal(older.hr, DD_OK);
    h.release(older.pointer);

    const texture = (/** @type {number} */ pointer, /** @type {string} */ name,
        /** @type {number[]} */ args)=>h.box.call(pointer, slot(IDIRECT3DTEXTURE2_SLOTS, name),
        args);
    assert.equal(texture(destTexture, 'GetHandle', [device, 0x4600]), D3D_OK);
    const handle = h.box.memory.readU32(0x4600);
    assert.notEqual(handle, 0);
    texture(destTexture, 'GetHandle', [device, 0x4600]);
    assert.equal(h.box.memory.readU32(0x4600), handle, 'one surface, one handle');

    // Wine's ddraw4.c test_texture_load_ckey.
    assert.equal(h.publisher.objectAt(sourceTexture), h.publisher.objectAt(source),
        'a pointer QueryInterface made names its object');
    const destModel = h.publisher.objectAt(dest);
    const sourceModel = h.publisher.objectAt(source);
    h.box.memory.writeU32(h.publisher.objectAt(source).buffer, 0x00123456);
    assert.equal(texture(destTexture, 'Load', [sourceTexture]), D3D_OK);
    assert.equal(h.box.memory.readU32(destModel.buffer), 0x00123456, 'the pixels came across');
    assert.equal(destModel.getColorKey(DDCKEY_SRCBLT).hr, DDERR_NOCOLORKEY);
    sourceModel.setColorKey(DDCKEY_SRCBLT, { low: 0xff00, high: 0xff00 });
    texture(destTexture, 'Load', [sourceTexture]);
    assert.equal(destModel.getColorKey(DDCKEY_SRCBLT).key.low, 0xff00);
    sourceModel.setColorKey(DDCKEY_SRCBLT, null);
    texture(destTexture, 'Load', [sourceTexture]);
    assert.equal(destModel.getColorKey(DDCKEY_SRCBLT).key?.low, 0xff00,
        'unlike IDirect3DDevice7::Load, which takes it away');

    // SetTexture takes the texture interface and GetTexture hands one back.
    assert.equal(h.device(device, 'SetTexture', [0, destTexture]), D3D_OK);
    assert.equal(h.device(device, 'GetTexture', [0, 0x4700]), D3D_OK);
    assert.equal(h.box.memory.readU32(0x4700), destTexture);
    h.release(destTexture);
    assert.equal(h.device(device, 'SetTexture', [0, 0]), D3D_OK);

    h.release(sourceTexture);
    h.release(destTexture);
    assert.equal(h.release(source), 0);
    assert.equal(h.release(dest), 0);
    assert.equal(h.release(device), 0);
    h.release(target);
    h.release(ddraw);
    h.assertAllReleased();
});

test('an IDirectDrawSurface4 still answers its own slots beside the texture ones', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const surface = h.surface(ddraw, DDSCAPS_TEXTURE);
    const at = 0x6000;
    h.box.bytes.fill(0, at, at + DDSURFACEDESC2.SIZE);
    h.box.memory.writeU32(at, DDSURFACEDESC2.SIZE);
    assert.equal(h.box.call(surface, slot(IDIRECTDRAWSURFACE4_SLOTS, 'GetSurfaceDesc'), [at]),
        DD_OK);
    assert.equal(h.release(surface), 0);
    h.release(ddraw);
    h.assertAllReleased();
});

// --- DirectX 5: IDirect3D2 and IDirect3DDevice2 (Wine's ddraw2.c) ---

test('IDirect3D2 makes a second-generation device that the third answers too', ()=>{
    const h = seamed();
    const ddraw = h.create2();
    const model = h.roots[0];
    const { d3d, target, device } = h.createDevice2(ddraw);
    assert.equal(model.refCount('IDirectDraw2'), 2, 'IDirect3D2 counts with IDirectDraw2');
    assert.equal(h.countOf(device), 1);
    assert.equal(h.query(device, IID_IDirect3DDevice3).hr, E_NOINTERFACE,
        'a second-generation device is no third');
    const unknown = h.query(device, '{00000000-0000-0000-C000-000000000046}');
    assert.equal(h.countOf(device), 2);
    h.release(unknown.pointer);

    assert.equal(h.device2(device, 'GetDirect3D', [0x4500]), D3D_OK);
    assert.equal(h.box.memory.readU32(0x4500), d3d);
    h.release(d3d);
    assert.equal(h.device2(device, 'GetRenderTarget', [0x4500]), D3D_OK);
    assert.equal(h.box.memory.readU32(0x4500), target, 'the IDirectDrawSurface it was made on');
    h.release(target);
    assert.equal(h.device2(device, 'GetRenderState', [RS_SPECULARENABLE, 0x4600]), D3D_OK);
    assert.equal(h.box.memory.readU32(0x4600), 1, 'specular starts on before the third');

    // A third-generation device answers IDirect3DDevice2, and hands back
    // through it what the second generation's tables read.
    const fourth = h.create4();
    const made = h.createDevice(fourth);
    const second = h.query(made.device, IID_IDirect3DDevice2);
    assert.equal(second.hr, DD_OK);
    assert.equal(h.countOf(made.device), 2, 'one count for both');
    assert.equal(h.device2(second.pointer, 'GetRenderTarget', [0x4500]), D3D_OK);
    const asFirst = h.box.memory.readU32(0x4500);
    assert.notEqual(asFirst, made.target, 'an IDirectDrawSurface, not the IDirectDrawSurface4');
    assert.equal(h.publisher.objectAt(asFirst), h.publisher.objectAt(made.target));
    h.release(asFirst);
    h.release(second.pointer);
    assert.equal(h.release(made.device), 0);
    h.release(made.target);
    h.release(fourth);

    assert.equal(h.release(device), 0);
    h.release(target);
    h.release(d3d);
    h.release(ddraw);
    h.assertAllReleased();
});

test('a second-generation draw names its vertices by D3DVERTEXTYPE', ()=>{
    const h = seamed();
    const ddraw = h.create2();
    const { d3d, target, device } = h.createDevice2(ddraw);
    const vertices = 0x7000;
    h.box.bytes.fill(0, vertices, vertices + 4 * 32);
    h.device2(device, 'BeginScene');
    assert.equal(h.device2(device, 'DrawPrimitive', [D3DPT.TRIANGLESTRIP, 9, vertices, 4, 0]),
        0x88760000 + 737, 'D3DERR_INVALIDVERTEXTYPE');
    for (const type of [1, 2, 3])
    {
        assert.equal(h.device2(device, 'DrawPrimitive', [D3DPT.TRIANGLESTRIP, type, vertices, 4,
            0]), D3D_OK, `D3DVERTEXTYPE ${type}`);
    }
    h.device2(device, 'EndScene');
    const stats = 0x6400;
    h.box.memory.writeU32(stats, D3DSTATS.SIZE);
    h.device2(device, 'GetStats', [stats]);
    assert.equal(h.box.memory.readU32(stats + D3DSTATS.dwTrianglesDrawn), 6);

    assert.equal(h.release(device), 0);
    h.release(target);
    h.release(d3d);
    h.release(ddraw);
    h.assertAllReleased();
});

test('SwapTextureHandles trades the handles of two textures that both have one', ()=>{
    const h = seamed();
    const ddraw = h.create2();
    const { d3d, target, device } = h.createDevice2(ddraw);
    const texture = (/** @type {number} */ surface)=>
        h.query(surface, IID_IDirect3DTexture2).pointer;
    const handleOf = (/** @type {number} */ tex, /** @type {number} */ through)=>{
        assert.equal(h.box.call(tex, slot(IDIRECT3DTEXTURE2_SLOTS, 'GetHandle'),
            [through, 0x4600]), D3D_OK);
        return h.box.memory.readU32(0x4600);
    };
    const firstSurface = h.surface2(ddraw);
    const secondSurface = h.surface2(ddraw);
    const first = texture(firstSurface);
    const second = texture(secondSurface);

    assert.equal(h.device2(device, 'SwapTextureHandles', [first, second]),
        DDERR_INVALIDPARAMS >>> 0, 'E_INVALIDARG: neither has a handle');
    const a = handleOf(first, device);
    assert.equal(h.device2(device, 'SwapTextureHandles', [first, second]),
        DDERR_INVALIDPARAMS >>> 0);

    // A handle is the texture's: another DirectDraw object's device reads the same one.
    const otherDdraw = h.create2();
    const other = h.createDevice2(otherDdraw);
    assert.equal(handleOf(first, other.device), a);
    const b = handleOf(second, device);
    assert.notEqual(a, b);
    assert.equal(h.device2(device, 'SwapTextureHandles', [first, second]), D3D_OK);
    assert.equal(handleOf(first, device), b);
    assert.equal(handleOf(second, device), a);

    assert.equal(h.device2(device, 'SetRenderState', [1, a]), D3D_OK);
    h.device2(device, 'GetRenderState', [1, 0x4700]);
    assert.equal(h.box.memory.readU32(0x4700), a);
    h.device2(device, 'SetRenderState', [1, 0]);

    h.release(first);
    h.release(second);
    assert.equal(h.release(firstSurface), 0);
    assert.equal(h.release(secondSurface), 0);
    for (const made of [other, { d3d, target, device }])
    {
        assert.equal(h.release(made.device), 0);
        h.release(made.target);
        h.release(made.d3d);
    }
    h.release(otherDdraw);
    h.release(ddraw);
    h.assertAllReleased();
});

test('IDirect3D2 describes its devices at DirectX 5\'s size, and names formats by surface',
    async()=>{
        const h = seamed((box, args)=>[...args.map(arg=>box.memory.readU32(arg)),
            // What the first argument points at, as the callback saw it.
            box.bytes.slice(args[0], args[0] + DDSURFACEDESC.SIZE)]);
        const ddraw = h.create2();
        const d3d = h.query(ddraw, IID_IDirect3D2).pointer;
        assert.equal(await h.box.callRaw(d3d, slot(IDIRECT3D2_SLOTS, 'EnumDevices'),
            [0x1234, 0]), D3D_OK);
        // The ramp emulation, the RGB one, the HAL and the MMX emulation
        // (ddraw2 test_enum_devices). The fourth and fifth arguments are the
        // two descriptions; each reads its own size first.
        assert.equal(h.callbacks.length, 4);
        assert.deepEqual(h.callbacks.map(call=>call.seen.slice(3, 5)),
            Array.from({ length: 4 }, ()=>[D3DDEVICEDESC.SIZE_V2, D3DDEVICEDESC.SIZE_V2]));

        const search = 0x6000;
        const result = 0x6100;
        h.box.bytes.fill(0, search, search + 0x300);
        h.box.memory.writeU32(search, D3DFINDDEVICESEARCH.SIZE);
        h.box.memory.writeU32(result,
            D3DFINDDEVICERESULT.ddHwDesc + 2 * D3DDEVICEDESC.SIZE_V2);
        assert.equal(h.box.call(d3d, slot(IDIRECT3D2_SLOTS, 'FindDevice'), [search, result]),
            D3D_OK);
        assert.equal(h.box.memory.readU32(result + D3DFINDDEVICERESULT.ddHwDesc),
            D3DDEVICEDESC.SIZE_V2);

        const { target, device, d3d: again } = h.createDevice2(ddraw);
        assert.equal(again, d3d);
        h.release(again);
        h.callbacks.length = 0;
        assert.equal(await h.box.callRaw(device,
            slot(IDIRECT3DDEVICE2_SLOTS, 'EnumTextureFormats'), [0x1234, 0x99]), D3D_OK);
        assert.ok(h.callbacks.length > 0);
        for (const call of h.callbacks)
        {
            const at = call.args[0];
            assert.equal(h.box.memory.readU32(at), DDSURFACEDESC.SIZE, 'a DDSURFACEDESC');
            assert.equal(h.box.memory.readU32(at + 4) & DDSD_PIXELFORMAT, DDSD_PIXELFORMAT);
            assert.equal(call.args[1], 0x99);
        }
        // Every format named is one the renderer uploads, and a program that
        // looks for alpha in sixteen bits -- 1-5-5-5 or 4-4-4-4 -- finds it.
        const named = h.callbacks.map(call=>{
            const seen = /** @type {Uint8Array} */ (call.seen.at(-1));
            const guest = bufferPort(seen);
            return d3dFormatOf(
                /** @type {any} */ (readSurfaceDesc(guest, 0, DDSURFACEDESC)).pixelFormat);
        });
        assert.ok(named.every(format=>format !== null), String(named));
        for (const wanted of [D3DFMT.A8R8G8B8, D3DFMT.X8R8G8B8, D3DFMT.R5G6B5,
            D3DFMT.X1R5G5B5, D3DFMT.A1R5G5B5, D3DFMT.A4R4G4B4])
        {
            assert.ok(named.includes(wanted), `format ${wanted} is offered`);
        }

        assert.equal(h.release(device), 0);
        h.release(target);
        h.release(d3d);
        h.release(ddraw);
        h.assertAllReleased();
    });

// --- DirectX 3: IDirect3D, the device on a surface, execute buffers (Wine's ddraw1.c) ---

/**
 * An execute buffer's instruction stream, written as ddraw1.c's emit_* helpers
 * write it: a D3DINSTRUCTION header -- opcode, operand size, count -- and
 * the operands.
 */
function instructions(){
    /** @type {number[]} */
    const bytes = [];
    const dword = (/** @type {number} */ value)=>{
        bytes.push(value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff);
    };
    const word = (/** @type {number} */ value)=>{
        bytes.push(value & 0xff, value >>> 8 & 0xff);
    };
    /** @param {number} opcode @param {number} size @param {number} count */
    const header = (opcode, size, count)=>{
        bytes.push(opcode, size);
        word(count);
    };
    const stream = {
        bytes,
        /** @param {number} state @param {number} value */
        renderState(state, value){
            header(8, 8, 1);
            dword(state);
            dword(value);
            return stream;
        },
        /** @param {number} flags @param {number} start @param {number} count */
        processVertices(flags, start, count){
            header(9, 16, 1);
            dword(flags);
            word(start);
            word(0);
            dword(count);
            dword(0);
            return stream;
        },
        /** Two triangles over vertices 0 to 3, as emit_tquad_tlist writes them. */
        quad(){
            header(3, 8, 2);
            [[0, 1, 2], [2, 3, 0]].forEach(([a, b, c])=>{
                word(a);
                word(b);
                word(c);
                word(1);
            });
            return stream;
        },
        /** @param {number} offset  Zero ends the run. */
        branchAlways(offset){
            header(12, 16, 1);
            dword(0);
            dword(1);
            dword(1);
            dword(offset);
            return stream;
        },
        exit(){
            header(11, 0, 0);
            return stream;
        },
    };
    return stream;
}

test('IDirect3D is a query away from IDirectDraw, makes no device, and initializes no twice',
    async()=>{
        const h = seamed(box=>box);
        const ddraw = h.create1();
        const d3d = h.query(ddraw, IID_IDirect3D);
        assert.equal(d3d.hr, DD_OK);
        assert.equal(h.roots[0].refCount('IDirectDraw'), 2);
        const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>
            h.box.callRaw(d3d.pointer, slot(IDIRECT3D_SLOTS, name), args);
        assert.equal(call('Initialize', [0]) >>> 0, DDERR_ALREADYINITIALIZED >>> 0,
            'ddraw1.c test_initialize');

        h.callbacks.length = 0;
        const seen = [];
        assert.equal(await call('EnumDevices', [0x1234, 0]), D3D_OK);
        for (const { args } of h.callbacks)
        {
            seen.push([h.box.memory.readU32(args[3]), h.box.memory.readU32(args[4])]);
        }
        assert.deepEqual(seen, Array.from({ length: 3 },
            ()=>[D3DDEVICEDESC.SIZE_V1, D3DDEVICEDESC.SIZE_V1]),
        'the ramp emulation, the RGB one and the HAL, at DirectX 3\'s description size');

        h.release(d3d.pointer);
        h.release(ddraw);
        h.assertAllReleased();
    });

test('each version lists and finds its own devices: the ramp emulation before IDirect3D3, the'
    + ' MMX one in IDirect3D2, described as Windows describes its software devices', async()=>{
    // ddraw1, ddraw2 and ddraw4 test_enum_devices and test_find_device.
    const h = seamed((box, args)=>{
        const bytes = box.bytes.slice(args[2], args[2] + 32);
        const hel = args[4];
        return { name: new TextDecoder().decode(bytes.subarray(0, bytes.indexOf(0))),
            colourModel: box.memory.readU32(hel + D3DDEVICEDESC.dcmColorModel),
            devCaps: box.memory.readU32(hel + D3DDEVICEDESC.dwDevCaps),
            flags: box.memory.readU32(hel + D3DDEVICEDESC.dwFlags) };
    });
    const versions = [
        { make: ()=>h.create1(), iid: IID_IDirect3D, slots: IDIRECT3D_SLOTS,
            size: D3DDEVICEDESC.SIZE_V1 },
        { make: ()=>h.create2(), iid: IID_IDirect3D2, slots: IDIRECT3D2_SLOTS,
            size: D3DDEVICEDESC.SIZE_V2 },
        { make: ()=>h.create4(), iid: IID_IDirect3D3, slots: IDIRECT3D3_SLOTS,
            size: D3DDEVICEDESC.SIZE },
    ];
    /** @type {any[][]} */
    const listed = [];
    /** @type {number[][]} */
    const found = [];
    for (const version of versions)
    {
        const ddraw = version.make();
        const d3d = h.query(ddraw, version.iid).pointer;
        h.callbacks.length = 0;
        assert.equal(await h.box.callRaw(d3d, slot(version.slots, 'EnumDevices'), [0x1234, 0]),
            D3D_OK);
        listed.push(h.callbacks.map(call=>call.seen));
        found.push([DEVICE_IDS.RAMP, DEVICE_IDS.MMX].map(id=>{
            const search = 0x6000;
            const result = 0x6100;
            h.box.bytes.fill(0, search, search + 0x400);
            h.box.memory.writeU32(search, D3DFINDDEVICESEARCH.SIZE);
            h.box.memory.writeU32(search + D3DFINDDEVICESEARCH.dwFlags, D3DFDS_GUID);
            h.box.putGuid(search + D3DFINDDEVICESEARCH.guid, id);
            h.box.memory.writeU32(result, D3DFINDDEVICERESULT.ddHwDesc + 2 * version.size);
            return h.box.call(d3d, slot(version.slots, 'FindDevice'), [search, result]) >>> 0;
        }));
        h.release(d3d);
        h.release(ddraw);
    }
    assert.deepEqual(listed.map(devices=>devices.map(device=>device.name)), [
        ['Ramp Emulation', 'RGB Emulation', 'Direct3D HAL'],
        ['Ramp Emulation', 'RGB Emulation', 'Direct3D HAL', 'MMX Emulation'],
        ['RGB Emulation', 'Direct3D HAL'],
    ]);
    assert.deepEqual(found, [[D3D_OK, DDERR_NOTFOUND >>> 0], [D3D_OK, D3D_OK],
        [DDERR_NOTFOUND >>> 0, DDERR_NOTFOUND >>> 0]]);
    const [ramp, rgb] = listed[1];
    assert.deepEqual([ramp.colourModel, rgb.colourModel], [1, 2], 'mono, then RGB');
    assert.deepEqual([rgb.flags, rgb.devCaps], [0x7df, 0x55b], 'before IDirect3D3');
    assert.deepEqual([listed[2][0].flags, listed[2][0].devCaps], [0x7ff, 0x551],
        'through IDirect3D3');
    h.assertAllReleased();
});

test('a matrix handle set and read back keeps a NaN\'s bits', ()=>{
    const h = seamed();
    const device = h.query(h.surface1(h.create1()), DEVICE_IDS.HAL).pointer;
    const { memory } = h.box;
    assert.equal(h.device1(device, 'CreateMatrix', [0x4600]), D3D_OK);
    const handle = memory.readU32(0x4600);
    const given = Array.from({ length: 16 }, (_, k)=>NAN_BITS[k % 4]);
    given.forEach((bits, k)=>memory.writeU32(0x6000 + k * 4, bits));
    assert.equal(h.device1(device, 'SetMatrix', [handle, 0x6000]), D3D_OK);
    assert.equal(h.device1(device, 'GetMatrix', [handle, 0x6100]), D3D_OK);
    assert.deepEqual(given.map((_, k)=>memory.readU32(0x6100 + k * 4)), given);
});

test('a surface asked for a device is one, with the surface\'s interfaces and count', ()=>{
    const h = seamed();
    const ddraw = h.create1();
    const surface = h.surface1(ddraw);
    const made = h.query(surface, DEVICE_IDS.HAL);
    assert.equal(made.hr, DD_OK);
    const device = made.pointer;
    assert.notEqual(device, surface);
    assert.equal(h.countOf(surface), 2, 'the device is the surface\'s count');

    // Wine's ddraw1.c test_device_qi: the device answers what the surface
    // answers, and no Direct3D device interface of a later generation.
    const back = h.query(device, IID_IDirectDrawSurface);
    assert.equal(back.pointer, surface);
    h.release(back.pointer);
    assert.equal(h.query(device, IID_IDirect3DTexture2).hr, DD_OK);
    h.release(surface);
    assert.notEqual(h.query(device, IID_IDirect3DDevice).hr, DD_OK);
    assert.notEqual(h.query(device, IID_IDirect3DDevice2).hr, DD_OK);

    // ddraw1.c create_device releases the surface and keeps the device.
    assert.equal(h.release(surface), 1);
    assert.equal(h.device1(device, 'GetDirect3D', [0x4500]), D3D_OK);
    const d3d = h.box.memory.readU32(0x4500);
    assert.equal(d3d, h.query(ddraw, IID_IDirect3D).pointer, 'the IDirect3D of its object');
    h.release(d3d);
    h.release(d3d);

    const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>
        h.device1(device, name, args);
    assert.equal(call('CreateMatrix', [0x4600]), D3D_OK);
    const handle = h.box.memory.readU32(0x4600);
    h.box.putFloats(0x6000, [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 1, 2, 3, 1]);
    assert.equal(call('SetMatrix', [handle, 0x6000]), D3D_OK);
    assert.equal(call('GetMatrix', [handle, 0x6100]), D3D_OK);
    assert.deepEqual(h.box.floatsAt(0x6100, 16), h.box.floatsAt(0x6000, 16));
    assert.equal(call('DeleteMatrix', [handle]), D3D_OK);
    assert.equal(call('GetMatrix', [handle, 0x6100]), 0x88760000 + 733,
        'D3DERR_MATRIX_GETDATA_FAILED');

    const model = h.publisher.objectAt(surface);
    assert.equal(h.release(device), 0);
    assert.ok(model.destroyed, 'the last reference was the device\'s, and the surface went');
    h.release(ddraw);
    h.assertAllReleased();
});

test('a surface no device could draw into refuses the device GUID with why (test_rt_caps)', ()=>{
    const h = seamed();
    const ddraw = h.create1();
    const at = 0x5000;
    /** @param {number} caps @param {any} [pixelFormat] @returns {number} a new 8x8 surface */
    const surfaceWith = (caps, pixelFormat = XRGB32)=>{
        h.box.bytes.fill(0, at, at + DDSURFACEDESC.SIZE);
        writeSurfaceDesc(h.box.services.guest, at, DDSURFACEDESC, {
            flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
            width: 8, height: 8, pitch: 0, backBufferCount: 0, mipMapCount: 0,
            caps, caps2: 0, pixelFormat,
        });
        assert.equal(h.box.call(ddraw, slot(IDIRECTDRAW_SLOTS, 'CreateSurface'),
            [at, 0x5100, 0]), DD_OK);
        return h.box.memory.readU32(0x5100);
    };

    const plain = surfaceWith(DDSCAPS_OFFSCREENPLAIN);
    const refused = h.query(plain, DEVICE_IDS.HAL);
    assert.equal(refused.hr, DDERR_INVALIDCAPS >>> 0, 'no 3DDEVICE cap: no device');
    assert.equal(refused.pointer, 0);
    assert.equal(h.query(plain, DEVICE_IDS.RGB).hr, DDERR_INVALIDCAPS >>> 0);
    assert.equal(h.countOf(plain), 1, 'a refusal takes no reference');

    const system = surfaceWith(DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN | DDSCAPS_SYSTEMMEMORY);
    assert.equal(h.query(system, DEVICE_IDS.HAL).hr, D3DERR_SURFACENOTINVIDMEM >>> 0,
        'the hardware device wants video memory');
    const software = h.query(system, DEVICE_IDS.RGB);
    assert.equal(software.hr, DD_OK, 'the software one draws into system memory');
    assert.equal(h.query(system, DEVICE_IDS.RGB).pointer, software.pointer,
        'the device made once is answered again');
    h.release(software.pointer);
    h.release(software.pointer);

    // An indexed target: only the software device of the first generation
    // takes one, and once made it is answered whatever the palette does.
    const indexed = surfaceWith(DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, Object.freeze({
        size: 0x20, flags: DDPF_PALETTEINDEXED8 | DDPF_RGB, fourCC: 0, bitCount: 8,
        redMask: 0, greenMask: 0, blueMask: 0, alphaMask: 0,
    }));
    assert.equal(h.query(indexed, DEVICE_IDS.RGB).hr, DDERR_NOPALETTEATTACHED >>> 0);
    h.box.bytes.fill(0, 0x5800, 0x5c00);
    assert.equal(h.box.call(ddraw, slot(IDIRECTDRAW_SLOTS, 'CreatePalette'),
        [DDPCAPS_8BIT, 0x5800, 0x5900, 0]), DD_OK);
    const palette = h.box.memory.readU32(0x5900);
    const setPalette = (/** @type {number} */ to)=>
        h.box.call(indexed, slot(IDIRECTDRAWSURFACE_SLOTS, 'SetPalette'), [to]);
    assert.equal(setPalette(palette), DD_OK);
    assert.equal(h.query(indexed, DEVICE_IDS.HAL).hr, DDERR_INVALIDPIXELFORMAT >>> 0);
    const onIndexed = h.query(indexed, DEVICE_IDS.RGB);
    assert.equal(onIndexed.hr, DD_OK);
    assert.equal(h.device1(onIndexed.pointer, 'CreateMatrix', [0x4600]), D3D_OK,
        'the first call makes the device');
    assert.equal(setPalette(0), DD_OK);
    assert.equal(h.query(indexed, DEVICE_IDS.RGB).hr, DD_OK, 'the device it has is answered');
    h.release(onIndexed.pointer);
    h.release(onIndexed.pointer);
    h.release(palette);
    h.release(indexed);
    h.release(plain);
    h.release(system);
    h.release(ddraw);
    h.assertAllReleased();
});

test('a material has a handle a device (test_multiple_devices)', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const first = h.createDevice(ddraw);
    const second = h.createDevice(ddraw);
    const d3d = h.direct3D(ddraw);
    const material = h.make(d3d, 'CreateMaterial');
    const handle = (/** @type {number} */ device)=>{
        assert.equal(h.box.call(material, slot(IDIRECT3DMATERIAL3_SLOTS, 'GetHandle'),
            [device, 0x6300]), D3D_OK);
        return h.box.memory.readU32(0x6300);
    };
    const one = handle(first.device);
    assert.equal(handle(first.device), one, 'asked again through one device, the same');
    assert.notEqual(handle(second.device), one, 'another through another');
    h.release(material);
    h.release(d3d);
    for (const { device, target } of [first, second])
    {
        assert.equal(h.release(device), 0);
        h.release(target);
    }
    h.release(ddraw);
    h.assertAllReleased();
});

test('IDirect3DDevice3::ComputeSphereVisibility answers in D3DVIS bits', ()=>{
    const h = seamed();
    const ddraw = h.create4();
    const { device, target } = h.createDevice(ddraw);
    h.box.putFloats(0x6000, [0, 0, 0.5]);
    h.box.putFloats(0x6100, [0.5]);
    h.box.memory.writeU32(0x6200, 0xdeadbeef);
    assert.equal(h.device(device, 'ComputeSphereVisibility', [0x6000, 0x6100, 1, 0, 0x6200]),
        D3D_OK);
    assert.equal(h.box.memory.readU32(0x6200), 0x1401,
        'crossing the frustum, its near and far sides (test_compute_sphere_visibility)');
    assert.equal(h.release(device), 0);
    h.release(target);
    h.release(ddraw);
    h.assertAllReleased();
});

test('later devices answer IDirect3DDevice too, with their own count', ()=>{
    const h = seamed();
    const fourth = h.create4();
    const { device, target } = h.createDevice(fourth);
    const first = h.query(device, IID_IDirect3DDevice);
    assert.equal(first.hr, DD_OK);
    assert.equal(h.countOf(device), 2, 'Wine\'s ddraw4.c test_device_qi');
    h.release(first.pointer);
    assert.equal(h.release(device), 0);
    h.release(target);
    h.release(fourth);

    const second = h.create2();
    const made = h.createDevice2(second);
    const again = h.query(made.device, IID_IDirect3DDevice);
    assert.equal(again.hr, DD_OK, 'ddraw2.c test_device_qi');
    h.release(again.pointer);
    assert.equal(h.release(made.device), 0);
    h.release(made.target);
    h.release(made.d3d);
    h.release(second);
    h.assertAllReleased();
});

test('an execute buffer takes its data as given, and refuses a wrong size', ()=>{
    const h = seamed();
    const ddraw = h.create1();
    const surface = h.surface1(ddraw);
    const device = h.query(surface, DEVICE_IDS.HAL).pointer;
    h.release(surface);
    const desc = 0x6000;
    h.box.bytes.fill(0, desc, desc + D3DEXECUTEBUFFERDESC.SIZE);
    h.box.memory.writeU32(desc, D3DEXECUTEBUFFERDESC.SIZE);
    h.box.memory.writeU32(desc + D3DEXECUTEBUFFERDESC.dwFlags, D3DDEB_CAPS);
    h.box.memory.writeU32(desc + D3DEXECUTEBUFFERDESC.dwBufferSize, 1024);
    assert.equal(h.device1(device, 'CreateExecuteBuffer', [desc, 0x4600, 0]),
        DDERR_INVALIDPARAMS >>> 0, 'no size named');
    h.box.memory.writeU32(desc + D3DEXECUTEBUFFERDESC.dwFlags, D3DDEB_BUFSIZE | D3DDEB_CAPS);
    h.box.memory.writeU32(desc + D3DEXECUTEBUFFERDESC.dwBufferSize, 0xfffffff0);
    assert.equal(h.device1(device, 'CreateExecuteBuffer', [desc, 0x4600, 0]),
        DDERR_OUTOFMEMORY >>> 0, 'more than there is');
    h.box.memory.writeU32(desc + D3DEXECUTEBUFFERDESC.dwBufferSize, 1024);
    assert.equal(h.device1(device, 'CreateExecuteBuffer', [desc, 0x4600, 0]), D3D_OK);
    const buffer = h.box.memory.readU32(0x4600);
    const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>
        h.box.call(buffer, slot(IDIRECT3DEXECUTEBUFFER_SLOTS, name), args);

    h.box.bytes.fill(0, desc, desc + D3DEXECUTEBUFFERDESC.SIZE);
    h.box.memory.writeU32(desc, D3DEXECUTEBUFFERDESC.SIZE);
    assert.equal(call('Lock', [desc]), D3D_OK);
    assert.notEqual(h.box.memory.readU32(desc + D3DEXECUTEBUFFERDESC.lpData), 0);
    assert.equal(h.box.memory.readU32(desc + D3DEXECUTEBUFFERDESC.dwBufferSize), 1024);
    assert.equal(call('Lock', [desc]), 0x88760000 + 714, 'D3DERR_EXECUTE_LOCKED');
    assert.equal(call('Unlock', []), D3D_OK);
    assert.equal(call('Unlock', []), 0x88760000 + 715, 'D3DERR_EXECUTE_NOT_LOCKED');

    // Wine's ddraw1.c test_execute_data.
    const data = 0x6100;
    h.box.bytes.fill(0, data, data + D3DEXECUTEDATA.SIZE + 4);
    h.box.memory.writeU32(data + D3DEXECUTEDATA.dwVertexCount, 999999);
    h.box.memory.writeU32(data + D3DEXECUTEDATA.dwInstructionLength, 10240);
    for (const size of [D3DEXECUTEDATA.SIZE - 1, D3DEXECUTEDATA.SIZE + 1])
    {
        h.box.memory.writeU32(data, size);
        assert.equal(call('SetExecuteData', [data]), DDERR_INVALIDPARAMS >>> 0);
    }
    h.box.memory.writeU32(data, D3DEXECUTEDATA.SIZE);
    assert.equal(call('SetExecuteData', [data]), D3D_OK, 'the counts are not checked');
    h.box.bytes.fill(0xaa, data, data + D3DEXECUTEDATA.SIZE);
    assert.equal(call('GetExecuteData', [data]), D3D_OK);
    assert.equal(h.box.memory.readU32(data), D3DEXECUTEDATA.SIZE);
    assert.equal(h.box.memory.readU32(data + D3DEXECUTEDATA.dwVertexCount), 999999);
    assert.equal(h.box.memory.readU32(data + D3DEXECUTEDATA.dwInstructionLength), 10240);

    assert.equal(h.release(buffer), 0);
    assert.equal(h.release(device), 0);
    h.release(ddraw);
    h.assertAllReleased();
});

test('Execute runs the instructions through its viewport, and draws nothing past the target',
    ()=>{
        const h = seamed();
        const ddraw = h.create1();
        const surface = h.surface1(ddraw);
        const device = h.query(surface, DEVICE_IDS.HAL).pointer;
        h.release(surface);
        const d3d = h.query(ddraw, IID_IDirect3D).pointer;
        const viewport = h.make1(d3d, 'CreateViewport');
        assert.equal(h.device1(device, 'AddViewport', [viewport]), D3D_OK);
        /** @param {number} x @param {number} width */
        const setViewport = (x, width)=>{
            const at = 0x6200;
            h.box.bytes.fill(0, at, at + D3DVIEWPORT.SIZE);
            h.box.memory.writeU32(at, D3DVIEWPORT.SIZE);
            h.box.memory.writeU32(at + D3DVIEWPORT.dwX, x);
            h.box.memory.writeU32(at + D3DVIEWPORT.dwWidth, width);
            h.box.memory.writeU32(at + D3DVIEWPORT.dwHeight, 8);
            h.box.putFloats(at + D3DVIEWPORT.dvScaleX, [width / 2, 4, 1, 1, 0, 1]);
            assert.equal(h.box.call(viewport, slot(IDIRECT3DVIEWPORT3_SLOTS, 'SetViewport'),
                [at]), D3D_OK, 'the first generation keeps any rectangle');
        };

        const desc = 0x6000;
        h.box.bytes.fill(0, desc, desc + D3DEXECUTEBUFFERDESC.SIZE);
        h.box.memory.writeU32(desc, D3DEXECUTEBUFFERDESC.SIZE);
        h.box.memory.writeU32(desc + D3DEXECUTEBUFFERDESC.dwFlags, D3DDEB_BUFSIZE);
        h.box.memory.writeU32(desc + D3DEXECUTEBUFFERDESC.dwBufferSize, 1024);
        h.device1(device, 'CreateExecuteBuffer', [desc, 0x4600, 0]);
        const buffer = h.box.memory.readU32(0x4600);
        const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>
            h.box.call(buffer, slot(IDIRECT3DEXECUTEBUFFER_SLOTS, name), args);
        /** @param {ReturnType<typeof instructions>} stream */
        const fill = stream=>{
            call('Lock', [desc]);
            const at = h.box.memory.readU32(desc + D3DEXECUTEBUFFERDESC.lpData);
            // Four D3DLVERTEX, a unit square: positions, a reserved dword, colours.
            h.box.bytes.fill(0, at, at + 128);
            [[-1, -1], [-1, 1], [1, 1], [1, -1]].forEach(([x, y], k)=>{
                h.box.putFloats(at + k * 32, [x, y, 0.5]);
                h.box.memory.writeU32(at + k * 32 + 16, 0xffff0000);
            });
            h.box.bytes.set(stream.bytes, at + 128);
            call('Unlock', []);
            const data = 0x6100;
            h.box.bytes.fill(0, data, data + D3DEXECUTEDATA.SIZE);
            h.box.memory.writeU32(data, D3DEXECUTEDATA.SIZE);
            h.box.memory.writeU32(data + D3DEXECUTEDATA.dwVertexCount, 4);
            h.box.memory.writeU32(data + D3DEXECUTEDATA.dwInstructionOffset, 128);
            h.box.memory.writeU32(data + D3DEXECUTEDATA.dwInstructionLength,
                stream.bytes.length);
            call('SetExecuteData', [data]);
        };
        const triangles = ()=>{
            const stats = 0x6400;
            h.box.memory.writeU32(stats, D3DSTATS.SIZE);
            h.device1(device, 'GetStats', [stats]);
            return h.box.memory.readU32(stats + D3DSTATS.dwTrianglesDrawn);
        };
        const RS_ZENABLE = 7;

        setViewport(0, 8);
        fill(instructions().renderState(RS_ZENABLE, 0).processVertices(1, 0, 4).quad().exit());
        h.device1(device, 'BeginScene');
        assert.equal(h.device1(device, 'Execute', [buffer, viewport, 1]), D3D_OK);
        assert.equal(triangles(), 2, 'the processed square, drawn as two triangles');

        setViewport(4, 8);
        assert.equal(h.device1(device, 'Execute', [buffer, viewport, 1]), D3D_OK);
        assert.equal(triangles(), 2, 'a viewport the target cannot hold draws nothing');

        setViewport(0, 8);
        fill(instructions().branchAlways(0).processVertices(1, 0, 4).quad().exit());
        assert.equal(h.device1(device, 'Execute', [buffer, viewport, 1]), D3D_OK);
        assert.equal(triangles(), 2, 'a branch with no offset ends the run (Wine\'s d3d.c)');
        // The branch is twenty bytes and the exit after it four.
        fill(instructions().branchAlways(24).exit().processVertices(1, 0, 4).quad().exit());
        assert.equal(h.device1(device, 'Execute', [buffer, viewport, 1]), D3D_OK);
        assert.equal(triangles(), 4, 'and one with an offset skips forward from itself');
        h.device1(device, 'EndScene');

        call('Lock', [desc]);
        assert.equal(h.device1(device, 'Execute', [buffer, viewport, 1]),
            0x88760000 + 714, 'a locked buffer is not run');
        call('Unlock', []);
        const stranger = h.make1(d3d, 'CreateViewport');
        assert.equal(h.device1(device, 'Execute', [buffer, stranger, 1]),
            DDERR_INVALIDPARAMS >>> 0, 'a viewport the device does not hold');

        h.release(stranger);
        assert.equal(h.release(buffer), 0);
        h.release(viewport);
        assert.equal(h.release(device), 0);
        h.release(d3d);
        h.release(ddraw);
        h.assertAllReleased();
    });

test('TransformVertices carries points onto the viewport, and says which planes cut them',
    ()=>{
        // Wine's ddraw1.c test_transform_vertices, its numbers as Windows gave them.
        const h = seamed();
        const ddraw = h.create4();
        const { device, target } = h.createDevice(ddraw, 320, 320);
        h.device(device, 'GetDirect3D', [0x4500]);
        const d3d = h.box.memory.readU32(0x4500);
        const viewport = h.make(d3d, 'CreateViewport');
        assert.equal(h.device(device, 'AddViewport', [viewport]), D3D_OK);
        const vp = 0x6000;
        /** @param {number} x @param {number} y @param {number} w @param {number} hh @param {number[]} floats */
        const setViewport = (x, y, w, hh, floats)=>{
            h.box.memory.writeU32(vp, D3DVIEWPORT.SIZE);
            [x, y, w, hh].forEach((value, index)=>h.box.memory.writeU32(vp + 4 + 4 * index, value));
            h.box.putFloats(vp + D3DVIEWPORT.dvScaleX, floats);
            assert.equal(h.viewport(viewport, 'SetViewport', [vp]), D3D_OK);
        };
        const input = 0x7000;
        const output = 0x7400;
        const homogeneous = 0x7800;
        const data = 0x7c00;
        const offscreen = 0x7d00;
        /** @param {number[][]} points  x, y, z, then five dwords */
        const put = points=>points.forEach((point, k)=>{
            h.box.putFloats(input + k * 36, point.slice(0, 4));
            point.slice(4).forEach((word, i)=>h.box.memory.writeU32(input + k * 36 + 16 + 4 * i,
                word >>> 0));
        });
        /** @param {number} count @param {number} flags */
        const transform = (count, flags)=>{
            [0x34, input, 36, output, 40, homogeneous].forEach((value, index)=>
                h.box.memory.writeU32(data + 4 * index, value));
            h.box.memory.writeU32(offscreen, 0xdeadbeef);
            assert.equal(h.viewport(viewport, 'TransformVertices', [count, data, flags,
                offscreen]), D3D_OK);
            return h.box.memory.readU32(offscreen);
        };
        /** @param {number} k */
        const out = k=>h.box.floatsAt(output + k * 40, 4);
        const near = (/** @type {number[]} */ got, /** @type {number[]} */ want)=>
            assert.ok(got.every((value, i)=>Math.abs(value - want[i]) < 1e-3),
                `${got} against ${want}`);
        const UNCLIPPED = 2;
        const CLIPPED = 1;

        put([[0, 0, 0, 0, 1, 2, 3, 4, 5], [1, 1, 1, 8, 6, 7, 8, 9, 10],
            [-1, -1, -1, 4, 11, 12, 13, 14, 15], [0.5, 0.5, 0.5, 2, 16, 17, 18, 19, 20],
            [-0.5, -0.5, -0.5, 1, ~1, ~2, ~3, ~4, ~5], [-0.5, -0.5, 0, 0, ~6, ~7, ~8, ~9, ~0]]);
        for (let k = 0; k < 6; k++)
        {
            h.box.memory.writeU32(output + k * 40 + 32, 0xdeadbeef);
        }
        setViewport(0, 0, 256, 256, [1, 1, 256, 256, 0, 1]);
        assert.equal(transform(6, UNCLIPPED), 0, 'nothing is offscreen unclipped');
        [[128, 128, 0, 1], [129, 127, 1, 1], [127, 129, -1, 1], [128.5, 127.5, 0.5, 1],
            [127.5, 128.5, -0.5, 1], [127.5, 128.5, 0, 1]].forEach((want, k)=>near(out(k), want));
        assert.deepEqual([16, 20, 24, 28, 32].map(at=>h.box.memory.readU32(output + 40 + at)),
            [6, 7, 8, 9, 0xdeadbeef], 'four dwords carried, the rest left alone');

        setViewport(0, 0, 256, 256, [5, 5, 256, 256, -25, 60]);
        transform(6, UNCLIPPED);
        near(out(1), [133, 123, 1, 1]);
        near(out(3), [130.5, 125.5, 0.5, 1]);
        setViewport(10, 20, 256, 256, [5, 5, 256, 256, -25, 60]);
        transform(6, UNCLIPPED);
        near(out(0), [138, 148, 0, 1]);
        near(out(2), [133, 153, -1, 1]);

        assert.equal(transform(6, CLIPPED), 0);
        /** @param {number} k */
        const hv = k=>[h.box.memory.readU32(homogeneous + k * 16),
            ...h.box.floatsAt(homogeneous + k * 16 + 4, 3)];
        assert.deepEqual(hv(2)[0], 0x10, 'behind the front plane');
        near(hv(2).slice(1), [-1, -1, -1]);
        assert.deepEqual(hv(1), [0, 1, 1, 1]);

        put([[25.59, 25.59, 1, 0, 1, 2, 3, 4, 5], [25.61, 25.61, 1.01, 0, 1, 2, 3, 4, 5],
            [-25.59, -25.59, 0, 0, 1, 2, 3, 4, 5], [-25.61, -25.61, -0.01, 0, 1, 2, 3, 4, 5]]);
        transform(4, CLIPPED);
        assert.deepEqual([0, 1, 2, 3].map(k=>hv(k)[0]), [0, 0x2 | 0x20 | 0x4, 0, 0x1 | 0x8 | 0x10]);
        // Wine's 1000 high on a first-generation device; 300 on this one, y still inside.
        setViewport(0, 0, 10, 300, [5, 5, 256, 256, -25, 60]);
        transform(4, CLIPPED);
        assert.deepEqual([0, 1, 2, 3].map(k=>hv(k)[0]), [0x2, 0x2 | 0x20, 0x1, 0x1 | 0x10]);

        // The offscreen word is the AND of every point's planes.
        setViewport(0, 0, 5, 5, [10000, 10000, 256, 256, -25, 60]);
        assert.equal(transform(1, UNCLIPPED), 0);
        assert.equal(transform(1, CLIPPED), 0x2 | 0x4);
        assert.equal(transform(2, CLIPPED), 0x2 | 0x4);
        assert.equal(transform(3, CLIPPED), 0);

        h.box.memory.writeU32(data, 0x30);
        assert.equal(h.viewport(viewport, 'TransformVertices', [1, data, CLIPPED, offscreen]),
            DDERR_INVALIDPARAMS >>> 0, 'a structure of another size');
        h.box.memory.writeU32(data, 0x34);
        assert.equal(h.viewport(viewport, 'TransformVertices', [1, data, 0, offscreen]),
            DDERR_INVALIDPARAMS >>> 0, 'no clipping flag');

        assert.equal(h.device(device, 'DeleteViewport', [viewport]), D3D_OK);
        assert.equal(h.release(viewport), 0);
        h.release(device);
        h.release(target);
        h.release(d3d);
        h.release(ddraw);
        h.assertAllReleased();
    });

test('a texture with a palette is loaded only into one that has a palette', ()=>{
    // Wine's d3d TextureLoadTest.
    const h = seamed();
    const ddraw = h.create4();
    const [source, dest] = [h.surface(ddraw, DDSCAPS_TEXTURE), h.surface(ddraw, DDSCAPS_TEXTURE)];
    const [from, to] = [source, dest].map(at=>h.query(at, IID_IDirect3DTexture2).pointer);
    const load = ()=>h.box.call(to, slot(IDIRECT3DTEXTURE2_SLOTS, 'Load'), [from]) >>> 0;
    const palette = { entries: new Array(256).fill(0), setEntries(){} };
    Object.defineProperty(h.publisher.objectAt(source), 'palette', { value: palette });
    assert.equal(load(), 0x8876023c, 'DDERR_NOPALETTEATTACHED');
    Object.defineProperty(h.publisher.objectAt(dest), 'palette', { value: palette });
    assert.equal(load(), D3D_OK);
});

const D16 = { size: 0x20, flags: DDPF_ZBUFFER, fourCC: 0, bitCount: 16, redMask: 0,
    greenMask: 0xffff, blueMask: 0, alphaMask: 0 };

test('a viewport with a background depth clears depth to that picture, within the rectangle', ()=>{
    // IDirect3DViewport3::SetBackgroundDepth2 and ::Clear, DirectX 6 SDK: a game over painted
    // rooms hides its figures behind what is painted.
    const h = seamed();
    const ddraw = h.create4();
    const { device, target } = h.createDevice(ddraw);
    h.device(device, 'GetDirect3D', [0x4500]);
    const viewport = h.addViewport(h.box.memory.readU32(0x4500), device);
    const [zbuffer, painted] = [1, 2].map(()=>h.surface(ddraw, DDSCAPS_ZBUFFER, D16));
    const [depth, picture] = [zbuffer, painted].map(at=>h.publisher.objectAt(at));
    assert.equal(h.publisher.objectAt(target).addAttachedSurface(depth), DD_OK);
    const row = (/** @type {any} */ surface, /** @type {number} */ y)=>new Uint16Array(
        h.box.bytes.slice(surface.buffer + y * surface.pitch,
            surface.buffer + y * surface.pitch + 16).buffer);
    for (let k = 0; k < 64; k++)
    {
        h.box.services.guest.set16(picture.buffer + (k >> 3) * picture.pitch + (k & 7) * 2, k + 1);
    }
    h.box.bytes.fill(0xee, depth.buffer, depth.buffer + depth.pitch * 8);
    const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>h.box.call(viewport,
        slot(IDIRECT3DVIEWPORT3_SLOTS, name), args);
    [1, 2, 5, 8].forEach((value, k)=>h.box.memory.writeU32(0x6100 + 4 * k, value));
    const uniqueness = depth.uniquenessValue();
    assert.equal(call('Clear', [1, 0x6100, D3DCLEAR.ZBUFFER]), D3D_OK);
    assert.deepEqual([...row(depth, 3)], new Array(8).fill(0xeeee), 'none set: the device clears');

    assert.equal(call('SetBackgroundDepth2', [painted]), D3D_OK);
    assert.equal(call('Clear', [1, 0x6100, D3DCLEAR.ZBUFFER]), D3D_OK);
    assert.deepEqual([...row(depth, 1)], new Array(8).fill(0xeeee), 'above the rectangle');
    assert.deepEqual([...row(depth, 3)], [0xeeee, 26, 27, 28, 29, 0xeeee, 0xeeee, 0xeeee]);
    assert.ok(depth.uniquenessValue() > uniqueness, 'the renderer hears of it');
});
