/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The parameters of an OpenGL context's vertex and fragment programs, the environment's and each
 * program's own, as its routines last wrote them: a call that writes the four words a parameter
 * holds makes no record (`GL_REPEATS`). A program sets all of them before each draw, whichever
 * moved.
 *
 * What is kept is what a record took, by its bits, so it is what the context has once the ring is
 * played. A write by any other road is the host's, which raises the stamp after it
 * (`exports.js`); one here that may not reach the parameter it names leaves it unknown.
 */

import { COMMAND, GL_BLOCK, GL_BOUND, GL_DOUBT, GL_REPEATS } from '../block.js';
import { EAX, EDX, argAt, imm32 } from './assemble.js';

/** @typedef {import('./assemble.js').Part} Part */

/**
 * A call that writes one: its target and index are its first two arguments. `values`: the first
 * of four more, or with `pointer` the one that points at them; `own`: of the program bound, not
 * the environment; `limit`: how many there are; `at`: the table's place from the block.
 *
 * @typedef {{ values: number, pointer?: boolean, own?: boolean, limit: number, at: number }} Repeat
 */

/** GL_VERTEX_PROGRAM_ARB and GL_FRAGMENT_PROGRAM_ARB. */
const [VERTEX, FRAGMENT] = [0x8620, 0x8804];
/**
 * A place: its stamp, whose the parameter is, and its four words. Each parameter has one, and no
 * two of one owner share it, as it is counted from the owner's first: so whose it is tells it.
 */
const PLACES = 1024;
const STRIDE = 32;
const OWNER = 4;
const WORDS = 8;
export const REPEATS_BYTES = PLACES * STRIDE;
/** Whose the environment's are, and what follows a program's name to the places of the next. */
const ENVIRONMENT = -1;
const APART = 61;
const OF_FRAGMENT = 256;

/**
 * EAX = the place of the parameter, whose it is left on the stack; to `none`, nothing pushed, of
 * a target or an index there is no parameter for.
 *
 * @param {1 | 3} block  the register the block is in: ECX or EBX
 * @param {Part} target  into EDX @param {Part} index  into EAX
 * @param {Repeat} repeat @param {string} none
 * @returns {Part[]}
 */
const placeCode = (block, target, index, { own = false, limit, at }, none)=>{
    /** @param {number} word */
    const owner = word=>/** @type {number[]} */ (own
        ? [0x8b, 0x90 | block, ...imm32(word)]                   // mov edx, [block+program bound]
        : [0xba, ...imm32(ENVIRONMENT)]);                        // mov edx, -1
    return [
        index,
        [0x3d, ...imm32(limit)],                                 // cmp eax, limit
        { jcc: 0x73, to: none, near: true },                     // jae none
        target,
        [0x81, 0xfa, ...imm32(VERTEX)],                          // cmp edx, VERTEX
        { jcc: 0x74, to: `${none}Vertex` },                      // je vertex
        [0x81, 0xfa, ...imm32(FRAGMENT)],                        // cmp edx, FRAGMENT
        { jcc: 0x75, to: none, near: true },                     // jne none
        [0x05, ...imm32(OF_FRAGMENT)],                           // add eax, OF_FRAGMENT
        owner(GL_BOUND.FRAGMENT_PROGRAM),
        { jcc: 0xeb, to: `${none}Owned` },                       // jmp owned
        { label: `${none}Vertex` },
        owner(GL_BOUND.VERTEX_PROGRAM),
        { label: `${none}Owned` },
        [0x52],                                                  // push edx
        [0x6b, 0xd2, APART],                                     // imul edx, edx, APART
        [0x8d, 0x44, 0x10, APART],                               // lea eax, [eax+edx+APART]
        [0x25, ...imm32(PLACES - 1)],                            // and eax, PLACES - 1
        [0xc1, 0xe0, Math.log2(STRIDE)],                         // shl eax, log2 STRIDE
        [0x8d, 0x84, block, ...imm32(at)],                       // lea eax, [block+eax+at]
    ];
};

/** Goes to `differs` unless the place at EAX holds four arguments. @param {number} first */
const sameArguments = first=>[0, 1, 2, 3].flatMap(k=>/** @type {Part[]} */ ([
    argAt([0x8b], EDX, first + k),                               // mov edx, [esp+value k]
    [0x3b, 0x50, WORDS + 4 * k],                                 // cmp edx, [eax+WORDS+4k]
    { jcc: 0x75, to: 'differs', near: true },                    // jne differs
]));

