/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Direct3D 9 seam, driven the way a guest drives it: through the bridge's
 * own vtable publisher, by slot number, over a flat buffer standing in for
 * guest memory.
 *
 * What is checked is translation and nothing else -- the object model behind
 * it has its own tests. A structure is read and written at the offsets the
 * header gives, an out-parameter is written when the call succeeded and left
 * alone or cleared when it failed as the method documents, an interface
 * handed back is the same pointer the program already holds where the object
 * is the same object, and a call this build cannot honour says so.
 */

import '../../../../scripts/guest-code/loaded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRooms } from '../device-rooms.fixture.js';
import { createVtables } from '../../bridge/internal/vtable.js';
import { createCountCells, createPublisher } from './com.js';
import { createDirect3D9Seam } from './d3d9.js';
import {
    BUFFER, COUNT_STATE, DRAW, FLAG_DRAW_STALE, FLAG_STALE, POLLS_BETWEEN, QUERY, SHADOW, SURFACE,
    storeCount,
    transformSlot,
} from './block.js';
import * as guestCode from './inguest.js';
import { FPU_SETUP } from './fpu.js';
import { commandSlot } from '../d3d9/commands.js';
import { ADAPTER_GUID } from './adapter.js';
import {
    D3DDISPLAYMODE, D3DLOCKED_BOX, D3DLOCKED_RECT, D3DPRESENT_PARAMETERS9, createFields,
} from './structs.js';
import {
    D3DADAPTER_IDENTIFIER9, D3DADAPTER_IDENTIFIER9_FIELDS, D3DCAPS9, D3DDISPLAYMODEEX,
    D3DDISPLAYMODEFILTER, D3DSURFACE_DESC9, D3DVERTEXELEMENT9, D3DVIEWPORT9, D3DVOLUME_DESC9,
} from '../d3d9/structs.js';
import {
    IDIRECT3D9_SLOTS, IDIRECT3DCUBETEXTURE9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DQUERY9_SLOTS,
    IDIRECT3DSHADER9_SLOTS,
    IDIRECT3DSTATEBLOCK9_SLOTS, IDIRECT3DSURFACE9_SLOTS, IDIRECT3DSWAPCHAIN9_SLOTS,
    IDIRECT3DTEXTURE9_SLOTS, IDIRECT3DINDEXBUFFER9_SLOTS, IDIRECT3DVERTEXBUFFER9_SLOTS,
    IDIRECT3DVERTEXDECLARATION9_SLOTS, IDIRECT3DVOLUME9_SLOTS, IDIRECT3DVOLUMETEXTURE9_SLOTS,
    IDIRECT3D9EX_SLOTS, IDIRECT3DDEVICE9EX_SLOTS, IDIRECT3DSWAPCHAIN9EX_SLOTS, IID_IDirect3D9,
    IID_IDirect3D9Ex, IID_IDirect3DDevice9Ex, IID_IDirect3DSwapChain9Ex,
} from '../d3d9/interfaces.js';
import { guidBytes } from '../../../system/guid.js';
import { D3DCREATE, D3DDEVTYPE, D3DQUERYTYPE, createDirect3D9 } from '../d3d9/device.js';
import { D3DFMT, D3DPOOL, D3DRS } from '../d3d9/constants.js';
import { D3DTSS } from '../d3d8/constants.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from '../d3d9/declaration.js';
import { END_TOKEN, SHADER_KIND, versionToken } from '../d3d9/shader.js';
import { displayModes, refreshOf } from '../../win32/user32/display.js';
import { createSystemFunctions } from '../../win32/user32/system.js';
import { guestOver } from '../../win32/common/guest.fixture.js';
import { withPointers } from '../../memory/pointers.fixture.js';
import { reusingHeap } from './heap.fixture.js';
import { stagingRun } from './staging.fixture.js';
import { videoCard } from '../../win32/devices.js';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DERR_NOTAVAILABLE = 0x8876086a;
const E_NOTIMPL = 0x80004001;
/** A query whose answer is not ready yet. */
const S_FALSE = 1;
const E_NOINTERFACE = 0x80004002;

/** The Ex interfaces' slots, the base interface's first. */
const EX_ROOT_SLOTS = [...IDIRECT3D9_SLOTS, ...IDIRECT3D9EX_SLOTS];
const EX_DEVICE_SLOTS = [...IDIRECT3DDEVICE9_SLOTS, ...IDIRECT3DDEVICE9EX_SLOTS];
const EX_CHAIN_SLOTS = [...IDIRECT3DSWAPCHAIN9_SLOTS, ...IDIRECT3DSWAPCHAIN9EX_SLOTS];

const SCREEN = { width: 800, height: 600, bitsPerPixel: 32, displayWidth: 1280,
    displayHeight: 1024 };
const HWND = 0x00010044;
const DEVICE_STORAGE = 0x40000000;
/** A page past 4 GiB, where a 64-bit process's arguments may lie. */
const PAST_4G = 2 ** 32 + 0x10000;

/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slot = (slots, name)=>{
    const index = slots.findIndex(([entry])=>entry === name);
    assert.ok(index >= 0, `${name} is a slot`);
    return 3 + index;
};

/** A flat address space with the bridge's vtable publisher over it. */
function machine(){
    const low = new Uint8Array(4 << 20);
    const high = new Uint8Array(8 << 20);
    const past4g = new Uint8Array(0x1000);
    // Above every address a test writes its own arguments and answers at, so
    // that what the seam allocates -- its routines, blocks and rings -- never
    // lies under one, however many routines it places.
    let next = 0x10000;

    /** @param {number} address */
    const block = address=>(address >= PAST_4G ? { bytes: past4g, at: address - PAST_4G }
        : address >= DEVICE_STORAGE ? { bytes: high, at: address - DEVICE_STORAGE }
            : { bytes: low, at: address });

    /** @param {number} address @param {number} length */
    const readBytes = (address, length)=>{
        const where = block(address);
        return where.bytes.slice(where.at, where.at + length);
    };

    /** @param {number} address @param {Uint8Array} value */
    const writeBytes = (address, value)=>{
        const where = block(address);
        where.bytes.set(value, where.at);
    };

    const memory = withPointers({ run: stagingRun,
        readBytes,
        writeBytes,
        /** @param {number} address */
        readU32: address=>{
            const b = readBytes(address, 4);
            return (b[0] | b[1] << 8 | b[2] << 16 | b[3] << 24) >>> 0;
        },
        /** @param {number} address @param {number} value */
        writeU32: (address, value)=>writeBytes(address, new Uint8Array([
            value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff,
        ])),
    });

    /** @type {Map<number, any>} */
    const registered = new Map();
    let nextTrap = 1;
    /** @param {number} size */
    const allocate = size=>{
        const at = next;
        next += size + 16 & ~15;
        return at;
    };
    const vtables = createVtables({
        memory,
        /** @param {string} name @param {any} fn */
        register: (name, fn)=>{
            const id = nextTrap++;
            registered.set(id, { name, fn });
            return id;
        },
        heap: reusingHeap(allocate),
    });

    /**
     * A slot's trap: itself, or where the guest routine CreateDevice's slot holds
     * (`fpu.js`) goes on to.
     *
     * @param {number} at
     */
    const trapOf = at=>(registered.has(at) || memory.readU32(at) !== FPU_SETUP.HEAD ? at
        : (at + FPU_SETUP.LENGTH + (memory.readU32(at + FPU_SETUP.JUMP) | 0)) >>> 0);

    return {
        memory,
        /** The first four megabytes, as words: what a side sharing guest memory writes into. */
        words: new Int32Array(low.buffer),
        services: withPointers({ run: stagingRun, readMemory: readBytes, writeMemory: writeBytes }),
        /** @param {any} object @param {string} id */
        publishInterface: (object, id)=>vtables.publish(object, id),
        /** @param {any} object @param {string} id */
        unpublishInterface: (object, id)=>vtables.unpublish(object, id),

        /** @param {number} pointer @param {number} index @param {number[]} args */
        call(pointer, index, args = []){
            const table = memory.readU32(pointer);
            const entry = registered.get(trapOf(memory.readU32(table + index * 4)));
            assert.ok(entry, `slot ${index} has an implementation`);
            return entry.fn.handler([pointer, ...args]) >>> 0;
        },

        /**
         * The slot's answer as the bridge sees it: a number, or the promise
         * it suspends the caller on.
         *
         * @param {number} pointer @param {number} index @param {number[]} args
         * @returns {number | Promise<number>}
         */
        callRaw(pointer, index, args = []){
            const table = memory.readU32(pointer);
            const entry = registered.get(trapOf(memory.readU32(table + index * 4)));
            assert.ok(entry, `slot ${index} has an implementation`);
            return entry.fn.handler([pointer, ...args]);
        },

        /** @param {number} pointer @param {number} index */
        argBytesOf(pointer, index){
            const table = memory.readU32(pointer);
            return registered.get(trapOf(memory.readU32(table + index * 4))).fn.argBytes;
        },

        /**
         * Whether a slot holds guest code rather than a trap.
         *
         * @param {number} pointer @param {number} index
         */
        isGuest: (pointer, index)=>!registered.has(memory.readU32(memory.readU32(pointer)
            + index * 4)),

        /**
         * The host's path of a method whose slot holds guest code: the trap
         * the guest routine falls back to, found by its name.
         *
         * @param {number} pointer @param {string} name @param {number[]} args
         */
        trap(pointer, name, args = []){
            const entry = [...registered.values()].find(one=>one.name.endsWith(`}::${name}`));
            assert.ok(entry, `${name} has a trap`);
            return entry.fn.handler([pointer, ...args]) >>> 0;
        },
        allocate,
        /**
         * The host's path of a method, whether its slot holds guest code or the trap.
         *
         * @param {number} pointer @param {string} name @param {number[]} [args]
         */
        host(pointer, name, args = []){
            const first = registered.get(trapOf(memory.readU32(memory.readU32(pointer))));
            const wanted = first.name.replace(/::.*/, `::${name}`);
            const entry = [...registered.values()].find(one=>one.name === wanted);
            assert.ok(entry, wanted);
            return entry.fn.handler([pointer, ...args]) >>> 0;
        },
        /** How far its heap has been given out. */
        used: ()=>next,
    };
}

/**
 * The seam over a root, as the entry point would publish it.
 *
 * @param {{ caps?: object, shadow?: boolean,
 *           windowClientSize?: ((window: number) => { width: number,
 *               height: number } | null) | null,
 *           screen?: typeof SCREEN & { refresh?: number }, paced?: boolean,
 *           traps?: Set<string>, windowShown?: (window: number) => boolean }} [options]
 *     `screen` the display, its rate among it; `paced` a Present's wait counted; `traps`
 *     the guest routines kept as traps, by name or group; `windowShown` the windows the
 *     desktop shows
 */
function seamed(options = {}){
    const box = machine();
    /** @type {string[]} */
    const divergences = [];
    /** @type {(number | boolean | string | undefined)[][]} */
    const resolutions = [];
    const publisher = createPublisher({ publishInterface: box.publishInterface,
        unpublishInterface: box.unpublishInterface,
        cells: options.shadow
            ? createCountCells({ allocate: box.allocate, memory: box.memory }) : undefined });
    // One measurable window, so a size asked for as zero has a client area to
    // be answered with; a test that wants the unmeasurable path passes null.
    /** @param {number} window */
    const measure = window=>{
        return window === HWND ? { width: 640, height: 480 } : null;
    };
    const windowClientSize = options.windowClientSize ?? measure;
    /** The display's clock, which a test moves. */
    const clock = { time: 0 };
    /** Device contexts handed out over surfaces, by handle. @type {Map<number, any>} */
    const dcs = new Map();
    const seam = createDirect3D9Seam({
        publisher,
        memory: box.services,
        gdi: {
            /** @param {any} attributes */
            createSurfaceDc: attributes=>{
                const handle = 0x7700 + dcs.size;
                dcs.set(handle, attributes);
                return handle;
            },
            /** @param {number} handle */
            deleteSurfaceDc: handle=>{
                dcs.delete(handle);
            },
        },
        screen: ()=>options.screen ?? SCREEN,
        now: ()=>clock.time,
        // The display's rate as the assembled seams take it, and a Present's
        // wait answered at once, counted by the queue.
        refresh: ()=>refreshOf(options.screen ?? { refresh: undefined }),
        waitUntil: options.paced ? (/** @type {number} */ deadline,
            /** @type {number | Promise<number>} */ hr)=>hr : undefined,
        windowClientSize,
        windowShown: options.windowShown,
        /** @param {string} api @param {string} detail */
        divergence: (api, detail)=>divergences.push(`${api}: ${detail}`),
        /** @param {number} w @param {number} h
         *  @param {{ window?: number, fullscreen?: boolean, announce?: boolean }} [where] */
        resolution: (w, h, where)=>resolutions.push(where?.announce
            ? [w, h, where?.window, where?.fullscreen, 'announced']
            : [w, h, where?.window, where?.fullscreen]),
        card: videoCard({ vendor: 'nvidia' }),
        allocate: options.shadow ? box.allocate : undefined,
        traps: options.traps,
    });
    // The device reports its own divergences: the assembling caller hands
    // the same sink to both, and so does this.
    const root = createDirect3D9({ ...deviceRooms(), ...options.caps,
        /** @param {string} api @param {string} detail */
        divergence: (api, detail)=>divergences.push(`${api}: ${detail}`),
    });
    const fields = createFields(box.services);

    return {
        box,
        fields,
        clock,
        dcs,
        publisher,
        seam,
        root,
        divergences,
        resolutions,
        create: ()=>seam.publishRoot(root),
        /**
         * @param {number} pointer
         * @param {Record<string, number>} parameters
         * @param {number} [behaviour]
         */
        createDevice(pointer, parameters = {}, behaviour = D3DCREATE.HARDWARE_VERTEXPROCESSING){
            const at = 0x2000;
            box.services.writeMemory(at, new Uint8Array(D3DPRESENT_PARAMETERS9.SIZE));
            fields.writeStruct(at, D3DPRESENT_PARAMETERS9, {
                BackBufferWidth: 64,
                BackBufferHeight: 64,
                BackBufferFormat: D3DFMT.X8R8G8B8,
                BackBufferCount: 1,
                SwapEffect: 1,
                hDeviceWindow: HWND,
                Windowed: 1,
                ...parameters,
            });
            box.memory.writeU32(0x2100, 0xdeadbeef);
            const hr = box.call(pointer, slot(IDIRECT3D9_SLOTS, 'CreateDevice'),
                [0, D3DDEVTYPE.HAL, HWND, behaviour, at, 0x2100]);
            return { hr, device: box.memory.readU32(0x2100), parameters: at };
        },
        /**
         * A slot holding guest code is reached through the trap it falls
         * back to, the host's path of the method.
         *
         * @param {number} device @param {string} name @param {number[]} args
         */
        device: (device, name, args = [])=>(box.isGuest(device, slot(IDIRECT3DDEVICE9_SLOTS, name))
            ? box.trap(device, name, args)
            : box.call(device, slot(IDIRECT3DDEVICE9_SLOTS, name), args)),
        /** @param {number} pointer */
        release: pointer=>box.call(pointer, 2, []),
        /** @param {number} pointer */
        object: pointer=>publisher.objectAt(pointer),
    };
}

test('the floats a setter reads are read at their address whole, past 4 GiB too', ()=>{
    const h = seamed();
    const { device } = h.createDevice(h.create());
    /** @param {number} at @param {number} count */
    const floats = (at, count)=>{
        const values = Array.from({ length: count }, (unused, i)=>i * 0.25 - 1);
        h.box.services.writeMemory(at, new Uint8Array(new Float32Array(values).buffer));
        return values;
    };
    /** @param {number} at @param {number} count */
    const back = (at, count)=>[
        ...new Float32Array(h.box.services.readMemory(at, count * 4).buffer)];
    const plane = floats(PAST_4G, 4);
    const matrix = floats(PAST_4G + 0x40, 16);
    const constants = floats(PAST_4G + 0x100, 8);
    assert.equal(h.device(device, 'SetClipPlane', [0, PAST_4G]), D3D_OK);
    assert.equal(h.device(device, 'SetTransform', [256, PAST_4G + 0x40]), D3D_OK);
    assert.equal(h.device(device, 'SetVertexShaderConstantF', [3, PAST_4G + 0x100, 2]), D3D_OK);
    assert.equal(h.device(device, 'GetClipPlane', [0, 0x8000]), D3D_OK);
    assert.equal(h.device(device, 'GetTransform', [256, 0x8100]), D3D_OK);
    assert.equal(h.device(device, 'GetVertexShaderConstantF', [3, 0x8200, 2]), D3D_OK);
    assert.deepEqual(back(0x8000, 4), plane);
    assert.deepEqual(back(0x8100, 16), matrix);
    assert.deepEqual(back(0x8200, 8), constants);
});

test('a getter answers a structure as one write of every byte of it', ()=>{
    const h = seamed();
    const { device } = h.createDevice(h.create());
    /** @param {number} value */
    const f = value=>new Uint32Array(new Float32Array([value]).buffer)[0];
    /**
     * The structure a setter took, as bytes: what the getter must hand back,
     * byte for byte.
     *
     * @param {number} at @param {number[]} words
     */
    const put = (at, words)=>{
        const bytes = new Uint8Array(new Uint32Array(words).buffer);
        h.box.services.writeMemory(at, bytes);
        return bytes;
    };
    const matrix = put(0x8000, Array.from({ length: 16 }, (unused, i)=>f(i * 0.5 - 3)));
    assert.equal(h.device(device, 'SetTransform', [256, 0x8000]), D3D_OK);
    const material = put(0x8100, Array.from({ length: 17 }, (unused, i)=>f(i / 8)));
    assert.equal(h.device(device, 'SetMaterial', [0x8100]), D3D_OK);
    const light = put(0x8200, [3, ...Array.from({ length: 25 }, (unused, i)=>f(i + 0.25))]);
    assert.equal(h.device(device, 'SetLight', [2, 0x8200]), D3D_OK);
    const viewport = put(0x8400, [2, 4, 32, 16, f(0.25), f(0.75)]);
    assert.equal(h.device(device, 'SetViewport', [0x8400]), D3D_OK);
    const constants = put(0x8500, Array.from({ length: 8 }, (unused, i)=>f(i - 2.5)));
    assert.equal(h.device(device, 'SetVertexShaderConstantF', [3, 0x8500, 2]), D3D_OK);

    const writeMemory = h.box.services.writeMemory;
    /** @type {[number, number][]} */
    const writes = [];
    h.box.services.writeMemory = (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>{
        writes.push([at, bytes.length]);
        writeMemory(at, bytes);
    };
    /** @type {[string, number[], number[], Uint8Array][]} */
    const getters = [
        ['GetTransform', [256], [], matrix],
        ['GetMaterial', [], [], material],
        ['GetLight', [2], [], light],
        ['GetViewport', [], [], viewport],
        ['GetVertexShaderConstantF', [3], [2], constants],
    ];
    for (const [name, before, after, expected] of getters)
    {
        const out = 0x9000;
        writeMemory(out, new Uint8Array(expected.length).fill(0xcd));
        writes.length = 0;
        assert.equal(h.device(device, name, [...before, out, ...after]), D3D_OK);
        assert.deepEqual(writes, [[out, expected.length]], `${name}: one write, the whole answer`);
        assert.deepEqual(h.box.memory.readBytes(out, expected.length), expected,
            `${name}: the bytes the setter took`);
    }
    h.box.services.writeMemory = writeMemory;
});

test('the root makes a device and describes itself in the shape the header gives', ()=>{
    const h = seamed();
    const root = h.create();
    const { hr, device, parameters } = h.createDevice(root);
    assert.equal(hr, D3D_OK);
    assert.notEqual(device, 0);
    assert.deepEqual(h.resolutions, [], 'a windowed device takes the screen at its first frame');
    // The count a zero stood for is written back, as this version does.
    assert.equal(h.fields.readU32(parameters + D3DPRESENT_PARAMETERS9.BackBufferCount), 1);

    // The device's own vtable has every slot, at this version's argument sizes.
    assert.equal(IDIRECT3DDEVICE9_SLOTS.length, 116);
    assert.equal(h.box.argBytesOf(device, slot(IDIRECT3DDEVICE9_SLOTS, 'CreateTexture')), 36);
    assert.equal(h.box.argBytesOf(device, slot(IDIRECT3DDEVICE9_SLOTS, 'DrawIndexedPrimitive')),
        28);
    assert.equal(h.box.argBytesOf(device, slot(IDIRECT3DDEVICE9_SLOTS, 'CreateQuery')), 12);

    // The capability block: zeroed, then written; the shader versions say
    // this device runs none, and the texture limits are not zero.
    const caps = 0x3000;
    h.box.services.writeMemory(caps, new Uint8Array(D3DCAPS9.SIZE).fill(0xcd));
    assert.equal(h.device(device, 'GetDeviceCaps', [caps]), D3D_OK);
    assert.equal(h.fields.readU32(caps + D3DCAPS9.DeviceType), D3DDEVTYPE.HAL);
    assert.equal(h.fields.readU32(caps + D3DCAPS9.VertexShaderVersion), 0xfffe0300);
    assert.equal(h.fields.readU32(caps + D3DCAPS9.PixelShaderVersion), 0xffff0300);
    assert.equal(h.fields.readU32(caps + D3DCAPS9.MaxTextureWidth), 4096);
    assert.equal(h.fields.readU32(caps + D3DCAPS9.NumSimultaneousRTs), 4);
    assert.equal(h.fields.readU32(caps + D3DCAPS9.MaxPixelShader30InstructionSlots), 512,
        'the last field was written, so nothing past it was');
    assert.equal(h.fields.readF32(caps + D3DCAPS9.MaxPointSize), 64);
    assert.equal(h.device(device, 'GetDeviceCaps', [0]), D3DERR_INVALIDCALL);

    // The same block through the root, for the type asked about.
    assert.equal(h.box.call(root, slot(IDIRECT3D9_SLOTS, 'GetDeviceCaps'),
        [0, D3DDEVTYPE.REF, caps]), D3D_OK);
    assert.equal(h.fields.readU32(caps + D3DCAPS9.DeviceType), D3DDEVTYPE.REF);

    // The display mode, through both.
    const mode = 0x3200;
    assert.equal(h.device(device, 'GetDisplayMode', [0, mode]), D3D_OK);
    assert.equal(h.fields.readU32(mode + D3DDISPLAYMODE.Width), SCREEN.width);
    assert.equal(h.device(device, 'GetDisplayMode', [1, mode]), D3DERR_INVALIDCALL,
        'one swap chain');

    assert.equal(h.device(device, 'GetNumberOfSwapChains'), 1);
    assert.ok(h.device(device, 'GetAvailableTextureMem') > 0);
    assert.equal(h.device(device, 'TestCooperativeLevel'), D3D_OK);

    assert.equal(h.release(device), 0);
    assert.equal(h.object(device), null);
    h.release(root);
    assert.equal(h.root.refCount, 0);
});

test('the raster status follows the display\'s clock, which the caps say can be read', ()=>{
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    const caps = 0x3000;
    assert.equal(h.device(device, 'GetDeviceCaps', [caps]), D3D_OK);
    assert.equal(h.fields.readU32(caps + D3DCAPS9.Caps) & 0x00020000, 0x00020000,
        'D3DCAPS_READ_SCANLINE');

    const status = 0x3100;
    const read = ()=>[h.fields.readU32(status), h.fields.readU32(status + 4)];
    const period = 1000 / 60;
    h.clock.time = period / 2;
    assert.equal(h.device(device, 'GetRasterStatus', [0, status]), D3D_OK);
    assert.deepEqual(read(), [0, 328], 'half of 600 visible lines and 56 blank ones');
    h.clock.time = period - 0.1;
    assert.equal(h.device(device, 'GetRasterStatus', [0, status]), D3D_OK);
    assert.deepEqual(read(), [1, 0], 'in the blank, with the line to be ignored');
    assert.equal(h.device(device, 'GetRasterStatus', [1, status]), D3DERR_INVALIDCALL,
        'one swap chain');

    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a target made by another device is not bound', ()=>{
    // Wine's d3d9 test_render_target_device_mismatch.
    const h = seamed();
    const root = h.create();
    const first = h.createDevice(root).device;
    const second = h.createDevice(root).device;
    const out = 0x3200;
    assert.equal(h.device(second, 'CreateRenderTarget',
        [32, 16, D3DFMT.A8R8G8B8, 0, 0, 0, out, 0]), D3D_OK);
    const target = h.box.memory.readU32(out);
    assert.equal(h.device(first, 'SetRenderTarget', [0, target]), D3DERR_INVALIDCALL);
    assert.equal(h.device(first, 'SetDepthStencilSurface', [target]), D3DERR_INVALIDCALL);
    assert.equal(h.device(second, 'SetRenderTarget', [0, target]), D3D_OK);
});

test('a fullscreen device gives the display back to the registry mode at its last release', ()=>{
    // Wine's test_mode_change: whatever mode was set since, and only for a
    // device that set one.
    const h = seamed();
    const root = h.create();
    const windowed = h.createDevice(root).device;
    assert.equal(h.release(windowed), 0);
    assert.deepEqual(h.resolutions, [], 'a windowed device set no mode, and restores none');
    const { device } = h.createDevice(root, { BackBufferWidth: 640, BackBufferHeight: 480,
        Windowed: 0, hDeviceWindow: HWND });
    assert.notEqual(device, 0);
    assert.deepEqual(h.resolutions.at(-1), [640, 480, HWND, true]);
    assert.equal(h.release(device), 0);
    assert.deepEqual(h.resolutions.at(-1), [1280, 1024, undefined, undefined]);
    assert.equal(h.resolutions.length, 3, 'the mode, the window placed in it, the mode given back');
    h.release(root);
});

test('a fullscreen device names the window it takes with it', ()=>{
    // The real device places its window at the mode's size; the window is
    // named so whoever answers can do the same, and fullscreen is the signal.
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root, { BackBufferWidth: 640, BackBufferHeight: 480,
        Windowed: 0, hDeviceWindow: 0x777 });
    assert.notEqual(device, 0);
    assert.deepEqual(h.resolutions.at(-1), [640, 480, 0x777, true]);
});

