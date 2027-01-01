/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded draws whose vertices and indices are the program's own memory, each with the record
 * glDrawElements' routine makes of it: what either renderer is given by the record is held to
 * what it is given by the same draw made while that memory is as it was.
 */

import { glDrawElements, glTexSubImage2D } from '../seam/gl-inguest.js';
import { GL_BLOCK, GL_BOUND, GL_POINTERS, SHADOW } from '../seam/block.js';
import { TEB_GL_CONTEXT } from '../seam/routines/assemble.js';
import { GL } from './constants.js';

const TEB = 0x10000;
const BLOCK = 0x12000;
const RING = 0x20000;
const INDICES = 0xe000;
/** The program's memory: all a draw reads lies under it. */
export const PROGRAM_BYTES = 0x10000;

/** mulberry32. @param {number} seed */
const seeded = seed=>()=>{
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return (t ^ t >>> 14) >>> 0;
};

/** The guest the routines' source runs on. @param {Uint8Array} bytes @param {() => void} leave */
function guestOf(bytes, leave){
    const view = new DataView(bytes.buffer);
    return /** @type {any} */ ({
        pointerBytes: 4, teb: ()=>TEB, host: leave,
        u8: (/** @type {number} */ from)=>bytes[from],
        u16: (/** @type {number} */ from)=>view.getUint16(from, true),
        u32: (/** @type {number} */ from)=>view.getUint32(from, true),
        setU32: (/** @type {number} */ where, /** @type {number} */ value)=>
            view.setUint32(where, value, true),
        copyUp: (/** @type {number} */ to, /** @type {number} */ from,
        /** @type {number} */ length)=>void bytes.copyWithin(to, from, from + length),
        compareExchange: (/** @type {number} */ where, /** @type {number} */ expected,
        /** @type {number} */ value)=>
        {
            const held = view.getUint32(where, true);
            if (held === expected)
            {
                view.setUint32(where, value, true);
            }
            return held;
        },
    });
}

/**
 * @typedef {{ name: string, args: number[] }} Call
 * @typedef {{ memory: Uint8Array, calls: Call[], args: number[], record: Uint32Array,
 *     runs: number }} CopiedDraw  the memory at its call, what sets the arrays, the draw's own
 *     arguments, and the routine's record
 */

/** @param {number} seed @param {number} count @returns {CopiedDraw[]} */
export function copiedDraws(seed, count){
    const next = seeded(seed);
    return Array.from({ length: count }, ()=>{
        const bytes = new Uint8Array(0x40000);
        const view = new DataView(bytes.buffer);
        const word = (/** @type {number} */ at, /** @type {number} */ value)=>
            view.setUint32(at, value, true);
        for (let at = 0; at < INDICES; at += 4)
        {
            // Coordinates and colours alike, and no NaN among them.
            word(at, next() & 0x3fffffff);
        }
        const type = [GL.UNSIGNED_BYTE, GL.UNSIGNED_SHORT, GL.UNSIGNED_INT][next() % 3];
        const number = 3 * (1 + next() % 40);
        const least = next() % 20;
        const reach = 1 + next() % 60;
        for (let k = 0; k < number; k++)
        {
            const index = least + next() % reach;
            type === GL.UNSIGNED_BYTE ? view.setUint8(INDICES + k, index)
                : type === GL.UNSIGNED_SHORT ? view.setUint16(INDICES + 2 * k, index, true)
                    : word(INDICES + 4 * k, index);
        }
        // Arrays between each other, or each in its own place.
        const stride = 24 + 4 * (next() % 3);
        const mixed = next() % 2 === 0;
        const base = 0x1000 + 4 * (next() % 64);
        const at = (/** @type {number} */ k, /** @type {number} */ within)=>
            (mixed ? base + within : 0x1000 + k * 0x3000);
        const size = 2 + next() % 3;
        const enabled = [1, next() % 2, next() % 2];
        /** Each array: its bit, what sets it, and the words the block has of its pointer. */
        const set = /** @type {const} */ ([
            [0, 'glVertexPointer', GL.VERTEX_ARRAY, [1, size, GL.FLOAT,
                mixed ? stride : next() % 2 === 0 ? 0 : 20, at(0, 0)]],
            [3, 'glColorPointer', GL.COLOR_ARRAY, [3, 4, GL.UNSIGNED_BYTE, mixed ? stride : 4,
                at(1, 16)]],
            [2, 'glNormalPointer', GL.NORMAL_ARRAY, [2, GL.FLOAT, mixed ? stride : 12,
                at(2, 4)]]]);
        /** @type {Call[]} */
        const calls = set.flatMap(([bit, name, array, [kind, ...args]], k)=>{
            [kind, ...args].forEach((value, part)=>
                word(BLOCK + GL_POINTERS.AT + bit * 32 + 4 * part, value));
            return [{ name, args }, { args: [array],
                name: enabled[k] ? 'glEnableClientState' : 'glDisableClientState' }];
        });
        const arrays = 1 | enabled[1] << 3 | enabled[2] << 2;
        word(TEB + TEB_GL_CONTEXT, BLOCK);
        word(BLOCK + GL_BLOCK.ARRAYS, arrays);
        word(BLOCK + GL_BLOCK.CLIENT_ARRAYS, arrays);
        word(BLOCK + SHADOW.COMMANDS, RING);
        word(BLOCK + SHADOW.COMMAND_BYTES, 0x12000);
        const args = [[GL.TRIANGLES, GL.TRIANGLE_STRIP, GL.LINES][next() % 3], number, type,
            INDICES];
        const memory = bytes.slice(0, PROGRAM_BYTES);
        let left = false;
        const guest = guestOf(bytes, ()=>{
            left = true;
        });
        glDrawElements(guest, args[0], args[1], args[2], args[3]);
        if (left)
        {
            throw new Error(`the routine left a draw of ${number} indices`);
        }
        const record = new Uint32Array(bytes.slice(RING, RING
            + view.getUint32(BLOCK + SHADOW.COMMAND_HEAD, true)).buffer);
        return { memory, calls, args, record, runs: record[(24 + record[5]) / 4] };
    });
}

