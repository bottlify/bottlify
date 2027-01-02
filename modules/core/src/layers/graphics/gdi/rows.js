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
 * What a surface needs of the guest's memory: `contiguous`, the memory or null where it lies
 * apart; `windowStands`, whether a view of it lies there still; `layoutEpoch`, another number
 * once any of it lies elsewhere.
 *
 * @typedef {{ contiguous: (address: number, length: number) => Uint8Array | null,
 *     readInto: (address: number, length: number, into: Uint8Array, at?: number) => any,
 *     writeFrom: import('../../../system/port.js').WriteFrom, layoutEpoch?: () => number,
 *     windowStands?: (bytes: Uint8Array, address: number) => boolean }} PixelMemory
 */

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
    let laid = memory.layoutEpoch?.();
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
    /** The bytes `count` pixels from `x` are in, brought to the row or taken back. */
    const load = (/** @type {number} */ y, /** @type {number} */ x, /** @type {number} */ count)=>{
        const from = (x * depth) >>> 3;
        memory.readInto(rowAt(y) + from, ((x + count) * depth + 7 >>> 3) - from, row, from);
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
        // A rectangle's bytes brought to a copy of the whole surface or taken back from it, for a
        // draw that wants it in one piece.
        /** @param {Uint8Array} into @param {import('./contract.js').Rect} rect */
        gather(into, { left, top, right, bottom }){
            const from = left * depth >>> 3;
            const past = right * depth + 7 >>> 3;
            for (let y = top; y < bottom; y++)
            {
                const at = rowAt(y) - bits + from;
                memory.readInto(bits + at, past - from, into, at);
            }
        },
        /** @param {Uint8Array} from @param {import('./contract.js').Rect} rect */
        scatter(from, { left, top, right, bottom }){
            const first = left * depth >>> 3;
            const past = right * depth + 7 >>> 3;
            for (let y = top; y < bottom; y++)
            {
                const at = rowAt(y) - bits + first;
                memory.writeFrom(bits + at, from, at, past - first);
            }
        },
        // It keeps no view that could be gone, but gives way to one once the memory lies in one
        // piece again: looked at only when something moved since the last look.
        stands(){
            const now = memory.layoutEpoch?.();
            if (now === laid)
            {
                return true;
            }
            if (memory.contiguous(bits, pitch * height) !== null)
            {
                return false;
            }
            laid = now;
            return true;
        },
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
