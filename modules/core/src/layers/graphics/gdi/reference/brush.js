/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Turning a brush into the pixels it lays down.
 *
 * The brush itself belongs to the bookkeeping half: its style, colour and hatch
 * index were decided when the program created it, and they arrive here as the
 * `attributes` of an entry in that half's object table. What is decided here is
 * only what a given surface coordinate gets, which needs three things the brush
 * does not carry -- the background mode, the background colour, and the brush
 * origin the tile is aligned to.
 *
 * A pattern that leaves a pixel alone reports `TRANSPARENT_PIXEL` rather than a
 * colour, because a hatched brush in TRANSPARENT background mode genuinely
 * paints nothing between its lines, and painting the background there instead
 * is the difference between a hatch and a solid block.
 */

import {
    INDEXED, MONOCHROME, TRANSPARENT_PIXEL, colorToPixel, surfaceForPattern,
} from '../surface.js';
import { cutsColours, fiveBits, sameWords } from './words.js';

/** Brush styles, as wingdi.h numbers them. */
export const BS_SOLID = 0;
export const BS_NULL = 1;
export const BS_HATCHED = 2;
export const BS_PATTERN = 3;

/** Hatch styles. */
export const HS_HORIZONTAL = 0;
export const HS_VERTICAL = 1;
export const HS_FDIAGONAL = 2;
const HS_BDIAGONAL = 3;
export const HS_CROSS = 4;
const HS_DIAGCROSS = 5;

/** Background modes. */
export const TRANSPARENT = 1;
export const OPAQUE = 2;

/** A hatch repeats every eight pixels, which is the size of the tile Windows uses. */
const HATCH_PERIOD = 8;
/** Where in the tile the straight lines are (Wine's dib.c "hatch brushes"). */
const [LINE_ROW, LINE_COLUMN] = [3, 4];

export { TRANSPARENT_PIXEL };

/**
 * @param {number} style
 * @param {number} x
 * @param {number} y
 * @returns {boolean} whether the hatch's foreground covers this pixel
 */
function hatchCovers(style, x, y){
    const column = ((x % HATCH_PERIOD) + HATCH_PERIOD) % HATCH_PERIOD;
    const row = ((y % HATCH_PERIOD) + HATCH_PERIOD) % HATCH_PERIOD;
    switch (style | 0){
        case HS_HORIZONTAL:
            return row === LINE_ROW;
        case HS_VERTICAL:
            return column === LINE_COLUMN;
        case HS_FDIAGONAL:
            return column === row;
        case HS_BDIAGONAL:
            return ((column + row) % HATCH_PERIOD) === (HATCH_PERIOD - 1);
        case HS_CROSS:
            return row === LINE_ROW || column === LINE_COLUMN;
        case HS_DIAGCROSS:
            return column === row || ((column + row) % HATCH_PERIOD) === (HATCH_PERIOD - 1);
        default:
            // An unknown hatch index is a solid brush rather than an empty one:
            // a shape that vanishes is harder to diagnose than one whose fill is
            // too dense.
            return true;
    }
}

/** The word last read of a brush, one room for them all. */
const word = new Uint32Array(1);

/**
 * The order a sixteen-bit surface's four by four pixels round up in.
 */
export const DITHER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/**
 * The order a colour's pixels turn to 1 in on a monochrome bitmap, eight by eight: `DITHER`,
 * each of its sixteenths in four quarters.
 */
const MONO_DITHER = Array.from({ length: 64 }, (_, at)=>DITHER[(at >>> 3 & 3) * 4 + (at & 3)] * 4
    + [0, 2, 3, 1][(at >>> 5) * 2 + (at >>> 2 & 1)]);

/**
 * A pixel of a colour on one bit, 1 the oftener the brighter it is: exactly Windows' picture of
 * 1,024 colours (Wine's dib.c "color fills" on "1 ddb").
 *
 * @param {number} pixel @param {number} x @param {number} y
 */
export const ditheredBit = (pixel, x, y)=>((((pixel >>> 16) & 0xff) * 77
    + ((pixel >>> 8) & 0xff) * 151 + (pixel & 0xff) * 28 + 256) >>> 10
    > MONO_DITHER[(y & 7) * 8 + (x & 7)] ? 1 : 0);

