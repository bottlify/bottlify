/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An OpenGL 1.x program shaped like a game's frame, built by `make-pe.mjs`
 * on `gl-program.mjs`'s setup: each frame glClear, then `draws` times
 * glLoadMatrixf, glColor4f, glBindTexture, a triangle between glBegin and
 * glEnd of three glTexCoord2f and glVertex3f, and glDrawArrays of two
 * triangles over a client vertex array, then SwapBuffers; `frames` frames,
 * then ExitProcess(0). The swap interval is set to 0 (wglSwapIntervalEXT,
 * through wglGetProcAddress) unless `vsync`: no vertical blank holds the
 * frames, which then measure the frame's own work, not the waits for it.
 * With `buffered` a draw is a later game's (Doom 3's): its arrays in a buffer
 * object, its state and eight program parameters set by many small calls, then
 * glDrawElements by indices in the program's memory. The context's command ring
 * carries all of it, so the host reads a frame's records together, where a draw
 * of client arrays has it read a few at each. `reserve` bytes of the address space
 * are taken before the context is made, which puts its ring past them, where a game
 * that loaded a level first has it: above 2^30 an address is a number a browser's V8
 * makes on the heap, and above 2^31 node's.
 * The calls an OpenGL game makes most a frame, for a node run that measures
 * what they cost (`tools/run/allocations.mjs`).
 *
 *     node tools/fixtures/gl-frames-program.mjs OUT.exe [FRAMES] [DRAWS] [vsync|buffered] [RESERVE]
 *
 * writes the program. Dev tooling, like `make-pe.mjs`: never imported by a package.
 */

import { writeFileSync } from 'node:fs';
import { isMain } from '../lib/common.mjs';
import { buildExe } from './make-pe.mjs';
import { call, floatBits, importsWith, setupCode, setupData, u32 } from './gl-program.mjs';

const GL = {
    TRIANGLES: 0x0004,
    TEXTURE_2D: 0x0de1,
    VERTEX_ARRAY: 0x8074,
    FLOAT: 0x1406,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    VERTEX_PROGRAM: 0x8620,
    UNSIGNED_INT: 0x1405,
    SRC_ALPHA: 0x0302,
    ONE: 1,
};

/** The extension functions a buffered frame calls, each through a slot of its own. */
const EXTENSIONS = ['glGenBuffersARB', 'glBindBufferARB', 'glBufferDataARB',
    'glProgramEnvParameter4fvARB'];
const PARAMETERS = 8;

/**
 * @param {{ frames?: number, draws?: number, vsync?: boolean, buffered?: boolean,
 *     reserve?: number }} [shape]
 * @returns {Uint8Array}
 */