/**
 * Run first, the block in ECX: to `same` where the parameter holds the four words given. The
 * program's memory is read before anything is written, so a pointer that faults leaves all as it
 * was. EAX and EDX are its own.
 *
 * @param {Repeat} repeat @returns {Part[]}
 */
export const repeatCode = repeat=>[
    [0x83, 0xb9, ...imm32(GL_BLOCK.PRIMITIVE), 0x00],            // cmp dword [ecx+PRIMITIVE], 0
    { jcc: 0x75, to: 'differs', near: true },                    // jne differs: an error
    ...(repeat.own ? /** @type {Part[]} */ ([
        [0x83, 0xb9, ...imm32(GL_DOUBT.SHARED), 0x00],           // cmp dword [ecx+SHARED], 0
        { jcc: 0x75, to: 'differs', near: true },                // jne differs
    ]) : []),
    ...placeCode(1, argAt([0x8b], EDX, 0), argAt([0x8b], EAX, 1), repeat, 'differs'),
    [0x5a],                                                      // pop edx
    [0x3b, 0x50, OWNER],                                         // cmp edx, [eax+OWNER]
    { jcc: 0x75, to: 'differs', near: true },                    // jne differs
    [0x8b, 0x91, ...imm32(GL_REPEATS.STAMP)],                    // mov edx, [ecx+STAMP]
    [0x85, 0xd2],                                                // test edx, edx
    { jcc: 0x74, to: 'differs', near: true },                    // je differs
    [0x3b, 0x10],                                                // cmp edx, [eax]
    { jcc: 0x75, to: 'differs', near: true },                    // jne differs
    ...(repeat.pointer ? /** @type {Part[]} */ ([
        argAt([0x8b], EDX, repeat.values),                       // mov edx, [esp+values]
        [0x85, 0xd2],                                            // test edx, edx
        { jcc: 0x74, to: 'differs', near: true },                // je differs
        [0x51],                                                  // push ecx
        ...[0, 4, 8, 12].flatMap(word=>/** @type {Part[]} */ ([
            [0x8b, 0x4a, word],                                  // mov ecx, [edx+word]
            [0x3b, 0x48, WORDS + word],                          // cmp ecx, [eax+WORDS+word]
            { jcc: 0x75, to: 'differsPushed', near: true },      // jne differsPushed
        ])),
        [0x59],                                                  // pop ecx
    ]) : sameArguments(repeat.values)),
    [0xff, 0x81, ...imm32(GL_REPEATS.LEFT)],                     // inc dword [ecx+LEFT]
    { jcc: 0xeb, to: 'same', near: true },                       // jmp same
    ...(repeat.pointer ? /** @type {Part[]} */ ([
        { label: 'differsPushed' },
        [0x59],                                                  // pop ecx
    ]) : []),
    { label: 'differs' },
];

/**
 * Run once the record has its arguments and what they point at, the block in EBX and the record
 * in EDI: keeps what the record took, not what the program's memory holds by now. Under no stamp
 * inside glBegin, where the context refuses it: what was kept there is unknown. One written while
 * another context has the program too is not looked at till that ends, which raises the stamp.
 *
 * @param {Repeat} repeat @param {number} args  the record's
 * @returns {Part[]}
 */
export const keepRepeatCode = (repeat, args)=>[
    ...placeCode(3, [0x8b, 0x57, COMMAND.ARGS],                  // mov edx, [edi+target]
        [0x8b, 0x47, COMMAND.ARGS + 4], repeat, 'unkept'),       // mov eax, [edi+index]
    [0x5a, 0x89, 0x50, OWNER],                                   // pop edx; mov [eax+OWNER], edx
    ...[0, 1, 2, 3].flatMap(k=>/** @type {Part[]} */ ([
        [0x8b, 0x57, COMMAND.ARGS + 4 * ((repeat.pointer ? args : repeat.values) + k)],
        [0x89, 0x50, WORDS + 4 * k],                             // mov [eax+WORDS+4k], edx
    ])),
    [0x31, 0xd2],                                                // xor edx, edx
    [0x39, 0x93, ...imm32(GL_BLOCK.PRIMITIVE)],                  // cmp [ebx+PRIMITIVE], edx
    { jcc: 0x75, to: 'unknown' },                                // jne unknown
    [0x8b, 0x93, ...imm32(GL_REPEATS.STAMP)],                    // mov edx, [ebx+STAMP]
    { label: 'unknown' },
    [0x89, 0x10],                                                // mov [eax], edx
    { label: 'unkept' },
];
