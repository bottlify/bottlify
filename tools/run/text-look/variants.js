/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ways `text-look.mjs` draws a glyph beside the engine's own: what is done to its coverage,
 * how a pixel of it is laid over what is there, and where it lies on the pixels.
 */

/**
 * How far a channel goes toward the text's, by a sixteenth of coverage: the ramp of Windows'
 * smoothed text (Wine's dib.c draw_text_2, which holds it against a real Windows).
 */
const RAMP = [0, 0x4d, 0x68, 0x7c, 0x8c, 0x9a, 0xa7, 0xb2, 0xbd, 0xc7, 0xd0, 0xd9, 0xe1, 0xe9,
    0xf0, 0xf8, 0xff];

/**
 * One channel of smoothed text as Windows lays it: text lighter than what is under it goes
 * further than its coverage, darker text less far.
 *
 * @param {number} under @param {number} text @param {number} alpha  0 to 255.
 */
export function rampChannel(under, text, alpha){
    const step = Math.round(alpha * 16 / 255);
    if (step >= 16)
    {
        return text;
    }
    if (step <= 1 || text === under)
    {
        return under;
    }
    if (under > text)
    {
        const furthest = RAMP[16 - step] + Math.floor((255 - RAMP[16 - step]) * text / 255);
        return text + Math.floor((under - text) * (furthest - text) / (255 - text));
    }
    const furthest = Math.floor(RAMP[step] * text / 255);
    return text - Math.floor((text - under) * (text - furthest) / text);
}

/** A pixel of `rampChannel`s. @param {number} under @param {number} ink @param {number} alpha */
export const rampPixel = (under, ink, alpha)=>[16, 8, 0].reduce((pixel, shift)=>pixel
    | rampChannel((under >>> shift) & 0xff, (ink >>> shift) & 0xff, alpha) << shift, 0) >>> 0;

/** Coverage cut at half: ink or nothing. @param {number} alpha */
export const cut = alpha=>(alpha >= 128 ? 255 : 0);

/** How much finer than a pixel a glyph is drawn to be laid on whole pixels. */
export const FINE = 8;

/**
 * Coverage a pixel from a mask `FINE` times as large, begun `dx` and `dy` fine pixels in.
 *
 * @param {Uint8ClampedArray} fine  Four bytes a pixel, the alpha the coverage.
 * @param {number} width @param {number} height  In whole pixels.
 * @param {number} dx @param {number} dy
 */
export function folded(fine, width, height, dx, dy){
    const pitch = width * FINE;
    const out = new Uint8ClampedArray(width * height);
    for (let y = 0; y < height; y++)
    {
        for (let x = 0; x < width; x++)
        {
            let sum = 0;
            for (let row = y * FINE + dy; row < (y + 1) * FINE + dy; row++)
            {
                for (let column = x * FINE + dx; column < (x + 1) * FINE + dx; column++)
                {
                    sum += row >= 0 && column >= 0 && row < height * FINE && column < pitch
                        ? fine[(row * pitch + column) * 4 + 3] : 0;
                }
            }
            out[y * width + x] = Math.round(sum / (FINE * FINE));
        }
    }
    return out;
}

/**
 * The glyph where its strokes lie most on whole pixels, up to half a pixel from its place: the
 * folding with the fewest pixels half covered, the least moved of equals.
 *
 * @param {Uint8ClampedArray} fine @param {number} width @param {number} height
 * @param {boolean} down  Whether it may move down and up as well as across.
 */
export function onWholePixels(fine, width, height, down){
    const steps = [0, -1, 1, -2, 2, -3, 3, -4, 4];
    /** @type {Uint8ClampedArray | null} */
    let best = null;
    let least = Infinity;
    for (const dy of down ? steps : [0])
    {
        for (const dx of steps)
        {
            const mask = folded(fine, width, height, dx, dy);
            const half = mask.reduce((sum, alpha)=>sum + alpha * (255 - alpha), 0);
            if (half < least)
            {
                least = half;
                best = mask;
            }
        }
    }
    return /** @type {Uint8ClampedArray} */ (best);
}
