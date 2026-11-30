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
 * then ExitProcess(0). The calls an OpenGL game makes most a frame, for a node
 * run that measures what they cost (`tools/run/allocations.mjs`).
 *
 *     node tools/fixtures/gl-frames-program.mjs OUT.exe [FRAMES] [DRAWS]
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
};

/**
 * @param {{ frames?: number, draws?: number }} [shape]
 * @returns {Uint8Array}
 */
export function glFramesProgram({ frames = 600, draws = 100 } = {}){
    const f = floatBits;
    return buildExe({
        imports: importsWith({
            'OPENGL32.dll': ['glClear', 'glLoadMatrixf', 'glColor4f', 'glBindTexture',
                'glBegin', 'glEnd', 'glTexCoord2f', 'glVertex3f', 'glEnable',
                'glEnableClientState', 'glVertexPointer', 'glDrawArrays', 'glGenTextures'],
        }),
        codeSize: 0x800,
        data: {
            ...setupData(),
            frames: u32(frames),
            texture: u32(0),
            matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.25, 0.5, 0, 1].flatMap(v=>u32(f(v))),
            vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]
                .flatMap(v=>u32(f(v))),
        },
        code: ({ iat, at })=>{
            const triangle = [[0, 0], [1, 0], [0, 1]].flatMap(([x, y])=>[
                ...call(iat, 'glTexCoord2f', [f(x), f(y)]),
                ...call(iat, 'glVertex3f', [f(x), f(y), f(0)]),
            ]);
            const draw = [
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
                ...setupCode(iat, at),
                ...call(iat, 'glGenTextures', [1, at('texture')]),
                ...call(iat, 'glEnable', [GL.TEXTURE_2D]),
                ...call(iat, 'glEnableClientState', [GL.VERTEX_ARRAY]),
                ...call(iat, 'glVertexPointer', [3, GL.FLOAT, 0, at('vertices')]),
                ...frame,
                0x0f, 0x85, ...u32(-(frame.length + 6)),
                ...call(iat, 'ExitProcess', [0]),
            ];
        },
    });
}

if (isMain(import.meta.url))
{
    const [out, frames = '600', draws = '100'] = process.argv.slice(2);
    if (!out)
    {
        console.error('usage: node tools/fixtures/gl-frames-program.mjs OUT.exe [FRAMES] [DRAWS]');
        process.exit(2);
    }
    writeFileSync(out, glFramesProgram({ frames: Number(frames), draws: Number(draws) }));
}
