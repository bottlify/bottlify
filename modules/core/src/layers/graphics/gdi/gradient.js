/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GradientFill: rectangles shaded from one edge to the other, and triangles
 * shaded between their corners.
 *
 * A TRIVERTEX carries each channel in sixteen bits of which the high byte is
 * the colour, so the shading is worked out at sixteen bits and only the pixel
 * written is cut to eight -- interpolating the bytes would lose the steps a
 * long, shallow gradient takes between them. The alpha is a channel like the
 * others and lands in the byte a 32-bit surface keeps for it, where a later
 * AlphaBlend reads it.
 *
 * Both shapes follow the filling convention of every other figure here: a
 * rectangle covers `[left, right)` by `[top, bottom)`, and a triangle, whose
 * corners are points of the grid, the grid points from its left and upper edges
 * up to its right and lower ones. The pixels are written as they are; no binary
 * raster operation applies. Sixteen bits are dithered. All of it is Windows' own
 * picture's (Wine's dib.c "GdiGradientFill").
 */

import { intersectRect, isEmptyRect } from './surface.js';

/** GradientFill's modes. */
export const GRADIENT_FILL_RECT_H = 0;
export const GRADIENT_FILL_RECT_V = 1;
export const GRADIENT_FILL_TRIANGLE = 2;

/**
 * A TRIVERTEX: a point, in the surface's coordinates, and its colour, each
 * channel sixteen bits.
 *
 * @typedef {Object} Vertex
 * @property {number} x
 * @property {number} y
 * @property {number} red
 * @property {number} green
 * @property {number} blue
 * @property {number} alpha
 */

/** The channels, in the order of the bytes they become, lowest first. */
const CHANNELS = /** @type {const} */ (['blue', 'green', 'red', 'alpha']);

/** The order a sixteen-bit surface's four by four pixels round up in. */
const DITHER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/**
 * How a surface shows a colour of sixteen-bit channels at a point: the high byte of each, or
 * at sixteen bits a pixel five dithered bits of each, however many its channels keep. The
 * alpha is written where the surface has a place for one.
 *
 * @param {import("./contract.js").Surface} surface
 * @returns {(valueOf: (channel: 'blue' | 'green' | 'red' | 'alpha') => number, x: number,
 *     y: number) => number}
 */
function shadeOf(surface){
    const dithered = surface.bitCount === 16;
    const count = dithered || surface.alpha === false ? 3 : CHANNELS.length;
    return (valueOf, x, y)=>{
        const lift = dithered ? DITHER[(y & 3) * 4 + (x & 3)] * 0x80 : 0;
        let pixel = 0;
        for (let index = 0; index < count; index++)
        {
            const value = valueOf(CHANNELS[index]);
            const five = Math.min(31, (value + lift) >>> 11);
            pixel |= (dithered ? five << 3 | five >>> 2 : (value >>> 8) & 0xff) << (index * 8);
        }
        return pixel >>> 0;
    };
}

/**
 * A rectangle between two vertices, its colour running from the one nearer
 * the left edge to the other (or, vertically, from the top edge down): the
 * near edge is that vertex's colour exactly, and every pixel after it a step
 * closer to the far one's.
 *
 * @param {import("./shapes.js").Painter} painter
 * @param {Vertex} first @param {Vertex} second
 * @param {boolean} vertical
 */
