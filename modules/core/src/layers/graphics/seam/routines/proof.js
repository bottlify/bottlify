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
import { GL_BLOCK, GL_BOUND, GL_DOUBT, GL_PROOFS, GL_UNIT_WORDS } from '../block.js';

/** @typedef {import('./assemble.js').Part} Part */

/** A part of a key: an argument, by place, a word of the block, or
 * the active unit's 2D texture.
 * @typedef {number | keyof typeof GL_BLOCK | 'BUFFERS' | 'TEXTURE_2D'} KeyPart */

/** @typedef {{ arg: number, values: readonly number[] }} Values */

/**
 * `key`: what an error of the call hangs on, null where the block does not hold it, kept in
 * `places` (a power of two) from `at`. In doubt whatever the key: outside `primitive`, a
 * negative one of `signs`, `ordered`'s second below its first, a value `only` does not name; a
 * matrix saved or taken back (`stack`) with no room or none; the bound buffer's `store`.
 * @typedef {{ key: readonly KeyPart[] | null, places: number, at: number, only?: Values,
 *     primitive?: 'outside' | 'inside' | 'any', signs?: readonly number[], stack?: 1 | -1,
 *     ordered?: readonly [number, number], store?: 'given' | 'part' }} Proof
 */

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
 * The first of a key's places made free where none is: each kept there goes one on, and the last
 * is let go of. What no call asks for goes out so. With one place written over, two keys that share
 * it put each other out at every frame, once names no longer used filled the others.
 *
 * @param {number} probes @param {number} stride @param {number} words  of the key
 * @returns {Part[]}
 */
const movedOn = (probes, stride, words)=>{
    /** @type {Part[]} */
    const parts = [];
    for (let place = probes - 2; place >= 0; place--)
    {
        for (let word = 0; word <= words; word++)
        {
            const from = place * stride + word * 4;
            parts.push(
                [0x8b, 0x42, from],                              // mov eax, [edx+from]
                [0x89, 0x42, from + stride]);                    // mov [edx+from+stride], eax
        }
    }
    return parts;
};

/**
 * The code, with the block in ECX; EAX and EDX are its own. A call the block mirrors is the
 * host's between glBegin and glEnd (`out`), where the context refuses it and the mirror would
 * not; nothing else here decides whether the routine takes the call.
 *
 * @param {Proof} proof @param {number} slot  the call's
 * @param {boolean} [mirrored]
 * @returns {Part[]}
 */
export function proofCode(proof, slot, mirrored = false){
    const { key, at, places, primitive = 'outside', signs = [], ordered, only, stack,
        store } = proof;
    /** @type {Part[]} */
    const parts = [];
    if ((key || stack || store) && primitive !== 'any')
    {
        parts.push(
            [0x83, 0xb9, ...imm32(GL_BLOCK.PRIMITIVE), 0x00],    // cmp dword [ecx+PRIMITIVE], 0
            // jne out or doubt; je doubt
            primitive === 'outside'
                ? { jcc: 0x75, to: mirrored ? 'out' : 'doubt', near: true }
                : { jcc: 0x74, to: 'doubt', near: true });
    }
    for (const arg of signs)
    {
        parts.push(
            argAt([0x83], 7, arg, [0x00]),                       // cmp dword [esp+arg], 0
            { jcc: 0x7c, to: 'doubt', near: true });             // jl doubt
    }
    if (ordered)
    {
        parts.push(
            argAt([0x8b], EAX, ordered[1]),                      // mov eax, [esp+last]
            argAt([0x3b], EAX, ordered[0]),                      // cmp eax, [esp+first]
            { jcc: 0x72, to: 'doubt', near: true });             // jb doubt
    }
    if (only)
    {
        parts.push(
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
        parts.push(...storeCode(store, GL_PROOFS, slot));
    }
    if (stack)
    {
        parts.push(...stackCode(stack));
    }
    else if (key)
    {
        const stride = strideOf(key.length);
        const base = GL_PROOFS + at;
        if (key.length === 0)
        {
            parts.push([0x8d, 0x91, ...imm32(base)]);            // lea edx, [ecx+base]
        }
        else
        {
            key.forEach((part, index)=>{
                parts.push(...(index === 0 ? keyAt(part) : [
                    [0x89, 0xc2],                                // mov edx, eax
                    ...keyAt(part),
                    [0x01, 0xd0],                                // add eax, edx
                ]), [0x69, 0xc0, ...imm32(SPREAD)]);             // imul eax, eax, SPREAD
            });
            parts.push(
                [0xc1, 0xe8, 32 - Math.log2(places) - Math.log2(stride)], // shr eax, n
                [0x25, ...imm32((places - 1) * stride)],         // and eax, places * stride
                [0x8d, 0x94, 0x01, ...imm32(base)]);             // lea edx, [ecx+eax+base]
        }
        const probes = probesOf(key.length);
        for (let probe = 0; probe < probes; probe++)
        {
            const from = probe * stride;
            const next = probe + 1 < probes ? `probe${probe + 1}` : 'store';
            parts.push(
                { label: `probe${probe}` },
                [0x8b, 0x81, ...imm32(GL_DOUBT.EPOCH)],          // mov eax, [ecx+EPOCH]
                [0x39, 0x42, from],                              // cmp [edx+from], eax
                { jcc: 0x75, to: `free${probe}`, near: true },   // jne free: nothing kept
                ...key.flatMap((part, index)=>/** @type {Part[]} */ ([
                    ...keyAt(part),
                    [0x3b, 0x42, from + 4 * index + 4],          // cmp eax, [edx+from+4i+4]
                    { jcc: 0x75, to: next, near: true },         // jne next
                ])),
                { jcc: 0xeb, to: 'proved', near: true });        // jmp proved
        }
        if (probes > 1)
        {
            parts.push({ label: 'store' }, ...movedOn(probes, stride, key.length),
                { jcc: 0xeb, to: 'free0', near: true });         // jmp free0
        }
        for (let probe = probes - 1; probe > 0; probe--)
        {
            parts.push(
                { label: `free${probe}` },
                [0x83, 0xc2, stride]);                           // add edx, stride
        }
        parts.push(
            { label: 'free0' },
            ...key.flatMap((part, index)=>/** @type {Part[]} */ ([
                ...keyAt(part),
                [0x89, 0x42, 4 * index + 4],                     // mov [edx+4i+4], eax
            ])),
            // Last: the host may raise it from another thread meanwhile.
            [0x8b, 0x81, ...imm32(GL_DOUBT.EPOCH)],              // mov eax, [ecx+EPOCH]
            [0x89, 0x02]);                                       // mov [edx], eax
    }
    parts.push(
        { label: 'doubt' },
        [0x83, 0xb9, ...imm32(GL_DOUBT.CALL), 0x00],             // cmp dword [ecx+CALL], 0
        { jcc: 0x75, to: 'proved' },                             // jne proved
        [0xc7, 0x81, ...imm32(GL_DOUBT.CALL), ...imm32(slot)],   // mov dword [ecx+CALL], slot
        { label: 'proved' });
    return parts;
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
