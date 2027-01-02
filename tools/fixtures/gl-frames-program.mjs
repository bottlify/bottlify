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
 * of client arrays has it read a few at each. `reserve` is `buildExe`'s.
 * With `stream` each frame sets the draw buffer, polygon, shading and
 * texture state, makes runs of small or empty stores between large ones and patches the last
 * by subdata and mapping.
 * With `lists` too a buffered draw's indices are a list of its own, of a length and at an address
 * no draw before it had, as a game builds what it sees of the world: 96 to 12381 of them, written
 * one after another through `LISTS` bytes and round again.
 * With `makes` each draw is of a buffer and a texture of its own, made, filled and bound for it,
 * and those made `KEPT` draws before are deleted: a level's objects come and go as it is walked.
 * With `patches` each draw is of one texture, a corner of it given anew for it: a font's glyphs, or
 * a game's lights; with `each`, a texture of its own to each draw.
 * With `lights` a buffered draw has a scissor box of its own and a stencil test, and every other
 * one writes depth: a light whose shadows are drawn into the stencil; with `cleared`, the whole
 * stencil is cleared before each in place of the boxes.
 * With `beside` another thread computes, and the one that draws is pinned to the first processor,
 * which an executor past the process's own plays: a call the host answers crosses to the thread
 * that is computing.
 * With `moves` the client array is written before each draw of it, as a game's sprites are.
 * The uploaded draw samples a texture on alternate frames and rewrites its
 * client indices while the preceding draws still need their copies.
 * A GL error ends the stream with its code before that frame is counted.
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
    SCISSOR_TEST: 0x0c11,
    STENCIL_TEST: 0x0b90,
    DEPTH_TEST: 0x0b71,
    VERTEX_ARRAY: 0x8074,
    FLOAT: 0x1406,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    STENCIL_BUFFER_BIT: 0x0400,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    MAP_WRITE_BIT: 2,
    MAP_INVALIDATE_RANGE_BIT: 4,
    VERTEX_PROGRAM: 0x8620,
    UNSIGNED_INT: 0x1405,
    UNSIGNED_BYTE: 0x1401,
    RGBA: 0x1908,
    SRC_ALPHA: 0x0302,
    FRONT_AND_BACK: 0x0408,
    BACK: 0x0405,
    FILL: 0x1b02,
    SMOOTH: 0x1d01,
    CCW: 0x0901,
    TEXTURE_ENV: 0x2300,
    TEXTURE_ENV_COLOR: 0x2201,
    TEXTURE_MIN_FILTER: 0x2801,
    NEAREST: 0x2600,
    NEAREST_MIPMAP_LINEAR: 0x2702,
    ONE: 1,
};

/** The extension functions a buffered frame calls, each through a slot of its own. */
const EXTENSIONS = ['glGenBuffersARB', 'glBindBufferARB', 'glBufferDataARB',
    'glProgramEnvParameter4fvARB', 'glBufferSubDataARB', 'glMapBufferRange', 'glUnmapBufferARB',
    'glDeleteBuffersARB'];
const PARAMETERS = 8;
const LISTS = 0x400000;
/** The buffers and textures of `makes` there are at once: a power of two. */
const KEPT = 64;
const MADE_EDGE = 16;
/** The sides of the texture of `patches`, and of what each draw gives of it. */
const PATCHED_EDGE = 32;
const PATCH_EDGE = 16;
/** Where the code of the thread `beside` lies, past any other. */
const BESIDE_AT = 0x1000;

/**
 * @param {{ frames?: number, draws?: number, vsync?: boolean, buffered?: boolean,
 *     stream?: boolean, lists?: boolean, makes?: boolean, patches?: boolean | 'each',
 *     moves?: boolean, lights?: boolean | 'cleared', beside?: boolean,
 *     priorities?: number,
 *     reserve?: number, high?: boolean }} [shape]  `priorities`: textures given one before each
 *     draw, a call each
 * @returns {Uint8Array}
 */
