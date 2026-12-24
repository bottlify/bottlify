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
import { combineRow, operationOf, ropUsesPattern, ropUsesSource } from './rop.js';

/** The operation that leaves what is there. */
export const NOTHING = 0xaa;

/**
 * The word a surface holds for a pixel, asked of it once for each colour of a draw.
 *
 * @param {import("./contract.js").Surface} surface
 * @returns {(pixel: number) => number}
 */
export function wordsOf(surface){
    const toWord = /** @type {(pixel: number) => number} */ (surface.toWord);
    /** @type {Map<number, number>} */
    const known = new Map();
    let [last, word] = [-1, 0];
    return pixel=>{
        if (pixel !== last)
        {
            last = pixel;
            const held = known.get(pixel);
            word = held ?? toWord(pixel);
            if (held === undefined && known.size < 4096)
            {
                known.set(pixel, word);
            }
        }
        return word;
    };
}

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
    const [one, other] = [a.palette ?? null, b.palette ?? null];
    return one === other || !!one && !!other && one.length === other.length
        && one.every((entry, index)=>entry === other[index]);
}

/**
 * One pixel at a time through an operation, for what is drawn a pixel at a time. The pattern
 * and the source are pixels, turned into words only where the operation looks at them.
 *
 * @param {import("./contract.js").Surface} surface @param {number} table
 * @returns {(x: number, y: number, pattern: number, source: number) => void}
 */
export function pixelOperation(surface, table){
    if (table === NOTHING)
    {
        return ()=>{};
    }
    const operate = operationOf(table);
    const { loadWords, storeWords } = surface;
    if (surface.words || !surface.toWord || !loadWords || !storeWords)
    {
        return (x, y, pattern, source)=>surface.write(x, y,
            operate(pattern, source, surface.read(x, y)));
    }
    const word = wordsOf(surface);
    const [patterned, sourced] = [ropUsesPattern(table), ropUsesSource(table)];
    const one = new Uint32Array(1);
    return (x, y, pattern, source)=>{
        loadWords(y, x, 1, one, 0);
        one[0] = operate(patterned ? word(pattern) : 0, sourced ? word(source) : 0,
            one[0]);
        storeWords(y, x, 1, one, 0);
    };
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
 *     convert: ((pixel: number) => number) | null,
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
    const load = /** @type {NonNullable<typeof dest.loadWords>} */ (dest.loadWords);
    const store = /** @type {NonNullable<typeof dest.storeWords>} */ (dest.storeWords);
    const own = room(0, count);
    const patterns = pattern ? room(1, count) : own;
    const sources = src ? room(2, count) : own;
    const raw = src !== null && !convert && sameWords(src, dest);
    const solid = pattern?.solid;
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
        load(y, area.left, count, own, 0);
        if (src && raw)
        {
            src.loadWords?.(y + shiftY, area.left + shiftX, count, sources, 0);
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
                sources[i] = toWord(convert ? convert(pixel) : pixel);
            }
        }
        if (solid !== undefined && !mask || !pattern && !mask)
        {
            run(y, 0, count, table);
            continue;
        }
        // Runs of one operation: a hatch's gaps are left alone, a mask names one or the other.
        let [begun, operation] = [0, NOTHING];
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
                [begun, operation] = [i, wanted];
            }
        }
        run(y, begun, count, operation);
    }
}
