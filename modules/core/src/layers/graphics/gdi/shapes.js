/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Lines, rectangles, ellipses and polygons.
 *
 * The filling convention is the whole subject of this file, and it is Windows':
 * a filled figure covers `[left, right)` by `[top, bottom)`. The leading edge is
 * in and the trailing edge is out, so two rectangles that share an edge paint
 * that edge exactly once, and a tiled surface has no seam and no doubled column.
 * `LineTo` is the same rule read along one dimension: it draws from the current
 * position up to but not including its endpoint, which is what makes a polyline
 * of joined segments paint each junction once.
 *
 * The figures a pen outlines -- Rectangle, Ellipse, Polygon -- are drawn on the
 * boundary of that same half-open rectangle, so their border occupies
 * `right - 1` and `bottom - 1` and the whole figure still fits inside the
 * rectangle the program named.
 *
 * Lines are Bresenham: integer arithmetic, one pixel per step along the major
 * axis, and no floating point anywhere on the path. A step half way between two
 * pixels takes the one with the smaller coordinate, whichever way the line goes.
 */

import { R2_COPYPEN, rop2Table } from './rop.js';
import { pixelOperation } from './words.js';
import { TRANSPARENT_PIXEL } from './brush.js';
import { colorToPixel, intersectRect, isEmptyRect, surfaceBounds } from './surface.js';

/** Pen styles: the one that paints whole, and the one that paints nothing. */
export const PS_SOLID = 0;
export const PS_NULL = 5;

/**
 * The runs of a one-pixel pen, painted and not by turns, by its style: PS_DASH, PS_DOT,
 * PS_DASHDOT and PS_DASHDOTDOT. PS_DASH is what Windows' own pictures have (Wine's dib.c,
 * "clipped dashed hlines"); the other three no test of Wine's draws.
 *
 * @type {Readonly<Record<number, readonly number[]>>}
 */
export const PEN_DASHES = Object.freeze({
    1: [18, 6], 2: [3, 3], 3: [9, 6, 3, 6], 4: [9, 3, 3, 3, 3, 3],
});

/** Polygon fill modes. */
export const ALTERNATE = 1;
export const WINDING = 2;

/**
 * @typedef {Object} Painter
 * @property {import("./contract.js").Surface} surface
 * @property {import("./contract.js").Rect} clip
 * @property {boolean} copies  Whether a pixel plotted replaces what is there, whatever it was.
 * @property {(x: number, y: number, pixel: number) => void} plot
 * @property {(rect: import("./contract.js").Rect) => Painter} narrow
 */

/**
 * Everything that draws goes through one pixel writer, so the clip test and the
 * binary raster operation are applied in one place rather than at each caller.
 *
 * `narrow` exists because a clip that tightens for one call -- ETO_CLIPPED is
 * the only one so far -- must intersect with the context's clip rather than
 * replace it, and a painter whose bounds live in a closure cannot be narrowed
 * by copying the object.
 *
 * @param {import("./contract.js").Surface} surface
 * @param {import("./contract.js").Rect} [clip]
 * @param {number} [rop2]
 * @returns {Painter}
 */
export function createPainter(surface, clip, rop2){
    const bounds = intersectRect(clip ?? surfaceBounds(surface), surfaceBounds(surface));
    const mode = rop2 ?? R2_COPYPEN;
    const write = mode === R2_COPYPEN ? surface.write : pixelOperation(surface, rop2Table(mode));
    return {
        surface,
        clip: bounds,
        /** Whether a pixel plotted replaces what is there, whatever it was. */
        copies: mode === R2_COPYPEN,
        plot(x, y, pixel){
            if (pixel === TRANSPARENT_PIXEL)
            {
                return;
            }
            if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom)
            {
                return;
            }
            write(x, y, pixel, 0);
        },
        narrow(rect){
            return createPainter(surface, intersectRect(bounds, rect), mode);
        },
    };
}

/**
 * @typedef {Object} Pen
 * @property {number} style
 * @property {number} width
 * @property {number} color
 * @property {readonly number[]} [dashes]  The runs of a dashed pen, painted first.
 * @property {number | null} [gap]  The colour between them, none where it is left alone.
 */

