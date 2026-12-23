/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that draws its frames as a 2D game does, built by `make-pe.mjs`: a
 * window that fills the screen, and a picture of it that it made in its own
 * memory put there whole by SetDIBitsToDevice, its messages dispatched between,
 * for ever. Dev tooling: never imported by a package.
 */

import { buildExe } from './make-pe.mjs';
import { call, push, u32 } from './gl-program.mjs';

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
