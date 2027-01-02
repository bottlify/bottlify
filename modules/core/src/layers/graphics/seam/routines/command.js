/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The setters and draws a device records in its command ring in the guest
 * (`commandCode`): what a call is checked against before the routine answers
 * for it, the record it writes, and what it mirrors into the device's block
 * for the getters.
 */

import { D3DFMT_INDEX, D3DFVF_RESERVED0 } from '../../d3d8/constants.js';
import {
    EAX, EBX, ECX, EDI, EDX, ESI, I386, argAt, blockAt, countAt, countLeft, dirtyPrologue, imm32,
    highAt, letHeldGo, movePointerOf, pointerAt, prologue, recordCode, restoreOf, retOf, routine,
    saveOf, takeHeld, testPointerOf, threadPrologue, wholeCode,
} from './assemble.js';
import {
    COMMAND, D3DFMT_D24S8, D3DUSAGE_RENDERTARGET, DRAW, FLAG_DRAW_STALE, FLAG_SLOW_PATH,
    FLAG_STALE, GL_ARRAY_BIT, GL_BLOCK, GL_BOUND, GL_DEBUG_CALLBACK, GL_DOUBT, GL_POINTERS,
    GL_TEXTURE_SLOTS, GL_UNITS, GL_UNIT_WORDS, LEVEL, SHADOW, SURFACE, TEXTURE, VERTEX_BUFFER7,
    WORLD_SLOT, WORLD_TYPE,
} from '../block.js';
import { D3DPOOL } from '../../d3d8/constants.js';
import { GL } from '../../opengl/constants.js';
import { ANSWERED_TRANSFORMS, TRANSFORMS_7 } from './getters.js';
import { proofCode } from './proof.js';
import { keepRepeatCode, repeatCode } from './repeat.js';

/** @typedef {import('./assemble.js').Part} Part */
/** @typedef {import('./assemble.js').Roads} Roads */
/** @typedef {import('./assemble.js').Mirror} Mirror */

/**
 * A shape's surface arguments and the usage each must have (`surfaceUsage`).
 *
 * @param {CommandShape} shape
 * @returns {readonly { arg: number, mask: number, nullable?: boolean }[]}
 */
export const usagesOf = shape=>{
    const usage = shape.surfaceUsage;
    return usage === undefined ? [] : 'arg' in usage ? [usage] : usage;
};

/**
 * What a command routine checks before it takes a call, so that a call it
 * answers D3D_OK for is one the device takes: the arguments the device
 * refuses by their value, and the state it refuses a call in that the block
 * keeps. Whatever fails leaves for the host through `out`; nothing is
 * written before.
 *
 * @param {CommandShape} shape
 * @param {(argument: number) => number} at  an argument's index on entry (`argAt`)
 * @returns {Part[]}
 */
function commandChecks(shape, at){
    /** @type {Part[]} */
    const parts = [];
    if (shape.needs)
    {
        parts.push(
            [0x8b, 0x81, ...imm32(SHADOW.DRAWABLE)],             // mov eax, [ecx+DRAWABLE]
            [0x25, ...imm32(shape.needs)],                       // and eax, needs
            [0x3d, ...imm32(shape.needs)],                       // cmp eax, needs
            { jcc: 0x75, to: 'out', near: true });               // jne out
    }
    if (shape.refuses)
    {
        parts.push(
            [0xf7, 0x81, ...imm32(SHADOW.DRAWABLE), ...imm32(shape.refuses)], // test [..], m
            { jcc: 0x75, to: 'out', near: true });               // jnz out
    }
    (shape.within ?? []).forEach(({ arg, ranges }, index)=>{
        parts.push(argAt([0x8b], EAX, at(arg)));                 // mov eax, [esp+arg]
        for (const [low, high] of ranges)
        {
            parts.push(
                [0x89, 0xc2],                                    // mov edx, eax
                [0x81, 0xea, ...imm32(low)],                     // sub edx, low
                [0x81, 0xfa, ...imm32((high - low) >>> 0)],      // cmp edx, high-low
                { jcc: 0x76, to: `within${index}` });            // jbe within
        }
        parts.push(
            { jcc: 0xeb, to: 'out', near: true },                // jmp out
            { label: `within${index}` });
    });
    if (shape.refusedWhen)
    {
        const { arg, equals, flagsOf, mask } = shape.refusedWhen;
        parts.push(
            argAt([0x81], 7, at(arg), imm32(equals)),            // cmp dword [esp+arg], equals
            { jcc: 0x75, to: 'paired' },                         // jne paired
            argAt([0xf7], 0, at(flagsOf), imm32(mask)),          // test dword [esp+flags], mask
            { jcc: 0x75, to: 'out', near: true },                // jnz out
            { label: 'paired' });
    }
    if (shape.span !== undefined && shape.count)
    {
        parts.push(
            argAt([0x8b], EAX, at(shape.span)),                  // mov eax, [esp+start]
            argAt([0x03], EAX, at(shape.count.arg)),             // add eax, [esp+count]
            { jcc: 0x72, to: 'out', near: true },                // jc out
            [0x3d, ...imm32(shape.count.most)],                  // cmp eax, most
            { jcc: 0x77, to: 'out', near: true });               // ja out
    }
    if (shape.below)
    {
        parts.push(
            argAt([0x8b], EAX, at(shape.below.arg)),             // mov eax, [esp+arg]
            [0x3b, 0x81, ...imm32(shape.below.word)],            // cmp eax, [ecx+word]
            { jcc: 0x73, to: 'out', near: true });               // jae out
    }
    usagesOf(shape).forEach(({ arg, mask, nullable = false }, index)=>{
        parts.push(
            argAt([0x8b], EAX, at(arg)),                         // mov eax, [esp+arg]
            [0x85, 0xc0],                                        // test eax, eax
            { jcc: 0x74, to: nullable ? `usable${index}` : 'out', near: true }, // jz usable / out
            blockAt(EAX, EAX),                                   // mov eax, [eax+4]: its block
            [0x85, 0xc0],                                        // test eax, eax
            { jcc: 0x74, to: 'out', near: true },                // jz out
            [0x3b, 0x48, SURFACE.OWNER],                         // cmp ecx, [eax+OWNER]
            { jcc: 0x75, to: 'out', near: true },                // jne out: another device's
            // test dword [eax + DESC + Usage], mask
            [0xf7, 0x80, ...imm32(SURFACE.DESC + 8), ...imm32(mask)],
            { jcc: 0x74, to: 'out', near: true },                // jz out
            { label: `usable${index}` });
    });
    if (shape.depthCovers)
    {
        // Past the usage checks: both have a block, the depth surface when
        // there is one.
        const { target, depth } = shape.depthCovers;
        for (const side of [SURFACE.DESC + 24, SURFACE.DESC + 28])
        {
            parts.push(
                argAt([0x8b], EAX, at(depth)),                   // mov eax, [esp+depth]
                [0x85, 0xc0],                                    // test eax, eax
                { jcc: 0x74, to: 'covered', near: true },        // jz covered: none
                blockAt(EAX, EAX),                               // mov eax, [eax+4]: its block
                argAt([0x8b], EDX, at(target)),                  // mov edx, [esp+target]
                blockAt(EDX, EDX),                               // mov edx, [edx+4]: its block
                [0x8b, 0x52, side],                              // mov edx, [edx+side]
                [0x39, 0x50, side],                              // cmp [eax+side], edx
                { jcc: 0x72, to: 'out', near: true });           // jb out: smaller
        }
        parts.push({ label: 'covered' });
    }
    if (shape.token !== undefined)
    {
        parts.push(
            argAt([0x8b], EAX, at(shape.token)),                 // mov eax, [esp+token]
            [0x3d, ...imm32(SHADOW.STATE_BLOCK_TOKENS)],         // cmp eax, 256
            { jcc: 0x73, to: 'out', near: true },                // jae out
            [0x0f, 0xa3, 0x81, ...imm32(SHADOW.STATE_BLOCKS)],   // bt [ecx+STATE_BLOCKS], eax
            { jcc: 0x73, to: 'out', near: true });               // jnc out: none held
    }
    if (shape.vertexRange)
    {
        const { buffer, start, count } = shape.vertexRange;
        parts.push(
            argAt([0x8b], EAX, at(buffer)),                      // mov eax, [esp+buffer]
            [0x85, 0xc0],                                        // test eax, eax
            { jcc: 0x74, to: 'out', near: true },                // jz out
            blockAt(EAX, EAX),                                   // mov eax, [eax+4]: its block
            [0x85, 0xc0],                                        // test eax, eax
            { jcc: 0x74, to: 'out', near: true },                // jz out
            [0x83, 0x78, VERTEX_BUFFER7.LOCKED, 0x00],           // cmp dword [eax+LOCKED], 0
            { jcc: 0x75, to: 'out', near: true },                // jne out
            argAt([0x8b], EDX, at(start)),                       // mov edx, [esp+start]
            argAt([0x03], EDX, at(count)),                       // add edx, [esp+count]
            { jcc: 0x72, to: 'out', near: true },                // jc out
            [0x3b, 0x50, VERTEX_BUFFER7.VERTICES],               // cmp edx, [eax+VERTICES]
            { jcc: 0x77, to: 'out', near: true });               // ja out
    }
    if (shape.flagNeeds)
    {
        const { arg, pairs } = shape.flagNeeds;
        parts.push(argAt([0x8b], EAX, at(arg)));                 // mov eax, [esp+arg]
        pairs.forEach(([flag, bits], index)=>{
            parts.push(
                [0xa9, ...imm32(flag)],                          // test eax, flag
                { jcc: 0x74, to: `unflagged${index}`, near: true }, // jz unflagged
                [0x8b, 0x91, ...imm32(SHADOW.DRAWABLE)],         // mov edx, [ecx+DRAWABLE]
                [0x81, 0xe2, ...imm32(bits)],                    // and edx, bits
                [0x81, 0xfa, ...imm32(bits)],                    // cmp edx, bits
                { jcc: 0x75, to: 'out', near: true },            // jne out
                { label: `unflagged${index}` });
        });
    }
    if (shape.validated)
    {
        parts.push(
            argAt([0x8b], EAX, at(shape.validated.arg)),         // mov eax, [esp+arg]
            [0xa9, ...imm32(shape.validated.when)],              // test eax, when
            { jcc: 0x74, to: 'validated', near: true });         // jz validated
        const table = SHADOW.VALIDATED
            + (shape.validated.table ?? 0) * SHADOW.VALIDATED_SLOTS * 4;
        for (let index = 0; index < SHADOW.VALIDATED_SLOTS; index++)
        {
            parts.push(
                [0x3b, 0x81, ...imm32(table + 4 * index)],       // cmp eax, [ecx+slot]
                { jcc: 0x74, to: 'validated', near: true });     // je validated
        }
        parts.push(
            { jcc: 0xeb, to: 'out', near: true },                // jmp out
            { label: 'validated' });
    }
    return parts;
}

/** A RECT's bytes, as a record copies one (`rects`). */
export const RECT_BYTES = 16;

/**
 * A method a command routine takes: what the record holds, how much of what
 * the method reads through a pointer is copied with it, and what else the
 * routine does in the guest.
 *
 * @typedef {Object} CommandShape
 * @property {number} slot  the method's slot, which names it to the host
 * @property {number} args  its arguments, `this` not counted
 * @property {number} [pointer]  the argument pointing at what the method reads
 * @property {number} [bytes]  how many bytes that is, or else
 * @property {{ arg: number, shift: number, most: number, times?: number }} [count]  the
 *     argument counting its elements, `times << shift` bytes each (`times` one where none is
 *     given), at most `most` of them
 * @property {{ length: number, most: number }} [text]  or else the pointer is a string's, as
 *     long as that argument says or, of one less than zero, to its terminator, which is copied
 *     with it: at most `most` bytes, a longer one the host's
 * @property {number} [second]  another pointer, of a function: as many bytes from it, copied
 *     after the first's. `count` counts both: an element's size is one of each
 * @property {{ type: number, fvf: number, count: number, most: number }} [fvfVertices]
 *     or the vertices a draw by pointer names -- `count` of them, a whole
 *     number of primitives of `type` -- each as wide as `fvf` is in
 *     `SHADOW.FVF_STRIDES`: at most `most` bytes
 * @property {{ type: number, count: number, stride: number, most: number }} [vertices]
 *     or the vertices a draw's primitives span, of the type and count those
 *     arguments give, `stride` bytes each: at most `most` bytes
 * @property {import('../../d3d8/commands.js').IndexedVertices} [indexedVertices]  or an
 *     indexed draw's two copies: its indices, then from its first vertex as far as they may
 *     reach (`indexedBytes`), both pointers made to point at their copies: at most `most`
 *     bytes together
 * @property {boolean} [self]  the record's first argument is the object's own
 *     pointer -- a method of an object of the device's that is not the device
 * @property {boolean} [stale]  the call may change what the block mirrors
 *     (`FLAG_STALE`)
 * @property {boolean} [staleDraws]  and what a draw's checks read too
 *     (`FLAG_DRAW_STALE`)
 * @property {'empty' | 'any'} [nullable]  the pointer may be null, and is
 *     then recorded as null with nothing copied: with a count of zero alone
 *     ('empty'), or whatever the count ('any')
 * @property {readonly number[]} [objects]  the arguments naming an object of the
 *     device's, as an interface pointer
 * @property {Mirror} [mirror]  guest code run first, with the block in ECX, that keeps
 *     what a getter in the guest reads current. It may leave for the host through
 *     `out`, and leaves ECX and the stack as it found them
 * @property {{ arg: number, cases: readonly [number, number][], otherwise: number }} [choose]
 *     or else the bytes chosen by an argument's value: its case's, or `otherwise`
 * @property {{ arg: number, ranges: readonly [number, number][] }[]} [within]  arguments
 *     the device takes only within ranges, inclusive and unsigned; any other is the host's
 * @property {{ arg: number, equals: number, flagsOf: number, mask: number }} [refusedWhen]
 *     a pair the device refuses: an argument of one value while another has a bit of
 *     `mask` -- the host's
 * @property {number} [span]  the argument that starts what `count` counts: the
 *     two together may not reach past `count.most`
 * @property {{ arg: number, word: number }} [below]  an argument the device takes
 *     only below a word of the block the host keeps
 * @property {{ arg: number, when: number, table?: number }} [validated]  an argument
 *     the device takes or not by its value alone: one with a bit of `when` is
 *     taken here only if the host has seen the device take it, in that table
 *     of `SHADOW.VALIDATED`
 * @property {{ arg: number, mask: number, nullable?: boolean }
 *     | readonly { arg: number, mask: number, nullable?: boolean }[]} [surfaceUsage]  an
 *     argument the device takes only as a surface whose usage has a bit of `mask`, read
 *     from the surface's block (`SURFACE`, the word after its interface): a surface
 *     with no block is the host's, and so is a null one unless `nullable`; or several
 * @property {{ target: number, depth: number }} [depthCovers]  a depth surface
 *     argument, when there is one, the device takes only as large as the target
 *     argument in both sides, read from their blocks (`SURFACE`)
 * @property {number} [token]  an argument the device takes only as the token of a
 *     state block it holds (`SHADOW.STATE_BLOCKS`): with `stale`, the block's
 *     apply is one a draw waits for the host after when the block holds what
 *     its checks read (`SHADOW.STATE_BLOCK_DRAWS`)
 * @property {{ buffer: number, start: number, count: number }} [vertexRange]  a Direct3D 7
 *     vertex buffer argument and the range of its vertices a draw reads: taken only for a
 *     buffer with a block (`VERTEX_BUFFER7`), not locked, holding the range whole
 * @property {{ arg: number, pairs: readonly [number, number][] }} [flagNeeds]  flags of
 *     an argument the device takes only with `DRAW` bits: for each pair, an argument
 *     with a bit of the first needs every bit of the second
 * @property {number} [needs]  the `DRAW` bits the device must have for the call
 * @property {number} [refuses]  and those it must not
 * @property {boolean} [fresh]  the call reads what a state block applied in the
 *     ring may have changed (`FLAG_DRAW_STALE`), and waits for the host when it may have
 * @property {boolean} [draws]  a draw: a lock in the guest that may overwrite
 *     what it reads waits for the host to make it
 * @property {boolean} [pends]  no draw, and a lock waits for the host to make it as for one
 * @property {number} [given]  how many of the record's arguments the call has, where the record
 *     has more: the rest are zero here (`gl-inguest.js` writes them)
 * @property {boolean} [arrays]  an OpenGL draw by the arrays: taken only while no array
 *     enabled is the program's memory (`GL_BLOCK`), which the host would read late
 * @property {{ count: number, type: number, indices: number, most: number }} [elements]
 *     and by indices: copied after the arguments, `count` of the width the `type`
 *     argument names, at most `most` bytes, when no element buffer is bound, and the
 *     arguments recorded as the program passed them - with one bound, nothing copied
 * @property {readonly number[]} [below4]  arguments as wide as a pointer the record keeps the low
 *     dword of - a pointer it does not copy from, a size: past 4 GiB, the host's
 * @property {boolean} [thread]  a function rather than a method: no `this`, and
 *     the block is the calling thread's (`threadPrologue`)
 * @property {import('./repeat.js').Repeat} [repeats]  of such a one: the parameter it
 *     writes, which makes no record where it holds the values already
 * @property {import('./proof.js').Proof} [proof]  of such a one: what an error of
 *     the call hangs on (`proof.js`)
 * @property {'rect' | 'box'} [dirty]  a texture's AddDirtyRect or AddDirtyBox, its
 *     object's block a texture's (`dirtyPrologue`)
 * @property {readonly number[]} [rects]  arguments each pointing at a RECT or null: each
 *     copied after the arguments in order, sixteen bytes a place whether or not it is
 *     null, and the argument made to point at its copy - a null one stays null. Not
 *     with `pointer`; what a rectangle must be is the mirror's to check
 */

