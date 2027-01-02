/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every method of DirectDraw and of the Direct3D it leads to, DirectX 3's to 7's, that takes a
 * pointer, called with ones past 4 GiB as a 64-bit program may hold them, and above 2 GiB as a
 * 32-bit one may: each is taken whole, and so are the addresses in the structures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guidBytes } from '../../../system/guid.js';
import { WNDCLASSA, write } from '../../../system/layout.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { DEVICE_IDS } from '../d3d7/constants.js';
import {
    DDBLT_COLORFILL, DDBLT_WAIT, DDPCAPS_8BIT, DDPF_RGB, DDPF_ZBUFFER, DDSCAPS2_TEXTUREMANAGE,
    DDSCAPS_3DDEVICE, DDSCAPS_OFFSCREENPLAIN, DDSCAPS_SYSTEMMEMORY, DDSCAPS_TEXTURE,
    DDSCAPS_VIDEOMEMORY,
    DDSCAPS_ZBUFFER, DDSCL_NORMAL, DDSD_CAPS, DDSD_HEIGHT, DDSD_LPSURFACE, DDSD_PITCH,
    DDSD_PIXELFORMAT, DDSD_WIDTH,
} from '../ddraw/constants.js';
import { createDirectDraw } from '../ddraw/table.fixture.js';
import { SURFACE_DESC, SURFACE_DESC2, readSurfaceDesc, writeSurfaceDesc } from
    '../ddraw/structs.js';
import { createGraphicsLibraries } from './exports.js';
import {
    IID_IDirect3D, IID_IDirect3D3, IID_IDirect3D7, IID_IDirect3DTexture,
    IID_IDirectDraw4, IID_IDirectDraw7, IID_IDirectDrawSurface7, IID_IDirectDrawGammaControl,
} from './iids.js';
import { D3DVIEWPORT2, EXECUTEBUFFERDESC, TRANSFORMDATA } from './structs-legacy.js';
import { BLTFX, D3DVERTEXBUFFERDESC } from './structs.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import {
    OUT, P, after, asked, because, holding, made, of, placed, processAt, room,
    wrongAddresses,
} from './wide.fixture.js';
import {
    IDIRECT3D7_SLOTS, IDIRECT3DDEVICE7_SLOTS, IDIRECT3DVERTEXBUFFER7_SLOTS, IDIRECTDRAW7_SLOTS,
    IDIRECTDRAWCLIPPER_SLOTS, IDIRECTDRAWPALETTE_SLOTS,
    IDIRECTDRAWSURFACE7_SLOTS, IDIRECTDRAW_SLOTS,
} from './vtables.js';
import {
    IDIRECT3D3_SLOTS, IDIRECT3DDEVICE3_SLOTS, IDIRECT3DDEVICE_SLOTS,
    IDIRECT3DEXECUTEBUFFER_SLOTS, IDIRECT3DLIGHT_SLOTS, IDIRECT3DMATERIAL_SLOTS,
    IDIRECT3DTEXTURE_SLOTS, IDIRECT3DVERTEXBUFFER_SLOTS, IDIRECT3DVIEWPORT3_SLOTS,
    IDIRECT3D_SLOTS, IDIRECTDRAWGAMMACONTROL_SLOTS,
} from './vtables-ddraw.js';
import { videoCard } from '../../win32/devices.js';
import { bringDrawingApis } from '../api-code.fixture.js';

await bringDrawingApis();

/** @typedef {import('./wide.fixture.js').WideProcess} WideProcess */
/** @typedef {import('./wide.fixture.js').WideInterface} WideInterface */

const WINDOW = 0x10044;
const SCREEN = { width: 16, height: 16, bitsPerPixel: 32 };
const XRGB32 = { size: 0x20, flags: DDPF_RGB, fourCC: 0, bitCount: 32, redMask: 0xff0000,
    greenMask: 0xff00, blueMask: 0xff, alphaMask: 0 };
const D16 = { size: 0x20, flags: DDPF_ZBUFFER, fourCC: 0, bitCount: 16, redMask: 0,
    greenMask: 0xffff, blueMask: 0, alphaMask: 0 };
/** DDCKEY_SRCBLT; D3DNEXT_HEAD, the first of a list; D3DTRANSFORM_UNCLIPPED and _CLIPPED. */
const SOURCE_KEY = 8;
const HEAD = 2;
const UNCLIPPED = 2;
const CLIPPED = 1;
const DDCAPS_SIZE = 0x17c;
const TARGET = DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN;

/**
 * A structure of a program's as its compiler lays it out, `dwSize` its size there.
 *
 * @param {WideProcess} process @param {import('../../../system/layout.js').Layout} layout
 * @param {Record<string, number>} values @param {number} [at]  where, or room of its own
 */
