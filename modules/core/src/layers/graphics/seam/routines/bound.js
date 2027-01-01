/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a device of Direct3D 8 and 9 has bound, in the guest: what the setters' command routines
 * keep of it in the device's block (`SHADOW.BOUND`) and the getters that hand it out. Each was a
 * crossing that played the ring first, and a program that asks what is bound before it changes it
 * asked for sixteen stages and sixteen streams a pass. The host writes the same words after an
 * entry of its own that bound anything (`ringState`).
 *
 * cold: a routine is assembled once, as the method tables are made.
 */

import {
    EAX, EBX, ECX, EDX, ESI, I386, argAt, blockAt, getterPrologue, imm32, letHeldGo, prologue,
    restoreOf, routine, saveOf, takeHeld,
} from './assemble.js';
import { BOUND, D3DDMAPSAMPLER, FLAG_SLOW_PATH, FLAG_STALE, SHADOW, TEXTURE } from '../block.js';

/** @typedef {import('./assemble.js').Part} Part */

/** `mov byte [ecx+BOUND_VALID+place], valid`. @param {number} place @param {0 | 1} valid */
const boundValid = (place, valid)=>[0xc6, 0x81, ...imm32(SHADOW.BOUND_VALID + place), valid];
/**
 * The pointer in argument `index` into `place` of what is bound (`SHADOW.BOUND`), for its getter.
 *
 * @param {number} place @param {number} index @returns {Part[]}
 */
const boundPointer = (place, index)=>[
    argAt([0x8b], EAX, index),                                   // mov eax, [esp+at]
    [0x89, 0x81, ...imm32(SHADOW.BOUND + 4 * place)],            // mov [ecx+disp], eax
    boundValid(place, 1),
];
/** The same into the place in EAX. @param {number} index @returns {Part[]} */
const boundPointerAt = index=>[
    argAt([0x8b], EDX, index),                                   // mov edx, [esp+at]
    [0x89, 0x94, 0x81, ...imm32(SHADOW.BOUND)],                  // mov [ecx+eax*4+disp], edx
    [0xc6, 0x84, 0x01, ...imm32(SHADOW.BOUND_VALID), 0x01],      // mov byte [ecx+eax+disp], 1
];
/**
 * The texture bound at the place in EAX said to be let go of at this play of the ring
 * (`SHADOW.PLAYS`), before another takes the place: a draw in the ring may sample it. One the
 * block does not name has no pointer of the program's, which cannot lock it then.
 */
const textureLetGo = Object.freeze(/** @type {Part[]} */ ([
    [0x8b, 0x94, 0x81, ...imm32(SHADOW.BOUND)],                  // mov edx, [ecx+eax*4+disp]
    [0x85, 0xd2],                                                // test edx, edx
    { jcc: 0x74, to: 'letGo' },                                  // jz letGo
    blockAt(EDX, EDX),                                           // mov edx, [edx+4]
    [0x85, 0xd2],                                                // test edx, edx
    { jcc: 0x74, to: 'letGo' },                                  // jz letGo
    saveOf([EBX]),                                               // push ebx
    [0x8b, 0x99, ...imm32(SHADOW.PLAYS)],                        // mov ebx, [ecx+disp]
    [0x89, 0x5a, TEXTURE.UNBOUND_AT],                            // mov [edx+92], ebx
    restoreOf([EBX]),                                            // pop ebx
    { label: 'letGo' },
]));
/** A word of the block zeroed. @param {number} at */
const zeroed = at=>[0xc7, 0x81, ...imm32(at), ...imm32(0)];

/**
 * SetStreamSource's, with where its offset and its stride are among the arguments: unbinding
 * leaves both as they were.
 *
 * @param {number | null} offset @param {number} stride @returns {readonly Part[]}
 */