/**
 * EDX from a count of primitives of the type in EAX to the vertices they span
 * (`vertexCountOf`); an unknown type goes to `out`. `tag` keeps the labels of
 * two uses in one routine apart.
 *
 * @param {string} tag @param {import('./assemble.js').Width} width
 * @returns {Part[]}
 */
const spannedOf = (tag, width)=>{
    /** @type {[number, number[][]][]} */
    const steps = [
        [1, []],                                                 // POINTLIST: n
        [2, [[0x01, 0xd2]]],                                     // LINELIST: add edx, edx
        // LINESTRIP: inc edx - whose one byte is a prefix in a 64-bit process.
        [3, [width.bits === 64 ? [0xff, 0xc2] : [0x42]]],
        [4, [[0x8d, 0x14, 0x52]]],                               // TRIANGLELIST: lea edx, [edx*3]
        [5, [[0x83, 0xc2, 0x02]]],                               // TRIANGLESTRIP: add edx, 2
        [6, [[0x83, 0xc2, 0x02]]],                               // TRIANGLEFAN: add edx, 2
    ];
    return [
        ...steps.flatMap(([type], index)=>[
            [0x83, 0xf8, type],                                  // cmp eax, type
            { jcc: 0x74, to: `${tag}type${index}` }]),           // je typeN
        { jcc: 0xeb, to: 'out', near: true },                    // jmp out
        ...steps.flatMap(([, step], index)=>[
            { label: `${tag}type${index}` },
            ...step,
            { jcc: 0xeb, to: `${tag}spanned`, near: true }]),    // jmp spanned
        { label: `${tag}spanned` },
    ];
};

/**
 * EDX: the bytes of an indexed draw's indices, of the type, count and format its
 * arguments give - rounded up to a whole dword with `whole`, where the vertices start
 * (`indexedBytes`). A format that is neither width goes to `out`, as an unknown type does
 * (`spannedOf`): where the arguments were checked already, neither is ever taken.
 *
 * @param {import('../../d3d8/commands.js').IndexedVertices} indexed
 * @param {(arg: number) => number} argIndex @param {number} pushed
 * @param {string} tag @param {boolean} whole @param {import('./assemble.js').Width} width
 * @returns {Part[]}
 */
const indexBytesOf = (indexed, argIndex, pushed, tag, whole, width)=>[
    argAt([0x8b], EAX, argIndex(indexed.type), [], pushed),      // mov eax, [esp+type]
    argAt([0x8b], EDX, argIndex(indexed.count), [], pushed),     // mov edx, [esp+count]
    ...spannedOf(tag, width),
    argAt([0x81], 7, argIndex(indexed.format), imm32(D3DFMT_INDEX.INDEX16), pushed), // cmp
    { jcc: 0x74, to: `${tag}narrow` },                           // je narrow
    argAt([0x81], 7, argIndex(indexed.format), imm32(D3DFMT_INDEX.INDEX32), pushed), // cmp
    { jcc: 0x75, to: 'out', near: true },                        // jne out
    [0xc1, 0xe2, 0x02],                                          // shl edx, 2
    { jcc: 0xeb, to: `${tag}sized` },                            // jmp sized
    { label: `${tag}narrow` },
    [0x01, 0xd2],                                                // add edx, edx
    ...(whole ? [
        [0x83, 0xc2, 0x03],                                      // add edx, 3
        [0x83, 0xe2, 0xfc],                                      // and edx, -4
    ] : []),
    { label: `${tag}sized` },
];

/**
 * `reg` = the bytes of an indexed draw's vertices: its first vertex up to `minIndex` and
 * `vertices` past it, `stride` bytes each - what its indices may reach.
 *
 * @param {import('../../d3d8/commands.js').IndexedVertices} indexed
 * @param {number} reg @param {(arg: number) => number} argIndex @param {number} pushed
 * @returns {Part[]}
 */
const vertexBytesOf = (indexed, reg, argIndex, pushed)=>[
    argAt([0x8b], reg, argIndex(indexed.minIndex), [], pushed),  // mov reg, [esp+minIndex]
    argAt([0x03], reg, argIndex(indexed.vertices), [], pushed),  // add reg, [esp+vertices]
    argAt([0x0f, 0xaf], reg, argIndex(indexed.stride), [], pushed), // imul reg, [esp+stride]
];

/** The bytes of a page, the most two touches lie apart. */
const PAGE_BYTES = 4096;

/**
 * Reads a byte of each page of EDX bytes from EAX, both left as they come.
 *
 * @param {string} tag  its labels' own @param {import('./assemble.js').Width} width
 * @param {1 | 2} [last]  ECX, which keeps the bytes in EDX, or EDX: the last byte's address
 * @returns {Part[]}
 */
const touchPages = (tag, width, last = EDX)=>{
    const wide = width.bits === 64 ? [0x48] : [];
    return [
        [0x85, 0xd2],                                            // test edx, edx
        { jcc: 0x74, to: `${tag}touched` },                      // jz touched
        [...wide, 0x8d, 0x44 | last << 3, 0x10, 0xff],           // lea last, [eax+edx-1]
        { label: `${tag}touch` },
        [0xf6, 0x00, 0x00],                                      // test byte [eax], 0
        [...wide, 0x05, ...imm32(PAGE_BYTES)],                   // add eax, page
        [...wide, 0x39, 0xc0 | last << 3],                       // cmp eax, last
        { jcc: 0x72, to: `${tag}touch` },                        // jb touch
        [0xf6, last, 0x00],                                      // test byte [last], 0
        { label: `${tag}touched` },
    ];
};

/** Jumps of a prologue that reach past the routine's body. @param {readonly Part[]} parts */
const far = parts=>parts.map(part=>('to' in part ? { ...part, near: true } : part));

/**
 * The program's memory a record copies, read a byte a page before anything is taken for the
 * call: a pointer that faults does so here, where one met in the copy left the lock held and a
 * record half written, which hides every one after it. `sizes` gives the bytes in EDX.
 *
 * @param {CommandShape} shape @param {readonly Part[]} sizes
 * @param {(arg: number) => number} argIndex @param {import('./assemble.js').Width} width
 * @returns {Part[]}
 */
function touchedFirst(shape, sizes, argIndex, width){
    const { pointer = -1, second = -1, count, elements, indexedVertices: indexed,
        rects = [] } = shape;
    if (pointer < 0 && !elements && !indexed && rects.length === 0)
    {
        return [];
    }
    /** @type {Part[]} */
    const parts = [];
    if (rects.length > 0)
    {
        for (let rect = 0; rect < rects.length; rect++)
        {
            parts.push(
                pointerAt(EAX, argIndex(rects[rect])),           // mov eax, [esp+entry+4r]
                testPointerOf(EAX),                              // test eax, eax
                { jcc: 0x74, to: `absent${rect}` },              // jz absent
                [0xf6, 0x00, 0x00],                              // test byte [eax], 0
                [0xf6, 0x40, RECT_BYTES - 1, 0x00],              // test byte [eax+15], 0
                { label: `absent${rect}` });
        }
    }
    else if (indexed)
    {
        parts.push(
            ...sizes,
            ...indexBytesOf(indexed, argIndex, 0, 'touched', false, width),
            pointerAt(EAX, argIndex(indexed.indices)),           // mov eax, [esp+indices]
            ...touchPages('indices', width),
            ...vertexBytesOf(indexed, EDX, argIndex, 0),         // edx = the vertices' bytes
            pointerAt(EAX, argIndex(indexed.data)),              // mov eax, [esp+data]
            ...touchPages('vertices', width));
    }
    else if (second >= 0 && count)
    {
        parts.push(...sizes);
        for (const array of [pointer, second])
        {
            parts.push(
                argAt([0x8b], EDX, argIndex(count.arg)),         // mov edx, [esp+count]
                [0xc1, 0xe2, count.shift - 1],                   // shl edx, shift - 1
                pointerAt(EAX, argIndex(array)),                 // mov eax, [esp+array]
                testPointerOf(EAX),                              // test eax, eax
                { jcc: 0x74, to: 'out' },                        // jz out
                ...touchPages(`array${array}`, width));
        }
    }
    else
    {
        parts.push(
            ...sizes,
            pointerAt(EAX, argIndex(elements ? elements.indices : pointer)), // mov eax, [esp+p]
            ...touchPages('', width));
    }
    const leaves = parts.some(part=>'to' in part && part.to === 'out');
    return [
        // Its labels are its own, and a call it finds the host's goes there with no lock taken.
        ...parts.map(part=>('label' in part ? { label: `first ${part.label}` }
            : 'to' in part ? { ...part, to: `first ${part.to}`, near: true } : part)),
        ...(leaves ? /** @type {Part[]} */ ([
            { jcc: 0xeb, to: 'first none' },                     // jmp none
            { label: 'first out' },
            ...(shape.thread ? [] : [countLeft(ECX, SHADOW.LEFT_CHECKS)]), // lock inc [ecx+..]
            { jcc: 0xeb, to: 'slow', near: true }]) : []),       // jmp slow
        { label: 'first none' },
    ];
}

/**
 * A call as guest code that writes it into the device's command ring for the
 * host to make at its next entry -- the arguments, and a copy of what a
 * pointer argument points at, with the pointer made to point at the copy.
 * The program is told D3D_OK; what the host would refuse it refuses then,
 * and reports. A null pointer, a count past `most`, a full ring, a device
 * without one and whatever `mirror` declines are the host's now.
 *
 * Space is taken with `lock cmpxchg` on the head, so two threads never take
 * the same bytes, and a record counts once its length -- written last -- is
 * there: a host entry between any two instructions of a routine reads the
 * records before it and stops at one not yet whole. A device's routine runs
 * under the device's lock (`SHADOW.HELD`), its checks and mirrors with it,
 * and leaves for the host when it finds the lock held; a function's runs on
 * the calling thread's own context and takes none.
 *
 * A record with nothing to copy is written through EAX and EDX alone (`recordCode`); one that
 * copies, by what is below. What a call seldom takes is laid after the return.
 *
 *     (prologue; no ring: slow)  (the program's bytes touched)  (the device's lock, or slow)
 *     ...  bits  ...  mirror  ...  pointer and count checks (out: the lock let go)
 *     push ebx; push esi; push edi
 *     mov ebx, ecx                ; the block
 *     lea esi, [edx + ARGS + 4*args]   ; the record's length; EDX the copy's
 *   reserve:
 *     mov eax, [ebx+COMMAND_HEAD]
 *     lea edi, [eax+esi]
 *     cmp edi, [ebx+COMMAND_BYTES]
 *     ja full
 *     lock cmpxchg [ebx+COMMAND_HEAD], edi
 *     jne reserve
 *     add eax, [ebx+COMMANDS]     ; the record
 *     mov edi, eax
 *     mov dword [edi], slot
 *     (each argument into [edi+ARGS+4*i]; the pointer as the copy's address)
 *     [mov esi, source; lea edi, [edi+ARGS+4*args]; mov ecx, edx; shr ecx, 2;
 *      rep movsd; mov edi, eax; lea esi, [edx + ARGS + 4*args]]
 *     [each rectangle not null: its four words into its place]
 *     mov [edi+BYTES], esi        ; whole
 *     [mov dword [ebx+DRAWS_PENDING], 1]
 *     mov dword [ebx+HELD], 0
 *     pop edi; pop esi; pop ebx
 *     xor eax, eax
 *     ret 4+4*args
 *   full:
 *     mov dword [ebx+HELD], 0
 *     pop edi; pop esi; pop ebx
 *     jmp slow
 *
 * In a 64-bit process (`width` X64) every argument that is a pointer - an
 * object's, the one copied from, a rectangle's - is taken only below 4 GiB,
 * the records' words being dwords. A function's routine (`thread`) is laid by its own
 * arguments' types (`functionWidth`).
 *
 * @param {number} at @param {number} trap @param {CommandShape} shape
 * @param {import('./assemble.js').Width} [width]
 * @returns {Uint8Array}
 */
