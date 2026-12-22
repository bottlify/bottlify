/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every Direct3D 9 method that takes a pointer, called with ones past 4 GiB as a 64-bit
 * program may hold them, and above 2 GiB as a 32-bit one may: each is taken whole.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDirect3D9Seam } from './d3d9.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { D3DFMT, D3DFMT_INDEX, D3DPOOL, D3DUSAGE } from '../d3d8/constants.js';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { wrongAddresses } from './wide.fixture.js';
import {
    IDIRECT3D9EX_SLOTS, IDIRECT3D9_SLOTS, IDIRECT3DCUBETEXTURE9_SLOTS, IDIRECT3DDEVICE9EX_SLOTS,
    IDIRECT3DDEVICE9_SLOTS, IDIRECT3DINDEXBUFFER9_SLOTS, IDIRECT3DQUERY9_SLOTS,
    IDIRECT3DSHADER9_SLOTS, IDIRECT3DSTATEBLOCK9_SLOTS, IDIRECT3DSURFACE9_SLOTS,
    IDIRECT3DSWAPCHAIN9EX_SLOTS, IDIRECT3DSWAPCHAIN9_SLOTS, IDIRECT3DTEXTURE9_SLOTS,
    IDIRECT3DVERTEXBUFFER9_SLOTS, IDIRECT3DVERTEXDECLARATION9_SLOTS, IDIRECT3DVOLUME9_SLOTS,
    IDIRECT3DVOLUMETEXTURE9_SLOTS,
} from '../d3d9/interfaces.js';

/** @typedef {import('./wide.fixture.js').WideProcess} WideProcess */

const ROOT = [...IDIRECT3D9_SLOTS, ...IDIRECT3D9EX_SLOTS];
const DEVICE = [...IDIRECT3DDEVICE9_SLOTS, ...IDIRECT3DDEVICE9EX_SLOTS];
const CHAIN = [...IDIRECT3DSWAPCHAIN9_SLOTS, ...IDIRECT3DSWAPCHAIN9EX_SLOTS];
const SCREEN = { width: 800, height: 600, bitsPerPixel: 32, displayWidth: 800,
    displayHeight: 600 };
const P = null;

/** An IDirect3D9, or an IDirect3D9Ex. @param {WideProcess} process @param {boolean} extended */
function root(process, extended){
    const { memory, publisher, allocate } = process;
    const pointerSize = /** @type {4 | 8} */ (memory.guest.pointerSize);
    const seam = createDirect3D9Seam({ publisher, memory, pointerSize, screen: ()=>SCREEN,
        identity: ()=>null, cursor: ()=>{}, windowClientSize: ()=>({ width: 64, height: 64 }),
        gdi: { createSurfaceDc: ()=>0x7700, deleteSurfaceDc: ()=>{} } });
    const direct3d = createDirect3D9({ ...deviceRooms(), allocate });
    if (!extended)
    {
        return seam.publishRoot(direct3d);
    }
    const out = allocate(8);
    assert.equal(seam.publishRootEx(direct3d, out), 0);
    return memory.guest.ptr(out);
}

/**
 * What a call writes to its last argument. @param {WideProcess} process
 * @param {readonly (readonly [string, number, string?])[]} slots @param {number} pointer
 * @param {string} name @param {number[]} args  `OUT` where the interface goes
 */
function made(process, slots, pointer, name, ...args){
    const out = process.allocate(8);
    const slot = 3 + slots.findIndex(([one])=>one === name);
    const hr = process.call(pointer, slot, args.map(value=>(value === OUT ? out : value)));
    assert.equal(hr, 0, `${name} answered 0x${(hr >>> 0).toString(16)}`);
    return process.memory.guest.ptr(out);
}
const OUT = -7;

/** @param {WideProcess} process @param {number[]} words */
const placed = (process, words)=>{
    const at = process.allocate(words.length * 4);
    process.memory.guest.setBytes(at, new Uint8Array(new Uint32Array(words).buffer));
    return at;
};