const laid = (process, layout, values, at = 0)=>{
    const table = layout.at(process.memory.guest.pointerSize);
    at ||= process.allocate(table.SIZE);
    for (const [name, value] of Object.entries({ dwSize: table.SIZE, ...values }))
    {
        write(process.memory.guest, at, table, name, value);
    }
    return at;
};
/** An execute buffer's description, of so many bytes of the device's. */
const EXECUTE = { dwFlags: 1, dwCaps: 0, dwBufferSize: 256, lpData: 0 };

/** @param {WideProcess} process @param {string} guid */
const guidIn = (process, guid)=>{
    const at = process.allocate(16);
    process.memory.guest.setBytes(at, guidBytes(guid));
    return at;
};

/** What a process's callbacks answer, given their arguments: 0, that it stops, where none is here.
 * @type {WeakMap<WideProcess, (args: number[]) => number | Promise<number>>} */
const answers = new WeakMap();
/** An IDirectDraw at a cooperative level. @param {WideProcess} process */
const draw1 = process=>{
    const { memory, publisher, allocate, seen } = process;
    const libraries = createGraphicsLibraries({
        scratches: testScratch,
        graphics: { create: (/** @type {string} */ name, /** @type {any} */ options)=>(
            name === 'ddraw' ? createDirectDraw({ ...options, allocate }) : null),
        available: ()=>false, card: ()=>videoCard({ memory: 64 }) },
        memory, publisher, publishInterface: ()=>0, screen: ()=>SCREEN, present: ()=>{},
        // The program's own: where it lies and what it is handed are noted, and it stops.
        callGuest: async(/** @type {{ entry: number, args: number[] }} */ { entry, args })=>{
            [entry, ...args].forEach(value=>seen.add(value));
            return answers.get(process)?.(args) ?? 0;
        },
        scratch: { allocate },
    });
    const out = allocate(8);
    assert.equal(/** @type {any} */ (libraries.libraries['DDRAW.dll']).DirectDrawCreate.handler(
        [0, out, 0]), 0);
    const pointer = memory.guest.ptr(out);
    process.call(pointer, 3 + IDIRECTDRAW_SLOTS.findIndex(([name])=>
        name === 'SetCooperativeLevel'), [WINDOW, DDSCL_NORMAL]);
    return pointer;
};
/** A later generation of one, at the level of its own. @param {string} id */
const drawAs = id=>(/** @type {WideProcess} */ process)=>{
    const pointer = asked(process, draw1(process), id);
    process.call(pointer, 3 + IDIRECTDRAW7_SLOTS.findIndex(([name])=>
        name === 'SetCooperativeLevel'), [WINDOW, DDSCL_NORMAL]);
    return pointer;
};
const draw4 = drawAs(IID_IDirectDraw4);
const draw7 = drawAs(IID_IDirectDraw7);

/** @param {WideProcess} process @param {any} layout @param {number} caps
 *  @param {number} [caps2] @param {any} [pixelFormat] */
const surfaceDesc = (process, layout, caps, caps2 = 0, pixelFormat = XRGB32)=>{
    const table = layout.at(process.memory.guest.pointerSize);
    const at = process.allocate(table.SIZE);
    writeSurfaceDesc(process.memory.guest, at, table, {
        flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT, width: 8, height: 8,
        pitch: 0, backBufferCount: 0, mipMapCount: 0, caps, caps2, pixelFormat });
    return at;
};
/** A surface of a DirectDraw object. @param {WideProcess} process @param {number} owner
 *  @param {number} [caps] @param {any} [layout] @param {number} [caps2] @param {any} [format] */
const surfaceOf = (process, owner, caps = TARGET, layout = SURFACE_DESC2, caps2 = 0,
    format = XRGB32)=>made(process, IDIRECTDRAW7_SLOTS, owner, 'CreateSurface',
    surfaceDesc(process, layout, caps, caps2, format), OUT, 0);
/** An object made of the object `owner` makes. @param {(process: WideProcess) => number} owner
 *  @param {WideInterface['slots']} slots @param {string} name
 *  @param {(number | ((process: WideProcess, owner: number) => number))[]} args */
const from = (owner, slots, name, ...args)=>(/** @type {WideProcess} */ process)=>{
    const pointer = owner(process);
    return made(process, slots, pointer, name, ...args.map(one=>(typeof one === 'function'
        ? one(process, pointer) : one)));
};
const hal = (/** @type {WideProcess} */ process)=>guidIn(process, DEVICE_IDS.HAL);
const VERTICES = [D3DVERTEXBUFFERDESC.SIZE, 0, FVF.XYZ, 8];
const vertexDesc = (/** @type {WideProcess} */ process)=>placed(process, VERTICES);