test('D3DCREATE_NOWINDOWCHANGES sets the mode and leaves the window as it is', ()=>{
    // Wine's test_window_style: the device window keeps its rectangle.
    const D3DCREATE_NOWINDOWCHANGES = 0x800;
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root, { BackBufferWidth: 640, BackBufferHeight: 480,
        Windowed: 0, hDeviceWindow: 0x777 },
    D3DCREATE.HARDWARE_VERTEXPROCESSING | D3DCREATE_NOWINDOWCHANGES);
    assert.notEqual(device, 0);
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.deepEqual(h.resolutions.map(([w, hh, window])=>[w, hh, window]),
        [[640, 480, undefined], [640, 480, 0], [640, 480, 0]],
        'the mode, and no window named to place');
});

test('a fullscreen device tells its window the mode at its first frame, once', ()=>{
    // A mode switch resizes the window and the program hears WM_SIZE for it
    // once its device exists. A window already at the mode's size hears
    // nothing from the placement at creation, so the first frame says it.
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root, { BackBufferWidth: 640, BackBufferHeight: 480,
        Windowed: 0, hDeviceWindow: 0x777 });
    assert.equal(h.resolutions.length, 2, 'creation set the mode and placed the window');
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.deepEqual(h.resolutions.at(-1), [640, 480, 0x777, true, 'announced']);
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.equal(h.resolutions.length, 3, 'the second frame says nothing');

    const windowed = h.createDevice(h.create()).device;
    const before = h.resolutions.length;
    assert.equal(h.device(windowed, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.deepEqual(h.resolutions.slice(before), [[64, 64, HWND, false]],
        'a windowed device has no mode to announce: its first frame takes the screen, as a window');
});

test('a first frame through the implicit swap chain of a windowed device takes the screen too',
    ()=>{
        // A program may present through IDirect3DSwapChain9 rather than the
        // device; the frame is the device's all the same.
        const h = seamed();
        const { device } = h.createDevice(h.create());
        const out = 0x7040;
        assert.equal(h.device(device, 'GetSwapChain', [0, out]), D3D_OK);
        const chain = h.box.memory.readU32(out);
        assert.deepEqual(h.resolutions, []);
        assert.equal(h.box.call(chain, 3, [0, 0, 0, 0, 0]), D3D_OK, 'Present');
        assert.deepEqual(h.resolutions, [[64, 64, HWND, false]]);
    });

test('a reset that changes the mode names the window it presents into', ()=>{
    // Leaving fullscreen resets to the windowed size, and the window has to be
    // named then too: a window left at the mode's size leaves the program
    // clipping its cursor to a rectangle the picture no longer fills.
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    const at = 0x2200;
    /** @param {Record<string, number>} over */
    const write = over=>{
        h.box.services.writeMemory(at, new Uint8Array(D3DPRESENT_PARAMETERS9.SIZE));
        h.fields.writeStruct(at, D3DPRESENT_PARAMETERS9, {
            BackBufferWidth: 64, BackBufferHeight: 64, BackBufferFormat: D3DFMT.X8R8G8B8,
            BackBufferCount: 1, SwapEffect: 1, hDeviceWindow: HWND, Windowed: 1, ...over,
        });
    };

    write({ BackBufferWidth: 640, BackBufferHeight: 480, Windowed: 0 });
    assert.equal(h.device(device, 'Reset', [at]), D3D_OK);
    assert.deepEqual(h.resolutions.at(-1), [640, 480, HWND, true], 'fullscreen names the window');

    write({});
    assert.equal(h.device(device, 'Reset', [at]), D3D_OK);
    assert.deepEqual(h.resolutions.at(-1), [1280, 1024, undefined, undefined],
        'back to windowed, the display is the registry mode until a frame');
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.deepEqual(h.resolutions.at(-1), [64, 64, HWND, false],
        'and the frame names the window');
});

test('a device is refused for the behaviour a program must not ask with', ()=>{
    const h = seamed();
    const root = h.create();
    for (const behaviour of [0, D3DCREATE.HARDWARE_VERTEXPROCESSING
        | D3DCREATE.SOFTWARE_VERTEXPROCESSING, D3DCREATE.FPU_PRESERVE])
    {
        const { hr, device } = h.createDevice(root, {}, behaviour);
        assert.equal(hr, D3DERR_INVALIDCALL);
        assert.equal(device, 0, 'the pointer is cleared');
    }
    assert.equal(h.box.call(root, slot(IDIRECT3D9_SLOTS, 'CreateDevice'),
        [1, D3DDEVTYPE.HAL, HWND, D3DCREATE.HARDWARE_VERTEXPROCESSING, 0x2000, 0x2100]),
    D3DERR_INVALIDCALL, 'no second adapter');
    assert.equal(h.resolutions.length, 0);
    h.release(root);
});

test('a zero back buffer size windowed is the window\'s client area, written back', ()=>{
    // Zero means the client area of the device window, which is what the real
    // device answers. Answered with the display instead, a program lays out and
    // rasterises against a screen its window does not have -- and the size it is
    // told is one no window can be placed at.
    const h = seamed();
    const root = h.create();
    const { hr, device, parameters } = h.createDevice(root, {
        BackBufferWidth: 0, BackBufferHeight: 0, BackBufferFormat: 0, BackBufferCount: 0,
    });
    assert.equal(hr, D3D_OK);
    assert.equal(h.fields.readU32(parameters + D3DPRESENT_PARAMETERS9.BackBufferWidth), 640);
    assert.equal(h.fields.readU32(parameters + D3DPRESENT_PARAMETERS9.BackBufferHeight), 480);
    assert.equal(h.fields.readU32(parameters + D3DPRESENT_PARAMETERS9.BackBufferFormat),
        D3DFMT.X8R8G8B8);
    assert.equal(h.fields.readU32(parameters + D3DPRESENT_PARAMETERS9.BackBufferCount), 1);
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.deepEqual(h.resolutions.at(-1), [640, 480, HWND, false],
        'and the screen its first frame takes is its window');
    assert.deepEqual(h.divergences, [], 'a window that was measured is not an assumption');
    assert.equal(h.device(device, 'Present', [0x1000, 0, 0, 0]), D3D_OK);
    assert.ok(h.divergences.some(line=>/Present with a source or destination rectangle/
        .test(line)), 'a rectangle not honoured is said');
    h.release(device);
    h.release(root);
});

test('a zero back buffer size with no window to measure falls back to the display', ()=>{
    // The window the parameters name is the focus window a creation was given;
    // one that measures nothing leaves the display as the nearest size, which
    // is an assumption and is reported as one.
    const h = seamed({ windowClientSize: ()=>null });
    const root = h.create();
    const { hr, device, parameters } = h.createDevice(root, {
        BackBufferWidth: 0, BackBufferHeight: 0,
    });
    assert.equal(hr, D3D_OK);
    assert.equal(h.fields.readU32(parameters + D3DPRESENT_PARAMETERS9.BackBufferWidth),
        SCREEN.width);
    assert.equal(h.fields.readU32(parameters + D3DPRESENT_PARAMETERS9.BackBufferHeight),
        SCREEN.height);
    assert.ok(h.divergences.some(line=>/zero by zero/.test(line)),
        'the assumption is reported rather than made quietly');
    h.release(device);
    h.release(root);
});

test('a fullscreen device is a display mode, and any other size is refused', ()=>{
    // Wine's test_reset: full screen at 0x0, 32x32 or 801x600 is
    // D3DERR_INVALIDCALL. Only a window stands for a size of zero; a program
    // that asks for one full screen takes another way on the refusal, and a
    // device made at the display instead leaves it laying out a screen of
    // zero by zero.
    const h = seamed();
    const root = h.create();
    for (const [width, height] of [[0, 0], [32, 32], [801, 600]])
    {
        const { hr, device } = h.createDevice(root, {
            BackBufferWidth: width, BackBufferHeight: height, Windowed: 0, hDeviceWindow: 0x777,
        });
        assert.equal(hr, D3DERR_INVALIDCALL, `${width}x${height}`);
        assert.equal(device, 0, 'the pointer is cleared');
    }
    const { hr, device } = h.createDevice(root, { BackBufferWidth: SCREEN.width,
        BackBufferHeight: SCREEN.height, Windowed: 0, hDeviceWindow: 0x777 });
    assert.equal(hr, D3D_OK, 'the mode in effect');
    const at = 0x2200;
    h.box.services.writeMemory(at, new Uint8Array(D3DPRESENT_PARAMETERS9.SIZE));
    h.fields.writeStruct(at, D3DPRESENT_PARAMETERS9, { BackBufferWidth: 801,
        BackBufferHeight: 600, BackBufferFormat: D3DFMT.X8R8G8B8, BackBufferCount: 1,
        SwapEffect: 1, hDeviceWindow: 0x777, Windowed: 0 });
    assert.equal(h.device(device, 'Reset', [at]), D3DERR_INVALIDCALL, 'nor reset to one');
    h.release(device);
    h.release(root);
});

test('the adapter lists its modes per format, bounded by the display and not the mode', ()=>{
    const h = seamed();
    const root = h.create();
    /** @param {string} name @param {number[]} args */
    const ask = (name, args)=>h.box.call(root, slot(IDIRECT3D9_SLOTS, name), args);
    const expected = displayModes(SCREEN);
    assert.ok(expected.some(mode=>mode.width > SCREEN.width), 'larger than the mode in effect');
    assert.equal(ask('GetAdapterModeCount', [0, D3DFMT.X8R8G8B8]), expected.length);
    assert.equal(ask('GetAdapterModeCount', [0, D3DFMT.R5G6B5]), expected.length);
    assert.equal(ask('GetAdapterModeCount', [0, D3DFMT.D24S8]), 0, 'not an adapter format');
    assert.equal(ask('GetAdapterModeCount', [1, D3DFMT.X8R8G8B8]), 0, 'no second adapter');

    const mode = 0x3200;
    const last = expected.length - 1;
    assert.equal(ask('EnumAdapterModes', [0, D3DFMT.R5G6B5, last, mode]), D3D_OK);
    assert.equal(h.fields.readU32(mode + D3DDISPLAYMODE.Width), expected[last].width);
    assert.equal(h.fields.readU32(mode + D3DDISPLAYMODE.Height), expected[last].height);
    assert.equal(h.fields.readU32(mode + D3DDISPLAYMODE.Format), D3DFMT.R5G6B5,
        'the format asked for, not the display\'s');
    assert.equal(ask('EnumAdapterModes', [0, D3DFMT.X8R8G8B8, expected.length, mode]),
        D3DERR_INVALIDCALL);
    assert.equal(ask('EnumAdapterModes', [0, D3DFMT.X8R8G8B8, 0, 0]), D3DERR_INVALIDCALL);

    assert.equal(ask('GetAdapterCount', []), 1);
    assert.equal(ask('CheckDeviceType', [0, D3DDEVTYPE.HAL, D3DFMT.X8R8G8B8, D3DFMT.X8R8G8B8, 1]),
        D3D_OK);
    assert.equal(ask('CheckDeviceFormatConversion', [0, D3DDEVTYPE.HAL, D3DFMT.R5G6B5,
        D3DFMT.X8R8G8B8]), D3D_OK);
    const quality = 0x3300;
    assert.equal(ask('CheckDeviceMultiSampleType', [0, D3DDEVTYPE.HAL, D3DFMT.X8R8G8B8, 1, 0,
        quality]), D3D_OK);
    assert.equal(h.fields.readU32(quality), 1);
    assert.equal(ask('CheckDeviceMultiSampleType', [0, D3DDEVTYPE.HAL, D3DFMT.X8R8G8B8, 1, 4,
        quality]), D3DERR_NOTAVAILABLE);
    // The monitor is the one user32 names for every window, so the handle
    // goes straight into GetMonitorInfo (Wine's d3d9 device.c requires
    // !!monitor); an adapter that does not exist has none.
    const user32 = createSystemFunctions({ host: { guest: guestOver(new Uint8Array(64)) },
        live: ()=>null, windows: new Map(),
        names: { register: ()=>0, registeredName: ()=>null } });
    assert.equal(ask('GetAdapterMonitor', [0]), user32.MonitorFromWindow.handler([0, 1]));
    assert.notEqual(ask('GetAdapterMonitor', [0]), 0);
    assert.equal(ask('GetAdapterMonitor', [1]), 0);
    assert.equal(ask('RegisterSoftwareDevice', [0x1234]), D3D_OK);
    h.release(root);
});

test('a texture is made without a shared handle, described and locked at this version\'s offsets',
    ()=>{
        const h = seamed();
        const root = h.create();
        const { device } = h.createDevice(root);
        const out = 0x3000;
        assert.equal(h.device(device, 'CreateTexture',
            [8, 4, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out, 0x4000]), E_NOTIMPL,
        'a shared handle is the extended interface\'s');
        assert.equal(h.device(device, 'CreateTexture',
            [8, 4, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out, 0]), D3D_OK);
        const texture = h.box.memory.readU32(out);
        assert.notEqual(texture, 0);
        /** @param {string} name @param {number[]} args */
        const call = (name, args)=>h.box.call(texture, slot(IDIRECT3DTEXTURE9_SLOTS, name), args);

        assert.equal(call('GetType', []), 3, 'D3DRTYPE_TEXTURE');
        assert.equal(call('GetLevelCount', []), 1);
        assert.equal(call('GetAutoGenFilterType', []), 2);
        assert.equal(call('SetAutoGenFilterType', [0]), D3DERR_INVALIDCALL, 'D3DTEXF_NONE');
        assert.equal(call('SetAutoGenFilterType', [1]), D3D_OK);
        assert.equal(call('GetAutoGenFilterType', []), 1, 'the filter it was told');
        call('GenerateMipSubLevels', []);
        let loaded = 0;
        h.object(texture).PreLoad = ()=>{
            loaded++;
        };
        assert.equal(call('PreLoad', []), D3D_OK);
        assert.equal(loaded, 1, 'its bytes go to the GPU now');
        const desc = 0x3100;
        assert.equal(call('GetLevelDesc', [0, desc]), D3D_OK);
        assert.equal(h.fields.readU32(desc + D3DSURFACE_DESC9.Width), 8);
        assert.equal(h.fields.readU32(desc + D3DSURFACE_DESC9.Height), 4);
        assert.equal(h.fields.readU32(desc + D3DSURFACE_DESC9.Format), D3DFMT.A8R8G8B8);
        assert.equal(h.fields.readU32(desc + D3DSURFACE_DESC9.MultiSampleQuality), 0);

        const locked = 0x3200;
        assert.equal(call('LockRect', [0, locked, 0, 0]), D3D_OK);
        assert.equal(h.fields.readU32(locked + D3DLOCKED_RECT.Pitch), 32);
        assert.ok(h.fields.readU32(locked + D3DLOCKED_RECT.pBits) >= DEVICE_STORAGE);
        assert.equal(call('UnlockRect', [0]), D3D_OK);

        // The device a resource hands back is the pointer the program holds.
        const back = 0x3300;
        assert.equal(call('GetDevice', [back]), D3D_OK);
        assert.equal(h.box.memory.readU32(back), device);
        assert.equal(h.release(device), 2, 'the get took a reference');

        // A level surface, and its own eight resource slots.
        const level = 0x3400;
        assert.equal(call('GetSurfaceLevel', [0, level]), D3D_OK);
        const surface = h.box.memory.readU32(level);
        assert.equal(h.box.call(surface, slot(IDIRECT3DSURFACE9_SLOTS, 'GetType'), []), 1);
        // A device context over the level's own bytes (Wine's d3d9 test_getdc).
        /** @param {string} name @param {number[]} args */
        const onSurface = (name, args)=>
            h.box.call(surface, slot(IDIRECT3DSURFACE9_SLOTS, name), args);
        h.box.memory.writeU32(0x3500, 0x1234);
        assert.equal(onSurface('GetDC', [0]), D3DERR_INVALIDCALL, 'nowhere to write it');
        assert.equal(onSurface('GetDC', [0x3500]), D3D_OK);
        const dc = h.box.memory.readU32(0x3500);
        assert.deepEqual(
            [h.dcs.get(dc)?.width, h.dcs.get(dc)?.height, h.dcs.get(dc)?.bitCount], [8, 4, 32]);
        h.box.memory.writeU32(0x3504, 0x1234);
        assert.equal(onSurface('GetDC', [0x3504]), D3DERR_INVALIDCALL);
        assert.equal(h.box.memory.readU32(0x3504), 0x1234, 'a refused second is left alone');
        assert.equal(call('LockRect', [0, locked, 0, 0]), D3DERR_INVALIDCALL, 'held, not lockable');
        assert.equal(onSurface('ReleaseDC', [dc]), D3D_OK);
        assert.equal(h.dcs.size, 0);
        assert.equal(onSurface('ReleaseDC', [dc]), D3DERR_INVALIDCALL);
        // Private data is each object's own: what the texture keeps, its
        // level does not (Wine's d3d9 test_private_data).
        const guid = 0x3600;
        h.box.services.writeMemory(guid, Uint8Array.from({ length: 16 }, (_, i)=>i + 1));
        const data = 0x3700;
        [1, 2, 3, 4].forEach((value, k)=>h.box.memory.writeU32(data + k * 4, value));
        const sizeAt = 0x3800;
        h.box.memory.writeU32(sizeAt, 16);
        assert.equal(h.box.call(surface, slot(IDIRECT3DSURFACE9_SLOTS, 'SetPrivateData'),
            [0, 0, 0, 0]), D3DERR_INVALIDCALL, 'no GUID and no data');
        assert.equal(call('SetPrivateData', [guid, data, 16, 0]), D3D_OK);
        assert.equal(h.box.call(surface, slot(IDIRECT3DSURFACE9_SLOTS, 'GetPrivateData'),
            [guid, data, sizeAt]), 0x88760866, 'D3DERR_NOTFOUND on the level');
        h.box.services.writeMemory(data, new Uint8Array(16));
        assert.equal(call('GetPrivateData', [guid, data, sizeAt]), D3D_OK);
        assert.deepEqual([0, 1, 2, 3].map(k=>h.box.memory.readU32(data + k * 4)), [1, 2, 3, 4]);
        assert.equal(call('FreePrivateData', [guid]), D3D_OK);
        h.release(surface);
        assert.equal(h.release(texture), 0);
        assert.equal(h.release(device), 0);
        h.release(root);
    });

/**
 * A GUID as DEFINE_GUID spells it, into guest memory.
 *
 * @param {any} h @param {number} at @param {number[]} parts
 */
const putGuid = (h, at, [data1, data2, data3, ...tail])=>{
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, data1, true);
    view.setUint16(4, data2, true);
    view.setUint16(6, data3, true);
    bytes.set(tail, 8);
    h.box.services.writeMemory(at, bytes);
};