/** @param {WideProcess} process @param {boolean} [extended] */
function device(process, extended = false){
    // Width, height, format, count, samples, quality, swap effect 1, windowed; the window's
    // handle is null, as the focus window's is given.
    const long = process.memory.guest.pointerSize === 8;
    const parameters = placed(process, [64, 64, D3DFMT.X8R8G8B8, 1, 0, 0, 1,
        ...long ? [0, 0, 0] : [0], 1, 0, 0, 0, 0, 0]);
    const given = [0, 1, 0x10044, 0x40, parameters];
    return extended
        ? made(process, ROOT, root(process, true), 'CreateDeviceEx', ...given, 0, OUT)
        : made(process, ROOT, root(process, false), 'CreateDevice', ...given, OUT);
}

/** @param {string} name @param {number[]} args */
const from = (name, ...args)=>(/** @type {WideProcess} */ process)=>
    made(process, DEVICE, device(process), name, ...args);
const texture = from('CreateTexture', 8, 8, 1, 0, D3DFMT.X8R8G8B8, D3DPOOL.MANAGED, OUT, 0);
const volumeTexture = from('CreateVolumeTexture', 4, 4, 4, 1, 0, D3DFMT.X8R8G8B8, D3DPOOL.MANAGED,
    OUT, 0);

const FORMAT = D3DFMT.X8R8G8B8;
/** D3DDISPLAYMODEEX's size, its first member, which a program fills in. */
const MODE_EX_BYTES = 24;
/**
 * A method called first, on the object the one after it is.
 *
 * @param {readonly (readonly [string, number, string?])[]} slots @param {string} name
 * @param {(process: WideProcess, part: (word: number) => number) => number[]} args
 * @returns {NonNullable<import('./wide.fixture.js').WideInterface['before']>[string]}
 */
const after = (slots, name, args)=>(process, pointer, part)=>{
    process.call(pointer, 3 + slots.findIndex(([one])=>one === name), args(process, part));
};
/** Room said in the count a getter reads. @param {number} word @param {number} [bytes] */
const room = (word, bytes = 256)=>(/** @type {WideProcess} */ process, /** @type {number} */ _,
    /** @type {(word: number) => number} */ part)=>
    process.memory.guest.set32(part(word), bytes);
