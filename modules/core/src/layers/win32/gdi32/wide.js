/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a wide pen covers, as polygons: a band along each line, a join at each point between two
 * and a cap at each open end. Together, filled by WINDING, they are the stroke; WidenPath and
 * every wide line are drawn from them.
 *
 * The pen's middle goes through the middle of the pixels it passes, so half its width lies
 * either side of there: nine pixels are four before the line and four after (Wine's dib.c,
 * "wide pen - flat caps, mitred").
 */

/** ExtCreatePen's style word. */
const PS_STYLE_MASK = 0x0000000f;
const PS_TYPE_MASK = 0x000f0000;
const PS_GEOMETRIC = 0x00010000;
const PS_ENDCAP_MASK = 0x00000f00;
const PS_ENDCAP_SQUARE = 0x00000100;
const PS_ENDCAP_FLAT = 0x00000200;
const PS_JOIN_MASK = 0x0000f000;
const PS_JOIN_BEVEL = 0x00001000;
const PS_JOIN_MITER = 0x00002000;

/** SetMiterLimit's default: how many times its width a mitre may reach. */
export const MITER_LIMIT = 10;

/** The runs of a dashed geometric pen, painted and not by turns, in its widths. */
const DASHES = Object.freeze(/** @type {Record<number, readonly number[]>} */ ({
    1: [3, 1], 2: [1, 1], 3: [3, 1, 1, 1], 4: [3, 1, 1, 1, 1, 1],
}));

/** @typedef {{ x: number, y: number }} Point */

/**
 * @typedef {Object} Nib
 * @property {number} width
 * @property {'round' | 'square' | 'flat'} cap
 * @property {'round' | 'bevel' | 'miter'} join
 * @property {number} miterLimit
 * @property {number[] | null} dashes  In pixels.
 */

/** What WidenPath widens by with a pen that draws single pixels. @type {Nib} */
export const HAIRLINE = Object.freeze({ width: 1, cap: 'round', join: 'round',
    miterLimit: MITER_LIMIT, dashes: null });

/** @typedef {{ width?: number, extended?: number, brushStyle?: number, entries?: number[] }} Pen */

/**
 * How many device pixels a logical unit is across and down in a DC: its world transform, then
 * its window on its viewport. One where a DC has neither.
 *
 * @param {any} dc
 */
export function unitOf(dc){
    const { world, windowExt, viewportExt } = dc;
    const across = windowExt?.cx ? Math.abs(viewportExt.cx / windowExt.cx) : 1;
    const down = windowExt?.cy ? Math.abs(viewportExt.cy / windowExt.cy) : 1;
    return world ? { x: Math.hypot(world[0] * across, world[1] * down),
        y: Math.hypot(world[2] * across, world[3] * down) } : { x: across, y: down };
}

/**
 * A pen's width on the device: it is given in logical units, but a cosmetic pen and one of no
 * width are a pixel whatever the mapping (MSDN, CreatePen and ExtCreatePen).
 *
 * @param {Pen} pen @param {number} unit
 */
export const penWidth = (pen, unit)=>{
    const width = (pen.width ?? 1) | 0;
    return width <= 0 || pen.extended !== undefined
        && (pen.extended & PS_TYPE_MASK) !== PS_GEOMETRIC ? 1
        : Math.max(1, Math.round(width * unit));
};

/**
 * How a pen draws a stroke wider than a pixel, or null for one that draws single pixels.
 * CreatePen's wide pen is whole and round, whatever its style.
 *
 * @param {Pen} pen @param {number} [miterLimit] @param {number} [unit]  As `unitOf`'s.
 * @returns {Nib | null}
 */
export function nibOf(pen, miterLimit = MITER_LIMIT, unit = 1){
    const width = penWidth(pen, unit);
    const { extended } = pen;
    if (extended === undefined)
    {
        return width > 1 ? { width, cap: 'round', join: 'round', miterLimit, dashes: null } : null;
    }
    if ((extended & PS_TYPE_MASK) !== PS_GEOMETRIC)
    {
        return null;
    }
    const own = (pen.entries ?? []).map(run=>run * unit);
    // A table of its own runs is in logical units, and one of an odd length goes on by turns.
    const dashes = own.some(run=>run > 0) ? own.length % 2 === 0 ? own : [...own, ...own]
        : DASHES[extended & PS_STYLE_MASK]?.map(run=>run * width) ?? null;
    if (width === 1 && !dashes && (pen.brushStyle ?? 0) === 0)
    {
        return null;
    }
    const [cap, join] = [extended & PS_ENDCAP_MASK, extended & PS_JOIN_MASK];
    return {
        width,
        cap: cap === PS_ENDCAP_SQUARE ? 'square' : cap === PS_ENDCAP_FLAT ? 'flat' : 'round',
        join: join === PS_JOIN_BEVEL ? 'bevel' : join === PS_JOIN_MITER ? 'miter' : 'round',
        miterLimit,
        dashes,
    };
}

