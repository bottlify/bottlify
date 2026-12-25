/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that draws its frames as a 2D game of DirectDraw's does, for ever: a surface of its
 * own filled with a colour, sprites put on it through a colour key, a row of it written under a
 * lock, and the whole of it copied to the window. `d3d7FramesProgram` has a Direct3D 7 device
 * draw on that surface instead: textured triangles, each with states and a transform set before it.
 * Dev tooling: never imported by a package.
 */

import {
    IDIRECT3D7_SLOTS, IDIRECT3DDEVICE7_SLOTS, IDIRECTDRAW7_SLOTS, IDIRECTDRAWCLIPPER_SLOTS,
    IDIRECTDRAWSURFACE7_SLOTS,
} from '../../modules/core/src/layers/graphics/seam/vtables.js';
import { IID_IDirect3D7, IID_IDirectDraw7 } from
    '../../modules/core/src/layers/graphics/seam/iids.js';
import { guidBytes } from '../../modules/core/src/system/guid.js';
import { callProgram, le } from './call-program.mjs';

const [WIDTH, HEIGHT, SPRITE, SPRITES] = [640, 480, 64, 8];
const [CAPS_SIZE, OFFSCREEN, PRIMARY] = [0x7, 0x40, 0x200];
const [COLORFILL, WAIT, SRCCOLORKEY, KEY_SRCBLT] = [0x400, 0x1000000, 0x1, 0x8];

/** @param {number[]} words */
const dwords = words=>words.flatMap(word=>le(word, 4));
/** @param {number} flags @param {number} caps @param {number} [width] @param {number} [height] */
const surfaceDesc = (flags, caps, width = 0, height = 0)=>[
    ...dwords([124, flags, height, width]), ...new Array(88).fill(0),
    ...dwords([caps, 0, 0, 0, 0])];
/** @param {number} left @param {number} top @param {number} right @param {number} bottom */
const rect = (left, top, right, bottom)=>dwords([left, top, right, bottom]);
/** @param {readonly (readonly [string, number, string?])[]} slots @param {string} name */
const slotIn = (slots, name)=>(name === 'QueryInterface' ? 0
    : 3 + slots.findIndex(([entry])=>entry === name));
/** @param {number} colour a DDBLTFX of a fill */
const fill = colour=>[...le(100, 4), ...new Array(76).fill(0), ...le(colour, 4),
    ...new Array(16).fill(0)];

/** The slots of an object by the name of its variable; any other is a surface. */
const SLOTS = /** @type {Record<string, readonly (readonly [string, number, string?])[]>} */ ({
    ddraw: IDIRECTDRAW7_SLOTS, clipper: IDIRECTDRAWCLIPPER_SLOTS, direct3d: IDIRECT3D7_SLOTS,
    device: IDIRECT3DDEVICE7_SLOTS });
/** @typedef {(object: string, name: string, ...args: any[]) => void} On */

/**
 * A window with its primary, a surface of its size and a small one, and frames: so many, or for
 * ever where not said.
 *
 * @param {Object} shape
 * @param {number} [shape.frames]
 * @param {number} shape.canvas @param {number} shape.sprite  their DDSCAPS
 * @param {string[]} [shape.variables] @param {Record<string, number[]>} [shape.data]
 * @param {(on: On, at: (name: string) => number) => void} shape.before  once
 * @param {(on: On, at: (name: string) => number) => void} shape.frame  what is on `canvas`
 */
const framesOf = ({ frames = 0, canvas, sprite, variables = [], data = {}, before,
    frame })=>callProgram({
    bits: 32,
    imports: { 'DDRAW.dll': ['DirectDrawCreateEx'], 'KERNEL32.dll': ['Sleep'],
        'USER32.dll': ['CreateWindowExA', 'PeekMessageA', 'DispatchMessageA'] },
    cells: [],
    variables: ['window', 'ddraw', 'primary', 'clipper', 'canvas', 'sprite', ...variables],
    data: {
        className: [...Buffer.from('STATIC'), 0],
        msg: new Array(28).fill(0),
        ddrawId: [...guidBytes(IID_IDirectDraw7)],
        primaryDesc: surfaceDesc(1, PRIMARY),
        canvasDesc: surfaceDesc(CAPS_SIZE, canvas, WIDTH, HEIGHT),
        spriteDesc: surfaceDesc(CAPS_SIZE, sprite, SPRITE, SPRITE),
        whole: rect(0, 0, WIDTH, HEIGHT),
        heart: rect(16, 16, 48, 48),
        red: fill(0xc03020),
        left: dwords([frames]),
        ...data,
    },
    routines: {},
    main: p=>{
        /** @type {On} */
        const on = (object, name, ...args)=>p.method(object,
            slotIn(SLOTS[object] ?? IDIRECTDRAWSURFACE7_SLOTS, name), ...args);
        p.call('CreateWindowExA', 0, p.at('className'), 0, 0x90000000, 0, 0, WIDTH, HEIGHT, 0, 0,
            0, 0);
        p.keep('window');
        p.call('DirectDrawCreateEx', 0, p.at('ddraw'), p.at('ddrawId'), 0);
        on('ddraw', 'SetCooperativeLevel', { of: 'window' }, 8);
        for (const name of ['primary', 'canvas', 'sprite'])
        {
            on('ddraw', 'CreateSurface', p.at(`${name}Desc`), p.at(name), 0);
        }
        on('ddraw', 'CreateClipper', 0, p.at('clipper'), 0);
        on('clipper', 'SetHWnd', 0, { of: 'window' });
        on('primary', 'SetClipper', { of: 'clipper' });
        // Black but for its middle.
        on('sprite', 'Blt', p.at('heart'), 0, 0, COLORFILL | WAIT, p.at('red'));
        before(on, p.at);
        const start = p.bytes.length;
        frame(on, p.at);
        on('primary', 'Blt', p.at('whole'), { of: 'canvas' }, p.at('whole'), WAIT, 0);
        p.call('PeekMessageA', p.at('msg'), 0, 0, 0, 1);
        p.call('DispatchMessageA', p.at('msg'));
        p.call('Sleep', 1);
        p.bytes.push(0xff, 0x0d, ...le(p.at('left'), 4)); //                 dec [left]
        p.bytes.push(0x0f, 0x85, ...le(start - (p.bytes.length + 6), 4)); // jnz start
        p.bytes.push(0x31, 0xc0); //                                         xor eax, eax
    },
});

