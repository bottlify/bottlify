/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interlocked lists of a 32-bit process, as i386 code: their eight-byte header moves by one
 * `lock cmpxchg8b`, wherever it lies - a stack gives it at 4 past a multiple of 8, where no
 * access of the host's is indivisible. `slist.js` has the same steps as handlers, the reference
 * these are held to; `slist-long.js` is the 64-bit form.
 */

import { assemble } from '../msvcrt/guest-code.js';

/** @typedef {import('../msvcrt/guest-code.js').Piece[]} Pieces */

/** The header's address in ESI, its first entry in EAX, its depth and sequence in EDX. @type {Pieces} */
const LOAD = [
    [0x53, 0x56],                                   // push ebx; push esi
    [0x8b, 0x74, 0x24, 0x0c],                       // mov esi, [esp+12]
    [0x8b, 0x06],                                   // mov eax, [esi]
    [0x8b, 0x56, 0x04],                             // mov edx, [esi+4]
];
/** ECX:EBX put there if the header is still EDX:EAX, which holds what is there now where not. */
const SWAP = /** @type {Pieces} */ ([
    [0xf0, 0x0f, 0xc7, 0x0e],                       // lock cmpxchg8b [esi]
    { jump: [0x75], to: 'again', short: true },     // jnz
    'done',
    [0x5e, 0x5b],                                   // pop esi; pop ebx
]);
/** One to the sequence, the depth as it is. */
const NEXT_SEQUENCE = [0x8d, 0x8a, 0x00, 0x00, 0x01, 0x00]; // lea ecx, [edx+10000h]

/** The chain from the second argument to the third, of the fourth's entries, put in front. @type {Pieces} */
const PUSH_LIST = [
    ...LOAD,
    'again',
    [0x8b, 0x5c, 0x24, 0x14],                       // mov ebx, [esp+20]: the last
    [0x89, 0x03],                                   // mov [ebx], eax: its Next
    [0x8b, 0x5c, 0x24, 0x10],                       // mov ebx, [esp+16]: the first
    NEXT_SEQUENCE,
    [0x66, 0x03, 0x4c, 0x24, 0x18],                 // add cx, [esp+24]
    ...SWAP,
    [0xc2, 0x10, 0x00],                             // ret 16
];

/** Each export's code, by its name. */
export const SLIST_I386 = Object.freeze({
    QueryDepthSList: assemble([
        [0x8b, 0x44, 0x24, 0x04],                   // mov eax, [esp+4]
        [0x0f, 0xb7, 0x40, 0x04],                   // movzx eax, word [eax+4]
        [0xc2, 0x04, 0x00],                         // ret 4
    ]),
    InterlockedPushEntrySList: assemble([
        ...LOAD,
        [0x8b, 0x5c, 0x24, 0x10],                   // mov ebx, [esp+16]
        'again',
        [0x89, 0x03],                               // mov [ebx], eax: its Next
        NEXT_SEQUENCE,
        [0x66, 0x41],                               // inc cx
        ...SWAP,
        [0xc2, 0x08, 0x00],                         // ret 8
    ]),
    RtlInterlockedPushListSListEx: assemble(PUSH_LIST),
    /** __fastcall, the header in ECX and the list in EDX: put on the stack before the other two. */
    RtlInterlockedPushListSList: assemble([
        [0x58, 0x52, 0x51, 0x50],                   // pop eax; push edx; push ecx; push eax
        ...PUSH_LIST,
    ]),
    InterlockedPopEntrySList: assemble([
        'start',
        ...LOAD,
        'again',
        [0x85, 0xc0],                               // test eax, eax
        { jump: [0x74], to: 'done', short: true },  // jz
        // Another thread may have popped the entry and let its memory go since it was read off
        // the header: the pop starts again, as Windows has it.
        { faults: 'unheard', to: 'start', args: 1 },
        [0x8b, 0x18],                               // mov ebx, [eax]: its Next
        { faults: null },
        NEXT_SEQUENCE,
        [0x66, 0x49],                               // dec cx
        ...SWAP,
        [0xc2, 0x04, 0x00],                         // ret 4
    ]),
    InterlockedFlushSList: assemble([
        ...LOAD,
        'again',
        [0x85, 0xc0],                               // test eax, eax
        { jump: [0x74], to: 'done', short: true },  // jz
        [0x31, 0xdb],                               // xor ebx, ebx
        NEXT_SEQUENCE,
        [0x81, 0xe1, 0x00, 0x00, 0xff, 0xff],       // and ecx, ffff0000h
        ...SWAP,
        [0xc2, 0x04, 0x00],                         // ret 4
    ]),
});