test('a managed resource keeps its priority and level of detail, and nothing else does', ()=>{
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    const out = 0x3000;
    /** @param {number} pointer @param {string} name @param {number[]} [args] */
    const call = (pointer, name, args = [])=>
        h.box.call(pointer, slot(IDIRECT3DTEXTURE9_SLOTS, name), args);
    // Wine's d3d9 test_resource_priority: Set answers the priority before,
    // and only the managed pool keeps what it was told -- a texture's level
    // surface never does.
    for (const [pool, keeps] of /** @type {[number, boolean][]} */ ([[D3DPOOL.DEFAULT, false],
        [D3DPOOL.SYSTEMMEM, false], [D3DPOOL.MANAGED, true]]))
    {
        assert.equal(h.device(device, 'CreateTexture',
            [16, 16, 3, 0, D3DFMT.X8R8G8B8, pool, out, 0]), D3D_OK);
        const texture = h.box.memory.readU32(out);
        assert.equal(call(texture, 'GetPriority'), 0);
        assert.equal(call(texture, 'SetPriority', [1]), 0);
        assert.equal(call(texture, 'GetPriority'), keeps ? 1 : 0);
        assert.equal(call(texture, 'SetPriority', [2]), keeps ? 1 : 0);
        assert.equal(call(texture, 'GetSurfaceLevel', [0, out]), D3D_OK);
        const level = h.box.memory.readU32(out);
        /** @param {string} name @param {number[]} [args] */
        const onLevel = (name, args = [])=>
            h.box.call(level, slot(IDIRECT3DSURFACE9_SLOTS, name), args);
        assert.equal(onLevel('SetPriority', [1]), 0);
        assert.equal(onLevel('GetPriority'), 0);
        // Wine's test_lod and maxmip_test: the level of detail is a managed
        // texture's alone, and a level past the last is the last.
        assert.equal(call(texture, 'SetLOD', [1]), 0);
        assert.equal(call(texture, 'GetLOD'), keeps ? 1 : 0);
        assert.equal(call(texture, 'SetLOD', [5]), keeps ? 1 : 0);
        assert.equal(call(texture, 'GetLOD'), keeps ? 2 : 0);
        h.release(level);
        assert.equal(h.release(texture), 0);

        assert.equal(h.device(device, 'CreateVertexBuffer', [64, 0, 0, pool, out, 0]), D3D_OK);
        const buffer = h.box.memory.readU32(out);
        assert.equal(call(buffer, 'SetPriority', [1]), 0);
        assert.equal(call(buffer, 'GetPriority'), keeps ? 1 : 0);
        assert.equal(h.release(buffer), 0);
    }
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a surface names its container: its texture, its swap chain, or its device', ()=>{
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    const out = 0x3000;
    const iid = 0x3100;
    const container = 0x3200;
    /** @param {number} surface */
    const containerOf = surface=>{
        h.box.memory.writeU32(container, 0x1337c0d3);
        const hr = h.box.call(surface, slot(IDIRECT3DSURFACE9_SLOTS, 'GetContainer'),
            [iid, container]);
        return { hr, pointer: h.box.memory.readU32(container) };
    };
    assert.equal(h.device(device, 'CreateTexture',
        [128, 128, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, out, 0]), D3D_OK);
    const texture = h.box.memory.readU32(out);
    assert.equal(h.box.call(texture, slot(IDIRECT3DTEXTURE9_SLOTS, 'GetSurfaceLevel'),
        [0, out]), D3D_OK);
    const level = h.box.memory.readU32(out);

    // Wine's d3d9 test_surface_get_container.
    putGuid(h, iid, [0x85c31227, 0x3de5, 0x4f00, 0x9b, 0x3a, 0xf1, 0x1a, 0xc3, 0x8c, 0x18,
        0xb5]);
    assert.deepEqual(containerOf(level), { hr: D3D_OK, pointer: texture },
        'IDirect3DTexture9 is the pointer the program holds');
    h.release(texture);
    putGuid(h, iid, [0x580ca87e, 0x1d3c, 0x4d54, 0x99, 0x1d, 0xb7, 0xd3, 0xe3, 0xc2, 0x98,
        0xce]);
    const base = containerOf(level);
    assert.equal(base.hr, D3D_OK, 'IDirect3DBaseTexture9');
    // The same pointer, as single inheritance lays it out: D3DX casts a base
    // texture back to the texture by its type and calls GetLevelDesc through it.
    assert.equal(base.pointer, texture, 'the base texture is the texture');
    putGuid(h, iid, [0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46]);
    assert.deepEqual(containerOf(level), { hr: D3D_OK, pointer: texture },
        'and so is its IUnknown');
    h.release(texture);
    assert.equal(h.box.call(texture, 0, [iid, container]), D3D_OK);
    assert.equal(h.box.memory.readU32(container), texture, 'QueryInterface for IUnknown too');
    h.release(texture);
    assert.equal(h.box.call(base.pointer, slot(IDIRECT3DTEXTURE9_SLOTS, 'GetLevelCount')), 1);
    assert.equal(h.box.call(base.pointer, slot(IDIRECT3DTEXTURE9_SLOTS, 'GetLevelDesc'),
        [0, out]), D3D_OK);
    h.release(base.pointer);
    putGuid(h, iid, [0x0cfbaf3a, 0x9ff6, 0x429a, 0x99, 0xb3, 0xa2, 0x79, 0x6a, 0xf8, 0xb8,
        0x9b]);
    assert.deepEqual(containerOf(level), { hr: 0x80004002, pointer: 0 },
        'a surface does not hold a surface');

    // test_refcount: the back buffer's container is the swap chain, a depth
    // stencil's the device.
    putGuid(h, iid, [0x794950f2, 0xadfc, 0x458a, 0x90, 0x5e, 0x10, 0xa1, 0x0b, 0x0b, 0x50,
        0x3b]);
    assert.equal(h.device(device, 'GetBackBuffer', [0, 0, 0, out]), D3D_OK);
    const back = h.box.memory.readU32(out);
    assert.equal(h.device(device, 'GetSwapChain', [0, out]), D3D_OK);
    const chain = h.box.memory.readU32(out);
    assert.deepEqual(containerOf(back), { hr: D3D_OK, pointer: chain });
    h.release(chain);
    putGuid(h, iid, [0xd0223b96, 0xbf7a, 0x43fd, 0x92, 0xbd, 0xa4, 0x3b, 0x0d, 0x82, 0xb9,
        0xeb]);
    assert.equal(h.device(device, 'CreateDepthStencilSurface',
        [16, 16, D3DFMT.D24S8, 0, 0, 0, out, 0]), D3D_OK);
    const depth = h.box.memory.readU32(out);
    assert.deepEqual(containerOf(depth), { hr: D3D_OK, pointer: device });
    h.release(device);

    assert.equal(h.release(depth), 0);
    h.release(chain);
    assert.equal(h.release(back), 0);
    assert.equal(h.release(level), 1);
    assert.equal(h.release(texture), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a cube texture is made, and answers for its faces through its own vtable', ()=>{
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    const out = 0x3000;
    assert.equal(h.device(device, 'CreateCubeTexture',
        [8, 0, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out, 0x4000]), E_NOTIMPL,
    'a shared handle is the extended interface\'s');
    assert.equal(h.device(device, 'CreateCubeTexture',
        [8, 0, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out, 0]), D3D_OK);
    const cube = h.box.memory.readU32(out);
    assert.notEqual(cube, 0);
    /** @param {string} name @param {number[]} [args] */
    const call = (name, args = [])=>
        h.box.call(cube, slot(IDIRECT3DCUBETEXTURE9_SLOTS, name), args);

    assert.equal(call('GetType'), 5, 'D3DRTYPE_CUBETEXTURE');
    assert.equal(call('GetLevelCount'), 4, 'a whole chain for zero levels');
    const desc = 0x3100;
    assert.equal(call('GetLevelDesc', [1, desc]), D3D_OK);
    assert.equal(h.fields.readU32(desc + D3DSURFACE_DESC9.Width), 4);
    assert.equal(call('GetLevelDesc', [4, desc]), D3DERR_INVALIDCALL);

    // Each face locks at its own storage, and one past the sixth is refused.
    const locked = 0x3200;
    assert.equal(call('LockRect', [5, 0, locked, 0, 0]), D3D_OK);
    assert.equal(h.fields.readU32(locked + D3DLOCKED_RECT.Pitch), 32);
    const fifth = h.fields.readU32(locked + D3DLOCKED_RECT.pBits);
    assert.equal(call('UnlockRect', [5, 0]), D3D_OK);
    assert.equal(call('UnlockRect', [5, 0]), D3D_OK,
        'a face not locked is forgiven (test_lockrect_invalid)');
    assert.equal(call('LockRect', [0, 0, locked, 0, 0]), D3D_OK);
    assert.notEqual(h.fields.readU32(locked + D3DLOCKED_RECT.pBits), fifth);
    assert.equal(call('UnlockRect', [0, 0]), D3D_OK);
    assert.equal(call('LockRect', [6, 0, locked, 0, 0]), D3DERR_INVALIDCALL);
    assert.equal(call('AddDirtyRect', [1, 0]), D3D_OK);
    assert.equal(call('AddDirtyRect', [6, 0]), D3DERR_INVALIDCALL);

    // A face's surface names the cube as its container.
    assert.equal(call('GetCubeMapSurface', [2, 0, out]), D3D_OK);
    const face = h.box.memory.readU32(out);
    const iid = 0x3300;
    putGuid(h, iid, [0xfff32f81, 0xd953, 0x473a, 0x92, 0x23, 0x93, 0xd6, 0x52, 0xab, 0xa9,
        0x3f]);
    assert.equal(h.box.call(face, slot(IDIRECT3DSURFACE9_SLOTS, 'GetContainer'), [iid, out]),
        D3D_OK);
    assert.equal(h.box.memory.readU32(out), cube);
    h.release(cube);
    assert.equal(h.release(face), 1, 'the cube holds its face');

    // Bound and read back, it is the pointer the program holds.
    assert.equal(h.device(device, 'SetTexture', [0, cube]), D3D_OK);
    assert.equal(h.device(device, 'GetTexture', [0, out]), D3D_OK);
    assert.equal(h.box.memory.readU32(out), cube);
    h.release(cube);
    assert.equal(h.device(device, 'SetTexture', [0, 0]), D3D_OK);
    assert.equal(h.release(cube), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a volume texture is made, and its levels lock, describe and name it as a box does',
    ()=>{
        const h = seamed();
        const root = h.create();
        const { device } = h.createDevice(root);
        const out = 0x3000;
        assert.equal(h.device(device, 'CreateVolumeTexture',
            [4, 4, 2, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.SCRATCH, out, 0x4000]), E_NOTIMPL,
        'a shared handle is the extended interface\'s');
        h.box.memory.writeU32(out, 0xdeadbeef);
        assert.equal(h.device(device, 'CreateVolumeTexture',
            [4, 4, 2, 1, 0x8, D3DFMT.A8R8G8B8, D3DPOOL.SCRATCH, out, 0]), D3DERR_INVALIDCALL,
        'D3DUSAGE_WRITEONLY (Wine\'s d3d9 test_lockbox_invalid)');
        assert.equal(h.box.memory.readU32(out), 0, 'and the pointer cleared');
        assert.equal(h.device(device, 'CreateVolumeTexture',
            [2, 4, 8, 4, 0, D3DFMT.X8R8G8B8, D3DPOOL.SYSTEMMEM, out, 0]), D3D_OK);
        const texture = h.box.memory.readU32(out);
        /** @param {string} name @param {number[]} [args] */
        const call = (name, args = [])=>
            h.box.call(texture, slot(IDIRECT3DVOLUMETEXTURE9_SLOTS, name), args);

        // Wine's d3d9 test_resource_type: the texture is a volume texture, a
        // level a volume, and the level shrinks along every axis.
        assert.equal(call('GetType'), 4, 'D3DRTYPE_VOLUMETEXTURE');
        assert.equal(call('GetLevelCount'), 4);
        const desc = 0x3100;
        assert.equal(call('GetLevelDesc', [2, desc]), D3D_OK);
        assert.deepEqual(h.fields.readStruct(desc, D3DVOLUME_DESC9), {
            Format: D3DFMT.X8R8G8B8, Type: 2, Usage: 0, Pool: D3DPOOL.SYSTEMMEM,
            Width: 1, Height: 1, Depth: 2,
        });

        // test_lockbox_invalid: the box is checked, and the address is the
        // box's corner at the two pitches.
        const locked = 0x3200;
        assert.equal(call('LockBox', [0, locked, 0, 0]), D3D_OK);
        const base = h.fields.readU32(locked + D3DLOCKED_BOX.pBits);
        assert.equal(h.fields.readU32(locked + D3DLOCKED_BOX.RowPitch), 8);
        assert.equal(h.fields.readU32(locked + D3DLOCKED_BOX.SlicePitch), 32);
        assert.equal(call('LockBox', [0, locked, 0, 0]), D3DERR_INVALIDCALL, 'locked already');
        assert.equal(call('UnlockBox', [0]), D3D_OK);
        assert.equal(call('UnlockBox', [0]), D3DERR_INVALIDCALL, 'not locked');
        const box = 0x3300;
        /** @param {number[]} edges left, top, right, bottom, front, back */
        const putBox = edges=>edges.forEach((edge, index)=>h.box.memory.writeU32(box + index * 4,
            edge));
        putBox([1, 2, 2, 4, 3, 5]);
        assert.equal(call('LockBox', [0, locked, box, 0]), D3D_OK);
        assert.equal(h.fields.readU32(locked + D3DLOCKED_BOX.pBits), base + 3 * 32 + 2 * 8 + 4);
        assert.equal(call('UnlockBox', [0]), D3D_OK);
        putBox([0, 0, 2, 4, 4, 4]);
        h.box.memory.writeU32(locked + D3DLOCKED_BOX.pBits, 0xdeadbeef);
        assert.equal(call('LockBox', [0, locked, box, 0]), D3DERR_INVALIDCALL, 'no depth');
        assert.equal(h.fields.readU32(locked + D3DLOCKED_BOX.pBits), 0, 'and no address');
        assert.equal(call('AddDirtyBox', [box]), D3DERR_INVALIDCALL);
        assert.equal(call('AddDirtyBox', [0]), D3D_OK);

        // test_volume_get_container and test_volume_resource: a level is not
        // a resource, and its container is the texture.
        assert.equal(call('GetVolumeLevel', [0, out]), D3D_OK);
        const volume = h.box.memory.readU32(out);
        /** @param {string} name @param {number[]} [args] */
        const onVolume = (name, args = [])=>
            h.box.call(volume, slot(IDIRECT3DVOLUME9_SLOTS, name), args);
        assert.equal(onVolume('GetDesc', [desc]), D3D_OK);
        assert.equal(h.fields.readU32(desc + D3DVOLUME_DESC9.Depth), 8);
        const iid = 0x3400;
        putGuid(h, iid, [0x2518526c, 0xe789, 0x4111, 0xa7, 0xb9, 0x47, 0xef, 0x32, 0x8d, 0x13,
            0xe6]);
        assert.equal(onVolume('GetContainer', [iid, out]), D3D_OK);
        assert.equal(h.box.memory.readU32(out), texture);
        h.release(texture);
        putGuid(h, iid, [0x24f416e6, 0x1f67, 0x4aa7, 0xb8, 0x8e, 0xd3, 0x3f, 0x6f, 0x31, 0x28,
            0xa1]);
        assert.equal(onVolume('GetContainer', [iid, out]), 0x80004002, 'a volume holds no volume');
        assert.equal(h.box.memory.readU32(out), 0);
        putGuid(h, iid, [0x05eec05d, 0x8f7d, 0x4362, 0xb9, 0x99, 0xd1, 0xba, 0xf3, 0x57, 0xc7,
            0x04]);
        assert.equal(h.box.call(volume, 0, [iid, out]), 0x80004002, 'nor is a resource');
        assert.equal(onVolume('GetDevice', [out]), D3D_OK);
        assert.equal(h.box.memory.readU32(out), device);
        h.release(device);
        assert.equal(onVolume('LockBox', [locked, 0, 0]), D3D_OK);
        assert.equal(h.fields.readU32(locked + D3DLOCKED_BOX.pBits), base);
        assert.equal(call('LockBox', [0, locked, 0, 0]), D3DERR_INVALIDCALL,
            'one lock, however it is taken');
        assert.equal(onVolume('UnlockBox'), D3D_OK);
        assert.equal(h.release(volume), 1, 'the texture holds its level');

        // Bound and read back, it is the pointer the program holds.
        assert.equal(h.device(device, 'SetTexture', [0, texture]), D3D_OK);
        assert.equal(h.device(device, 'GetTexture', [0, out]), D3D_OK);
        assert.equal(h.box.memory.readU32(out), texture);
        h.release(texture);
        assert.equal(h.device(device, 'SetTexture', [0, 0]), D3D_OK);
        assert.equal(h.release(texture), 0);
        assert.equal(h.release(device), 0);
        h.release(root);
    });

test('a declaration is read from the guest to its sentinel and written back with it', ()=>{
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    const elements = 0x3000;
    // Position, colour, end: the bytes as the header lays them.
    h.box.services.writeMemory(elements, Uint8Array.from([
        0, 0, 0, 0, D3DDECLTYPE.FLOAT3, 0, D3DDECLUSAGE.POSITION, 0,
        0, 0, 12, 0, D3DDECLTYPE.D3DCOLOR, 0, D3DDECLUSAGE.COLOR, 0,
        0xff, 0, 0, 0, D3DDECLTYPE.UNUSED, 0, 0, 0,
    ]));
    const out = 0x3100;
    assert.equal(h.device(device, 'CreateVertexDeclaration', [elements, out]), D3D_OK);
    const declaration = h.box.memory.readU32(out);
    assert.notEqual(declaration, 0);
    /** @param {string} name @param {number[]} args */
    const call = (name, args)=>h.box.call(declaration,
        slot(IDIRECT3DVERTEXDECLARATION9_SLOTS, name), args);

    const count = 0x3200;
    assert.equal(call('GetDeclaration', [0, 0]), D3DERR_INVALIDCALL, 'the count is required');
    assert.equal(call('GetDeclaration', [0, count]), D3D_OK);
    assert.equal(h.fields.readU32(count), 3, 'sentinel included');

    // The count passed in is not read (Wine's test_get_declaration passes
    // 0x1337c0de): a program that leaves it unset still gets every element.
    const copy = 0x3300;
    h.fields.writeU32(count, 0);
    assert.equal(call('GetDeclaration', [copy, count]), D3D_OK);
    assert.equal(h.fields.readU32(count), 3);
    assert.deepEqual(h.box.services.readMemory(copy, 3 * D3DVERTEXELEMENT9.SIZE),
        h.box.services.readMemory(elements, 3 * D3DVERTEXELEMENT9.SIZE));

    assert.equal(h.device(device, 'SetVertexDeclaration', [declaration]), D3D_OK);
    const bound = 0x3400;
    assert.equal(h.device(device, 'GetVertexDeclaration', [bound]), D3D_OK);
    assert.equal(h.box.memory.readU32(bound), declaration, 'the same pointer');
    h.release(declaration);
    const fvf = 0x3500;
    assert.equal(h.device(device, 'GetFVF', [fvf]), D3D_OK);
    assert.equal(h.fields.readU32(fvf), 0, 'a declaration the program made has no format');

    // A format set instead makes a declaration of the device's own, which
    // is handed out like any other and answers GetDevice.
    assert.equal(h.device(device, 'SetFVF', [0x042]), D3D_OK);
    assert.equal(h.device(device, 'GetVertexDeclaration', [bound]), D3D_OK);
    const made = h.box.memory.readU32(bound);
    assert.notEqual(made, declaration);
    const back = 0x3600;
    assert.equal(h.box.call(made, slot(IDIRECT3DVERTEXDECLARATION9_SLOTS, 'GetDevice'), [back]),
        D3D_OK);
    assert.equal(h.box.memory.readU32(back), device);
    h.release(device);
    h.release(made);
    assert.equal(h.device(device, 'SetVertexDeclaration', [0]), D3D_OK);
    assert.equal(h.release(declaration), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a shader is read from the guest up to its end token and handed back as bytes', ()=>{
    const h = seamed({ caps: { vertexShaderVersion: { major: 2, minor: 0 } } });
    const root = h.create();
    const { device } = h.createDevice(root);
    const tokens = [
        versionToken(SHADER_KIND.VERTEX, 2, 0),
        // A comment that happens to contain an end token, which must be
        // stepped over rather than taken as the end.
        (1 << 16) | 0xfffe, END_TOKEN,
        0x02000001, 0x800f0000, 0x90e40000,
        END_TOKEN,
        0xdeadbeef,
    ];
    const at = 0x3000;
    h.box.services.writeMemory(at, new Uint8Array(Uint32Array.from(tokens).buffer));
    const out = 0x3100;
    assert.equal(h.device(device, 'CreateVertexShader', [0, out]), D3DERR_INVALIDCALL);
    assert.equal(h.device(device, 'CreateVertexShader', [at, out]), D3D_OK);
    const shader = h.box.memory.readU32(out);
    assert.notEqual(shader, 0);
    /** @param {string} name @param {number[]} args */
    const call = (name, args)=>h.box.call(shader, slot(IDIRECT3DSHADER9_SLOTS, name), args);
    const size = 0x3200;
    assert.equal(call('GetFunction', [0, 0]), D3DERR_INVALIDCALL);
    assert.equal(call('GetFunction', [0, size]), D3D_OK);
    assert.equal(h.fields.readU32(size), (tokens.length - 1) * 4, 'up to the end token');
    const copy = 0x3300;
    h.fields.writeU32(size, 8);
    assert.equal(call('GetFunction', [copy, size]), D3DERR_INVALIDCALL, 'too small');
    h.fields.writeU32(size, (tokens.length - 1) * 4);
    assert.equal(call('GetFunction', [copy, size]), D3D_OK);
    assert.deepEqual([...new Uint32Array(h.box.services.readMemory(copy, 28).buffer)],
        tokens.slice(0, 7));

    // IID_IDirect3DVertexShader9 as d3d9.h defines it: the interface the
    // shader was made as, found by the GUID a program compiled against.
    const iid = 0x3700;
    const queried = 0x3710;
    const guid = new Uint8Array(16);
    const view = new DataView(guid.buffer);
    view.setUint32(0, 0xefc5557e, true);
    view.setUint16(4, 0x6265, true);
    view.setUint16(6, 0x4613, true);
    guid.set([0x8a, 0x94, 0x43, 0x85, 0x78, 0x89, 0xeb, 0x36], 8);
    h.box.services.writeMemory(iid, guid);
    assert.equal(h.box.call(shader, 0, [iid, queried]), D3D_OK);
    assert.equal(h.box.memory.readU32(queried), shader);
    h.release(shader);

    assert.equal(h.device(device, 'SetVertexShader', [shader]), D3D_OK);
    const bound = 0x3400;
    assert.equal(h.device(device, 'GetVertexShader', [bound]), D3D_OK);
    assert.equal(h.box.memory.readU32(bound), shader);
    h.release(shader);

    // Constants: floats in, floats out, at the register named.
    const values = 0x3500;
    h.box.services.writeMemory(values,
        new Uint8Array(Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8]).buffer));
    assert.equal(h.device(device, 'SetVertexShaderConstantF', [10, values, 2]), D3D_OK);
    assert.equal(h.device(device, 'SetVertexShaderConstantF', [10, 0, 2]), D3DERR_INVALIDCALL);
    const read = 0x3600;
    assert.equal(h.device(device, 'GetVertexShaderConstantF', [11, read, 1]), D3D_OK);
    assert.deepEqual([...new Float32Array(h.box.services.readMemory(read, 16).buffer)],
        [5, 6, 7, 8]);
    assert.equal(h.device(device, 'SetVertexShaderConstantF', [255, values, 2]),
        D3DERR_INVALIDCALL);
    h.box.services.writeMemory(values, new Uint8Array(Int32Array.from([-1, 2, -3, 4]).buffer));
    assert.equal(h.device(device, 'SetVertexShaderConstantI', [0, values, 1]), D3D_OK);
    assert.equal(h.device(device, 'GetVertexShaderConstantI', [0, read, 1]), D3D_OK);
    assert.deepEqual([...new Int32Array(h.box.services.readMemory(read, 16).buffer)],
        [-1, 2, -3, 4]);

    assert.equal(h.device(device, 'SetVertexShader', [0]), D3D_OK);
    assert.equal(h.release(shader), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a shader ending just short of the end of its memory is read without reading past it', ()=>{
    const h = seamed({ caps: { vertexShaderVersion: { major: 2, minor: 0 } } });
    const root = h.create();
    const { device } = h.createDevice(root);
    const tokens = Uint32Array.from([
        versionToken(SHADER_KIND.VERTEX, 2, 0),
        0x02000001, 0x800f0000, 0x90e40000,
        END_TOKEN,
    ]);
    // Past `end` lies another allocation, or nothing: the program's tokens
    // stop eight bytes short of it, as at the end of the region they were
    // allocated in, and a read that runs on past them fails there.
    const end = 0x4000;
    const at = end - 8 - tokens.byteLength;
    h.box.services.writeMemory(at, new Uint8Array(tokens.buffer));
    const read = h.box.services.readMemory;
    /** @type {string[]} */
    const crossed = [];
    h.box.services.readMemory = (/** @type {number} */ address, /** @type {number} */ length)=>{
        if (address < end && address + length > end)
        {
            crossed.push(`0x${address.toString(16)}+${length}`);
        }
        return read(address, length);
    };
    const out = 0x3100;
    assert.equal(h.device(device, 'CreateVertexShader', [at, out]), D3D_OK);
    assert.deepEqual(crossed, []);
    h.box.services.readMemory = read;
    assert.equal(h.release(h.box.memory.readU32(out)), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a shader whose def holds a literal that looks like a comment is read to its end', ()=>{
    // 3DMark06's sun light: def c16, 0.5, 0, 16, 9.999998, and 9.999998 is
    // 0x411ffffe, a "comment" of 16671 tokens to a scan that took any word for one.
    const h = seamed({ caps: { pixelShaderVersion: { major: 3, minor: 0 } } });
    const root = h.create();
    const { device } = h.createDevice(root);
    const at = 0x3000;
    h.box.services.writeMemory(at, new Uint8Array(Uint32Array.from([
        versionToken(SHADER_KIND.PIXEL, 3, 0),
        0x05000051, 0xa00f0010, 0x3f000000, 0, 0x41800000, 0x411ffffe,
        0x02000001, 0x800f0800, 0xa0e40010,
        END_TOKEN,
    ]).buffer));
    const out = 0x3100;
    assert.equal(h.device(device, 'CreatePixelShader', [at, out]), D3D_OK);
    assert.equal(h.release(h.box.memory.readU32(out)), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a shader on a device that runs none is refused with the pointer cleared', ()=>{
    const h = seamed({ caps: { pixelShaderVersion: { major: 0, minor: 0 } } });
    const root = h.create();
    const { device } = h.createDevice(root);
    const at = 0x3000;
    h.box.services.writeMemory(at, new Uint8Array(
        Uint32Array.from([versionToken(SHADER_KIND.PIXEL, 2, 0), END_TOKEN]).buffer));
    const out = 0x3100;
    h.box.memory.writeU32(out, 0xdeadbeef);
    assert.equal(h.device(device, 'CreatePixelShader', [at, out]), D3DERR_INVALIDCALL);
    assert.equal(h.box.memory.readU32(out), 0);
    assert.ok(h.divergences.some(line=>line.includes('pixel shader')));
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a device whose last reference a state block held still lets go of its Direct3D object', ()=>{
    // Wine's test_refcount: the state block's Release destroys the device.
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    assert.equal(h.device(device, 'BeginStateBlock'), D3D_OK);
    const out = 0x3000;
    assert.equal(h.device(device, 'EndStateBlock', [out]), D3D_OK);
    const block = h.box.memory.readU32(out);
    assert.equal(h.release(device), 1, 'the block holds the device');
    assert.equal(h.release(block), 0);
    assert.equal(h.release(root), 0, 'and the device held the root no longer');
});

test('a loss the device is told of reaches the guest\'s TestCooperativeLevel at once', ()=>{
    // The focus window's hook loses the device (`focus.js`); the guest
    // answers D3D_OK from the block only while the block says so.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const block = h.box.memory.readU32(device + 4);
    assert.equal(h.box.memory.readU32(block + SHADOW.COOPERATIVE), 0);
    h.object(device).injectDeviceLoss(false);
    assert.notEqual(h.box.memory.readU32(block + SHADOW.COOPERATIVE), 0, 'the host\'s to answer');
});

test('a state block is recorded, handed back, and applied through its own vtable', ()=>{
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    assert.equal(h.device(device, 'BeginStateBlock'), D3D_OK);
    assert.equal(h.device(device, 'SetRenderState', [D3DRS.LIGHTING, 0]), D3D_OK);
    const out = 0x3000;
    assert.equal(h.device(device, 'EndStateBlock', [out]), D3D_OK);
    const block = h.box.memory.readU32(out);
    assert.notEqual(block, 0);
    const value = 0x3100;
    assert.equal(h.device(device, 'GetRenderState', [D3DRS.LIGHTING, value]), D3D_OK);
    assert.equal(h.fields.readU32(value), 1, 'not applied while recording');
    assert.equal(h.box.call(block, slot(IDIRECT3DSTATEBLOCK9_SLOTS, 'Apply'), []), D3D_OK);
    assert.equal(h.device(device, 'GetRenderState', [D3DRS.LIGHTING, value]), D3D_OK);
    assert.equal(h.fields.readU32(value), 0);
    assert.equal(h.box.call(block, slot(IDIRECT3DSTATEBLOCK9_SLOTS, 'Capture'), []), D3D_OK);
    assert.equal(h.device(device, 'EndStateBlock', [out]), D3DERR_INVALIDCALL);
    assert.equal(h.device(device, 'CreateStateBlock', [1, 0]), D3DERR_INVALIDCALL);
    assert.equal(h.device(device, 'CreateStateBlock', [1, out]), D3D_OK);
    h.release(h.box.memory.readU32(out));
    assert.equal(h.release(block), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a state block applied brings the stage states it holds into the guest\'s block, and reads'
    + ' no other', ()=>{
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const out = 0x3000;
    assert.equal(h.device(device, 'BeginStateBlock'), D3D_OK);
    assert.equal(h.device(device, 'SetTextureStageState', [2, D3DTSS.COLOROP, 7]), D3D_OK);
    assert.equal(h.device(device, 'EndStateBlock', [out]), D3D_OK);
    const stateBlock = h.box.memory.readU32(out);
    const block = h.box.memory.readU32(device + 4);
    assert.notEqual(block, 0);
    /** @param {number} stage @param {number} key */
    const word = (stage, key)=>block + SHADOW.STAGE_STATES
        + (stage * SHADOW.STAGE_STATE_STRIDE + key) * 4;
    // Words the block does not hold, left as nothing on the device would leave
    // them: an Apply that read every stage state back would overwrite them.
    h.box.memory.writeU32(word(4, D3DTSS.COLOROP), 0xabcd);
    assert.equal(h.box.trap(stateBlock, 'Apply'), D3D_OK);
    assert.equal(h.box.memory.readU32(word(2, D3DTSS.COLOROP)), 7);
    assert.equal(h.box.memory.readU32(word(4, D3DTSS.COLOROP)), 0xabcd);
    assert.equal(h.release(stateBlock), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a query answers through its vtable, and a null pointer only asks whether it could', ()=>{
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    assert.equal(h.device(device, 'CreateQuery', [D3DQUERYTYPE.EVENT, 0]), D3D_OK);
    assert.equal(h.device(device, 'CreateQuery', [D3DQUERYTYPE.OCCLUSION, 0]), D3D_OK);
    assert.equal(h.device(device, 'CreateQuery', [10, 0]), D3DERR_NOTAVAILABLE, 'a timestamp');
    const out = 0x3000;
    assert.equal(h.device(device, 'CreateQuery', [D3DQUERYTYPE.EVENT, out]), D3D_OK);
    const query = h.box.memory.readU32(out);
    /** @param {string} name @param {number[]} args */
    const call = (name, args)=>h.box.call(query, slot(IDIRECT3DQUERY9_SLOTS, name), args);
    assert.equal(call('GetType', []), D3DQUERYTYPE.EVENT);
    assert.equal(call('GetDataSize', []), 4);
    const data = 0x3100;
    h.fields.writeU32(data, 0xdeadbeef);
    assert.equal(call('GetData', [data, 4, 1]), D3D_OK, 'signalled as created, before any issue');
    assert.equal(h.fields.readU32(data), 1, 'and the event reads as done');
    assert.equal(call('Issue', [1]), D3D_OK);
    assert.equal(call('GetData', [data, 4, 1]), D3D_OK);
    assert.equal(h.fields.readU32(data), 1);
    assert.equal(call('GetData', [0, 0, 1]), D3D_OK);
    assert.equal(h.release(query), 0);

    // An occlusion count goes into as many of its four bytes as there is
    // room for (Wine's d3d9 test_occlusion_query); this device draws
    // nothing, so it counted none.
    assert.equal(h.device(device, 'CreateQuery', [D3DQUERYTYPE.OCCLUSION, out]), D3D_OK);
    const occlusion = h.box.memory.readU32(out);
    /** @param {string} name @param {number[]} args */
    const onOcclusion = (name, args)=>
        h.box.call(occlusion, slot(IDIRECT3DQUERY9_SLOTS, name), args);
    assert.equal(onOcclusion('Issue', [2]), D3D_OK);
    assert.equal(onOcclusion('Issue', [1]), D3D_OK);
    h.fields.writeU32(data, 0xffffffff);
    h.fields.writeU32(data + 4, 0xffffffff);
    assert.equal(onOcclusion('GetData', [data, 2, 1]), D3D_OK);
    assert.deepEqual([h.fields.readU32(data), h.fields.readU32(data + 4)],
        [0xffff0000, 0xffffffff], 'two bytes, and nothing past them');
    assert.equal(onOcclusion('GetData', [data, 8, 1]), D3D_OK);
    assert.deepEqual([h.fields.readU32(data), h.fields.readU32(data + 4)], [0, 0],
        'eight bytes of room take the count as 64 bits (test_occlusion_query)');
    assert.equal(h.release(occlusion), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('drawing nothing on purpose, an occlusion query counts every pixel of the target', ()=>{
    // The graphics setting draw: false: a program that culls by these counts
    // culls nothing, and runs the work it would run on a GPU.
    const h = seamed({ caps: { drawsNothing: true } });
    const root = h.create();
    const { device } = h.createDevice(root);
    const out = 0x3000;
    assert.equal(h.device(device, 'CreateQuery', [D3DQUERYTYPE.OCCLUSION, out]), D3D_OK);
    const occlusion = h.box.memory.readU32(out);
    /** @param {string} name @param {number[]} args */
    const onOcclusion = (name, args)=>
        h.box.call(occlusion, slot(IDIRECT3DQUERY9_SLOTS, name), args);
    const data = 0x3100;
    h.fields.writeU32(data, 0xdeadbeef);
    assert.equal(onOcclusion('Issue', [2]), D3D_OK);
    assert.equal(onOcclusion('GetData', [data, 4, 1]), S_FALSE, 'between BEGIN and END');
    assert.equal(onOcclusion('Issue', [1]), D3D_OK);
    assert.equal(onOcclusion('GetData', [data, 4, 1]), D3D_OK);
    assert.equal(h.fields.readU32(data), 64 * 64, 'the 64 x 64 back buffer');
    assert.equal(h.release(occlusion), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('the viewport, scissor and the draws cross with their arguments in this version\'s order',
    ()=>{
        const h = seamed();
        const root = h.create();
        const { device } = h.createDevice(root);
        const viewport = 0x3000;
        h.fields.writeStruct(viewport, D3DVIEWPORT9,
            { X: 8, Y: 4, Width: 32, Height: 16, MinZ: 0.25, MaxZ: 0.75 }, ['MinZ', 'MaxZ']);
        assert.equal(h.device(device, 'SetViewport', [viewport]), D3D_OK);
        const read = 0x3100;
        assert.equal(h.device(device, 'GetViewport', [read]), D3D_OK);
        assert.deepEqual(h.fields.readStruct(read, D3DVIEWPORT9, ['MinZ', 'MaxZ']),
            { X: 8, Y: 4, Width: 32, Height: 16, MinZ: 0.25, MaxZ: 0.75 });

        const rect = 0x3200;
        h.fields.writeStruct(rect, { left: 0, top: 4, right: 8, bottom: 12 },
            { left: 1, top: 2, right: 30, bottom: 40 });
        assert.equal(h.device(device, 'SetScissorRect', [rect]), D3D_OK);
        assert.equal(h.device(device, 'GetScissorRect', [read]), D3D_OK);
        assert.deepEqual(h.fields.readStruct(read, { left: 0, top: 4, right: 8, bottom: 12 }),
            { left: 1, top: 2, right: 30, bottom: 40 });

        // A user-pointer draw of one triangle: the seam reads exactly the
        // vertices the primitive count implies, and the base vertex index of
        // an indexed draw is signed.
        assert.equal(h.device(device, 'SetFVF', [0x002]), D3D_OK);
        assert.equal(h.device(device, 'BeginScene'), D3D_OK);
        assert.equal(h.device(device, 'DrawPrimitiveUP', [4, 1, 0x4000, 12]), D3D_OK);
        assert.equal(h.device(device, 'DrawPrimitiveUP', [4, 1, 0, 12]), D3DERR_INVALIDCALL);
        assert.equal(h.device(device, 'DrawIndexedPrimitive', [4, 0xffffffff, 0, 3, 0, 1]),
            D3D_OK, 'no indices bound draws nothing (test_draw_indexed)');
        assert.equal(h.device(device, 'DrawRectPatch', [1, 0, 0]), D3DERR_INVALIDCALL);
        assert.equal(h.device(device, 'EndScene'), D3D_OK);

        // A palette round-trips through memory; patches and processing are refused.
        // Opaque entries: alpha in a palette needs D3DPTEXTURECAPS_ALPHAPALETTE.
        h.box.services.writeMemory(0x4000, Uint8Array.from({ length: 1024 },
            (_, i)=>(i % 4 === 3 ? 0xff : i & 0xff)));
        assert.equal(h.device(device, 'SetPaletteEntries', [2, 0x4000]), D3D_OK);
        assert.equal(h.device(device, 'SetPaletteEntries', [2, 0]), D3DERR_INVALIDCALL);
        assert.equal(h.device(device, 'GetPaletteEntries', [2, 0x4800]), D3D_OK);
        assert.deepEqual(h.box.services.readMemory(0x4800, 1024),
            h.box.services.readMemory(0x4000, 1024));
        assert.equal(h.device(device, 'SetCurrentTexturePalette', [2]), D3D_OK);
        assert.equal(h.device(device, 'GetCurrentTexturePalette', [0x4c00]), D3D_OK);
        assert.equal(h.fields.readU32(0x4c00), 2);
        assert.equal(h.device(device, 'ProcessVertices', [0, 0, 0, 0, 0, 0]), D3DERR_INVALIDCALL);
        assert.equal(h.device(device, 'SetSoftwareVertexProcessing', [0]), D3D_OK);
        assert.equal(h.device(device, 'GetSoftwareVertexProcessing', []), 0);
        assert.equal(h.device(device, 'SetDialogBoxMode', [1]), D3D_OK);
        assert.equal(h.release(device), 0);
        h.release(root);
    });

test('a lock that settles later still writes the locked rectangle, and the caller waits',
    async()=>{
        // A render target's lock reads the GPU back first and answers with a
        // promise; the bridge suspends the caller on it. The D3DLOCKED_RECT
        // has to be written when the promise settles, not skipped because the
        // answer was not yet a number.
        const h = seamed();
        const root = h.create();
        const { device } = h.createDevice(root);
        const out = 0x3000;
        assert.equal(h.device(device, 'GetBackBuffer', [0, 0, 0, out]), D3D_OK);
        const back = h.box.memory.readU32(out);
        const surface = h.publisher.objectAt(back);
        surface.LockRect = (/** @type {any} */ locked)=>{
            locked.Pitch = 256;
            locked.pBits = 0x12340;
            return Promise.resolve(D3D_OK);
        };
        const locked = 0x3200;
        const answer = h.box.callRaw(back, slot(IDIRECT3DSURFACE9_SLOTS, 'LockRect'),
            [locked, 0, 0]);
        assert.ok(answer instanceof Promise, 'the slot hands the promise on');
        assert.equal(h.fields.readU32(locked + D3DLOCKED_RECT.pBits), 0, 'nothing yet');
        assert.equal(await answer, D3D_OK);
        assert.equal(h.fields.readU32(locked + D3DLOCKED_RECT.Pitch), 256);
        assert.equal(h.fields.readU32(locked + D3DLOCKED_RECT.pBits), 0x12340);
        h.release(back);
        assert.equal(h.release(device), 0);
        h.release(root);
    });

test('a back buffer and the swap chain come back as the device\'s own', ()=>{
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    const out = 0x3000;
    assert.equal(h.device(device, 'GetBackBuffer', [0, 0, 0, out]), D3D_OK);
    const back = h.box.memory.readU32(out);
    assert.notEqual(back, 0);
    assert.equal(h.device(device, 'GetBackBuffer', [0, 0, 0xdeadbeef, out]), D3D_OK,
        'the type is not looked at (Wine\'s d3d9 test_swapchain)');
    assert.equal(h.box.memory.readU32(out), back);
    h.release(back);
    assert.equal(h.device(device, 'GetRenderTarget', [0, out]), D3D_OK);
    assert.equal(h.box.memory.readU32(out), back, 'target zero is back buffer zero');
    h.release(back);
    h.release(back);
    assert.equal(h.device(device, 'GetDepthStencilSurface', [out]), 0x88760866,
        'D3DERR_NOTFOUND without an automatic depth stencil');
    assert.equal(h.box.memory.readU32(out), 0, 'and the pointer is cleared');
    assert.equal(h.device(device, 'GetSwapChain', [0, out]), D3D_OK);
    const chain = h.box.memory.readU32(out);
    assert.notEqual(chain, 0);
    const parameters = 0x3100;
    assert.equal(h.box.call(chain, 6 + 3, [parameters]), D3D_OK, 'GetPresentParameters');
    assert.equal(h.fields.readU32(parameters + D3DPRESENT_PARAMETERS9.BackBufferWidth), 64);
    assert.equal(h.fields.readU32(parameters + D3DPRESENT_PARAMETERS9.Windowed), 1);
    // The front buffer through either door reaches the device, which here
    // draws nothing it could read back and says so.
    assert.equal(h.device(device, 'CreateOffscreenPlainSurface',
        [4, 4, D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, out, 0]), D3D_OK);
    const plain = h.box.memory.readU32(out);
    assert.equal(h.box.call(chain, 1 + 3, [plain]), D3DERR_INVALIDCALL, 'GetFrontBufferData');
    assert.equal(h.device(device, 'GetFrontBufferData', [0, plain]), D3DERR_INVALIDCALL);
    assert.ok(h.divergences.some(line=>line.includes('GetFrontBufferData was refused')));
    h.release(plain);
    h.release(chain);
    // The device keeps its implicit chain: released to nothing by the program,
    // the pointer still answers while the device lives (Wine's test_swapchain).
    assert.equal(h.box.call(chain, 2 + 3, [0, 0, out]), D3D_OK, 'GetBackBuffer after Release');
    h.release(h.box.memory.readU32(out));
    h.box.memory.writeU32(out, 0xdeadbeef);
    assert.equal(h.device(device, 'GetBackBuffer', [1, 0, 0, out]), D3DERR_INVALIDCALL);
    assert.equal(h.box.memory.readU32(out), 0, 'a refusal clears the pointer');
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('an additional swap chain has back buffers of its own, and GetSwapChain names none of it',
    ()=>{
        // Wine's d3d9 test_swapchain.
        const h = seamed();
        const root = h.create();
        const { device } = h.createDevice(root);
        const at = 0x3400;
        const out = 0x3000;
        /** @param {Record<string, number>} fields */
        const parameters = fields=>{
            h.box.services.writeMemory(at, new Uint8Array(D3DPRESENT_PARAMETERS9.SIZE));
            h.fields.writeStruct(at, D3DPRESENT_PARAMETERS9, {
                Windowed: 1, SwapEffect: 1, BackBufferFormat: D3DFMT.A8R8G8B8, ...fields,
            });
        };
        /** @param {number} chain @param {string} name @param {number[]} [args] */
        const call = (chain, name, args = [])=>
            h.box.call(chain, slot(IDIRECT3DSWAPCHAIN9_SLOTS, name), args);

        parameters({ BackBufferCount: 0 });
        assert.equal(h.device(device, 'CreateAdditionalSwapChain', [at, out]), D3D_OK);
        const first = h.box.memory.readU32(out);
        const written = h.fields.readStruct(at, D3DPRESENT_PARAMETERS9);
        assert.deepEqual([written.BackBufferWidth, written.BackBufferHeight,
            written.BackBufferFormat, written.BackBufferCount, written.hDeviceWindow],
        [640, 480, D3DFMT.A8R8G8B8, 1, 0],
        'the device window\'s client area and one buffer written back, the window not');
        assert.equal(call(first, 'GetBackBuffer', [0, 0, out]), D3D_OK);
        h.release(h.box.memory.readU32(out));
        h.box.memory.writeU32(out, 0xdeadbeef);
        assert.equal(call(first, 'GetBackBuffer', [1, 0, out]), D3DERR_INVALIDCALL);
        assert.equal(h.box.memory.readU32(out), 0xdeadbeef, 'the caller\'s pointer left alone');

        parameters({ BackBufferCount: 2 });
        assert.equal(h.device(device, 'CreateAdditionalSwapChain', [at, out]), D3D_OK);
        const second = h.box.memory.readU32(out);
        const held = 0x3600;
        assert.equal(call(second, 'GetPresentParameters', [held]), D3D_OK);
        assert.equal(h.fields.readU32(held + D3DPRESENT_PARAMETERS9.hDeviceWindow), HWND,
            'a chain naming no window presents into the device\'s');
        assert.equal(h.fields.readU32(held + D3DPRESENT_PARAMETERS9.BackBufferCount), 2);
        assert.equal(call(second, 'GetBackBuffer', [0, 0, 0]), D3DERR_INVALIDCALL);
        assert.equal(call(second, 'GetBackBuffer', [0, 0, out]), D3D_OK);
        const back = h.box.memory.readU32(out);
        assert.equal(call(second, 'GetBackBuffer', [0, 2 /* RIGHT */, out]), D3D_OK);
        assert.equal(h.box.memory.readU32(out), back, 'the type is not looked at');
        h.release(back);
        assert.equal(call(second, 'GetBackBuffer', [1, 0, out]), D3D_OK);
        assert.notEqual(h.box.memory.readU32(out), back);
        h.release(h.box.memory.readU32(out));
        h.box.memory.writeU32(out, 0xdeadbeef);
        assert.equal(call(second, 'GetBackBuffer', [2, 0, out]), D3DERR_INVALIDCALL);
        assert.equal(h.box.memory.readU32(out), 0xdeadbeef);
        // Its back buffer's container is the chain.
        const iid = 0x3700;
        putGuid(h, iid, [0x794950f2, 0xadfc, 0x458a, 0x90, 0x5e, 0x10, 0xa1, 0x0b, 0x0b, 0x50,
            0x3b]);
        assert.equal(h.box.call(back, slot(IDIRECT3DSURFACE9_SLOTS, 'GetContainer'), [iid, out]),
            D3D_OK);
        assert.equal(h.box.memory.readU32(out), second);
        h.release(second);
        h.release(back);
        assert.equal(call(second, 'Present', [0, 0, 0, 0, 0]), D3D_OK);

        h.box.memory.writeU32(out, 0xdeadbeef);
        assert.equal(h.device(device, 'GetSwapChain', [1, out]), D3DERR_INVALIDCALL,
            'only the device\'s own chain is numbered');
        assert.equal(h.box.memory.readU32(out), 0);
        assert.equal(h.device(device, 'GetNumberOfSwapChains'), 1);

        parameters({ Windowed: 0, hDeviceWindow: HWND, BackBufferCount: 1,
            BackBufferWidth: 640, BackBufferHeight: 480 });
        h.box.memory.writeU32(out, 0xdeadbeef);
        assert.equal(h.device(device, 'CreateAdditionalSwapChain', [at, out]),
            D3DERR_INVALIDCALL, 'a chain is windowed or not made');
        assert.equal(h.box.memory.readU32(out), 0);

        assert.equal(h.release(second), 0);
        assert.equal(h.release(first), 0);
        assert.equal(h.release(device), 0);
        h.release(root);
    });

test('a present is shown in the window it goes into, wherever the device\'s window is', ()=>{
    // Under the desktop window manager a windowed present shows its back
    // buffer in the window it presents into: the chain's own, the device's
    // for its own chain, or the one Present names; a hidden window shows
    // nothing. A device made on a hidden helper window shows every frame
    // through a chain into the program's visible one.
    const GAME = 0x00020050;
    const OTHER = 0x00020060;
    const shownWindows = new Set([GAME]);
    const h = seamed({ windowShown: window=>shownWindows.has(window) });
    const root = h.create();
    const { device } = h.createDevice(root);
    /** @type {[string, boolean][]} */
    const presents = [];
    const made = h.object(device);
    const devicePresent = made.Present;
    made.Present = (/** @type {boolean} */ shown)=>{
        presents.push(['device', shown]);
        return devicePresent(shown);
    };
    const at = 0x3400;
    const out = 0x3000;
    h.box.services.writeMemory(at, new Uint8Array(D3DPRESENT_PARAMETERS9.SIZE));
    h.fields.writeStruct(at, D3DPRESENT_PARAMETERS9, { Windowed: 1, SwapEffect: 1,
        BackBufferFormat: D3DFMT.X8R8G8B8, BackBufferWidth: 32, BackBufferHeight: 24,
        BackBufferCount: 1, hDeviceWindow: GAME });
    assert.equal(h.device(device, 'CreateAdditionalSwapChain', [at, out]), D3D_OK);
    const chain = h.box.memory.readU32(out);
    const madeChain = h.object(chain);
    const chainPresent = madeChain.Present;
    madeChain.Present = (/** @type {boolean} */ shown)=>{
        presents.push(['chain', shown]);
        return chainPresent(shown);
    };
    /** @param {number} window */
    const presentChain = window=>
        h.box.call(chain, slot(IDIRECT3DSWAPCHAIN9_SLOTS, 'Present'), [0, 0, window, 0, 0]);

    assert.equal(presentChain(0), D3D_OK);
    assert.equal(presentChain(OTHER), D3D_OK);
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.equal(h.device(device, 'Present', [0, 0, GAME, 0]), D3D_OK);
    assert.deepEqual(presents, [['chain', true], ['chain', false], ['device', false],
        ['device', true]], 'into its own shown window, not into a hidden override, not into'
        + ' the hidden device window, into the shown window the device\'s present names');
    assert.deepEqual(h.resolutions, [[64, 64, HWND, false]],
        'the device\'s first frame shown takes the screen');
    assert.deepEqual(h.divergences.filter(line=>/shown window|not shown/.test(line)), [],
        'one window showing pictures is done whole');

    // The device's window shown as well: its picture is shown too, and two
    // windows' pictures take the one screen in turn, which is said.
    shownWindows.add(HWND);
    presents.length = 0;
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.equal(presentChain(0), D3D_OK);
    assert.deepEqual(presents, [['device', true], ['chain', true]]);
    assert.ok(h.divergences.some(line=>/two shown windows/.test(line)), h.divergences.join('\n'));

    assert.equal(h.release(chain), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('the window a present shows a picture in is remembered: what the screen shows there is'
    + ' that picture, not the window\'s own surface', ()=>{
    // A windowed device's frames never reach the window's GDI surface; a
    // paint pass that composed the desktop again put that surface, black,
    // between them (a game's films and menus flickered). The screen keeps
    // the picture in the window it was shown in (graphics/module.js).
    const GAME = 0x00020050;
    const shownWindows = new Set([GAME]);
    const h = seamed({ windowShown: window=>shownWindows.has(window) });
    const root = h.create();
    const { device } = h.createDevice(root);
    assert.equal(h.seam.presentedWindow(), null, 'nothing shown yet');
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.equal(h.seam.presentedWindow(), null, 'the hidden device window shows nothing');
    assert.equal(h.device(device, 'Present', [0, 0, GAME, 0]), D3D_OK);
    assert.deepEqual(h.seam.presentedWindow(), { window: GAME, fullscreen: false });
    shownWindows.add(HWND);
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.deepEqual(h.seam.presentedWindow(), { window: HWND, fullscreen: false },
        'the last picture shown');
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a full-screen device\'s present is shown whatever its window says', ()=>{
    const h = seamed({ windowShown: ()=>false });
    const root = h.create();
    const { device } = h.createDevice(root, { BackBufferWidth: 640, BackBufferHeight: 480,
        Windowed: 0, hDeviceWindow: HWND });
    /** @type {boolean[]} */
    const shown = [];
    const made = h.object(device);
    const present = made.Present;
    made.Present = (/** @type {boolean} */ asked)=>{
        shown.push(asked);
        return present(asked);
    };
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.deepEqual(shown, [true], 'it owns the screen');
    assert.equal(h.release(device), 0);
    h.release(root);
});

// --- Direct3D 9Ex ---

/** @param {ReturnType<typeof seamed>} h @param {number} at @param {string} iid */
const writeIid = (h, at, iid)=>h.box.services.writeMemory(at, guidBytes(iid));

test('Direct3DCreate9Ex makes an IDirect3D9Ex that is an IDirect3D9, and the plain one is not',
    ()=>{
        // Wine's d3d9ex.c test_qi_base_to_ex and test_qi_ex_to_base.
        const h = seamed();
        const out = 0x7000;
        const iid = 0x7010;
        const queried = 0x7020;
        assert.equal(h.seam.publishRootEx(h.root, 0) >>> 0, D3DERR_INVALIDCALL,
            'nowhere to put it');
        assert.equal(h.seam.publishRootEx(null, out) >>> 0, D3DERR_NOTAVAILABLE);
        assert.equal(h.box.memory.readU32(out), 0);
        assert.equal(h.seam.publishRootEx(h.root, out), D3D_OK);
        const ex = h.box.memory.readU32(out);
        writeIid(h, iid, IID_IDirect3D9);
        assert.equal(h.box.call(ex, 0, [iid, queried]), D3D_OK);
        const base = h.box.memory.readU32(queried);
        assert.notEqual(base, 0);
        // Single inheritance: the plain interface is the front of the extended
        // one, the same pointer.
        assert.equal(base, ex, 'IDirect3D9 is the IDirect3D9Ex pointer');
        assert.equal(h.root.refCount, 2, 'one object, one count');
        assert.equal(h.release(base), 1);

        // A device made through it, by the plain create, is an Ex device;
        // its chain answers the Ex interface too.
        const { hr, device } = h.createDevice(ex);
        assert.equal(hr, D3D_OK);
        writeIid(h, iid, IID_IDirect3DDevice9Ex);
        assert.equal(h.box.call(device, 0, [iid, queried]), D3D_OK);
        const deviceEx = h.box.memory.readU32(queried);
        assert.equal(deviceEx, device, 'IDirect3DDevice9 is the IDirect3DDevice9Ex pointer');
        assert.equal(h.box.call(deviceEx, slot(EX_DEVICE_SLOTS, 'GetMaximumFrameLatency'),
            [0x7030]), D3D_OK);
        assert.equal(h.box.memory.readU32(0x7030), 3);
        assert.equal(h.release(deviceEx), 1);
        assert.equal(h.device(device, 'GetSwapChain', [0, 0x7040]), D3D_OK);
        const chain = h.box.memory.readU32(0x7040);
        writeIid(h, iid, IID_IDirect3DSwapChain9Ex);
        assert.equal(h.box.call(chain, 0, [iid, queried]), D3D_OK);
        const chainEx = h.box.memory.readU32(queried);
        assert.equal(chainEx, chain, 'and the chain\'s');
        assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
        assert.equal(h.box.call(chainEx, slot(EX_CHAIN_SLOTS, 'GetLastPresentCount'), [0x7050]),
            D3D_OK);
        assert.equal(h.box.memory.readU32(0x7050), 1);
        h.release(chainEx);
        h.release(chain);
        assert.equal(h.release(device), 0);
        assert.equal(h.release(ex), 0);

        // The plain root answers none of the three.
        const plain = seamed();
        const root = plain.create();
        writeIid(plain, iid, IID_IDirect3D9Ex);
        plain.box.memory.writeU32(queried, 0xdeadbeef);
        assert.equal(plain.box.call(root, 0, [iid, queried]), E_NOINTERFACE);
        assert.equal(plain.box.memory.readU32(queried), 0);
        const made = plain.createDevice(root);
        writeIid(plain, iid, IID_IDirect3DDevice9Ex);
        assert.equal(plain.box.call(made.device, 0, [iid, queried]), E_NOINTERFACE);
        assert.equal(plain.device(made.device, 'GetSwapChain', [0, 0x7040]), D3D_OK);
        const plainChain = plain.box.memory.readU32(0x7040);
        writeIid(plain, iid, IID_IDirect3DSwapChain9Ex);
        assert.equal(plain.box.call(plainChain, 0, [iid, queried]), E_NOINTERFACE);
        plain.release(plainChain);
        assert.equal(plain.release(made.device), 0);
        plain.release(root);
    });

test('IDirect3D9Ex answers modes as D3DDISPLAYMODEEX, its LUID, and makes Ex devices', ()=>{
    // Wine's d3d9ex.c test_get_adapter_displaymode_ex, test_get_adapter_luid.
    const h = seamed();
    const out = 0x7000;
    assert.equal(h.seam.publishRootEx(h.root, out), D3D_OK);
    const ex = h.box.memory.readU32(out);
    const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>
        h.box.call(ex, slot(EX_ROOT_SLOTS, name), args);
    const mode = 0x7100;
    const rotation = 0x7120;
    h.box.services.writeMemory(mode, new Uint8Array(24));
    assert.equal(call('GetAdapterDisplayModeEx', [0, mode, rotation]), D3DERR_INVALIDCALL,
        'a Size of zero');
    h.fields.writeU32(mode, 24);
    assert.equal(call('GetAdapterDisplayModeEx', [1, mode, rotation]), D3DERR_INVALIDCALL);
    h.fields.writeU32(rotation, 0xdeadbeef);
    assert.equal(call('GetAdapterDisplayModeEx', [0, mode, rotation]), D3D_OK);
    const read = h.fields.readStruct(mode, D3DDISPLAYMODEEX);
    assert.deepEqual([read.Size, read.Width, read.Height, read.Format, read.ScanLineOrdering],
        [24, SCREEN.width, SCREEN.height, D3DFMT.X8R8G8B8, 1]);
    assert.equal(h.fields.readU32(rotation), 1, 'D3DDISPLAYROTATION_IDENTITY');
    assert.equal(call('GetAdapterDisplayModeEx', [0, mode, 0]), D3D_OK, 'no rotation asked');

    const filter = 0x7140;
    h.fields.writeStruct(filter, D3DDISPLAYMODEFILTER,
        { Size: 12, Format: D3DFMT.X8R8G8B8, ScanLineOrdering: 0 });
    const count = call('GetAdapterModeCountEx', [0, filter]);
    assert.equal(count, displayModes(SCREEN).length);
    assert.equal(call('EnumAdapterModesEx', [0, filter, count - 1, mode]), D3D_OK);
    assert.equal(h.fields.readU32(mode + D3DDISPLAYMODEEX.Size), 24);
    assert.equal(call('EnumAdapterModesEx', [0, filter, count, mode]), D3DERR_INVALIDCALL);
    h.fields.writeU32(filter + D3DDISPLAYMODEFILTER.ScanLineOrdering, 2);
    assert.equal(call('GetAdapterModeCountEx', [0, filter]), 0, 'none is interlaced');

    const luid = 0x7160;
    assert.equal(call('GetAdapterLUID', [0, luid]), D3D_OK);
    assert.notEqual(h.fields.readU32(luid), 0);
    assert.equal(call('GetAdapterLUID', [1, luid]), D3DERR_INVALIDCALL);

    // CreateDeviceEx: a window takes no mode, fullscreen one of its size.
    const parameters = 0x2000;
    h.box.services.writeMemory(parameters, new Uint8Array(D3DPRESENT_PARAMETERS9.SIZE));
    h.fields.writeStruct(parameters, D3DPRESENT_PARAMETERS9, {
        BackBufferWidth: 64, BackBufferHeight: 64, BackBufferFormat: D3DFMT.X8R8G8B8,
        BackBufferCount: 1, SwapEffect: 1, hDeviceWindow: HWND, Windowed: 1,
    });
    h.fields.writeStruct(mode, D3DDISPLAYMODEEX,
        { Size: 24, Width: 64, Height: 64, RefreshRate: 0, Format: D3DFMT.X8R8G8B8 });
    const device = 0x7180;
    h.box.memory.writeU32(device, 0xdeadbeef);
    assert.equal(call('CreateDeviceEx', [0, D3DDEVTYPE.HAL, HWND,
        D3DCREATE.HARDWARE_VERTEXPROCESSING, parameters, mode, device]), D3DERR_INVALIDCALL);
    assert.equal(h.box.memory.readU32(device), 0);
    assert.equal(call('CreateDeviceEx', [0, D3DDEVTYPE.HAL, HWND,
        D3DCREATE.HARDWARE_VERTEXPROCESSING, parameters, 0, device]), D3D_OK);
    const made = h.box.memory.readU32(device);
    const deviceCall = (/** @type {string} */ name, /** @type {number[]} */ args)=>
        h.box.call(made, slot(EX_DEVICE_SLOTS, name), args);
    assert.equal(deviceCall('CheckDeviceState', [HWND]), D3D_OK);
    assert.equal(deviceCall('PresentEx', [0, 0, 0, 0, 0]), D3D_OK);
    assert.equal(deviceCall('SetGPUThreadPriority', [(-3) >>> 0]), D3D_OK);
    assert.equal(deviceCall('GetGPUThreadPriority', [0x71a0]), D3D_OK);
    assert.equal(h.fields.readU32(0x71a0) | 0, -3);
    h.fields.writeU32(mode, 24);
    assert.equal(deviceCall('GetDisplayModeEx', [0, mode, 0]), D3D_OK);
    assert.equal(deviceCall('GetDisplayModeEx', [1, mode, 0]), D3DERR_INVALIDCALL);

    // ResetEx: fullscreen needs a mode of the back buffer's size.
    const [first] = displayModes(SCREEN);
    h.fields.writeStruct(parameters, D3DPRESENT_PARAMETERS9,
        { Windowed: 0, BackBufferWidth: first.width, BackBufferHeight: first.height });
    h.fields.writeStruct(mode, D3DDISPLAYMODEEX, { Width: first.width - 1, Height: first.height });
    assert.equal(deviceCall('ResetEx', [parameters, 0]), D3DERR_INVALIDCALL);
    assert.equal(deviceCall('ResetEx', [parameters, mode]), D3DERR_INVALIDCALL);
    h.fields.writeU32(mode + D3DDISPLAYMODEEX.Width, first.width);
    assert.equal(deviceCall('ResetEx', [parameters, mode]), D3D_OK);
    h.fields.writeU32(parameters + D3DPRESENT_PARAMETERS9.Windowed, 1);
    assert.equal(deviceCall('ResetEx', [parameters, mode]), D3DERR_INVALIDCALL,
        'a window takes no mode');

    // As the plain create does, the Ex one keeps a system-memory surface in
    // the program's own memory (Wine's d3d9ex test_user_memory).
    const handle = 0x71e0;
    h.box.memory.writeU32(handle, 0x8000);
    assert.equal(deviceCall('CreateOffscreenPlainSurfaceEx', [8, 8, D3DFMT.A8R8G8B8,
        D3DPOOL.SYSTEMMEM, 0x71c0, handle, 0]), D3D_OK);
    const own = h.box.memory.readU32(0x71c0);
    assert.equal(h.box.call(own, slot(IDIRECT3DSURFACE9_SLOTS, 'LockRect'), [0x71f0, 0, 0]),
        D3D_OK);
    assert.equal(h.fields.readU32(0x71f0 + D3DLOCKED_RECT.pBits), 0x8000);
    assert.equal(h.box.call(own, slot(IDIRECT3DSURFACE9_SLOTS, 'UnlockRect'), []), D3D_OK);
    assert.equal(h.release(own), 0);

    // The depth stencil Ex create hands back through the pointer, leaves it
    // alone when it refuses a usage (Wine's d3d9ex
    // test_create_depth_stencil_surface_ex), and clears it when it refuses
    // anything else, as the plain creates do (test_format_unknown).
    const surface = 0x71c0;
    h.box.memory.writeU32(surface, 0xdeadbeef);
    assert.equal(deviceCall('CreateDepthStencilSurfaceEx', [64, 64, D3DFMT.D24S8, 0, 0, 1,
        surface, 0, 2]), D3DERR_INVALIDCALL);
    assert.equal(h.box.memory.readU32(surface), 0xdeadbeef);
    for (const [name, args] of /** @type {[string, number[]][]} */ ([
        ['CreateRenderTargetEx', [64, 64, 0, 0, 0, 0, surface, 0, 0]],
        ['CreateDepthStencilSurfaceEx', [64, 64, 0, 0, 0, 1, surface, 0, 0]],
        ['CreateOffscreenPlainSurfaceEx', [64, 64, 0, 0, surface, 0, 9]],
    ]))
    {
        h.box.memory.writeU32(surface, 0xdeadbeef);
        assert.equal(deviceCall(name, args), D3DERR_INVALIDCALL, name);
        assert.equal(h.box.memory.readU32(surface), 0, `${name} cleared the pointer`);
    }
    assert.equal(deviceCall('CreateDepthStencilSurfaceEx', [64, 64, D3DFMT.D24S8, 0, 0, 1,
        surface, 0, 0]), D3D_OK);
    h.release(h.box.memory.readU32(surface));

    assert.equal(h.release(made), 0);
    assert.equal(h.release(ex), 0);
});

test('the adapter a Direct3D 9 program is told about is the one every generation describes', ()=>{
    // DirectDraw's GetDeviceIdentifier and Direct3D 8's GetAdapterIdentifier
    // give the same vendor, name and GUID: a program asking through two of
    // them compares the answers to learn whether it is on one card.
    const h = seamed();
    const root = h.create();
    const out = 0x1400;
    h.box.services.writeMemory(out, new Uint8Array(D3DADAPTER_IDENTIFIER9.SIZE + 4).fill(0xcd));
    assert.equal(h.box.call(root, slot(IDIRECT3D9_SLOTS, 'GetAdapterIdentifier'), [0, 0, out]),
        D3D_OK);
    /** @param {number} at */
    const text = at=>{
        const bytes = h.box.services.readMemory(out + at, 512);
        const end = bytes.indexOf(0);
        return String.fromCharCode(...bytes.subarray(0, end < 0 ? 512 : end));
    };
    assert.deepEqual([...h.box.services.readMemory(out + D3DADAPTER_IDENTIFIER9.DeviceIdentifier,
        16)], [...ADAPTER_GUID]);
    assert.equal(text(D3DADAPTER_IDENTIFIER9.Driver), 'bottlifyumd.dll');
    assert.equal(h.fields.readU32(out + D3DADAPTER_IDENTIFIER9.WHQLLevel), 1);
    assert.equal(h.fields.readU32(out + D3DADAPTER_IDENTIFIER9_FIELDS), 0xcdcdcdcd,
        'the padding after the fields is not written');
    h.box.call(root, 2, []);
});

test('with guest memory, a buffer locks and unlocks in the guest, and the host settles it', ()=>{
    // As Direct3D 8's do: the lock hands back the guest's own bytes, the
    // unlock puts the buffer's block on the device's ring, and the next host
    // method replays the range onto the buffer before it reads anything.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const out = 0x3000;
    assert.equal(h.device(device, 'CreateVertexBuffer', [64, 0, 0, D3DPOOL.DEFAULT, out, 0]),
        D3D_OK);
    const pointer = h.box.memory.readU32(out);
    const lockSlot = slot(IDIRECT3DVERTEXBUFFER9_SLOTS, 'Lock');
    assert.ok(h.box.isGuest(pointer, lockSlot), 'Lock runs in the guest');
    assert.ok(h.box.isGuest(pointer, slot(IDIRECT3DVERTEXBUFFER9_SLOTS, 'Unlock')));
    const block = h.box.memory.readU32(pointer + 4);
    assert.notEqual(block, 0, 'the buffer\'s block is one word past the interface pointer');
    const base = h.box.memory.readU32(block + BUFFER.BASE);
    assert.equal(h.box.memory.readU32(block + BUFFER.LENGTH), 64);
    const owner = h.box.memory.readU32(device + 4);
    assert.equal(h.box.memory.readU32(block + BUFFER.DEVICE), owner);

    // As the two routines leave it: a range locked and let go of, on the ring.
    h.box.memory.writeU32(block + BUFFER.FROM, 0);
    h.box.memory.writeU32(block + BUFFER.TO, 16);
    h.box.memory.writeU32(owner + SHADOW.RING, block);
    h.box.memory.writeU32(owner + SHADOW.RING_HEAD, 1);
    h.box.memory.writeU32(owner + SHADOW.LOCK_CALLS, 1);
    h.box.memory.writeU32(owner + SHADOW.UNLOCK_CALLS, 1);
    h.box.memory.writeU32(base, 0x3f800000);
    const buffer = h.publisher.objectAt(pointer);
    /** @type {[number, number][]} */
    const replayed = [];
    const lock = buffer.Lock.bind(buffer);
    /** @param {number} offset @param {number} size @param {any} held @param {number} flags */
    buffer.Lock = (offset, size, held, flags)=>{
        replayed.push([offset, size]);
        return lock(offset, size, held, flags);
    };
    assert.equal(h.device(device, 'GetRenderState', [D3DRS.CULLMODE, 0x3100]), D3D_OK);
    assert.deepEqual(replayed, [[0, 16]], 'the range is replayed on the way into the host');
    assert.equal(h.box.memory.readU32(owner + SHADOW.RING_HEAD), 0, 'and the ring emptied');
    assert.equal(h.box.memory.readU32(block + BUFFER.TO), 0);
    assert.deepEqual([h.seam.shadow()?.lockCalls, h.seam.shadow()?.unlockCalls], [1, 1],
        'the calls the routines took, counted');

    // A lock the host takes is the block's too, so the guest refuses a second.
    assert.equal(h.box.trap(pointer, 'Lock', [0, 0, 0x3200, 0]), D3D_OK);
    assert.equal(h.box.memory.readU32(block + BUFFER.LOCKED), 1);
    assert.equal(h.box.memory.readU32(0x3200), base);
    assert.equal(h.release(pointer), 0);
});

test('a buffer lock that reaches the host is counted by what sent it past the guest routine',
    ()=>{
        const D3DLOCK_READONLY = 0x10;
        const D3DLOCK_DISCARD = 0x2000;
        const D3DUSAGE_DYNAMIC = 0x200;
        const h = seamed({ shadow: true });
        const root = h.create();
        const { device } = h.createDevice(root);
        const out = 0x3000;
        assert.equal(h.device(device, 'CreateVertexBuffer', [64, D3DUSAGE_DYNAMIC, 0,
            D3DPOOL.DEFAULT, out, 0]), D3D_OK);
        const pointer = h.box.memory.readU32(out);
        const owner = h.box.memory.readU32(device + 4);
        // A draw the ring holds, which the host plays before it answers.
        h.box.memory.writeU32(owner + SHADOW.DRAWS_PENDING, 1);
        h.box.trap(pointer, 'Lock', [0, 0, 0x3200, D3DLOCK_DISCARD]);
        // A second lock while it is held: they nest, each with its unlock.
        h.box.trap(pointer, 'Lock', [0, 0, 0x3200, 0]);
        assert.equal(h.box.trap(pointer, 'Unlock'), D3D_OK);
        assert.equal(h.box.trap(pointer, 'Unlock'), D3D_OK);
        h.box.trap(pointer, 'Lock', [0, 0, 0x3200, D3DLOCK_READONLY]);
        assert.equal(h.box.trap(pointer, 'Unlock'), D3D_OK);
        h.box.trap(pointer, 'Lock', [0, 0, 0x3200, 0]);
        assert.deepEqual(h.seam.shadow()?.hostLocks,
            { locked: 1, readonly: 1, pending: 1, lent: 0, other: 1 });
        assert.equal(h.release(pointer), 0);
    });

test('a texture level lock that reaches the host is counted by what sent it there, with its kind',
    ()=>{
        const h = seamed({ shadow: true });
        const root = h.create();
        const { device } = h.createDevice(root);
        const out = 0x3000;
        assert.equal(h.device(device, 'CreateTexture',
            [8, 4, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out, 0]), D3D_OK);
        const texture = h.box.memory.readU32(out);
        const owner = h.box.memory.readU32(device + 4);
        const locked = 0x3200;
        const lock = ()=>h.box.trap(texture, 'LockRect', [0, locked, 0, 0]);
        const unlock = ()=>assert.equal(h.box.trap(texture, 'UnlockRect', [0]), D3D_OK);
        // The level gets its block at the host's second lock: the first two have none.
        assert.equal(lock(), D3D_OK);
        unlock();
        assert.equal(lock(), D3D_OK);
        unlock();
        // A draw the ring holds may sample it.
        h.box.memory.writeU32(owner + SHADOW.DRAWS_PENDING, 1);
        assert.equal(lock(), D3D_OK);
        unlock();
        assert.equal(lock(), D3D_OK);
        lock();
        unlock();
        assert.deepEqual(h.seam.shadow()?.hostLevelLocks, { unplaced: 2, slow: 0, busy: 0,
            held: 1, pending: 1, other: 1 });
        assert.deepEqual(h.seam.shadow()?.hostLevelKinds,
            { [`8x4 ${D3DFMT.A8R8G8B8} u0 p${D3DPOOL.MANAGED}`]: 3, unreached: 2 },
            'a level locked once is not reached for it, nor for the count');
        assert.equal(h.release(texture), 0);
    });

test('with guest memory, a device\'s setters and draws run in the guest, and its getters answer'
    + ' from the block', ()=>{
    // The setters and the draws a program makes most write the command ring
    // (`commands.itest.js`); the getters that run in the guest read the block,
    // which the setters keep and the host mirrors -- at creation and after a
    // reset. A draw from the program's own memory stays with the host.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const guest = (/** @type {string} */ name)=>h.box.isGuest(device,
        slot(IDIRECT3DDEVICE9_SLOTS, name));
    for (const name of ['SetRenderState', 'GetRenderState', 'SetTransform', 'GetTransform',
        'SetTextureStageState', 'GetTextureStageState', 'SetMaterial', 'SetSamplerState',
        'SetTexture', 'SetStreamSource', 'SetVertexDeclaration', 'SetIndices', 'SetVertexShader',
        'SetPixelShader', 'SetFVF', 'SetVertexShaderConstantF', 'DrawPrimitive',
        'DrawIndexedPrimitive', 'DrawPrimitiveUP', 'DrawIndexedPrimitiveUP'])
    {
        assert.ok(guest(name), `${name} runs in the guest`);
    }
    for (const name of ['Clear', 'BeginScene', 'EndScene'])
    {
        assert.ok(guest(name), `${name} runs in the guest`);
    }
    assert.ok(!guest('Present'), 'the frame is paced on the host');

    const block = h.box.memory.readU32(device + 4);
    assert.notEqual(block, 0, 'the block is one word past the interface pointer');
    const at = (/** @type {number} */ offset)=>block + offset;
    assert.equal(h.box.memory.readU32(at(SHADOW.RENDER_STATES + D3DRS.CULLMODE * 4)), 3);
    h.box.memory.writeU32(at(SHADOW.RENDER_STATES + D3DRS.CULLMODE * 4), 1);
    const { parameters } = h.createDevice(root);
    assert.equal(h.device(device, 'Reset', [parameters]), D3D_OK);
    assert.equal(h.box.memory.readU32(at(SHADOW.RENDER_STATES + D3DRS.CULLMODE * 4)), 3,
        'a reset is mirrored into the block');
});

test('a state block applied mirrors into the block only the states it holds', ()=>{
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const block = h.box.memory.readU32(device + 4);
    const out = 0x3200;
    /** @param {[string, number[]][]} setters */
    const record = setters=>{
        assert.equal(h.device(device, 'BeginStateBlock'), D3D_OK);
        for (const [name, args] of setters)
        {
            assert.equal(h.device(device, name, args), D3D_OK, name);
        }
        assert.equal(h.device(device, 'EndStateBlock', [out]), D3D_OK);
        return h.box.memory.readU32(out);
    };
    const object = h.object(device);
    let reads = 0;
    for (const name of ['GetRenderState', 'GetTextureStageState', 'GetSamplerState',
        'GetTransform', 'GetMaterial'])
    {
        const original = object[name];
        object[name] = (/** @type {any[]} */ ...args)=>{
            reads++;
            return original.apply(object, args);
        };
    }
    const apply = (/** @type {number} */ stateBlock)=>h.box.trap(stateBlock, 'Apply');

    // Shaders and a declaration are not in the block: nothing is read back.
    const shaders = record([['SetVertexShader', [0]], ['SetPixelShader', [0]]]);
    reads = 0;
    assert.equal(apply(shaders), D3D_OK);
    assert.equal(reads, 0, 'a block of bindings reads no state back');

    // A render state is read back alone, and lands in the block.
    const cull = record([['SetRenderState', [D3DRS.CULLMODE, 1]]]);
    assert.equal(h.device(device, 'SetRenderState', [D3DRS.CULLMODE, 3]), D3D_OK);
    reads = 0;
    assert.equal(apply(cull), D3D_OK);
    assert.ok(reads <= 1, `${reads} reads for one render state`);
    assert.equal(h.box.memory.readU32(block + SHADOW.RENDER_STATES + D3DRS.CULLMODE * 4), 1);
    const value = 0x3300;
    assert.equal(h.device(device, 'GetRenderState', [D3DRS.CULLMODE, value]), D3D_OK);
    assert.equal(h.fields.readU32(value), 1);

    // A matrix and a stage state the block holds land in the block too.
    const matrix = 0x3400;
    for (let index = 0; index < 16; index++)
    {
        const bits = new Uint32Array(Float32Array.of(index + 1).buffer)[0];
        h.fields.writeU32(matrix + index * 4, bits);
    }
    const world = record([['SetTransform', [256, matrix]], ['SetTextureStageState', [1, 1, 2]]]);
    for (let index = 0; index < 16; index++)
    {
        h.fields.writeU32(matrix + index * 4, 0);
    }
    assert.equal(h.device(device, 'SetTransform', [256, matrix]), D3D_OK);
    assert.equal(apply(world), D3D_OK);
    assert.equal(new Float32Array(Uint32Array.of(h.box.memory.readU32(
        block + SHADOW.TRANSFORMS + transformSlot(256) * 64 + 4)).buffer)[0], 2);
    assert.equal(h.box.memory.readU32(block + SHADOW.STAGE_STATES
        + (SHADOW.STAGE_STATE_STRIDE + 1) * 4), 2);
});

test('the viewport and the sampler states the guest\'s getters read follow the device', ()=>{
    // GetViewport and GetSamplerState answer from the block in the guest:
    // whatever changes them on the host -- a host-made setter, a new render
    // target, a state block -- has to land there too.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const block = h.box.memory.readU32(device + 4);
    const viewport = ()=>Array.from({ length: 4 },
        (unused, i)=>h.box.memory.readU32(block + SHADOW.VIEWPORT + i * 4));
    const sampler = (/** @type {number} */ index, /** @type {number} */ type)=>
        h.box.memory.readU32(block + SHADOW.SAMPLER_STATES
            + (index * SHADOW.SAMPLER_STATE_STRIDE + type) * 4);
    const D3DSAMP_ADDRESSU = 1;
    const D3DSAMP_MAGFILTER = 5;

    const held = 0x3500;
    assert.equal(h.device(device, 'GetViewport', [held]), D3D_OK);
    assert.deepEqual(viewport(), Array.from({ length: 4 },
        (unused, i)=>h.box.memory.readU32(held + i * 4)), 'mirrored as the device was made');
    assert.equal(sampler(0, D3DSAMP_ADDRESSU), 1, 'WRAP, the default');

    assert.equal(h.device(device, 'SetSamplerState', [3, D3DSAMP_MAGFILTER, 2]), D3D_OK);
    assert.equal(sampler(3, D3DSAMP_MAGFILTER), 2, 'a setter the host made');

    const out = 0x3200;
    assert.equal(h.device(device, 'CreateRenderTarget',
        [32, 16, D3DFMT.A8R8G8B8, 0, 0, 0, out, 0]), D3D_OK);
    assert.equal(h.device(device, 'SetRenderTarget', [0, h.box.memory.readU32(out)]), D3D_OK);
    assert.deepEqual(viewport(), [0, 0, 32, 16], 'a new target is a new viewport');

    const rect = 0x3600;
    [1, 2, 8, 4].forEach((value, i)=>h.box.memory.writeU32(rect + i * 4, value));
    h.box.memory.writeU32(rect + 16, 0);
    h.box.memory.writeU32(rect + 20, 0x3f800000);
    assert.equal(h.device(device, 'BeginStateBlock'), D3D_OK);
    assert.equal(h.device(device, 'SetViewport', [rect]), D3D_OK);
    assert.equal(h.device(device, 'SetSamplerState', [1, D3DSAMP_ADDRESSU, 3]), D3D_OK);
    assert.equal(h.device(device, 'EndStateBlock', [out]), D3D_OK);
    assert.deepEqual(viewport(), [0, 0, 32, 16], 'recording sets nothing');
    assert.equal(sampler(1, D3DSAMP_ADDRESSU), 1);
    assert.equal(h.box.trap(h.box.memory.readU32(out), 'Apply'), D3D_OK);
    assert.deepEqual(viewport(), [1, 2, 8, 4], 'the state block\'s viewport');
    assert.equal(sampler(1, D3DSAMP_ADDRESSU), 3, 'and its sampler state');
});

test('a state block applied through the ring is made in order, and its states are mirrored'
    + ' before a getter reads them', ()=>{
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const owner = h.box.memory.readU32(device + 4);
    const ring = h.box.memory.readU32(owner + SHADOW.COMMANDS);
    const out = 0x3200;
    assert.equal(h.device(device, 'BeginStateBlock'), D3D_OK);
    assert.equal(h.device(device, 'SetRenderState', [D3DRS.CULLMODE, 2]), D3D_OK);
    assert.equal(h.device(device, 'EndStateBlock', [out]), D3D_OK);
    const block = h.box.memory.readU32(out);
    assert.equal(h.box.memory.readU32(block + 4), owner, 'the state block finds the device\'s');
    for (const name of ['Capture', 'Apply'])
    {
        assert.ok(h.box.isGuest(block, slot(IDIRECT3DSTATEBLOCK9_SLOTS, name)),
            `${name} in the guest`);
    }
    assert.equal(h.device(device, 'SetRenderState', [D3DRS.CULLMODE, 3]), D3D_OK);

    // What the routines leave: the block applied, then a state set after it.
    const words = [
        commandSlot('StateBlock.Apply'), 12, block,
        commandSlot('SetRenderState'), 16, D3DRS.FILLMODE, 2,
    ];
    h.box.memory.writeBytes(ring, new Uint8Array(new Uint32Array(words).buffer));
    h.box.memory.writeU32(owner + SHADOW.COMMAND_HEAD, words.length * 4);
    h.box.memory.writeU32(owner + SHADOW.FLAGS, FLAG_STALE);

    assert.equal(h.device(device, 'GetRenderState', [D3DRS.CULLMODE, out]), D3D_OK);
    assert.equal(h.box.memory.readU32(out), 2, 'the state the block holds');
    assert.equal(h.box.memory.readU32(owner + SHADOW.RENDER_STATES + D3DRS.CULLMODE * 4), 2,
        'mirrored for the guest\'s getter');
    assert.equal(h.box.memory.readU32(owner + SHADOW.FLAGS), 0, 'which may read it again');
    assert.equal(h.device(device, 'GetRenderState', [D3DRS.FILLMODE, out]), D3D_OK);
    assert.equal(h.box.memory.readU32(out), 2, 'and what was set after it, after it');
    assert.deepEqual(h.divergences, []);
});

test('a render target is set in the guest, and on the host it falls back to its viewport and'
    + ' size are the block\'s at once', ()=>{
    // The guest reads the surface's block for whether it is a target and
    // how large (`surfaceUsage`, `RENDER_TARGET_MIRROR`; the ring's gates
    // run it); the host's path, which a surface the guest leaves takes,
    // writes the viewport a new target brings and the size a later
    // viewport is checked against as it is set.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    assert.ok(h.box.isGuest(device, slot(IDIRECT3DDEVICE9_SLOTS, 'SetRenderTarget')));
    assert.ok(h.box.isGuest(device, slot(IDIRECT3DDEVICE9_SLOTS, 'SetDepthStencilSurface')));
    const owner = h.box.memory.readU32(device + 4);
    const out = 0x3200;
    assert.equal(h.device(device, 'CreateRenderTarget',
        [32, 16, D3DFMT.A8R8G8B8, 0, 0, 0, out, 0]), D3D_OK);
    const target = h.box.memory.readU32(out);
    assert.equal(h.device(device, 'SetRenderTarget', [0, target]), D3D_OK);
    assert.deepEqual(Array.from({ length: 4 },
        (unused, i)=>h.box.memory.readU32(owner + SHADOW.VIEWPORT + i * 4)), [0, 0, 32, 16],
    'the target\'s whole');
    assert.deepEqual([h.box.memory.readU32(owner + SHADOW.TARGET_WIDTH),
        h.box.memory.readU32(owner + SHADOW.TARGET_HEIGHT)], [32, 16]);
    // GetRenderTarget's pair is the surface and its count's word, the third
    // of its interface's, there for the guest's GetRenderTarget to answer.
    const cell = h.box.memory.readU32(target + 8);
    assert.notEqual(cell, 0, 'the surface counts in guest memory');
    assert.deepEqual([h.box.memory.readU32(owner + SHADOW.TARGETS),
        h.box.memory.readU32(owner + SHADOW.TARGETS + 4),
        h.box.memory.readU32(owner + SHADOW.TARGETS_VALID) & 1], [target, cell, 1]);
    // The program lets go of the target while the device holds it: the
    // device keeps it.
    assert.equal(h.release(target), 0);
    assert.deepEqual(h.divergences, []);
});

test('the block says whether a depth surface is set and whether it holds a stencil, which a'
    + ' depth or stencil Clear in the guest reads', ()=>{
    // Clear's routine takes ZBUFFER with `DRAW.DEPTH` and STENCIL with
    // `DRAW.STENCIL` too (the ring's gates run it); the host writes the bits
    // after its own calls, and SetDepthStencilSurface's routine keeps them.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    assert.ok(h.box.isGuest(device, slot(IDIRECT3DDEVICE9_SLOTS, 'Clear')));
    const owner = h.box.memory.readU32(device + 4);
    const bits = ()=>h.box.memory.readU32(owner + SHADOW.DRAWABLE) & (DRAW.DEPTH | DRAW.STENCIL);
    const out = 0x3200;
    for (const [format, expected] of /** @type {[number, number][]} */ ([
        [D3DFMT.D24X8, DRAW.DEPTH], [D3DFMT.D24S8, DRAW.DEPTH | DRAW.STENCIL]]))
    {
        assert.equal(h.device(device, 'CreateDepthStencilSurface',
            [16, 16, format, 0, 0, 0, out, 0]), D3D_OK);
        const depth = h.box.memory.readU32(out);
        assert.equal(h.device(device, 'SetDepthStencilSurface', [depth]), D3D_OK);
        assert.equal(bits(), expected, `format ${format}`);
        h.release(depth);
    }
    assert.equal(h.device(device, 'SetDepthStencilSurface', [0]), D3D_OK);
    assert.equal(bits(), 0, 'none');
    assert.deepEqual(h.divergences, []);
});

test('a surface\'s description is in its block, which the guest\'s GetDesc answers from', ()=>{
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const out = 0x3200;
    assert.equal(h.device(device, 'CreateRenderTarget',
        [32, 16, D3DFMT.A8R8G8B8, 0, 0, 0, out, 0]), D3D_OK);
    const surface = h.box.memory.readU32(out);
    assert.ok(h.box.isGuest(surface, slot(IDIRECT3DSURFACE9_SLOTS, 'GetDesc')));
    const block = h.box.memory.readU32(surface + 4);
    assert.notEqual(block, 0);
    const desc = 0x3300;
    assert.equal(h.box.trap(surface, 'GetDesc', [desc]), D3D_OK, 'the host\'s answer');
    assert.deepEqual(Array.from({ length: 8 },
        (unused, i)=>h.box.memory.readU32(block + SURFACE.DESC + i * 4)),
    Array.from({ length: 8 }, (unused, i)=>h.box.memory.readU32(desc + i * 4)), 'is the block\'s');
    assert.equal(h.box.memory.readU32(block + SURFACE.DESC + 24), 32, 'Width');
    assert.equal(h.box.memory.readU32(block + SURFACE.DESC + 28), 16, 'Height');
});

test('a create refused for its shared handle leaves no pointer behind', ()=>{
    // d3d9ex.c test_user_memory goes on to use what a refused create left in
    // its out-parameter: a pointer from an earlier call there is a call into
    // a freed object.
    const h = seamed();
    assert.equal(h.seam.publishRootEx(h.root, 0x2200), D3D_OK);
    const { device } = h.createDevice(h.box.memory.readU32(0x2200));
    const out = 0x3000;
    for (const [name, args, hr] of /** @type {[string, number[], number][]} */ ([
        ['CreateTexture', [8, 4, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out, 0x4000],
            D3DERR_INVALIDCALL],
        ['CreateOffscreenPlainSurface', [8, 4, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out, 0x4000],
            D3DERR_INVALIDCALL],
        ['CreateVertexBuffer', [16, 0, 0, D3DPOOL.SYSTEMMEM, out, 0x4000], D3DERR_NOTAVAILABLE],
    ]))
    {
        h.box.memory.writeU32(out, 0xdeadbeef);
        assert.equal(h.device(device, name, args), hr, name);
        assert.equal(h.box.memory.readU32(out), 0, `${name} cleared its out-parameter`);
    }
});

test('an Ex device keeps a system-memory surface in the program\'s own memory', ()=>{
    // Wine's d3d9ex test_user_memory: the shared handle holds its address.
    const h = seamed();
    assert.equal(h.seam.publishRootEx(h.root, 0x2200), D3D_OK);
    const { device } = h.createDevice(h.box.memory.readU32(0x2200));
    const out = 0x3000;
    const handle = 0x3100;
    // Below where the seam allocates (`machine`).
    const mem = 0x8000;
    h.box.memory.writeU32(handle, mem);
    for (const [name, args] of /** @type {[string, number[]][]} */ ([
        ['CreateOffscreenPlainSurface', [8, 8, D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, out, handle]],
    ]))
    {
        assert.equal(h.device(device, name, args), D3D_OK, name);
        const surface = h.box.memory.readU32(out);
        const locked = 0x3200;
        assert.equal(h.box.call(surface, slot(IDIRECT3DSURFACE9_SLOTS, 'LockRect'),
            [locked, 0, 0]), D3D_OK);
        assert.equal(h.fields.readU32(locked + D3DLOCKED_RECT.pBits), mem, `${name} pBits`);
        assert.equal(h.box.call(surface, slot(IDIRECT3DSURFACE9_SLOTS, 'UnlockRect'), []), D3D_OK);
        assert.equal(h.release(surface), 0);
    }
});

test('an Ex device makes what is asked to be shared, and writes its handle', ()=>{
    // Wine's d3d9ex test_shared_handle, whose handles start at null.
    const h = seamed();
    assert.equal(h.seam.publishRootEx(h.root, 0x2200), D3D_OK);
    const { device } = h.createDevice(h.box.memory.readU32(0x2200));
    const [out, handle] = [0x3000, 0x3100];
    const { DEFAULT } = D3DPOOL;
    const handles = new Set();
    for (const [name, args] of /** @type {[string, number[]][]} */ ([
        ['CreateTexture', [128, 128, 1, 0, D3DFMT.A8R8G8B8, DEFAULT, out, handle]],
        ['CreateOffscreenPlainSurface', [128, 128, D3DFMT.A8R8G8B8, DEFAULT, out, handle]],
        ['CreateVertexBuffer', [16, 0, 0, DEFAULT, out, handle]],
        ['CreateCubeTexture', [8, 0, 0, D3DFMT.A8R8G8B8, DEFAULT, out, handle]],
        ['CreateVolumeTexture', [4, 4, 4, 0, 0, D3DFMT.A8R8G8B8, DEFAULT, out, handle]],
        ['CreateRenderTarget', [128, 128, D3DFMT.A8R8G8B8, 0, 0, 1, out, handle]],
        ['CreateDepthStencilSurface', [128, 128, D3DFMT.D24X8, 0, 0, 1, out, handle]],
    ]))
    {
        h.box.memory.writeU32(handle, 0);
        assert.equal(h.device(device, name, args), D3D_OK, name);
        handles.add(h.box.memory.readU32(handle));
        assert.equal(h.release(h.box.memory.readU32(out)), 0);
    }
    assert.equal(handles.size, 7, 'each its own');
    assert.ok([...handles].every(one=>one >>> 30 === 3));
    h.box.memory.writeU32(handle, 0);
    assert.equal(h.device(device, 'CreateIndexBuffer', [16, 0, 101, DEFAULT, out, handle]),
        D3DERR_INVALIDCALL, 'but an index buffer');
    // The handle of a texture there is opens it; one that is gone, or was never, does not.
    h.box.memory.writeU32(handle, 0);
    const texture = [128, 128, 1, 0, D3DFMT.A8R8G8B8, DEFAULT, out, handle];
    assert.equal(h.device(device, 'CreateTexture', texture), D3D_OK);
    const first = h.box.memory.readU32(out);
    assert.equal(h.device(device, 'CreateTexture', texture), D3D_OK);
    assert.notEqual(h.box.memory.readU32(out), first);
    assert.equal(h.release(h.box.memory.readU32(out)), 0);
    assert.equal(h.release(first), 0);
    assert.equal(h.device(device, 'CreateTexture', texture), D3DERR_INVALIDCALL);
    assert.equal(h.box.memory.readU32(out), 0);
});

test('a device of the plain interface answers any shared handle with E_NOTIMPL', ()=>{
    // Wine's test_shared_handle: before anything else is looked at.
    const h = seamed();
    const { device } = h.createDevice(h.create());
    const out = 0x3000;
    for (const [name, args] of /** @type {[string, number[]][]} */ ([
        ['CreateTexture', [8, 4, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, out, 0x4000]],
        ['CreateCubeTexture', [8, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, out, 0x4000]],
        ['CreateVolumeTexture', [8, 4, 2, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, out, 0x4000]],
        ['CreateOffscreenPlainSurface', [8, 4, D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, out, 0x4000]],
        ['CreateRenderTarget', [8, 4, D3DFMT.A8R8G8B8, 0, 0, 0, out, 0x4000]],
        ['CreateDepthStencilSurface', [8, 4, D3DFMT.D24S8, 0, 0, 0, out, 0x4000]],
        ['CreateVertexBuffer', [16, 0, 0, D3DPOOL.SYSTEMMEM, out, 0x4000]],
        ['CreateIndexBuffer', [16, 0, 101, D3DPOOL.DEFAULT, out, 0x4000]],
    ]))
    {
        h.box.memory.writeU32(out, 0xdeadbeef);
        assert.equal(h.device(device, name, args), E_NOTIMPL, name);
        assert.equal(h.box.memory.readU32(out), 0xdeadbeef, `${name} wrote nothing`);
    }
});

test("an Ex device's GetDirect3D hands back the IDirect3D9Ex that made it", ()=>{
    // d3d9ex.c test_reset_ex calls IDirect3D9Ex methods through what
    // GetDirect3D answers: the plain interface's table ends before them.
    const h = seamed();
    assert.equal(h.seam.publishRootEx(h.root, 0x2200), D3D_OK);
    const ex = h.box.memory.readU32(0x2200);
    const { hr, device } = h.createDevice(ex);
    assert.equal(hr, D3D_OK);
    assert.equal(h.device(device, 'GetDirect3D', [0x3000]), D3D_OK);
    assert.equal(h.box.memory.readU32(0x3000), ex);

    const other = seamed();
    const plain = other.create();
    const made = other.createDevice(plain);
    assert.equal(other.device(made.device, 'GetDirect3D', [0x3004]), D3D_OK);
    assert.equal(other.box.memory.readU32(0x3004), plain, 'a plain device, the plain interface');
});

test('a texture locked by the host comes after the draws the command ring holds that sample it',
    ()=>{
        // A program draws with a texture, then rewrites it in the same frame:
        // the draw is in the ring, and must be made before the lock lets the
        // texture change under it. The lock is the host's here, as the guest's
        // routine leaves it while a draw waits in the ring.
        const h = seamed({ shadow: true, traps: new Set(['locks']) });
        const root = h.create();
        const { device } = h.createDevice(root);
        const owner = h.box.memory.readU32(device + 4);
        const ring = h.box.memory.readU32(owner + SHADOW.COMMANDS);
        const out = 0x3000;
        assert.equal(h.device(device, 'CreateTexture', [4, 4, 1, 0, D3DFMT.A8R8G8B8,
            D3DPOOL.MANAGED, out, 0]), D3D_OK);
        const texture = h.box.memory.readU32(out);
        const words = [
            slot(IDIRECT3DDEVICE9_SLOTS, 'SetTexture'), 16, 0, texture,
            slot(IDIRECT3DDEVICE9_SLOTS, 'DrawIndexedPrimitive'), 32, 4, 0, 0, 4, 0, 2,
        ];
        h.box.memory.writeBytes(ring, new Uint8Array(new Uint32Array(words).buffer));
        h.box.memory.writeU32(owner + SHADOW.COMMAND_HEAD, words.length * 4);

        /** @type {string[]} */
        const order = [];
        const made = h.object(device);
        const draw = made.DrawIndexedPrimitive.bind(made);
        made.DrawIndexedPrimitive = (/** @type {any[]} */ ...args)=>{
            order.push('draw');
            return draw(...args);
        };
        const object = h.object(texture);
        const lock = object.LockRect.bind(object);
        object.LockRect = (/** @type {any[]} */ ...args)=>{
            order.push('lock');
            return lock(...args);
        };
        const locked = 0x3200;
        assert.equal(h.box.call(texture, slot(IDIRECT3DTEXTURE9_SLOTS, 'LockRect'),
            [0, locked, 0, 0]), D3D_OK);
        assert.deepEqual(order, ['draw', 'lock']);
        assert.equal(h.box.call(texture, slot(IDIRECT3DTEXTURE9_SLOTS, 'UnlockRect'), [0]),
            D3D_OK);
        h.release(texture);
        assert.equal(h.release(device), 0);
        h.release(root);
    });

test('with guest memory, the calls the command ring carried are made at the next entry, in order',
    ()=>{
        // As the routines leave them (`commands.itest.js`): records in the ring
        // and the head past them. Each draw meets the state set just before
        // it, not the latest. A call the device refuses was told D3D_OK in the
        // guest, so it is a divergence, said once; and a record a routine has
        // taken the space for but not finished stops the host until it is.
        const h = seamed({ shadow: true });
        const root = h.create();
        const { device } = h.createDevice(root);
        const viewportSlot = slot(IDIRECT3DDEVICE9_SLOTS, 'SetViewport');
        assert.ok(h.box.isGuest(device, viewportSlot), 'SetViewport runs in the guest');
        assert.ok(h.box.isGuest(device, slot(IDIRECT3DDEVICE9_SLOTS, 'DrawIndexedPrimitive')));
        const owner = h.box.memory.readU32(device + 4);
        const ring = h.box.memory.readU32(owner + SHADOW.COMMANDS);
        assert.notEqual(ring, 0, 'the device has a ring');
        assert.ok(h.box.memory.readU32(owner + SHADOW.COMMAND_BYTES) >= 0x8000);
        const out = 0x3000;
        assert.equal(h.device(device, 'CreateTexture', [4, 4, 1, 0, D3DFMT.A8R8G8B8,
            D3DPOOL.MANAGED, out, 0]), D3D_OK);
        const texture = h.box.memory.readU32(out);
        /** @type {number[]} */
        const words = [];
        /** @param {string} name @param {number[]} args @param {number[]} data */
        const record = (name, args, data = [])=>{
            const at = ring + words.length * 4;
            const pointer = args.indexOf(-1);
            words.push(slot(IDIRECT3DDEVICE9_SLOTS, name), (2 + args.length + data.length) * 4,
                ...args.map((arg, i)=>(i === pointer ? at + 8 + args.length * 4 : arg)), ...data);
        };
        const one = new Uint32Array(new Float32Array([1]).buffer)[0];
        record('SetViewport', [-1], [8, 16, 32, 24, 0, one]);
        record('LightEnable', [2, 1]);
        record('SetRenderState', [D3DRS.CULLMODE, 1]);
        record('SetTexture', [0, texture]);
        record('DrawIndexedPrimitive', [4, 0, 0, 4, 0, 2]);
        record('SetRenderState', [D3DRS.CULLMODE, 3]);
        record('SetTexture', [0, 0]);
        record('DrawIndexedPrimitive', [4, 0, 0, 4, 0, 2]);
        record('SetViewport', [-1], [0, 0, 64, 48, 0, one]);
        // Past the 256 registers a hardware device has: refused, twice.
        record('SetVertexShaderConstantF', [255, -1, 2], new Array(8).fill(one));
        record('SetVertexShaderConstantF', [255, -1, 2], new Array(8).fill(one));
        const whole = words.length * 4;
        // One more whose space was taken and whose length is not there yet.
        record('LightEnable', [5, 1]);
        words[whole / 4 + 1] = 0;
        h.box.memory.writeBytes(ring, new Uint8Array(new Uint32Array(words).buffer));
        h.box.memory.writeU32(owner + SHADOW.COMMAND_HEAD, words.length * 4);

        const made = h.object(device);
        /** @type {[number, any][]} */
        const draws = [];
        const draw = made.DrawIndexedPrimitive.bind(made);
        /** @param {any[]} args */
        made.DrawIndexedPrimitive = (...args)=>{
            /** @type {{ value?: number }} */
            const cull = {};
            /** @type {{ texture?: any }} */
            const bound = {};
            made.GetRenderState(D3DRS.CULLMODE, cull);
            made.GetTexture(0, bound);
            draws.push([cull.value ?? -1, bound.texture ?? null]);
            // What GetTexture handed back carries a reference of its own.
            bound.texture?.release();
            return draw(...args);
        };
        assert.equal(h.device(device, 'GetViewport', [out]), D3D_OK);
        assert.deepEqual(h.fields.readStruct(out, D3DVIEWPORT9, ['MinZ', 'MaxZ']),
            { X: 0, Y: 0, Width: 64, Height: 48, MinZ: 0, MaxZ: 1 }, 'the later viewport won');
        assert.deepEqual(draws, [[1, h.object(texture)], [3, null]],
            'each draw with the state set before it');
        assert.equal(h.device(device, 'GetLightEnable', [2, out]), D3D_OK);
        assert.notEqual(h.box.memory.readU32(out), 0, 'and the light is on');
        const refusals = h.divergences.filter(line=>line.includes('SetVertexShaderConstantF'));
        assert.equal(refusals.length, 1, h.divergences.join('\n'));
        assert.equal(h.seam.shadow()?.commandCalls, 11);
        assert.equal(h.device(device, 'GetLightEnable', [5, out]), D3DERR_INVALIDCALL,
            'the unfinished one is not made: light 5 is still one the device has never had');

        h.box.memory.writeU32(ring + whole + 4, 16);
        assert.equal(h.device(device, 'GetLightEnable', [5, out]), D3D_OK);
        assert.notEqual(h.box.memory.readU32(out), 0, 'until it is whole');
        assert.equal(h.seam.shadow()?.commandCalls, 12);
        assert.equal(draws.length, 2, 'and nothing is made twice');
        h.release(texture);
        assert.equal(h.release(device), 0);
        h.release(root);
    });

test('a level asked for with no pointer to put it in is refused and takes no reference', ()=>{
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    const out = 0x3000;
    assert.equal(h.device(device, 'CreateTexture',
        [16, 16, 1, 0, D3DFMT.X8R8G8B8, D3DPOOL.MANAGED, out, 0]), D3D_OK);
    const texture = h.box.memory.readU32(out);
    assert.equal(h.box.call(texture, slot(IDIRECT3DTEXTURE9_SLOTS, 'GetSurfaceLevel'), [0, 0]),
        D3DERR_INVALIDCALL);
    assert.equal(h.release(texture), 0, 'the texture\'s last Release is its last');
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('every slot of a texture\'s table, and of its other kinds\', is something to call', ()=>{
    // A slot left zero sends whoever calls it -- D3DX's OnLostDevice asking a
    // texture parameter its level's pool -- to guest address zero.
    for (const shadow of [false, true])
    {
        const h = seamed({ shadow });
        const root = h.create();
        const { device } = h.createDevice(root);
        const out = 0x3000;
        for (const [name, args,
            slots] of /** @type {[string, number[], readonly [string, number, string?][]][]} */ ([
                ['CreateTexture', [8, 8, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out, 0],
                    IDIRECT3DTEXTURE9_SLOTS],
                ['CreateTexture', [8, 8, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, out, 0],
                    IDIRECT3DTEXTURE9_SLOTS],
            ]))
        {
            assert.equal(h.device(device, name, args), D3D_OK);
            const object = h.box.memory.readU32(out);
            const table = h.box.memory.readU32(object);
            const zero = slots.map(([method], i)=>[method, h.box.memory.readU32(table + i * 4)])
                .filter(([, address])=>address === 0).map(([method])=>method);
            assert.deepEqual(zero, [], `${name} ${args[5]}, shadow: ${shadow}`);
        }
    }
});

test('what never changes of a resource is answered in the guest, as the host answers it', ()=>{
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const { memory } = h.box;
    const HANDED = -1;
    // What the functions read and write of it: the rest of the guest's helpers are not theirs.
    const guest = /** @type {any} */ ({
        u32: (/** @type {number} */ at)=>memory.readU32(at),
        setU32: (/** @type {number} */ at, /** @type {number} */ value)=>
            memory.writeU32(at, value >>> 0),
        host: ()=>HANDED,
        pointerBytes: 4,
    });
    const out = 0x3000;
    const desc = 0x3100;
    const words = ()=>Array.from({ length: 8 }, (_, k)=>memory.readU32(desc + k * 4));
    const clear = ()=>words().forEach((_, k)=>memory.writeU32(desc + k * 4, 0xdeadbeef));
    const format = D3DFMT.A8R8G8B8;
    for (const [name, args, slots, type, levels] of
        /** @type {[string, number[], readonly [string, number, string?][], number, number][]} */ ([
            ['CreateTexture', [16, 8, 3, 0, format, D3DPOOL.MANAGED, out, 0],
                IDIRECT3DTEXTURE9_SLOTS, 3, 3],
            ['CreateTexture', [16, 8, 0, 0, format, D3DPOOL.DEFAULT, out, 0],
                IDIRECT3DTEXTURE9_SLOTS, 3, 5],
            ['CreateCubeTexture', [8, 0, 0, format, D3DPOOL.MANAGED, out, 0],
                IDIRECT3DCUBETEXTURE9_SLOTS, 5, 4],
            ['CreateVolumeTexture', [8, 8, 4, 2, 0, format, D3DPOOL.MANAGED, out, 0],
                IDIRECT3DVOLUMETEXTURE9_SLOTS, 4, 2],
            ['CreateVertexBuffer', [96, 0x208, 0x12, D3DPOOL.DEFAULT, out, 0],
                IDIRECT3DVERTEXBUFFER9_SLOTS, 6, 0],
            ['CreateVertexBuffer', [64, 0, 0, D3DPOOL.MANAGED, out, 0],
                IDIRECT3DVERTEXBUFFER9_SLOTS, 6, 0],
            ['CreateIndexBuffer', [48, 8, 102, D3DPOOL.MANAGED, out, 0],
                IDIRECT3DINDEXBUFFER9_SLOTS, 7, 0],
        ]))
    {
        assert.equal(h.device(device, name, args), 0, name);
        const object = memory.readU32(out);
        const code = memory.readU32(memory.readU32(object) + slot(slots, 'GetType') * 4);
        assert.ok(h.box.isGuest(object, slot(slots, 'GetType')), `${name}: its type`);
        // mov eax, the type.
        assert.equal(memory.readU32(code) & 0xff, 0xb8);
        assert.equal(memory.readU32(code + 1), type, name);
        assert.equal(h.box.host(object, 'GetType'), type, name);
        if (levels > 0)
        {
            assert.ok(h.box.isGuest(object, slot(slots, 'GetLevelCount')), name);
            assert.equal(guestCode.GetLevelCount(guest, object), levels, name);
            assert.equal(h.box.host(object, 'GetLevelCount'), levels, name);
            continue;
        }
        assert.ok(h.box.isGuest(object, slot(slots, 'GetDesc')), name);
        clear();
        assert.equal(guestCode.BufferGetDesc(guest, object, desc), 0, name);
        const told = words();
        clear();
        assert.equal(h.box.host(object, 'GetDesc', [desc]), 0);
        assert.deepEqual(told, words(), name);
        assert.equal(guestCode.BufferGetDesc(guest, object, 0), HANDED, 'nowhere to write');
    }
});

test('the guest\'s TestCooperativeLevel and a query\'s methods answer and write as the host\'s,'
    + ' or leave the call to it', ()=>{
    // The x86 is its JavaScript's (`inguest.test.js`); here the JavaScript
    // runs over the seam's own memory beside the host's methods, on random
    // calls to an event query and an occlusion one, before and after a loss.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const memory = h.box.memory;
    const HANDED = -1;
    // What the functions read and write of it: the rest of the guest's helpers are not theirs.
    const guest = /** @type {any} */ ({
        u32: (/** @type {number} */ at)=>memory.readU32(at),
        setU32: (/** @type {number} */ at, /** @type {number} */ value)=>
            memory.writeU32(at, value >>> 0),
        host: ()=>HANDED,
        pointerBytes: 4,
    });
    for (const name of ['TestCooperativeLevel'])
    {
        assert.ok(h.box.isGuest(device, slot(IDIRECT3DDEVICE9_SLOTS, name)), name);
    }
    const out = 0x3200;
    /** @type {number[]} */
    const queries = [];
    for (const type of [D3DQUERYTYPE.EVENT, D3DQUERYTYPE.OCCLUSION])
    {
        assert.equal(h.device(device, 'CreateQuery', [type, out]), D3D_OK);
        const query = memory.readU32(out);
        for (const name of ['GetType', 'GetDataSize', 'Issue', 'GetData'])
        {
            assert.ok(h.box.isGuest(query, slot(IDIRECT3DQUERY9_SLOTS, name)), name);
        }
        queries.push(query);
    }
    const data = 0x3300;
    const next = (seed=>()=>(seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8)(7);
    let inGuest = 0;
    /**
     * @param {(...args: any[]) => number} js @param {number} pointer @param {string} name
     * @param {number[]} args
     */
    const both = (js, pointer, name, args)=>{
        memory.writeU32(data, 0xdeadbeef);
        const answer = js(guest, pointer, ...args) >>> 0;
        const written = memory.readU32(data);
        memory.writeU32(data, 0xdeadbeef);
        const hostAnswer = h.box.trap(pointer, name, args);
        if (answer === HANDED >>> 0)
        {
            return;
        }
        inGuest++;
        assert.equal(answer, hostAnswer >>> 0, `${name}(${args})`);
        assert.equal(written, memory.readU32(data), `${name}(${args}) writes`);
    };
    for (let round = 0; round < 400; round++)
    {
        if (round === 300)
        {
            // A loss the host is told of at its next entry, the guest after it.
            h.publisher.objectAt(device).injectDeviceLoss(true);
            h.device(device, 'Present', [0, 0, 0, 0]);
        }
        both(guestCode.TestCooperativeLevel, device, 'TestCooperativeLevel', []);
        const query = queries[next() % 2];
        const flags = [0, 1, 2, 3][next() % 4];
        const size = [0, 1, 4, 8][next() % 4];
        const pointer = next() % 5 === 0 ? 0 : data;
        both(guestCode.QueryGetType, query, 'GetType', []);
        both(guestCode.QueryGetDataSize, query, 'GetDataSize', []);
        both(guestCode.QueryIssue, query, 'Issue', [flags]);
        both(guestCode.QueryGetData, query, 'GetData', [pointer, size, next() % 2]);
    }
    assert.ok(inGuest > 800, `${inGuest} answered in the guest`);
    assert.equal(guestCode.TestCooperativeLevel(guest, device), HANDED,
        'a lost device is the host\'s');
});

test('an occlusion count that does not come leaves one poll in so many to the host', ()=>{
    // The Gothic 3 demo stopped with every poll S_FALSE in the guest: the
    // count it waited for never reached the block. The host's look at a poll
    // is what brought it in before; so many polls on, one is the host's again.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const memory = h.box.memory;
    const HANDED = -1;
    const guest = /** @type {any} */ ({
        u32: (/** @type {number} */ at)=>memory.readU32(at),
        setU32: (/** @type {number} */ at, /** @type {number} */ value)=>
            memory.writeU32(at, value >>> 0),
        host: ()=>HANDED,
        pointerBytes: 4,
    });
    const out = 0x3200;
    assert.equal(h.device(device, 'CreateQuery', [D3DQUERYTYPE.OCCLUSION, out]), D3D_OK);
    const query = memory.readU32(out);
    const object = h.publisher.objectAt(query);
    let hostPolls = 0;
    object.GetData = ()=>{
        hostPolls++;
        object.countsLater = true;
        return S_FALSE;
    };
    const data = 0x3300;
    assert.equal(h.box.trap(query, 'GetData', [data, 4, 0]), S_FALSE);
    for (let round = 0; round < 3; round++)
    {
        let inGuest = 0;
        while (guestCode.QueryGetData(guest, query, data, 4, 0) === S_FALSE)
        {
            inGuest++;
            assert.ok(inGuest <= POLLS_BETWEEN, 'never more than so many in a row');
        }
        assert.equal(inGuest, POLLS_BETWEEN);
        assert.equal(h.box.trap(query, 'GetData', [data, 4, 0]), S_FALSE, 'then the host\'s');
    }
    assert.equal(hostPolls, 4);
});

test('an occlusion count told as it comes is polled in the guest as the host answers it, S_FALSE'
    + ' till then and the count after, each measurement anew', ()=>{
    // A device recorded for a graphics worker asks for a count at the first
    // poll and is told it later (`whenCounted`); the Gothic 3 demo polled
    // 28.5 million times waiting, every poll a crossing. Here a query counts
    // as that one does, the count coming at random between the calls.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const memory = h.box.memory;
    const HANDED = -1;
    const guest = /** @type {any} */ ({
        u32: (/** @type {number} */ at)=>memory.readU32(at),
        setU32: (/** @type {number} */ at, /** @type {number} */ value)=>
            memory.writeU32(at, value >>> 0),
        host: ()=>HANDED,
        pointerBytes: 4,
    });
    const out = 0x3200;
    assert.equal(h.device(device, 'CreateQuery', [D3DQUERYTYPE.OCCLUSION, out]), D3D_OK);
    const query = memory.readU32(out);
    const object = h.publisher.objectAt(query);
    /** The measurement's count once it has come, null while it has not. */
    let counted = /** @type {number | null} */ (null);
    let asked = false;
    let measured = 0;
    object.Issue = ()=>{
        counted = null;
        asked = false;
        measured++;
        return D3D_OK;
    };
    object.GetData = (/** @type {{ value?: number } | null} */ held)=>{
        if (counted === null)
        {
            asked = true;
            object.countsLater = true;
            return S_FALSE;
        }
        if (held)
        {
            held.value = counted;
        }
        return D3D_OK;
    };
    const data = 0x3300;
    const next = (seed=>()=>(seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8)(11);
    let inGuest = 0;
    let polledInGuest = 0;
    /** @param {(...args: any[]) => number} js @param {string} name @param {number[]} args */
    const both = (js, name, args)=>{
        // Both words: a count is 64 bits where there is room for them.
        memory.writeU32(data, 0xdeadbeef);
        memory.writeU32(data + 4, 0xdeadbeef);
        const answer = js(guest, query, ...args) >>> 0;
        const written = [memory.readU32(data), memory.readU32(data + 4)];
        memory.writeU32(data, 0xdeadbeef);
        memory.writeU32(data + 4, 0xdeadbeef);
        const hostAnswer = h.box.trap(query, name, args);
        if (answer === HANDED >>> 0)
        {
            return;
        }
        inGuest++;
        if (answer === S_FALSE)
        {
            polledInGuest++;
        }
        assert.equal(answer, hostAnswer >>> 0, `${name}(${args})`);
        assert.deepEqual(written, [memory.readU32(data), memory.readU32(data + 4)],
            `${name}(${args}) writes`);
        if (name === 'GetData' && answer === D3D_OK && args[0] !== 0 && args[1] === 8)
        {
            assert.equal(written[1], 0, 'a count with room for 64 bits has its high word');
            wide++;
        }
    };
    let wide = 0;
    for (let round = 0; round < 600; round++)
    {
        const roll = next() % 10;
        if (roll === 0)
        {
            both(guestCode.QueryIssue, 'Issue', [[1, 2][next() % 2]]);
        }
        else if (roll === 1 && asked && counted === null)
        {
            // The count comes, as the played side sends it: a measurement's.
            counted = next() % 1000;
            object.whenCounted?.(counted);
        }
        else if (roll === 2 && asked && counted === null)
        {
            // An answer that was no count yet: the next poll asks again.
            asked = false;
            object.whenCounted?.(null);
        }
        else
        {
            both(guestCode.QueryGetData, 'GetData', [next() % 5 === 0 ? 0 : data,
                [0, 4, 8][next() % 3], next() % 2]);
        }
    }
    assert.ok(measured > 20, `${measured} measurements`);
    assert.ok(wide > 5, `${wide} counts read into eight bytes`);
    assert.ok(polledInGuest > 50 && inGuest > polledInGuest,
        `${polledInGuest} polls not done and ${inGuest - polledInGuest} counts in the guest`);
});

test('a Present under vertical sync is held to the display\'s rate, and to a mode it shows', ()=>{
    // The display's rate is the person's (the bottle's maxFps): 120 there holds
    // a windowed device's frames to 120; a full-screen device asking for 120 on
    // a display of 60 is in a mode of 60, the most that display shows.
    for (const [refresh, windowed, asked, held] of [[120, 1, 0, 120], [120, 0, 120, 120],
        [60, 0, 120, 60], [60, 1, 0, 60], [120, 0, 60, 60]])
    {
        const h = seamed({ screen: { ...SCREEN, refresh }, paced: true });
        const root = h.create();
        const { device } = h.createDevice(root, { BackBufferWidth: 640, BackBufferHeight: 480,
            Windowed: windowed, hDeviceWindow: windowed ? HWND : 0x777,
            FullScreen_RefreshRateInHz: asked });
        assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
        const pacing = h.seam.presentPacing();
        assert.equal(pacing.presents, 1);
        assert.equal(pacing.hz, held, `a display of ${refresh}, ${windowed ? 'windowed'
            : `asking ${asked}`}`);
    }
});

const D3DPRESENT_INTERVAL_IMMEDIATE = 0x80000000;

test('a Present is paced by the interval of the device presenting, not of the one made last', ()=>{
    // A game's first start probes its card with a second device of its own,
    // IMMEDIATE, and lets it go: the device it draws with keeps vertical sync.
    // Paced by the last device made, its frames ran unpaced, its cinematics
    // and menus several times their speed, until a Reset of its own.
    const h = seamed({ screen: { ...SCREEN, refresh: 60 }, paced: true });
    const root = h.create();
    const { device } = h.createDevice(root, { BackBufferWidth: 640, BackBufferHeight: 480,
        Windowed: 1, hDeviceWindow: HWND });
    const probe = h.createDevice(root, { BackBufferWidth: 640, BackBufferHeight: 480,
        Windowed: 1, hDeviceWindow: HWND, PresentationInterval: D3DPRESENT_INTERVAL_IMMEDIATE });
    assert.equal(h.device(probe.device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.equal(h.seam.presentPacing().interval, '0x80000000', 'the probe presents unpaced');
    assert.equal(h.device(device, 'Present', [0, 0, 0, 0]), D3D_OK);
    assert.equal(h.seam.presentPacing().interval, '0x0',
        'the device it draws with presents at its own interval, DEFAULT: paced');
});

test('a declaration keeps its count in the guest, as a texture does', ()=>{
    // A program that sets its declaration and shaders before every draw takes
    // and gives back a reference on each, every time: counted on the host,
    // that was two crossings per object per draw.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const elements = 0x3000;
    h.box.services.writeMemory(elements, Uint8Array.from([
        0, 0, 0, 0, D3DDECLTYPE.FLOAT3, 0, D3DDECLUSAGE.POSITION, 0,
        0xff, 0, 0, 0, D3DDECLTYPE.UNUSED, 0, 0, 0,
    ]));
    const out = 0x3100;
    assert.equal(h.device(device, 'CreateVertexDeclaration', [elements, out]), D3D_OK);
    const declaration = h.box.memory.readU32(out);
    const cell = h.box.memory.readU32(declaration + 8);
    assert.notEqual(cell, 0, 'the declaration\'s count has a word in the guest (none before)');
    assert.equal(h.box.memory.readU32(cell), h.object(declaration).refCount);
});

test('an occlusion count the side that draws writes into the guest answers as the host does,'
    + ' with one crossing a wait and a late count landing on no later measurement', ()=>{
    // A device recorded for a graphics worker that shares guest memory: the
    // worker writes each count into the query's block (`storeCount`) as the
    // GPU gives it, and the guest's GetData answers every poll -- the first
    // flush of a wait goes to the host to send the draws on. An Unreal Engine
    // 3 title waited on its counts 33 ms each, 7 of them for the answer to
    // cross back to its thread.
    const h = seamed({ shadow: true });
    const root = h.create();
    const { device } = h.createDevice(root);
    const memory = h.box.memory;
    const HANDED = -1;
    const guest = /** @type {any} */ ({
        u32: (/** @type {number} */ at)=>memory.readU32(at),
        setU32: (/** @type {number} */ at, /** @type {number} */ value)=>
            memory.writeU32(at, value >>> 0),
        host: ()=>HANDED,
        pointerBytes: 4,
    });
    const out = 0x3200;
    assert.equal(h.device(device, 'CreateQuery', [D3DQUERYTYPE.OCCLUSION, out]), D3D_OK);
    const query = memory.readU32(out);
    const object = h.publisher.objectAt(query);
    object.countsInGuest = true;
    /** Where the next END's count goes, as the seam said: the block and the measurement. */
    let into = /** @type {{ block: number, measurement: number } | null} */ (null);
    object.countInto = (/** @type {number} */ block, /** @type {number} */ measurement)=>{
        into = { block, measurement };
    };
    /** The measurement's count once it has come, null while it has not. */
    let counted = /** @type {number | null} */ (null);
    /** The measurement now waited on, and the one before it, whose count may come late. */
    let current = /** @type {{ block: number, measurement: number } | null} */ (null);
    let earlier = /** @type {{ block: number, measurement: number } | null} */ (null);
    let measured = 0;
    object.Issue = (/** @type {number} */ flags)=>{
        // A BEGIN starts a measurement too: nothing is counted until its END.
        earlier = current ?? earlier;
        current = (flags & 2) === 0 ? into : null;
        counted = null;
        measured += (flags & 2) === 0 ? 1 : 0;
        return D3D_OK;
    };
    object.GetData = (/** @type {{ value?: number } | null} */ held)=>{
        if (counted === null)
        {
            return S_FALSE;
        }
        if (held)
        {
            held.value = counted;
        }
        return D3D_OK;
    };
    const data = 0x3300;
    const next = (seed=>()=>(seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8)(17);
    let crossings = 0;
    let polledInGuest = 0;
    let late = 0;
    /** @param {(...args: any[]) => number} js @param {string} name @param {number[]} args */
    const both = (js, name, args)=>{
        memory.writeU32(data, 0xdeadbeef);
        const answer = js(guest, query, ...args) >>> 0;
        const written = memory.readU32(data);
        memory.writeU32(data, 0xdeadbeef);
        if (answer === HANDED >>> 0)
        {
            // Counted while a count the played side writes is waited on.
            crossings += current && counted === null && name === 'GetData' ? 1 : 0;
            h.box.trap(query, name, args);
            return;
        }
        // The host's answer, asked of the object without the seam's moves.
        const held = /** @type {{ value?: number }} */ ({});
        const hostAnswer = name === 'GetData' ? object.GetData(held) : D3D_OK;
        if (answer === S_FALSE)
        {
            polledInGuest++;
        }
        assert.equal(answer, hostAnswer >>> 0, `${name}(${args}) at measurement ${measured}`);
        if (name === 'GetData' && answer === D3D_OK && args[0] !== 0)
        {
            assert.equal(written, held.value, 'the count the host has');
        }
    };
    for (let round = 0; round < 3000; round++)
    {
        const roll = next() % 12;
        if (roll === 0)
        {
            both(guestCode.QueryIssue, 'Issue', [[1, 2][next() % 2]]);
        }
        else if (roll === 1 && current && counted === null)
        {
            // The GPU has the count: the side that draws writes it in.
            const count = next() % 1000;
            assert.ok(storeCount(h.box.words, current.block, current.measurement, count));
            counted = count;
        }
        else if (roll === 2 && earlier)
        {
            // An earlier measurement's count comes after the next was issued.
            assert.equal(storeCount(h.box.words, earlier.block, earlier.measurement, 4321), false,
                'a late count lands on nothing');
            late++;
        }
        else
        {
            both(guestCode.QueryGetData, 'GetData', [next() % 5 === 0 ? 0 : data, 4, next() % 2]);
        }
    }
    assert.ok(measured > 100 && late > 50, `${measured} measurements, ${late} late counts`);
    assert.ok(crossings <= measured && polledInGuest > crossings * 5,
        `${polledInGuest} polls answered in the guest, ${crossings} crossings while waiting`);
});

test('a count in the guest already is answered by the host too, whatever room the program gives it',
    ()=>{
        // The played side writes the count into the block, and its word of it comes after: a poll
        // of two or eight bytes is the host's, and was told that the count given was not there.
        const h = seamed({ shadow: true });
        const { device } = h.createDevice(h.create());
        const { memory } = h.box;
        const [out, data, count] = [0x3200, 0x3300, 0x12345678];
        assert.equal(h.device(device, 'CreateQuery', [D3DQUERYTYPE.OCCLUSION, out]), D3D_OK);
        const query = memory.readU32(out);
        const object = h.publisher.objectAt(query);
        object.countsInGuest = true;
        let into = { block: 0, measurement: 0 };
        object.countInto = (/** @type {number} */ block, /** @type {number} */ measurement)=>{
            into = { block, measurement };
        };
        object.Issue = ()=>D3D_OK;
        object.GetData = ()=>S_FALSE;
        const poll = (/** @type {number} */ size)=>{
            memory.writeU32(data, 0xffffffff);
            memory.writeU32(data + 4, 0xffffffff);
            return h.box.trap(query, 'GetData', [data, size, 1]) >>> 0;
        };
        h.box.trap(query, 'Issue', [1]);
        assert.equal(poll(2), S_FALSE, 'not counted yet');
        assert.ok(storeCount(h.box.words, into.block, into.measurement, count));
        for (const [size, low, high] of [[0, 0xffffffff, 0xffffffff],
            [2, 0xffff5678, 0xffffffff], [4, count, 0xffffffff], [8, count, 0]])
        {
            assert.equal(poll(size), D3D_OK, `${size} bytes`);
            assert.deepEqual([memory.readU32(data), memory.readU32(data + 4)], [low, high],
                `${size} bytes`);
        }
        h.box.trap(query, 'Issue', [1]);
        assert.equal(poll(2), S_FALSE, 'the next is another');
    });

test('a shader whose def holds a literal that looks like a comment or the end is read whole', ()=>{
    // ps_3_0: def c0, 0.99999988 (0x3f7ffffe, a comment token by its low word),
    // a denormal that is the end token's bits, 1, 0; mov oC0, c0; end.
    const h = seamed();
    const root = h.create();
    const { device } = h.createDevice(root);
    const tokens = [versionToken(SHADER_KIND.PIXEL, 3, 0),
        0x05000051, 0xa00f0000, 0x3f7ffffe, 0x0000ffff, 0x3f800000, 0,
        0x02000001, 0x800f0800, 0xa0e40000, END_TOKEN];
    const at = 0x3000;
    h.box.services.writeMemory(at, new Uint8Array(Uint32Array.from(tokens).buffer));
    const out = 0x3100;
    assert.equal(h.device(device, 'CreatePixelShader', [at, out]), D3D_OK);
    assert.notEqual(h.box.memory.readU32(out), 0);
    assert.deepEqual(h.divergences, []);
    assert.equal(h.release(h.box.memory.readU32(out)), 0);
    assert.equal(h.release(device), 0);
    h.release(root);
});

test('a query placed beyond the current RAM view cannot update the same low word', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(QUERY.SIZE));
    const stamp = 5 << COUNT_STATE.SHIFT;
    words[QUERY.STATE / 4] = stamp | COUNT_STATE.WRITTEN;
    assert.equal(storeCount(words, 2 ** 32, 5, 4242), false);
    assert.equal(words[QUERY.COUNT / 4], 0);
    assert.equal(words[QUERY.STATE / 4], stamp | COUNT_STATE.WRITTEN);
    assert.equal(storeCount(words, 0, 5, 123), true);
    assert.equal(words[QUERY.COUNT / 4], 123);
});

/**
 * What a program makes, fills and lets go of, over and over: a buffer still bound as it goes and
 * one that is not, a texture whose level outlives it, one of each other kind.
 *
 * @param {ReturnType<typeof seamed>} h @param {number} device @param {number} turn
 */
const madeAndGone = (h, device, turn)=>{
    const out = 0x9000;
    /** @param {number} pointer @param {string} name @param {number[]} [args] */
    const call = (pointer, name, args)=>assert.equal(h.box.host(pointer, name, args), D3D_OK, name);
    /** @param {string} name @param {number[]} args */
    const made = (name, args)=>{
        call(device, name, [...args, out, 0]);
        return h.box.memory.readU32(out);
    };
    const gone = (/** @type {number} */ pointer)=>assert.equal(h.box.host(pointer, 'Release'), 0);
    const vertices = made('CreateVertexBuffer', [256, turn % 2 ? 0x208 : 8, 0,
        turn % 2 ? D3DPOOL.DEFAULT : D3DPOOL.MANAGED]);
    const indices = made('CreateIndexBuffer', [64, 8, 101, D3DPOOL.MANAGED]);
    for (const buffer of [vertices, indices])
    {
        call(buffer, 'Lock', [0, 0, 0x9100, 0]);
        call(buffer, 'Unlock');
    }
    call(device, 'SetStreamSource', [0, vertices, 0, 16]);
    turn % 3 || call(device, 'SetIndices', [indices]);
    gone(vertices);
    gone(indices);
    const texture = made('CreateTexture', [8, 8, 3, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED]);
    const cube = made('CreateCubeTexture', [8, 2, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED]);
    const volume = made('CreateVolumeTexture', [4, 4, 4, 2, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED]);
    for (let time = 0; time < 3; time++)
    {
        call(texture, 'LockRect', [0, 0x9100, 0, 0]);
        call(texture, 'UnlockRect', [0]);
        call(volume, 'LockBox', [0, 0x9100, 0, 0]);
        call(volume, 'UnlockBox', [0]);
    }
    call(texture, 'GetSurfaceLevel', [1, out]);
    const level = h.box.memory.readU32(out);
    call(device, 'SetTexture', [turn % 2, texture]);
    // The texture's count is its level's too: the one or the other is the last.
    h.box.host(texture, 'Release');
    gone(level);
    gone(cube);
    gone(volume);
    const surface = made('CreateOffscreenPlainSurface', [8, 8, D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM]);
    for (let time = 0; time < 3; time++)
    {
        call(surface, 'LockRect', [0x9100, 0, 0]);
        call(surface, 'UnlockRect');
    }
    gone(surface);
    const query = made('CreateQuery', [D3DQUERYTYPE.OCCLUSION]);
    call(query, 'Issue', [2]);
    call(query, 'Issue', [1]);
    gone(query);
};

test('ten thousand resources made, filled and let go of leave as much as a hundred', ()=>{
    const h = seamed({ shadow: true });
    const { device } = h.createDevice(h.create());
    const left = ()=>({ used: h.box.used(), published: h.publisher.count(),
        buffers: h.seam.shadow()?.buffers, unsettled: h.seam.shadow()?.unsettled,
        levels: h.seam.shadow()?.levels });
    for (let turn = 0; turn < 12; turn++)
    {
        madeAndGone(h, device, turn);
    }
    const few = left();
    // Eight a turn. The interfaces' own words are the bridge's, given back by it.
    for (let turn = 12; turn < 1250; turn++)
    {
        madeAndGone(h, device, turn);
    }
    assert.deepEqual(left(), few);
});

test('mixed software-only vertex shaders route fresh draws to the host until final release', ()=>{
    const h = seamed({ shadow: true, caps: { extendedVertexFloats: true, drawsFrom: ()=>{} } });
    const { device } = h.createDevice(h.create(), {}, D3DCREATE.MIXED_VERTEXPROCESSING);
    const block = h.box.memory.readU32(device + 4);
    const flags = ()=>h.box.memory.readU32(block + SHADOW.FLAGS);
    const shader = (/** @type {number} */ index)=>{
        const words = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
            0x05000051, 0xa00f0000+index, ...Array(4).fill(0x3f800000),
            0x02000001, 0xd00f0000, 0xa0e40000+index,
            0x02000001, 0xc00f0000, 0x90e40000, 0xffff);
        h.box.services.writeMemory(0x3000, new Uint8Array(words.buffer));
        assert.equal(h.device(device, 'CreateVertexShader', [0x3000, 0x3100]), 0);
        return h.box.memory.readU32(0x3100);
    };
    const ordinary = shader(255);
    assert.equal(flags(), 0);
    const first = shader(256);
    const second = shader(2047);
    assert.equal(flags(), FLAG_DRAW_STALE);
    assert.equal(h.device(device, 'SetFVF', [0x42]), 0);
    assert.equal(h.device(device, 'SetVertexShader', [first]), 0);
    assert.equal(h.device(device, 'BeginScene'), 0);
    assert.equal(h.device(device, 'DrawPrimitiveUP', [5, 2, 0x4000, 16]), D3DERR_INVALIDCALL);
    assert.equal(h.device(device, 'DrawPrimitiveUP', [5, 2, 0x4000, 16]), 0);
    assert.equal(h.device(device, 'SetSoftwareVertexProcessing', [1]), 0);
    assert.equal(h.device(device, 'DrawPrimitiveUP', [5, 2, 0x4000, 16]), 0);
    assert.equal(h.device(device, 'EndScene'), 0);
    assert.equal(h.device(device, 'SetVertexShader', [0]), 0);
    assert.equal(h.release(first), 0);
    assert.equal(flags(), FLAG_DRAW_STALE);
    assert.equal(h.release(second), 0);
    assert.equal(flags(), 0);
    assert.equal(h.release(ordinary), 0);
});