export function commandCode(at, trap, shape, width = I386){
    const { slot, args, given = args, pointer = -1, second = -1, bytes = 0, count, choose,
        vertices, mirror = [],
        indexedVertices: indexed, elements, text, arrays = elements !== undefined,
        draws = false, thread = false, self = false, stale = false, staleDraws = false,
        nullable = false, fresh = false, rects = [] } = shape;
    if (rects.length > 0 && (pointer >= 0 || self || thread))
    {
        throw new Error('shadow: a record copies rectangles or what one pointer points at');
    }
    if (second >= 0 && (pointer < 0 || !count || !thread || nullable))
    {
        throw new Error('shadow: a second array is a function\'s, as long as its first');
    }
    if (nullable && !count)
    {
        throw new Error('shadow: a pointer that may be null is counted by an argument');
    }
    const header = COMMAND.ARGS + 4 * args;
    // A copy counted in bytes need not be whole dwords: the record is rounded
    // up and the tail copied a byte at a time, never read past.
    const ragged = (count !== undefined && count.shift < 2) || elements !== undefined
        || text !== undefined;
    /** ESI = the record's length, the copy's bytes in EDX: whole dwords, or rounded up. */
    const recordLength = ragged
        ? [[0x8d, 0xb2, ...imm32(header + 3)], [0x83, 0xe6, 0xfc]] // lea esi, [edx+h+3]; and -4
        : [[0x8d, 0xb2, ...imm32(header)]];                    // lea esi, [edx+header]
    if (self && (thread || count || choose || vertices || indexed || shape.fvfVertices))
    {
        throw new Error('shadow: a record of the object itself copies no more than a structure');
    }
    if (shape.dirty && !self)
    {
        throw new Error('shadow: a dirty region is a call of the texture itself');
    }
    // What the routine pops: the record's arguments, the object's own pointer
    // among them when it is the first.
    const popped = self ? args - 1 : given;
    // An argument's place on the stack, past the object's own when the record names it first.
    const shift = self ? 1 : 0;
    if (pointer >= 0 && !count && !choose && !vertices && !text && !shape.fvfVertices
        && (bytes <= 0 || (bytes & 3) !== 0))
    {
        throw new Error(`shadow: a command copies whole dwords, not ${bytes} bytes`);
    }
    if (shape.repeats && width.bits === 64)
    {
        throw new Error('shadow: what a parameter holds is kept by a 32-bit routine alone');
    }
    // Argument i's index on entry (`argAt`): past `this` for a method, the
    // first for a function, and the object's own as the record's first.
    const first = thread ? 0 : 1;
    /** @param {number} arg */
    const argIndex = arg=>first + arg - shift;
    // The arguments that name an object of the engine's, which lies below 4 GiB
    // (`Width`): the routine records them as dwords and reads their blocks, and
    // one past 4 GiB names nothing of the engine's - the host's. The program's
    // own pointers (`pointer`, `rects`) it reads whole wherever they lie.
    const objectArgs = new Set([...shape.objects ?? [],
        ...usagesOf(shape).map(usage=>usage.arg),
        ...shape.depthCovers ? [shape.depthCovers.target, shape.depthCovers.depth] : [],
        ...shape.vertexRange ? [shape.vertexRange.buffer] : [],
        // cold: a routine is assembled once.
        ...shape.below4 ?? []]);
    /** EDX = the bytes the record copies, the arguments those come of checked; a call it does
     * not take goes to `out`, a null pointer that may be one to `none`. @type {Part[]} */
    const sizes = [];
    if (pointer >= 0)
    {
        sizes.push(
            pointerAt(EAX, argIndex(pointer)),                   // mov eax, [esp+entry+4p]
            testPointerOf(EAX),                                  // test eax, eax
            { jcc: 0x74, to: nullable ? 'none' : 'out', near: true }); // jz out
    }
    if (choose)
    {
        sizes.push(
            argAt([0x8b], EAX, argIndex(choose.arg)),               // mov eax, [esp+entry+4c]
            [0xba, ...imm32(choose.otherwise)]);                 // mov edx, otherwise
        choose.cases.forEach(([value, size], index)=>sizes.push(
            [0x3d, ...imm32(value)],                             // cmp eax, value
            { jcc: 0x75, to: `case${index}` },                   // jne next
            [0xba, ...imm32(size)],                              // mov edx, size
            { label: `case${index}` }));
    }
    else if (shape.fvfVertices)
    {
        // So many vertices as whole primitives of the type -- a point or
        // more, an even number of two or more, two or more, a multiple of
        // three, three or more -- each as wide as the format's entry in the
        // block says; a format with none, or a copy past `most`, is the host's.
        const { type, fvf, count: vertexCount, most } = shape.fvfVertices;
        sizes.push(
            argAt([0x8b], EAX, argIndex(type)),                     // mov eax, [esp+entry+4t]
            argAt([0x8b], EDX, argIndex(vertexCount)),              // mov edx, [esp+entry+4c]
            [0x85, 0xd2],                                        // test edx, edx
            { jcc: 0x74, to: 'out', near: true },                // jz out
            [0x81, 0xfa, ...imm32(most)],                        // cmp edx, most
            { jcc: 0x77, to: 'out', near: true },                // ja out
            [0x83, 0xf8, 0x01],                                  // cmp eax, 1
            { jcc: 0x74, to: 'counted', near: true },            // je counted: points
            [0x83, 0xf8, 0x02],                                  // cmp eax, 2
            { jcc: 0x75, to: 'notLines' },                       // jne notLines
            [0xf6, 0xc2, 0x01],                                  // test dl, 1
            { jcc: 0x75, to: 'out', near: true },                // jnz out: odd
            { label: 'notLines' },
            [0x83, 0xf8, 0x03],                                  // cmp eax, 3
            { jcc: 0x77, to: 'notStrip' },                       // ja notStrip
            [0x83, 0xfa, 0x02],                                  // cmp edx, 2
            { jcc: 0x72, to: 'out', near: true },                // jb out
            { jcc: 0xeb, to: 'counted', near: true },            // jmp counted
            { label: 'notStrip' },
            [0x83, 0xf8, 0x06],                                  // cmp eax, 6
            { jcc: 0x77, to: 'out', near: true },                // ja out: no such type
            [0x83, 0xfa, 0x03],                                  // cmp edx, 3
            { jcc: 0x72, to: 'out', near: true },                // jb out
            [0x83, 0xf8, 0x04],                                  // cmp eax, 4
            { jcc: 0x75, to: 'counted', near: true },            // jne counted
            // A multiple of three: n times the inverse of three modulo 2^32 is
            // at most a third of the range exactly when it is.
            [0x69, 0xc2, ...imm32(0xaaaaaaab)],                  // imul eax, edx, 0xaaaaaaab
            [0x3d, ...imm32(0x55555555)],                        // cmp eax, 0x55555555
            { jcc: 0x77, to: 'out', near: true },                // ja out
            { label: 'counted' },
            argAt([0x8b], EAX, argIndex(fvf)));                     // mov eax, [esp+entry+4f]
        for (let index = 0; index < SHADOW.FVF_STRIDE_PAIRS; index++)
        {
            sizes.push(
                [0x3b, 0x81, ...imm32(SHADOW.FVF_STRIDES + 8 * index)], // cmp eax, [ecx+fvf i]
                { jcc: 0x75, to: `stride${index}` },             // jne next
                [0x8b, 0x81, ...imm32(SHADOW.FVF_STRIDES + 8 * index + 4)], // mov eax, [ecx+width]
                { jcc: 0xeb, to: 'strided', near: true },        // jmp strided
                { label: `stride${index}` });
        }
        sizes.push(
            { jcc: 0xeb, to: 'out', near: true },                // jmp out: a format not drawn yet
            { label: 'strided' },
            [0x85, 0xc0],                                        // test eax, eax
            { jcc: 0x74, to: 'out', near: true },                // jz out
            [0xa8, 0x03],                                        // test al, 3
            { jcc: 0x75, to: 'out', near: true },                // jnz out
            [0x3d, ...imm32(most)],                              // cmp eax, most
            { jcc: 0x77, to: 'out', near: true },                // ja out
            [0x0f, 0xaf, 0xd0],                                  // imul edx, eax
            [0x81, 0xfa, ...imm32(most)],                        // cmp edx, most
            { jcc: 0x77, to: 'out', near: true });               // ja out
    }
    else if (vertices)
    {
        // How many vertices the primitives span, by type (`vertexCountOf`),
        // times the stride: an unknown type, no primitives, a stride that is
        // not whole dwords or a copy past `most` bytes is the host's.
        sizes.push(
            argAt([0x8b], EAX, argIndex(vertices.type)),            // mov eax, [esp+entry+4t]
            argAt([0x8b], EDX, argIndex(vertices.count)),           // mov edx, [esp+entry+4c]
            [0x85, 0xd2],                                        // test edx, edx
            { jcc: 0x74, to: 'out', near: true },                // jz out
            [0x81, 0xfa, ...imm32(vertices.most)],               // cmp edx, most
            { jcc: 0x77, to: 'out', near: true },                // ja out
            ...spannedOf('', width),
            argAt([0x8b], EAX, argIndex(vertices.stride)),          // mov eax, [esp+entry+4s]
            [0xa8, 0x03],                                        // test al, 3
            { jcc: 0x75, to: 'out', near: true },                // jnz out
            [0x3d, ...imm32(vertices.most)],                     // cmp eax, most
            { jcc: 0x77, to: 'out', near: true },                // ja out
            [0x0f, 0xaf, 0xd0],                                  // imul edx, eax
            [0x85, 0xd2],                                        // test edx, edx
            { jcc: 0x74, to: 'out', near: true },                // jz out
            [0x81, 0xfa, ...imm32(vertices.most)],               // cmp edx, most
            { jcc: 0x77, to: 'out', near: true });               // ja out
    }
    else if (indexed)
    {
        // Both pointers there; primitives, at most `most` of them, of a type there is; indices
        // of either width; a stride of whole dwords; and the vertices the indices may reach
        // and the indices together at most `most` bytes. Anything else is the host's.
        const { most } = indexed;
        sizes.push(
            pointerAt(EAX, argIndex(indexed.indices)),           // mov eax, [esp+indices]
            testPointerOf(EAX),                                  // test eax, eax
            { jcc: 0x74, to: 'out', near: true },                // jz out
            pointerAt(EAX, argIndex(indexed.data)),              // mov eax, [esp+data]
            testPointerOf(EAX),                                  // test eax, eax
            { jcc: 0x74, to: 'out', near: true },                // jz out
            argAt([0x83], 7, argIndex(indexed.count), [0x00]),   // cmp dword [esp+count], 0
            { jcc: 0x74, to: 'out', near: true },                // je out
            argAt([0x81], 7, argIndex(indexed.count), imm32(most)), // cmp dword [esp+count], most
            { jcc: 0x77, to: 'out', near: true },                // ja out
            ...indexBytesOf(indexed, argIndex, 0, 'indices', true, width),
            argAt([0xf7], 0, argIndex(indexed.stride), imm32(3)), // test dword [esp+stride], 3
            { jcc: 0x75, to: 'out', near: true },                // jnz out
            argAt([0x83], 7, argIndex(indexed.stride), [0x00]),  // cmp dword [esp+stride], 0
            { jcc: 0x74, to: 'out', near: true },                // je out
            argAt([0x81], 7, argIndex(indexed.stride), imm32(most)), // cmp dword [esp+stride], most
            { jcc: 0x77, to: 'out', near: true },                // ja out
            argAt([0x8b], EAX, argIndex(indexed.minIndex)),      // mov eax, [esp+minIndex]
            argAt([0x03], EAX, argIndex(indexed.vertices)),      // add eax, [esp+vertices]
            { jcc: 0x72, to: 'out', near: true },                // jc out
            [0x85, 0xc0],                                        // test eax, eax
            { jcc: 0x74, to: 'out', near: true },                // jz out
            [0x3d, ...imm32(most)],                              // cmp eax, most
            { jcc: 0x77, to: 'out', near: true },                // ja out
            argAt([0x0f, 0xaf], EAX, argIndex(indexed.stride)),  // imul eax, [esp+stride]
            [0x3d, ...imm32(most)],                              // cmp eax, most
            { jcc: 0x77, to: 'out', near: true },                // ja out
            [0x01, 0xc2],                                        // add edx, eax
            [0x81, 0xfa, ...imm32(most)],                        // cmp edx, most
            { jcc: 0x77, to: 'out', near: true });               // ja out
    }
    else if (elements)
    {
        // Without a vertex array it draws nothing, and the side that draws keeps no indices of
        // it: the host's.
        sizes.push(
            [0xf6, 0x81, ...imm32(GL_BLOCK.ARRAYS), 0x01],       // test byte [ecx+ARRAYS], 1
            { jcc: 0x74, to: 'out', near: true });               // jz out
        // Nothing with an element buffer bound; else indices there, more than none, of a
        // type there is, at most `most` bytes. Anything else is the host's.
        const { most } = elements;
        sizes.push(
            [0x31, 0xd2],                                        // xor edx, edx
            [0x83, 0xb9, ...imm32(GL_BLOCK.ELEMENT_BUFFER), 0x00], // cmp dword [ecx+disp], 0
            { jcc: 0x75, to: 'sized', near: true },              // jne sized
            pointerAt(EAX, argIndex(elements.indices)),          // mov eax, [esp+indices]
            testPointerOf(EAX),                                  // test eax, eax
            { jcc: 0x74, to: 'out', near: true },                // jz out
            argAt([0x8b], EDX, argIndex(elements.count)),        // mov edx, [esp+count]
            [0x85, 0xd2],                                        // test edx, edx
            { jcc: 0x7e, to: 'out', near: true },                // jle out
            [0x81, 0xfa, ...imm32(most)],                        // cmp edx, most
            { jcc: 0x77, to: 'out', near: true },                // ja out
            argAt([0x8b], EAX, argIndex(elements.type)),         // mov eax, [esp+type]
            [0x3d, ...imm32(GL.UNSIGNED_BYTE)],                  // cmp eax, UNSIGNED_BYTE
            { jcc: 0x74, to: 'sized', near: true },              // je sized
            [0x01, 0xd2],                                        // add edx, edx
            [0x3d, ...imm32(GL.UNSIGNED_SHORT)],                 // cmp eax, UNSIGNED_SHORT
            { jcc: 0x74, to: 'sized', near: true },              // je sized
            [0x01, 0xd2],                                        // add edx, edx
            [0x3d, ...imm32(GL.UNSIGNED_INT)],                   // cmp eax, UNSIGNED_INT
            { jcc: 0x75, to: 'out', near: true },                // jne out
            { label: 'sized' },
            [0x81, 0xfa, ...imm32(most)],                        // cmp edx, most
            { jcc: 0x77, to: 'out', near: true });               // ja out
    }
    else if (text)
    {
        // EAX is the string: its bytes are looked at here, with nothing held or written yet.
        // cold: a routine is assembled once.
        const most = [0x81, 0xfa, ...imm32(text.most)];
        sizes.push(
            argAt([0x8b], EDX, argIndex(text.length)),           // mov edx, [esp+length]
            [0x85, 0xd2],                                        // test edx, edx
            { jcc: 0x79, to: 'told' },                           // jns told
            [0x31, 0xd2],                                        // xor edx, edx
            { label: 'letter' },
            [0x83, 0xc2, 0x01],                                  // add edx, 1
            most,                                                // cmp edx, most
            { jcc: 0x77, to: 'out', near: true },                // ja out
            [0x80, 0x7c, 0x10, 0xff, 0x00],                      // cmp byte [eax+edx-1], 0
            { jcc: 0x75, to: 'letter' },                         // jne letter
            { label: 'told' },
            most,                                                // cmp edx, most
            { jcc: 0x77, to: 'out', near: true });               // ja out
    }
    else if (count)
    {
        sizes.push(
            argAt([0x8b], EDX, argIndex(count.arg)),                // mov edx, [esp+entry+4c]
            [0x85, 0xd2],                                        // test edx, edx
            { jcc: 0x74, to: 'out' },                            // jz out
            [0x81, 0xfa, ...imm32(count.most)],                  // cmp edx, most
            { jcc: 0x77, to: 'out' },                            // ja out
            ...((count.times ?? 1) > 1 ? [[0x6b, 0xd2, count.times ?? 1]] : []), // imul edx, times
            [0xc1, 0xe2, count.shift]);                          // shl edx, shift
    }
    else
    {
        sizes.push([0xba, ...imm32(pointer >= 0 ? bytes          // mov edx, bytes
            : RECT_BYTES * rects.length)]);
    }
    /**
     * What a record leaves for the host to see, its block in `base`.
     *
     * @param {1 | 3} base  ECX or EBX @param {number} pushed @returns {Part[]}
     */
    const flagged = (base, pushed)=>[
        ...(draws || shape.pends
            ? [[0xc7, 0x80 | base, ...imm32(SHADOW.DRAWS_PENDING), ...imm32(1)]] : []),
        ...(stale && shape.token !== undefined ? /** @type {Part[]} */ ([
            // As the token's block says: what the draws' checks read too, or not.
            argAt([0x8b], EAX, argIndex(shape.token), [], pushed), // mov eax, [esp+token]
            [0x0f, 0xa3, 0x80 | base, ...imm32(SHADOW.STATE_BLOCK_DRAWS)], // bt [base+disp], eax
            [0x19, 0xc0],                                        // sbb eax, eax
            [0x83, 0xe0, FLAG_DRAW_STALE],                       // and eax, 4
            [0x83, 0xc8, FLAG_STALE],                            // or eax, 2
            [0xf0, 0x09, base],                                  // lock or [base], eax
        ]) : stale ? [[0xf0, 0x83, 0x08 | base,                  // lock or dword [base], 2|4
            staleDraws ? FLAG_STALE | FLAG_DRAW_STALE : FLAG_STALE]] : []),
    ];
    const proved = shape.proof ? proofCode(shape.proof, slot,
        typeof mirror === 'function' || mirror.length > 0)
        : { hot: [], cold: [] };
    // A mirror that knows the call as good takes its proof, for the others.
    const kept = typeof mirror === 'function' ? mirror(proved)
        : { hot: [...proved.hot, ...mirror], cold: proved.cold };
    const repeated = shape.repeats ? repeatCode(shape.repeats, slot, args)
        : { hot: [], cold: [] };
    /** The program's indices read a byte a page after all else is found good, their bytes
     * counted once: no lock is held and nothing written that a fault would leave half done. */
    const touchedLast = thread && elements !== undefined;
    /** @type {Part[]} */
    const parts = [
        ...far(thread ? threadPrologue('slow', width)
            : shape.dirty ? dirtyPrologue(shape.dirty, 'slow', width)
                : prologue('slow', fresh ? FLAG_SLOW_PATH | FLAG_DRAW_STALE : FLAG_SLOW_PATH,
                    width)),
        ...(thread ? [] : /** @type {Part[]} */ ([
            [0x83, 0xb9, ...imm32(SHADOW.COMMANDS), 0x00],       // cmp dword [ecx+disp], 0
            { jcc: 0x74, to: 'slow', near: true }])),            // je slow
        ...repeated.hot,
        ...(shape.repeats ? [{ label: 'general' }] : []),
        ...(touchedLast ? [] : touchedFirst(shape, sizes, argIndex, width)),
        // A device's; a thread's own context (OpenGL) is no other thread's.
        ...(thread ? [] : takeHeld(ECX, 'slow')),
        ...[...objectArgs].map(arg=>highAt(argIndex(arg), 'out')),
        ...commandChecks(shape, argIndex),
        // Before the mirror: the words as they were when the call was made.
        ...kept.hot,
        ...(arrays ? [
            [0x8b, 0x81, ...imm32(GL_BLOCK.ARRAYS)],             // mov eax, [ecx+ARRAYS]
            [0x85, 0x81, ...imm32(GL_BLOCK.CLIENT_ARRAYS)],      // test [ecx+CLIENT_ARRAYS], eax
            { jcc: 0x75, to: 'out', near: true },                // jnz out: one read late
        ] : []),
    ];
    /** What a call the routine does not take goes on to, and one that changes nothing. */
    const leaving = [
        { label: 'out' },
        ...(thread ? [] : [letHeldGo(ECX),                       // mov dword [ecx+HELD], 0
            countLeft(ECX, SHADOW.LEFT_CHECKS)]),                // lock inc dword [ecx+LEFT_CHECKS]
        { jcc: 0xeb, to: 'slow', near: true },                   // jmp slow
        // A mirror that found the call changes nothing (`storeState`): no record.
        ...(kept.hot.some(part=>'to' in part && part.to === 'same') ? [
            { label: 'same' },
            ...(thread ? [] : [letHeldGo(ECX)]),                 // lock and dword [ecx+HELD], 0
            [0x31, 0xc0],                                        // xor eax, eax
            retOf(first + popped),                               // ret 4*args (+4 for this)
        ] : []),
        ...kept.cold,
        ...repeated.cold,
    ];
    if (pointer < 0 && !elements && !indexed && rects.length === 0 && !shape.repeats)
    {
        // Nothing to copy or to keep: no register of the program's is needed.
        parts.push(...recordCode(slot, header, 'full'));
        for (let arg = 0; arg < args; arg++)
        {
            parts.push(
                arg < given ? argAt([0x8b], EDX, argIndex(arg))  // mov edx, [esp+entry+4i]
                    : [0x31, 0xd2],                              // xor edx, edx
                [0x89, 0x50, COMMAND.ARGS + 4 * arg]);           // mov [eax+8+4i], edx
        }
        parts.push(...wholeCode(header), ...flagged(ECX, 0));
        return routine(at, trap, [...parts,
            ...(thread ? [] : [letHeldGo(ECX)]),                 // lock and dword [ecx+HELD], 0
            [0x31, 0xc0],                                        // xor eax, eax
            retOf(first + popped),                               // ret 4*args (+4 for this)
            { label: 'full' },
            ...(thread ? [] : [letHeldGo(ECX),                   // lock and dword [ecx+HELD], 0
                countLeft(ECX, SHADOW.LEFT_FULL)]),              // lock inc dword [ecx+LEFT_FULL]
            { jcc: 0xeb, to: 'slow', near: true },               // jmp slow
            ...leaving], {}, width);
    }
    parts.push(...sizes);
    if (touchedLast)
    {
        parts.push(
            pointerAt(EAX, argIndex(elements.indices)),          // mov eax, [esp+indices]
            ...touchPages('', width, ECX),
            ...threadPrologue('slow', width).slice(0, 1));       // mov ecx, fs:[disp]
    }
    if (nullable === 'empty' && count)
    {
        // No pointer is no elements: a count with it is the host's to refuse.
        parts.push(
            { jcc: 0xeb, to: 'take' },                           // jmp take
            { label: 'none' },
            argAt([0x8b], EDX, argIndex(count.arg)),                // mov edx, [esp+entry+4c]
            [0x85, 0xd2],                                        // test edx, edx
            { jcc: 0x75, to: 'out' });                           // jnz out
    }
    else if (nullable)
    {
        // No pointer copies nothing, whatever the count says.
        parts.push(
            { jcc: 0xeb, to: 'take' },                           // jmp take
            { label: 'none' },
            [0x31, 0xd2]);                                       // xor edx, edx
    }
    parts.push(
        { label: 'take' },
        saveOf([EBX, ESI, EDI]),                                 // push ebx; push esi; push edi
        [0x89, 0xcb],                                            // mov ebx, ecx
        ...recordLength,
        { label: 'reserve' },
        [0x8b, 0x83, ...imm32(SHADOW.COMMAND_HEAD)],             // mov eax, [ebx+disp]
        [0x8d, 0x3c, 0x30],                                      // lea edi, [eax+esi]
        [0x3b, 0xbb, ...imm32(SHADOW.COMMAND_BYTES)],            // cmp edi, [ebx+disp]
        { jcc: 0x77, to: 'full', near: true },                   // ja full
        [0xf0, 0x0f, 0xb1, 0xbb, ...imm32(SHADOW.COMMAND_HEAD)], // lock cmpxchg [ebx+disp], edi
        { jcc: 0x75, to: 'reserve' },                            // jne reserve
        [0x03, 0x83, ...imm32(SHADOW.COMMANDS)],                 // add eax, [ebx+disp]
        [0x89, 0xc7],                                            // mov edi, eax
        [0xc7, 0x07, ...imm32(slot)]);                           // mov dword [edi], slot
    for (let arg = 0; arg < args; arg++)
    {
        const rect = rects.indexOf(arg);
        if (rect >= 0)
        {
            // Its copy's address, or none for none.
            parts.push(
                pointerAt(EAX, argIndex(arg), 3),                // mov eax, [esp+pushed+4r]
                testPointerOf(EAX),                              // test eax, eax
                { jcc: 0x74, to: `noRect${rect}` },              // jz noRect: it stays 0
                [0x8d, 0x87, ...imm32(header + RECT_BYTES * rect)], // lea eax, [edi+copy]
                { label: `noRect${rect}` });
        }
        else if (indexed && arg === indexed.indices)
        {
            parts.push([0x8d, 0x87, ...imm32(header)]);          // lea eax, [edi+header]
        }
        else if (indexed && arg === indexed.data)
        {
            // Past the indices, at the next whole dword.
            parts.push(
                ...indexBytesOf(indexed, argIndex, 3, 'at', true, width),
                [0x8d, 0x84, 0x17, ...imm32(header)]);           // lea eax, [edi+edx+header]
        }
        else if (arg === pointer && nullable)
        {
            parts.push(
                pointerAt(EAX, argIndex(arg), 3),                // mov eax, [esp+pushed+4p]
                testPointerOf(EAX),                              // test eax, eax
                { jcc: 0x74, to: 'null' },                       // jz null: it stays 0
                [0x8d, 0x87, ...imm32(header)],                  // lea eax, [edi+header]
                { label: 'null' });
        }
        else
        {
            parts.push(arg === pointer
                ? [0x8d, 0x87, ...imm32(header)]                 // lea eax, [edi+header]
                : argAt([0x8b], EAX, argIndex(arg), [], 3));        // mov eax, [esp+pushed+4i]
        }
        parts.push([0x89, 0x47, COMMAND.ARGS + 4 * arg]);        // mov [edi+8+4i], eax
    }
    if (pointer >= 0)
    {
        parts.push(
            [0x89, 0xf8],                                        // mov eax, edi
            pointerAt(ESI, argIndex(pointer), 3),                // mov esi, [esp+pushed+4p]
            [0x8d, 0xbf, ...imm32(header)],                      // lea edi, [edi+header]
            [0x89, 0xd1],                                        // mov ecx, edx
            [0xc1, 0xe9, second >= 0 ? 0x03 : 0x02],             // shr ecx, 2 or, of half, 3
            [0xf3, 0xa5],                                        // rep movsd
            ...(second >= 0 ? [
                pointerAt(ESI, argIndex(second), 3),             // mov esi, [esp+pushed+4s]
                [0x89, 0xd1],                                    // mov ecx, edx
                [0xc1, 0xe9, 0x03],                              // shr ecx, 3
                [0xf3, 0xa5],                                    // rep movsd
            ] : []),
            ...(ragged ? [
                [0x89, 0xd1],                                    // mov ecx, edx
                [0x83, 0xe1, 0x03],                              // and ecx, 3
                [0xf3, 0xa4],                                    // rep movsb
            ] : []),
            [0x89, 0xc7],                                        // mov edi, eax
            ...recordLength);
    }
    if (elements)
    {
        // The indices, none with an element buffer bound; never read past.
        parts.push(
            [0x89, 0xf8],                                        // mov eax, edi
            pointerAt(ESI, argIndex(elements.indices), 3),       // mov esi, [esp+pushed+4i]
            [0x8d, 0xbf, ...imm32(header)],                      // lea edi, [edi+header]
            [0x89, 0xd1],                                        // mov ecx, edx
            [0xc1, 0xe9, 0x02],                                  // shr ecx, 2
            [0xf3, 0xa5],                                        // rep movsd
            [0x89, 0xd1],                                        // mov ecx, edx
            [0x83, 0xe1, 0x03],                                  // and ecx, 3
            [0xf3, 0xa4],                                        // rep movsb
            [0x89, 0xc7],                                        // mov edi, eax
            ...recordLength);
    }
    if (indexed)
    {
        // The indices byte by byte, never read past; the vertices at the next whole dword;
        // and the record's length again, which the copies took ESI from.
        parts.push(
            ...indexBytesOf(indexed, argIndex, 3, 'copy', false, width),
            [0x89, 0xf8],                                        // mov eax, edi
            pointerAt(ESI, argIndex(indexed.indices), 3),        // mov esi, [esp+indices]
            [0x8d, 0xbf, ...imm32(header)],                      // lea edi, [edi+header]
            [0x89, 0xd1],                                        // mov ecx, edx
            [0xf3, 0xa4],                                        // rep movsb
            [0x83, 0xc2, 0x03],                                  // add edx, 3
            [0x83, 0xe2, 0xfc],                                  // and edx, -4
            [0x8d, 0xbc, 0x10, ...imm32(header)],                // lea edi, [eax+edx+header]
            pointerAt(ESI, argIndex(indexed.data), 3),           // mov esi, [esp+data]
            ...vertexBytesOf(indexed, ECX, argIndex, 3),         // ecx = the vertices' bytes
            [0xc1, 0xe9, 0x02],                                  // shr ecx, 2
            [0xf3, 0xa5],                                        // rep movsd
            [0x89, 0xc7],                                        // mov edi, eax
            ...vertexBytesOf(indexed, ESI, argIndex, 3),         // esi = the vertices' bytes
            [0x8d, 0xb4, 0x16, ...imm32(header)]);               // lea esi, [esi+edx+header]
    }
    rects.forEach((arg, rect)=>{
        parts.push(
            pointerAt(EAX, argIndex(arg), 3),                    // mov eax, [esp+pushed+4r]
            testPointerOf(EAX),                                  // test eax, eax
            { jcc: 0x74, to: `copied${rect}` },                  // jz copied
            ...[0, 4, 8, 12].flatMap(offset=>[
                [0x8b, 0x50, offset],                            // mov edx, [eax+o]
                [0x89, 0x57, header + RECT_BYTES * rect + offset], // mov [edi+copy+o], edx
            ]),
            { label: `copied${rect}` });
    });
    if (shape.repeats)
    {
        parts.push(...keepRepeatCode(shape.repeats, args));
    }
    // The length last, with `xchg`: an atomic store on several executors, so a
    // host that reads it with an atomic load finds the record's words, and the
    // bytes the program wrote before the call, there with it.
    parts.push([0x87, 0x77, COMMAND.BYTES]);                     // xchg [edi+4], esi
    parts.push(...flagged(EBX, 3));
    parts.push(
        ...(thread ? [] : [letHeldGo(EBX)]),                     // mov dword [ebx+HELD], 0
        restoreOf([EDI, ESI, EBX]),                              // pop edi; pop esi; pop ebx
        [0x31, 0xc0],                                            // xor eax, eax
        retOf(first + popped),                                   // ret 4*args (+4 for this)
        { label: 'full' },
        ...(thread ? [] : [letHeldGo(EBX),                       // mov dword [ebx+HELD], 0
            countLeft(EBX, SHADOW.LEFT_FULL)]),                  // lock inc dword [ebx+LEFT_FULL]
        restoreOf([EDI, ESI, EBX]),                              // pop edi; pop esi; pop ebx
        { jcc: 0xeb, to: 'slow', near: true },                   // jmp slow
        ...leaving);
    return routine(at, trap, parts, {}, width);
}

