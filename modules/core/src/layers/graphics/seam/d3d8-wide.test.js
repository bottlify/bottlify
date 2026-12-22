/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every Direct3D 8 method that takes a pointer, called with ones past 4 GiB as a 64-bit
 * program may hold them, and above 2 GiB as a 32-bit one may: each is taken whole.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDirect3D8Seam } from './d3d8.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { D3DFMT, D3DFMT_INDEX, D3DPOOL } from '../d3d8/constants.js';
import { deviceRooms } from '../../cache/testing.fixture.js';
import {
    OUT, P, PRIVATE, after, because, made, of, placed, wrongAddresses,
} from './wide.fixture.js';
import {
    IDIRECT3D8_SLOTS, IDIRECT3DCUBETEXTURE8_SLOTS, IDIRECT3DDEVICE8_SLOTS,
    IDIRECT3DINDEXBUFFER8_SLOTS, IDIRECT3DSURFACE8_SLOTS, IDIRECT3DSWAPCHAIN8_SLOTS,
    IDIRECT3DTEXTURE8_SLOTS, IDIRECT3DVERTEXBUFFER8_SLOTS, IDIRECT3DVOLUME8_SLOTS,
    IDIRECT3DVOLUMETEXTURE8_SLOTS,
} from './vtables.js';

/** @typedef {import('./wide.fixture.js').WideProcess} WideProcess */

const DEVICE = IDIRECT3DDEVICE8_SLOTS;
const FORMAT = D3DFMT.X8R8G8B8;
const SCREEN = { width: 800, height: 600, bitsPerPixel: 32, displayWidth: 800,
    displayHeight: 600 };

/** An IDirect3D8. @param {WideProcess} process */
function root({ memory, publisher, allocate }){
    const seam = createDirect3D8Seam({ publisher, memory, screen: ()=>SCREEN, cursor: ()=>{},
        identity: ()=>null, windowClientSize: ()=>({ width: 64, height: 64 }) });
    return seam.publishRoot(createDirect3D8({ ...deviceRooms(), allocate }));
}

/** A windowed present: width, height, format, count, samples, swap effect, window. */
const PRESENT = [64, 64, FORMAT, 1, 0, 1, 0, 1, 0, 0, 0, 0, 0];

/** @param {WideProcess} process */
const device = process=>made(process, IDIRECT3D8_SLOTS, root(process), 'CreateDevice', 0, 1,
    0x10044, 0x40, placed(process, PRESENT), OUT);

/** @param {string} name @param {number[]} args */
const from = (name, ...args)=>(/** @type {WideProcess} */ process)=>
    made(process, DEVICE, device(process), name, ...args);
const texture = from('CreateTexture', 8, 8, 1, 0, FORMAT, D3DPOOL.MANAGED, OUT);
const volumeTexture = from('CreateVolumeTexture', 4, 4, 4, 1, 0, FORMAT, D3DPOOL.MANAGED, OUT);

/** A position alone, a shader that passes it on, and one whose colour is a constant. */
const DECLARATION = [0x20000000, 0x40020000, 0xffffffff];
const VERTEX_CODE = [0xfffe0101, 0x00000001, 0xc00f0000, 0x90e40000, 0x0000ffff];
const PIXEL_CODE = [0xffff0101, 0x00000001, 0x800f0000, 0xa0e40000, 0x0000ffff];
/** The words at an argument. @param {[word: number, words: number[]][]} given */
const holding = (...given)=>(/** @type {WideProcess} */ { memory }, /** @type {number} */ _,
    /** @type {(word: number) => number} */ part)=>given.forEach(([word, words])=>
    memory.guest.setBytes(part(word), new Uint8Array(new Uint32Array(words).buffer)));
/** The first handle a device gives a shader. */
const SHADER = 3;
/**
 * That shader made, and room said for what its getter answers.
 *
 * @param {'CreateVertexShader' | 'CreatePixelShader'} name @param {number[][]} code
 * @returns {NonNullable<import('./wide.fixture.js').WideInterface['before']>[string]}
 */
const shaderMade = (name, ...code)=>(process, pointer, part)=>{
    const out = process.allocate(4);
    const given = [...code.map(words=>placed(process, words)), out, 0];
    process.call(pointer, 3 + DEVICE.findIndex(([one])=>one === name),
        given.slice(0, code.length + (name === 'CreateVertexShader' ? 2 : 1)));
    assert.equal(process.memory.guest.u32(out), SHADER);
    process.memory.guest.set32(part(2), 256);
};

