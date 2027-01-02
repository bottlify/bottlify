/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A DirectDraw 7 program that shows a few frames and leaves the last one standing: each a surface
 * filled, a patch of it filled, a sprite put on it through a colour key, and a rectangle GDI draws
 * by its GetDC. With a depth it has the screen to itself and flips; with none it is a window, and
 * blits.
 * Dev tooling: never imported by a package.
 */

import {
    IDIRECTDRAW7_SLOTS, IDIRECTDRAWCLIPPER_SLOTS, IDIRECTDRAWSURFACE7_SLOTS,
} from '../../modules/core/src/layers/graphics/seam/vtables.js';
import { IID_IDirectDraw7 } from '../../modules/core/src/layers/graphics/seam/iids.js';
import { SURFACE_DESC2 } from '../../modules/core/src/layers/graphics/ddraw/structs.js';
import { BLTFX } from '../../modules/core/src/layers/graphics/seam/structs.js';
import { guidBytes } from '../../modules/core/src/system/guid.js';
import { bufferPort } from '../../modules/core/src/system/port.js';
import { callProgram, le } from './call-program.mjs';

const [WIDTH, HEIGHT, SPRITE] = [640, 480, 64];
const [PRIMARY, FLIPPED, OFFSCREEN, BACK] = [0x200, 0x218, 0x40, 0x4];
const [COLORFILL, WAIT, SRCCOLORKEY, KEY_SRCBLT] = [0x400, 0x1000000, 0x1, 0x8];
/** Whole channels alone: the same in 16 bits as in 32, and an entry each of the palette. */
const [GROUND, PATCH, HEART, DRAWN] = [0x0000ff, 0xffff00, 0xff0000, 0x00ffff];
const FRAMES = [0x00ff00, 0xff00ff, GROUND];
const PALETTE = [0, ...FRAMES, PATCH, HEART, DRAWN];

/** The last picture's pixels: what is filled, the sprite's middle and its corner, and GDI's. */
export const DDRAW_SAMPLES = Object.freeze([{ x: 5, y: 5, rgb: GROUND },
    { x: 630, y: 200, rgb: GROUND }, { x: 500, y: 90, rgb: PATCH }, { x: 72, y: 332, rgb: HEART },
    { x: 42, y: 302, rgb: GROUND }, { x: 101, y: 81, rgb: DRAWN }, { x: 298, y: 198, rgb: DRAWN },
    { x: 99, y: 79, rgb: GROUND }]);

/** @param {number[]} words */
const dwords = words=>words.flatMap(word=>le(word, 4));
/**
 * A structure of a width's layout, its size in it.
 *
 * @param {import('../../modules/core/src/system/layout.js').Table} layout
 * @param {Record<string, number>} fields
 */
const laid = (layout, fields)=>{
    const bytes = new Uint8Array(layout.SIZE);
    const port = bufferPort(bytes);
    for (const [name, value] of Object.entries({ dwSize: layout.SIZE, ...fields }))
    {
        port.set32(layout[name], value);
    }
    return [...bytes];
};
/** @param {readonly (readonly [string, number, string?])[]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

/** A colour as a pixel of a depth. @param {number} rgb @param {number} depth */
const pixelOf = (rgb, depth)=>(depth === 8 ? PALETTE.indexOf(rgb)
    : depth === 16 ? rgb >>> 8 & 0xf800 | rgb >>> 5 & 0x7e0 | rgb >>> 3 & 0x1f : rgb);

/**
 * @param {{ depth?: 8 | 16 | 32, bits?: 32 | 64 }} [how]  `depth`: of the mode it sets, a window's
 *     where not said; `bits`: of the program
 * @returns {Uint8Array}
 */
