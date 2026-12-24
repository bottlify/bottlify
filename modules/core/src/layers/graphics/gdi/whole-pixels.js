/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A glyph laid where its strokes fill whole pixels, for one that is not smoothed: Windows' own
 * rasterizer puts stems there, the browser's lays them across two, and cut at half a coverage
 * such a stem is ragged or gone (`tools/run/text-look.mjs` shows both).
 */

/** The places tried, in fractions of a pixel, the glyph's own first: a tie leaves it there. */
const STEPS = [0, -1, 1, -2, 2, -3, 3, -4, 4];

/**
 * The coverage of a glyph drawn `fine` times as large, moved up to half a pixel each way to
 * where the fewest pixels are partly covered.
 *
 * @param {Uint8ClampedArray} picture  The large glyph, four bytes a pixel, the alpha its
 *        coverage. Overwritten: the sums the places are tried by are kept in it.
 * @param {number} fine  8, 4, 2, or 1, which has no other place to try.
 * @param {number} width @param {number} height  The coverage's, in whole pixels.
 * @param {Uint8Array} into @param {number} at  Where the coverage goes, row by row.
 */
export function laidWhole(picture, fine, width, height, into, at){
    const [across, down] = [width * fine, height * fine];
    const sums = new Uint32Array(picture.buffer, picture.byteOffset, across * down);
    for (let y = 0; y < down; y++)
    {
        let row = 0;
        for (let x = 0; x < across; x++)
        {
            const index = y * across + x;
            row += picture[index * 4 + 3];
            sums[index] = row + (y > 0 ? sums[index - across] : 0);
        }
    }
    /** The coverage left of and above a point. @param {number} x @param {number} y */
    const before = (x, y)=>(x <= 0 || y <= 0 ? 0
        : sums[(Math.min(y, down) - 1) * across + Math.min(x, across) - 1]);
    /** One whole pixel's. @param {number} x @param {number} y */
    const covered = (x, y)=>before(x + fine, y + fine) - before(x, y + fine)
        - before(x + fine, y) + before(x, y);
    const full = 255 * fine * fine;
    let least = Infinity;
    /** Whether fewer pixels are partly covered from here. @param {number} dx @param {number} dy */
    const better = (dx, dy)=>{
        let partly = 0;
        for (let y = dy; y < down + dy && partly < least; y += fine)
        {
            for (let x = dx; x < across + dx; x += fine)
            {
                const sum = covered(x, y);
                partly += sum * (full - sum);
            }
        }
        const fewer = partly < least;
        least = fewer ? partly : least;
        return fewer;
    };
    // Across first, for the stems, and down from the place found.
    let [left, top] = [0, 0];
    const steps = STEPS.filter(step=>step === 0 || Math.abs(step) * 2 <= fine && fine > 1);
    for (const step of steps)
    {
        left = better(step, 0) ? step : left;
    }
    for (const step of steps)
    {
        top = better(left, step) ? step : top;
    }
    for (let index = 0; index < width * height; index++)
    {
        into[at + index] = Math.round(covered(left + index % width * fine,
            top + Math.floor(index / width) * fine) / (fine * fine));
    }
}

/**
 * Coverage packed to the box its ink fills, in place.
 *
 * @param {Uint8Array} bytes @param {number} at @param {number} width @param {number} height
 * @returns {{ left: number, top: number, width: number, height: number }} the box, in the old
 *        one's pixels; nothing wide and high where there is no ink
 */
export function packedToInk(bytes, at, width, height){
    let [left, top, right, bottom] = [width, height, 0, 0];
    for (let index = 0; index < width * height; index++)
    {
        if (bytes[at + index] !== 0)
        {
            const [x, y] = [index % width, Math.floor(index / width)];
            left = Math.min(left, x);
            right = Math.max(right, x + 1);
            top = Math.min(top, y);
            bottom = y + 1;
        }
    }
    if (right === 0)
    {
        return { left: 0, top: 0, width: 0, height: 0 };
    }
    for (let y = top; y < bottom; y++)
    {
        const row = at + y * width;
        bytes.copyWithin(at + (y - top) * (right - left), row + left, row + right);
    }
    return { left, top, width: right - left, height: bottom - top };
}