/**
 * The pixel of a pen `count` pixels into its stroke.
 *
 * @param {Pen} pen @returns {(count: number) => number}
 */
function pixelsOf(pen){
    const pixel = colorToPixel(pen.color);
    const { dashes } = pen;
    if (!dashes)
    {
        return ()=>pixel;
    }
    const gap = pen.gap === null || pen.gap === undefined ? TRANSPARENT_PIXEL
        : colorToPixel(pen.gap);
    const row = dashes.flatMap((run, index)=>new Array(run).fill(index % 2 === 0 ? pixel : gap));
    return count=>row[count % row.length];
}

/**
 * Stamps one point of a line. A pen wider than a pixel is drawn as a square
 * centred on the path -- an approximation of a geometric pen's round join, and
 * the placeholder stays until there is a reason to model joins properly.
 *
 * @param {Painter} painter
 * @param {number} x
 * @param {number} y
 * @param {number} width
 * @param {number} pixel
 */
function stamp(painter, x, y, width, pixel){
    if (width <= 1)
    {
        painter.plot(x, y, pixel);
        return;
    }
    const before = (width - 1) >> 1;
    for (let dy = -before; dy < width - before; dy++)
    {
        for (let dx = -before; dx < width - before; dx++)
        {
            painter.plot(x + dx, y + dy, pixel);
        }
    }
}

/**
 * @param {Pen} pen
 * @returns {boolean} whether the pen paints at all
 */
function penPaints(pen){
    return pen.style !== PS_NULL;
}

/**
 * Bresenham from one point to another, excluding the endpoint. Answers how far into its
 * dashes the pen is then: a pixel the clip hides counts too.
 *
 * @param {Painter} painter @param {number} x0 @param {number} y0
 * @param {number} x1 @param {number} y1 @param {Pen} pen
 * @param {number} [begun]  How far into its dashes the pen starts.
 * @returns {number}
 */
export function line(painter, x0, y0, x1, y1, pen, begun = 0){
    if (!penPaints(pen))
    {
        return begun;
    }
    const pixelAt = pixelsOf(pen);
    const width = Math.max(1, pen.width | 0);
    const stepX = x0 < x1 ? 1 : -1;
    const stepY = y0 < y1 ? 1 : -1;
    const spanX = Math.abs(x1 - x0);
    const spanY = Math.abs(y1 - y0);
    const flat = spanX >= spanY;
    const major = flat ? spanX : spanY;
    const minor = flat ? spanY : spanX;
    // Twice the distance from the row or column, over the major span: past half a pixel the
    // line steps, and at exactly half only where the step is to the smaller coordinate.
    let error = -major - ((flat ? stepY : stepX) < 0 ? 0 : 1);
    let x = x0;
    let y = y0;
    for (let count = 0; count < major; count++)
    {
        stamp(painter, x, y, width, pixelAt(begun + count));
        error += 2 * minor;
        const step = error >= 0;
        if (step)
        {
            error -= 2 * major;
        }
        x += flat || step ? stepX : 0;
        y += !flat || step ? stepY : 0;
    }
    return begun + major;
}

/**
 * The lines from each point to the next, as one stroke.
 *
 * @param {Painter} painter @param {Point[]} points @param {Pen} pen
 */
export function polyline(painter, points, pen){
    let count = 0;
    for (let index = 1; index < points.length; index++)
    {
        const [from, to] = [points[index - 1], points[index]];
        count = line(painter, from.x, from.y, to.x, to.y, pen, count);
    }
}

/**
 * @param {Painter} painter
 * @param {import("./contract.js").Rect} rect
 * @param {import("./contract.js").PatternSource} pattern
 */
export function fillRect(painter, rect, pattern){
    const area = intersectRect(rect, painter.clip);
    if (isEmptyRect(area))
    {
        return;
    }
    // One colour copied over is one run a row, which the surface writes as
    // such rather than as a call a pixel.
    if (pattern.solid !== undefined && painter.copies && painter.surface.fill)
    {
        painter.surface.fill(area.left, area.top, area.right, area.bottom, pattern.solid);
        return;
    }
    for (let y = area.top; y < area.bottom; y++)
    {
        for (let x = area.left; x < area.right; x++)
        {
            painter.plot(x, y, pattern(x, y));
        }
    }
}