export function glFramesProgram({ frames = 600, draws = 100, vsync = false,
    buffered = false, reserve = 0 } = {})
{
    const f = floatBits;
    return buildExe({
        imports: importsWith({
            'KERNEL32.dll': ['VirtualAlloc'],
            'OPENGL32.dll': ['glClear', 'glLoadMatrixf', 'glColor4f', 'glBindTexture',
                'glBegin', 'glEnd', 'glTexCoord2f', 'glVertex3f', 'glEnable',
                'glEnableClientState', 'glVertexPointer', 'glDrawArrays', 'glGenTextures',
                'wglGetProcAddress', 'glDrawElements', 'glBlendFunc', 'glDepthMask',
                'glScissor'],
        }),
        codeSize: 0x800,
        data: {
            ...setupData(),
            frames: u32(frames),
            swapInterval: [...Buffer.from('wglSwapIntervalEXT'), 0],
            texture: u32(0),
            matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.25, 0.5, 0, 1].flatMap(v=>u32(f(v))),
            vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]
                .flatMap(v=>u32(f(v))),
            indices: [0, 1, 2, 3, 4, 5].flatMap(u32),
            buffer: u32(0),
            ...Object.fromEntries(EXTENSIONS.flatMap(name=>[
                [name, [...Buffer.from(name), 0]], [`${name} slot`, u32(0)]])),
        },
        code: ({ iat, at })=>{
            const triangle = [[0, 0], [1, 0], [0, 1]].flatMap(([x, y])=>[
                ...call(iat, 'glTexCoord2f', [f(x), f(y)]),
                ...call(iat, 'glVertex3f', [f(x), f(y), f(0)]),
            ]);
            /** @param {string} name @param {number[]} words */
            const extension = (name, words)=>call(()=>at(`${name} slot`), name, words);
            const bufferedDraw = [
                ...call(iat, 'glLoadMatrixf', [at('matrix')]),
                ...call(iat, 'glColor4f', [f(1), f(0.5), f(-0.25), f(1)]),
                ...call(iat, 'glScissor', [0, 0, 64, 64]),
                ...call(iat, 'glBlendFunc', [GL.SRC_ALPHA, GL.ONE]),
                ...call(iat, 'glDepthMask', [1]),
                0xff, 0x35, ...u32(at('texture')), //                   push [texture]
                ...call(iat, 'glBindTexture', [GL.TEXTURE_2D]),
                ...Array.from({ length: PARAMETERS }, (_, k)=>extension(
                    'glProgramEnvParameter4fvARB', [GL.VERTEX_PROGRAM, k, at('matrix')])).flat(),
                ...call(iat, 'glVertexPointer', [3, GL.FLOAT, 0, 0]),
                ...call(iat, 'glDrawElements', [GL.TRIANGLES, 6, GL.UNSIGNED_INT, at('indices')]),
                0x4b, //                                                dec ebx
            ];
            const draw = buffered ? bufferedDraw : [
                ...call(iat, 'glLoadMatrixf', [at('matrix')]),
                ...call(iat, 'glColor4f', [f(1), f(0.5), f(0.25), f(1)]),
                0xff, 0x35, ...u32(at('texture')), //                   push [texture]
                ...call(iat, 'glBindTexture', [GL.TEXTURE_2D]),
                ...call(iat, 'glBegin', [GL.TRIANGLES]),
                ...triangle,
                ...call(iat, 'glEnd'),
                ...call(iat, 'glDrawArrays', [GL.TRIANGLES, 0, 6]),
                0x4b, //                                                dec ebx
            ];
            const frame = [
                ...call(iat, 'glClear', [GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT]),
                0xbb, ...u32(draws), ...draw, 0x0f, 0x85, ...u32(-(draw.length + 6)),
                0xff, 0x35, ...u32(at('hdc')), 0xff, 0x15, ...u32(iat('SwapBuffers')),
                0xff, 0x0d, ...u32(at('frames')), //                    dec [frames]
            ];
            return [
                // VirtualAlloc(NULL, reserve, MEM_RESERVE, PAGE_NOACCESS)
                ...(reserve > 0 ? call(iat, 'VirtualAlloc', [0, reserve, 0x2000, 1]) : []),
                ...setupCode(iat, at),
                // wglSwapIntervalEXT(0): a missing function is a call to 0, a fault.
                ...(vsync ? [] : [...call(iat, 'wglGetProcAddress', [at('swapInterval')]),
                    0x6a, 0x00, 0xff, 0xd0]), //                        push 0; call eax
                ...call(iat, 'glGenTextures', [1, at('texture')]),
                ...call(iat, 'glEnable', [GL.TEXTURE_2D]),
                ...call(iat, 'glEnableClientState', [GL.VERTEX_ARRAY]),
                ...call(iat, 'glVertexPointer', [3, GL.FLOAT, 0, at('vertices')]),
                ...(buffered ? [
                    ...EXTENSIONS.flatMap(name=>[
                        ...call(iat, 'wglGetProcAddress', [at(name)]), 0xa3,
                        ...u32(at(`${name} slot`))]), //                mov [slot], eax
                    ...extension('glGenBuffersARB', [1, at('buffer')]),
                    0xff, 0x35, ...u32(at('buffer')), //                push [buffer]
                    ...extension('glBindBufferARB', [GL.ARRAY_BUFFER]),
                    ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 72, at('vertices'),
                        GL.STATIC_DRAW]),
                ] : []),
                ...frame,
                0x0f, 0x85, ...u32(-(frame.length + 6)),
                ...call(iat, 'ExitProcess', [0]),
            ];
        },
    });
}

if (isMain(import.meta.url))
{
    const [out, frames = '600', draws = '100', shape = '', reserve = '0'] = process.argv.slice(2);
    if (!out)
    {
        console.error('usage: node tools/fixtures/gl-frames-program.mjs OUT.exe [FRAMES] [DRAWS]'
            + ' [vsync|buffered] [RESERVE]');
        process.exit(2);
    }
    writeFileSync(out, glFramesProgram({ frames: Number(frames), draws: Number(draws),
        vsync: shape === 'vsync', buffered: shape === 'buffered', reserve: Number(reserve) }));
}