/**
 * @typedef {Object} PatternOptions
 * @property {any} attributes                  The brush object's attributes.
 * @property {number} bkMode
 * @property {number} bkColor
 * @property {{ x: number, y: number }} origin The brush origin, in surface coordinates.
 * @property {number} [textColor]  What a monochrome pattern's 0 bits are drawn in.
 * @property {boolean} [mono]      Whether the destination is monochrome.
 * @property {import("../contract.js").Surface} [dest]  Where it is drawn.
 * @property {readonly number[]} [oneBit]  On a destination of one bit, the pixels a halftone
 *           makes of dark and of light.
 * @property {() => number[]} [paletteColors]  The DC's palette, as pixels, for a
 *           pattern whose colours are indices into it.
 */

/**
 * @param {PatternOptions} options
 * @returns {import("../contract.js").PatternSource}
 */
export function createPattern(options){
    const attributes = options.attributes ?? {};
    const style = attributes.style ?? BS_SOLID;
    const foreground = colorToPixel(attributes.color ?? 0);
    const background = options.bkMode === OPAQUE
        ? colorToPixel(options.bkColor)
        : TRANSPARENT_PIXEL;
    const originX = options.origin.x | 0;
    const originY = options.origin.y | 0;

    if (style === BS_NULL)
    {
        return ()=>TRANSPARENT_PIXEL;
    }
    if (style === BS_HATCHED)
    {
        return (x, y)=>hatchCovers(attributes.hatch ?? 0, x - originX, y - originY)
            ? foreground
            : background;
    }
    const tile = attributes.pattern
        ? surfaceForPattern(attributes.pattern,
            attributes.pattern.indices ? options.paletteColors?.() : undefined)
        : null;
    if (tile)
    {
        // A monochrome bitmap has no colours of its own: a 0 bit is the text
        // colour and a 1 bit the background colour, whatever the background
        // mode, and into a monochrome destination the bits go as they are.
        const colours = tile.mono && !options.mono
            ? [colorToPixel(options.textColor ?? 0), colorToPixel(options.bkColor)]
            : null;
        // A brush of more colours than a table has is dithered onto one bit over its own pixels,
        // by how dark each is (Wine's dib.c, the 8888 and 24-bit brushes on "1").
        const { oneBit } = options;
        const tones = oneBit && tile.bitCount > 8 ? oneBit : null;
        // A deep brush is looked up in a table as a deep picture is, and one of the bitmap's own
        // sixteen bits is its words (Wine's dib.c, the 8888 and the 555 brushes).
        const { dest } = options;
        const cuts = dest !== undefined && cutsColours(dest, tile);
        const words = dest?.bitCount === 16 && tile.loadWords && sameWords(tile, dest)
            ? tile.loadWords : null;
        return (x, y)=>{
            const column = (((x - originX) % tile.width) + tile.width) % tile.width;
            const row = (((y - originY) % tile.height) + tile.height) % tile.height;
            if (words)
            {
                words(row, column, 1, word, 0);
                return INDEXED + word[0];
            }
            const pixel = tile.read(column, row);
            if (tones)
            {
                return tones[1 - ditheredBit(~pixel, column, row)];
            }
            return colours ? colours[(pixel & 0xffffff) === 0 ? 0 : 1]
                : cuts ? fiveBits(pixel) : pixel;
        };
    }
    // On a monochrome bitmap a solid colour is dithered, black and white excepted.
    if (options.mono && foreground < INDEXED && (foreground & 0xffffff) !== 0
        && (foreground & 0xffffff) !== 0xffffff)
    {
        return (x, y)=>MONOCHROME[ditheredBit(foreground, x - originX, y - originY)];
    }
    return Object.assign(()=>foreground, { solid: foreground });
}

/**
 * The pattern a solid colour makes, for the calls that fill with a colour
 * rather than with a brush.
 *
 * @param {number} color
 * @returns {import("../contract.js").PatternSource}
 */
export function solidPattern(color){
    const pixel = colorToPixel(color);
    return Object.assign(()=>pixel, { solid: pixel });
}