export function gradientRect(painter, first, second, vertical){
    const box = {
        left: Math.min(first.x, second.x),
        top: Math.min(first.y, second.y),
        right: Math.max(first.x, second.x),
        bottom: Math.max(first.y, second.y),
    };
    const area = intersectRect(box, painter.clip);
    if (isEmptyRect(area))
    {
        return;
    }
    const [near, far] = (vertical ? first.y <= second.y : first.x <= second.x)
        ? [first, second]
        : [second, first];
    const start = vertical ? box.top : box.left;
    const span = vertical ? box.bottom - box.top : box.right - box.left;
    const shade = shadeOf(painter.surface);
    // Along the shading the colour changes, across it only the dither, every four pixels.
    const across = painter.surface.bitCount === 16 ? 4 : 1;
    const [from, to] = vertical ? [area.top, area.bottom] : [area.left, area.right];
    const pixels = new Uint32Array((to - from) * across);
    for (let at = from; at < to; at++)
    {
        /** @param {'blue' | 'green' | 'red' | 'alpha'} channel */
        const valueOf = channel=>near[channel]
            + Math.floor((far[channel] - near[channel]) * (at - start) / span);
        for (let step = 0; step < across; step++)
        {
            pixels[(at - from) * across + step] = vertical ? shade(valueOf, step, at)
                : shade(valueOf, at, step);
        }
    }
    for (let y = area.top; y < area.bottom; y++)
    {
        for (let x = area.left; x < area.right; x++)
        {
            painter.plot(x, y, vertical ? pixels[(y - from) * across + x % across]
                : pixels[(x - from) * across + y % across]);
        }
    }
}

/**
 * A triangle shaded between its corners: each pixel's colour is the corners'
 * weighted by how near the pixel is to each, so a pixel on a corner is that
 * corner's colour. A triangle with no area covers no pixel.
 *
 * @param {import("./shapes.js").Painter} painter
 * @param {Vertex} a @param {Vertex} b @param {Vertex} c
 */
export function gradientTriangle(painter, a, b, c){
    const determinant = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
    if (determinant === 0)
    {
        return;
    }
    const clip = painter.clip;
    const top = Math.max(clip.top, Math.min(a.y, b.y, c.y));
    const bottom = Math.min(clip.bottom, Math.max(a.y, b.y, c.y));
    const edges = [[a, b], [b, c], [c, a]];
    const shade = shadeOf(painter.surface);
    for (let y = top; y < bottom; y++)
    {
        let [left, right] = [Infinity, -Infinity];
        for (const [from, to] of edges)
        {
            if ((from.y <= y) !== (to.y <= y))
            {
                const x = from.x + (y - from.y) * (to.x - from.x) / (to.y - from.y);
                left = Math.min(left, x);
                right = Math.max(right, x);
            }
        }
        for (let x = Math.max(clip.left, Math.ceil(left)); x < Math.min(clip.right,
            Math.ceil(right)); x++)
        {
            const ofA = (b.y - c.y) * (x - c.x) + (c.x - b.x) * (y - c.y);
            const ofB = (c.y - a.y) * (x - c.x) + (a.x - c.x) * (y - c.y);
            const ofC = determinant - ofA - ofB;
            // Divided once, whole: weights rounded first lose the last step of a colour.
            painter.plot(x, y, shade(channel=>Math.floor((ofA * a[channel] + ofB * b[channel]
                + ofC * c[channel]) / determinant), x, y));
        }
    }
}

/**
 * The rectangle each entry of a mesh spans, which is what it counts in a DC's bounds.
 *
 * @param {Vertex[]} vertices @param {number[][]} mesh
 * @returns {import("./contract.js").Rect[]}
 */
export const meshBounds = (vertices, mesh)=>mesh.map(entry=>{
    const [xs, ys] = [entry.map(at=>vertices[at].x), entry.map(at=>vertices[at].y)];
    return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs),
        bottom: Math.max(...ys) };
});

/**
 * GradientFill over a mesh: each entry two vertex indices for a rectangle,
 * three for a triangle, all of them indices the caller has checked.
 *
 * @param {import("./shapes.js").Painter} painter
 * @param {Vertex[]} vertices
 * @param {number[][]} mesh
 * @param {number} mode
 */
export function gradientFill(painter, vertices, mesh, mode){
    for (const entry of mesh)
    {
        if (mode === GRADIENT_FILL_TRIANGLE)
        {
            gradientTriangle(painter, vertices[entry[0]], vertices[entry[1]], vertices[entry[2]]);
        }
        else
        {
            gradientRect(painter, vertices[entry[0]], vertices[entry[1]],
                mode === GRADIENT_FILL_RECT_V);
        }
    }
}
