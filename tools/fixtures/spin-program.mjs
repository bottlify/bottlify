/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program one of whose threads waits in its own loop, with no call, for a word the other sets
 * after a sleep, and stores at every turn: a counter and a table the counter goes into. What a
 * game's worker does that waits for work, and what a recorded run cannot end at a call. A
 * `still` one stores the counter alone, its registers the same at every turn, and one that
 * `copies` has them the same too and a `rep movsd` of the counter and what lies after it.
 * One that `adds` counts in an SSE register, `drawsAdds` does both, and `fills` writes the
 * next of a ring's words, leaves the counter under esp and its registers as they were. A
 * `moved` one waits on a stack of its own and counts in a word under its esp.
 *
 *     node tools/fixtures/spin-program.mjs OUT.exe [ROUNDS] [still | copies | adds | drawsAdds | fills | moved]
 *
 * writes the program, which waits ROUNDS times and exits with the counter's low bits. Dev
 * tooling, like `make-pe.mjs`: never imported by a package.
 */

import { writeFileSync } from 'node:fs';
import { isMain } from '../lib/common.mjs';
import { buildExe } from './make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[...new Uint8Array(Uint32Array.of(value).buffer)];

/** Where the waiting thread's code lies in the code section. */
const WAITER = 0x200;
/** Where a `moved` one's own stack lies, above every thread's. */
const OWN = 0x20000000;

/** @param {{ rounds?: number, turn?: 'draws' | 'still' | 'copies' | 'adds'
 *     | 'drawsAdds' | 'fills' | 'moved' }} [shape] @returns {Uint8Array} */
export function spinProgram({ rounds = 3, turn = 'draws' } = {}){
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'GetACP',
            'ExitProcess', 'VirtualAlloc'] },
        // The data on pages of its own: a store beside code is checked against it.
        codeSize: 0x1000,
        data: { flag: u32(0), counter: u32(0), table: new Array(4 * 256).fill(0) },
        code: ({ iat, at, code })=>{
            const main = [
                0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(code(WAITER)),
                0x6a, 0x00, 0x6a, 0x00, //             CreateThread(0, 0, WAITER, 0, 0, 0)
                0xff, 0x15, ...u32(iat('CreateThread')), 0x89, 0xc3, //  mov ebx, eax
            ];
            const poll = [
                0x6a, 0x01, 0x53, //                   WaitForSingleObject(ebx, 1)
                0xff, 0x15, ...u32(iat('WaitForSingleObject')),
                0xc7, 0x05, ...u32(at('flag')), ...u32(1), // mov dword [flag], 1
                0x3d, ...u32(0x102), //                cmp eax, WAIT_TIMEOUT
            ];
            main.push(...poll, 0x0f, 0x84, ...u32(-(poll.length + 6)), // je poll
                0xa1, ...u32(at('counter')), 0x83, 0xe0, 0x7f, // mov eax, [counter]; and eax, 7Fh
                0x50, 0xff, 0x15, ...u32(iat('ExitProcess')));
            const wait = [
                ...turn === 'moved' ? [0xff, 0x44, 0x24, 0xc0] // L: inc dword [esp - 0x40]
                    : [0xff, 0x05, ...u32(at('counter'))], //     L: inc dword [counter]
                ...turn !== 'copies' ? [] : [
                    0x57, 0xbe, ...u32(at('counter')), // push edi; mov esi, counter
                    0xbf, ...u32(at('table') + 0x200), 0xb9, ...u32(0x40), // to the table's half
                    0xf3, 0xa5, 0x5f, //               rep movsd; pop edi
                ],
                ...turn !== 'fills' ? [] : [
                    0xff, 0x35, ...u32(at('counter')), 0x5a, // push dword [counter]; pop edx
                    0x81, 0xe2, ...u32(0xff), //       and edx, 0xff
                    0x89, 0x14, 0x95, ...u32(at('table')), // mov [table+edx*4], edx
                    0xff, 0x04, 0x95, ...u32(at('table')), // inc dword [table+edx*4]
                    0x31, 0xd2, //                     xor edx, edx
                ],
                ...turn !== 'adds' && turn !== 'drawsAdds' ? [] : [
                    0x66, 0x0f, 0x6e, 0xc7, //         movd xmm0, edi
                    0x66, 0x0f, 0xfe, 0xc8, //         paddd xmm1, xmm0
                ],
                ...turn !== 'draws' && turn !== 'drawsAdds' ? [] : [
                    0x69, 0xc0, ...u32(1103515245), // imul eax, eax, a
                    0x05, ...u32(12345), //            add eax, c
                    0x89, 0xc2, 0xc1, 0xea, 0x18, //   mov edx, eax; shr edx, 24
                    0x01, 0x04, 0x95, ...u32(at('table')), // add [table+edx*4], eax
                ],
                0x83, 0x3d, ...u32(at('flag')), 0x00, // cmp dword [flag], 0
            ];
            const round = [
                0xc7, 0x05, ...u32(at('flag')), ...u32(0), // R: mov dword [flag], 0
                ...wait, 0x0f, 0x84, ...u32(-(wait.length + 6)), // je L
                0x50, 0xff, 0x15, ...u32(iat('GetACP')), 0x58, // push eax; GetACP; pop eax
                0x4f, //                               dec edi
            ];
            const waiter = [
                0x89, 0xe5, //                         mov ebp, esp
                ...turn !== 'moved' ? [] : [
                    0x6a, 0x04, 0x68, ...u32(0x3000), 0x68, ...u32(0x10000), 0x68, ...u32(OWN),
                    0xff, 0x15, ...u32(iat('VirtualAlloc')), // VirtualAlloc(OWN, 64 KB, ...)
                    0xbc, ...u32(OWN + 0x8000), //          mov esp, OWN + 0x8000
                ],
                0xbf, ...u32(rounds), 0x31, 0xc0, //   mov edi, ROUNDS; xor eax, eax
                ...round, 0x0f, 0x85, ...u32(-(round.length + 6)), // jnz R
                0x89, 0xec, 0x31, 0xc0, 0xc2, 0x04, 0x00, // mov esp, ebp; xor eax, eax; ret 4
            ];
            return [...main, ...new Array(WAITER - main.length).fill(0x90), ...waiter];
        },
    });
}

if (isMain(import.meta.url))
{
    const [out, rounds = '3', turn = 'draws'] = process.argv.slice(2);
    if (!out)
    {
        console.error('usage: node tools/fixtures/spin-program.mjs OUT.exe [ROUNDS] [still | copies | adds | drawsAdds | fills | moved]');
        process.exit(2);
    }
    writeFileSync(out, spinProgram({ rounds: Number(rounds), turn: /** @type {any} */ (turn) }));
}
