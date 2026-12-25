/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that lives in its heap, for what a road to the guest's memory costs
 * (`tools/bench/memory-road.mjs`): it commits `heap` bytes by VirtualAlloc and goes through them
 * `passes` times, `repeats` times over each `stretch` before the next, adding a dword to a sum
 * and writing the sum back. A game's shape: it works on a few pages, then on others. In order,
 * the translator looks at a loop's addresses together; `scattered`, each dword is found by a
 * generator the sum goes into, and every access is looked at by itself. It exits with the sum's
 * low 31 bits, the same on every road, or 0xDEAD where it got no memory.
 */

import { buildExe } from './make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/** What the program exits with where VirtualAlloc gave nothing. */
export const NO_HEAP = 0xdead;

/** @typedef {{ heap: number, stretch: number, repeats: number, passes: number,
 *     scattered?: boolean }} Shape  scattered: a stretch is a power of two */

/** The instructions the loops retire. @param {Shape} shape */
export const heapInstructions = ({ heap, stretch, repeats, passes, scattered = false })=>
    passes * (heap / stretch) * repeats * (stretch / 4) * (scattered ? 8 : 4);

/** @param {Shape} shape @returns {Uint8Array} */
export function heapProgram({ heap, stretch, repeats, passes, scattered = false }){
    const bits = Math.log2(stretch / 4);
    if (stretch % 4 !== 0 || heap % stretch !== 0 || scattered && !Number.isInteger(bits))
    {
        throw new RangeError(`a heap of ${heap} bytes is no whole number of ${stretch}`);
    }
    return buildExe({
        imports: { 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'] },
        codeSize: 0x1000,
        code: ({ iat })=>{
            const exit = [0x50, 0xff, 0x15, ...u32(iat('ExitProcess'))]; // push eax; ExitProcess
            const ordered = [
                0x03, 0x44, 0x8b, 0xfc, //         L: add eax, [ebx+ecx*4-4]
                0x89, 0x44, 0x8b, 0xfc, //            mov [ebx+ecx*4-4], eax
                0x49, 0x75, 0xf5, //                  dec ecx; jnz L
            ];
            const jumping = [
                0x69, 0xc0, ...u32(1103515245), // L: imul eax, eax, a
                0x05, ...u32(12345), //               add eax, c
                0x89, 0xc2, 0xc1, 0xea, 32 - bits, // mov edx, eax; shr edx, 32 - bits
                0x03, 0x04, 0x93, //                  add eax, [ebx+edx*4]
                0x89, 0x04, 0x93, //                  mov [ebx+edx*4], eax
                0x49, 0x75, 0xe7, //                  dec ecx; jnz L
            ];
            const again = [
                0xb9, ...u32(stretch / 4), //      R: mov ecx, the stretch's dwords
                ...scattered ? jumping : ordered,
                0x4d, //                              dec ebp
            ];
            const over = [
                0xbd, ...u32(repeats), //          S: mov ebp, repeats
                ...again, 0x0f, 0x85, ...u32(-(again.length + 6)), // jnz R
                0x81, 0xc3, ...u32(stretch), //       add ebx, stretch
                0x81, 0xc6, ...u32(stretch), //       add esi, stretch
                0x81, 0xfe, ...u32(heap), //          cmp esi, heap
            ];
            const pass = [
                0x31, 0xf6, //                     P: xor esi, esi
                ...over, 0x0f, 0x82, ...u32(-(over.length + 6)), // jb S
                0x81, 0xeb, ...u32(heap), //          sub ebx, heap
                0x4f, //                              dec edi
            ];
            const none = [0xb8, ...u32(NO_HEAP), ...exit];
            return [
                0x6a, 0x04, 0x68, ...u32(0x3000), 0x68, ...u32(heap), 0x6a, 0x00,
                0xff, 0x15, ...u32(iat('VirtualAlloc')), // (0, heap, COMMIT | RESERVE, READWRITE)
                0x85, 0xc0, 0x75, none.length, ...none, //  test eax, eax; jnz over `none`
                0x89, 0xc3, 0xbf, ...u32(passes), //        mov ebx, eax; mov edi, passes
                0xb8, ...u32(1), //                         mov eax, 1
                ...pass, 0x0f, 0x85, ...u32(-(pass.length + 6)), // jnz P
                0x25, ...u32(0x7fffffff), ...exit, //       and eax, 0x7fffffff
            ];
        },
    });
}