const boundStream = (offset, stride)=>Object.freeze([
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+8]
    [0x83, 0xf8, BOUND.STREAM_COUNT],                            // cmp eax, 16
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    [0x83, 0xc0, BOUND.STREAMS],                                 // add eax, STREAMS
    ...boundPointerAt(2),
    [0x85, 0xd2],                                                // test edx, edx
    { jcc: 0x74, to: 'streamKept' },                             // jz streamKept
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+8]
    ...(offset === null ? [] : [
        argAt([0x8b], EDX, offset),                              // mov edx, [esp+at]
        [0x89, 0x94, 0xc1, ...imm32(SHADOW.STREAM_PLACES)],      // mov [ecx+eax*8+disp], edx
    ]),
    argAt([0x8b], EDX, stride),                                  // mov edx, [esp+at]
    [0x89, 0x94, 0xc1, ...imm32(SHADOW.STREAM_PLACES + 4)],      // mov [ecx+eax*8+disp], edx
    { label: 'streamKept' },
]);
/** A draw from the program's memory leaves stream zero with nothing, its offset and stride too. */
const boundStreamGone = Object.freeze([
    zeroed(SHADOW.BOUND + 4 * BOUND.STREAMS),
    zeroed(SHADOW.STREAM_PLACES),
    zeroed(SHADOW.STREAM_PLACES + 4),
    boundValid(BOUND.STREAMS, 1),
]);

/**
 * What the setters of what is bound keep for its getters: the pointer the program gave, which
 * is the one it holds the object by.
 */
export const BOUND_MIRRORS = Object.freeze({
    SetTexture9: Object.freeze([
        argAt([0x8b], EAX, 1),                                   // mov eax, [esp+8]
        [0x3d, ...imm32(BOUND.STAGE_COUNT)],                     // cmp eax, 16
        { jcc: 0x72, to: 'staged' },                             // jb staged
        [0x2d, ...imm32(D3DDMAPSAMPLER - BOUND.SAMPLERS)],       // sub eax, 240
        { label: 'staged' },
        ...textureLetGo,
        ...boundPointerAt(2),
    ]),
    SetTexture8: Object.freeze([
        argAt([0x8b], EAX, 1),                                   // mov eax, [esp+8]
        ...textureLetGo,
        ...boundPointerAt(2),
    ]),
    SetStreamSource9: boundStream(3, 4),
    SetStreamSource8: boundStream(null, 3),
    SetIndices9: Object.freeze(boundPointer(BOUND.INDICES, 1)),
    SetIndices8: Object.freeze([
        ...boundPointer(BOUND.INDICES, 1),
        argAt([0x8b], EAX, 2),                                   // mov eax, [esp+12]
        [0x89, 0x81, ...imm32(SHADOW.BASE_VERTEX)],              // mov [ecx+disp], eax
    ]),
    SetVertexShader: Object.freeze(boundPointer(BOUND.VERTEX_SHADER, 1)),
    SetPixelShader: Object.freeze(boundPointer(BOUND.PIXEL_SHADER, 1)),
    /** The format it was made of, if any, is the host's to say. */
    SetVertexDeclaration: Object.freeze([
        ...boundPointer(BOUND.DECLARATION, 1),
        boundValid(BOUND.FORMAT, 0),
    ]),
    /** The declaration is one the device makes; no format changes nothing. */
    SetFVF: Object.freeze([
        argAt([0x8b], EAX, 1),                                   // mov eax, [esp+8]
        [0x85, 0xc0],                                            // test eax, eax
        { jcc: 0x74, to: 'formatKept' },                         // jz formatKept
        [0x89, 0x81, ...imm32(SHADOW.VERTEX_FORMAT)],            // mov [ecx+disp], eax
        boundValid(BOUND.FORMAT, 1),
        boundValid(BOUND.DECLARATION, 0),
        { label: 'formatKept' },
    ]),
    DrawPrimitiveUP: boundStreamGone,
    DrawIndexedPrimitiveUP: Object.freeze([
        ...boundStreamGone,
        zeroed(SHADOW.BOUND + 4 * BOUND.INDICES),
        zeroed(SHADOW.BASE_VERTEX),
        boundValid(BOUND.INDICES, 1),
    ]),
});

/**
 * What a getter names an object by - its place in `SHADOW.BOUND`, or what the first argument
 * counts -, its arguments with `this`, the one its pointer goes through and those of the words
 * beside it, each of which may be none.
 *
 * @typedef {{ place: number | 'stage9' | 'stage8' | 'stream', args: number, out: number,
 *     beside?: { arg: number, word: 'offset' | 'stride' | 'base' }[] }} BoundGetter
 */