/**
 * A one-pixel border drawn inside the rectangle, not around it: the frame's
 * outer edge is the rectangle's own half-open boundary.
 *
 * @param {Painter} painter
 * @param {import("./contract.js").Rect} rect
 * @param {import("./contract.js").PatternSource} pattern
 */
export function frameRect(painter, rect, pattern){
    if (isEmptyRect(rect))
    {
        return;
    }
    fillRect(painter, { ...rect, bottom: rect.top + 1 }, pattern);
    fillRect(painter, { ...rect, top: rect.bottom - 1 }, pattern);
    fillRect(painter, { ...rect, right: rect.left + 1 }, pattern);
    fillRect(painter, { ...rect, left: rect.right - 1 }, pattern);
}

/**
 * Rectangle: the brush fills the interior, the pen outlines the boundary, and
 * together they cover `[left, right - 1]` by `[top, bottom - 1]`. The outline is one stroke
 * from the top right corner leftwards and round, so a rectangle of one pixel has none (Wine's
 * dib.c "rectangles").
 *
 * @param {Painter} painter @param {import("./contract.js").Rect} rect
 * @param {Pen} pen @param {import("./contract.js").PatternSource} pattern
 */
export function rectangle(painter, rect, pen, pattern){
    if (rect.right - 1 < rect.left || rect.bottom - 1 < rect.top)
    {
        return;
    }
    if (!penPaints(pen))
    {
        // Without a pen the brush alone covers one less each way, from the
        // same corner: bands a pen-less gradient draws a pixel apart meet edge
        // to edge, where filling only inside the outline left each band's
        // first row unpainted.
        fillRect(painter, { ...rect, right: rect.right - 1, bottom: rect.bottom - 1 }, pattern);
        return;
    }
    fillRect(painter, {
        left: rect.left + 1,
        top: rect.top + 1,
        right: rect.right - 1,
        bottom: rect.bottom - 1,
    }, pattern);
    const [right, bottom] = [rect.right - 1, rect.bottom - 1];
    const start = { x: right, y: rect.top };
    polyline(painter, [start, { x: rect.left, y: rect.top }, { x: rect.left, y: bottom },
        { x: right, y: bottom }, start], { ...pen, width: 1 });
}

/**
 * Ellipse: the same half-open bounding box, with the curve on its boundary.
 *
 * The outline is taken as the border of the filled set rather than walked with
 * a curve rasteriser, which is shorter and, more usefully, cannot disagree with
 * the fill about where the edge is -- a one-pixel gap between an outline and its
 * own interior is the classic way this goes wrong.
 *
 * @param {Painter} painter
 * @param {import("./contract.js").Rect} rect
 * @param {Pen} pen
 * @param {import("./contract.js").PatternSource} pattern
 */
export function ellipse(painter, rect, pen, pattern){
    const right = rect.right - 1;
    const bottom = rect.bottom - 1;
    if (right < rect.left || bottom < rect.top)
    {
        return;
    }
    const centreX = (rect.left + right) / 2;
    const centreY = (rect.top + bottom) / 2;
    // A degenerate axis is half a pixel wide, not zero: that keeps the single
    // row or column of a flat ellipse inside the figure instead of dividing by
    // nothing.
    const radiusX = Math.max((right - rect.left) / 2, 0.5);
    const radiusY = Math.max((bottom - rect.top) / 2, 0.5);
    /** @param {number} x @param {number} y */
    const inside = (x, y)=>{
        const dx = (x - centreX) / radiusX;
        const dy = (y - centreY) / radiusY;
        return (dx * dx) + (dy * dy) <= 1;
    };
    for (let y = rect.top; y <= bottom; y++)
    {
        for (let x = rect.left; x <= right; x++)
        {
            if (inside(x, y))
            {
                painter.plot(x, y, pattern(x, y));
            }
        }
    }
    if (!penPaints(pen))
    {
        return;
    }
    const pixel = colorToPixel(pen.color);
    const width = Math.max(1, pen.width | 0);
    for (let y = rect.top; y <= bottom; y++)
    {
        for (let x = rect.left; x <= right; x++)
        {
            const edge = inside(x, y)
                && (!inside(x - 1, y) || !inside(x + 1, y)
                    || !inside(x, y - 1) || !inside(x, y + 1));
            if (edge)
            {
                stamp(painter, x, y, width, pixel);
            }
        }
    }
}