const d3d7 = (/** @type {WideProcess} */ process)=>asked(process, draw7(process), IID_IDirect3D7);
const device7 = (/** @type {WideProcess} */ process)=>{
    const owner = draw7(process);
    return made(process, IDIRECT3D7_SLOTS, asked(process, owner, IID_IDirect3D7), 'CreateDevice',
        hal(process), surfaceOf(process, owner), OUT);
};
const d3d3 = (/** @type {WideProcess} */ process)=>asked(process, draw4(process), IID_IDirect3D3);
const device3 = (/** @type {WideProcess} */ process)=>{
    const owner = draw4(process);
    return made(process, IDIRECT3D3_SLOTS, asked(process, owner, IID_IDirect3D3), 'CreateDevice',
        hal(process), surfaceOf(process, owner), OUT, 0);
};
const d3d1 = (/** @type {WideProcess} */ process)=>asked(process, draw1(process), IID_IDirect3D);
/** A device of DirectX 3's: its surface's, asked for by the device's own identifier. */
const device1 = (/** @type {WideProcess} */ process)=>asked(process, surfaceOf(process,
    draw1(process), TARGET, SURFACE_DESC), DEVICE_IDS.HAL);

const SURFACE = IDIRECTDRAWSURFACE7_SLOTS;
const clipper = from(draw7, IDIRECTDRAW7_SLOTS, 'CreateClipper', 0, OUT, 0);
const vertices7 = from(d3d7, IDIRECT3D7_SLOTS, 'CreateVertexBuffer', vertexDesc, OUT, 0);
const vertices3 = from(d3d3, IDIRECT3D3_SLOTS, 'CreateVertexBuffer', vertexDesc, OUT, 0, 0);
const light = from(d3d3, IDIRECT3D3_SLOTS, 'CreateLight', OUT, 0);
/** Another surface of a surface's own DirectDraw object. */
const beside = (/** @type {WideProcess} */ process, /** @type {number} */ surface,
    /** @type {number} */ caps, /** @type {any} */ format = XRGB32)=>surfaceOf(process,
    made(process, SURFACE, surface, 'GetDDInterface', OUT), caps, SURFACE_DESC2, 0, format);
const copyOf = (/** @type {WideProcess} */ process, /** @type {number} */ surface)=>
    beside(process, surface, DDSCAPS_OFFSCREENPLAIN);
/** A depth buffer attached to a surface. @type {NonNullable<WideInterface['before']>[string]} */
const depthAttached = (process, surface, part)=>{
    const depth = beside(process, surface, DDSCAPS_ZBUFFER, D16);
    after(SURFACE, 'AddAttachedSurface', ()=>[depth])(process, surface, part);
    holding([0, [DDSCAPS_ZBUFFER, 0, 0, 0]])(process, surface, part);
};
/** The DirectDraw object an interface of its Direct3D's leads to, as a later generation. */
const drawOf = (/** @type {WideProcess} */ process, /** @type {number} */ d3d,
    /** @type {string} */ id)=>asked(process, d3d, id);
/** What a device of a generation was made of: its Direct3D. @param {WideInterface['slots']} slots */
const d3dOf = slots=>(/** @type {WideProcess} */ process, /** @type {number} */ device)=>
    made(process, slots, device, 'GetDirect3D', OUT);
const d3dOf7 = d3dOf(IDIRECT3DDEVICE7_SLOTS);
const d3dOf3 = d3dOf(IDIRECT3DDEVICE3_SLOTS);
const buffer7 = (/** @type {WideProcess} */ process, /** @type {number} */ device)=>
    made(process, IDIRECT3D7_SLOTS, d3dOf7(process, device), 'CreateVertexBuffer',
        vertexDesc(process), OUT, 0);
const buffer3 = (/** @type {WideProcess} */ process, /** @type {number} */ device)=>
    made(process, IDIRECT3D3_SLOTS, d3dOf3(process, device), 'CreateVertexBuffer',
        vertexDesc(process), OUT, 0, 0);
/** A viewport of a device's, on it and current. */
const viewport3 = (/** @type {WideProcess} */ process, /** @type {number} */ device)=>{
    const viewport = made(process, IDIRECT3D3_SLOTS, d3dOf3(process, device), 'CreateViewport',
        OUT, 0);
    for (const name of ['AddViewport', 'SetCurrentViewport'])
    {
        after(IDIRECT3DDEVICE3_SLOTS, name, ()=>[viewport])(process, device, ()=>0);
    }
    const desc = placed(process, [D3DVIEWPORT2.SIZE, 0, 0, 8, 8, 0xbf800000, 0x3f800000,
        0x40000000, 0x40000000, 0, 0x3f800000]);
    after(IDIRECT3DVIEWPORT3_SLOTS, 'SetViewport2', ()=>[desc])(process, viewport, ()=>0);
    return viewport;
};
/** @typedef {NonNullable<WideInterface['before']>[string]} Before */
/** Some of them, in turn. @param {Before[]} steps @returns {Before} */
const both = (...steps)=>(process, pointer, part)=>steps.forEach(step=>
    step(process, pointer, part));