/** @type {Readonly<Record<string, BoundGetter>>} */
export const BOUND_GETTERS_9 = Object.freeze({
    GetTexture: { place: 'stage9', args: 3, out: 2 },
    GetStreamSource: { place: 'stream', args: 5, out: 2,
        beside: [{ arg: 3, word: 'offset' }, { arg: 4, word: 'stride' }] },
    GetIndices: { place: BOUND.INDICES, args: 2, out: 1 },
    GetVertexDeclaration: { place: BOUND.DECLARATION, args: 2, out: 1 },
    GetVertexShader: { place: BOUND.VERTEX_SHADER, args: 2, out: 1 },
    GetPixelShader: { place: BOUND.PIXEL_SHADER, args: 2, out: 1 },
});
/** @type {Readonly<Record<string, BoundGetter>>} */
export const BOUND_GETTERS_8 = Object.freeze({
    GetTexture: { place: 'stage8', args: 3, out: 2 },
    GetStreamSource: { place: 'stream', args: 4, out: 2, beside: [{ arg: 3, word: 'stride' }] },
    GetIndices: { place: BOUND.INDICES, args: 3, out: 1, beside: [{ arg: 2, word: 'base' }] },
});

/** @type {NonNullable<BoundGetter['beside']>} */
const NO_WORDS = [];

/** The place a getter's first argument names into EAX; one there is none of goes to `held`. */
const PLACED = Object.freeze({
    stage9: [
        [0x3d, ...imm32(BOUND.STAGE_COUNT)],                     // cmp eax, 16
        { jcc: 0x72, to: 'placed' },                             // jb placed
        [0x2d, ...imm32(D3DDMAPSAMPLER)],                        // sub eax, 256
        [0x3d, ...imm32(BOUND.SAMPLER_COUNT)],                   // cmp eax, 5
        { jcc: 0x73, to: 'held', near: true },                   // jae held
        [0x83, 0xc0, BOUND.SAMPLERS],                            // add eax, SAMPLERS
    ],
    stage8: [
        [0x3d, ...imm32(SHADOW.STAGE_COUNT)],                    // cmp eax, 8
        { jcc: 0x73, to: 'held', near: true },                   // jae held
    ],
    stream: [
        [0x3d, ...imm32(BOUND.STREAM_COUNT)],                    // cmp eax, 16
        { jcc: 0x73, to: 'held', near: true },                   // jae held
        [0x83, 0xc0, BOUND.STREAMS],                             // add eax, STREAMS
    ],
});

/**
 * A getter of what is bound as guest code: the pointer the program holds the object by, with a
 * reference taken on it, or null. An object with no reference left but the device's is the host's
 * to hand out, and so is a word not known to be the device's. The device's lock is held until the
 * reference is taken, so no other thread unbinds the object in between.
 *
 * @param {number} at @param {number} trap @param {BoundGetter} getter
 * @param {import('./assemble.js').Width} [width]
 * @returns {Uint8Array}
 */