export const ddrawStillProgram = ({ depth, bits = 32 } = {})=>{
    const width = bits === 64 ? 8 : 4;
    const surface = SURFACE_DESC2.at(width);
    /** A DDBLTFX of a fill. @param {number} rgb */
    const fill = rgb=>laid(BLTFX.at(width), { dwFillColor: pixelOf(rgb, depth ?? 32) });
    return callProgram({
        bits,
        imports: {
            'DDRAW.dll': ['DirectDrawCreateEx'], 'KERNEL32.dll': ['Sleep'],
            'USER32.dll': ['CreateWindowExA', 'UpdateWindow', 'FillRect'],
            'GDI32.dll': ['CreateSolidBrush', 'GdiFlush'],
        },
        cells: [],
        variables: ['window', 'ddraw', 'primary', 'canvas', 'sprite', 'clipper', 'palette', 'dc',
            'brush'],
        data: {
            className: [...Buffer.from('STATIC'), 0],
            ddrawId: [...guidBytes(IID_IDirectDraw7)],
            primaryDesc: laid(surface, depth
                ? { dwFlags: 0x21, dwBackBufferCount: 1, dwCaps: FLIPPED }
                : { dwFlags: 1, dwCaps: PRIMARY }),
            canvasDesc: laid(surface, { dwFlags: 7, dwWidth: WIDTH, dwHeight: HEIGHT,
                dwCaps: OFFSCREEN }),
            spriteDesc: laid(surface, { dwFlags: 7, dwWidth: SPRITE, dwHeight: SPRITE,
                dwCaps: OFFSCREEN }),
            behind: dwords([BACK, 0, 0, 0]),
            entries: dwords(Array.from({ length: 256 }, (_, index)=>{
                const rgb = PALETTE[index] ?? 0x010101 * index;
                return rgb >>> 16 | rgb & 0xff00 | (rgb & 0xff) << 16;
            })),
            patch: dwords([400, 40, 600, 140]),
            middle: dwords([16, 16, 48, 48]),
            drawn: dwords([100, 80, 300, 200]),
            key: dwords([0, 0]),
            nothing: fill(0),
            patchFill: fill(PATCH),
            heartFill: fill(HEART),
            ...Object.fromEntries(FRAMES.map((rgb, index)=>[`ground${index}`, fill(rgb)])),
        },
        routines: {},
        room: 0x1800,
        main: p=>{
            /** @param {string} object @param {string} name
             * @param {import('./call-program.mjs').Arg[]} args */
            const on = (object, name, ...args)=>p.method(object, slotIn(object === 'ddraw'
                ? IDIRECTDRAW7_SLOTS : object === 'clipper' ? IDIRECTDRAWCLIPPER_SLOTS
                    : IDIRECTDRAWSURFACE7_SLOTS, name), ...args);
            p.call('CreateWindowExA', 0, p.at('className'), 0, 0x90000000, 0, 0, WIDTH, HEIGHT,
                0, 0, 0, 0);
            p.keep('window');
            p.call('UpdateWindow', { of: 'window' });
            p.call('DirectDrawCreateEx', 0, p.at('ddraw'), p.at('ddrawId'), 0);
            on('ddraw', 'SetCooperativeLevel', { of: 'window' }, depth ? 0x11 : 8);
            if (depth)
            {
                on('ddraw', 'SetDisplayMode', WIDTH, HEIGHT, depth, 0, 0);
            }
            on('ddraw', 'CreateSurface', p.at('primaryDesc'), p.at('primary'), 0);
            on('ddraw', 'CreateSurface', p.at('spriteDesc'), p.at('sprite'), 0);
            if (depth)
            {
                on('primary', 'GetAttachedSurface', p.at('behind'), p.at('canvas'));
            }
            else
            {
                on('ddraw', 'CreateSurface', p.at('canvasDesc'), p.at('canvas'), 0);
                on('ddraw', 'CreateClipper', 0, p.at('clipper'), 0);
                on('clipper', 'SetHWnd', 0, { of: 'window' });
                on('primary', 'SetClipper', { of: 'clipper' });
            }
            if (depth === 8)
            {
                on('ddraw', 'CreatePalette', 0x44, p.at('entries'), p.at('palette'), 0);
                on('primary', 'SetPalette', { of: 'palette' });
            }
            on('sprite', 'Blt', 0, 0, 0, COLORFILL | WAIT, p.at('nothing'));
            on('sprite', 'Blt', p.at('middle'), 0, 0, COLORFILL | WAIT, p.at('heartFill'));
            on('sprite', 'SetColorKey', KEY_SRCBLT, p.at('key'));
            p.call('CreateSolidBrush', (DRAWN & 0xff) << 16 | DRAWN & 0xff00 | DRAWN >>> 16);
            p.keep('brush');
            FRAMES.forEach((_, index)=>{
                on('canvas', 'Blt', 0, 0, 0, COLORFILL | WAIT, p.at(`ground${index}`));
                on('canvas', 'Blt', p.at('patch'), 0, 0, COLORFILL | WAIT, p.at('patchFill'));
                on('canvas', 'BltFast', 40, 300, { of: 'sprite' }, 0, SRCCOLORKEY);
                on('canvas', 'GetDC', p.at('dc'));
                p.call('FillRect', { of: 'dc' }, p.at('drawn'), { of: 'brush' });
                p.call('GdiFlush');
                on('canvas', 'ReleaseDC', { of: 'dc' });
                if (depth)
                {
                    on('primary', 'Flip', 0, 1);
                }
                else
                {
                    on('primary', 'Blt', 0, { of: 'canvas' }, 0, WAIT, 0);
                }
            });
            p.call('Sleep', 0x7fffffff);
        },
    });
};