/** @param {number} word @param {number} caps @returns {Before} */
const surfaceAt = (word, caps = DDSCAPS_OFFSCREENPLAIN)=>(process, _, part)=>
    process.memory.guest.copy(part(word), surfaceDesc(process, SURFACE_DESC2, caps),
        SURFACE_DESC2.sizeOf(process.memory.guest.pointerSize));
/** Bytes under a GUID of zeros, and room to read them back. */
const PRIVATE = { GetPrivateData: both((process, pointer, part)=>
    after(SURFACE, 'SetPrivateData', ()=>[part(0), placed(process, [1]), 4, 0])(process, pointer,
        part), room(2)) };
/** A region of one rectangle, as RGNDATA. */
const REGION = [32, 1, 1, 16, 0, 0, 4, 4, 0, 0, 4, 4];
/** An untransformed triangle's draws: of what a program's pointer leads to. */
const DRAWS = {
    DrawPrimitive: [[4, FVF.XYZ, P, 3, 0]], DrawPrimitiveStrided: [[4, FVF.XYZ, P, 3, 0]],
    DrawIndexedPrimitive: [[4, FVF.XYZ, P, 3, P, 3, 0]],
    DrawIndexedPrimitiveStrided: [[4, FVF.XYZ, P, 3, P, 3, 0], [4, FVF.XYZ, 0, 3, P, 3, 0]],
};
/** @param {WideInterface['slots']} slots @param {Before} first */
const inScene = (slots, first = ()=>{})=>Object.fromEntries([...Object.keys(DRAWS),
    'DrawIndexedPrimitiveVB'].map(name=>[name, both(first, after(slots, 'BeginScene', ()=>[]))]));