/**
 * A state's value, EDX, into its slot at `[ecx+eax*4+disp]` -- or, when the
 * slot holds it already and no state block applied in the ring may have left
 * the slot behind the device (`FLAG_STALE`), no record at all (`same`): the
 * call changes nothing, as a device that is not pure drops it. An Unreal
 * Engine 3 title set the same sampler and render states again before every
 * draw, three records in four, each one the host played.
 *
 *     test dword [ecx], FLAG_STALE
 *     jnz changed
 *     cmp [ecx+eax*4+disp], edx
 *     je same
 *   changed:
 *     mov [ecx+eax*4+disp], edx
 *
 * @param {number} disp
 */
const storeState = disp=>[
    [0xf7, 0x01, ...imm32(FLAG_STALE)],                          // test dword [ecx], 2
    { jcc: 0x75, to: 'changed' },                                // jnz changed
    [0x39, 0x94, 0x81, ...imm32(disp)],                          // cmp [ecx+eax*4+disp], edx
    { jcc: 0x74, to: 'same', near: true },                       // je same
    { label: 'changed' },
    [0x89, 0x94, 0x81, ...imm32(disp)],                          // mov [ecx+eax*4+disp], edx
];

/**
 * What a command routine for SetRenderState keeps in the block for
 * GetRenderState in the guest: the value, for a state the block holds; any
 * other state is the host's.
 */
