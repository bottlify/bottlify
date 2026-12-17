/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A TrueType glyph's outline, read from 'glyf' as the OpenType specification
 * lays it out, and drawn into coverage: what DirectWrite draws a face loaded
 * from a file with. The faces of the system collection are the browser's to
 * draw (`system.js`); a program's own font - a managed program's, WPF reading
 * its fonts as files - has nothing else to draw it.
 *
 * Contours are quadratic B-splines: two off-curve points in a row have an
 * implied on-curve point between them. A composite glyph is its components,
 * each moved (and scaled) as its record says. Coverage is the share of 4x4
 * samples of a pixel inside the outline under the non-zero winding rule,
 * which is TrueType's fill.
 */

/** @typedef {import('../../../system/byte-range.js').ByteRange} ByteRange */
import { NoRoom } from '@bottlify/cellar';
import { viewOf } from './sfnt.js';

/** Simple glyph flags. */
const ON_CURVE = 0x01;
const X_SHORT = 0x02;
const Y_SHORT = 0x04;
const REPEAT = 0x08;
const X_SAME_OR_POSITIVE = 0x10;
const Y_SAME_OR_POSITIVE = 0x20;
/** Composite glyph flags. */
const ARGS_ARE_WORDS = 0x0001;
const ARGS_ARE_XY = 0x0002;
const HAVE_SCALE = 0x0008;
const MORE_COMPONENTS = 0x0020;
const HAVE_XY_SCALE = 0x0040;
const HAVE_2X2 = 0x0080;
/** How deep components may nest before a font is taken as broken. */
const MAX_DEPTH = 8;
/** Line segments a quadratic curve is drawn as. */
const CURVE_STEPS = 8;
/** Samples a pixel side. */
const SAMPLES = 4;

/**
 * @typedef {{ x: number, y: number, on: boolean }} Point
 * @typedef {Point[]} Contour
 */

/**
 * The outline reader of a face's tables: a glyph's contours in design units,
 * y up; none for a glyph with no outline or a face with no 'glyf'.
 *
 * @param {ReadonlyMap<string, import('./sfnt.js').FontBytes>} tables
 * @returns {(glyph: number) => Contour[]}
 */