/** @type {WideInterface[]} */
const INTERFACES = [
    { name: 'IDirectDraw7', slots: IDIRECTDRAW7_SLOTS, make: draw7, given: {
        CreateClipper: [[0, P, 0]], CreatePalette: [[DDPCAPS_8BIT, P, P, 0]],
        CreateSurface: [[P, P, 0]],
        // Every surface there is; and what could be made like the one described.
        EnumSurfaces: [[0x11, 0, P, P], [0x0a, P, P, P]],
    }, before: {
        CreateSurface: surfaceAt(0),
        EnumSurfaces: both(surfaceAt(1), (process, pointer)=>void surfaceOf(process, pointer)),
        GetCaps: holding([0, [DDCAPS_SIZE]], [1, [DDCAPS_SIZE]]),
        GetFourCCCodes: room(0),
    } },
    { name: 'IDirectDrawSurface7', slots: SURFACE, make: process=>
        surfaceOf(process, draw7(process)),
    only: SURFACE.map(([name])=>name).filter(name=>name !== 'GetPriority'), given: {
        BltFast: [[0, 0, copyOf, P, 0], [0, 0, P, P, 0]], Lock: [[P, P, 1, 0]],
        GetColorKey: [[SOURCE_KEY, P]], GetAttachedSurface: [[P, P]],
    }, before: {
        ...PRIVATE,
        Lock: both(holding([0, [0, 0, 4, 4]]),
            (process, _, part)=>void laid(process, SURFACE_DESC2, {}, part(1))),
        GetColorKey: after(SURFACE, 'SetColorKey', process=>[SOURCE_KEY, placed(process, [0, 0])]),
        GetClipper: after(SURFACE, 'SetClipper', process=>[clipper(process)]),
        GetAttachedSurface: depthAttached, EnumAttachedSurfaces: depthAttached,
    } },
    { name: 'a managed IDirectDrawSurface7', slots: SURFACE, only: ['GetPriority'],
        // Made through IDirectDraw4: a 64-bit IDirectDraw7 makes no texture.
        make: process=>asked(process, surfaceOf(process, draw4(process), DDSCAPS_TEXTURE,
            SURFACE_DESC2, DDSCAPS2_TEXTUREMANAGE), IID_IDirectDrawSurface7) },
    { name: 'IDirectDrawPalette', slots: IDIRECTDRAWPALETTE_SLOTS, make: from(draw7,
        IDIRECTDRAW7_SLOTS, 'CreatePalette', DDPCAPS_8BIT, process=>
            placed(process, Array(256).fill(0)), OUT, 0) },
    { name: 'IDirectDrawClipper', slots: IDIRECTDRAWCLIPPER_SLOTS,
        make: clipper, before: { GetClipList: both(room(2), after(IDIRECTDRAWCLIPPER_SLOTS,
            'SetClipList', process=>[placed(process, REGION), 0])) } },
    { name: 'IDirectDrawGammaControl', slots: IDIRECTDRAWGAMMACONTROL_SLOTS, make: process=>
        asked(process, surfaceOf(process, draw7(process)), IID_IDirectDrawGammaControl) },
    { name: 'IDirect3D7', slots: IDIRECT3D7_SLOTS, make: d3d7, before: {
        CreateVertexBuffer: holding([0, VERTICES]) } },
    { name: 'IDirect3DDevice7', slots: IDIRECT3DDEVICE7_SLOTS, make: device7, given: {
        ...DRAWS, GetLight: [[1, P]], GetLightEnable: [[1, P]], GetRenderState: [[7, P]],
        DrawIndexedPrimitiveVB: [[4, buffer7, 0, 3, P, 3, 0], [4, P, 0, 3, P, 3, 0]],
    }, before: {
        ...inScene(IDIRECT3DDEVICE7_SLOTS),
        GetLight: after(IDIRECT3DDEVICE7_SLOTS, 'LightEnable', ()=>[1, 1]),
        GetLightEnable: after(IDIRECT3DDEVICE7_SLOTS, 'LightEnable', ()=>[1, 1]),
        EndStateBlock: after(IDIRECT3DDEVICE7_SLOTS, 'BeginStateBlock', ()=>[]),
    } },
    { name: 'IDirect3DVertexBuffer7', slots: IDIRECT3DVERTEXBUFFER7_SLOTS,
        make: vertices7, given: {
            ProcessVertices: [[1, 0, 1, vertices7, 0, P, 0], [1, 0, 1, P, 0, P, 0]],
            ProcessVerticesStrided: [[1, 0, 1, P, FVF.XYZ, P, 0],
                [1, 0, 1, P, FVF.XYZ, device7, 0]] } },
    { name: 'IDirect3D3', slots: IDIRECT3D3_SLOTS, make: d3d3, given: {
        CreateLight: [[P, 0]], CreateMaterial: [[P, 0]], CreateViewport: [[P, 0]],
        CreateVertexBuffer: [[P, P, 0, 0]],
        CreateDevice: [[P, (process, d3d)=>surfaceOf(process,
            drawOf(process, d3d, IID_IDirectDraw4)), P, 0], [P, P, P, 0]],
    }, before: {
        CreateVertexBuffer: holding([0, VERTICES]),
        CreateDevice: (process, _, part)=>
            process.memory.guest.setBytes(part(0), guidBytes(DEVICE_IDS.HAL)),
    } },
    { name: 'IDirect3DDevice3', slots: IDIRECT3DDEVICE3_SLOTS, make: device3, given: {
        ...DRAWS, NextViewport: [[0, P, HEAD], [P, P, HEAD]],
        DrawIndexedPrimitiveVB: [[4, buffer3, P, 3, 0], [4, P, P, 3, 0]],
        BeginIndexed: [[4, FVF.XYZ, P, 3, 0]],
    }, before: {
        ...inScene(IDIRECT3DDEVICE3_SLOTS, (process, device)=>void viewport3(process, device)),
        NextViewport: (process, device)=>void viewport3(process, device),
        GetCurrentViewport: (process, device)=>void viewport3(process, device),
        BeginIndexed: (process, device)=>void viewport3(process, device),
        Vertex: both((process, device)=>void viewport3(process, device),
            after(IDIRECT3DDEVICE3_SLOTS, 'Begin', ()=>[4, FVF.XYZ, 0])),
    } },
    { name: 'IDirect3DVertexBuffer', slots: IDIRECT3DVERTEXBUFFER_SLOTS,
        make: vertices3, given: {
            ProcessVertices: [[1, 0, 1, vertices3, 0, P, 0], [1, 0, 1, P, 0, P, 0]] } },
    { name: 'IDirect3DViewport3', slots: IDIRECT3DVIEWPORT3_SLOTS,
        make: process=>viewport3(process, device3(process)), given: {
            TransformVertices: [[1, P, UNCLIPPED, P]], NextLight: [[0, P, HEAD], [P, P, HEAD]],
        }, before: {
            TransformVertices: (process, _, part)=>void laid(process, TRANSFORMDATA, {
                lpIn: placed(process, Array(8).fill(0)), dwInSize: 32,
                lpOut: placed(process, Array(8).fill(0)), dwOutSize: 32 }, part(1)),
            NextLight: after(IDIRECT3DVIEWPORT3_SLOTS, 'AddLight', process=>[light(process)]),
        } },
    { name: 'IDirect3DLight', slots: IDIRECT3DLIGHT_SLOTS,
        make: light },
    { name: 'IDirect3D', slots: IDIRECT3D_SLOTS, make: d3d1, given: {
        CreateLight: [[P, 0]], CreateMaterial: [[P, 0]], CreateViewport: [[P, 0]] } },
    { name: 'IDirect3DMaterial', slots: IDIRECT3DMATERIAL_SLOTS,
        make: from(d3d1, IDIRECT3D_SLOTS, 'CreateMaterial', OUT, 0),
        given: { GetHandle: [[device1, P], [P, P]] } },
    { name: 'IDirect3DTexture', slots: IDIRECT3DTEXTURE_SLOTS, make: process=>
        asked(process, surfaceOf(process, draw1(process), DDSCAPS_TEXTURE, SURFACE_DESC),
            IID_IDirect3DTexture), given: { GetHandle: [[device1, P], [P, P]] } },
    { name: 'IDirect3DDevice', slots: IDIRECT3DDEVICE_SLOTS, make: device1, given: {
        CreateExecuteBuffer: [[P, P, 0]], NextViewport: [[0, P, HEAD], [P, P, HEAD]],
        GetMatrix: [[(process, device)=>{
            const out = process.allocate(4);
            after(IDIRECT3DDEVICE_SLOTS, 'CreateMatrix', ()=>[out])(process, device, ()=>0);
            return process.memory.guest.u32(out);
        }, P]],
    }, before: {
        CreateExecuteBuffer: (process, _, part)=>
            void laid(process, EXECUTEBUFFERDESC, EXECUTE, part(0)),
        NextViewport: after(IDIRECT3DDEVICE_SLOTS, 'AddViewport', process=>
            [from(d3d1, IDIRECT3D_SLOTS, 'CreateViewport', OUT, 0)(process)]),
    } },
    { name: 'IDirect3DExecuteBuffer', slots: IDIRECT3DEXECUTEBUFFER_SLOTS,
        make: from(device1, IDIRECT3DDEVICE_SLOTS, 'CreateExecuteBuffer',
            process=>laid(process, EXECUTEBUFFERDESC, EXECUTE), OUT, 0) },
];