export function boundGetterCode(at, trap, { place, args, out, beside = NO_WORDS }, width = I386){
    const words = beside.map(({ word })=>word);
    return routine(at, trap, [
        ...prologue('early', FLAG_SLOW_PATH | FLAG_STALE, width),
        { jcc: 0xeb, to: 'body' },                               // jmp body
        { label: 'early' },
        { jcc: 0xeb, to: 'slow', near: true },                   // jmp slow
        { label: 'body' },
        width.pointer(EDX, out),                                 // mov edx, [esp+out]
        width.testPointer(EDX),                                  // test edx, edx
        { jcc: 0x74, to: 'slow', near: true },                   // jz slow
        ...takeHeld(ECX, 'slow'),
        ...(typeof place === 'number' ? [[0xb8, ...imm32(place)]] // mov eax, place
            : [width.arg(EAX, 1), ...PLACED[place]]),            // mov eax, [esp+8]
        { label: 'placed' },
        [0x80, 0xbc, 0x01, ...imm32(SHADOW.BOUND_VALID), 0x00],  // cmp byte [ecx+eax+disp], 0
        { jcc: 0x74, to: 'held', near: true },                   // je held
        width.save([EBX, ESI]),                                  // push ebx; push esi
        [0x8b, 0x94, 0x81, ...imm32(SHADOW.BOUND)],              // mov edx, [ecx+eax*4+disp]
        [0x85, 0xd2],                                            // test edx, edx
        { jcc: 0x74, to: 'took' },                               // jz took
        [0x8b, 0x40 | EBX << 3 | EDX, 2 * width.word],           // mov ebx, [edx+8]
        [0x85, 0xdb],                                            // test ebx, ebx
        { jcc: 0x74, to: 'busy', near: true },                   // jz busy
        { label: 'retry' },
        [0x8b, 0x03],                                            // mov eax, [ebx]
        [0x85, 0xc0],                                            // test eax, eax
        { jcc: 0x74, to: 'busy', near: true },                   // jz busy
        [0x8d, 0x70, 0x01],                                      // lea esi, [eax+1]
        [0xf0, 0x0f, 0xb1, 0x33],                                // lock cmpxchg [ebx], esi
        { jcc: 0x75, to: 'retry' },                              // jne retry
        { label: 'took' },
        ...(place === 'stream' ? [
            width.arg(EAX, 1, 2),                                // mov eax, [esp+16]
            [0x8b, 0x9c, 0xc1, ...imm32(SHADOW.STREAM_PLACES)],  // mov ebx, [ecx+eax*8+disp]
            [0x8b, 0xb4, 0xc1, ...imm32(SHADOW.STREAM_PLACES + 4)], // mov esi, [ecx+eax*8+disp]
        ] : []),
        ...(words.includes('base') ? [
            [0x8b, 0x99, ...imm32(SHADOW.BASE_VERTEX)],          // mov ebx, [ecx+disp]
        ] : []),
        letHeldGo(ECX),                                          // lock and [ecx+HELD], 0
        width.pointer(ECX, out, 2),                              // mov ecx, [esp+out]
        width.storePointer(ECX, EDX, 0),                         // mov [ecx], edx
        ...beside.flatMap(({ arg, word })=>[
            width.pointer(ECX, arg, 2),                          // mov ecx, [esp+arg]
            width.testPointer(ECX),                              // test ecx, ecx
            { jcc: 0x74, to: `no ${word}` },                     // jz no
            [0x89, (word === 'stride' ? ESI : EBX) << 3 | ECX],  // mov [ecx], ebx or esi
            { label: `no ${word}` },
        ]),
        width.restore([ESI, EBX]),                               // pop esi; pop ebx
        [0x31, 0xc0],                                            // xor eax, eax
        width.ret(args),                                         // ret n
        { label: 'busy' },
        width.restore([ESI, EBX]),                               // pop esi; pop ebx
        { label: 'held' },
        letHeldGo(ECX),                                          // lock and [ecx+HELD], 0
    ], {}, width);
}

/**
 * HRESULT GetFVF(this, DWORD *fvf), as guest code, out of the device's block once the host or
 * SetFVF's routine has said it is the device's (`SHADOW.VERTEX_FORMAT`).
 *
 * @param {number} at @param {number} trap @param {import('./assemble.js').Width} [width]
 * @returns {Uint8Array}
 */
export function getFormatCode(at, trap, width = I386){
    return routine(at, trap, [
        ...getterPrologue(width),
        [0x80, 0xb9, ...imm32(SHADOW.BOUND_VALID + BOUND.FORMAT), 0x00], // cmp byte [ecx+disp], 0
        { jcc: 0x74, to: 'slow' },                               // je slow
        width.pointer(EDX, 1),                                   // mov edx, [esp+8]
        width.testPointer(EDX),                                  // test edx, edx
        { jcc: 0x74, to: 'slow' },                               // jz slow
        [0x8b, 0x81, ...imm32(SHADOW.VERTEX_FORMAT)],            // mov eax, [ecx+disp]
        [0x89, 0x02],                                            // mov [edx], eax
        [0x31, 0xc0],                                            // xor eax, eax
        width.ret(2),                                            // ret 8
    ], {}, width);
}