export const RENDER_STATE_MIRROR = Object.freeze([
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+8]
    [0x3d, ...imm32(SHADOW.RENDER_STATE_COUNT)],                 // cmp eax, 256
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    [0x0f, 0xa3, 0x81, ...imm32(SHADOW.RENDER_STATE_VALID)],     // bt [ecx+disp], eax
    { jcc: 0x73, to: 'out', near: true },                        // jnc out: one the device refuses
    argAt([0x8b], EDX, 2),                                       // mov edx, [esp+12]
    ...storeState(SHADOW.RENDER_STATES),
]);

/** D3DCREATE_MIXED_VERTEXPROCESSING, in the block's behaviour flags (`SHADOW.CREATION`). */
export const D3DCREATE_MIXED_VERTEXPROCESSING = 0x80;

/**
 * The same for SetSoftwareVertexProcessing, whose argument is a BOOL. What the device does already
 * changes nothing, whatever the device; another answer is taken of one made for both alone, and of
 * the rest it is the host's to refuse.
 */
export const SOFTWARE_MIRROR = Object.freeze([
    [0x83, 0xb9, ...imm32(SHADOW.CREATION + 4), 0x00],           // cmp dword [ecx+disp], 0
    { jcc: 0x74, to: 'out', near: true },                        // je out: a block that holds none
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+8]
    [0xf7, 0xd8],                                                // neg eax
    [0x19, 0xc0],                                                // sbb eax, eax
    [0xf7, 0xd8],                                                // neg eax: 0 or 1
    [0x3b, 0x81, ...imm32(SHADOW.SOFTWARE)],                     // cmp eax, [ecx+disp]
    { jcc: 0x74, to: 'same', near: true },                       // je same
    [0xf7, 0x81, ...imm32(SHADOW.CREATION + 12),
        ...imm32(D3DCREATE_MIXED_VERTEXPROCESSING)],             // test dword [ecx+disp], mixed
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    [0x89, 0x81, ...imm32(SHADOW.SOFTWARE)],                     // mov [ecx+disp], eax
]);

/** The same for SetTransform: the matrix into its type's slot. */
export const TRANSFORM_MIRROR = Object.freeze([
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+8]
    [0x3d, ...imm32(WORLD_SLOT)],                                // cmp eax, 24
    { jcc: 0x72, to: 'low' },                                    // jb low
    [0x2d, ...imm32(WORLD_TYPE - WORLD_SLOT)],                   // sub eax, 232
    [0x3d, ...imm32(WORLD_SLOT)],                                // cmp eax, 24
    { jcc: 0x72, to: 'out', near: true },                        // jb out
    [0x3d, ...imm32(SHADOW.TRANSFORM_SLOTS)],                    // cmp eax, 28
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    { jcc: 0xeb, to: 'slot' },                                   // jmp slot
    { label: 'low' },
    // A type below WORLD that Direct3D 8 refuses is the host's to refuse.
    [0xba, ...imm32(ANSWERED_TRANSFORMS)],                       // mov edx, imm32
    [0x0f, 0xa3, 0xc2],                                          // bt edx, eax
    { jcc: 0x73, to: 'out', near: true },                        // jnc out
    { label: 'slot' },
    pointerAt(EDX, 2),                                           // mov edx, [esp+12]
    testPointerOf(EDX),                                          // test edx, edx
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    saveOf([ESI, EDI]),                                          // push esi; push edi
    movePointerOf(ESI, EDX),                                     // mov esi, edx
    [0x89, 0xc7],                                                // mov edi, eax
    [0xc1, 0xe7, 0x06],                                          // shl edi, 6
    [0x8d, 0xbc, 0x39, ...imm32(SHADOW.TRANSFORMS)],             // lea edi, [ecx+edi+disp]
    [0x89, 0xca],                                                // mov edx, ecx
    [0xb9, ...imm32(16)],                                        // mov ecx, 16
    [0xf3, 0xa5],                                                // rep movsd
    [0x89, 0xd1],                                                // mov ecx, edx
    restoreOf([EDI, ESI]),                                       // pop edi; pop esi
]);

/**
 * The same for Direct3D 7's SetTransform: its types are its own -- WORLD 1,
 * WORLD1..3 4..6, VIEW 2, PROJECTION 3, TEXTURE0..7 16..23 -- and each goes
 * into the slot of its number, as the shadow reads them back
 * (`transformType`); any other type is the host's to refuse.
 */
export const TRANSFORM_MIRROR_7 = Object.freeze([
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+8]
    [0x3d, ...imm32(WORLD_SLOT)],                                // cmp eax, 24
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    [0xba, ...imm32(TRANSFORMS_7)],                              // mov edx, imm32
    [0x0f, 0xa3, 0xc2],                                          // bt edx, eax
    { jcc: 0x73, to: 'out', near: true },                        // jnc out
    ...TRANSFORM_MIRROR.slice(TRANSFORM_MIRROR.findIndex(part=>'label' in part
        && part.label === 'slot') + 1),
]);

/** The same for SetViewport: the six dwords into the block. */
export const VIEWPORT_MIRROR = Object.freeze([
    pointerAt(EDX, 1),                                           // mov edx, [esp+8]
    testPointerOf(EDX),                                          // test edx, edx
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    saveOf([ESI, EDI]),                                          // push esi; push edi
    movePointerOf(ESI, EDX),                                     // mov esi, edx
    [0x8d, 0xb9, ...imm32(SHADOW.VIEWPORT)],                     // lea edi, [ecx+disp]
    [0x89, 0xca],                                                // mov edx, ecx
    [0xb9, ...imm32(6)],                                         // mov ecx, 6
    [0xf3, 0xa5],                                                // rep movsd
    [0x89, 0xd1],                                                // mov ecx, edx
    restoreOf([EDI, ESI]),                                       // pop edi; pop esi
]);

/** The same for Direct3D 9's SetScissorRect: the rectangle's four dwords into the block. */
export const SCISSOR_MIRROR = Object.freeze([
    pointerAt(EDX, 1),                                           // mov edx, [esp+8]
    testPointerOf(EDX),                                          // test edx, edx
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    saveOf([ESI, EDI]),                                          // push esi; push edi
    movePointerOf(ESI, EDX),                                     // mov esi, edx
    [0x8d, 0xb9, ...imm32(SHADOW.SCISSOR)],                      // lea edi, [ecx+disp]
    [0x89, 0xca],                                                // mov edx, ecx
    [0xb9, ...imm32(4)],                                         // mov ecx, 4
    [0xf3, 0xa5],                                                // rep movsd
    [0x89, 0xd1],                                                // mov ecx, edx
    restoreOf([EDI, ESI]),                                       // pop edi; pop esi
]);

/**
 * The same for a SetRenderTarget, after its checks have found the surface a
 * target with a block: the viewport a new target brings -- all of it, depths
 * 0 and 1 -- and the target's size, from the surface's description. The
 * surface is argument `at` (`argAt`): Direct3D 9's second, 8's first.
 * The pair GetRenderTarget answers with is the surface and the word it
 * counts in, the third of its interface's (`bridge/internal/vtable.js`): a
 * program saves and restores its target around every pass, and a pair left
 * for the host to say again sent each of those reads to the host, which
 * played the whole ring first. A surface counting nowhere leaves the pair to
 * the host.
 *
 * @param {number} at
 */
export const renderTargetMirror = at=>Object.freeze([
    [0x83, 0xa1, ...imm32(SHADOW.TARGETS_VALID), 0xfe],          // and dword [ecx+disp], ~1
    argAt([0x8b], EAX, at),                                      // mov eax, [esp+at]: the surface
    countAt(EAX, EAX),                                           // mov eax, [eax+8]: its count
    [0x85, 0xc0],                                                // test eax, eax
    { jcc: 0x74, to: 'targetHeld' },                             // jz targetHeld
    [0x89, 0x81, ...imm32(SHADOW.TARGETS + 4)],                  // mov [ecx+pair+4], eax
    argAt([0x8b], EAX, at),                                      // mov eax, [esp+at]
    [0x89, 0x81, ...imm32(SHADOW.TARGETS)],                      // mov [ecx+pair], eax
    [0x83, 0x89, ...imm32(SHADOW.TARGETS_VALID), 0x01],          // or dword [ecx+disp], 1
    { label: 'targetHeld' },
    argAt([0x8b], EAX, at),                                      // mov eax, [esp+at]: the surface
    blockAt(EAX, EAX),                                           // mov eax, [eax+4]: its block
    [0x8b, 0x90, ...imm32(SURFACE.DESC + 24)],                   // mov edx, [eax+Width]
    [0x89, 0x91, ...imm32(SHADOW.VIEWPORT + 8)],                 // mov [ecx+viewport W], edx
    [0x89, 0x91, ...imm32(SHADOW.TARGET_WIDTH)],                 // mov [ecx+target W], edx
    [0x8b, 0x90, ...imm32(SURFACE.DESC + 28)],                   // mov edx, [eax+Height]
    [0x89, 0x91, ...imm32(SHADOW.VIEWPORT + 12)],                // mov [ecx+viewport H], edx
    [0x89, 0x91, ...imm32(SHADOW.TARGET_HEIGHT)],                // mov [ecx+target H], edx
    [0xc7, 0x81, ...imm32(SHADOW.VIEWPORT), ...imm32(0)],        // X 0
    [0xc7, 0x81, ...imm32(SHADOW.VIEWPORT + 4), ...imm32(0)],    // Y 0
    [0xc7, 0x81, ...imm32(SHADOW.VIEWPORT + 16), ...imm32(0)],   // MinZ 0
    [0xc7, 0x81, ...imm32(SHADOW.VIEWPORT + 20), ...imm32(0x3f800000)], // MaxZ 1
    // Direct3D 9's scissor rectangle goes to the whole target with it.
    [0x8b, 0x90, ...imm32(SURFACE.DESC + 24)],                   // mov edx, [eax+Width]
    [0x89, 0x91, ...imm32(SHADOW.SCISSOR + 8)],                  // mov [ecx+scissor right], edx
    [0x8b, 0x90, ...imm32(SURFACE.DESC + 28)],                   // mov edx, [eax+Height]
    [0x89, 0x91, ...imm32(SHADOW.SCISSOR + 12)],                 // mov [ecx+scissor bottom], edx
    [0xc7, 0x81, ...imm32(SHADOW.SCISSOR), ...imm32(0)],         // left 0
    [0xc7, 0x81, ...imm32(SHADOW.SCISSOR + 4), ...imm32(0)],     // top 0
]);
/**
 * Direct3D 9's SetRenderTarget, of any of the device's four targets: the first as
 * `renderTargetMirror` keeps it, and only with a surface - none there is the host's to
 * refuse; the others, with a surface or none, change nothing the block mirrors. A game that
 * unset its second and third targets before every pass sent each to the host, which played
 * the whole ring first.
 */
export const RENDER_TARGET_MIRROR = Object.freeze([
    argAt([0x83], 7, 1, [0x00]),                                 // cmp dword [esp+8], 0: index
    { jcc: 0x75, to: 'otherTarget', near: true },                // jne otherTarget
    argAt([0x83], 7, 2, [0x00]),                                 // cmp dword [esp+12], 0
    { jcc: 0x74, to: 'out', near: true },                        // je out: the first needs one
    ...renderTargetMirror(2),
    { label: 'otherTarget' },
]);

