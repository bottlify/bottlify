/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interlocked lists of a 64-bit process, as x86-64 code: their sixteen-byte
 * header moves by one `lock cmpxchg16b`, which no host access can make. `slist.js`
 * has the same steps as handlers, the reference these are held to. The depth and
 * the sequence share a quadword, so one addition moves both; the first entry's
 * address is the other, but for its low four bits.
 */

import { assemble } from '../msvcrt/guest-code.js';

/** @typedef {import('../msvcrt/guest-code.js').Piece[]} Pieces */

/**
 * The header's address kept in R10, its two quadwords in RDX:RAX. Each routine
 * is a leaf to an unwinder, which finds the caller's registers in a fault as
 * they are: nothing is pushed, RBX waits in the home space and holds another
 * value for the exchange alone, and a header off its 16 bytes faults first.
 *
 * @type {Pieces}
 */
const LOAD = [
    [0xf6, 0xc1, 0x0f],                             // test cl, 15
    { jump: [0x74], to: 'aligned', short: true },   // jz
    [0xf0, 0x48, 0x0f, 0xc7, 0x09],                 // lock cmpxchg16b [rcx]: its fault
    'aligned',
    [0x49, 0x89, 0xca],                             // mov r10, rcx
    [0x48, 0x89, 0x5c, 0x24, 0x08],                 // mov [rsp+8], rbx
    [0x49, 0x8b, 0x02],                             // mov rax, [r10]
    [0x49, 0x8b, 0x52, 0x08],                       // mov rdx, [r10+8]
];
/**
 * RCX:R8 put there if the header is still RDX:RAX, which holds what is there
 * now where it is not: again, then. The entry that was first is the answer.
 *
 * @type {Pieces}
 */
const SWAP = [
    [0x4c, 0x89, 0xc3],                             // mov rbx, r8
    [0xf0, 0x49, 0x0f, 0xc7, 0x0a],                 // lock cmpxchg16b [r10]
    [0x48, 0x8b, 0x5c, 0x24, 0x08],                 // mov rbx, [rsp+8]
    { jump: [0x75], to: 'again', short: true },     // jnz
    [0x48, 0x89, 0xd0, 0x48, 0x83, 0xe0, 0xf0],     // mov rax, rdx; and rax, -16
    [0xc3],                                         // ret
];
/** @type {Pieces} */
const EMPTY = [
    'empty',
    [0x31, 0xc0, 0xc3],                             // xor eax, eax; ret
];

/** The chain from RDX to R8, of R9D entries, put in front. @type {Pieces} */
const PUSH = [
    [0x45, 0x0f, 0xb7, 0xc9],                       // movzx r9d, r9w
    [0x49, 0x81, 0xc1, 0x00, 0x00, 0x01, 0x00],     // add r9, 10000h: and one to the sequence
    [0x49, 0x89, 0xd3],                             // mov r11, rdx
    [0x4c, 0x89, 0x44, 0x24, 0x18],                 // mov [rsp+24], r8
    ...LOAD,
    'again',
    [0x48, 0x89, 0xd1, 0x48, 0x83, 0xe1, 0xf0],     // mov rcx, rdx; and rcx, -16
    [0x4c, 0x8b, 0x44, 0x24, 0x18],                 // mov r8, [rsp+24]
    [0x49, 0x89, 0x08],                             // mov [r8], rcx: the last's Next
    [0x4e, 0x8d, 0x04, 0x08],                       // lea r8, [rax+r9]
    [0x4c, 0x89, 0xd9],                             // mov rcx, r11
    ...SWAP,
];

/** Each export's code, by its name. */
export const SLIST_LONG = Object.freeze({
    QueryDepthSList: assemble([
        [0x0f, 0xb7, 0x01, 0xc3],                   // movzx eax, word [rcx]; ret
    ]),
    InterlockedPushEntrySList: assemble([
        [0x49, 0x89, 0xd0],                         // mov r8, rdx
        [0x41, 0xb9, 0x01, 0x00, 0x00, 0x00],       // mov r9d, 1
        ...PUSH,
    ]),
    RtlInterlockedPushListSListEx: assemble(PUSH),
    InterlockedPopEntrySList: assemble([
        'start',
        ...LOAD,
        'again',
        [0x48, 0x89, 0xd1, 0x48, 0x83, 0xe1, 0xf0], // mov rcx, rdx; and rcx, -16
        { jump: [0x74], to: 'empty', short: true }, // jz
        // Another thread may have popped the entry and let its memory go since it was read off
        // the header: the pop starts again, as Windows has it.
        { faults: 'unheard', to: 'start', args: 1 },
        [0x48, 0x8b, 0x09],                         // mov rcx, [rcx]: its Next
        { faults: null },
        // lea r8, [rax+0ffffh]: one off the depth, one to the sequence
        [0x4c, 0x8d, 0x80, 0xff, 0xff, 0x00, 0x00],
        ...SWAP,
        ...EMPTY,
    ]),
    InterlockedFlushSList: assemble([
        ...LOAD,
        'again',
        [0x48, 0x83, 0xfa, 0x10],                   // cmp rdx, 16
        { jump: [0x72], to: 'empty', short: true }, // jb: no entry
        [0x31, 0xc9],                               // xor ecx, ecx
        [0x49, 0x89, 0xc0],                         // mov r8, rax
        [0x49, 0x81, 0xe0, 0x00, 0x00, 0xff, 0xff], // and r8, not 0ffffh
        [0x49, 0x81, 0xc0, 0x00, 0x00, 0x01, 0x00], // add r8, 10000h
        ...SWAP,
        ...EMPTY,
    ]),
});
