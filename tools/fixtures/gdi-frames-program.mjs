/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that draws its frames as a 2D game does, built by `make-pe.mjs`: a
 * window that fills the screen, and a picture of it that it made in its own
 * memory put there whole by SetDIBitsToDevice, its messages dispatched between,
 * for ever. `gdiDepthsProgram` makes its picture in a sixteen-bit bitmap instead: points, a
 * masked sprite and a 32-bit picture put into it. Dev tooling: never imported by a package.
 */

import { buildExe } from './make-pe.mjs';
import { call, push, storeEax, u32 } from './gl-program.mjs';

const WIDTH = 640;
const HEIGHT = 480;

/** @returns {Uint8Array} */
export const gdiFramesProgram = ()=>buildExe({
    imports: {
        'USER32.dll': ['RegisterClassA', 'CreateWindowExA', 'DefWindowProcA', 'PeekMessageA',
            'DispatchMessageA', 'GetDC'],
        'GDI32.dll': ['SetDIBitsToDevice'],
        'KERNEL32.dll': ['Sleep', 'VirtualAlloc'],
    },
    data: {
        className: [...Buffer.from('BottlifyFrames'), 0],
        wndclass: new Array(40).fill(0),
        msg: new Array(28).fill(0),
        // A BITMAPINFOHEADER: top-down, 32 bits a pixel.
        info: [40, WIDTH, -HEIGHT, 1 | 32 << 16, 0, 0, 0, 0, 0, 0].flatMap(u32),
    },
    codeSize: 0x200,
    code: ({ iat, at })=>{
        const frame = [
            0xff, 0x03, //                      inc dword [ebx]: another picture
            ...push(0), ...push(at('info')), 0x53, // DIB_RGB_COLORS, the header, the bits
            ...[HEIGHT, 0, 0, 0, HEIGHT, WIDTH, 0, 0].flatMap(push),
            0x56, ...call(iat, 'SetDIBitsToDevice'),
            ...call(iat, 'PeekMessageA', [at('msg'), 0, 0, 0, 1]),
            ...call(iat, 'DispatchMessageA', [at('msg')]),
            ...call(iat, 'Sleep', [1]),
        ];
        return [
            0xa1, ...u32(iat('DefWindowProcA')), 0xa3, ...u32(at('wndclass') + 4),
            0xc7, 0x05, ...u32(at('wndclass') + 36), ...u32(at('className')),
            ...call(iat, 'RegisterClassA', [at('wndclass')]),
            ...call(iat, 'CreateWindowExA', [0, at('className'), at('className'), 0x90000000, 0, 0,
                WIDTH, HEIGHT, 0, 0, 0, 0]),
            0x50, ...call(iat, 'GetDC'), 0x89, 0xc6, // mov esi, eax
            ...call(iat, 'VirtualAlloc', [0, WIDTH * HEIGHT * 4, 0x1000, 4]),
            0x89, 0xc3, // mov ebx, eax
            ...frame, 0xe9, ...u32(-(frame.length + 5)),
        ];
    },
});

/** The sixteen-bit picture's size, the sprite's, and the points put on it one by one. */
const [ACROSS, DOWN, SPRITE, POINTS] = [320, 240, 32, 16];
const [SRCCOPY, SRCAND, SRCPAINT] = [0x00cc0020, 0x008800c6, 0x00ee0086];
/** `push dword [address]` @param {number} address */
const pushAt = address=>[0xff, 0x35, ...u32(address)];
/** A BITMAPINFOHEADER of a top-down picture, and room for three masks. */
const infoOf = (/** @type {number} */ width, /** @type {number} */ height,
    /** @type {number} */ bits, /** @type {number[]} */ masks)=>
    [40, width, -height, 1 | bits << 16, masks.length > 0 ? 3 : 0, 0, 0, 0, 0, 0, ...masks]
        .flatMap(u32);