/** A resource's data under a GUID of zeros, and room to read it back. */
const PRIVATE = {
    GetPrivateData: (/** @type {WideProcess} */ process, /** @type {number} */ pointer,
        /** @type {(word: number) => number} */ part)=>
    {
        process.call(pointer, 4, [part(0), placed(process, [1]), 4, 0]);
        room(2)(process, pointer, part);
    },
};
/** @type {import('./wide.fixture.js').WideInterface[]} */
const INTERFACES = [
    { name: 'IDirect3D9Ex', slots: ROOT, make: process=>root(process, true), given: {
        GetAdapterIdentifier: [[0, 0, P]],
        EnumAdapterModes: [[0, FORMAT, 0, P]],
        CheckDeviceMultiSampleType: [[0, 1, FORMAT, 1, 0, P]],
        CreateDevice: [[0, 1, 0x10044, 0x40, P, P]],
        EnumAdapterModesEx: [[0, P, 0, P], [0, 0, 0, P]],
        CreateDeviceEx: [[0, 1, 0x10044, 0x40, P, P, P], [0, 1, 0x10044, 0x40, P, 0, P]],
        GetAdapterDisplayModeEx: [[0, P, P]],
    }, before: { GetAdapterDisplayModeEx: room(1, MODE_EX_BYTES) } },
    { name: 'IDirect3DDevice9', slots: IDIRECT3DDEVICE9_SLOTS, make: device, given: {
        GetBackBuffer: [[0, 0, 0, P]],
        CreateTexture: [[4, 4, 1, 0, FORMAT, D3DPOOL.MANAGED, P, 0]],
        CreateVolumeTexture: [[4, 4, 4, 1, 0, FORMAT, D3DPOOL.MANAGED, P, 0]],
        CreateCubeTexture: [[4, 1, 0, FORMAT, D3DPOOL.MANAGED, P, 0]],
        CreateVertexBuffer: [[64, 0, 0, 0, P, 0]],
        CreateIndexBuffer: [[64, 0, D3DFMT_INDEX.INDEX16, 0, P, 0]],
        CreateRenderTarget: [[4, 4, FORMAT, 0, 0, 0, P, 0]],
        CreateDepthStencilSurface: [[4, 4, D3DFMT.D24S8, 0, 0, 0, P, 0]],
        CreateOffscreenPlainSurface: [[4, 4, FORMAT, D3DPOOL.DEFAULT, P, 0]],
        DrawPrimitiveUP: [[4, 2, P, 16]],
        DrawIndexedPrimitiveUP: [[4, 0, 3, 1, P, D3DFMT_INDEX.INDEX16, P, 16]],
        GetTransform: [[256, P]], SetTransform: [[256, P]], MultiplyTransform: [[256, P]],
        GetRenderState: [[7, P]],
        SetCursorProperties: [[0, 0, P]],
        GetLight: [[1, P]], GetLightEnable: [[1, P]],
        CreateQuery: [[8, P]],
    }, before: {
        GetLight: after(DEVICE, 'LightEnable', ()=>[1, 1]),
        GetLightEnable: after(DEVICE, 'LightEnable', ()=>[1, 1]),
        EndStateBlock: after(DEVICE, 'BeginStateBlock', ()=>[]),
        GetPaletteEntries: after(DEVICE, 'SetPaletteEntries', process=>
            [1, placed(process, Array(256).fill(0xff000000))]),
        // Position alone, and the end.
        CreateVertexDeclaration: (process, _, part)=>process.memory.guest.setBytes(part(0),
            new Uint8Array(new Uint32Array([0, 2, 0xff, 17]).buffer)),
    } },
    { name: 'IDirect3DDevice9Ex', slots: DEVICE, make: process=>device(process, true),
        only: [...IDIRECT3DDEVICE9EX_SLOTS.map(([name])=>name), 'CreateTexture',
            'CreateOffscreenPlainSurface'], given: {
            CreateRenderTargetEx: [[4, 4, FORMAT, 0, 0, 0, P, 0, 0]],
            CreateOffscreenPlainSurfaceEx: [[4, 4, FORMAT, D3DPOOL.DEFAULT, P, 0, 0],
                [4, 4, FORMAT, D3DPOOL.SYSTEMMEM, P, P, 0]],
            CreateDepthStencilSurfaceEx: [[4, 4, D3DFMT.D24S8, 0, 0, 0, P, 0, 0]],
            GetDisplayModeEx: [[0, P, P]],
            // The shared handle of memory the program gives, which only this device takes.
            CreateTexture: [[4, 4, 1, 0, FORMAT, D3DPOOL.SYSTEMMEM, P, P]],
            CreateOffscreenPlainSurface: [[4, 4, FORMAT, D3DPOOL.SYSTEMMEM, P, P]],
        }, before: { GetDisplayModeEx: room(1, MODE_EX_BYTES) } },
    { name: 'IDirect3DTexture9', slots: IDIRECT3DTEXTURE9_SLOTS, make: texture, before: PRIVATE },
    { name: 'IDirect3DCubeTexture9', slots: IDIRECT3DCUBETEXTURE9_SLOTS,
        make: from('CreateCubeTexture', 4, 1, 0, FORMAT, D3DPOOL.MANAGED, OUT, 0),
        before: PRIVATE },
    { name: 'IDirect3DVolumeTexture9', slots: IDIRECT3DVOLUMETEXTURE9_SLOTS, make: volumeTexture,
        before: PRIVATE },
    { name: 'IDirect3DSurface9', slots: IDIRECT3DSURFACE9_SLOTS, make: process=>
        made(process, IDIRECT3DTEXTURE9_SLOTS, texture(process), 'GetSurfaceLevel', 0, OUT),
    before: PRIVATE },
    { name: 'IDirect3DVolume9', slots: IDIRECT3DVOLUME9_SLOTS, make: process=>
        made(process, IDIRECT3DVOLUMETEXTURE9_SLOTS, volumeTexture(process), 'GetVolumeLevel', 0,
            OUT), before: PRIVATE },
    { name: 'IDirect3DVertexBuffer9', slots: IDIRECT3DVERTEXBUFFER9_SLOTS,
        make: from('CreateVertexBuffer', 64, D3DUSAGE.WRITEONLY, 0, D3DPOOL.MANAGED, OUT, 0),
        before: PRIVATE },
    { name: 'IDirect3DIndexBuffer9', slots: IDIRECT3DINDEXBUFFER9_SLOTS,
        make: from('CreateIndexBuffer', 64, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, OUT, 0),
        before: PRIVATE },
    { name: 'IDirect3DSwapChain9Ex', slots: CHAIN, make: process=>
        made(process, DEVICE, device(process, true), 'GetSwapChain', 0, OUT),
    before: { GetDisplayModeEx: room(0, MODE_EX_BYTES) } },
    { name: 'IDirect3DVertexDeclaration9', slots: IDIRECT3DVERTEXDECLARATION9_SLOTS, make: process=>
        made(process, DEVICE, device(process), 'CreateVertexDeclaration',
            placed(process, [0, 2, 0xff, 17]), OUT) },
    { name: 'IDirect3DVertexShader9', slots: IDIRECT3DSHADER9_SLOTS, make: process=>
        made(process, DEVICE, device(process), 'CreateVertexShader',
            placed(process, [0xfffe0200, 0x0000ffff]), OUT), before: { GetFunction: room(1) } },
    { name: 'IDirect3DStateBlock9', slots: IDIRECT3DSTATEBLOCK9_SLOTS,
        make: from('CreateStateBlock', 1, OUT) },
    { name: 'IDirect3DQuery9', slots: IDIRECT3DQUERY9_SLOTS, make: from('CreateQuery', 8, OUT),
        given: { GetData: [[P, 4, 1]] },
        before: { GetData: after(IDIRECT3DQUERY9_SLOTS, 'Issue', ()=>[1]) } },
];