/** `or dword [ecx+DRAWABLE], bits`. @param {number} bits */
const markDrawable = bits=>[0x83, 0x89, ...imm32(SHADOW.DRAWABLE), bits];
/** `and dword [ecx+DRAWABLE], ~bits`. @param {number} bits */
const unmarkDrawable = bits=>[0x83, 0xa1, ...imm32(SHADOW.DRAWABLE), ~bits & 0xff];
/**
 * STREAM as stream zero alone has it: the host may have set it for a declaration that reads
 * nothing of that stream, and what the next one reads the routine does not know.
 */
const streamByItself = Object.freeze([
    unmarkDrawable(DRAW.STREAM),
    [0x8b, 0x91, ...imm32(SHADOW.DRAWABLE)],                     // mov edx, [ecx+disp]
    [0x83, 0xe2, DRAW.STREAM_ZERO],                              // and edx, STREAM_ZERO
    [0xc1, 0xea, 4],                                             // shr edx, 4 (to STREAM)
    [0x09, 0x91, ...imm32(SHADOW.DRAWABLE)],                     // or [ecx+disp], edx
]);

/**
 * What Direct3D 9's StretchRect has to be for the guest to take it: two
 * surfaces with blocks, not the same one and not levels of one texture, both
 * render targets in the default pool; each rectangle none - its surface
 * whole - or within its surface and not empty (`rectWithin`); and a device
 * that records for one drawing elsewhere (`ELSEWHERE`), which copies or
 * stretches between two such surfaces on the GPU, whatever their sizes and
 * formats. The filter is the routine's `within`; the rectangles travel in the
 * record (`rects`).
 */
const STRETCH_SURFACES = Object.freeze([
    [0x83, 0xb9, ...imm32(SHADOW.ELSEWHERE), 0x00],              // cmp dword [ecx+disp], 0
    { jcc: 0x74, to: 'out', near: true },                        // je out
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+8]: the source
    [0x85, 0xc0],                                                // test eax, eax
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    blockAt(EAX, EAX),                                           // mov eax, [eax+4]: its block
    [0x85, 0xc0],                                                // test eax, eax
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    argAt([0x8b], EDX, 3),                                       // mov edx, [esp+16]: the target
    [0x85, 0xd2],                                                // test edx, edx
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    blockAt(EDX, EDX),                                           // mov edx, [edx+4]: its block
    [0x85, 0xd2],                                                // test edx, edx
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    [0x39, 0xd0],                                                // cmp eax, edx
    { jcc: 0x74, to: 'out', near: true },                        // je out: the same surface
    [0x83, 0x78, SURFACE.DESC + 12, 0x00],                       // cmp dword [eax+Pool], 0
    { jcc: 0x75, to: 'out', near: true },                        // jne out
    [0x83, 0x7a, SURFACE.DESC + 12, 0x00],                       // cmp dword [edx+Pool], 0
    { jcc: 0x75, to: 'out', near: true },                        // jne out
    [0xf7, 0x40, SURFACE.DESC + 8, ...imm32(D3DUSAGE_RENDERTARGET)], // test [eax+Usage], RT
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    [0xf7, 0x42, SURFACE.DESC + 8, ...imm32(D3DUSAGE_RENDERTARGET)], // test [edx+Usage], RT
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    [0x8b, 0x40, SURFACE.CONTAINER],                             // mov eax, [eax+CONTAINER]
    [0x85, 0xc0],                                                // test eax, eax
    { jcc: 0x74, to: 'stretchApart' },                           // jz apart
    [0x3b, 0x42, SURFACE.CONTAINER],                             // cmp eax, [edx+CONTAINER]
    { jcc: 0x74, to: 'out', near: true },                        // je out: one texture
    { label: 'stretchApart' },
]);

/**
 * Rectangle argument `rect` checked against surface argument `surface`
 * (`argAt`), as the device checks one: none is the whole surface; one
 * is taken only within it and not empty: left below right, right not past
 * the width, top below bottom, bottom not past the height, compared unsigned
 * as the host reads the words, so a negative edge is past every surface.
 *
 *     mov edx, [esp+rect]
 *     test edx, edx
 *     jz whole
 *     mov eax, [edx+8]            ; right
 *     cmp [edx], eax              ; left
 *     jae out
 *     mov eax, [edx+12]           ; bottom
 *     cmp [edx+4], eax            ; top
 *     jae out
 *     mov eax, [esp+surface]
 *     mov eax, [eax+4]            ; its block
 *     mov eax, [eax+Width]
 *     cmp [edx+8], eax
 *     ja out
 *     mov eax, [esp+surface]
 *     mov eax, [eax+4]
 *     mov eax, [eax+Height]
 *     cmp [edx+12], eax
 *     ja out
 *   whole:
 *
 * @param {number} rect @param {number} surface  argument indices
 * @param {string} whole  the label it ends at
 * @returns {Part[]}
 */
const rectWithin = (rect, surface, whole)=>[
    pointerAt(EDX, rect),                                        // mov edx, [esp+rect]
    testPointerOf(EDX),                                          // test edx, edx
    { jcc: 0x74, to: whole, near: true },                        // jz whole
    [0x8b, 0x42, 0x08],                                          // mov eax, [edx+8]
    [0x39, 0x02],                                                // cmp [edx], eax
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    [0x8b, 0x42, 0x0c],                                          // mov eax, [edx+12]
    [0x39, 0x42, 0x04],                                          // cmp [edx+4], eax
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    ...[[0x08, 24], [0x0c, 28]].flatMap(([edge, size])=>[
        argAt([0x8b], EAX, surface),                             // mov eax, [esp+surface]
        blockAt(EAX, EAX),                                       // mov eax, [eax+4]: its block
        [0x8b, 0x40, SURFACE.DESC + size],                       // mov eax, [eax+Width/Height]
        [0x39, 0x42, edge],                                      // cmp [edx+right/bottom], eax
        { jcc: 0x77, to: 'out', near: true },                    // ja out
    ]),
    { label: whole },
];

export const STRETCH_GUARD = Object.freeze([
    ...STRETCH_SURFACES,
    ...rectWithin(2, 1, 'sourceWhole'),
    ...rectWithin(4, 3, 'targetWhole'),
]);

/**
 * What Direct3D 9's UpdateTexture has to be for the guest to take it, so that the device takes it
 * too: two textures of this device with blocks, flat ones of one format, size and count of levels,
 * from system memory into the default pool, no level of the source locked. Both are said to be
 * named in the ring (`TEXTURE.SENT_AT`), which a lock of either then waits for.
 */
export const UPDATE_GUARD = Object.freeze(/** @type {Part[]} */ ([
    // cold: once, as the file is read.
    ...[[EAX, 1], [EDX, 2]].flatMap(([reg, index])=>[ // cold: the same
        argAt([0x8b], reg, index),                               // mov reg, [esp+index]
        [0x85, 0xc0 | reg << 3 | reg],                           // test reg, reg
        { jcc: 0x74, to: 'out', near: true },                    // jz out
        blockAt(reg, reg),                                       // mov reg, [reg+4]: its block
        [0x85, 0xc0 | reg << 3 | reg],                           // test reg, reg
        { jcc: 0x74, to: 'out', near: true },                    // jz out
        [0x39, 0x48 | reg, TEXTURE.DEVICE],                      // cmp [reg+DEVICE], ecx
        { jcc: 0x75, to: 'out', near: true },                    // jne out
    ]),
    [0x83, 0x78, TEXTURE.POOL, D3DPOOL.SYSTEMMEM],               // cmp dword [eax+POOL], 2
    { jcc: 0x75, to: 'out', near: true },                        // jne out
    [0x83, 0x7a, TEXTURE.POOL, D3DPOOL.DEFAULT],                 // cmp dword [edx+POOL], 0
    { jcc: 0x75, to: 'out', near: true },                        // jne out
    saveOf([EBX, ESI]),                                          // push ebx; push esi
    [0x8b, 0x58, TEXTURE.FORMAT],                                // mov ebx, [eax+FORMAT]
    [0x85, 0xdb],                                                // test ebx, ebx
    { jcc: 0x74, to: 'updateOut' },                              // jz updateOut
    // cold: once, as the file is read.
    ...[TEXTURE.FORMAT, TEXTURE.WIDTH, TEXTURE.HEIGHT,
        TEXTURE.LEVEL_COUNT].flatMap(word=>[ // cold: the same
        [0x8b, 0x58, word],                                      // mov ebx, [eax+word]
        [0x3b, 0x5a, word],                                      // cmp ebx, [edx+word]
        { jcc: 0x75, to: 'updateOut' },                          // jne updateOut
    ]),
    { label: 'updateLevel' },                                    // ebx: the count of levels
    [0x8b, 0x74, 0x98, TEXTURE.LOCKS - 4],                       // mov esi, [eax+ebx*4+LOCKS-4]
    [0x85, 0xf6],                                                // test esi, esi
    { jcc: 0x74, to: 'updateFree' },                             // jz updateFree
    [0x83, 0x7e, LEVEL.LOCKED, 0x00],                            // cmp dword [esi+LOCKED], 0
    { jcc: 0x75, to: 'updateOut' },                              // jne updateOut
    { label: 'updateFree' },
    [0x83, 0xeb, 0x01],                                          // sub ebx, 1
    { jcc: 0x75, to: 'updateLevel' },                            // jnz updateLevel
    [0x8b, 0x99, ...imm32(SHADOW.PLAYS)],                        // mov ebx, [ecx+PLAYS]
    [0x89, 0x58, TEXTURE.SENT_AT],                               // mov [eax+SENT_AT], ebx
    [0x89, 0x5a, TEXTURE.SENT_AT],                               // mov [edx+SENT_AT], ebx
    [0x83, 0x81, ...imm32(SHADOW.UPDATES), 0x01],                // add dword [ecx+UPDATES], 1
    restoreOf([ESI, EBX]),                                       // pop esi; pop ebx
    { jcc: 0xeb, to: 'updateTaken' },                            // jmp updateTaken
    { label: 'updateOut' },
    restoreOf([ESI, EBX]),                                       // pop esi; pop ebx
    { jcc: 0xeb, to: 'out', near: true },                        // jmp out
    { label: 'updateTaken' },
]));

/** Where `STRETCH_SURFACES` loads the target, and where it reads the source's texture. */
const STRETCH_TARGET = STRETCH_SURFACES.findIndex(part=>'argOp' in part && part.reg === EDX);
const STRETCH_CONTAINER = STRETCH_SURFACES.findIndex(part=>Array.isArray(part)
    && part[0] === 0x8b && part[1] === 0x40 && part[2] === SURFACE.CONTAINER);

/**
 * What Direct3D 8's CopyRects has to be for the guest to take it, as Direct3D
 * 9's StretchRect (`STRETCH_GUARD`): no rectangles, so the source travels
 * whole; two render targets in the default pool with blocks, not the same one
 * and not levels of one texture, of one format and one size -- a copy cannot
 * stretch -- and a device that records for one drawing elsewhere, which
 * copies between them on the GPU.
 */
export const COPY_GUARD_8 = Object.freeze([
    argAt([0x83], 7, 2, [0x00]),                                 // cmp dword [esp+12], 0
    { jcc: 0x75, to: 'out', near: true },                        // jne out: rectangles
    ...STRETCH_SURFACES.slice(0, STRETCH_TARGET),                 // ELSEWHERE, the source
    argAt([0x8b], EDX, 4),                                       // mov edx, [esp+20]: the target
    ...STRETCH_SURFACES.slice(STRETCH_TARGET + 1, STRETCH_CONTAINER), // its block, pools, usages
    // One format and one size, a word at a time: the source's block again in EAX.
    ...[0, 24, 28].flatMap(offset=>[
        argAt([0x8b], EAX, 1),                                   // mov eax, [esp+8]
        blockAt(EAX, EAX),                                       // mov eax, [eax+4]
        [0x8b, 0x40, SURFACE.DESC + offset],                     // mov eax, [eax+DESC+o]
        [0x3b, 0x42, SURFACE.DESC + offset],                     // cmp eax, [edx+DESC+o]
        { jcc: 0x75, to: 'out', near: true },                    // jne out
    ]),
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+8]
    blockAt(EAX, EAX),                                           // mov eax, [eax+4]
    [0x8b, 0x40, SURFACE.CONTAINER],                             // mov eax, [eax+CONTAINER]
    [0x85, 0xc0],                                                // test eax, eax
    { jcc: 0x74, to: 'copyApart' },                              // jz apart
    [0x3b, 0x42, SURFACE.CONTAINER],                             // cmp eax, [edx+CONTAINER]
    { jcc: 0x74, to: 'out', near: true },                        // je out: one texture
    { label: 'copyApart' },
]);

/**
 * The same for a depth surface set -- Direct3D 9's SetDepthStencilSurface,
 * 8's SetRenderTarget -- after its checks have found the surface a depth
 * surface with a block, or none: whether a depth surface is set and whether
 * it holds a stencil, which Clear's checks read; and the pair
 * GetDepthStencilSurface answers with, as `renderTargetMirror` writes the
 * target's: the surface and its count's word, or zeros for none. The surface
 * is argument `at` (`argAt`).
 *
 * @param {number} at
 */
export const depthStencilMirror = at=>Object.freeze([
    [0x83, 0xa1, ...imm32(SHADOW.TARGETS_VALID), 0xfd],          // and dword [ecx+disp], ~2
    argAt([0x8b], EAX, at),                                      // mov eax, [esp+at]: the surface
    [0x85, 0xc0],                                                // test eax, eax
    { jcc: 0x74, to: 'depthPair' },                              // jz depthPair: none, zeros
    countAt(EAX, EAX),                                           // mov eax, [eax+8]: its count
    [0x85, 0xc0],                                                // test eax, eax
    { jcc: 0x74, to: 'depthHeld' },                              // jz depthHeld
    { label: 'depthPair' },
    [0x89, 0x81, ...imm32(SHADOW.TARGETS + 12)],                 // mov [ecx+pair+4], eax
    argAt([0x8b], EAX, at),                                      // mov eax, [esp+at]
    [0x89, 0x81, ...imm32(SHADOW.TARGETS + 8)],                  // mov [ecx+pair], eax
    [0x83, 0x89, ...imm32(SHADOW.TARGETS_VALID), 0x02],          // or dword [ecx+disp], 2
    { label: 'depthHeld' },
    unmarkDrawable(DRAW.DEPTH | DRAW.STENCIL),
    argAt([0x8b], EAX, at),                                      // mov eax, [esp+at]: the surface
    [0x85, 0xc0],                                                // test eax, eax
    { jcc: 0x74, to: 'depth' },                                  // jz depth
    markDrawable(DRAW.DEPTH),
    blockAt(EAX, EAX),                                           // mov eax, [eax+4]: its block
    [0x81, 0xb8, ...imm32(SURFACE.DESC), ...imm32(D3DFMT_D24S8)], // cmp [eax+Format], D24S8
    { jcc: 0x75, to: 'depth' },                                  // jne depth
    markDrawable(DRAW.STENCIL),
    { label: 'depth' },
]);
export const DEPTH_STENCIL_MIRROR = depthStencilMirror(1);

