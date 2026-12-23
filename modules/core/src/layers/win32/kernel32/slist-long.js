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

/** @typedef {Parameters<typeof assemble>[0]} Pieces */

/** The header's address kept in R10, its two quadwords in RDX:RAX. */
const LOAD = [
    0x53,                                           // push rbx
    0x49, 0x89, 0xca,                               // mov r10, rcx
    0x49, 0x8b, 0x02,                               // mov rax, [r10]
    0x49, 0x8b, 0x52, 0x08,                         // mov rdx, [r10+8]
];
/**
 * RCX:RBX put there if the header is still RDX:RAX, which holds what is there
 * now where it is not: again, then. The entry that was first is the answer.
 *
 * @type {Pieces}
 */
const SWAP = [
    [0xf0, 0x49, 0x0f, 0xc7, 0x0a],                 // lock cmpxchg16b [r10]
    { jump: [0x75], to: 'again', short: true },     // jnz
    [0x48, 0x89, 0xd0, 0x48, 0x83, 0xe0, 0xf0],     // mov rax, rdx; and rax, -16
    [0x5b, 0xc3],                                   // pop rbx; ret
];
/** @type {Pieces} */
const EMPTY = [
    'empty',
    [0x31, 0xc0, 0x5b, 0xc3],                       // xor eax, eax; pop rbx; ret
];

/** The chain from RDX to R8, of R9D entries, put in front. @type {Pieces} */
const PUSH = [
    [0x45, 0x0f, 0xb7, 0xc9],                       // movzx r9d, r9w
    [0x49, 0x81, 0xc1, 0x00, 0x00, 0x01, 0x00],     // add r9, 10000h: and one to the sequence
    [0x49, 0x89, 0xd3],                             // mov r11, rdx
    LOAD,
    'again',
    [0x48, 0x89, 0xd3, 0x48, 0x83, 0xe3, 0xf0],     // mov rbx, rdx; and rbx, -16
    [0x49, 0x89, 0x18],                             // mov [r8], rbx: the last's Next
    [0x4a, 0x8d, 0x1c, 0x08],                       // lea rbx, [rax+r9]
    [0x4c, 0x89, 0xd9],                             // mov rcx, r11
    ...SWAP,
];

/** Each export's code, by its name. */
export const SLIST_LONG = Object.freeze({
    InitializeSListHead: assemble([
        [0x31, 0xc0, 0x48, 0x89, 0x01],             // xor eax, eax; mov [rcx], rax
        [0x48, 0x89, 0x41, 0x08, 0xc3],             // mov [rcx+8], rax; ret
    ]),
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
        LOAD,
        'again',
        [0x48, 0x89, 0xd1, 0x48, 0x83, 0xe1, 0xf0], // mov rcx, rdx; and rcx, -16
        { jump: [0x74], to: 'empty', short: true }, // jz
        [0x48, 0x8b, 0x09],                         // mov rcx, [rcx]: its Next
        // lea rbx, [rax+0ffffh]: one off the depth, one to the sequence
        [0x48, 0x8d, 0x98, 0xff, 0xff, 0x00, 0x00],
        ...SWAP,
        ...EMPTY,
    ]),
    InterlockedFlushSList: assemble([
        LOAD,
        'again',
        [0x48, 0x83, 0xfa, 0x10],                   // cmp rdx, 16
        { jump: [0x72], to: 'empty', short: true }, // jb: no entry
        [0x31, 0xc9],                               // xor ecx, ecx
        [0x48, 0x89, 0xc3],                         // mov rbx, rax
        [0x48, 0x81, 0xe3, 0x00, 0x00, 0xff, 0xff], // and rbx, not 0ffffh
        [0x48, 0x81, 0xc3, 0x00, 0x00, 0x01, 0x00], // add rbx, 10000h
        ...SWAP,
        ...EMPTY,
    ]),
});
