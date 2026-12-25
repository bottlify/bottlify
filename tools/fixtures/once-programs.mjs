/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs that show one picture, each through another drawing API, in a window that still owes
 * its first paint, and then sleep: what is on the screen from then on is that picture, whatever
 * the desktop has of the window. `lets go`: the API's objects are released first and GDI draws in
 * the window, which is what is seen then.
 */

import {
    IDIRECT3D7_SLOTS, IDIRECT3D8_SLOTS, IDIRECT3DDEVICE7_SLOTS, IDIRECT3DDEVICE8_SLOTS,
    IDIRECTDRAW7_SLOTS, IDIRECTDRAWCLIPPER_SLOTS, IDIRECTDRAWSURFACE7_SLOTS,
} from '../../modules/core/src/layers/graphics/seam/vtables.js';
import { IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS } from
    '../../modules/core/src/layers/graphics/d3d9/interfaces.js';
import { IID_IDirect3D7, IID_IDirectDraw7 } from
    '../../modules/core/src/layers/graphics/seam/iids.js';
import { callProgram, le } from './call-program.mjs';

/** The picture, and what GDI fills the window with, as 0xRRGGBB. */
export const PICTURE = 0x204060;
export const GDI = 0x3399cc;
/**
 * What it says (OutputDebugString) as it lets the picture go: the window is GDI's from then on, and
 * black until GDI has drawn there.
 */
export const LET_GO = 'the picture is let go';
const WS_POPUP_VISIBLE = 0x90000000;
const FOREVER = 0x7fffffff;
const RELEASE = 2;
const ONE = 0x3f800000;

/** @typedef {import('./call-program.mjs').Writer} Writer */
/** @param {number[]} words */
const dwords = words=>words.flatMap(word=>le(word, 4));
/** @param {readonly (readonly [string, number, string?])[]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);
/** @param {string} words `{8-4-4-4-12}` */
const guid = words=>{
    const [a, b, c, d, e] = words.replace(/[{}]/g, '').split('-');
    return [...le(parseInt(a, 16), 4), ...le(parseInt(b, 16), 2), ...le(parseInt(c, 16), 2),
        ...Buffer.from(d + e, 'hex')];
};
const HAL_DEVICE = '{84E63DE0-46AA-11CF-816F-0000C020156E}';
/** A DDSURFACEDESC2 of these. @param {number} flags @param {number} caps @param {number[]} size */
const surfaceDesc = (flags, caps, [width, height] = [0, 0])=>[
    ...dwords([124, flags, height, width]),
    ...new Array(88).fill(0), ...dwords([caps, 0, 0, 0, 0])];
const float = (/** @type {number} */ value)=>
    new Uint32Array(new Float32Array([value]).buffer)[0];

/**
 * What an API's part of the program is made of: `main` shows the picture and answers with what
 * lets its objects go.
 *
 * @typedef {{ imports: Record<string, string[]>, variables: string[],
 *     data: Record<string, number[]>, main: (p: Writer) => () => void }} Drawer
 */

