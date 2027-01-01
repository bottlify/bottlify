/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an OpenGL call's routine says of the error the call may raise (`opengl/proofs.js`): it
 * looks its arguments up in the context's block among those seen before, and where they are
 * not there keeps them and marks the block doubtful (`GL_DOUBT.CALL`).
 */

import { EAX, argAt, imm32 } from './assemble.js';
import { GL } from '../../opengl/constants.js';
import { STACK_LIMITS } from '../../opengl/matrix.js';
import { GL_BLOCK, GL_BOUND, GL_DOUBT, GL_PROOFS, GL_REPEATS, GL_UNIT_WORDS } from '../block.js';

/** @typedef {import('./assemble.js').Part} Part */
/** @typedef {import('./assemble.js').Roads} Roads */

/** A part of a key: an argument, by place, a word of the block, or
 * the active unit's 2D texture.
 * @typedef {number | keyof typeof GL_BLOCK | 'BUFFERS' | 'TEXTURE_2D'} KeyPart */

/** @typedef {{ arg: number, values: readonly number[] }} Values */

/**
 * `key`: what an error of the call hangs on, null where the block does not hold it, kept in
 * `places` (a power of two) from `at`, chosen by its first `spread` words. In doubt whatever it
 * is: outside `primitive`, a negative one of `signs`, `ordered`'s second below its first, a value
 * `only` does not name; none of `positive`; a matrix `stack` with no room; a `lock` of arrays
 * locked, or an unlock of others; the bound buffer's `store`.
 */
/** @typedef {{ key: readonly KeyPart[] | null, places: number, at: number, spread?: number,
 *     only?: Values, primitive?: 'outside' | 'inside' | 'any', signs?: readonly number[],
 *     stack?: 1 | -1, lock?: 1 | -1, positive?: readonly number[],
 *     ordered?: readonly [number, number], store?: 'given' | 'part',
 *     binds?: boolean }} Proof  `binds`: a program */

/** @type {readonly number[]} */
const NO_ARGS = [];

/** How many places in a row a key may lie in, from its own: keys that share one keep both. */
const PROBES = 4;

/** The golden ratio of 2^32: names given in a row land in places of their own. */
const SPREAD = 0x9e3779b1;

/**
 * A part of a key into EAX: an argument, or a word of the block.
 *
 * @param {KeyPart} part
 * @returns {Part[]}
 */
const keyAt = part=>(typeof part === 'number' ? [argAt([0x8b], EAX, part)] // mov eax, [esp+arg]
    : part === 'TEXTURE_2D' ? [
        [0x8b, 0x81, ...imm32(GL_BOUND.ACTIVE_UNIT)],            // mov eax, [ecx+ACTIVE_UNIT]
        [0xc1, 0xe0, Math.log2(GL_UNIT_WORDS * 4)],              // shl eax, log2 of a unit's bytes
        [0x8b, 0x84, 0x01, ...imm32(GL_BOUND.TEXTURES)],         // mov eax, [ecx+eax+TEXTURES]
    ] : [[0x8b, 0x81, ...imm32(part === 'BUFFERS' ? GL_DOUBT.BUFFERS : GL_BLOCK[part])]]);

/**
 * The depth of the selected matrix stack raised or lowered; in doubt where the stack is full or
 * holds none, and of another mode.
 *
 * @param {1 | -1} by @returns {Part[]}
 */
const stackCode = by=>[
    [0x8b, 0x81, ...imm32(GL_BOUND.MATRIX_MODE)],                // mov eax, [ecx+MATRIX_MODE]
    ...[[GL.MODELVIEW, GL_BOUND.MODELVIEW_DEPTH, STACK_LIMITS.modelview],
        [GL.PROJECTION, GL_BOUND.PROJECTION_DEPTH, STACK_LIMITS.projection],
        [GL.TEXTURE, GL_BOUND.TEXTURE_DEPTHS, STACK_LIMITS.texture],
    ].flatMap(([mode, depth, limit])=>/** @type {Part[]} */ ([
        [0x3d, ...imm32(mode)],                                  // cmp eax, mode
        { jcc: 0x75, to: `mode${mode}`, near: true },            // jne next
        ...mode === GL.TEXTURE ? [
            [0x8b, 0x91, ...imm32(GL_BOUND.ACTIVE_UNIT)],        // mov edx, [ecx+ACTIVE_UNIT]
            [0x8d, 0x94, 0x91, ...imm32(depth)],                 // lea edx, [ecx+edx*4+depth]
        ] : [[0x8d, 0x91, ...imm32(depth)]],                     // lea edx, [ecx+depth]
        ...by === 1 ? [
            [0x83, 0x3a, limit - 1],                             // cmp dword [edx], limit - 1
            { jcc: 0x73, to: 'doubt', near: true },              // jae doubt
            [0xff, 0x02],                                        // inc dword [edx]
        ] : [
            [0x83, 0x3a, 0x00],                                  // cmp dword [edx], 0
            { jcc: 0x74, to: 'doubt', near: true },              // je doubt
            [0xff, 0x0a],                                        // dec dword [edx]
        ],
        { jcc: 0xeb, to: 'proved', near: true },                 // jmp proved
        { label: `mode${mode}` },
    ])),
];