export function outlinesOf(tables){
    const head = viewOf(tables.get('head'));
    const loca = viewOf(tables.get('loca'));
    const glyf = viewOf(tables.get('glyf'));
    const maxp = viewOf(tables.get('maxp'));
    const count = maxp && maxp.byteLength >= 6 ? maxp.getUint16(4) : 0;
    const shortLoca = head && head.byteLength >= 54 ? head.getInt16(50) === 0 : true;
    /** @param {number} glyph @returns {[number, number] | null} */
    const span = glyph=>{
        if (!loca || !glyf || glyph >= count)
        {
            return null;
        }
        const step = shortLoca ? 2 : 4;
        if ((glyph + 2) * step > loca.byteLength)
        {
            return null;
        }
        const at = (/** @type {number} */ i)=>(shortLoca ? loca.getUint16(i * 2) * 2
            : loca.getUint32(i * 4));
        const from = at(glyph);
        const to = at(glyph + 1);
        return to > from && to <= glyf.byteLength ? [from, to] : null;
    };

    /** @param {number} glyph @param {number} depth @returns {Contour[]} */
    const read = (glyph, depth)=>{
        const where = span(glyph);
        if (!where || !glyf || depth > MAX_DEPTH)
        {
            return [];
        }
        const [from, to] = where;
        if (to - from < 10)
        {
            return [];
        }
        const contours = glyf.getInt16(from);
        return contours >= 0 ? simple(from, to, contours) : composite(from + 10, depth);
    };

    /**
     * Flags are run-length encoded, followed by X deltas and then Y deltas.
     * Count their bytes once, then walk all three streams into the contours.
     * @param {number} from @param {number} to @param {number} contours
     * @returns {Contour[]}
     */
    const simple = (from, to, contours)=>{
        const g = /** @type {NonNullable<typeof glyf>} */ (glyf);
        const ends = from + 10;
        const instructions = ends + 2 * contours;
        if (!contours || instructions + 2 > to)
        {
            return [];
        }
        const points = g.getUint16(instructions - 2) + 1;
        let flags = instructions + 2 + g.getUint16(instructions);
        let xAt = flags;
        let xBytes = 0;
        let yBytes = 0;
        for (let i = 0; i < points;)
        {
            if (xAt >= to)
            {
                return [];
            }
            const flag = g.getUint8(xAt++);
            if (flag & REPEAT && xAt >= to)
            {
                return [];
            }
            const repeat = flag & REPEAT ? 1 + g.getUint8(xAt++) : 1;
            xBytes += flag & X_SHORT ? repeat : flag & X_SAME_OR_POSITIVE ? 0 : repeat * 2;
            yBytes += flag & Y_SHORT ? repeat : flag & Y_SAME_OR_POSITIVE ? 0 : repeat * 2;
            i += repeat;
            if (i > points)
            {
                return [];
            }
        }
        let yAt = xAt + xBytes;
        if (yAt + yBytes > to)
        {
            return [];
        }
        /** @type {Contour[]} */
        const out = [];
        let x = 0;
        let y = 0;
        let i = 0;
        let flag = 0;
        let remaining = 0;
        for (let c = 0; c < contours; c++)
        {
            const end = g.getUint16(ends + c * 2);
            if (end < i || end >= points)
            {
                return [];
            }
            const contour = [];
            for (; i <= end; i++)
            {
                if (!remaining)
                {
                    flag = g.getUint8(flags++);
                    remaining = flag & REPEAT ? 1 + g.getUint8(flags++) : 1;
                }
                remaining--;
                if (flag & X_SHORT)
                {
                    const delta = g.getUint8(xAt++);
                    x += flag & X_SAME_OR_POSITIVE ? delta : -delta;
                }
                else if (!(flag & X_SAME_OR_POSITIVE))
                {
                    x += g.getInt16(xAt);
                    xAt += 2;
                }
                if (flag & Y_SHORT)
                {
                    const delta = g.getUint8(yAt++);
                    y += flag & Y_SAME_OR_POSITIVE ? delta : -delta;
                }
                else if (!(flag & Y_SAME_OR_POSITIVE))
                {
                    y += g.getInt16(yAt);
                    yAt += 2;
                }
                contour.push({ x, y, on: (flag & ON_CURVE) !== 0 });
            }
            out.push(contour);
        }
        return out;
    };

    /** @param {number} at @param {number} depth @returns {Contour[]} */
    const composite = (at, depth)=>{
        const g = /** @type {NonNullable<typeof glyf>} */ (glyf);
        /** @type {Contour[]} */
        const out = [];
        for (let more = true; more;)
        {
            const flags = g.getUint16(at);
            const component = g.getUint16(at + 2);
            at += 4;
            let dx;
            let dy;
            if (flags & ARGS_ARE_WORDS)
            {
                dx = g.getInt16(at);
                dy = g.getInt16(at + 2);
                at += 4;
            }
            else
            {
                dx = g.getInt8(at);
                dy = g.getInt8(at + 1);
                at += 2;
            }
            let [a, b, c, d] = [1, 0, 0, 1];
            const f2dot14 = (/** @type {number} */ offset)=>g.getInt16(offset) / 16384;
            if (flags & HAVE_SCALE)
            {
                a = d = f2dot14(at);
                at += 2;
            }
            else if (flags & HAVE_XY_SCALE)
            {
                a = f2dot14(at);
                d = f2dot14(at + 2);
                at += 4;
            }
            else if (flags & HAVE_2X2)
            {
                [a, b, c, d] = [f2dot14(at), f2dot14(at + 2), f2dot14(at + 4), f2dot14(at + 6)];
                at += 8;
            }
            // Point-matching offsets (ARGS_ARE_XY clear) are rare and taken as none.
            if (!(flags & ARGS_ARE_XY))
            {
                dx = 0;
                dy = 0;
            }
            for (const contour of read(component, depth + 1))
            {
                for (const point of contour)
                {
                    const { x, y } = point;
                    point.x = x * a + y * c + dx;
                    point.y = x * b + y * d + dy;
                }
                out.push(contour);
            }
            more = (flags & MORE_COMPONENTS) !== 0;
        }
        return out;
    };

    return glyph=>read(glyph, 0);
}

/**
 * A contour as the closed polygon its curves are drawn as.
 *
 * @param {Contour} contour
 * @param {(x: number, y: number) => void} emit
 */
function flatten(contour, emit){
    const n = contour.length;
    if (n === 0 || (n === 1 && contour[0].on))
    {
        return;
    }
    // Start on an on-curve point, an implied one between two off-curve ones if none.
    let first = contour.findIndex(point=>point.on);
    /** @type {Point} */
    let start;
    if (first < 0)
    {
        start = { x: (contour[0].x + contour[n - 1].x) / 2,
            y: (contour[0].y + contour[n - 1].y) / 2, on: true };
        first = 0;
    }
    else
    {
        start = contour[first];
        first += 1;
    }
    emit(start.x, start.y);
    let previous = start;
    /** @type {Point | null} */
    let control = null;
    for (let k = 0; k < n; k++)
    {
        const point = contour[(first + k) % n];
        if (point.on)
        {
            if (control)
            {
                curve(emit, previous, control, point);
                control = null;
            }
            else
            {
                emit(point.x, point.y);
            }
            previous = point;
        }
        else if (control)
        {
            const middle = { x: (control.x + point.x) / 2, y: (control.y + point.y) / 2,
                on: true };
            curve(emit, previous, control, middle);
            previous = middle;
            control = point;
        }
        else
        {
            control = point;
        }
    }
    if (control)
    {
        curve(emit, previous, control, start);
    }
}