/** @param {number} width @param {number} height @returns {Record<string, Drawer>} */
const drawers = (width, height)=>{
    /** @param {string[]} held @param {Writer} p */
    const releases = (held, p)=>()=>held.forEach(name=>p.method(name, RELEASE));
    /** Direct3D 8's and 9's, alike but for the slots and the structure. @param {8 | 9} version */
    const direct3d = version=>{
        const [root, slots] = version === 8 ? [IDIRECT3D8_SLOTS, IDIRECT3DDEVICE8_SLOTS]
            : [IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS];
        return {
            imports: { [`D3D${version}.dll`]: [`Direct3DCreate${version}`] },
            variables: ['direct3d', 'device'],
            data: { present: dwords([width, height, 22, 1, 0, ...version === 9 ? [0] : [], 1, 0,
                1, 0, 0, 0, 0, 0]) },
            main: (/** @type {Writer} */ p)=>{
                p.call(`Direct3DCreate${version}`, version === 8 ? 220 : 32);
                p.keep('direct3d');
                p.method('direct3d', slotIn(root, 'CreateDevice'), 0, 1, { of: 'window' }, 0x20,
                    p.at('present'), p.at('device'));
                p.method('device', slotIn(slots, 'Clear'), 0, 0, 1, 0xff000000 + PICTURE, ONE, 0);
                p.method('device', slotIn(slots, 'Present'), 0, 0, 0, 0);
                return releases(['device', 'direct3d'], p);
            },
        };
    };
    const directDraw = {
        imports: { 'DDRAW.dll': ['DirectDrawCreateEx'] },
        variables: ['ddraw', 'primary', 'clipper'],
        data: { ddrawId: guid(IID_IDirectDraw7), primaryDesc: surfaceDesc(1, 0x200),
            whole: dwords([0, 0, width, height]) },
        main: (/** @type {Writer} */ p)=>{
            p.call('DirectDrawCreateEx', 0, p.at('ddraw'), p.at('ddrawId'), 0);
            p.method('ddraw', slotIn(IDIRECTDRAW7_SLOTS, 'SetCooperativeLevel'),
                { of: 'window' }, 8);
            p.method('ddraw', slotIn(IDIRECTDRAW7_SLOTS, 'CreateSurface'), p.at('primaryDesc'),
                p.at('primary'), 0);
            p.method('ddraw', slotIn(IDIRECTDRAW7_SLOTS, 'CreateClipper'), 0, p.at('clipper'), 0);
            p.method('clipper', slotIn(IDIRECTDRAWCLIPPER_SLOTS, 'SetHWnd'), 0, { of: 'window' });
            p.method('primary', slotIn(IDIRECTDRAWSURFACE7_SLOTS, 'SetClipper'),
                { of: 'clipper' });
        },
    };
    const surface = (/** @type {Writer} */ p, /** @type {any[]} */ ...args)=>
        p.method('primary', slotIn(IDIRECTDRAWSURFACE7_SLOTS, 'Blt'), ...args);
    return {
        d3d8: direct3d(8),
        d3d9: direct3d(9),
        // Filled where the window is, its clip list the clipper's.
        ddraw7: {
            ...directDraw,
            data: { ...directDraw.data, fill: [...le(100, 4), ...new Array(76).fill(0),
                ...le(PICTURE, 4), ...new Array(16).fill(0)] },
            main: p=>{
                directDraw.main(p);
                surface(p, p.at('whole'), 0, 0, 0x01000400, p.at('fill'));
                return releases(['clipper', 'primary', 'ddraw'], p);
            },
        },
        // Drawn by a device into a surface of its own, and from there to the window.
        d3d7: {
            ...directDraw,
            variables: [...directDraw.variables, 'back', 'direct3d', 'device'],
            data: { ...directDraw.data, backDesc: surfaceDesc(7, 0x2040, [width, height]),
                direct3dId: guid(IID_IDirect3D7), hal: guid(HAL_DEVICE) },
            main: p=>{
                directDraw.main(p);
                p.method('ddraw', slotIn(IDIRECTDRAW7_SLOTS, 'CreateSurface'), p.at('backDesc'),
                    p.at('back'), 0);
                p.method('ddraw', 0, p.at('direct3dId'), p.at('direct3d'));
                p.method('direct3d', slotIn(IDIRECT3D7_SLOTS, 'CreateDevice'), p.at('hal'),
                    { of: 'back' }, p.at('device'));
                p.method('device', slotIn(IDIRECT3DDEVICE7_SLOTS, 'Clear'), 0, 0, 1,
                    0xff000000 + PICTURE, ONE, 0);
                surface(p, p.at('whole'), { of: 'back' }, p.at('whole'), 0x01000000, 0);
                return releases(['device', 'direct3d', 'back', 'clipper', 'primary', 'ddraw'], p);
            },
        },
        // Cleared through a view of its chain's back buffer, by the methods' places in the
        // tables: GetBuffer and Present the chain's, the others the device's and its context's.
        d3d11: {
            imports: { 'D3D11.dll': ['D3D11CreateDeviceAndSwapChain'] },
            variables: ['chain', 'device', 'context', 'back', 'view'],
            data: {
                swap: dwords([width, height, 60, 1, 87, 0, 0, 1, 0, 0x20, 1, 0, 1, 0, 0]),
                textureId: guid('{6F15AAF2-D208-4E89-9AB4-489535D34F9C}'),
                colour: [16, 8, 0].flatMap(shift=>
                    le(float((PICTURE >>> shift & 0xff) / 255), 4)).concat(le(ONE, 4)),
            },
            main: p=>{
                p.store(p.at('swap') + 44, /** @type {any} */ ({ of: 'window' }));
                p.call('D3D11CreateDeviceAndSwapChain', 0, 1, 0, 0, 0, 0, 7, p.at('swap'),
                    p.at('chain'), p.at('device'), 0, p.at('context'));
                p.method('chain', 9, 0, p.at('textureId'), p.at('back'));
                p.method('device', 9, { of: 'back' }, 0, p.at('view'));
                p.method('context', 50, { of: 'view' }, p.at('colour'));
                p.method('chain', 8, 0, 0);
                return releases(['view', 'back', 'context', 'chain', 'device'], p);
            },
        },
        gl: {
            imports: {
                'GDI32.dll': ['ChoosePixelFormat', 'SetPixelFormat', 'SwapBuffers'],
                'OPENGL32.dll': ['wglCreateContext', 'wglMakeCurrent', 'wglDeleteContext',
                    'glClearColor', 'glClear'],
            },
            variables: ['drawing', 'format', 'context'],
            data: { wanted: [40, 0, 1, 0, 0x25, 0, 0, 0, 0, 32, ...new Array(30).fill(0)] },
            main: p=>{
                p.call('GetDC', { of: 'window' });
                p.keep('drawing');
                p.call('ChoosePixelFormat', { of: 'drawing' }, p.at('wanted'));
                p.keep('format');
                p.call('SetPixelFormat', { of: 'drawing' }, { of: 'format' }, p.at('wanted'));
                p.call('wglCreateContext', { of: 'drawing' });
                p.keep('context');
                p.call('wglMakeCurrent', { of: 'drawing' }, { of: 'context' });
                p.call('glClearColor', ...[16, 8, 0].map(shift=>
                    float((PICTURE >>> shift & 0xff) / 255)), ONE);
                p.call('glClear', 0x4000);
                p.call('SwapBuffers', { of: 'drawing' });
                return ()=>{
                    p.call('wglMakeCurrent', 0, 0);
                    p.call('wglDeleteContext', { of: 'context' });
                };
            },
        },
    };
};

