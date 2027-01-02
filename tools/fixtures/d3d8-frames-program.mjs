/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 8 program shaped like a game's frame, built by `make-pe.mjs`:
 * each frame a Clear, a dynamic vertex buffer locked with DISCARD, filled and
 * unlocked, BeginScene, `draws` times SetTransform(WORLD), SetRenderState,
 * SetTextureStageState, SetTexture, SetStreamSource with a DrawPrimitive and a
 * DrawPrimitiveUP of two triangles each, EndScene and Present; `frames`
 * frames, then ExitProcess(0). The calls a Direct3D 8 game makes most a frame,
 * for a node run that measures what they cost (`tools/run/allocations.mjs`).
 *
 *     node tools/fixtures/d3d8-frames-program.mjs OUT.exe [FRAMES] [DRAWS]
 *
 * writes the program. Dev tooling, like `make-pe.mjs`: never imported by a package.
 */

import { writeFileSync } from 'node:fs';
import {
    IDIRECT3D8_SLOTS, IDIRECT3DDEVICE8_SLOTS, IDIRECT3DSURFACE8_SLOTS, IDIRECT3DTEXTURE8_SLOTS,
    IDIRECT3DVERTEXBUFFER8_SLOTS,
} from '../../modules/core/src/layers/graphics/seam/vtables.js';
import { isMain } from '../lib/common.mjs';
import { madeDraw, madeDrawData } from './d3d-made-draw.mjs';
import { buildExe } from './make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** @param {number} value */
const f32 = value=>{
    const bytes = Buffer.alloc(4);
    bytes.writeFloatLE(value);
    return [...bytes];
};
/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

const D3DTS_WORLD = 256;
const D3DRS_TEXTUREFACTOR = 60;
const D3DTSS_COLOROP = 1;
const D3DTOP_MODULATE = 4;
const D3DPT_TRIANGLELIST = 4;
const D3DFVF_XYZRHW_DIFFUSE = 0x44;
/** D3DUSAGE_DYNAMIC | D3DUSAGE_WRITEONLY. */
const DYNAMIC = 0x208;
const D3DLOCK_DISCARD = 0x2000;
const D3DLOCK_READONLY = 0x10;
const D3DFMT_X8R8G8B8 = 22;
const D3DFMT_R5G6B5 = 23;
/** Six vertices of 20 bytes. */
const VERTEX_BYTES = 120;

/** The first vertex's colour of each draw of `fills`, and the two words after it.
 * @param {number} frames @param {number} draws */
export const filledOf = (frames, draws)=>Array.from({ length: frames * draws }, (_, k)=>
    Uint8Array.from([...u32((frames - Math.floor(k / draws)) << 16 | (draws - k % draws)),
        ...f32(60), ...f32(0)]));

/**
 * @param {{ frames?: number, draws?: number, reserve?: number, high?: boolean,
 *     makes?: boolean, readsBack?: boolean, looks?: number, onStack?: boolean,
 *     size?: [number, number],
 *     format?: number, fills?: boolean }} [shape]  `buildExe`'s;
 *     `makes`: each draw of a buffer and a texture made for it (`d3d-made-draw.mjs`);
 *     `readsBack`: each frame cleared to a colour of its own, its number from the end, and the back
 *     buffer locked and read before it is presented. `C:\\locks.bin` has eight bytes a frame, how
 *     long the lock took by the performance counter and the pixels it found, the first four bytes
 *     where the last four are the same; the counter's rate is after them. It looks at the
 *     pixels where its number from the end has none of the bits of `looks`, and has the
 *     lock's answer on its stack or, without `onStack`, elsewhere. `format` is a D3DFMT;
 *     `fills`: its buffer filled anew for each draw, the ring holding draws of it before, its first
 *     vertex of a colour that says which draw of which frame (`filledOf`)
 * @returns {Uint8Array}
 */
