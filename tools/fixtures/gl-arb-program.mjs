/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An OpenGL program shaped like the start of Doom 3, built by `make-pe.mjs`
 * on `gl-program.mjs`'s setup: it makes a context, gets glGenProgramsARB,
 * glBindProgramARB and glProgramStringARB from wglGetProcAddress, loads one
 * ARB vertex program from text in its own memory, then clears and swaps
 * every frame, without end.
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
};

/** The program the guest loads. */
export const VERTEX_PROGRAM = '!!ARBvp1.0\nTEMP r0;\nMOV result.position, vertex.position;\n'
    + 'MOV result.color, vertex.color;\nEND\n';

/** @returns {Uint8Array} */
export function glArbProgram(){
    const text = [...Buffer.from(VERTEX_PROGRAM, 'latin1')];
    const names = ['glGenProgramsARB', 'glBindProgramARB', 'glProgramStringARB',
        'wglSwapIntervalEXT'];
    return buildExe({
        imports: importsWith({ 'OPENGL32.dll': ['glClear', 'wglGetProcAddress'] }),
        codeSize: 0x400,
        data: {
            ...setupData(),
            ...Object.fromEntries(names.flatMap(name=>[
                [`name_${name}`, [...Buffer.from(name), 0]], [`pfn_${name}`, u32(0)],
            ])),
            id: u32(0),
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