/**
 * @param {string} api  one of `drawers`
 * @param {{ width: number, height: number, letsGo?: boolean, lingers?: number }} shape
 *     `lingers`: how long the picture stands before it is let go, in ms
 */
export function onceProgram(api, { width, height, letsGo = false, lingers = 1000 }){
    const { imports, variables, data, main } = drawers(width, height)[api];
    return callProgram({
        bits: 32,
        imports: { ...imports, 'KERNEL32.dll': ['Sleep', 'OutputDebugStringA'],
            'USER32.dll': ['CreateWindowExA', 'GetDC', 'FillRect'],
            'GDI32.dll': [...imports['GDI32.dll'] ?? [], 'CreateSolidBrush', 'GdiFlush'] },
        cells: [],
        variables: ['window', 'dc', 'brush', ...variables],
        data: { ...data, className: [...Buffer.from('STATIC'), 0],
            says: [...Buffer.from(LET_GO), 0],
            all: dwords([0, 0, width, height]) },
        routines: {},
        main: p=>{
            p.call('CreateWindowExA', 0, p.at('className'), 0, WS_POPUP_VISIBLE, 0, 0, width,
                height, 0, 0, 0, 0);
            p.keep('window');
            const letGo = main(p);
            if (letsGo)
            {
                p.call('Sleep', lingers);
                p.call('OutputDebugStringA', p.at('says'));
                letGo();
                p.call('GetDC', { of: 'window' });
                p.keep('dc');
                p.call('CreateSolidBrush', (GDI & 0xff) << 16 | GDI & 0xff00 | GDI >>> 16);
                p.keep('brush');
                p.call('FillRect', { of: 'dc' }, p.at('all'), { of: 'brush' });
                p.call('GdiFlush');
            }
            p.call('Sleep', FOREVER);
        },
    });
}