/** The arguments nothing reads, by why. */
const UNREAD = {
    ...because('an outer object is refused by its being given', ...['Clipper', 'Palette', 'Surface',
    ].map(made7=>`IDirectDraw7.Create${made7} outer`), ...['IDirect3D3', 'IDirect3D'].flatMap(d3d=>
        ['Light', 'Material', 'Viewport'].map(thing=>`${d3d}.Create${thing} outer`)),
    'IDirect3D3.CreateDevice outer', 'IDirect3D3.CreateVertexBuffer outer',
    'IDirect3DDevice.CreateExecuteBuffer outer'),
    ...because('one is made initialized, and is refused another', 'IDirectDraw7.Initialize guid',
        ...of('IDirectDrawSurface7.Initialize', 'directDraw', 'desc'),
        ...of('IDirectDrawPalette.Initialize', 'directDraw', 'entries'),
        'IDirectDrawClipper.Initialize directDraw', 'IDirect3D.Initialize clsid',
        ...['Viewport3', 'Light', 'Material'].map(one=>`IDirect3D${one}.Initialize direct3d`),
        ...of('IDirect3DTexture.Initialize', 'device', 'surface'),
        ...of('IDirect3DDevice.Initialize', 'direct3d', 'guid', 'desc'),
        ...of('IDirect3DExecuteBuffer.Initialize', 'device', 'desc')),
    ...because('not implemented', ...of('IDirectDraw7.DuplicateSurface', 'source', 'surface'),
        'IDirectDraw7.StartModeTest modes', 'IDirectDraw7.EvaluateMode seconds',
        'IDirectDrawSurface7.AddOverlayDirtyRect rect', 'IDirectDrawSurface7.BltBatch batch',
        'IDirectDrawSurface7.GetLOD level', 'IDirect3DViewport3.LightElements data',
        ...of('IDirect3DDevice.Pick', 'buffer', 'viewport', 'rect'),
        ...of('IDirect3DDevice.GetPickRecords', 'count', 'records'),
        ...of('IDirect3DExecuteBuffer.Validate', 'offset', 'callback', 'context')),
    ...because('no surface is an overlay',
        ...of('IDirectDrawSurface7.GetOverlayPosition', 'x', 'y'),
        ...of('IDirectDrawSurface7.UpdateOverlay', 'source', 'surface', 'target', 'effects'),
        'IDirectDrawSurface7.UpdateOverlayZOrder reference',
        ...of('IDirectDrawSurface7.EnumOverlayZOrders', 'context', 'callback')),
    ...because('every device has the same depth formats', 'IDirect3D7.EnumZBufferFormats clsid',
        'IDirect3D3.EnumZBufferFormats clsid'),
    ...because('nothing is loaded ahead or laid out for a device',
        'IDirect3DDevice7.PreLoad texture', 'IDirect3DVertexBuffer7.Optimize device',
        'IDirect3DVertexBuffer.Optimize device'),
    ...because('one memory for every kind of surface', 'IDirectDraw7.GetAvailableVidMem caps'),
    ...because('read by the renderer, which draws nothing here (`d3d7/device.test.js`)',
        'IDirect3DDevice7.DrawIndexedPrimitiveVB indices',
        'IDirect3DDevice3.DrawIndexedPrimitiveVB indices'),
    ...because('no information is kept', 'IDirect3DDevice7.GetInfo information'),
};