/**
 * The arrays locked or unlocked; in doubt where they are already, which is left as it is.
 *
 * @param {1 | -1} by @returns {Part[]}
 */
// cold: a routine is assembled once.
const lockCode = by=>[
    // cold: a routine is assembled once.
    [0x83, 0xb9, ...imm32(GL_BOUND.LOCKED), 0x00],               // cmp dword [ecx+LOCKED], 0
    { jcc: by === 1 ? 0x75 : 0x74, to: 'doubt', near: true },    // jne doubt; je doubt
    // mov dword [ecx+LOCKED], 1 or 0. cold: a routine is assembled once.
    [0xc7, 0x81, ...imm32(GL_BOUND.LOCKED), ...imm32(by === 1 ? 1 : 0)],
    { jcc: 0xeb, to: 'proved', near: true },                     // jmp proved
];

/**
 * The buffers whose store a call was no error of, by name, each at its own place: the epoch it
 * was kept under, the name, and how many bytes the store has at the least. A place for so many.
 */
const STORES = 512;
export const STORE_BYTES = STORES * 16;

/**
 * A store the host gave, kept as its routine keeps one: a call too large for a ring is the
 * host's, and may come to it by no routine.
 *
 * @param {import('../../../../system/port.js').Port} guest @param {number} block
 * @param {number} epoch @param {number} name  the buffer's @param {number} size
 */
export const keepStore = (guest, block, epoch, name, size)=>guest.set32s(
    block + GL_PROOFS + (name & STORES - 1) * 16, [epoch, name, size]);

/**
 * What an error of a call that writes a buffer's store hangs on: whether the buffer bound was
 * written with none since the host last changed it, and whether a part ends within what its
 * store is known to hold. In doubt otherwise, and kept either way: a part that was no error
 * says how much there is. A context that shares the buffers may give one less room in a ring
 * of its own: nothing is known then.
 *
 * @param {'given' | 'part'} store @param {number} base  the table's place from the block
 * @param {number} slot  the call's @returns {Part[]}
 */
const storeCode = (store, base, slot)=>[
    [0x83, 0xb9, ...imm32(GL_DOUBT.SHARED), 0x00],               // cmp dword [ecx+SHARED], 0
    { jcc: 0x75, to: 'unsure', near: true },                     // jne unsure
    argAt([0x8b], EAX, 0),                                       // mov eax, [esp+target]
    // ARRAY_BUFFER and ELEMENT_ARRAY_BUFFER are neighbours, as their words are.
    [0x83, 0xe0, 0x01],                                          // and eax, 1
    [0x8b, 0x84, 0x81, ...imm32(GL_BLOCK.ARRAY_BUFFER)],         // mov eax, [ecx+eax*4+disp]
    [0x89, 0xc2],                                                // mov edx, eax
    [0x81, 0xe2, ...imm32(STORES - 1)],                          // and edx, stores - 1
    [0xc1, 0xe2, 0x04],                                          // shl edx, 4
    [0x8d, 0x94, 0x11, ...imm32(base)],                          // lea edx, [ecx+edx+base]
    [0x3b, 0x42, 0x04],                                          // cmp eax, [edx+4]
    { jcc: 0x75, to: 'other', near: true },                      // jne other
    [0x8b, 0x81, ...imm32(GL_DOUBT.EPOCH)],                      // mov eax, [ecx+EPOCH]
    [0x3b, 0x02],                                                // cmp eax, [edx]
    { jcc: 0x75, to: 'old', near: true },                        // jne old
    ...(store === 'given' ? /** @type {Part[]} */ ([
        argAt([0x8b], EAX, 1),                                   // mov eax, [esp+size]
        [0x89, 0x42, 0x08],                                      // mov [edx+8], eax
        { jcc: 0xeb, to: 'stored', near: true }]) : /** @type {Part[]} */ ([ // jmp stored
        argAt([0x8b], EAX, 1),                                   // mov eax, [esp+offset]
        argAt([0x03], EAX, 2),                                   // add eax, [esp+size]
        [0x3b, 0x42, 0x08],                                      // cmp eax, [edx+8]
        { jcc: 0x76, to: 'stored', near: true },                 // jbe stored
        [0x89, 0x42, 0x08],                                      // mov [edx+8], eax
        { jcc: 0xeb, to: 'unsure', near: true }])),              // jmp unsure
    { label: 'other' },
    [0x89, 0x42, 0x04],                                          // mov [edx+4], eax
    { label: 'old' },
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+size or offset]
    ...(store === 'given' ? [] : [argAt([0x03], EAX, 2)]),       // add eax, [esp+size]
    [0x89, 0x42, 0x08],                                          // mov [edx+8], eax
    [0x8b, 0x81, ...imm32(GL_DOUBT.EPOCH)],                      // mov eax, [ecx+EPOCH]
    [0x89, 0x02],                                                // mov [edx], eax
    { label: 'unsure' },
    // In doubt, and its arguments looked up all the same: they are kept with it.
    [0x83, 0xb9, ...imm32(GL_DOUBT.CALL), 0x00],                 // cmp dword [ecx+CALL], 0
    { jcc: 0x75, to: 'stored' },                                 // jne stored
    [0xc7, 0x81, ...imm32(GL_DOUBT.CALL), ...imm32(slot)],       // mov dword [ecx+CALL], slot
    { label: 'stored' },
];