/**
 * @typedef {Object} Point
 * @property {number} x
 * @property {number} y
 */

/**
 * Polygon: scanline fill, then the edges stroked with the pen.
 *
 * @param {Painter} painter
 * @param {Point[]} points
 * @param {Pen} pen
 * @param {import("./contract.js").PatternSource} pattern
 * @param {number} [fillMode]
 */
export function polygon(painter, points, pen, pattern, fillMode){
    if (points.length < 2)
    {
        return;
    }
    polyPolygon(painter, [points], pen, pattern, fillMode);
}

/**
 * Several polygons filled as one figure and each outlined: scanline fill,
 * then the edges stroked with the pen.
 *
 * Each scanline is sampled at its centre and a span runs from the first pixel
 * centre at or after the left crossing to the last one strictly before the
 * right crossing -- half-open, the same rule as every other filled figure here,
 * so two polygons sharing an edge do not paint it twice. The crossings of every
 * polygon are counted together, which is what makes one polygon inside another
 * a hole under ALTERNATE and not under WINDING when they wind the same way.
 *
 * @param {Painter} painter
 * @param {Point[][]} rings  Each closed, its last point joined to its first.
 * @param {Pen} pen
 * @param {import("./contract.js").PatternSource} pattern
 * @param {number} [fillMode]
 * @param {{ fill?: boolean, stroke?: boolean }} [parts]  Which of the two to draw.
 */
export function polyPolygon(painter, rings, pen, pattern, fillMode,
    { fill = true, stroke = true } = {})
{
    const figures = rings.filter(points=>points.length >= 2);
    if (figures.length === 0)
    {
        return;
    }
    if (fill)
    {
        fillRings(painter, figures, pattern, (fillMode ?? ALTERNATE) === WINDING);
    }
    if (!stroke)
    {
        return;
    }
    figures.forEach(points=>polyline(painter, [...points, points[0]], pen));
}

/**
 * @param {Painter} painter @param {Point[][]} rings
 * @param {import("./contract.js").PatternSource} pattern @param {boolean} winding
 */
function fillRings(painter, rings, pattern, winding){
    /** @type {{ from: Point, to: Point }[]} */
    const edges = rings.flatMap(points=>points.map((from, index)=>
        ({ from, to: points[(index + 1) % points.length] })))
        .filter(edge=>edge.from.y !== edge.to.y);
    if (edges.length === 0)
    {
        return;
    }
    const top = Math.max(painter.clip.top, edges.reduce((least, edge)=>
        Math.min(least, edge.from.y, edge.to.y), Infinity));
    const bottom = Math.min(painter.clip.bottom, edges.reduce((most, edge)=>
        Math.max(most, edge.from.y, edge.to.y), -Infinity) + 1);
    for (let y = top; y < bottom; y++)
    {
        const sample = y + 0.5;
        /** @type {{ x: number, direction: number }[]} */
        const crossings = [];
        for (const { from, to } of edges)
        {
            if ((from.y <= sample) === (to.y <= sample))
            {
                continue;
            }
            const ratio = (sample - from.y) / (to.y - from.y);
            crossings.push({
                x: from.x + (ratio * (to.x - from.x)),
                direction: to.y > from.y ? 1 : -1,
            });
        }
        crossings.sort((a, b)=>a.x - b.x);
        let count = 0;
        for (let index = 0; index < crossings.length - 1; index++)
        {
            count += winding ? crossings[index].direction : 1;
            const covered = winding ? count !== 0 : (count % 2) !== 0;
            if (!covered)
            {
                continue;
            }
            const left = Math.max(painter.clip.left, Math.ceil(crossings[index].x - 0.5));
            const right = Math.min(painter.clip.right,
                Math.ceil(crossings[index + 1].x - 0.5));
            for (let x = left; x < right; x++)
            {
                painter.plot(x, y, pattern(x, y));
            }
        }
    }
}
