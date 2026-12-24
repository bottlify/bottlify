/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that measures a text over and over: a byte read, held to an escape character, looked
 * up in a table of 80-byte records and its width added, until the text's end. The loop is what a
 * compiler of 2004 makes of that, instruction for instruction: a byte into `cl` and `al`, whose
 * other bits are never read, a scaled index out of the byte, a pointer moved by one. Nearly half
 * of what a game ran in its first level was such a loop; no benchmark here had one.
 *
 *     node tools/fixtures/scan-program.mjs OUT.exe [ROUNDS] [LENGTH]
 *
 * writes the program, which measures a text of LENGTH characters ROUNDS times and exits with the
 * low bits of the sum. Dev tooling, like `make-pe.mjs`: never imported by a package.
 */

import { writeFileSync } from 'node:fs';
import { isMain } from '../lib/common.mjs';
import { buildExe } from './make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[...new Uint8Array(Uint32Array.of(value).buffer)];

const RECORD = 80;
/** Where a record has the width. */
const WIDTH_AT = 0x10;
const ESCAPE = 0x5e;
/** Where the function lies in the code section. */
const MEASURE = 0x80;

/** int measure(const char *text, const char *table) */
const measure = [
    0x56, 0x57, //                         push esi; push edi
    0x8b, 0x54, 0x24, 0x0c, //             mov edx, [esp+0xc]
    0x8b, 0x7c, 0x24, 0x10, //             mov edi, [esp+0x10]
    0x33, 0xf6, //                         xor esi, esi
    0x80, 0x3a, 0x00, 0x74, 0x2a, //       cmp byte [edx], 0; je END
    0x8a, 0x0a, //                         L: mov cl, [edx]
    0x80, 0xf9, ESCAPE, 0x75, 0x0e, //     cmp cl, '^'; jne A
    0x8a, 0x42, 0x01, 0x84, 0xc0, //       mov al, [edx+1]; test al, al
    0x74, 0x07, //                         je A
    0x3c, 0x20, 0x74, 0x03, //             cmp al, ' '; je A
    0x42, 0xeb, 0x0d, //                   inc edx; jmp B
    0x0f, 0xb6, 0xc1, //                   A: movzx eax, cl
    0x8d, 0x04, 0x80, 0xc1, 0xe0, 0x04, // lea eax, [eax+eax*4]; shl eax, 4
    0x03, 0x74, 0x38, WIDTH_AT, //         add esi, [eax+edi+0x10]
    0x8a, 0x42, 0x01, 0x42, //             B: mov al, [edx+1]; inc edx
    0x84, 0xc0, 0x75, 0xd6, //             test al, al; jne L
    0x8b, 0xc6, 0x5f, 0x5e, 0xc3, //       END: mov eax, esi; pop edi; pop esi; ret
];

/**
 * @param {{ rounds?: number, length?: number }} [shape]
 * @returns {Uint8Array}
 */
export function scanProgram({ rounds = 1000, length = 64 } = {}){
    const text = Array.from({ length }, (_, i)=>{
        const character = 0x20 + i * 7 % 0x5f;
        return character === ESCAPE ? 0x20 : character;
    });
    const table = Array.from({ length: 256 }, (_, character)=>
        [...new Array(WIDTH_AT).fill(0xa5), ...u32(character % 13 + 3),
            ...new Array(RECORD - WIDTH_AT - 4).fill(0x5a)]).flat();
    return buildExe({
        imports: { 'KERNEL32.dll': ['ExitProcess'] },
        // The data on pages of its own: a store beside code is checked against it.
        codeSize: 0x1000,
        data: { text: [...text, 0], table },
        code: ({ iat, at })=>{
            const main = [
                0xbd, ...u32(rounds), 0x31, 0xdb, //               mov ebp, ROUNDS; xor ebx, ebx
                0x68, ...u32(at('table')), 0x68, ...u32(at('text')), // R: push table; push text
            ];
            main.push(0xe8, ...u32(MEASURE - main.length - 5), //  call measure
                0x83, 0xc4, 0x08, 0x01, 0xc3, 0x4d); //            add esp, 8; add ebx, eax; dec ebp
            main.push(0x0f, 0x85, ...u32(7 - main.length - 6), //  jnz R
                0x81, 0xe3, ...u32(0x7f), 0x53, //                 and ebx, 0x7f; push ebx
                0xff, 0x15, ...u32(iat('ExitProcess')));
            return [...main, ...new Array(MEASURE - main.length).fill(0x90), ...measure];
        },
    });
}

if (isMain(import.meta.url))
{
    const [out, rounds = '1000', length = '64'] = process.argv.slice(2);
    if (!out)
    {
        console.error('usage: node tools/fixtures/scan-program.mjs OUT.exe [ROUNDS] [LENGTH]');
        process.exit(2);
    }
    writeFileSync(out, scanProgram({ rounds: Number(rounds), length: Number(length) }));
}