/**
 * The code, with the block in ECX; EAX and EDX are its own. A call the block mirrors is the
 * host's between glBegin and glEnd (`out`), where the context refuses it and the mirror would
 * not; nothing else here decides whether the routine takes the call.
 *
 * @param {Proof} proof @param {number} slot  the call's
 * @param {boolean} [mirrored]
 * @returns {Roads}
 */
export function proofCode(proof, slot, mirrored = false){
    const { key, primitive = 'outside', signs = NO_ARGS, positive = NO_ARGS, ordered, only, stack,
        lock,
        store, binds = false } = proof;
    /** @type {Part[]} */
    const hot = [];
    if ((key || stack || lock || store) && primitive !== 'any')
    {
        hot.push(
            [0x83, 0xb9, ...imm32(GL_BLOCK.PRIMITIVE), 0x00],    // cmp dword [ecx+PRIMITIVE], 0
            // jne out or doubt; je doubt
            primitive === 'outside'
                ? { jcc: 0x75, to: mirrored ? 'out' : 'doubt', near: true }
                : { jcc: 0x74, to: 'doubt', near: true });
    }
    for (const arg of signs)
    {
        hot.push(
            argAt([0x83], 7, arg, [0x00]),                       // cmp dword [esp+arg], 0
            { jcc: 0x7c, to: 'doubt', near: true });             // jl doubt
    }
    for (const arg of positive)
    {
        hot.push(
            argAt([0x83], 7, arg, [0x00]),                       // cmp dword [esp+arg], 0
            { jcc: 0x7e, to: 'doubt', near: true });             // jle doubt
    }
    if (ordered)
    {
        hot.push(
            argAt([0x8b], EAX, ordered[1]),                      // mov eax, [esp+last]
            argAt([0x3b], EAX, ordered[0]),                      // cmp eax, [esp+first]
            { jcc: 0x72, to: 'doubt', near: true });             // jb doubt
    }
    if (only)
    {
        hot.push(
            argAt([0x8b], EAX, only.arg),                        // mov eax, [esp+arg]
            ...only.values.flatMap(value=>/** @type {Part[]} */ ([
                [0x3d, ...imm32(value)],                         // cmp eax, value
                { jcc: 0x74, to: 'known' },                      // je known
            ])),
            { jcc: 0xeb, to: 'doubt', near: true },              // jmp doubt
            { label: 'known' });
    }
    if (store)
    {
        hot.push(...storeCode(store, GL_PROOFS, slot));
    }
    /** @type {Part[]} */
    const cold = [];
    if (stack)
    {
        hot.push(...stackCode(stack), { jcc: 0xeb, to: 'doubt', near: true }); // jmp doubt
    }
    else if (lock)
    {
        hot.push(...lockCode(lock));
    }
    else if (key)
    {
        const looked = lookUp(proof, key);
        hot.push(...looked.hot);
        cold.push(...looked.cold);
    }
    /** @type {Part[]} */
    const doubt = [
        { label: 'doubt' },
        // Refused, it leaves the block naming a program not bound (`GL_REPEATS`).
        // mov dword [ecx+STAMP], NONE
        ...(binds ? [[0xc7, 0x81, ...imm32(GL_REPEATS.STAMP), ...imm32(GL_REPEATS.NONE)]]
            : []),
        [0x83, 0xb9, ...imm32(GL_DOUBT.CALL), 0x00],             // cmp dword [ecx+CALL], 0
        { jcc: 0x75, to: 'proved', near: true },                 // jne proved
        [0xc7, 0x81, ...imm32(GL_DOUBT.CALL), ...imm32(slot)],   // mov dword [ecx+CALL], slot
    ];
    if (hot.length === 0)
    {
        // Always in doubt.
        return { hot: [...doubt, { label: 'proved' }], cold };
    }
    hot.push({ label: 'proved' });
    cold.push(...doubt, { jcc: 0xeb, to: 'proved', near: true }); // jmp proved
    return { hot, cold };
}