/** An image's layouts: its format, its type, and the bytes of a pixel. */
const LAYOUTS = [[GL.RGBA, GL.UNSIGNED_BYTE, 4], [GL.BGRA, GL.UNSIGNED_BYTE, 4],
    [GL.RGB, GL.UNSIGNED_BYTE, 3], [GL.ALPHA, GL.UNSIGNED_BYTE, 1],
    [GL.LUMINANCE_ALPHA, GL.UNSIGNED_BYTE, 2], [GL.RGB, GL.UNSIGNED_SHORT_5_6_5, 2]];

/**
 * Small images given into a level of 32 by 32, each with the record its routine makes.
 *
 * @param {number} seed @param {number} count
 * @returns {{ memory: Uint8Array, calls: Call[], args: number[], record: Uint32Array }[]}
 */
export function copiedImages(seed, count){
    const next = seeded(seed);
    return Array.from({ length: count }, ()=>{
        const bytes = new Uint8Array(0x40000);
        const view = new DataView(bytes.buffer);
        for (let at = 0; at < INDICES; at++)
        {
            bytes[at] = next();
        }
        const [format, type] = LAYOUTS[next() % LAYOUTS.length];
        const [width, height] = [1 + next() % 16, 1 + next() % 16];
        const alignment = [1, 2, 4, 8][next() % 4];
        const row = next() % 3 === 0 ? width + next() % 9 : 0;
        for (const [at, value] of [[TEB + TEB_GL_CONTEXT, BLOCK],
            [BLOCK + GL_BOUND.UNPACK_ALIGNMENT, alignment], [BLOCK + GL_BOUND.UNPACK_ROW, row],
            [BLOCK + SHADOW.COMMANDS, RING], [BLOCK + SHADOW.COMMAND_BYTES, 0x12000]])
        {
            view.setUint32(at, value, true);
        }
        const args = [GL.TEXTURE_2D, 0, next() % 16, next() % 16, width, height, format, type,
            0x1000 + next() % 64];
        const memory = bytes.slice(0, PROGRAM_BYTES);
        glTexSubImage2D(guestOf(bytes, ()=>{
            throw new Error(`the routine left an image of ${width} by ${height}`);
        }), args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7], args[8]);
        return { memory, args, calls: [
            { name: 'glPixelStorei', args: [GL.UNPACK_ALIGNMENT, alignment] },
            { name: 'glPixelStorei', args: [GL.UNPACK_ROW_LENGTH, row] }],
        record: new Uint32Array(bytes.slice(RING, RING
            + view.getUint32(BLOCK + SHADOW.COMMAND_HEAD, true)).buffer) };
    });
}