/**
 * @param {Point[]} points
 * @returns {Point[]} the same polygon, counterclockwise in the maths sense
 */
const wound = points=>{
    const twice = points.reduce((sum, a, index)=>{
        const b = points[(index + 1) % points.length];
        return sum + a.x * b.y - b.x * a.y;
    }, 0);
    return twice < 0 ? points.reverse() : points;
};

/**
 * An ellipse, by enough sides that it is a twentieth of a pixel out at most.
 *
 * @param {Point} centre @param {number} radiusX @param {number} radiusY
 * @returns {Point[]}
 */
export function ellipseAt({ x, y }, radiusX, radiusY){
    const sides = Math.max(4, Math.ceil(Math.PI * Math.sqrt(Math.max(radiusX, radiusY) / 0.1)
        / 4)) * 4;
    return Array.from({ length: sides }, (_, side)=>{
        const angle = 2 * Math.PI * side / sides;
        return { x: x + radiusX * Math.cos(angle), y: y + radiusY * Math.sin(angle) };
    });
}

/** @param {Point} at @param {number} half */
const discAt = (at, half)=>ellipseAt(at, half, half);

/** @typedef {{ left: number, top: number, right: number, bottom: number }} Rect */

/**
 * How far along the line from `from` it enters a rectangle and leaves it, both its length where
 * it never does.
 *
 * @param {Point} from @param {Point} to @param {number} length @param {Rect} rect
 */
function inside(from, to, length, rect){
    let [enters, leaves] = [0, 1];
    for (const [at, by, low, high] of [[from.x, to.x - from.x, rect.left, rect.right],
        [from.y, to.y - from.y, rect.top, rect.bottom]])
    {
        const [one, other] = by === 0 ? at >= low && at <= high ? [0, 1] : [1, 0]
            : [(low - at) / by, (high - at) / by];
        enters = Math.max(enters, by === 0 ? one : Math.min(one, other));
        leaves = Math.min(leaves, by === 0 ? other : Math.max(one, other));
    }
    return enters < leaves ? [enters * length, leaves * length] : [length, length];
}

/**
 * The painted runs of a dashed stroke, each a stroke of its own that turns where the line does.
 * Dashes outside `within` are left out: a line may be millions of pixels long.
 *
 * @param {Point[]} points @param {number[]} dashes @param {Rect | null} within
 * @returns {Point[][]}
 */
function dashed(points, dashes, within){
    const all = dashes.reduce((sum, one)=>sum + one, 0);
    /** @type {Point[][]} */
    const runs = [];
    let [which, left] = [0, dashes[0]];
    let run = [points[0]];
    for (let index = 1; index < points.length; index++)
    {
        const [from, to] = [points[index - 1], points[index]];
        const length = Math.hypot(to.x - from.x, to.y - from.y);
        const [enters, leaves] = within ? inside(from, to, length, within) : [0, length];
        const pointAt = (/** @type {number} */ far)=>({ x: from.x + (to.x - from.x) * far / length,
            y: from.y + (to.y - from.y) * far / length });
        let done = 0;
        while (length - done > left)
        {
            // Whole rounds of the dashes, before where it enters or after where it left.
            const rounds = Math.floor(((done < enters ? enters : done >= leaves ? length : done)
                - done - left) / all);
            if (rounds > 0)
            {
                done += rounds * all;
                run = [pointAt(done)];
                continue;
            }
            done += left;
            const at = pointAt(done);
            if (which % 2 === 0)
            {
                runs.push([...run, at]);
            }
            run = [at];
            which = (which + 1) % dashes.length;
            left = dashes[which];
        }
        left -= length - done;
        run.push(to);
    }
    return which % 2 === 0 ? [...runs, run] : runs;
}

/**
 * The polygons a stroke through the points covers, all wound one way and moved half a pixel, so
 * that a filler that asks at the centres of pixels fills what the pen covers.
 *
 * @param {Point[]} through @param {boolean} closed @param {Nib} nib
 * @param {Rect} [clip]  Where it is drawn: dashes that reach nothing of it may be left out.
 * @returns {Point[][]}
 */
