/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A raster operation on a bitmap's own words, as Windows does it: a colour is turned into the
 * sixteen-bit word or the index the bitmap would hold, and that is combined with what is there.
 * Done on the colours instead, an inverted index would be the entry nearest the inverted colour,
 * and a channel's low bits would be lost (Wine's dib.c, every operation in every format).
 */

import { TRANSPARENT_PIXEL } from './brush.js';
import { INDEXED, MONOCHROME } from './surface.js';
import {
    combineRow, combineWord, ropUsesDestination, ropUsesPattern, ropUsesSource,
} from './rop.js';

/** The operation that leaves what is there. */
export const NOTHING = 0xaa;

/** The words of the colours a draw asked a palette for, by a hash of each, and whose draw. */
const known = { pixels: new Uint32Array(4096), words: new Uint8Array(4096),
    draws: new Uint32Array(4096) };
let draw = 0;

/**
 * The word a surface holds for a pixel, for the length of one draw. In a palette it is a search
 * of the table, asked once for a colour; at any other depth a few shifts, not worth keeping.
 *
 * @param {import("./contract.js").Surface} surface
 * @returns {(pixel: number) => number}
 */
export function wordsOf(surface){
    const toWord = /** @type {(pixel: number) => number} */ (surface.toWord);
    return surface.palette ? searchedOnce(toWord) : toWord;
}

/** @param {(pixel: number) => number} toWord @returns {(pixel: number) => number} */
function searchedOnce(toWord){
    const mine = draw = (draw + 1) >>> 0;
    const { pixels, words, draws } = known;
    return pixel=>{
        if (pixel >= INDEXED)
        {
            return toWord(pixel);
        }
        const at = Math.imul(pixel, 0x9e3779b1) >>> 20;
        if (draws[at] !== mine || pixels[at] !== pixel >>> 0)
        {
            words[at] = toWord(pixel);
            pixels[at] = pixel;
            draws[at] = mine;
        }
        return words[at];
    };
}

/**
 * A colour cut to five bits a channel, the middle of each step: how Windows looks a blend's colour
 * up in a palette, and a deeper source's in one of eight bits (Wine's dib.c "AlphaBlend src
 * 32-bpp" and "BitBlt src 32-bpp SRCCOPY" on its palettes). A blit into four bits, a pen and a
 * brush are looked up whole.
 *
 * @param {number} pixel
 */
export const fiveBits = pixel=>(pixel & 0xf8f8f8) | 0x040404;

/**
 * Whether a blit between the two looks its colours up so.
 *
 * @param {import("./contract.js").Surface} dest @param {import("./contract.js").Surface} src
 */
export const cutsColours = (dest, src)=>dest.bitCount === 8
    && (src.depth ?? src.bitCount ?? 32) > 8;

/**
 * A conversion to monochrome that is 1 for one pixel alone: the source's own word is compared
 * where it can be, its unused bits and all - a white whose spare bit is set is not the white of a
 * background (Wine's dib.c "BitBlt dst 1-bpp ddb").
 *
 * @typedef {((pixel: number) => number) & { word?: number }} Conversion
 * @param {number} match @param {number} [word]
 * @returns {Conversion}
 */
export const monoWhere = (match, word)=>Object.assign((/** @type {number} */ pixel)=>
    MONOCHROME[(pixel >>> 0) === match ? 1 : 0], { word });

/**
 * Whether two surfaces' words mean the same colours, so that one's are the other's: the same
 * layout and, for indices, the same table.
 *
 * @param {import("./contract.js").Surface} a @param {import("./contract.js").Surface} b
 */
export function sameWords(a, b){
    if (!a.layout || a.layout !== b.layout || !a.loadWords)
    {
        return false;
    }
    const one = a.palette ?? null;
    const other = b.palette ?? null;
    return one === other || !!one && !!other && one.length === other.length
        && one.every((entry, index)=>entry === other[index]);
}

/** The word `drawPixel` works on. */
const one = new Uint32Array(1);

/**
 * One pixel through an operation, for what is drawn a pixel at a time. The pattern and the
 * source are pixels.
 *
 * @param {import("./contract.js").Surface} surface
 * @param {((pixel: number) => number) | undefined} toWord  The surface's, or `wordsOf` it.
 * @param {number} table @param {number} x @param {number} y
 * @param {number} pattern @param {number} source
 */
export function drawPixel(surface, toWord, table, x, y, pattern, source){
    if (table === NOTHING)
    {
        return;
    }
    if (surface.words || !toWord || !surface.loadWords || !surface.storeWords)
    {
        surface.write(x, y, combineWord(table, pattern, source, surface.read(x, y)));
        return;
    }
    // Only what the operation looks at is made a word: in a palette that is a search.
    const p = ropUsesPattern(table) ? toWord(pattern) : 0;
    const s = ropUsesSource(table) ? toWord(source) : 0;
    surface.loadWords(y, x, 1, one, 0);
    one[0] = combineWord(table, p, s, one[0]);
    surface.storeWords(y, x, 1, one, 0);
}