test('no DirectDraw or Direct3D 1 to 7 method cuts an address past 4 GiB, or takes one for null',
    async()=>{
        const { wrong, reached } = await wrongAddresses(INTERFACES, UNREAD, 8,
            2 ** 32 + 0x20000000);
        assert.deepEqual(wrong, []);
        assert.ok(reached > 150, `${reached} arguments`);
    });

test('a 32-bit program\'s addresses above 2 GiB, negative dwords on its stack, are its own',
    async()=>{
        const { wrong } = await wrongAddresses(INTERFACES, UNREAD, 4, 0x90000000);
        assert.deepEqual(wrong, []);
    });

/** The program's memory, past 4 GiB, and one place of it for each address in a structure. */
const FAR = 2 ** 32 + 0x20000000;
const [ONE, TWO, THREE] = [1, 2, 3].map(part=>FAR + part * 0x8000);
/** @param {WideInterface['slots']} slots @param {string} name */
const slotOf = (slots, name)=>3 + slots.findIndex(([one])=>one === name);

test('a structure with an address in it has the sizes the two compilers give it', ()=>{
    for (const [layout, narrow, wide] of /** @type {const} */ ([
        [SURFACE_DESC, 108, 120], [SURFACE_DESC2, 124, 136], [BLTFX, 100, 128],
        [EXECUTEBUFFERDESC, 20, 24], [TRANSFORMDATA, 52, 80], [WNDCLASSA, 40, 72],
    ]))
    {
        assert.deepEqual([layout.sizeOf(4), layout.sizeOf(8)], [narrow, wide]);
    }
});

test('a surface over the program\'s memory past 4 GiB is filled there, and its lock names it',
    async()=>{
        const process = processAt(8, FAR);
        const table = SURFACE_DESC2.at(8);
        const desc = surfaceDesc(process, SURFACE_DESC2, DDSCAPS_OFFSCREENPLAIN
            | DDSCAPS_SYSTEMMEMORY);
        const { guest } = process.memory;
        guest.set32(desc + table.dwFlags, guest.u32(desc + table.dwFlags) | DDSD_LPSURFACE
            | DDSD_PITCH);
        write(guest, desc, table, 'lPitch', 32);
        write(guest, desc, table, 'lpSurface', ONE);
        const surface = made(process, IDIRECTDRAW7_SLOTS, draw7(process), 'CreateSurface', desc,
            OUT, 0);
        const fill = laid(process, BLTFX, { dwFillColor: 0x00aabbcc });
        assert.equal(await process.call(surface, slotOf(SURFACE, 'Blt'),
            [0, 0, 0, DDBLT_COLORFILL | DDBLT_WAIT, fill]), 0);
        assert.equal(guest.u32(ONE + 32 + 4), 0x00aabbcc);
        const locked = laid(process, SURFACE_DESC2, {});
        assert.equal(await process.call(surface, slotOf(SURFACE, 'Lock'), [0, locked, 1, 0]), 0);
        const read = readSurfaceDesc(guest, locked, table);
        assert.equal(read?.surfacePointer, ONE);
        assert.deepEqual(read?.pixelFormat, XRGB32, 'what lies after the address is in its place');
    });

test('a row in system memory ends at 8 bytes in a 32-bit process and at 4 in a 64-bit one, any'
    + ' other at 8', async()=>{
    // Wine's test_create_surface_pitch: 63 pixels of 32 bits.
    for (const [width, caps, pitch] of /** @type {[4 | 8, number, number][]} */ ([
        [4, DDSCAPS_SYSTEMMEMORY, 0x100], [8, DDSCAPS_SYSTEMMEMORY, 0xfc],
        [4, DDSCAPS_VIDEOMEMORY, 0x100], [8, DDSCAPS_VIDEOMEMORY, 0x100]]))
    {
        const process = processAt(width, 0x20000000);
        const table = SURFACE_DESC2.at(width);
        const desc = surfaceDesc(process, SURFACE_DESC2, DDSCAPS_OFFSCREENPLAIN | caps);
        process.memory.guest.set32(desc + table.dwWidth, 63);
        const surface = made(process, IDIRECTDRAW7_SLOTS, draw7(process), 'CreateSurface', desc,
            OUT, 0);
        const described = laid(process, SURFACE_DESC2, {});
        assert.equal(await process.call(surface, slotOf(SURFACE, 'GetSurfaceDesc'),
            [described]), 0);
        assert.equal(readSurfaceDesc(process.memory.guest, described, table)?.pitch, pitch,
            `${width * 8} bits, caps ${caps.toString(16)}`);
    }
});

