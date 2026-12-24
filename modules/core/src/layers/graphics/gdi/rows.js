/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A surface over guest memory that does not lie in one piece: its frames are apart in the RAM,
 * as a 64-bit space's may be from the start or once one was paged out and came back. There is
 * no view of such memory, only a copy, and what is drawn into a copy the program never sees.
 * So each operation reads the bytes of the row it touches and writes back what it changed.
 */

import { createSurface, surfaceForDibSection } from './surface.js';

/**
 * What a surface needs of the guest's memory.
 *
 * @typedef {Object} PixelMemory
 * @property {(address: number, length: number) => Uint8Array | null} contiguous
 *           The memory itself, or null where it lies apart.
 * @property {import('../../../system/port.js').FoldBytes} foldBytes
 * @property {import('../../../system/port.js').WriteFrom} writeFrom
 */

/**
 * The surface of pixels at an address: a view of them where they lie in one piece, and by rows
 * otherwise. Null for what `surfaceForDibSection` makes none of.
 *
 * @param {PixelMemory} memory @param {number} bits  Where the first row in memory begins.
 * @param {any} attributes  As `surfaceForDibSection`'s, its `pitch` given.
 */
export function surfaceAt(memory, bits, attributes){
    const view = memory.contiguous(bits, attributes.pitch * attributes.height);
    return view ? surfaceForDibSection({ ...attributes, bits }, view, bits)
        : surfaceByRows(memory, bits, attributes);
}

/**
 * @param {PixelMemory} memory @param {number} bits @param {any} attributes
 * @returns {import('./surface.js').DepthSurface | null}
 */
export function surfaceByRows(memory, bits, attributes){
    const { width, height, pitch } = attributes;
    const topDown = attributes.topDown === true;
    const row = new Uint8Array(pitch);
    // The row at hand, as a surface of one: it knows the depth, the masks and the table.
    const line = /** @type {any} */ (surfaceForDibSection(
        { ...attributes, height: 1, topDown: true, bits }, row, bits));
    if (!line)
    {
        return null;
    }
    const depth = line.bitCount;
    /** @param {number} y */
    const rowAt = y=>bits + (topDown ? y : height - 1 - y) * pitch;
    /** Where in the row a read under way begins. */
    let begun = 0;
    /** @type {(seed: number, offset: number, piece: Uint8Array) => number} */
    const intoRow = (seed, offset, piece)=>{
        row.set(piece, begun + offset);
        return seed;
    };
    /** The bytes `count` pixels from `x` are in, brought to the row or taken back. */
    const load = (/** @type {number} */ y, /** @type {number} */ x, /** @type {number} */ count)=>{
        begun = (x * depth) >>> 3;
        memory.foldBytes(rowAt(y) + begun, ((x + count) * depth + 7 >>> 3) - begun, intoRow, 0);
    };
    const store = (/** @type {number} */ y, /** @type {number} */ x,
        /** @type {number} */ count)=>
    {
        const from = (x * depth) >>> 3;
        memory.writeFrom(rowAt(y) + from, row, from, ((x + count) * depth + 7 >>> 3) - from);
    };
    return {
        ...line,
        height,
        topDown,
        words: null,
        read(x, y){
            load(y, x, 1);
            return line.read(x, 0);
        },
        write(x, y, pixel){
            load(y, x, 1);
            line.write(x, 0, pixel);
            store(y, x, 1);
        },
        readRow(y, x, count, into, at){
            load(y, x, count);
            line.readRow(0, x, count, into, at);
        },
        loadWords(y, x, count, into, at){
            load(y, x, count);
            line.loadWords(0, x, count, into, at);
        },
        storeWords(y, x, count, from, at){
            load(y, x, count);
            line.storeWords(0, x, count, from, at);
            store(y, x, count);
        },
        fill(x0, y0, x1, y1, pixel){
            const from = Math.max(0, x0);
            const to = Math.min(width, x1);
            if (from >= to)
            {
                return;
            }
            for (let y = Math.max(0, y0); y < Math.min(height, y1); y++)
            {
                load(y, from, to - from);
                line.fill(from, 0, to, 1, pixel);
                store(y, from, to - from);
            }
        },
    };
}

/**
 * The screen's own surface at an address: plain 32-bit pixels, top-down.
 *
 * @param {PixelMemory} memory @param {number} buffer
 * @param {{ width: number, height: number, pitch: number }} size
 */
export function screenSurfaceAt(memory, buffer, size){
    const view = memory.contiguous(buffer, size.pitch * size.height);
    return view ? createSurface({ ...size, bytes: view })
        : /** @type {import('./surface.js').DepthSurface} */ (
            surfaceByRows(memory, buffer, { ...size, bitCount: 32, topDown: true }));
}