/**
 * @param {(x: number, y: number) => void} emit
 * @param {Point} p0 @param {Point} p1 @param {Point} p2
 */
function curve(emit, p0, p1, p2){
    for (let step = 1; step <= CURVE_STEPS; step++)
    {
        const t = step / CURVE_STEPS;
        const u = 1 - t;
        emit(u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
            u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y);
    }
}

/**
 * A glyph drawn at `scale` pixels a design unit: its coverage, a byte a pixel,
 * rows down, and where its top-left pixel is from the glyph's origin on the
 * baseline (`left` right of it, `top` below it - negative above the baseline).
 *
 * @param {Contour[]} contours @param {number} scale
 * @param {ByteRange} work Coverage is borrowed until this scratch is reused.
 * @returns {{ left: number, top: number, width: number, height: number,
 *     coverage: Uint8Array }}
 */
export function rasterize(contours, scale, work){
    // Each flattened contour ends where it started. Keep only the edges
    // needed for scan conversion, in pixels with y down.
    /** @type {{ x0: number, y0: number, x1: number, y1: number, dir: number }[]} */
    const edges = [];
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    let previousX = 0;
    let previousY = 0;
    let first = true;
    /** @param {number} u @param {number} v */
    const emit = (u, v)=>{
        const x = u * scale;
        const y = -v * scale;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
        if (!first && previousY !== y)
        {
            edges.push(previousY < y ? { x0: previousX, y0: previousY, x1: x, y1: y, dir: 1 }
                : { x0: x, y0: y, x1: previousX, y1: previousY, dir: -1 });
        }
        first = false;
        previousX = x;
        previousY = y;
    };
    for (const contour of contours)
    {
        first = true;
        flatten(contour, emit);
    }
    if (left === Infinity)
    {
        return { left: 0, top: 0, width: 0, height: 0, coverage: work.bytes.subarray(0, 0) };
    }
    left = Math.floor(left);
    top = Math.floor(top);
    const width = Math.ceil(right) - left + 1;
    const height = Math.ceil(bottom) - top + 1;
    const size = width * height;
    if (!Number.isSafeInteger(size) || size > 0xffffffff)
    {
        throw new NoRoom('glyph', size, 'after');
    }
    work.reserve(size);
    const coverage = work.bytes.subarray(0, size);
    coverage.fill(0);
    // Sixteen covered samples saturate a pixel. Count in its final byte.
    const full = SAMPLES * SAMPLES;
    /** @type {{ x: number, dir: number }[]} */
    const crossings = [];
    for (let row = 0; row < height * SAMPLES; row++)
    {
        const y = top + (row + 0.5) / SAMPLES;
        let used = 0;
        for (const edge of edges)
        {
            if (y >= edge.y0 && y < edge.y1)
            {
                const crossing = crossings[used++] ??= { x: 0, dir: 0 };
                crossing.x = edge.x0 + (y - edge.y0) * (edge.x1 - edge.x0)
                    / (edge.y1 - edge.y0);
                crossing.dir = edge.dir;
            }
        }
        crossings.length = used;
        crossings.sort((p, q)=>p.x - q.x);
        const pixelRow = Math.floor(row / SAMPLES) * width;
        let winding = 0;
        for (let i = 0; i < crossings.length - 1; i++)
        {
            winding += crossings[i].dir;
            if (winding === 0)
            {
                continue;
            }
            // Every horizontal sample whose centre lies in this span.
            const from = Math.ceil((crossings[i].x - left) * SAMPLES - 0.5);
            const to = Math.floor((crossings[i + 1].x - left) * SAMPLES - 0.5);
            for (let s = Math.max(0, from); s <= Math.min(width * SAMPLES - 1, to); s++)
            {
                const at = pixelRow + Math.floor(s / SAMPLES);
                if (coverage[at] < full)
                {
                    coverage[at]++;
                }
            }
        }
    }
    for (let i = 0; i < coverage.length; i++)
    {
        coverage[i] = Math.round(coverage[i] * 255 / full);
    }
    return { left, top, width, height, coverage };
}