test('an execute buffer over the program\'s memory past 4 GiB is locked there', ()=>{
    const process = processAt(8, FAR);
    const buffer = made(process, IDIRECT3DDEVICE_SLOTS, device1(process), 'CreateExecuteBuffer',
        laid(process, EXECUTEBUFFERDESC, { ...EXECUTE, dwFlags: 5, lpData: ONE }), OUT, 0);
    const locked = laid(process, EXECUTEBUFFERDESC, {});
    assert.equal(process.call(buffer, slotOf(IDIRECT3DEXECUTEBUFFER_SLOTS, 'Lock'), [locked]), 0);
    assert.equal(process.memory.guest.ptr(locked + EXECUTEBUFFERDESC.offsetOf('lpData', 8)), ONE);
});

test('vertices are transformed from one place past 4 GiB into two others', ()=>{
    const process = processAt(8, FAR);
    const data = laid(process, TRANSFORMDATA, { lpIn: ONE, dwInSize: 32, lpOut: TWO, dwOutSize: 32,
        lpHOut: THREE });
    process.memory.guest.set32(ONE + 16, 0x1234);
    process.seen.clear();
    assert.equal(process.call(viewport3(process, device3(process)),
        slotOf(IDIRECT3DVIEWPORT3_SLOTS, 'TransformVertices'), [1, data, CLIPPED,
            process.allocate(4)]), 0);
    assert.equal(process.memory.guest.u32(TWO + 16), 0x1234, 'the dwords after the point');
    assert.ok(process.seen.has(THREE), 'where each is cut');
});

test('a strided stream past 4 GiB is read there', ()=>{
    const process = processAt(8, FAR);
    const strided = process.allocate(12 * 16);
    process.memory.guest.setPtr(strided, ONE);
    process.memory.guest.set32(strided + 8, 12);
    const device = device7(process);
    process.call(device, slotOf(IDIRECT3DDEVICE7_SLOTS, 'BeginScene'), []);
    process.seen.clear();
    process.call(device, slotOf(IDIRECT3DDEVICE7_SLOTS, 'DrawPrimitiveStrided'),
        [4, FVF.XYZ, strided, 3, 0]);
    assert.ok(process.seen.has(ONE));
});

/** Each enumeration: the object it is of, its method, its arguments, and the bytes shown. */
const ENUMERATIONS = /** @type {[string, (process: WideProcess) => number,
    WideInterface['slots'], string, (callback: number, context: number) => number[],
    number][]} */ ([
        ['the display modes', draw7, IDIRECTDRAW7_SLOTS, 'EnumDisplayModes', (at, context)=>
            [0, 0, context, at], 124],
        ['the surfaces there are', process=>{
            const ddraw = draw7(process);
            surfaceOf(process, ddraw);
            surfaceOf(process, ddraw, DDSCAPS_OFFSCREENPLAIN);
            return ddraw;
        }, IDIRECTDRAW7_SLOTS, 'EnumSurfaces', (at, context)=>[0x11, 0, context, at], 124],
        ['Direct3D 7 devices', d3d7, IDIRECT3D7_SLOTS, 'EnumDevices',
            (at, context)=>[at, context], 32],
        ['depth formats', d3d7, IDIRECT3D7_SLOTS, 'EnumZBufferFormats', (at, context)=>
            [0x1000, at, context], 32],
        ['texture formats', device7, IDIRECT3DDEVICE7_SLOTS, 'EnumTextureFormats', (at, context)=>
            [at, context], 32],
        ['Direct3D 1 devices', d3d1, IDIRECT3D_SLOTS, 'EnumDevices',
            (at, context)=>[at, context], 16],
        ['Direct3D 3 devices', d3d3, IDIRECT3D3_SLOTS, 'EnumDevices',
            (at, context)=>[at, context], 16],
        ['Direct3D 1 texture formats', device1, IDIRECT3DDEVICE_SLOTS, 'EnumTextureFormats',
            (at, context)=>[at, context], 108],
    ]);

for (const [what, make, slots, method, argumentsOf, bytes] of ENUMERATIONS)
{
    test(`an enumeration of ${what} shows what it showed still, after one made in its callback`,
        async()=>{
            const process = processAt(4, 0x100000);
            const object = make(process);
            const [OUTER, INNER] = [1, 2];
            const enumerate = (/** @type {number} */ context)=>process.call(object,
                slotOf(slots, method), argumentsOf(0x1230, context));
            const { guest } = process.memory;
            /** The bytes at each address a callback is handed, its context apart. @param {number[]} args */
            const shown = args=>args.filter(at=>at >= 0x1000 && at < 0x100000)
                .map(at=>[...guest.snapshot(at, bytes)]);
            let outer = 0;
            let inner = 0;
            answers.set(process, async args=>{
                if (args.includes(INNER))
                {
                    inner++;
                    return 1;
                }
                outer++;
                const before = shown(args);
                assert.equal(await enumerate(INNER), 0);
                assert.deepEqual(shown(args), before, `callback ${outer}`);
                return 1;
            });
            assert.equal(await enumerate(OUTER), 0);
            assert.ok(outer > 1, `${outer} callbacks`);
            assert.equal(inner, outer * outer, 'each inner one is whole');
        });
}
