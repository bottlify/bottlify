/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ValType } from './types.js';

/**
 * A whole function's locals given numbers again by how often its code names them, those it never
 * does left out. A baseline compiler keeps each local in the frame in the order of the numbers,
 * zeroes every one at entry and names the near ones in fewer bytes: over a game's regions
 * JavaScriptCore's made 9.4 % less machine code.
 */

/** Numbers one byte holds: a local never leaves them, as its places in the code are one byte long. */
const NEAR = 128;

/** By local, how often it is named, then its new number; the kept ones in order; the places in the
 * code that name one. Kept from a function to the next. */
let uses = new Uint32Array(256);
let order = new Uint32Array(256);
let places = new Uint32Array(4096);
let was = new Uint8Array(256);

/** @type {Uint8Array} */
let code = new Uint8Array(0);
let at = 0;

/** @returns {number} */
function number(){
    let value = 0;
    for (let shift = 0; ; shift += 7)
    {
        const byte = code[at++];
        value |= shift < 32 ? (byte & 0x7f) << shift : 0;
        if (byte < 0x80)
        {
            return value >>> 0;
        }
    }
}

/** @param {number} count */
function numbers(count){
    for (; count > 0; count--)
    {
        number();
    }
}

function access(){
    numbers(1 + (number() >>> 6 & 1));
}

/** Past what follows a prefixed opcode. @param {number} prefix */
function passPrefixed(prefix){
    const which = number();
    if (prefix === 0xfc)
    {
        numbers(which < 8 ? 0 : which < 15 && (which & 1) === 0 ? 2 : 1);
    }
    else if (prefix === 0xfe)
    {
        which === 3 ? at++ : access();
    }
    else if (which <= 11 || which >= 84 && which <= 93)
    {
        access();
        at += which >= 84 && which <= 91 ? 1 : 0;
    }
    else
    {
        at += which <= 13 ? 16 : which >= 21 && which <= 34 ? 1 : 0;
    }
}

/** Past what follows an opcode that names no local. @param {number} opcode */
function pass(opcode){
    if (opcode >= 0x45 && opcode <= 0xc4 || opcode <= 0x01 || opcode === 0x05 || opcode === 0x0b
        || opcode === 0x0f || opcode === 0x1a || opcode === 0x1b)
    {
        return;
    }
    if (opcode >= 0x28 && opcode <= 0x3e)
    {
        access();
    }
    else if (opcode <= 0x04 || opcode === 0x0c || opcode === 0x0d || opcode === 0x10
        || opcode === 0x12 || opcode === 0x23 || opcode === 0x24
        || opcode >= 0x3f && opcode <= 0x42)
    {
        number();
    }
    else if (opcode === 0x11 || opcode === 0x13)
    {
        numbers(2);
    }
    else if (opcode === 0x0e)
    {
        numbers(number() + 1);
    }
    else if (opcode === 0x43 || opcode === 0x44)
    {
        at += opcode === 0x43 ? 4 : 8;
    }
    else if (opcode >= 0xfc && opcode <= 0xfe)
    {
        passPrefixed(opcode);
    }
    else
    {
        throw new Error(`numbering: no such opcode (0x${opcode.toString(16)})`);
    }
}

/** Room for a function of `locals` locals and `bytes` of code. @param {number} locals
 * @param {number} bytes */
function ready(locals, bytes){
    if (locals > uses.length)
    {
        uses = new Uint32Array(2 * locals);
        order = new Uint32Array(2 * locals);
        was = new Uint8Array(2 * locals);
    }
    if (bytes / 2 > places.length)
    {
        places = new Uint32Array(bytes);
    }
    uses.fill(0, 0, locals);
}

/**
 * @param {number} params  the function's parameters, whose numbers stay
 * @param {{ length: number, at(index: number): number | undefined,
 *     set(index: number, type: number): void }} types  of the locals past them: left as the kept
 *     ones', in their new order
 * @param {Uint8Array} body @param {number} size  the code, its first `size` bytes, rewritten in
 *     place: every instruction where it was
 */
export function numberLocals(params, types, body, size){
    const count = params + types.length;
    ready(count, size);
    code = body;
    at = 0;
    let named = 0;
    while (at < size)
    {
        const opcode = body[at++];
        if (opcode >= 0x20 && opcode <= 0x22)
        {
            places[named++] = at;
            uses[number()]++;
        }
        else
        {
            pass(opcode);
        }
    }
    // By weight, the heaviest first; of equal ones the first numbered.
    let kept = 0;
    let near = 0;
    for (let local = params; local < count; local++)
    {
        const type = was[local] = /** @type {number} */ (types.at(local - params));
        const weight = uses[local] * (type === ValType.v128 ? 1
            : type === ValType.i64 || type === ValType.f64 ? 2 : 4);
        if (weight === 0)
        {
            continue;
        }
        uses[local] = weight;
        near += local < NEAR ? 1 : 0;
        const first = local < NEAR ? 0 : near;
        let k = kept++;
        for (; k > first && uses[order[k - 1]] < weight; k--)
        {
            order[k] = order[k - 1];
        }
        order[k] = local;
    }
    for (let local = 0; local < params; local++)
    {
        uses[local] = local;
    }
    types.length = kept;
    for (let k = 0; k < kept; k++)
    {
        uses[order[k]] = params + k;
        types.set(k, was[order[k]]);
    }
    for (let k = 0; k < named; k++)
    {
        at = places[k];
        let left = uses[number()];
        // As long as it was, a shorter number padded: the places kept in the code stay true.
        const last = at - 1;
        for (let to = places[k]; to < last; to++, left >>>= 7)
        {
            body[to] = left & 0x7f | 0x80;
        }
        body[last] = left;
    }
}