/** @param {string} why @param {string[]} names @returns {Record<string, string>} */
const because = (why, ...names)=>Object.fromEntries(names.map(name=>[name, why]));
/** @param {string} method @param {string[]} names */
const of = (method, ...names)=>names.map(name=>`${method} ${name}`);
/** The arguments nothing reads, by why. */
const UNREAD = {
    ...because('no software device is registered',
        'IDirect3D9Ex.RegisterSoftwareDevice initialize'),
    ...because('only whether one is given is asked, and said',
        ...of('IDirect3DDevice9.Present', 'source', 'target'),
        ...of('IDirect3DDevice9Ex.PresentEx', 'source', 'target'),
        ...of('IDirect3DSwapChain9Ex.Present', 'source', 'target')),
    ...because('a hint, not taken', 'IDirect3DDevice9.Present dirty',
        'IDirect3DDevice9Ex.PresentEx dirty', 'IDirect3DSwapChain9Ex.Present dirty'),
    ...because('a shared handle is refused by its being given', ...['CreateTexture',
        'CreateVolumeTexture', 'CreateCubeTexture', 'CreateVertexBuffer', 'CreateIndexBuffer',
        'CreateRenderTarget', 'CreateDepthStencilSurface', 'CreateOffscreenPlainSurface',
    ].map(method=>`IDirect3DDevice9.${method} shared`),
    'IDirect3DDevice9Ex.CreateRenderTargetEx shared',
    'IDirect3DDevice9Ex.CreateDepthStencilSurfaceEx shared'),
    ...because('no patch is drawn', ...of('IDirect3DDevice9.DrawRectPatch', 'segments', 'info'),
        ...of('IDirect3DDevice9.DrawTriPatch', 'segments', 'info')),
    ...because('not implemented', ...of('IDirect3DDevice9Ex.SetConvolutionMonoKernel', 'rows',
        'columns'), ...of('IDirect3DDevice9Ex.ComposeRects', 'source', 'target', 'sourceRects',
        'targetRects'), 'IDirect3DSwapChain9Ex.GetPresentStats stats'),
    ...because('every resource is resident', 'IDirect3DDevice9Ex.CheckResourceResidency resources'),
};

test('no Direct3D 9 method cuts an address past 4 GiB, or takes one for null', async()=>{
    const { wrong, reached } = await wrongAddresses(INTERFACES, UNREAD, 8, 2 ** 32 + 0x20000000);
    assert.deepEqual(wrong, []);
    assert.ok(reached > 100, `${reached} arguments`);
});

test('a 32-bit program\'s addresses above 2 GiB, negative dwords on its stack, are kept', async()=>{
    const { wrong } = await wrongAddresses(INTERFACES, UNREAD, 4, 0x90000000);
    assert.deepEqual(wrong, []);
});
