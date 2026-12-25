/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program of several threads shaped like a game's loading: `threads`
 * workers, each `rounds` times running 4096 turns (`turns`) of a kernel of its own (a
 * generator step and a read-modify-write into a private 4 KiB) and a call into
 * the host (GetACP, which only the host answers), while the main thread waits
 * on the first worker a millisecond at a time, as a loading screen polls, then
 * on every worker for good, and exits 0. On a process of several executors the
 * workers run elsewhere and the process waits on them: the executors' waits,
 * the answers to their calls, the choice of a thread, for a node run that
 * measures what they cost (`tools/run/allocations.mjs`).
 *
 *     node tools/fixtures/threads-program.mjs OUT.exe [ROUNDS] [THREADS]
 *
 * writes the program. Dev tooling, like `make-pe.mjs`: never imported by a package.
 */

import { writeFileSync } from 'node:fs';
import { isMain } from '../lib/common.mjs';
import { buildExe } from './make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/** Where the workers' code starts in the code section. */
const WORKER = 0x200;
/** Kernel turns between two host calls. */
const TURNS = 4096;

/**
 * @param {{ rounds?: number, threads?: number, turns?: number }} [shape]  `turns`: 4096 is a call
 *     into the host each 28 700 instructions, just past the line where a thread is kept on the
 *     process's own executor (`HOST_BOUND`): which run where is then for the load to say
 * @returns {Uint8Array}
 */
export function threadsProgram({ rounds = 1000, threads = 2, turns = TURNS } = {}){
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'GetACP',
            'ExitProcess'] },
        // The data on pages of its own: a store beside code is checked against it.
        codeSize: 0x1000,
        data: {
            handles: new Array(4 * threads).fill(0),
            own: new Array(4096 * threads).fill(0),
        },
        code: ({ iat, at, code })=>{
            /** @type {number[]} */
            const main = [];
            for (let index = 0; index < threads; index++)
            {
                main.push(0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(index), //  0, 0, index
                    0x68, ...u32(code(WORKER)), 0x6a, 0x00, 0x6a, 0x00, // worker, 0, 0
                    0xff, 0x15, ...u32(iat('CreateThread')),
                    0xa3, ...u32(at('handles') + 4 * index));
            }
            const poll = [
                0x6a, 0x01, //                                   push 1 (ms)
                0xff, 0x35, ...u32(at('handles')), //            push [handles]
                0xff, 0x15, ...u32(iat('WaitForSingleObject')),
                0x3d, ...u32(0x102), //                          cmp eax, WAIT_TIMEOUT
            ];
            main.push(...poll, 0x0f, 0x84, ...u32(-(poll.length + 6))); // je poll
            for (let index = 0; index < threads; index++)
            {
                main.push(0x6a, 0xff, 0xff, 0x35, ...u32(at('handles') + 4 * index),
                    0xff, 0x15, ...u32(iat('WaitForSingleObject')));
            }
            main.push(0x6a, 0x00, 0xff, 0x15, ...u32(iat('ExitProcess')));
            const kernel = [
                0x69, 0xc0, ...u32(1103515245), //               L: imul eax, eax, a
                0x05, ...u32(12345), //                             add eax, c
                0x89, 0xc2, 0xc1, 0xea, 0x16, //                    mov edx, eax; shr edx, 22
                0x01, 0x04, 0x96, //                                add [esi+edx*4], eax
                0x49, //                                            dec ecx
            ];
            const round = [
                0xb9, ...u32(turns), //                          R: mov ecx, turns
                ...kernel, 0x0f, 0x85, ...u32(-(kernel.length + 6)), // jnz L
                0x50, 0xff, 0x15, ...u32(iat('GetACP')), 0x58, // push eax; GetACP; pop eax
                0x4f, //                                            dec edi
            ];
            const worker = [
                0x8b, 0x44, 0x24, 0x04, //                       mov eax, [esp+4]: the index
                0x89, 0xc6, 0xc1, 0xe6, 0x0c, //                 mov esi, eax; shl esi, 12
                0x81, 0xc6, ...u32(at('own')), //                add esi, own
                0xbf, ...u32(rounds), //                         mov edi, rounds
                ...round, 0x0f, 0x85, ...u32(-(round.length + 6)), // jnz R
                0x31, 0xc0, 0xc2, 0x04, 0x00, //                 xor eax, eax; ret 4
            ];
            if (main.length > WORKER)
            {
                throw new Error(`the main thread's code takes ${main.length} bytes`);
            }
            return [...main, ...new Array(WORKER - main.length).fill(0x90), ...worker];
        },
    });
}

if (isMain(import.meta.url))
{
    const [out, rounds = '1000', threads = '2'] = process.argv.slice(2);
    if (!out)
    {
        console.error('usage: node tools/fixtures/threads-program.mjs OUT.exe [ROUNDS] [THREADS]');
        process.exit(2);
    }
    writeFileSync(out, threadsProgram({ rounds: Number(rounds), threads: Number(threads) }));
}