export function d3d8FramesProgram({ frames = 600, draws = 100, reserve = 0, high = false,
    makes = false, readsBack = false, looks = 0, onStack = true, size: [width, height] = [64, 32],
    format = D3DFMT_X8R8G8B8, fills = false } = {})
{
    /** Two triangles of XYZRHW | DIFFUSE vertices. @type {number[]} */
    const vertices = [];
    for (const [x, y] of [[0, 0], [60, 0], [0, 30], [60, 0], [60, 30], [0, 30]])
    {
        vertices.push(...f32(x), ...f32(y), ...f32(0.5), ...f32(1), ...u32(0xff00ff00));
    }
    return buildExe({
        reserve,
        high,
        imports: {
            'USER32.dll': ['RegisterClassA', 'CreateWindowExA', 'DefWindowProcA'],
            'D3D8.dll': ['Direct3DCreate8'],
            'KERNEL32.dll': ['ExitProcess', ...readsBack ? ['QueryPerformanceCounter',
                'QueryPerformanceFrequency', 'CreateFileA', 'WriteFile', 'CloseHandle'] : []],
        },
        codeSize: 0x800,
        data: {
            className: [...Buffer.from('BottlifyFrames8'), 0],
            wndclass: new Array(40).fill(0),
            // 64x32 X8R8G8B8, one back buffer, DISCARD, windowed.
            present: [...u32(width), ...u32(height), ...u32(format), ...u32(1), ...u32(0),
                ...u32(1), ...u32(0), ...u32(1), ...u32(0), ...u32(0),
                // D3DPRESENTFLAG_LOCKABLE_BACKBUFFER
                ...u32(readsBack ? 1 : 0), ...u32(0), ...u32(0)],
            ...readsBack ? { surface: u32(0), rect: new Array(8).fill(0),
                room: u32(0), since: u32(0),
                log: new Array((frames + 1) * 8).fill(0), next: u32(0), wrote: u32(0),
                file: u32(0), logName: [...Buffer.from('C:\\locks.bin'), 0] } : {},
            device: u32(0),
            texture: u32(0),
            buffer: u32(0),
            locked: u32(0),
            frames: u32(frames),
            world: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1].flatMap(f32),
            vertices,
            ...makes ? madeDrawData() : {},
        },
        code: (/** @type {{ iat: (name: string) => number, at: (name: string) => number }} */
            { iat, at })=>{
            const push = (/** @type {number} */ value)=>[0x68, ...u32(value)];
            /** A call through the vtable of the object in esi, its arguments pushed last first. */
            const call = (/** @type {number} */ slot, /** @type {number[][]} */ args = [])=>[
                ...args.slice().reverse().flat(), 0x56, 0x8b, 0x06, 0xff, 0x90, ...u32(slot * 4)];
            const device = (/** @type {string} */ name, /** @type {number[][]} */ args = [])=>[
                0x8b, 0x35, ...u32(at('device')),
                ...call(slotIn(IDIRECT3DDEVICE8_SLOTS, name), args)];
            const buffer = (/** @type {string} */ name, /** @type {number[][]} */ args = [])=>[
                0x8b, 0x35, ...u32(at('buffer')),
                ...call(slotIn(IDIRECT3DVERTEXBUFFER8_SLOTS, name), args)];
            const fill = [
                ...buffer('Lock', [push(0), push(0), push(at('locked')), push(D3DLOCK_DISCARD)]),
                0x8b, 0x3d, ...u32(at('locked')), //                    mov edi, [locked]
                0xbe, ...u32(at('vertices')), //                        mov esi, vertices
                0xb9, ...u32(VERTEX_BYTES / 4), //                      mov ecx, dwords
                0xf3, 0xa5, //                                          rep movsd
                ...fills ? [0xa1, ...u32(at('frames')), 0xc1, 0xe0, 16,
                    0x09, 0xd8, //                                     frames << 16 | ebx
                    0x89, 0x47, (16 - VERTEX_BYTES) & 0xff] : [],
                ...buffer('Unlock'),
            ];
            const draw = makes ? madeDraw({ at, call, device, nine: false,
                bufferSlot: name=>slotIn(IDIRECT3DVERTEXBUFFER8_SLOTS, name),
                textureSlot: name=>slotIn(IDIRECT3DTEXTURE8_SLOTS, name) }) : [
                ...fills ? fill : [],
                ...device('SetTransform', [push(D3DTS_WORLD), push(at('world'))]),
                ...device('SetRenderState', [push(D3DRS_TEXTUREFACTOR), [0x53]]), //  = ebx
                ...device('SetTextureStageState', [push(0), push(D3DTSS_COLOROP),
                    push(D3DTOP_MODULATE)]),
                ...device('SetTexture', [push(0), [0xff, 0x35, ...u32(at('texture'))]]),
                ...device('SetStreamSource', [push(0), [0xff, 0x35, ...u32(at('buffer'))],
                    push(20)]),
                ...device('DrawPrimitive', [push(D3DPT_TRIANGLELIST), push(0), push(2)]),
                ...device('DrawPrimitiveUP', [push(D3DPT_TRIANGLELIST), push(2),
                    push(at('vertices')), push(20)]),
                0x4b, //                                                dec ebx
            ];
            const drawLoop = [0xbb, ...u32(draws), ...draw, 0x0f, 0x85,
                ...u32(-(draw.length + 6))];
            const surface = (/** @type {string} */ name, /** @type {number[][]} */ args = [])=>[
                0x8b, 0x35, ...u32(at('surface')),
                ...call(slotIn(IDIRECT3DSURFACE8_SLOTS, name), args)];
            const counter = [0xff, 0x35, ...u32(readsBack ? at('next') : 0), //  push [next]
                0xff, 0x15, ...u32(readsBack ? iat('QueryPerformanceCounter') : 0)];
            const pitch = format === D3DFMT_R5G6B5 ? Math.ceil(width / 2) * 4 : width * 4;
            const lastPixels = pitch * height - 4;
            /** Its first pixels where the last are the same. */
            const look = readsBack ? [
                ...onStack ? [0x8b, 0x15, ...u32(at('room')), 0x8b, 0x52, 0x04]
                    : [0x8b, 0x15, ...u32(at('rect') + 4)], //                 mov edx, [pBits]
                0x8b, 0x02, //                                                 mov eax, [edx]
                0x8b, 0x92, ...u32(lastPixels), //                             mov edx, [edx + last]
                0x31, 0xc2, //                                                 xor edx, eax
                0x09, 0xd0, //                                                 or eax, edx
                0x89, 0x41, 0x04, //                                           mov [ecx + 4], eax
            ] : [];
            /** The counter before and after a lock, the first less than the second there. */
            const lock = readsBack ? [
                ...device('GetBackBuffer', [push(0), push(0), push(at('surface'))]),
                ...counter,
                0xa1, ...u32(at('next')), 0x8b, 0x00, 0xa3, ...u32(at('since')), // since = [[next]]
                ...surface('LockRect', [
                    onStack ? [0xff, 0x35, ...u32(at('room'))] : push(at('rect')),
                    push(0), push(D3DLOCK_READONLY)]),
                ...counter,
                0x8b, 0x0d, ...u32(at('next')), //                             mov ecx, [next]
                0xa1, ...u32(at('since')), //                                  mov eax, [since]
                0x29, 0x01, //                                                 sub [ecx], eax
                0xc7, 0x41, 0x04, ...u32(0), //                                mov [ecx + 4], 0
                0xf7, 0x05, ...u32(at('frames')), ...u32(looks), //      test [frames], looks
                0x75, look.length, //                                          jnz past it
                ...look,
                0x83, 0x05, ...u32(at('next')), 8, //                          next += 8
                ...surface('UnlockRect'), ...surface('Release')] : [];
            const kernel = (/** @type {string} */ name, /** @type {number[][]} */ args)=>[
                ...args.slice().reverse().flat(), 0xff, 0x15, ...u32(iat(name))];
            /** The times written, the counter's rate after them. */
            const told = readsBack ? [
                ...kernel('QueryPerformanceFrequency', [push(at('log') + frames * 8)]),
                ...kernel('CreateFileA', [push(at('logName')), push(0x40000000), push(0), push(0),
                    push(2), push(0), push(0)]), 0xa3, ...u32(at('file')),
                ...kernel('WriteFile', [[0xff, 0x35, ...u32(at('file'))], push(at('log')),
                    push((frames + 1) * 8), push(at('wrote')), push(0)]),
                ...kernel('CloseHandle', [[0xff, 0x35, ...u32(at('file'))]])] : [];
            const frame = [
                ...device('Clear', [push(0), push(0), push(1),
                    readsBack ? [0xff, 0x35, ...u32(at('frames'))] : push(0xff102030),
                    [0x68, ...f32(1)], push(0)]),
                ...fill,
                ...device('BeginScene'),
                ...drawLoop,
                ...device('EndScene'),
                ...lock,
                ...device('Present', [push(0), push(0), push(0), push(0)]),
                0xff, 0x0d, ...u32(at('frames')), //                    dec [frames]
            ];
            return [
                0xa1, ...u32(iat('DefWindowProcA')), 0xa3, ...u32(at('wndclass') + 4),
                0xc7, 0x05, ...u32(at('wndclass') + 36), ...u32(at('className')),
                ...push(at('wndclass')), 0xff, 0x15, ...u32(iat('RegisterClassA')),
                ...push(0), ...push(0), ...push(0), ...push(0), ...push(height),
                ...push(width),
                ...push(0), ...push(0), ...push(0x10cf0000), ...push(at('className')),
                ...push(at('className')), ...push(0), 0xff, 0x15, ...u32(iat('CreateWindowExA')),
                0xa3, ...u32(at('present') + 24), //                    hDeviceWindow
                0x89, 0xc7, //                                           mov edi, eax
                ...push(220), 0xff, 0x15, ...u32(iat('Direct3DCreate8')),
                0x89, 0xc6, //                                           mov esi, eax
                ...call(slotIn(IDIRECT3D8_SLOTS, 'CreateDevice'), [push(0), push(1), [0x57],
                    push(0x20), push(at('present')), push(at('device'))]),
                ...device('CreateTexture', [push(64), push(64), push(1), push(0),
                    push(21), push(1), push(at('texture'))]),
                ...device('CreateVertexBuffer', [push(VERTEX_BYTES), push(DYNAMIC),
                    push(D3DFVF_XYZRHW_DIFFUSE), push(0), push(at('buffer'))]),
                ...device('SetVertexShader', [push(D3DFVF_XYZRHW_DIFFUSE)]),
                // sub esp, 8; mov [room], esp
                ...readsBack ? [0xc7, 0x05, ...u32(at('next')), ...u32(at('log')),
                    0x83, 0xec, 0x08, 0x89, 0x25, ...u32(at('room'))] : [],
                ...frame,
                0x0f, 0x85, ...u32(-(frame.length + 6)),
                ...told,
                ...push(0), 0xff, 0x15, ...u32(iat('ExitProcess')),
            ];
        },
    });
}

if (isMain(import.meta.url))
{
    const [out, frames = '600', draws = '100'] = process.argv.slice(2);
    if (!out)
    {
        console.error('usage: node tools/fixtures/d3d8-frames-program.mjs OUT.exe [FRAMES] [DRAWS]');
        process.exit(2);
    }
    writeFileSync(out, d3d8FramesProgram({ frames: Number(frames), draws: Number(draws) }));
}