/** @returns {Uint8Array} */
export const gdiDepthsProgram = ()=>buildExe({
    imports: {
        'USER32.dll': ['RegisterClassA', 'CreateWindowExA', 'DefWindowProcA', 'PeekMessageA',
            'DispatchMessageA', 'GetDC'],
        'GDI32.dll': ['SetDIBitsToDevice', 'CreateCompatibleDC', 'CreateDIBSection',
            'SelectObject', 'SetPixel', 'BitBlt'],
        'KERNEL32.dll': ['Sleep'],
    },
    data: {
        className: [...Buffer.from('BottlifyDepths'), 0],
        wndclass: new Array(40).fill(0),
        msg: new Array(28).fill(0),
        picture: infoOf(ACROSS, DOWN, 16, [0xf800, 0x7e0, 0x1f]),
        colours: infoOf(SPRITE, SPRITE, 32, []),
        // Every pixel another colour, each frame's beginning at another.
        bits: Array.from({ length: SPRITE * SPRITE * 4 }, (_, at)=>(at % 4 === 3 ? 0
            : Math.imul(at, 0x9e3779b1) >>> 24)),
        window: u32(0),
        memory: u32(0),
        sprite: u32(0),
        unused: u32(0),
    },
    codeSize: 0x800,
    code: ({ iat, at })=>{
        /** A memory DC with a bitmap of its own, kept at `into`. @param {string} into */
        const canvas = into=>[
            ...push(0), ...call(iat, 'CreateCompatibleDC'), ...storeEax(at(into)),
            ...call(iat, 'CreateDIBSection', [0, at('picture'), 0, at('unused'), 0, 0]), 0x50,
            ...pushAt(at(into)), ...call(iat, 'SelectObject'),
        ];
        /** @param {string} to @param {string} from @param {number[]} box @param {number} rop */
        const copy = (to, from, [x, y, width, height], rop)=>[
            ...push(rop), ...push(0), ...push(0), ...pushAt(at(from)),
            ...[height, width, y, x].flatMap(push), ...pushAt(at(to)), ...call(iat, 'BitBlt'),
        ];
        /** @param {string} to @param {number} x */
        const coloured = (to, x)=>[
            ...push(0), ...push(at('colours')), ...push(at('bits')),
            ...[SPRITE, 0, 0, 0, SPRITE, SPRITE, 0, x].flatMap(push), ...pushAt(at(to)),
            ...call(iat, 'SetDIBitsToDevice'),
        ];
        const frame = [
            0xff, 0x05, ...u32(at('bits')), // inc dword [bits]
            ...coloured('memory', 0),
            ...Array.from({ length: POINTS }, (_, x)=>[...push(0x336699 + x * 0x080808),
                ...push(50), ...push(x), ...pushAt(at('memory')), ...call(iat, 'SetPixel')])
                .flat(),
            ...copy('memory', 'sprite', [64, 64, SPRITE, SPRITE], SRCAND),
            ...copy('memory', 'sprite', [64, 64, SPRITE, SPRITE], SRCPAINT),
            ...copy('window', 'memory', [0, 0, ACROSS, DOWN], SRCCOPY),
            ...call(iat, 'PeekMessageA', [at('msg'), 0, 0, 0, 1]),
            ...call(iat, 'DispatchMessageA', [at('msg')]),
            ...call(iat, 'Sleep', [1]),
        ];
        return [
            0xa1, ...u32(iat('DefWindowProcA')), 0xa3, ...u32(at('wndclass') + 4),
            0xc7, 0x05, ...u32(at('wndclass') + 36), ...u32(at('className')),
            ...call(iat, 'RegisterClassA', [at('wndclass')]),
            ...call(iat, 'CreateWindowExA', [0, at('className'), at('className'), 0x90000000, 0, 0,
                ACROSS, DOWN, 0, 0, 0, 0]),
            0x50, ...call(iat, 'GetDC'), ...storeEax(at('window')),
            ...canvas('memory'), ...canvas('sprite'), ...coloured('sprite', 0),
            ...frame, 0xe9, ...u32(-(frame.length + 5)),
        ];
    },
});