/** @param {{ frames?: number }} [shape] @returns {Uint8Array} */
export const ddrawFramesProgram = shape=>framesOf({
    ...shape,
    canvas: OFFSCREEN,
    sprite: OFFSCREEN,
    data: {
        lockDesc: [...le(124, 4), ...new Array(120).fill(0)],
        all: rect(0, 0, SPRITE, SPRITE),
        ground: fill(0x204060),
        key: dwords([0, 0]),
    },
    // Black is the key.
    before: (on, at)=>on('sprite', 'SetColorKey', KEY_SRCBLT, at('key')),
    frame: (on, at)=>{
        on('canvas', 'Blt', at('whole'), 0, 0, COLORFILL | WAIT, at('ground'));
        for (let index = 0; index < SPRITES; index++)
        {
            on('canvas', 'BltFast', index * (SPRITE + 8), index * 40, { of: 'sprite' }, at('all'),
                SRCCOLORKEY);
        }
        on('canvas', 'Lock', 0, at('lockDesc'), 1, 0);
        on('canvas', 'Unlock', 0);
    },
});

/** @param {number[]} values */
const floats = values=>[...new Uint8Array(new Float32Array(values).buffer)];
const ONE = 0x3f800000;
const HAL_DEVICE = '{84E63DE0-46AA-11CF-816F-0000C020156E}';
const [TARGET_3D, TEXTURE, D3DFVF_XYZ_TEX1, TRIANGLES, WORLD] = [0x2040, 0x1000, 0x102, 4, 1];
const [ALPHABLENDENABLE, LIGHTING, CULLMODE, STAGE_COLOROP, STAGE_MAGFILTER] = [27, 137, 22, 1, 16];

/** @param {{ frames?: number }} [shape] @returns {Uint8Array} */
export const d3d7FramesProgram = shape=>framesOf({
    ...shape,
    canvas: TARGET_3D,
    sprite: TEXTURE,
    variables: ['direct3d', 'device'],
    data: {
        direct3dId: [...guidBytes(IID_IDirect3D7)],
        hal: [...guidBytes(HAL_DEVICE)],
        world: floats([0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1, 0, 0.1, 0.1, 0, 1]),
        corners: floats([-1, -1, 0.5, 0, 0, 0, 1, 0.5, 0, 1, 1, -1, 0.5, 1, 0]),
    },
    before: (on, at)=>{
        on('ddraw', 'QueryInterface', at('direct3dId'), at('direct3d'));
        on('direct3d', 'CreateDevice', at('hal'), { of: 'canvas' }, at('device'));
        on('device', 'SetRenderState', LIGHTING, 0);
        on('device', 'SetRenderState', CULLMODE, 1);
    },
    frame: (on, at)=>{
        on('device', 'Clear', 0, 0, 1, 0xff204060, ONE, 0);
        on('device', 'BeginScene');
        for (let index = 0; index < 4; index++)
        {
            on('device', 'SetTexture', 0, { of: 'sprite' });
            on('device', 'SetRenderState', ALPHABLENDENABLE, index & 1);
            on('device', 'SetTextureStageState', 0, STAGE_COLOROP, 2 + 2 * (index & 1));
            on('device', 'SetTextureStageState', 0, STAGE_MAGFILTER, 1 + (index & 1));
            on('device', 'SetTransform', WORLD, at('world'));
            on('device', 'DrawPrimitive', TRIANGLES, D3DFVF_XYZ_TEX1, at('corners'), 3, 0);
        }
        on('device', 'EndScene');
    },
});