/**
 * A key looked for in its places: on through the hot road where the first of them has it. EDX is
 * the first one's address there, but of a key of no words.
 *
 * @param {Proof} proof @param {readonly KeyPart[]} key @returns {Roads}
 */
function lookUp({ at, places, spread }, key){
    const stride = strideOf(key.length);
    const base = GL_PROOFS + at;
    /** @param {number} from @param {number} probe @param {string} next @returns {Part[]} */
    const compared = (from, probe, next)=>[
        [0x8b, 0x81, ...imm32(GL_DOUBT.EPOCH)],                  // mov eax, [ecx+EPOCH]
        [0x39, 0x42, from],                                      // cmp [edx+from], eax
        { jcc: 0x75, to: `free${probe}`, near: true },           // jne free: nothing kept
        ...key.flatMap((part, index)=>/** @type {Part[]} */ ([
            ...keyAt(part),
            [0x3b, 0x42, from + 4 * index + 4],                  // cmp eax, [edx+from+4i+4]
            { jcc: 0x75, to: next, near: true },                 // jne next
        ])),
    ];
    if (key.length === 0)
    {
        return { hot: [
            [0x8b, 0x81, ...imm32(GL_DOUBT.EPOCH)],              // mov eax, [ecx+EPOCH]
            [0x39, 0x81, ...imm32(base)],                        // cmp [ecx+base], eax
            { jcc: 0x75, to: 'free0', near: true },              // jne free
        ], cold: [
            { label: 'free0' },
            [0x89, 0x81, ...imm32(base)],                        // mov [ecx+base], eax
        ] };
    }
    /** @type {Part[]} */
    const hot = [];
    key.slice(0, spread ?? key.length).forEach((part, index)=>{
        hot.push(...(index === 0 ? keyAt(part) : [
            [0x89, 0xc2],                                        // mov edx, eax
            ...keyAt(part),
            [0x01, 0xd0],                                        // add eax, edx
        ]), [0x69, 0xc0, ...imm32(SPREAD)]);                     // imul eax, eax, SPREAD
    });
    const probes = probesOf(key.length);
    hot.push(
        [0xc1, 0xe8, 32 - Math.log2(places) - Math.log2(stride)], // shr eax, n
        [0x25, ...imm32((places - 1) * stride)],                 // and eax, places * stride
        [0x8d, 0x94, 0x01, ...imm32(base)],                      // lea edx, [ecx+eax+base]
        ...compared(0, 0, probes > 1 ? 'probe1' : 'store'));
    /** @type {Part[]} */
    const cold = [];
    for (let probe = 1; probe < probes; probe++)
    {
        cold.push(
            { label: `probe${probe}` },
            ...compared(probe * stride, probe, probe + 1 < probes ? `probe${probe + 1}` : 'store'),
            { jcc: 0xeb, to: 'proved', near: true });            // jmp proved
    }
    // None free: the first is written over and the others are let go of, or names no longer
    // used would hold them for good and those in use put each other out of the first.
    cold.push({ label: 'store' });
    for (let probe = 1; probe < probes; probe++)
    {
        cold.push([0xc7, 0x42, probe * stride, ...imm32(0)]);    // mov dword [edx+place], 0
    }
    cold.push({ jcc: 0xeb, to: 'free0', near: true });           // jmp free0
    for (let probe = probes - 1; probe > 0; probe--)
    {
        cold.push(
            { label: `free${probe}` },
            [0x83, 0xc2, stride]);                               // add edx, stride
    }
    cold.push(
        { label: 'free0' },
        ...key.flatMap((part, index)=>/** @type {Part[]} */ ([
            ...keyAt(part),
            [0x89, 0x42, 4 * index + 4],                         // mov [edx+4i+4], eax
        ])),
        // Last: the host may raise it from another thread meanwhile.
        [0x8b, 0x81, ...imm32(GL_DOUBT.EPOCH)],                  // mov eax, [ecx+EPOCH]
        [0x89, 0x02]);                                           // mov [edx], eax
    return { hot, cold };
}

/**
 * The bytes a call's places take, with those past the last that its probes reach.
 *
 * @param {number} words  of the key @param {number} places
 */
export const proofBytes = (words, places)=>(places + probesOf(words) - 1) * strideOf(words);

/** A key of no words has one place; one of many reaches as far as a byte's displacement. */
const probesOf = (/** @type {number} */ words)=>(words === 0 ? 1
    : Math.min(PROBES, Math.floor(128 / strideOf(words))));

/** The bytes of a place: the epoch it was kept under, then the key. @param {number} words */
const strideOf = words=>4 << Math.ceil(Math.log2(words + 1));