export function glFramesProgram({ frames = 600, draws = 100, vsync = false,
    buffered = false, stream = false, lists = false, makes = false, patches = false,
    moves = false, lights = false, beside = false, priorities = 0, reserve = 0,
    high = false } = {})
{
    const f = floatBits;
    return buildExe({
        reserve,
        high,
        imports: importsWith({
            ...(beside ? { 'KERNEL32.dll': ['CreateThread', 'GetCurrentThread',
                'SetThreadAffinityMask'] } : {}),
            'OPENGL32.dll': ['glClear', 'glLoadMatrixf', 'glColor4f', 'glBindTexture',
                'glBegin', 'glEnd', 'glTexCoord2f', 'glVertex3f', 'glEnable',
                'glEnableClientState', 'glVertexPointer', 'glDrawArrays', 'glGenTextures',
                'wglGetProcAddress', 'glDrawElements', 'glBlendFunc', 'glDepthMask',
                'glScissor', ...(priorities > 0 ? ['glPrioritizeTextures'] : []),
                ...(makes ? ['glDeleteTextures', 'glTexImage2D', 'glTexParameteri'] : []),
                ...(patches ? ['glTexImage2D', 'glTexSubImage2D', 'glTexParameteri'] : []),
                ...(stream ? ['glDisable', 'glDrawBuffer', 'glPolygonMode',
                    'glShadeModel', 'glTexImage2D', 'glGetError',
                    'glFrontFace', 'glTexEnvfv', 'glTexParameteri'] : [])],
        }),
        codeSize: beside ? BESIDE_AT + 0x40 : 0x800,
        data: {
            ...setupData(),
            frames: u32(frames),
            swapInterval: [...Buffer.from('wglSwapIntervalEXT'), 0],
            texture: u32(0),
            ...(stream ? { colour: [0.125, 0.25, 0.75, 1].flatMap(v=>u32(f(v))) } : {}),
            matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.25, 0.5, 0, 1].flatMap(v=>u32(f(v))),
            vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]
                .flatMap(v=>u32(f(v))),
            indices: [0, 1, 2, 3, 4, 5].flatMap(u32),
            buffer: u32(0),
            ...(makes ? { buffers: new Array(KEPT * 4).fill(0),
                textures: new Array(KEPT * 4).fill(0),
                texels: new Array(MADE_EDGE * MADE_EDGE * 4).fill(0x80) } : {}),
            ...(patches ? { texels: new Array(PATCHED_EDGE * PATCHED_EDGE * 4).fill(0x80) } : {}),
            ...(lists ? { seed: u32(1), list: u32(0), lists: new Array(LISTS).fill(0) } : {}),
            ...Object.fromEntries(EXTENSIONS.flatMap(name=>[
                [name, [...Buffer.from(name), 0]], [`${name} slot`, u32(0)]])),
        },
        code: ({ iat, at, code })=>{
            /** SetThreadAffinityMask(GetCurrentThread(), mask) @param {number} mask */
            const pin = mask=>[...call(iat, 'GetCurrentThread'), 0x6a, mask, 0x50,
                ...call(iat, 'SetThreadAffinityMask')];
            const triangle = [[0, 0], [1, 0], [0, 1]].flatMap(([x, y])=>[
                ...call(iat, 'glTexCoord2f', [f(x), f(y)]),
                ...call(iat, 'glVertex3f', [f(x), f(y), f(0)]),
            ]);
            /** @param {string} name @param {number[]} words */
            const extension = (name, words)=>call(()=>at(`${name} slot`), name, words);
            const nextList = lists ? [
                0xa1, ...u32(at('seed')), //                            mov eax, [seed]
                0x69, 0xc0, ...u32(1103515245), //                      imul eax, eax, 1103515245
                0x05, ...u32(12345), //                                 add eax, 12345
                0xa3, ...u32(at('seed')), //                            mov [seed], eax
                0xc1, 0xe8, 16, 0x25, ...u32(4095), //                  shr eax, 16; and eax, 4095
                0x8d, 0x04, 0x40, 0x83, 0xc0, 96, //                    eax = eax * 3 + 96
                0x8b, 0x0d, ...u32(at('list')), //                      mov ecx, [list]
                0x8d, 0x14, 0x81, //                                    lea edx, [ecx + eax * 4]
                0x81, 0xfa, ...u32(at('lists') + LISTS), 0x72, 8, //    cmp edx, end; jb fits
                0xb9, ...u32(at('lists')), 0x8d, 0x14, 0x81, //         mov ecx, lists; lea edx, ...
                0x89, 0x15, ...u32(at('list')), //                      fits: mov [list], edx
                0x83, 0x31, 1, //                                       xor dword [ecx], 1
                0x51, 0x68, ...u32(GL.UNSIGNED_INT), 0x50, //           push ecx, type, eax
                ...call(iat, 'glDrawElements', [GL.TRIANGLES]),
            ] : call(iat, 'glDrawElements', [GL.TRIANGLES, 6, GL.UNSIGNED_INT, at('indices')]);
            const bufferedDraw = [
                ...(lights === 'cleared' ? call(iat, 'glClear', [GL.STENCIL_BUFFER_BIT]) : []),
                ...call(iat, 'glLoadMatrixf', [at('matrix')]),
                ...call(iat, 'glColor4f', [f(1), f(0.5), f(-0.25), f(1)]),
                ...(lights ? [0x6a, 64, 0x6a, 64, 0x53, //              push 64, 64, ebx
                    ...call(iat, 'glScissor', [0])] : call(iat, 'glScissor', [0, 0, 64, 64])),
                ...call(iat, 'glBlendFunc', [GL.SRC_ALPHA, GL.ONE]),
                ...(lights ? [0x89, 0xd8, 0x83, 0xe0, 1, 0x50, //      push ebx & 1
                    ...call(iat, 'glDepthMask')] : call(iat, 'glDepthMask', [1])),
                0xff, 0x35, ...u32(at('texture')), //                   push [texture]
                ...call(iat, 'glBindTexture', [GL.TEXTURE_2D]),
                ...Array.from({ length: PARAMETERS }, (_, k)=>extension(
                    'glProgramEnvParameter4fvARB', [GL.VERTEX_PROGRAM, k, at('matrix')])).flat(),
                ...Array.from({ length: priorities }, ()=>call(iat, 'glPrioritizeTextures',
                    [1, at('texture'), at('matrix')])).flat(),
                ...call(iat, 'glVertexPointer', [3, GL.FLOAT, 0, 0]),
                ...nextList,
                0x4b, //                                                dec ebx
            ];
            /** push dword [names + esi * 4] @param {string} names */
            const nameIn = names=>[0xff, 0x34, 0xb5, ...u32(at(names))];
            /** lea eax, [names + esi * 4]; push eax @param {string} names */
            const place = names=>[0x8d, 0x04, 0xb5, ...u32(at(names)), 0x50];
            const madeDraw = ()=>[
                ...place('buffers'), ...extension('glDeleteBuffersARB', [1]),
                ...place('buffers'), ...extension('glGenBuffersARB', [1]),
                ...nameIn('buffers'), ...extension('glBindBufferARB', [GL.ARRAY_BUFFER]),
                ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 72, at('vertices'),
                    GL.STATIC_DRAW]),
                ...place('textures'), ...call(iat, 'glDeleteTextures', [1]),
                ...place('textures'), ...call(iat, 'glGenTextures', [1]),
                ...nameIn('textures'), ...call(iat, 'glBindTexture', [GL.TEXTURE_2D]),
                ...call(iat, 'glTexParameteri', [GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER,
                    GL.NEAREST]),
                ...call(iat, 'glTexImage2D', [GL.TEXTURE_2D, 0, GL.RGBA, MADE_EDGE, MADE_EDGE, 0,
                    GL.RGBA, GL.UNSIGNED_BYTE, at('texels')]),
                ...call(iat, 'glVertexPointer', [3, GL.FLOAT, 0, 0]),
                ...call(iat, 'glDrawArrays', [GL.TRIANGLES, 0, 6]),
                0x46, 0x83, 0xe6, KEPT - 1, //                          inc esi; and esi, KEPT - 1
                0x4b, //                                                dec ebx
            ];
            const draw = makes ? madeDraw() : buffered ? bufferedDraw : [
                ...call(iat, 'glLoadMatrixf', [at('matrix')]),
                ...call(iat, 'glColor4f', [f(1), f(0.5), f(0.25), f(1)]),
                ...patches === 'each' ? [0x53] //                       push ebx
                    : [0xff, 0x35, ...u32(at('texture'))], //           push [texture]
                ...call(iat, 'glBindTexture', [GL.TEXTURE_2D]),
                ...(patches ? [
                    0xff, 0x05, ...u32(at('texels')), //                inc dword [texels]
                    ...call(iat, 'glTexSubImage2D', [GL.TEXTURE_2D, 0, 0, 0, PATCH_EDGE, PATCH_EDGE,
                        GL.RGBA, GL.UNSIGNED_BYTE, at('texels')]),
                ] : []),
                ...call(iat, 'glBegin', [GL.TRIANGLES]),
                ...triangle,
                ...call(iat, 'glEnd'),
                ...(moves ? [0xff, 0x05, ...u32(at('vertices'))] : []), // inc dword [vertices]
                ...call(iat, 'glDrawArrays', [GL.TRIANGLES, 0, 6]),
                0x4b, //                                                dec ebx
            ];
            const bind = [
                0xff, 0x35, ...u32(at('buffer')), //                    push [buffer]
                ...extension('glBindBufferARB', [GL.ARRAY_BUFFER]),
            ];
            // Alternate textured and plain frames. A draw at the same place in
            // two recordings need not name the same number of textures.
            const plain = stream ? call(iat, 'glDisable', [GL.TEXTURE_2D]) : [];
            const uploads = stream ? [
                ...call(iat, 'glEnable', [GL.TEXTURE_2D]),
                0xf6, 0x05, ...u32(at('frames')), 1, //                test byte [frames], 1
                0x74, plain.length, ...plain, //                        jz textured
                ...call(iat, 'glDrawBuffer', [GL.BACK]),
                ...call(iat, 'glPolygonMode', [GL.FRONT_AND_BACK, GL.FILL]),
                ...call(iat, 'glShadeModel', [GL.SMOOTH]),
                ...call(iat, 'glFrontFace', [GL.CCW]),
                ...call(iat, 'glTexEnvfv', [GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, at('colour')]),
                ...call(iat, 'glTexParameteri', [GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER,
                    GL.NEAREST_MIPMAP_LINEAR]),
                ...bind,
                ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 8192, 0, GL.STATIC_DRAW]),
                ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 36, at('vertices'),
                    GL.STATIC_DRAW]),
                ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 8192, 0, GL.STATIC_DRAW]),
                ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 0, 0, GL.STATIC_DRAW]),
                ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 8192, 0, GL.STATIC_DRAW]),
                ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 0, 0, GL.STATIC_DRAW]),
                ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 36, at('vertices'),
                    GL.STATIC_DRAW]),
                ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 72, at('vertices'),
                    GL.STATIC_DRAW]),
                ...extension('glBufferSubDataARB', [GL.ARRAY_BUFFER, 36, 36, at('vertices') + 36]),
                ...extension('glMapBufferRange', [GL.ARRAY_BUFFER, 12, 4,
                    GL.MAP_WRITE_BIT | GL.MAP_INVALIDATE_RANGE_BIT]),
                0xc7, 0x00, ...u32(f(1)), //                           mov dword [eax], 1.0f
                ...extension('glUnmapBufferARB', [GL.ARRAY_BUFFER]),
                ...call(iat, 'glVertexPointer', [3, GL.FLOAT, 0, 0]),
                ...[0, 3, 0, 3].flatMap(first=>[
                    0xc7, 0x05, ...u32(at('indices')), ...u32(first), // mov [indices], first
                    ...call(iat, 'glDrawElements', [GL.TRIANGLES, 6, GL.UNSIGNED_INT,
                        at('indices')]),
                ]),
                ...plain,
                ...(buffered ? [] : [
                    ...extension('glBindBufferARB', [GL.ARRAY_BUFFER, 0]),
                    ...call(iat, 'glVertexPointer', [3, GL.FLOAT, 0, at('vertices')]),
                ]),
            ] : [];
            const frame = [
                ...call(iat, 'glClear', [GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT]),
                ...uploads,
                0xbb, ...u32(draws), ...draw, 0x0f, 0x85, ...u32(-(draw.length + 6)),
                ...(stream ? [
                    ...call(iat, 'glGetError'),
                    0x85, 0xc0, 0x74, 7, //                             test eax, eax / jz swap
                    0x50, ...call(iat, 'ExitProcess'), //             push eax / call ExitProcess
                ] : []),
                0xff, 0x35, ...u32(at('hdc')), 0xff, 0x15, ...u32(iat('SwapBuffers')),
                0xff, 0x0d, ...u32(at('frames')), //                    dec [frames]
            ];
            /** The texture whose corners `patches` gives, made. */
            const patched = [
                ...patches === 'each' ? [0x53] //                       push ebx
                    : [0xff, 0x35, ...u32(at('texture'))], //           push [texture]
                ...call(iat, 'glBindTexture', [GL.TEXTURE_2D]),
                ...patches ? [
                    ...call(iat, 'glTexParameteri', [GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER,
                        GL.NEAREST]),
                    ...call(iat, 'glTexImage2D', [GL.TEXTURE_2D, 0, GL.RGBA, PATCHED_EDGE,
                        PATCHED_EDGE, 0, GL.RGBA, GL.UNSIGNED_BYTE, at('texels')]),
                ] : [],
            ];
            const drawing = [
                ...(beside ? [...call(iat, 'CreateThread', [0, 0, code(BESIDE_AT), 0, 0, 0]),
                    ...pin(1)] : []),
                ...setupCode(iat, at),
                // wglSwapIntervalEXT(0): a missing function is a call to 0, a fault.
                ...(vsync ? [] : [...call(iat, 'wglGetProcAddress', [at('swapInterval')]),
                    0x6a, 0x00, 0xff, 0xd0]), //                        push 0; call eax
                ...call(iat, 'glGenTextures', [1, at('texture')]),
                ...(stream ? [
                    0xff, 0x35, ...u32(at('texture')), //               push [texture]
                    ...call(iat, 'glBindTexture', [GL.TEXTURE_2D]),
                    ...call(iat, 'glTexImage2D', [GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA,
                        GL.UNSIGNED_BYTE, at('colour')]),
                ] : []),
                ...(patches === 'each' ? [
                    0xbb, ...u32(draws), ...patched, 0x4b, //           mov ebx, draws; dec ebx
                    0x0f, 0x85, ...u32(-(patched.length + 7)), //       jnz
                ] : patches ? patched : []),
                ...call(iat, 'glEnable', [GL.TEXTURE_2D]),
                ...(lights ? [...(lights === 'cleared' ? []
                    : call(iat, 'glEnable', [GL.SCISSOR_TEST])),
                ...call(iat, 'glEnable', [GL.DEPTH_TEST]),
                ...call(iat, 'glEnable', [GL.STENCIL_TEST])] : []),
                ...call(iat, 'glEnableClientState', [GL.VERTEX_ARRAY]),
                ...call(iat, 'glVertexPointer', [3, GL.FLOAT, 0, at('vertices')]),
                ...(buffered || stream || makes ? [
                    ...EXTENSIONS.flatMap(name=>[
                        ...call(iat, 'wglGetProcAddress', [at(name)]), 0xa3,
                        ...u32(at(`${name} slot`))]), //                mov [slot], eax
                    ...extension('glGenBuffersARB', [1, at('buffer')]),
                ] : []),
                ...(makes ? [0x31, 0xf6] : []), //                      xor esi, esi
                ...(lists ? [0xc7, 0x05, ...u32(at('list')), ...u32(at('lists'))] : []),
                ...(buffered ? [
                    ...bind,
                    ...extension('glBufferDataARB', [GL.ARRAY_BUFFER, 72, at('vertices'),
                        GL.STATIC_DRAW]),
                ] : []),
                ...frame,
                0x0f, 0x85, ...u32(-(frame.length + 6)),
                ...call(iat, 'ExitProcess', [0]),
            ];
            return !beside ? drawing : [...drawing,
                ...new Array(BESIDE_AT - drawing.length).fill(0xcc),
                0xb9, ...u32(1000), 0x49, 0x75, 0xfd, 0xeb, 0xf6]; // computes for ever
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