/**
 * The same for SetSamplerState: the value into its sampler's slot. A sampler
 * or a type past the block is the host's.
 */
export const SAMPLER_STATE_MIRROR = Object.freeze([
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+8]
    [0x3d, ...imm32(SHADOW.SAMPLER_COUNT)],                      // cmp eax, 16
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    argAt([0x8b], EDX, 2),                                       // mov edx, [esp+12]
    [0x81, 0xfa, ...imm32(SHADOW.SAMPLER_STATE_STRIDE)],         // cmp edx, 16
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    [0xc1, 0xe0, 0x04],                                          // shl eax, 4
    [0x01, 0xd0],                                                // add eax, edx
    argAt([0x8b], EDX, 3),                                       // mov edx, [esp+16]
    ...storeState(SHADOW.SAMPLER_STATES),
]);

/**
 * What a viewport must be for Direct3D 9 to take it: a width and a height, and
 * a corner that is not negative. It may reach past the target.
 */
export const VIEWPORT_GUARD_9 = Object.freeze([
    pointerAt(EDX, 1),                                           // mov edx, [esp+8]
    testPointerOf(EDX),                                          // test edx, edx
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    [0x83, 0x3a, 0x00],                                          // cmp dword [edx], 0
    { jcc: 0x7c, to: 'out', near: true },                        // jl out
    [0x83, 0x7a, 0x04, 0x00],                                    // cmp dword [edx+4], 0
    { jcc: 0x7c, to: 'out', near: true },                        // jl out
    [0x83, 0x7a, 0x08, 0x00],                                    // cmp dword [edx+8], 0
    { jcc: 0x74, to: 'out', near: true },                        // je out
    [0x83, 0x7a, 0x0c, 0x00],                                    // cmp dword [edx+12], 0
    { jcc: 0x74, to: 'out', near: true },                        // je out
]);

/** And for Direct3D 8, which takes only a viewport within the render target. */
export const VIEWPORT_GUARD_8 = Object.freeze([
    ...VIEWPORT_GUARD_9,
    [0x8b, 0x42, 0x08],                                          // mov eax, [edx+8]
    [0x03, 0x02],                                                // add eax, [edx]
    { jcc: 0x72, to: 'out', near: true },                        // jc out
    [0x3b, 0x81, ...imm32(SHADOW.TARGET_WIDTH)],                 // cmp eax, [ecx+disp]
    { jcc: 0x77, to: 'out', near: true },                        // ja out
    [0x8b, 0x42, 0x0c],                                          // mov eax, [edx+12]
    [0x03, 0x42, 0x04],                                          // add eax, [edx+4]
    { jcc: 0x72, to: 'out', near: true },                        // jc out
    [0x3b, 0x81, ...imm32(SHADOW.TARGET_HEIGHT)],                // cmp eax, [ecx+disp]
    { jcc: 0x77, to: 'out', near: true },                        // ja out
]);

/**
 * What a light must be for Direct3D 7 to take it: of a type there is, and with
 * no negative constant attenuation unless it is a direction, which has none.
 */
export const LIGHT_GUARD_7 = Object.freeze([
    pointerAt(EDX, 2),                                           // mov edx, [esp+12]
    testPointerOf(EDX),                                          // test edx, edx
    { jcc: 0x74, to: 'out', near: true },                        // jz out
    [0x8b, 0x02],                                                // mov eax, [edx]
    [0x83, 0xe8, 0x01],                                          // sub eax, POINT
    [0x83, 0xf8, 0x02],                                          // cmp eax, DIRECTIONAL-POINT
    { jcc: 0x77, to: 'out', near: true },                        // ja out
    { jcc: 0x74, to: 'lit' },                                    // je lit
    [0x81, 0x7a, 0x54, ...imm32(0x80000000)],                    // cmp dword [edx+84], -0.0
    { jcc: 0x77, to: 'out', near: true },                        // ja out
    { label: 'lit' },
]);

/**
 * What the routines that change the state a draw needs keep in the block for
 * the draws' routines (`SHADOW.DRAWABLE`): the same answer the device would
 * give, from the arguments the call carries. The host writes what the device
 * holds after each of its own entries, so a call it made is accounted for too.
 */
export const DRAWABLE_MIRRORS = Object.freeze({
    /** BeginScene: in a scene. */
    BeginScene: Object.freeze([markDrawable(DRAW.SCENE)]),
    /** EndScene: out of it. */
    EndScene: Object.freeze([unmarkDrawable(DRAW.SCENE)]),
    /**
     * Direct3D 9's SetFVF: no format changes nothing; any other is a format a
     * draw reads if it has a position.
     */
    SetFVF: Object.freeze([
        argAt([0x8b], EAX, 1),                                   // mov eax, [esp+8]
        [0x85, 0xc0],                                            // test eax, eax
        { jcc: 0x74, to: 'drawn' },                              // jz drawn
        unmarkDrawable(DRAW.DECLARED),
        ...streamByItself,
        [0xa8, 0x0e],                                            // test al, XYZ|XYZRHW|...
        { jcc: 0x74, to: 'drawn' },                              // jz drawn
        markDrawable(DRAW.DECLARED),
        { label: 'drawn' },
    ]),
    /** SetVertexDeclaration: a declaration is one a draw reads, none is none. */
    SetVertexDeclaration: Object.freeze([
        unmarkDrawable(DRAW.DECLARED),
        ...streamByItself,
        argAt([0x83], 7, 1, [0x00]),                             // cmp dword [esp+8], 0
        { jcc: 0x74, to: 'drawn' },                              // je drawn
        markDrawable(DRAW.DECLARED),
        { label: 'drawn' },
    ]),
    /**
     * Direct3D 8's SetVertexShader: a shader's handle, or a format with a
     * position, is something a draw reads.
     */
    SetVertexShader8: Object.freeze([
        unmarkDrawable(DRAW.DECLARED),
        argAt([0x8b], EAX, 1),                                   // mov eax, [esp+8]
        [0xa9, ...imm32(D3DFVF_RESERVED0)],                      // test eax, RESERVED0
        { jcc: 0x75, to: 'declared' },                           // jnz declared
        [0xa8, 0x0e],                                            // test al, 0x0e
        { jcc: 0x74, to: 'drawn' },                              // jz drawn
        { label: 'declared' },
        markDrawable(DRAW.DECLARED),
        { label: 'drawn' },
    ]),
    /**
     * Direct3D 9's SetStreamSource: stream zero is drawn from when it has a
     * buffer, a stride and an offset whose remainder past whole strides is a
     * whole number of four bytes, where WebGPU can bind a vertex buffer.
     */
    SetStreamSource9: Object.freeze([
        argAt([0x83], 7, 1, [0x00]),                             // cmp dword [esp+8], 0
        { jcc: 0x75, to: 'drawn' },                              // jne drawn
        unmarkDrawable(DRAW.STREAM | DRAW.STREAM_ZERO),
        argAt([0x83], 7, 2, [0x00]),                             // cmp dword [esp+12], 0
        { jcc: 0x74, to: 'drawn' },                              // je drawn
        argAt([0x83], 7, 4, [0x00]),                             // cmp dword [esp+20], 0
        { jcc: 0x74, to: 'drawn' },                              // je drawn
        argAt([0x8b], EAX, 3),                                   // mov eax, [esp+16]
        [0x31, 0xd2],                                            // xor edx, edx
        argAt([0xf7], 6, 4),                                     // div dword [esp+20]
        [0xf6, 0xc2, 0x03],                                      // test dl, 3
        { jcc: 0x75, to: 'drawn' },                              // jnz drawn
        markDrawable(DRAW.STREAM | DRAW.STREAM_ZERO),
        { label: 'drawn' },
    ]),
    /** Direct3D 8's: stream zero is drawn from when it has a buffer. */
    SetStreamSource8: Object.freeze([
        argAt([0x83], 7, 1, [0x00]),                             // cmp dword [esp+8], 0
        { jcc: 0x75, to: 'drawn' },                              // jne drawn
        unmarkDrawable(DRAW.STREAM),
        argAt([0x83], 7, 2, [0x00]),                             // cmp dword [esp+12], 0
        { jcc: 0x74, to: 'drawn' },                              // je drawn
        markDrawable(DRAW.STREAM),
        { label: 'drawn' },
    ]),
    /** SetIndices: an index buffer, or none. */
    SetIndices: Object.freeze([
        unmarkDrawable(DRAW.INDEXED),
        argAt([0x83], 7, 1, [0x00]),                             // cmp dword [esp+8], 0
        { jcc: 0x74, to: 'drawn' },                              // je drawn
        markDrawable(DRAW.INDEXED),
        { label: 'drawn' },
    ]),
    /** A draw from the program's memory leaves stream zero unset; the indices stay. */
    DrawPrimitiveUP: Object.freeze([unmarkDrawable(DRAW.STREAM | DRAW.STREAM_ZERO)]),
    /** An indexed one leaves both unset, as the device does. */
    DrawIndexedPrimitiveUP: Object.freeze([
        unmarkDrawable(DRAW.STREAM | DRAW.STREAM_ZERO | DRAW.INDEXED)]),
});

/**
 * The same for SetTextureStageState, given the types the version has: the
 * value into its stage's slot. A stage past the block, or a type it does not
 * hold, is the host's.
 *
 * @param {number} types
 */
export const stageStateMirror = types=>[
    argAt([0x8b], EAX, 2),                                       // mov eax, [esp+12]
    [0x3d, ...imm32(SHADOW.STAGE_STATE_STRIDE)],                 // cmp eax, 32
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    [0xba, ...imm32(types)],                                     // mov edx, imm32
    [0x0f, 0xa3, 0xc2],                                          // bt edx, eax
    { jcc: 0x73, to: 'out', near: true },                        // jnc out
    argAt([0x8b], EAX, 1),                                       // mov eax, [esp+8]
    [0x3d, ...imm32(SHADOW.STAGE_COUNT)],                        // cmp eax, 8
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    [0xc1, 0xe0, 0x05],                                          // shl eax, 5
    argAt([0x03], EAX, 2),                                       // add eax, [esp+12]
    argAt([0x8b], EDX, 3),                                       // mov edx, [esp+16]
    ...storeState(SHADOW.STAGE_STATES),
];


/**
 * EAX = the bit (`GL_ARRAY_BIT`) of the client-active unit's texture coordinates; a unit
 * past them is the host's.
 */
const unitBit = Object.freeze([
    [0x8b, 0x81, ...imm32(GL_BLOCK.CLIENT_UNIT)],                // mov eax, [ecx+CLIENT_UNIT]
    [0x83, 0xf8, GL_ARRAY_BIT.GENERICS - GL_ARRAY_BIT.TEXTURE],  // cmp eax, units
    { jcc: 0x73, to: 'out', near: true },                        // jae out
    [0x83, 0xc0, GL_ARRAY_BIT.TEXTURE],                          // add eax, TEXTURE
]);

/** EAX = the bit of the generic attribute the first argument names; one past them is the host's. */
const genericBit = Object.freeze([
    argAt([0x8b], EAX, 0),                                       // mov eax, [esp+4]
    [0x83, 0xf8, GL_ARRAY_BIT.GENERICS],                         // cmp eax, GENERICS
    { jcc: 0x73, to: 'out', near: true },                        // jae out
]);

/** @param {number} bit @returns {Part[]} EAX = a fixed array's bit */
const fixedBit = bit=>[[0xb8, ...imm32(bit)]];                   // mov eax, bit

/** The arrays glEnableClientState names by a capability, but the texture coordinates'. */
const CAPABILITY_BITS = Object.freeze([[GL.VERTEX_ARRAY, 0], [GL.NORMAL_ARRAY, 2],
    [GL.COLOR_ARRAY, 3], [GL.SECONDARY_COLOR_ARRAY, 4], [GL.FOG_COORDINATE_ARRAY, 5],
    [GL.EDGE_FLAG_ARRAY, GL_ARRAY_BIT.EDGE_FLAG], [GL.INDEX_ARRAY, GL_ARRAY_BIT.INDEX]]);

/** EAX = the bit of the array the first argument names as a capability; another is the host's. */
const capabilityBit = Object.freeze([
    argAt([0x8b], EDX, 0),                                       // mov edx, [esp+4]
    [0x81, 0xfa, ...imm32(GL.TEXTURE_COORD_ARRAY)],              // cmp edx, TEXTURE_COORD_ARRAY
    { jcc: 0x74, to: 'unit', near: true },                       // je unit
    ...CAPABILITY_BITS.flatMap(([capability, bit])=>[
        [0xb8, ...imm32(bit)],                                   // mov eax, bit
        [0x81, 0xfa, ...imm32(capability)],                      // cmp edx, capability
        { jcc: 0x74, to: 'named', near: true }]),                // je named
    { jcc: 0xeb, to: 'out', near: true },                        // jmp out
    { label: 'unit' },
    ...unitBit,
    { label: 'named' },
]);

/**
 * An array's pointer set: the array reads the program's memory when no array buffer is bound, as
 * the context takes its buffer then. One of the kind, size, type and stride the array has now is
 * no error, as that was none (`wordsSettled` puts back what a refused call left): the address
 * alone is written, and a buffer for a buffer. The call's address is its last argument.
 *
 * @param {number | readonly Part[]} array  its bit, or what leaves it in EAX
 * @param {number} kind  of `GL_POINTERS.KIND` @param {number} args  how many the call has
 * @returns {(proved: Roads) => Roads}
 */
