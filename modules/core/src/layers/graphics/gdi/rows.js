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
 * What a surface needs of the guest's memory: `contiguous`, the memory itself or null where it
 * lies apart; `windowStands`, whether a view of it still lies there - the memory may have grown,
 * or its pages gone to the disk and come back elsewhere.
 *
 * @typedef {{ contiguous: (address: number, length: number) => Uint8Array | null,
 *     foldBytes: import('../../../system/port.js').FoldBytes,
 *     writeFrom: import('../../../system/port.js').WriteFrom,
 *     windowStands?: (bytes: Uint8Array, address: number) => boolean }} PixelMemory
 */

/**
 * A row being brought in, and where in it the piece asked for begins.
 *
 * @typedef {{ row: Uint8Array, begun: number }} Coming
 */
/** @type {(coming: Coming, offset: number, piece: Uint8Array) => Coming} */
const intoRow = (coming, offset, piece)=>{
    coming.row.set(piece, coming.begun + offset);
    return coming;
};

/**
 * The bytes at an address, wherever they lie, brought into `line`: as many as it has.
 *
 * @param {PixelMemory} memory @param {number} address @param {Uint8Array} line
 */
export const bytesInto = (memory, address, line)=>
    memory.foldBytes(address, line.length, intoRow, { row: line, begun: 0 }).row;

/**
 * Whether a view still lies where its address does.
 *
 * @param {PixelMemory} memory @param {Uint8Array} view @param {number} bits
 */
export const stillLies = (memory, view, bits)=>(memory.windowStands
    ? memory.windowStands(view, bits) : view.length > 0);

/**
 * A surface over a view, which says whether the view still stands.
 *
 * @template T
 * @param {T} surface @param {PixelMemory} memory @param {Uint8Array} view @param {number} bits
 * @returns {T}
 */
const over = (surface, memory, view, bits)=>surface && Object.assign(surface, {
    stands: ()=>stillLies(memory, view, bits) });

/**
 * The surface of pixels at an address: a view of them where they lie in one piece, and by rows
 * otherwise. Null for what `surfaceForDibSection` makes none of.
 *
 * @param {PixelMemory} memory @param {number} bits  Where the first row in memory begins.
 * @param {any} attributes  As `surfaceForDibSection`'s, its `pitch` given.
 */
export function surfaceAt(memory, bits, attributes){
    const view = memory.contiguous(bits, attributes.pitch * attributes.height);
    return view ? over(surfaceForDibSection({ ...attributes, bits }, view, bits), memory,
        view, bits)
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
    /** @type {Coming} */
    const coming = { row, begun: 0 };
    /** The bytes `count` pixels from `x` are in, brought to the row or taken back. */
    const load = (/** @type {number} */ y, /** @type {number} */ x, /** @type {number} */ count)=>{
        const from = coming.begun = (x * depth) >>> 3;
        memory.foldBytes(rowAt(y) + from, ((x + count) * depth + 7 >>> 3) - from, intoRow, coming);
    };
    /** The same before a write, for the pixels that share its first or last byte. */
    const loadShared = depth < 8 ? load : ()=>{};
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
        // It keeps no view that could be gone.
        stands: ()=>true,
        read(x, y){
            load(y, x, 1);
            return line.read(x, 0);
        },
        write(x, y, pixel){
            loadShared(y, x, 1);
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
            loadShared(y, x, count);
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
                loadShared(y, from, to - from);
                line.fill(from, 0, to, 1, pixel);
                store(y, from, to - from);
            }
        },
    };
}

/**
 * A plain 32-bit top-down surface by rows: one of the screen's, or a primary's.
 *
 * @typedef {{ buffer: number, width: number, height: number, pitch: number }} Place
 * @param {PixelMemory} memory @param {Place} place
 */
export const rowsAt = (memory, { buffer, width, height, pitch })=>
    /** @type {import('./surface.js').DepthSurface} */ (surfaceByRows(memory, buffer,
        { width, height, pitch, bitCount: 32, topDown: true }));

/**
 * The screen's own surface at an address: a view where the memory gives one.
 *
 * @param {PixelMemory} memory @param {number} buffer
 * @param {{ width: number, height: number, pitch: number }} size
 */
export function screenSurfaceAt(memory, buffer, size){
    const view = memory.contiguous(buffer, size.pitch * size.height);
    return view ? over(createSurface({ ...size, bytes: view }), memory, view, buffer)
        : rowsAt(memory, { ...size, buffer });
}