/** @type {import('./wide.fixture.js').WideInterface[]} */
const INTERFACES = [
    { name: 'IDirect3D8', slots: IDIRECT3D8_SLOTS, make: root, given: {
        GetAdapterIdentifier: [[0, 0, P]],
        EnumAdapterModes: [[0, 0, P]],
        GetAdapterDisplayMode: [[0, P]],
        GetDeviceCaps: [[0, 1, P]],
        CreateDevice: [[0, 1, 0x10044, 0x40, P, P]],
    }, before: { CreateDevice: holding([4, PRESENT]) } },
    { name: 'IDirect3DDevice8', slots: DEVICE, make: device, given: {
        SetCursorProperties: [[0, 0, P]],
        GetBackBuffer: [[0, 0, P]],
        CreateTexture: [[4, 4, 1, 0, FORMAT, D3DPOOL.MANAGED, P]],
        CreateVolumeTexture: [[4, 4, 4, 1, 0, FORMAT, D3DPOOL.MANAGED, P]],
        CreateCubeTexture: [[4, 1, 0, FORMAT, D3DPOOL.MANAGED, P]],
        CreateVertexBuffer: [[64, 0, 0, D3DPOOL.MANAGED, P]],
        CreateIndexBuffer: [[64, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, P]],
        CreateRenderTarget: [[4, 4, FORMAT, 0, 0, P]],
        CreateDepthStencilSurface: [[4, 4, D3DFMT.D16, 0, P]],
        CreateImageSurface: [[4, 4, FORMAT, P]],
        GetTransform: [[256, P]], SetTransform: [[256, P]], MultiplyTransform: [[256, P]],
        GetLight: [[1, P]], GetLightEnable: [[1, P]],
        GetRenderState: [[7, P]],
        DrawPrimitiveUP: [[4, 2, P, 16]],
        DrawIndexedPrimitiveUP: [[4, 0, 3, 1, P, D3DFMT_INDEX.INDEX16, P, 16]],
        CreateVertexShader: [[P, P, P, 0]],
        GetVertexShaderDeclaration: [[SHADER, P, P]], GetVertexShaderFunction: [[SHADER, P, P]],
        GetPixelShaderFunction: [[SHADER, P, P]],
    }, before: {
        CreateAdditionalSwapChain: holding([0, PRESENT]),
        GetLight: after(DEVICE, 'LightEnable', ()=>[1, 1]),
        GetLightEnable: after(DEVICE, 'LightEnable', ()=>[1, 1]),
        EndStateBlock: after(DEVICE, 'BeginStateBlock', ()=>[]),
        GetPaletteEntries: after(DEVICE, 'SetPaletteEntries', process=>
            [1, placed(process, Array(256).fill(0xff000000))]),
        CreateVertexShader: holding([0, DECLARATION], [1, VERTEX_CODE]),
        CreatePixelShader: holding([0, PIXEL_CODE]),
        GetVertexShaderDeclaration: shaderMade('CreateVertexShader', DECLARATION, VERTEX_CODE),
        GetVertexShaderFunction: shaderMade('CreateVertexShader', DECLARATION, VERTEX_CODE),
        GetPixelShaderFunction: shaderMade('CreatePixelShader', PIXEL_CODE),
    } },
    { name: 'IDirect3DTexture8', slots: IDIRECT3DTEXTURE8_SLOTS, make: texture, before: PRIVATE },
    { name: 'IDirect3DCubeTexture8', slots: IDIRECT3DCUBETEXTURE8_SLOTS,
        make: from('CreateCubeTexture', 4, 1, 0, FORMAT, D3DPOOL.MANAGED, OUT), before: PRIVATE },
    { name: 'IDirect3DVolumeTexture8', slots: IDIRECT3DVOLUMETEXTURE8_SLOTS, make: volumeTexture,
        before: PRIVATE },
    { name: 'IDirect3DSurface8', slots: IDIRECT3DSURFACE8_SLOTS, make: process=>
        made(process, IDIRECT3DTEXTURE8_SLOTS, texture(process), 'GetSurfaceLevel', 0, OUT),
    before: PRIVATE },
    { name: 'IDirect3DVolume8', slots: IDIRECT3DVOLUME8_SLOTS, make: process=>
        made(process, IDIRECT3DVOLUMETEXTURE8_SLOTS, volumeTexture(process), 'GetVolumeLevel', 0,
            OUT), before: PRIVATE },
    { name: 'IDirect3DVertexBuffer8', slots: IDIRECT3DVERTEXBUFFER8_SLOTS,
        make: from('CreateVertexBuffer', 64, 0, 0, D3DPOOL.MANAGED, OUT), before: PRIVATE },
    { name: 'IDirect3DIndexBuffer8', slots: IDIRECT3DINDEXBUFFER8_SLOTS,
        make: from('CreateIndexBuffer', 64, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, OUT),
        before: PRIVATE },
    { name: 'IDirect3DSwapChain8', slots: IDIRECT3DSWAPCHAIN8_SLOTS, make: process=>
        made(process, DEVICE, device(process), 'CreateAdditionalSwapChain',
            placed(process, PRESENT), OUT) },
];

/** The arguments nothing reads, by why. */
const UNREAD = {
    ...because('no software device is registered', 'IDirect3D8.RegisterSoftwareDevice initialize'),
    ...because('only whether one is given is asked, and said',
        ...of('IDirect3DDevice8.Present', 'source', 'target'),
        ...of('IDirect3DSwapChain8.Present', 'source', 'target')),
    ...because('a hint, not taken', 'IDirect3DDevice8.Present dirty',
        'IDirect3DSwapChain8.Present dirty'),
    ...because('no information is kept', 'IDirect3DDevice8.GetInfo information'),
    ...because('no patch is drawn', ...of('IDirect3DDevice8.DrawRectPatch', 'segments', 'info'),
        ...of('IDirect3DDevice8.DrawTriPatch', 'segments', 'info')),
};

test('no Direct3D 8 method cuts an address past 4 GiB, or takes one for null', ()=>{
    const { wrong, reached } = wrongAddresses(INTERFACES, UNREAD, 8, 2 ** 32 + 0x20000000);
    assert.deepEqual(wrong, []);
    assert.ok(reached > 90, `${reached} arguments`);
});

test('a 32-bit program\'s addresses above 2 GiB, negative dwords on its stack, are its own', ()=>{
    const { wrong } = wrongAddresses(INTERFACES, UNREAD, 4, 0x90000000);
    assert.deepEqual(wrong, []);
});