export function strokeFigures(through, closed, nib, clip){
    const half = nib.width / 2;
    const points = through.map(({ x, y })=>({ x: x + 0.5, y: y + 0.5 }))
        .filter((point, index, all)=>index === 0 || point.x !== all[index - 1].x
            || point.y !== all[index - 1].y);
    const last = points.length - 1;
    if (closed && last > 0 && points[0].x === points[last].x && points[0].y === points[last].y)
    {
        points.pop();
    }
    if (points.length === 0)
    {
        return [];
    }
    if (points.length === 1)
    {
        // A line that goes nowhere is its two caps.
        const [{ x, y }] = points;
        return nib.cap === 'flat' ? [] : [nib.cap === 'round' ? discAt(points[0], half)
            : [{ x: x - half, y: y - half }, { x: x + half, y: y - half },
                { x: x + half, y: y + half }, { x: x - half, y: y + half }]];
    }
    if (nib.dashes)
    {
        // A dash reaches past its line by its corners, a round of the dashes past its place.
        const by = nib.width * 2 + nib.dashes.reduce((sum, one)=>sum + one, 0);
        const within = clip ? { left: clip.left - by, top: clip.top - by, right: clip.right + by,
            bottom: clip.bottom + by } : null;
        return dashed(closed ? [...points, points[0]] : points, nib.dashes, within)
            .flatMap(run=>outline(run, false, nib));
    }
    return outline(points, closed, nib);
}

/**
 * @param {Point[]} points  No two together the same.
 * @param {boolean} closed @param {Nib} nib
 * @returns {Point[][]}
 */
function outline(points, closed, nib){
    const half = nib.width / 2;
    const count = closed ? points.length : points.length - 1;
    /** Half the pen's width along each line. */
    const along = Array.from({ length: count }, (_, index)=>{
        const [a, b] = [points[index], points[(index + 1) % points.length]];
        const length = Math.hypot(b.x - a.x, b.y - a.y);
        return length === 0 ? { x: 0, y: 0 }
            : { x: (b.x - a.x) / length * half, y: (b.y - a.y) / length * half };
    });
    const pieces = along.map((d, index)=>{
        const [a, b] = [points[index], points[(index + 1) % points.length]];
        const before = nib.cap === 'square' && !closed && index === 0 ? 1 : 0;
        const after = nib.cap === 'square' && !closed && index === count - 1 ? 1 : 0;
        const from = { x: a.x - before * d.x, y: a.y - before * d.y };
        const to = { x: b.x + after * d.x, y: b.y + after * d.y };
        return [{ x: from.x - d.y, y: from.y + d.x }, { x: to.x - d.y, y: to.y + d.x },
            { x: to.x + d.y, y: to.y - d.x }, { x: from.x + d.y, y: from.y - d.x }];
    });
    for (let index = closed ? 0 : 1; index < count; index++)
    {
        pieces.push(joinAt(points[index], along[(index + count - 1) % count], along[index], nib));
    }
    if (!closed && nib.cap === 'round')
    {
        pieces.push(discAt(points[0], half), discAt(points[points.length - 1], half));
    }
    return pieces.map(wound);
}

/**
 * What fills the outside of a turn: a disc, the triangle between the two bands' corners, or that
 * and the tip their edges meet at, unless it is further than the limit.
 *
 * @param {Point} at @param {Point} into @param {Point} out  Half a width along each line.
 * @param {Nib} nib
 * @returns {Point[]}
 */
function joinAt(at, into, out, nib){
    const half = nib.width / 2;
    // The tip is 1 / cos(half the turn) half widths out, and the corners' sum points at it.
    const cosine = Math.sqrt(Math.max(0, (1 + (into.x * out.x + into.y * out.y) / half ** 2) / 2));
    // A curve turns so little at each of its points that the tip is the disc's edge.
    const round = nib.join === 'round';
    if (round && half * (1 - cosine) > 0.05)
    {
        return discAt(at, half);
    }
    const side = into.x * out.y - into.y * out.x > 0 ? 1 : -1;
    const a = { x: at.x + side * into.y, y: at.y - side * into.x };
    const b = { x: at.x + side * out.y, y: at.y - side * out.x };
    if (nib.join === 'bevel' || !round && cosine * nib.miterLimit < 1)
    {
        return [at, a, b];
    }
    const reach = 1 / (2 * cosine ** 2);
    return [at, a, { x: at.x + (a.x + b.x - 2 * at.x) * reach,
        y: at.y + (a.y + b.y - 2 * at.y) * reach }, b];
}
