/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An OpenGL program shaped like the start of Doom 3, built by `make-pe.mjs`
 * on `gl-program.mjs`'s setup: it makes a context, gets glGenProgramsARB,
 * glBindProgramARB and glProgramStringARB from wglGetProcAddress, loads one
 * ARB vertex program from text in its own memory, uploads a 256x256 texture
 * from memory it allocated and at once fills that memory again with
 * `rep stosd` -- a store into pages held until the graphics worker has read
 * them (`graphics/remote/fence.js`), which waits rather than faults -- then
 * clears and swaps every frame, without end.
 *
 * The program text is read from guest memory, which in a browser is shared
 * memory: what a unit test in Node never sees, because Node's TextDecoder
 * takes a shared view that a browser's refuses. `tools/gates/arb-frames-gate.mjs`
 * runs it in a browser.
 *
 *     node tools/fixtures/gl-arb-program.mjs OUT.exe
 *
 * writes the program. Dev tooling, like `make-pe.mjs`: never imported by a package.
 */

import { writeFileSync } from 'node:fs';
import { isMain } from '../lib/common.mjs';
import { buildExe } from './make-pe.mjs';
import {
    call, importsWith, push, pushArgs, setupCode, setupData, storeEax, u32,
} from './gl-program.mjs';

const GL = {
    COLOR_BUFFER_BIT: 0x4000,
    VERTEX_PROGRAM_ARB: 0x8620,
    PROGRAM_FORMAT_ASCII_ARB: 0x8875,
    TEXTURE_2D: 0x0de1,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
};

/** The texture's bytes, 256x256 RGBA, in memory of the program's own. */
const TEXTURE_BYTES = 256 * 256 * 4;

/** The program the guest loads. */
export const VERTEX_PROGRAM = '!!ARBvp1.0\nTEMP r0;\nMOV result.position, vertex.position;\n'
    + 'MOV result.color, vertex.color;\nEND\n';

/** @returns {Uint8Array} */
export function glArbProgram(){
    const text = [...Buffer.from(VERTEX_PROGRAM, 'latin1')];
    const names = ['glGenProgramsARB', 'glBindProgramARB', 'glProgramStringARB',
        'wglSwapIntervalEXT'];
    return buildExe({
        imports: importsWith({ 'OPENGL32.dll': ['glClear', 'wglGetProcAddress', 'glGenTextures',
            'glBindTexture', 'glTexImage2D'], 'KERNEL32.dll': ['VirtualAlloc'] }),
        codeSize: 0x600,
        data: {
            ...setupData(),
            ...Object.fromEntries(names.flatMap(name=>[
                [`name_${name}`, [...Buffer.from(name), 0]], [`pfn_${name}`, u32(0)],
            ])),
            id: u32(0),
            texture: u32(0),
            pixels: u32(0),
            text,
        },
        code: ({ iat, at })=>{
            /** `call [pfn]`, the arguments pushed first. @param {string} name @param {number[]} words */
            const viaPointer = (name, words)=>[...pushArgs(words), 0xff, 0x15,
                ...u32(at(`pfn_${name}`))];
            const frame = [
                ...call(iat, 'glClear', [GL.COLOR_BUFFER_BIT]),
                0xff, 0x35, ...u32(at('hdc')), 0xff, 0x15, ...u32(iat('SwapBuffers')),
            ];
            return [
                ...setupCode(iat, at),
                ...names.flatMap(name=>[
                    ...call(iat, 'wglGetProcAddress', [at(`name_${name}`)]),
                    ...storeEax(at(`pfn_${name}`)),
                ]),
                ...viaPointer('wglSwapIntervalEXT', [1]),
                ...viaPointer('glGenProgramsARB', [1, at('id')]),
                // glBindProgramARB(target, id): the id is the last argument, pushed first.
                0xff, 0x35, ...u32(at('id')), ...push(GL.VERTEX_PROGRAM_ARB),
                0xff, 0x15, ...u32(at('pfn_glBindProgramARB')),
                ...viaPointer('glProgramStringARB', [GL.VERTEX_PROGRAM_ARB,
                    GL.PROGRAM_FORMAT_ASCII_ARB, text.length, at('text')]),
                // VirtualAlloc(0, size, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE)
                ...call(iat, 'VirtualAlloc', [0, TEXTURE_BYTES, 0x3000, 4]),
                ...storeEax(at('pixels')),
                ...call(iat, 'glGenTextures', [1, at('texture')]),
                0xff, 0x35, ...u32(at('texture')), ...push(GL.TEXTURE_2D),
                0xff, 0x15, ...u32(iat('glBindTexture')),
                // glTexImage2D(..., pixels): the pointer, the last argument, pushed first.
                0xff, 0x35, ...u32(at('pixels')),
                ...pushArgs([GL.TEXTURE_2D, 0, GL.RGBA, 256, 256, 0, GL.RGBA, GL.UNSIGNED_BYTE]),
                0xff, 0x15, ...u32(iat('glTexImage2D')),
                // The source filled again at once: mov edi, [pixels]; mov ecx, n;
                // mov eax, 0x22222222; cld; rep stosd
                0x8b, 0x3d, ...u32(at('pixels')), 0xb9, ...u32(TEXTURE_BYTES / 4),
                0xb8, ...u32(0x22222222), 0xfc, 0xf3, 0xab,
                ...frame,
                0xe9, ...u32(-(frame.length + 5)), //                  jmp frame
            ];
        },
    });
}

if (isMain(import.meta.url))
{
    const [out] = process.argv.slice(2);
    if (!out)
    {
        console.error('usage: node tools/fixtures/gl-arb-program.mjs OUT.exe');
        process.exit(2);
    }
    writeFileSync(out, glArbProgram());
}
