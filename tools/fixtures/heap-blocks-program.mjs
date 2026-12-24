/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that keeps a ring of blocks of its heap and gives the oldest back for a new one of
 * another size, round and round, as a game that loads does: 1100 to 33,867 bytes each, past what
 * the guest's own routines hold, so both calls are the host's. It never ends.
 */

import { buildExe } from './make-pe.mjs';

const u32 = (/** @type {number} */ value)=>[0, 8, 16, 24].map(shift=>value >>> shift & 0xff);

/** Blocks the program holds, a power of two, and its calls into the host a round. */
const HELD = 1024;
export const HEAP_CALLS = 2;

/** @returns {Uint8Array} */
export const heapBlocksProgram = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['GetProcessHeap', 'HeapAlloc', 'HeapFree'] },
    codeSize: 0x1000,
    data: { heap: u32(0), size: u32(0), ring: new Array(4 * HELD).fill(0) },
    code: ({ iat, at })=>{
        const setup = [0xff, 0x15, ...u32(iat('GetProcessHeap')), 0xa3, ...u32(at('heap')),
            0x31, 0xf6, 0xbf, ...u32(11)]; //                xor esi, esi; mov edi, 11
        const round = [
            0x69, 0xff, ...u32(1103515245), //                imul edi, edi, a
            0x81, 0xc7, ...u32(12345), //                     add edi, c
            0x89, 0xf8, 0xc1, 0xe8, 0x10, //                  mov eax, edi; shr eax, 16
            0x25, ...u32(0x7fff), 0x05, ...u32(1100), //      and eax, 7fffh; add eax, 1100
            0xa3, ...u32(at('size')),
            0xff, 0x34, 0xb5, ...u32(at('ring')), //          push [ring + esi * 4]
            0x6a, 0, 0xff, 0x35, ...u32(at('heap')),
            0xff, 0x15, ...u32(iat('HeapFree')),
            0xff, 0x35, ...u32(at('size')), 0x6a, 0, 0xff, 0x35, ...u32(at('heap')),
            0xff, 0x15, ...u32(iat('HeapAlloc')),
            0x89, 0x04, 0xb5, ...u32(at('ring')), //          mov [ring + esi * 4], eax
            0x46, 0x81, 0xe6, ...u32(HELD - 1), //            inc esi; and esi, HELD - 1
        ];
        return [...setup, ...round, 0xe9, ...u32(-(round.length + 5))]; // jmp round
    },
});