const pointerMirror = (array, kind, args)=>{
    const fixed = typeof array === 'number';
    const bit = fixed ? fixedBit(array) : array;
    const shift = Math.log2(GL_POINTERS.WORDS * 4);
    /** `op reg, [the array's word]`. @param {number[]} op @param {number} reg @param {number} word */
    const at = (op, reg, word)=>(fixed
        ? [...op, 0x81 | reg << 3, ...imm32(GL_POINTERS.AT + (array << shift) + 4 * word)]
        : [...op, 0x84 | reg << 3, 0x01, ...imm32(GL_POINTERS.AT + 4 * word)]);
    const BUFFER = GL_POINTERS.BUFFER;
    const FIRST = GL_POINTERS.ARGUMENTS;
    const place = fixed ? [] : [...bit, [0xc1, 0xe0, shift]];    // shl eax, log2 of its bytes
    return proved=>({ hot: [
        [0x83, 0xb9, ...imm32(GL_BLOCK.PRIMITIVE), 0x00],        // cmp dword [ecx+PRIMITIVE], 0
        { jcc: 0x75, to: 'out', near: true },                    // jne out
        ...place,
        [...at([0x83], 7, 0), kind],                             // cmp dword [array], kind
        { jcc: 0x75, to: 'otherwise', near: true },              // jne otherwise
        ...Array.from({ length: args - 1 }, (_, arg)=>/** @type {Part[]} */ ([
            argAt([0x8b], EDX, arg),                             // mov edx, [esp+arg]
            at([0x3b], EDX, FIRST + arg),                        // cmp edx, [array+arg]
            { jcc: 0x75, to: 'otherwise', near: true },          // jne otherwise
        ])).flat(),
        argAt([0x8b], EDX, args - 1),                            // mov edx, [esp+address]
        at([0x89], EDX, FIRST + args - 1),                       // mov [array+address], edx
        [0x8b, 0x91, ...imm32(GL_BLOCK.ARRAY_BUFFER)],           // mov edx, [ecx+ARRAY_BUFFER]
        at([0x3b], EDX, BUFFER),                                 // cmp edx, [array+BUFFER]
        { jcc: 0x74, to: 'pointed', near: true },                // je pointed
        [0x85, 0xd2],                                            // test edx, edx
        { jcc: 0x74, to: 'sourced', near: true },                // je sourced
        [...at([0x83], 7, BUFFER), 0x00],                        // cmp dword [array+BUFFER], 0
        { jcc: 0x74, to: 'sourced', near: true },                // je sourced
        at([0x89], EDX, BUFFER),                                 // mov [array+BUFFER], edx
        { label: 'pointed' },
    ], cold: [
        { label: 'otherwise' },
        ...proved.hot,
        ...place,
        [...at([0xc7], 0, 0), ...imm32(kind)],                   // mov dword [array], kind
        ...Array.from({ length: args }, (_, arg)=>/** @type {Part[]} */ ([
            argAt([0x8b], EDX, arg),                             // mov edx, [esp+arg]
            at([0x89], EDX, FIRST + arg),                        // mov [array+arg], edx
        ])).flat(),
        { label: 'sourced' },
        [0x8b, 0x91, ...imm32(GL_BLOCK.ARRAY_BUFFER)],           // mov edx, [ecx+ARRAY_BUFFER]
        at([0x89], EDX, BUFFER),                                 // mov [array+BUFFER], edx
        ...bit,
        [0x8b, 0x91, ...imm32(GL_BLOCK.CLIENT_ARRAYS)],          // mov edx, [ecx+CLIENT_ARRAYS]
        [0x0f, 0xab, 0xc2],                                      // bts edx, eax
        [0x83, 0xb9, ...imm32(GL_BLOCK.ARRAY_BUFFER), 0x00],     // cmp dword [ecx+disp], 0
        { jcc: 0x74, to: 'client' },                             // je client
        [0x0f, 0xb3, 0xc2],                                      // btr edx, eax
        { label: 'client' },
        [0x89, 0x91, ...imm32(GL_BLOCK.CLIENT_ARRAYS)],          // mov [ecx+CLIENT_ARRAYS], edx
        { jcc: 0xeb, to: 'pointed', near: true },                // jmp pointed
        ...proved.cold,
    ] });
};

/**
 * An array enabled or disabled.
 *
 * @param {readonly Part[]} bit  EAX = the array's bit @param {boolean} on
 * @returns {Part[]}
 */
const enableMirror = (bit, on)=>[
    ...bit,
    [0x8b, 0x91, ...imm32(GL_BLOCK.ARRAYS)],                     // mov edx, [ecx+ARRAYS]
    [0x0f, on ? 0xab : 0xb3, 0xc2],                              // bts / btr edx, eax
    [0x89, 0x91, ...imm32(GL_BLOCK.ARRAYS)],                     // mov [ecx+ARRAYS], edx
];

/**
 * What the OpenGL routines that change what a draw's routine checks
 * (`GL_BLOCK`) keep of it, by entry point: as the context takes a call it does
 * not refuse. The host writes the context's own after each of its entries
 * (`drawSources`), so a call it made or refused is accounted for there.
 */
export const GL_MIRRORS = Object.freeze({
    /** A message with a function of the program's to show it to is the host's, which calls it. */
    unheard: Object.freeze([
        [0x83, 0xb9, ...imm32(GL_DEBUG_CALLBACK), 0x00],         // cmp dword [ecx+disp], 0
        { jcc: 0x75, to: 'out', near: true },                    // jne out
    ]),
    /** The array and element buffer bindings; another target changes neither. */
    bind: Object.freeze([
        argAt([0x8b], EAX, 0),                                   // mov eax, [esp+4]
        argAt([0x8b], EDX, 1),                                   // mov edx, [esp+8]
        [0x3d, ...imm32(GL.ARRAY_BUFFER)],                       // cmp eax, ARRAY_BUFFER
        { jcc: 0x75, to: 'elements' },                           // jne elements
        [0x89, 0x91, ...imm32(GL_BLOCK.ARRAY_BUFFER)],           // mov [ecx+ARRAY_BUFFER], edx
        { jcc: 0xeb, to: 'bound' },                              // jmp bound
        { label: 'elements' },
        [0x3d, ...imm32(GL.ELEMENT_ARRAY_BUFFER)],               // cmp eax, ELEMENT_ARRAY_BUFFER
        { jcc: 0x75, to: 'others' },                             // jne others
        [0x89, 0x91, ...imm32(GL_BLOCK.ELEMENT_BUFFER)],         // mov [ecx+ELEMENT_BUFFER], edx
        { jcc: 0xeb, to: 'bound' },                              // jmp bound
        { label: 'others' },
        // One to unpack from: what the program's pixels are is the host's to say after.
        [0x3d, ...imm32(GL.PIXEL_UNPACK_BUFFER)],                // cmp eax, PIXEL_UNPACK_BUFFER
        { jcc: 0x75, to: 'bound' },                              // jne bound
        [0xc7, 0x81, ...imm32(GL_BOUND.UNPACK_OTHER), ...imm32(1)], // mov dword [ecx+disp], 1
        [0x85, 0xd2],                                            // test edx, edx
        { jcc: 0x74, to: 'out', near: true },                    // jz out
        { label: 'bound' },
    ]),
    /** What goes on to the call's own guest code, its proof kept. */
    further: Object.freeze([{ jcc: 0xeb, to: 'out', near: true }]), // jmp out
    /** The rows' alignment and length; the pack's are no one's here, and the rest is the host's. */
    pixelStore: Object.freeze([
        argAt([0x8b], EAX, 0),                                   // mov eax, [esp+4]
        argAt([0x8b], EDX, 1),                                   // mov edx, [esp+8]
        [0x3d, ...imm32(GL.UNPACK_ALIGNMENT)],                   // cmp eax, UNPACK_ALIGNMENT
        { jcc: 0x75, to: 'length' },                             // jne length
        [0x89, 0x91, ...imm32(GL_BOUND.UNPACK_ALIGNMENT)],       // mov [ecx+disp], edx
        { jcc: 0xeb, to: 'said' },                               // jmp said
        { label: 'length' },
        [0x3d, ...imm32(GL.UNPACK_ROW_LENGTH)],                  // cmp eax, UNPACK_ROW_LENGTH
        { jcc: 0x75, to: 'packed' },                             // jne packed
        [0x89, 0x91, ...imm32(GL_BOUND.UNPACK_ROW)],             // mov [ecx+disp], edx
        { jcc: 0xeb, to: 'said' },                               // jmp said
        { label: 'packed' },
        [0x2d, ...imm32(GL.PACK_SWAP_BYTES)],                    // sub eax, PACK_SWAP_BYTES
        [0x83, 0xf8, GL.PACK_ALIGNMENT - GL.PACK_SWAP_BYTES],    // cmp eax, the last of them
        { jcc: 0x77, to: 'out', near: true },                    // ja out
        { label: 'said' },
    ]),
    /** The active unit: one of those the block holds is no error, and one past them leaves it. */
    activeUnit: (/** @type {Roads} */ proved)=>({ hot: [
        [0x83, 0xb9, ...imm32(GL_BLOCK.PRIMITIVE), 0x00],        // cmp dword [ecx+PRIMITIVE], 0
        { jcc: 0x75, to: 'out', near: true },                    // jne out
        argAt([0x8b], EAX, 0),                                   // mov eax, [esp+4]
        [0x2d, ...imm32(GL.TEXTURE0)],                           // sub eax, TEXTURE0
        [0x83, 0xf8, GL_UNITS],                                  // cmp eax, units
        { jcc: 0x73, to: 'past', near: true },                   // jae past
        [0x89, 0x81, ...imm32(GL_BOUND.ACTIVE_UNIT)],            // mov [ecx+ACTIVE_UNIT], eax
        { label: 'chosen' },
    ], cold: [
        { label: 'past' },
        ...proved.hot,
        { jcc: 0xeb, to: 'chosen', near: true },                 // jmp chosen
        ...proved.cold,
    ] }),
    /** The active unit's texture of a target; a target there is not is the host's to refuse. */
    texture: Object.freeze([
        argAt([0x8b], EAX, 0),                                   // mov eax, [esp+4]
        [0x8b, 0x91, ...imm32(GL_BOUND.ACTIVE_UNIT)],            // mov edx, [ecx+ACTIVE_UNIT]
        [0xc1, 0xe2, Math.log2(GL_UNIT_WORDS)],                  // shl edx, log2 of a unit's words
        ...GL_TEXTURE_SLOTS.flatMap(target=>/** @type {Part[]} */ ([
            [0x3d, ...imm32(target)],                            // cmp eax, target
            { jcc: 0x74, to: 'slot', near: true },               // je slot
            [0xff, 0xc2],                                        // inc edx
        ])),
        { jcc: 0xeb, to: 'out', near: true },                    // jmp out
        { label: 'slot' },
        argAt([0x8b], EAX, 1),                                   // mov eax, [esp+8]
        [0x89, 0x84, 0x91, ...imm32(GL_BOUND.TEXTURES)],         // mov [ecx+edx*4+disp], eax
    ]),
    assemblyProgram: Object.freeze([
        argAt([0x8b], EAX, 0),                                   // mov eax, [esp+4]
        argAt([0x8b], EDX, 1),                                   // mov edx, [esp+8]
        [0x3d, ...imm32(GL.VERTEX_PROGRAM_ARB)],                 // cmp eax, VERTEX_PROGRAM_ARB
        { jcc: 0x75, to: 'fragment' },                           // jne fragment
        [0x89, 0x91, ...imm32(GL_BOUND.VERTEX_PROGRAM)],         // mov [ecx+disp], edx
        { label: 'fragment' },
        [0x3d, ...imm32(GL.FRAGMENT_PROGRAM_ARB)],               // cmp eax, FRAGMENT_PROGRAM_ARB
        { jcc: 0x75, to: 'other' },                              // jne other
        [0x89, 0x91, ...imm32(GL_BOUND.FRAGMENT_PROGRAM)],       // mov [ecx+disp], edx
        { label: 'other' },
    ]),
    matrixMode: Object.freeze([
        argAt([0x8b], EAX, 0),                                   // mov eax, [esp+4]
        [0x89, 0x81, ...imm32(GL_BOUND.MATRIX_MODE)],            // mov [ecx+MATRIX_MODE], eax
    ]),
    /** The client-active unit; one past the units is the host's. */
    clientUnit: Object.freeze([
        argAt([0x8b], EAX, 0),                                   // mov eax, [esp+4]
        [0x2d, ...imm32(GL.TEXTURE0)],                           // sub eax, TEXTURE0
        [0x83, 0xf8, GL_ARRAY_BIT.GENERICS - GL_ARRAY_BIT.TEXTURE], // cmp eax, units
        { jcc: 0x73, to: 'out', near: true },                    // jae out
        [0x89, 0x81, ...imm32(GL_BLOCK.CLIENT_UNIT)],            // mov [ecx+CLIENT_UNIT], eax
    ]),
    vertexPointer: pointerMirror(0, GL_POINTERS.KIND.VERTEX, 4),
    normalPointer: pointerMirror(2, GL_POINTERS.KIND.NORMAL, 3),
    colorPointer: pointerMirror(3, GL_POINTERS.KIND.COLOR, 4),
    texCoordPointer: pointerMirror(unitBit, GL_POINTERS.KIND.TEXTURE, 4),
    attribPointer: pointerMirror(genericBit, GL_POINTERS.KIND.GENERIC, 6),
    enableClientState: Object.freeze(enableMirror(capabilityBit, true)),
    disableClientState: Object.freeze(enableMirror(capabilityBit, false)),
    enableAttrib: Object.freeze(enableMirror(genericBit, true)),
    disableAttrib: Object.freeze(enableMirror(genericBit, false)),
    program: Object.freeze([
        argAt([0x8b], EAX, 0),                                   // mov eax, [esp+4]
        [0x89, 0x81, ...imm32(GL_BLOCK.PROGRAM)],                // mov [ecx+PROGRAM], eax
    ]),
    /** GL_FRAMEBUFFER binds both. */
    framebuffer: Object.freeze([
        argAt([0x8b], EAX, 0),                                   // mov eax, [esp+4]
        argAt([0x8b], EDX, 1),                                   // mov edx, [esp+8]
        [0x3d, ...imm32(GL.READ_FRAMEBUFFER)],                   // cmp eax, READ_FRAMEBUFFER
        { jcc: 0x74, to: 'drawn' },                              // je drawn
        [0x89, 0x91, ...imm32(GL_BLOCK.DRAW_FRAMEBUFFER)],       // mov [ecx+disp], edx
        { label: 'drawn' },
        [0x3d, ...imm32(GL.DRAW_FRAMEBUFFER)],                   // cmp eax, DRAW_FRAMEBUFFER
        { jcc: 0x74, to: 'read' },                               // je read
        [0x89, 0x91, ...imm32(GL_BLOCK.READ_FRAMEBUFFER)],       // mov [ecx+disp], edx
        { label: 'read' },
    ]),
    /** The buffers of a framebuffer object are its own, and part of whether it is complete. */
    buffers: Object.freeze([
        [0x8b, 0x81, ...imm32(GL_BLOCK.DRAW_FRAMEBUFFER)],       // mov eax, [ecx+disp]
        [0x0b, 0x81, ...imm32(GL_BLOCK.READ_FRAMEBUFFER)],       // or eax, [ecx+disp]
        { jcc: 0x74, to: 'window' },                             // jz window
        [0xff, 0x81, ...imm32(GL_DOUBT.BUFFERS)],                // inc dword [ecx+BUFFERS]
        { label: 'window' },
    ]),
    begin: Object.freeze([
        [0xc7, 0x81, ...imm32(GL_BLOCK.PRIMITIVE), ...imm32(1)], // mov dword [ecx+disp], 1
    ]),
    end: Object.freeze([
        [0xc7, 0x81, ...imm32(GL_BLOCK.PRIMITIVE), ...imm32(0)], // mov dword [ecx+disp], 0
    ]),
});