/** The rows a blit works in, kept from one to the next: what is there, pattern, source. */
const rooms = [new Uint32Array(0), new Uint32Array(0), new Uint32Array(0)];
/** @param {number} index @param {number} length */
const room = (index, length)=>{
    if (rooms[index].length < length)
    {
        rooms[index] = new Uint32Array(length);
    }
    return rooms[index];
};

/** @typedef {import("./contract.js").Surface} Surface */
/**
 * `area` is inside both surfaces, a shift leads from a pixel to its source, `backward` takes the
 * last row first, `background` is the operation where the mask says no.
 *
 * @typedef {{ dest: Surface, area: import("./contract.js").Rect, src: Surface | null,
 *     shiftX: number, shiftY: number, backward: boolean, table: number, background: number,
 *     pattern: import("./contract.js").PatternSource | null,
 *     convert: Conversion | null,
 *     mask: ((x: number, y: number) => boolean) | null }} RowBlit
 */

/**
 * A blit of any operation between surfaces of any depth, a row at a time: the source's row is
 * first the destination's words, then the operation runs over the whole of it. A row is read
 * before it is written, so one memory needs only its rows taken in order.
 *
 * @param {RowBlit} blit
 */
export function blitRows(blit){
    const { dest, area, src, shiftX, shiftY, backward, pattern, convert, mask } = blit;
    const { table, background } = blit;
    const count = area.right - area.left;
    const toWord = wordsOf(dest);
    const cuts = src !== null && cutsColours(dest, src);
    const load = /** @type {NonNullable<typeof dest.loadWords>} */ (dest.loadWords);
    const store = /** @type {NonNullable<typeof dest.storeWords>} */ (dest.storeWords);
    const own = room(0, count);
    const patterns = pattern ? room(1, count) : own;
    const sources = src ? room(2, count) : own;
    const raw = src !== null && !convert && sameWords(src, dest);
    // A conversion to monochrome that names the one word that is 1.
    const match = convert?.word;
    const solid = pattern?.solid;
    const looks = mask !== null || pattern !== null && solid === undefined
        || ropUsesDestination(table);
    if (solid !== undefined)
    {
        patterns.fill(toWord(solid), 0, count);
    }
    /**
     * @param {number} y @param {number} from @param {number} to
     * @param {number} operation
     */
    const run = (y, from, to, operation)=>{
        if (from < to && operation !== NOTHING)
        {
            combineRow(operation, own, patterns, sources, from, to);
            store(y, area.left + from, to - from, own, from);
        }
    };
    for (let step = 0; step < area.bottom - area.top; step++)
    {
        const y = backward ? area.bottom - 1 - step : area.top + step;
        if (looks)
        {
            load(y, area.left, count, own, 0);
        }
        if (src && raw)
        {
            src.loadWords?.(y + shiftY, area.left + shiftX, count, sources, 0);
        }
        else if (src && match !== undefined && src.loadWords)
        {
            src.loadWords(y + shiftY, area.left + shiftX, count, sources, 0);
            for (let i = 0; i < count; i++)
            {
                sources[i] = sources[i] === match ? 1 : 0;
            }
        }
        else if (src)
        {
            if (src.readRow)
            {
                src.readRow(y + shiftY, area.left + shiftX, count, sources, 0);
            }
            for (let i = 0; i < count; i++)
            {
                const pixel = src.readRow ? sources[i]
                    : src.read(area.left + shiftX + i, y + shiftY);
                const shown = convert ? convert(pixel) : pixel;
                sources[i] = toWord(cuts ? fiveBits(shown) : shown);
            }
        }
        if (solid !== undefined && !mask || !pattern && !mask)
        {
            run(y, 0, count, table);
            continue;
        }
        // Runs of one operation: a hatch's gaps are left alone, a mask names one or the other.
        let begun = 0;
        let operation = NOTHING;
        for (let i = 0; i < count; i++)
        {
            const x = area.left + i;
            const pixel = pattern && solid === undefined ? pattern(x, y) : 0;
            const wanted = pixel === TRANSPARENT_PIXEL ? NOTHING
                : mask && !mask(x, y) ? background : table;
            if (pattern && solid === undefined && pixel !== TRANSPARENT_PIXEL)
            {
                patterns[i] = toWord(pixel);
            }
            if (wanted !== operation)
            {
                run(y, begun, i, operation);
                begun = i;
                operation = wanted;
            }
        }
        run(y, begun, count, operation);
    }
}
