/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The drawing half of gdi32 over the raster in Rust (`raster-rust`): a device context's pixels, its
 * clip and its state go into one command of the run's memory, and the crate draws. What it is asked
 * is `contract.js`'s, by device context and in device pixels; what a pen, a brush and a colour are
 * is read from gdi32's own records, and a colour is resolved there, not here.
 *
 * Pixels are drawn where they lie. A surface that lies in no one piece of the run's memory
 * (`rows.js`) is gathered into a place of ours for the draw and put back after it.
 */

import { bufferReaching } from '@bottlify/cellar';
import { unsmoothed } from '../../win32/gdi32/faces.js';
import { nibOf, penWidth, unitOf } from '../../win32/gdi32/wide.js';
import { paletteEntryToPixel } from '../../win32/gdi32/structs.js';
import { DEFAULT_FONT } from './fonts.js';
import { builtInGlyph } from './glyphs.js';
import { bandsOf, rectsOf } from '../../win32/gdi32/regions.js';
import { liesIn } from '../../../system/buffer-now.js';
import { createGdiRaster } from './raster-rust/raster.js';
import { intersectRect, isEmptyRect, surfaceBounds, surfaceForPattern } from './surface.js';

/** SetBoundsRect's flag for a DC that accumulates what it draws. */
const DCB_ENABLE = 4;
const PS_TYPE_MASK = 0x000f0000, PS_GEOMETRIC = 0x00010000, PS_USERSTYLE = 7, PS_STYLE_MASK = 15;
const PS_ENDCAP_MASK = 0x0f00, PS_ENDCAP_SQUARE = 0x0100;
const PS_JOIN_MASK = 0xf000, PS_JOIN_MITER = 0x2000;
const PS_SOLID = 0, PS_NULL = 5;
const BS_SOLID = 0, BS_NULL = 1, BS_HATCHED = 2;
const OPAQUE = 2, R2_COPYPEN = 13, R2_NOP = 11, FLOODFILLSURFACE = 1;
const BLACKONWHITE = 1, HALFTONE = 4;
const BI_RLE8 = 1, BI_RLE4 = 2, BI_BITFIELDS = 3;
/** The numbers of what is no device context's. */
const DIB_ID = 0xfffffffd, COPY_ID = 0xfffffffc, TILE_ID = 0xfffffffb,
    PICTURE_ID = 0xfffffffa;
const NO_MASKS = Object.freeze([0, 0, 0]);
/** @type {number[]} */
const NO_COLOURS = [];
/** @type {Rect} */
const NOWHERE = Object.freeze({ left: 0, top: 0, right: 0, bottom: 0 });
const NO_MOVE = Object.freeze({ left: 0, top: 0, root: null });
const PATINVERT = 0x005a0049, DSTINVERT = 0x00550009;
/** What a call that should have returned a COLORREF says when it failed. */
export const CLR_INVALID = 0xffffffff;
const WHITE = 0x00ffffff;
/** Metrics for a context nobody told about a font. */
const FALLBACK_METRICS = Object.freeze({ cellWidth: 8, cellHeight: 16, ascent: 12 });
/** What a context draws with when the object table has no entry for the handle. */
const DEFAULT_PEN = Object.freeze({ style: PS_SOLID, width: 1, color: 0 });
const DEFAULT_BRUSH = Object.freeze({ style: BS_SOLID, color: WHITE, hatch: 0 });
/** Bytes of ours the arrays of a call are laid in, at first. */
const ROOM = 16 << 10;

/** @typedef {import('./contract.js').Surface} Surface */
/** @typedef {import('./contract.js').Rect} Rect */
/** @typedef {import('../../../system/slot-rows.js').Run} Run */

/** @param {Uint32Array} to @param {number} k @param {Rect} rect */
const rectInto = (to, k, rect)=>{
    to[k] = rect.left;
    to[k + 1] = rect.top;
    to[k + 2] = rect.right;
    to[k + 3] = rect.bottom;
    return k + 4;
};
/** The pixel a GetPixel asks for. */
const PIXEL = { left: 0, top: 0, right: 0, bottom: 0 };
/** A figure filled and outlined. @type {{ fill?: boolean, stroke?: boolean }} */
const WHOLE = Object.freeze({});
/** The rings a figure can be made of: of more points than one.
 * @param {{ x: number, y: number }[][]} rings */
function figuresOf(rings){
    for (const ring of rings)
    {
        if (ring.length < 2)
        {
            // cold: for a figure with a ring of one point, which draws nothing.
            return rings.filter(one=>one.length > 1);
        }
    }
    return rings;
}
/** The box of the call at hand. */
const SHAPE = { left: 0, top: 0, right: 0, bottom: 0 };
/** Two corners in either order as `SHAPE`. @param {number} left @param {number} top
 * @param {number} right @param {number} bottom */
const shapeOf = (left, top, right, bottom)=>{
    SHAPE.left = Math.min(left, right);
    SHAPE.top = Math.min(top, bottom);
    SHAPE.right = Math.max(left, right);
    SHAPE.bottom = Math.max(top, bottom);
    return SHAPE;
};
/** What is bound for a surface of no area. */
const ONE_PIXEL = Object.freeze({ width: 1, height: 1, pitch: 4, topDown: true, bitCount: 32,
    bytes: new Uint8Array(4) });
/** The drawing state of a context that has none of its own, as a DirectDraw GetDC's. */
// cold: once a GetDC of a surface.
const defaultState = ()=>({ pen: 0, brush: 0, font: 0, textColor: 0, bkColor: WHITE,
    bkMode: OPAQUE, rop2: R2_COPYPEN, textAlign: 0, position: { x: 0, y: 0 } });

/** @param {Rect} rect @param {number} x @param {number} y */
const holds = (rect, x, y)=>x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;

/** What holds every rectangle of some. @param {Rect[]} rects @returns {Rect} */
function boxOf(rects){
    // cold: for a clip of several pieces, once it is set.
    const box = { ...rects[0] };
    for (let at = 1; at < rects.length; at++)
    {
        box.left = Math.min(box.left, rects[at].left);
        box.top = Math.min(box.top, rects[at].top);
        box.right = Math.max(box.right, rects[at].right);
        box.bottom = Math.max(box.bottom, rects[at].bottom);
    }
    return box;
}

/** Whether a context's clip lets a pixel through. @param {any} context @param {number} x
 * @param {number} y */
function lets({ clip, clipRects }, x, y){
    if (clipRects === null)
    {
        return holds(clip, x, y);
    }
    for (let at = 0; at < clipRects.length; at++)
    {
        if (holds(clipRects[at], x, y))
        {
            return true;
        }
    }
    return false;
}

/**
 * The rectangle a line counts in a DC's bounds: both ends, grown for a geometric pen as Windows
 * grows it (Wine's dc.c test_boundsrect, "the wide pen heuristics").
 *
 * @param {any} pen @param {number} width
 * @param {{ x: number, y: number }} from @param {{ x: number, y: number }} to @returns {Rect}
 */
function lineShape(pen, width, from, to){
    const style = pen.extended === undefined ? (width > 1 ? PS_GEOMETRIC : 0) : pen.extended >>> 0;
    let by = 0;
    if ((style & PS_TYPE_MASK) === PS_GEOMETRIC)
    {
        const square = (style & PS_ENDCAP_MASK) === PS_ENDCAP_SQUARE;
        const inflate = Math.max(1, width) + 2;
        by = (style & PS_JOIN_MASK) === PS_JOIN_MITER
            ? square ? Math.floor((inflate * 15 + 1) / 2) : inflate * 5
            : square ? inflate - Math.floor(inflate / 4) : Math.floor((inflate + 1) / 2);
    }
    // cold: for a context that keeps its bounds.
    return { left: Math.min(from.x, to.x) - by, top: Math.min(from.y, to.y) - by,
        right: Math.max(from.x, to.x) + 1 + by, bottom: Math.max(from.y, to.y) + 1 + by };
}

/**
 * @param {{ run: Run, objects?: { get: (handle: number) => any },
 *     metrics?: (font: number) => import('./contract.js').TextMetrics,
 *     divergence?: (api: string, detail: string, kind?: string) => void,
 *     fonts?: import('./fonts.js').FontEngine,
 *     inRun?: (bytes: Uint8Array) => boolean }} options
 *     run: whose memory the pixels lie in; inRun: whether a view is of it
 */
export function createGdiDrawing({ run, objects = { get: ()=>null }, metrics: measure = ()=>
    FALLBACK_METRICS, divergence, fonts: engine, inRun = bytes=>liesIn(bytes, run.memory) })
{
    const fonts = engine?.available ? engine : null;
    const raster = createGdiRaster(run);
    const f = raster.layout;
    /** @type {Map<number, any>} */
    const contexts = new Map();
    /** @param {number} hdc @returns {any | null} */
    const contextOf = hdc=>contexts.get(hdc >>> 0) ?? null;

    /** A place of the run's, with a view of it. @param {number} bytes */
    const placed = bytes=>{
        const at = run.place(bytes, { name: 'raster' });
        if (!(at > 0))
        {
            throw Object.assign(new Error(`gdi: no room for ${bytes} bytes to draw with`),
                { name: 'NoRoom' });
        }
        const buffer = bufferReaching(run.memory, at + bytes);
        // cold: once a place, and a call asks for none of its own.
        return { at, word: at / 4, bytes, u8: new Uint8Array(buffer, at, bytes),
            words: new Uint32Array(buffer, at, bytes >>> 2) };
    };
    const command = placed(4 * f.GDI_WORDS);
    const { words } = command;
    /**
     * The crate's scratch, the largest a draw asked for.
     * @type {ReturnType<typeof placed> | null}
     */
    let scratch = null;
    /** Where the arrays of a call are laid, one after another: a larger place while one is short,
     * and the small ones go back at the next call. */
    let room = placed(ROOM);
    /** @type {ReturnType<typeof placed>[]} */
    const outgrown = [];
    let used = 0;
    /**
     * Bytes of ours for the call: their address, in `room` until the next.
     * @param {number} bytes
     */
    const lay = bytes=>{
        const need = bytes + 7 & ~7;
        if (used + need > room.bytes)
        {
            outgrown.push(room);
            room = placed(Math.max(need, 2 * room.bytes));
            used = 0;
        }
        used += need;
        return room.at + used - need;
    };
    /** The same, zero. @param {number} bytes */
    const layClear = bytes=>{
        const at = lay(bytes);
        room.u8.fill(0, at - room.at, at - room.at + bytes);
        return at;
    };
    /** An address into two words, low first. @param {number} lo @param {number} at */
    const address = (lo, at)=>{
        words[lo] = at >>> 0;
        words[lo + 1] = at / 2 ** 32;
    };
    /** Words of an array the crate reads, and where they are into the command: an address of two
     * words, then the bytes. @param {number} lo @param {ArrayLike<number>} values
     * @param {number} [count] */
    const bind = (lo, values, count = values.length)=>{
        const at = lay(4 * count);
        const from = at - room.at >>> 2;
        for (let k = 0; k < count; k++)
        {
            room.words[from + k] = values[k];
        }
        address(lo, at);
        words[lo + 2] = 4 * count;
        return from;
    };

    /**
     * Which bytes two surfaces share: a number for each view.
     * @type {WeakMap<Uint8Array, number>}
     */
    const views = new WeakMap();
    let viewsGiven = 0;
    /** @param {Uint8Array} bytes */
    const viewOf = bytes=>{
        const known = views.get(bytes);
        if (known !== undefined)
        {
            return known;
        }
        views.set(bytes, ++viewsGiven);
        return viewsGiven;
    };
    /** Whether the call has nothing to draw on or to read. */
    let clipToNothing = false;
    /** The buffer that was last found to be the run's. @type {ArrayBufferLike | null} */
    let ours = null;
    /** The copies made for the call, by what they are of: a surface drawn on and read from in one
     * call is one copy. @type {Map<object, { at: number, u8: Uint8Array }>} */
    const copies = new Map();
    /** @param {number} bytes */
    const copied = bytes=>{
        const at = lay(bytes);
        // cold: for pixels that lie outside the run or in no one piece.
        return { at, u8: room.u8.subarray(at - room.at, at - room.at + bytes) };
    };
    /** The copy the call draws on, and the part of it to put back.
     * @type {{ surface: any, u8: Uint8Array, rect: Rect } | null} */
    let drawnOn = null;
    /**
     * Where a surface's first stored row lies: where it is, or in a copy of ours.
     * @param {any} surface @param {Rect | null} drawn  as `bindSurface`'s
     */
    const placeOf = (surface, drawn)=>{
        const { bytes, offset = 0, pitch, height, gather } = surface;
        if (!gather && (bytes.buffer === ours || inRun(bytes)))
        {
            ours = bytes.buffer;
            return bytes.byteOffset + offset;
        }
        const rect = drawn ?? surfaceBounds(surface);
        const key = gather ? surface : bytes;
        let copy = copies.get(key);
        if (!copy)
        {
            copy = copied(gather ? pitch * height : bytes.length);
            gather || copy.u8.set(bytes);
            copies.set(key, copy);
        }
        gather && !isEmptyRect(rect) && surface.gather(copy.u8, rect);
        if (drawn)
        {
            drawnOn = { surface, u8: copy.u8, rect: drawn };
        }
        return copy.at + (gather ? 0 : offset);
    };

    /**
     * @param {number} base  a surface's first word in `into`
     * @param {any} surface @param {number} id @param {any} context  whose table of colours it
     *     has, where it may be drawn on
     * @param {number} masks  where its channels go, for colours of its own, or 0
     * @param {Rect | null} drawn  what of it the call may draw on, null where it only reads it
     * @param {Uint32Array} [into]
     */
    const bindSurface = (base, surface, id, context, masks, drawn, into = words)=>{
        if (surface.width <= 0 || surface.height <= 0)
        {
            // A window of no size: a pixel stands for it, and nothing is drawn.
            bindSurface(base, ONE_PIXEL, id, null, 0, null, into);
            clipToNothing = true;
            return;
        }
        const at = placeOf(surface, drawn);
        const depth = surface.bitCount ?? 32;
        into[base + f.id] = id;
        into[base + f.lo] = at >>> 0;
        into[base + f.hi] = at / 2 ** 32;
        into[base + f.view] = viewOf(surface.bytes);
        into[base + f.columns] = surface.width;
        into[base + f.rows] = surface.height;
        into[base + f.pitch] = surface.pitch;
        into[base + f.bytes] = surface.pitch * surface.height;
        into[base + f.ready] = 1;
        into[base + f.bottom_up] = surface.topDown ? 0 : 1;
        into[base + f.format] = surface.mono ? f.MONO_DDB
            : depth === 16 && surface.format === '565' ? f.RGB_565 : depth;
        if (depth <= 8 && !surface.mono && surface.palette)
        {
            tableInto(base, surface.palette, into);
            into[base + f.matches] = context ? matchesOf(context) / 4 : 0;
        }
        if (surface.masks && masks > 0)
        {
            words[masks + f.custom] = 1;
            words[masks + f.red] = surface.masks[0];
            words[masks + f.green] = surface.masks[1];
            words[masks + f.blue] = surface.masks[2];
        }
    };
    /** A table of colours. @param {number} base @param {number[]} colors
     * @param {Uint32Array} into */
    const tableInto = (base, colors, into)=>{
        const count = Math.min(256, colors.length);
        const table = lay(4 * count);
        for (let k = 0, at = table - room.at >>> 2; k < count; k++)
        {
            room.words[at + k] = colors[k];
        }
        into[base + f.palette_lo] = table >>> 0;
        into[base + f.palette_hi] = table / 2 ** 32;
        into[base + f.entries] = count;
    };
    /**
     * A surface that is only read: one that hangs past the edge of what it is a view of is copied,
     * black where there is nothing of it.
     * @param {number} base @param {any} surface @param {number} id @param {any} context
     * @param {number} masks
     */
    const bindRead = (base, surface, id, context, masks)=>{
        if (!apart(surface))
        {
            bindSurface(base, surface, id, context, masks, null);
            return;
        }
        const { width, height } = surface;
        const copy = copied(4 * width * height);
        for (let y = 0, at = copy.at - room.at >>> 2; y < height; y++)
        {
            surface.loadWords(y, 0, width, room.words, at + y * width);
        }
        copies.set(copy.u8, copy);
        bindSurface(base, { width, height, pitch: 4 * width, topDown: true, bitCount: 32,
            alpha: surface.alpha, bytes: copy.u8 }, COPY_ID, null, 0, null);
    };
    /** The colours a palette bitmap was last asked for, kept while it is bound: the crate's.
     * @param {any} context */
    const matchesOf = context=>{
        context.matches ??= run.place(f.MATCH_BYTES, { name: 'raster' });
        if (context.matchesClear !== true)
        {
            new Uint8Array(bufferReaching(run.memory, context.matches + f.MATCH_BYTES),
                context.matches, f.MATCH_BYTES).fill(0);
            context.matchesClear = true;
        }
        return context.matches;
    };

    /** Whether a view has to be drawn on by the whole it is of: it hangs past an edge of it, or
     * the whole lies in no one piece. @param {any} surface */
    const apart = surface=>surface.of !== undefined
        && (surface.of.over || surface.of.root.gather !== undefined);
    /** A mapping: where the origin lies, and which way the axes run.
     * @param {number} dc @param {number} left @param {number} top @param {number} across
     * @param {number} down */
    const mapped = (dc, left, top, across, down)=>{
        words[dc + f.mapped_dc] = 1;
        words[dc + f.window_cx] = 1;
        words[dc + f.window_cy] = 1;
        words[dc + f.viewport_x] = left;
        words[dc + f.viewport_y] = top;
        words[dc + f.viewport_cx] = across;
        words[dc + f.viewport_cy] = down;
    };
    /** A call begun on a context, its surface, clip and colours told.
     * @param {number} operation @param {any} context
     * @param {Rect} [seen]  where it may draw, if not where its clip lets it */
    const begin = (operation, context, seen = context.seen)=>{
        while (outgrown.length > 0)
        {
            run.give(/** @type {{ at: number }} */ (outgrown.pop()).at);
        }
        used = 0;
        // cold: after a call that made copies.
        copies.size > 0 && copies.clear();
        drawnOn = null;
        clipToNothing = false;
        words.fill(0);
        const { state, brushOrigin, pieces } = context;
        // A view that lies apart is drawn on where it lies on the whole, moved by a mapping.
        const on = apart(context.surface) ? context.surface.of : NO_MOVE;
        const surface = on === NO_MOVE ? context.surface : on.root;
        words[f.version] = f.GDI_VERSION;
        words[f.operation] = operation;
        bindSurface(f.dest, surface, context.hdc || 1, context, f.dest_masks, seen);
        on === NO_MOVE || mapped(f.dc, on.left, on.top, 1, 1);
        words[f.no_alpha] = surface.alpha === false ? 1 : 0;
        words[f.clipped] = 1;
        words[f.left] = seen.left;
        words[f.top] = seen.top;
        words[f.right] = seen.right;
        words[f.bottom] = seen.bottom;
        pieces && seen === context.seen && regionInto(seen, pieces);
        words[f.text] = state.textColor;
        words[f.background] = state.bkColor;
        words[f.opaque] = state.bkMode === OPAQUE ? 1 : 0;
        words[f.origin_x] = brushOrigin.x + on.left;
        words[f.origin_y] = brushOrigin.y + on.top;
        words[f.logical_count] = paletteInto(f.logical_lo, state);
    };
    /**
     * Where a context's clip lets pixels through, as the crate takes it: on the surface that is
     * drawn on, in bands where it is more than one rectangle (`regions.js`).
     * @param {any} context
     */
    const clipSeen = context=>{
        const { surface, clip, clipRects } = context;
        context.pieces = null;
        if (clipRects)
        {
            piecesSeen(context);
            return;
        }
        context.seen = apart(surface) ? moved(clip, surface.of) : clip;
    };
    /** `clipSeen` of a clip of several rectangles. @param {any} context */
    const piecesSeen = context=>{
        const { surface, clipRects } = context;
        /** @type {Rect[]} */
        let seen = clipRects;
        if (apart(surface))
        {
            seen = [];
            for (const one of clipRects)
            {
                const there = moved(one, surface.of);
                isEmptyRect(there) || seen.push(there);
            }
        }
        const pieces = rectsOf(bandsOf(seen));
        context.pieces = pieces.length > 1 ? pieces : null;
        context.seen = pieces.length > 0 ? boxOf(pieces) : NOWHERE;
    };
    /** A rectangle of a view on the whole it is of, as much as is there.
     * @param {Rect} rect @param {{ left: number, top: number, root: any }} on */
    // cold: once a clip is set on a window that hangs past the screen's edge.
    const moved = (rect, { left, top, root })=>({
        left: Math.max(0, rect.left + left), top: Math.max(0, rect.top + top),
        right: Math.min(root.width, rect.right + left),
        bottom: Math.min(root.height, rect.bottom + top) });
    /** The palette a context has selected, and how many entries it has.
     * @param {number} lo @param {any} state */
    const paletteInto = (lo, state)=>{
        const palette = objects.get(state.palette ?? 0);
        const count = palette?.type === 'palette' ? palette.attributes.entries.length : 0;
        if (count > 0)
        {
            bind(lo, palette.attributes.entries);
            words[lo + 3] = 1;
        }
        return count;
    };
    /** `begin` for a shape, whose word for the text's colour is its pen's hatch.
     * @param {number} operation @param {any} context */
    const beginShape = (operation, context)=>{
        begin(operation, context);
        words[f.pen_hatch] = 0;
        words[f.inputs_ready] = 1;
        words[f.rop2] = context.state.rop2;
    };
    /** `begin` for a DIB's rows taken or given, whose words for a brush's origin, the background
     * and its mode are the channels of the surface.
     * @param {number} operation @param {any} context */
    const beginDib = (operation, context)=>{
        begin(operation, context);
        const { masks, alpha } = context.surface;
        words[f.no_alpha] = alpha === false ? 1 : 0;
        words[f.surface_masked] = masks ? 1 : 0;
        words[f.surface_red] = masks ? masks[0] : 0;
        words[f.surface_green] = masks ? masks[1] : 0;
        words[f.surface_blue] = masks ? masks[2] : 0;
    };
    /** RGNDATA of a clip's pieces, in the order of their rows.
     * @param {Rect} box @param {Rect[]} pieces */
    const regionInto = (box, pieces)=>{
        const at = lay(32 + 16 * pieces.length);
        const to = room.words;
        let k = at - room.at >>> 2;
        address(f.clip_lo, at);
        words[f.clip_bytes] = 32 + 16 * pieces.length;
        words[f.clip_ready] = 1;
        to[k++] = 32;
        to[k++] = 1;
        to[k++] = pieces.length;
        to[k++] = 16 * pieces.length;
        k = rectInto(to, k, box);
        for (let one = 0; one < pieces.length; one++)
        {
            k = rectInto(to, k, pieces[one]);
        }
    };
    /**
     * The command drawn. What the crate does not do is said, and nothing is drawn by another way.
     * @param {string} api
     */
    const draw = api=>{
        if (clipToNothing)
        {
            words[f.clipped] = 1;
            words[f.right] = words[f.left];
        }
        let answer = raster.draw(command.word, scratch ? scratch.word : 0,
            scratch ? scratch.bytes : 0);
        if (answer === f.NEED_ROOM)
        {
            const need = raster.roomBytes(command.word);
            const before = scratch;
            scratch = placed(need + 7 & ~7);
            before && run.give(before.at);
            answer = raster.draw(command.word, scratch.word, scratch.bytes);
        }
        if (answer < 0)
        {
            divergence?.(api, `the raster answered ${answer} to operation ${
                words[f.operation]}: nothing was drawn`, 'loss');
            return 0;
        }
        const back = /** @type {{ surface: any, u8: Uint8Array, rect: Rect } | null} */ (drawnOn);
        if (back?.surface.scatter)
        {
            isEmptyRect(back.rect) || back.surface.scatter(back.u8, back.rect);
        }
        else
        {
            back?.surface.bytes.set(back.u8);
        }
        return answer;
    };

    /** @param {any} state */
    const colorsOfPalette = state=>{
        const palette = objects.get(state.palette ?? 0);
        return palette?.type !== 'palette' ? NO_COLOURS
            // cold: for a brush whose picture's table is indices into the palette.
            : palette.attributes.entries.map(paletteEntryToPixel);
    };
    /** A picture that tiles, in a descriptor of its own: its word number.
     * @param {any} pattern @param {any} context @param {number} masks */
    const tileOf = (pattern, context, masks)=>{
        const picture = surfaceForPattern(pattern, pattern.indices
            ? colorsOfPalette(context.state) : undefined);
        if (!picture)
        {
            return 0;
        }
        const at = layClear(f.TILE_BYTES);
        // cold: for a brush of a picture, whose surface is made here too.
        const tile = room.words.subarray(at - room.at >>> 2, at - room.at + f.TILE_BYTES >>> 2);
        bindSurface(0, picture, TILE_ID, null, masks, null, tile);
        tile[f.TILE_TEXT] = context.state.textColor;
        return at / 4;
    };
    /** The brush a call paints with: one it names, else the one selected.
     * @param {any} context @param {number} [handle] */
    const brushInto = (context, handle)=>{
        const record = objects.get(handle ?? context.state.brush);
        const given = record?.type === 'brush' ? record.attributes : DEFAULT_BRUSH;
        const style = given.style ?? BS_SOLID;
        const tile = style > BS_HATCHED && given.pattern
            ? tileOf(given.pattern, context, f.tile_masks) : 0;
        words[f.brush] = tile > 0 ? f.BITMAP_BRUSH
            : style === BS_NULL || style === BS_HATCHED ? style : BS_SOLID;
        words[f.color] = tile > 0 ? tile : given.color ?? 0;
        words[f.hatch] = given.hatch ?? 0;
        if (tile > 0)
        {
            words[f.tile_bytes] = f.TILE_BYTES;
            words[f.tile_ready] = 1;
        }
        return tile > 0 || style !== BS_NULL;
    };
    /** The pen of the call at hand: gdi32's record, its width on the device, and whether it has a
     * line but no ink. */
    const pen = { given: /** @type {any} */ (DEFAULT_PEN), width: 1, bare: false };
    /** The pen selected, by the device: into the command and `pen`. @param {any} context */
    const penInto = context=>{
        const record = objects.get(context.state.pen);
        const given = record?.type === 'pen' ? record.attributes : DEFAULT_PEN;
        const unit = unitOf(context.state);
        const width = penWidth(given, unit.x);
        const nib = given.style === PS_NULL ? null : nibOf(given, context.state.miterLimit, unit.x);
        if (nib && Math.abs(unit.x - unit.y) > unit.x / 64)
        {
            divergence?.('LineTo', 'a wide pen is as wide down as it is across, though the mapping'
                + ' is not the same both ways');
        }
        const extended = given.extended === undefined ? given.style & PS_STYLE_MASK
            : given.extended >>> 0;
        words[f.pen_style] = given.style === PS_NULL ? PS_NULL : extended;
        words[f.pen_width] = width;
        words[f.pen_color] = given.color ?? 0;
        pen.given = given;
        pen.width = width;
        pen.bare = false;
        nib && nibInto(context, given, nib, unit.x, extended);
        return pen;
    };
    /** What a wide pen has beside: its joins, its ink and its dashes.
     * @param {any} context @param {any} given @param {NonNullable<ReturnType<typeof nibOf>>} nib
     * @param {number} unit @param {number} extended */
    const nibInto = (context, given, nib, unit, extended)=>{
        MITER[0] = nib.miterLimit;
        words[f.miter_limit] = MITER_WORD[0];
        const by = given.brushStyle ?? BS_SOLID;
        const ink = by === BS_SOLID ? null : objects.get(given.ink)?.attributes
            ?? { style: by, color: given.color, hatch: given.hatch };
        if (ink?.style === BS_NULL)
        {
            words[f.pen_style] = PS_NULL;
            pen.bare = true;
            return;
        }
        const tile = ink?.pattern ? tileOf(ink.pattern, context, f.pen_tile_masks) : 0;
        if (tile > 0)
        {
            words[f.pen_hatch] = f.BITMAP_INK;
            words[f.pen_color] = tile;
            words[f.pen_tile_bytes] = f.TILE_BYTES;
            words[f.pen_tile_ready] = 1;
        }
        else if (ink?.style === BS_HATCHED)
        {
            words[f.pen_hatch] = (ink.hatch ?? 0) + 1;
            words[f.pen_color] = ink.color ?? 0;
        }
        if ((extended & PS_STYLE_MASK) === PS_USERSTYLE && nib.dashes)
        {
            const from = bind(f.dashes_lo, given.entries);
            words[f.dash_count] = given.entries.length;
            for (let k = 0; k < given.entries.length; k++)
            {
                room.words[from + k] = Math.round(given.entries[k] * unit);
            }
        }
    };
    /** Points in the command's array, one before them where there is one.
     * @param {{ x: number, y: number }[]} points @param {{ x: number, y: number }} [first] */
    const pointsInto = (points, first)=>{
        const count = points.length + (first ? 1 : 0);
        const at = lay(8 * count);
        let to = at - room.at >>> 2;
        if (first)
        {
            room.words[to++] = first.x;
            room.words[to++] = first.y;
        }
        for (let k = 0; k < points.length; k++)
        {
            room.words[to++] = points[k].x;
            room.words[to++] = points[k].y;
        }
        address(f.points_lo, at);
        words[f.points_bytes] = 8 * count;
        words[f.point_count] = count;
        words[f.inputs_ready] = 1;
    };
    /** The points of several rings, one after another, and how many each has.
     * @param {{ x: number, y: number }[][]} rings */
    const ringsInto = rings=>{
        if (rings.length === 1)
        {
            pointsInto(rings[0]);
            return;
        }
        // cold: a figure of several rings, a letter's outline or a region's.
        pointsInto(rings.flat());
        // cold: the same.
        bind(f.counts_lo, rings.map(one=>one.length));
        words[f.ring_count] = rings.length;
    };
    /** Where a call draws: a corner and its extents, or the far corner for a shape.
     * @param {number} x @param {number} y @param {number} width @param {number} height */
    const boxTo = (x, y, width, height)=>{
        words[f.x] = x;
        words[f.y] = y;
        words[f.width] = width;
        words[f.height] = height;
    };
    /** What it reads. @param {number} x @param {number} y @param {number} width
     * @param {number} height */
    const boxFrom = (x, y, width, height)=>{
        words[f.src_x] = x;
        words[f.src_y] = y;
        words[f.src_width] = width;
        words[f.src_height] = height;
    };
    /**
     * Which way the boxes of a blend run: a side that runs backwards on the device is told by its
     * mapping, as the crate takes what a program hands GdiAlphaBlend, whose extents are never
     * negative.
     * @param {number} dc  the box's mapping @param {number} x  its first word
     */
    const forwards = (dc, x)=>{
        const across = (words[x + 2] | 0) < 0 ? -1 : 1;
        const down = (words[x + 3] | 0) < 0 ? -1 : 1;
        if (across + down === 2)
        {
            return;
        }
        words[x] *= across;
        words[x + 1] *= down;
        words[x + 2] *= across;
        words[x + 3] *= down;
        mapped(dc, words[dc + f.viewport_x], words[dc + f.viewport_y], across, down);
    };
    /** The other context of a copy. @param {any} from @param {any} context */
    const sourceInto = (from, context)=>{
        bindRead(f.src, from.surface, from === context ? context.hdc || 1 : from.hdc || 2, from,
            f.src_masks);
        words[f.src_background] = from.state.bkColor;
        words[f.source_pal_count] = paletteInto(f.source_pal_lo, from.state);
    };
    /** @param {any} bits  a mask's context @param {any} context */
    const maskInto = (bits, context)=>{
        bindRead(f.mask_bitmap, bits.surface, bits.hdc || 3, null, 0);
        words[f.mask_is_dest] = bits.surface === context.surface ? 1 : 0;
    };

    /** Widens a DC's accumulated bounds by what of a rectangle lies on it.
     * @param {any} context @param {Rect} rect */
    const widen = (context, rect)=>{
        const grown = intersectRect(surfaceBounds(context.surface), rect);
        const was = context.state.boundingRect;
        if (!isEmptyRect(grown))
        {
            context.state.boundingRect = was ? {
                left: Math.min(was.left, grown.left), top: Math.min(was.top, grown.top),
                right: Math.max(was.right, grown.right), bottom: Math.max(was.bottom, grown.bottom),
            } : grown;
        }
    };
    const bounded = (/** @type {any} */ context)=>context.state.boundsState === DCB_ENABLE;
    /** The bounds widened by a shape as Windows counts it, within what holds the clip.
     * @param {any} context @param {Rect} shape */
    const byShape = (context, shape)=>widen(context, intersectRect(shape, context.clip));
    /** The same by each triangle or rectangle of a gradient. @param {any} context
     * @param {import('./contract.js').Vertex[]} vertices @param {number[][]} mesh */
    const byMesh = (context, vertices, mesh)=>{
        for (const corners of mesh)
        {
            const first = vertices[corners[0]];
            shapeOf(first.x, first.y, first.x, first.y);
            for (const index of corners)
            {
                const { x, y } = vertices[index];
                shapeOf(Math.min(SHAPE.left, x), Math.min(SHAPE.top, y), Math.max(SHAPE.right, x),
                    Math.max(SHAPE.bottom, y));
            }
            byShape(context, SHAPE);
        }
    };
    /** And by each line of a stroke. @param {any} context
     * @param {{ x: number, y: number }} from @param {{ x: number, y: number }[]} points */
    const byLines = (context, from, points)=>{
        for (const to of points)
        {
            byShape(context, lineShape(pen.given, pen.width, from, to));
            from = to;
        }
    };
    /**
     * `draw`, the context's bounds widened by every pixel it writes, where it keeps them.
     * @param {string} api @param {any} context
     */
    const drawBounded = (api, context)=>{
        if (!bounded(context))
        {
            return draw(api);
        }
        const at = layClear(16);
        const box = new Int32Array(room.u8.buffer, at, 4);
        address(f.result_lo, at);
        words[f.result_bytes] = 16;
        words[f.result_ready] = 1;
        const answer = draw(api);
        const { left, top } = apart(context.surface) ? context.surface.of : NO_MOVE;
        box[2] > box[0] && widen(context, { left: box[0] - left, top: box[1] - top,
            right: box[2] - left, bottom: box[3] - top });
        return answer;
    };

    /** The font of the text at hand. @type {any} */
    let lettersFont = DEFAULT_FONT;
    /** Its metrics, and its letters. @type {import('./contract.js').TextMetrics} */
    const letters = { ...FALLBACK_METRICS,
        glyphs: (text, read, arg)=>fonts?.string(text, lettersFont, read, arg) };
    const stretchModeOf = (/** @type {any} */ context)=>context.state.stretchMode ?? BLACKONWHITE;
    /** @param {any} context @returns {import('./contract.js').TextMetrics} */
    const metricsOf = context=>{
        const cell = measure(context.state.font);
        if (!fonts)
        {
            return cell;
        }
        const record = objects.get(context.state.font);
        const given = record?.type === 'font' ? record.attributes : DEFAULT_FONT;
        lettersFont = context.surface.bitCount <= 8 ? unsmoothed(given) : given;
        letters.cellWidth = cell.cellWidth;
        letters.cellHeight = cell.cellHeight;
        letters.ascent = cell.ascent;
        return letters;
    };
    /** A colour's call that answers one. @param {number} operation @param {any} context
     * @param {number} x @param {number} y @param {number} color @param {string} api */
    const colorCall = (operation, context, x, y, color, api)=>{
        begin(operation, context, operation === f.GET_PIXEL ? PIXEL : context.seen);
        words[f.x] = x;
        words[f.y] = y;
        words[f.color] = color;
        words[f.rop2] = context.state.rop2;
        return draw(api) === 1 ? words[f.value] >>> 0 : CLR_INVALID;
    };
    /** A rectangle a brush fills or frames. @param {number} operation @param {any} context
     * @param {Rect} rect @param {number} brush @param {string} api */
    const brushed = (operation, context, rect, brush, api)=>{
        beginShape(operation, context);
        boxTo(rect.left, rect.top, rect.right, rect.bottom);
        // A rectangle inside out has nothing in it, whichever way a mapping takes its corners.
        brushInto(context, brush) && context.state.rop2 !== R2_NOP && !isEmptyRect(rect)
            && drawBounded(api, context);
        return true;
    };
    /** A box the pen outlines and the brush fills. @param {number} operation @param {any} context
     * @param {Rect} rect @param {string} api */
    const figure = (operation, context, rect, api)=>{
        beginShape(operation, context);
        boxTo(rect.left, rect.top, rect.right, rect.bottom);
        if (penInto(context).bare && operation === f.RECTANGLE)
        {
            // A pen of no ink still has its line, which the brush keeps off.
            words[f.operation] = f.FILL_RECT;
            boxTo(rect.left + 1, rect.top + 1, Math.max(rect.left + 1, rect.right - 1),
                Math.max(rect.top + 1, rect.bottom - 1));
        }
        brushInto(context);
        draw(api);
        bounded(context) && byShape(context, rect);
        return true;
    };

    return {
        /** Gives a context the pixels it draws into. @param {number} hdc @param {any} surface
         * @param {any} [state]  gdi32's own record of it */
        bind(hdc, surface, state){
            this.release(hdc);
            const context = { hdc: hdc >>> 0, surface, state: state ?? defaultState(),
                clip: surfaceBounds(surface), clipRects: null, seen: null, pieces: null,
                brushOrigin: { x: 0, y: 0 },
                matches: undefined, matchesClear: false };
            clipSeen(context);
            contexts.set(context.hdc, context);
            return context;
        },
        /** @param {number} hdc @returns {any} the surface it had */
        release(hdc){
            const context = contextOf(hdc);
            context?.matches && run.give(context.matches);
            // cold: a context's end.
            contexts.delete(hdc >>> 0);
            return context ? context.surface : null;
        },
        contextOf,
        count: ()=>contexts.size,
        /** @param {number} hdc @param {Rect} rect */
        setClipRect(hdc, rect){
            const context = contextOf(hdc);
            if (!context)
            {
                return false;
            }
            context.clip = intersectRect(rect, surfaceBounds(context.surface));
            context.clipRects = null;
            clipSeen(context);
            return true;
        },
        /** To rectangles that do not overlap. @param {number} hdc @param {Rect[]} rects */
        setClipRegion(hdc, rects){
            const context = contextOf(hdc);
            if (!context)
            {
                return false;
            }
            const bounds = surfaceBounds(context.surface);
            /** @type {Rect[]} */
            const pieces = [];
            for (const rect of rects)
            {
                const piece = intersectRect(rect, bounds);
                isEmptyRect(piece) || pieces.push(piece);
            }
            if (pieces.length <= 1)
            {
                return this.setClipRect(hdc, pieces[0] ?? NOWHERE);
            }
            context.clip = boxOf(pieces);
            context.clipRects = pieces;
            clipSeen(context);
            return true;
        },
        /** @param {number} hdc @param {number} mode @returns {number} the previous mode */
        setStretchBltMode(hdc, mode){
            const context = contextOf(hdc);
            if (!context || (mode | 0) < BLACKONWHITE || (mode | 0) > HALFTONE)
            {
                return 0;
            }
            const previous = stretchModeOf(context);
            context.state.stretchMode = mode | 0;
            return previous;
        },
        /** @param {number} hdc */
        getStretchBltMode(hdc){
            const context = contextOf(hdc);
            return context ? stretchModeOf(context) : 0;
        },
        /** @param {number} hdc @param {number} align @returns {number} the previous value */
        setTextAlign(hdc, align){
            const context = contextOf(hdc);
            if (!context)
            {
                return CLR_INVALID;
            }
            const previous = context.state.textAlign;
            context.state.textAlign = align >>> 0;
            return previous;
        },
        getTextAlign: (/** @type {number} */ hdc)=>contextOf(hdc)?.state.textAlign ?? CLR_INVALID,
        /** @param {number} hdc @param {number} x @param {number} y */
        setBrushOrgEx(hdc, x, y){
            const context = contextOf(hdc);
            if (context)
            {
                context.brushOrigin.x = x | 0;
                context.brushOrigin.y = y | 0;
            }
            return context !== null;
        },

        /** @param {number} hdc @param {number} x @param {number} y @param {number} color */
        setPixel(hdc, x, y, color){
            const context = contextOf(hdc);
            const left = x | 0;
            const top = y | 0;
            if (!context || !lets(context, left, top))
            {
                return CLR_INVALID;
            }
            const answer = colorCall(f.SET_PIXEL, context, left, top, color, 'SetPixel');
            context.state.rop2 === R2_NOP || bounded(context) && widen(context,
                { left, top, right: left + 1, bottom: top + 1 });
            return answer;
        },
        /** @param {number} hdc @param {number} x @param {number} y */
        getPixel(hdc, x, y){
            const context = contextOf(hdc);
            if (!context || x < 0 || y < 0 || x >= context.surface.width
                || y >= context.surface.height)
            {
                return CLR_INVALID;
            }
            // No clip of a draw's holds it, but it has to be there.
            const { surface } = context;
            const on = apart(surface) ? surface.of : NO_MOVE;
            const { width, height } = on.root ?? surface;
            PIXEL.right = (PIXEL.left = x + on.left | 0) + 1;
            PIXEL.bottom = (PIXEL.top = y + on.top | 0) + 1;
            return PIXEL.left < 0 || PIXEL.top < 0 || PIXEL.right > width || PIXEL.bottom > height
                ? CLR_INVALID : colorCall(f.GET_PIXEL, context, x | 0, y | 0, 0, 'GetPixel');
        },
        /** @param {number} hdc @param {number} color */
        nearestColor(hdc, color){
            const context = contextOf(hdc);
            return context ? colorCall(f.NEAREST_COLOR, context, 0, 0, color, 'GetNearestColor')
                : CLR_INVALID;
        },

        /** @param {number} hdc @param {number} x @param {number} y @param {number} width
         * @param {number} height @param {number} source  0 for a pattern alone
         * @param {number} srcX @param {number} srcY @param {number} rop */
        bitBlt(hdc, x, y, width, height, source, srcX, srcY, rop){
            const context = contextOf(hdc);
            if (!context)
            {
                return false;
            }
            begin(f.BIT_BLT, context);
            const from = contextOf(source);
            from && sourceInto(from, context);
            boxTo(x, y, width, height);
            words[f.src_x] = srcX;
            words[f.src_y] = srcY;
            words[f.rop] = rop;
            brushInto(context);
            return drawBounded('BitBlt', context) === 1;
        },
        /** @param {number} hdc @param {number} x @param {number} y @param {number} width
         * @param {number} height @param {number} source @param {number} srcX @param {number} srcY
         * @param {number} srcWidth @param {number} srcHeight @param {number} rop */
        stretchBlt(hdc, x, y, width, height, source, srcX, srcY, srcWidth, srcHeight, rop){
            const context = contextOf(hdc);
            const from = contextOf(source);
            if (!context || !from)
            {
                return false;
            }
            begin(f.STRETCH_BLT, context);
            sourceInto(from, context);
            boxTo(x, y, width, height);
            boxFrom(srcX, srcY, srcWidth, srcHeight);
            words[f.rop] = rop;
            words[f.mode] = stretchModeOf(context);
            brushInto(context);
            return drawBounded('StretchBlt', context) === 1;
        },
        /** @param {number} hdc @param {number} x @param {number} y @param {number} width
         * @param {number} height @param {number} source @param {number} srcX @param {number} srcY
         * @param {number} mask @param {number} maskX @param {number} maskY @param {number} rop */
        maskBlt(hdc, x, y, width, height, source, srcX, srcY, mask, maskX, maskY, rop){
            const context = contextOf(hdc);
            const bits = contextOf(mask);
            if (!context || !bits)
            {
                return false;
            }
            begin(f.MASK_BLT, context);
            const from = contextOf(source);
            from && sourceInto(from, context);
            maskInto(bits, context);
            boxTo(x, y, width, height);
            words[f.src_x] = srcX;
            words[f.src_y] = srcY;
            words[f.mask_x] = maskX;
            words[f.mask_y] = maskY;
            words[f.rop] = rop;
            brushInto(context);
            return drawBounded('MaskBlt', context) === 1;
        },
        /** @param {number} hdc @param {number} x @param {number} y @param {number} width
         * @param {number} height @param {number} source @param {number} srcX @param {number} srcY
         * @param {number} srcWidth @param {number} srcHeight
         * @param {{ constantAlpha: number, perPixel: boolean }} blend */
        alphaBlend(hdc, x, y, width, height, source, srcX, srcY, srcWidth, srcHeight, blend){
            const context = contextOf(hdc);
            const from = contextOf(source);
            if (!context || !from)
            {
                return false;
            }
            begin(f.ALPHA_BLEND, context);
            sourceInto(from, context);
            boxTo(x, y, width, height);
            boxFrom(srcX, srcY, srcWidth, srcHeight);
            forwards(f.dc, f.x);
            forwards(f.source_dc, f.src_x);
            words[f.blend_function] = (blend.constantAlpha & 255) << 16
                | (blend.perPixel ? 1 << 24 : 0);
            return drawBounded('AlphaBlend', context) === 1;
        },
        /** @param {number} hdc @param {number} x @param {number} y @param {number} width
         * @param {number} height @param {number} source @param {number} srcX @param {number} srcY
         * @param {number} srcWidth @param {number} srcHeight @param {number} color */
        transparentBlt(hdc, x, y, width, height, source, srcX, srcY, srcWidth, srcHeight, color){
            const context = contextOf(hdc);
            const from = contextOf(source);
            if (!context || !from)
            {
                return false;
            }
            begin(f.TRANSPARENT_BLT, context);
            sourceInto(from, context);
            boxTo(x, y, width, height);
            boxFrom(srcX, srcY, srcWidth, srcHeight);
            forwards(f.dc, f.x);
            forwards(f.source_dc, f.src_x);
            words[f.key] = color;
            return drawBounded('TransparentBlt', context) === 1;
        },
        /** @param {number} hdc @param {{ x: number, y: number }[]} corners @param {number} source
         * @param {{ x: number, y: number, width: number, height: number }} from
         * @param {number} [mask] @param {{ x: number, y: number }} [maskAt] */
        plgBlt(hdc, corners, source, from, mask, maskAt = { x: 0, y: 0 }){
            const context = contextOf(hdc);
            const origin = contextOf(source);
            const bits = mask ? contextOf(mask) : null;
            if (!context || !origin || (mask && !bits) || corners.length < 3)
            {
                return false;
            }
            begin(f.PLG_BLT, context);
            sourceInto(origin, context);
            bits && maskInto(bits, context);
            // cold: PlgBlt is one call in a program.
            bind(f.info_lo, [corners[0].x, corners[0].y, corners[1].x, corners[1].y, corners[2].x,
                corners[2].y]);
            words[f.info_ready] = 1;
            boxFrom(from.x, from.y, from.width, from.height);
            words[f.mask_x] = maskAt.x;
            words[f.mask_y] = maskAt.y;
            return drawBounded('PlgBlt', context) === 1;
        },
        /** @param {number} hdc @param {import('./contract.js').Vertex[]} vertices
         * @param {number[][]} mesh @param {number} mode */
        gradientFill(hdc, vertices, mesh, mode){
            const context = contextOf(hdc);
            if (!context)
            {
                return false;
            }
            begin(f.GRADIENT_FILL, context);
            const at = lay(16 * vertices.length);
            const view = new DataView(room.u8.buffer, at, 16 * vertices.length);
            for (let k = 0, to = 0; k < vertices.length; k++, to += 16)
            {
                const vertex = vertices[k];
                view.setInt32(to, vertex.x, true);
                view.setInt32(to + 4, vertex.y, true);
                view.setUint16(to + 8, vertex.red, true);
                view.setUint16(to + 10, vertex.green, true);
                view.setUint16(to + 12, vertex.blue, true);
                view.setUint16(to + 14, vertex.alpha, true);
            }
            address(f.points_lo, at);
            words[f.points_bytes] = 16 * vertices.length;
            words[f.point_count] = vertices.length;
            bind(f.counts_lo, mesh.flat());
            words[f.ring_count] = mesh.length;
            words[f.mode] = mode;
            words[f.inputs_ready] = 1;
            draw('GradientFill');
            bounded(context) && byMesh(context, vertices, mesh);
            return true;
        },
        /** @param {number} hdc @param {number} x @param {number} y @param {number} color
         * @param {number} type */
        floodFill(hdc, x, y, color, type){
            const context = contextOf(hdc);
            if (!context)
            {
                return false;
            }
            beginShape(f.FLOOD_FILL, context);
            words[f.x] = x | 0;
            words[f.y] = y | 0;
            words[f.flood_color] = color;
            words[f.mode] = type === FLOODFILLSURFACE ? 1 : 0;
            words[f.rop2] = context.state.rop2;
            brushInto(context);
            return draw('ExtFloodFill') === 1;
        },
        /** @param {number} hdc @param {number} x @param {number} y @param {number} width
         * @param {number} height @param {number} rop */
        patBlt(hdc, x, y, width, height, rop){
            const context = contextOf(hdc);
            if (!context)
            {
                return false;
            }
            begin(f.PAT_BLT, context);
            boxTo(x, y, width, height);
            words[f.rop] = rop;
            brushInto(context);
            const answer = draw('PatBlt') === 1;
            bounded(context) && byShape(context, shapeOf(x, y, x + width, y + height));
            return answer;
        },
        /** @param {number} hdc @param {Rect} rect @param {number} brush */
        fillRect(hdc, rect, brush){
            const context = contextOf(hdc);
            return context ? brushed(f.FILL_RECT, context, rect, brush, 'FillRect') : false;
        },
        /** @param {number} hdc @param {Rect} rect @param {number} brush */
        frameRect(hdc, rect, brush){
            const context = contextOf(hdc);
            return context ? brushed(f.FRAME_RECT, context, rect, brush, 'FrameRect') : false;
        },
        /** Halftone: every other pixel, as DrawFocusRect's gray brush inverts.
         * @param {number} hdc @param {Rect} rect @param {boolean} [halftone] */
        invertRect(hdc, rect, halftone = false){
            const context = contextOf(hdc);
            if (!context)
            {
                return false;
            }
            begin(f.PAT_BLT, context);
            boxTo(rect.left, rect.top, rect.right - rect.left,
                rect.bottom - rect.top);
            words[f.rop] = halftone ? PATINVERT : DSTINVERT;
            words[f.brush] = halftone ? f.CHECKER_BRUSH : BS_SOLID;
            return drawBounded('InvertRect', context) === 1;
        },
        /** @param {number} hdc @param {number} left @param {number} top @param {number} right
         * @param {number} bottom */
        rectangle(hdc, left, top, right, bottom){
            const context = contextOf(hdc);
            return context ? figure(f.RECTANGLE, context, shapeOf(left, top, right, bottom),
                'Rectangle') : false;
        },
        /** @param {number} hdc @param {number} left @param {number} top @param {number} right
         * @param {number} bottom */
        ellipse(hdc, left, top, right, bottom){
            const context = contextOf(hdc);
            return context ? figure(f.ELLIPSE, context, shapeOf(left, top, right, bottom),
                'Ellipse') : false;
        },
        /**
         * @param {number} hdc
         * @param {{ x: number, y: number }[]} points @param {number} [fillMode]
         */
        polygon(hdc, points, fillMode){
            const context = contextOf(hdc);
            return !context || points.length < 2 ? false
                : this.polyPolygon(hdc, [points], fillMode);
        },
        /** @param {number} hdc @param {{ x: number, y: number }[][]} rings
         * @param {number} [fillMode] @param {{ fill?: boolean, stroke?: boolean }} [parts] */
        polyPolygon(hdc, rings, fillMode, parts = WHOLE){
            const context = contextOf(hdc);
            const figures = figuresOf(rings);
            if (!context || figures.length === 0)
            {
                return context !== null;
            }
            beginShape(figures.length === 1 ? f.POLYGON : f.POLY_POLYGON, context);
            ringsInto(figures);
            words[f.fill_mode] = fillMode ?? f.ALTERNATE;
            words[f.pen_style] = PS_NULL;
            parts.stroke === false || penInto(context);
            brushInto(context);
            if (parts.fill === false)
            {
                words[f.brush] = BS_NULL;
            }
            drawBounded('PolyPolygon', context);
            return true;
        },
        /** @param {number} hdc @param {number} x @param {number} y */
        moveToEx(hdc, x, y){
            const context = contextOf(hdc);
            const previous = context?.state.position ?? null;
            context && (context.state.position = { x: x | 0, y: y | 0 });
            return previous;
        },
        /** One stroke from the current position through each point, the last not painted.
         * @param {number} hdc @param {{ x: number, y: number }[]} points */
        strokeTo(hdc, points){
            const context = contextOf(hdc);
            if (!context)
            {
                return false;
            }
            const from = context.state.position;
            beginShape(f.POLYLINE, context);
            pointsInto(points, from);
            penInto(context);
            if (pen.given.style !== PS_NULL && points.length > 0)
            {
                draw('LineTo');
                bounded(context) && byLines(context, from, points);
            }
            points.length > 0 && this.moveToEx(hdc, points[points.length - 1].x,
                points[points.length - 1].y);
            return true;
        },

        /** @param {number} hdc @param {number} x @param {number} y @param {string} text */
        textOutA(hdc, x, y, text){
            return this.extTextOutA(hdc, x, y, 0, null, text, undefined);
        },
        /** @param {number} hdc @param {number} x @param {number} y @param {number} flags
         * @param {Rect | null} rect @param {string} text @param {number[]} [dx] */
        extTextOutA(hdc, x, y, flags, rect, text, dx){
            const context = contextOf(hdc);
            if (!context)
            {
                return false;
            }
            const { state } = context;
            // With TA_UPDATECP the text goes on from the current position.
            const updating = (state.textAlign & 1) !== 0;
            const origin = updating ? state.position : { x: x | 0, y: y | 0 };
            const metrics = metricsOf(context);
            begin(f.GLYPHS, context);
            const glyphs = glyphsOf(text, metrics, dx);
            address(f.points_lo, glyphs);
            words[f.points_bytes] = f.GLYPH_BYTES * text.length;
            words[f.point_count] = text.length;
            if (dx && dx.length > 0)
            {
                words[f.ring_count] = Math.min(dx.length, text.length);
                bind(f.counts_lo, dx, words[f.ring_count]);
            }
            words[f.inputs_ready] = 1;
            words[f.x] = origin.x;
            words[f.y] = origin.y;
            words[f.rop2] = state.rop2;
            words[f.cell_height] = metrics.cellHeight;
            words[f.ascent] = metrics.ascent;
            words[f.text_align] = state.textAlign & ~1;
            words[f.text_flags] = flags;
            if (rect)
            {
                const none = isEmptyRect(rect);
                words[f.has_rect] = 1;
                boxFrom(rect.left, rect.top, none ? rect.left : rect.right,
                    none ? rect.top : rect.bottom);
            }
            const answer = drawBounded('ExtTextOut', context) === 1;
            if (updating)
            {
                state.position = { x: origin.x + (words[f.text_width] | 0), y: origin.y };
            }
            return answer;
        },

        /** @param {number} hdc @param {any} request  `SetDibOptions` of dib.js */
        setDIBitsToDevice(hdc, request){
            const context = contextOf(hdc);
            if (!context)
            {
                return 0;
            }
            beginDib(f.SET_DIBITS_TO_DEVICE, context);
            const { image } = request;
            dibInto(f.src, image);
            boxTo(request.xDest, request.yDest, request.width,
                request.height);
            words[f.src_x] = request.xSrc;
            words[f.src_y] = request.ySrc;
            words[f.start_scan] = request.firstScan ?? 0;
            words[f.scan_lines] = request.scans ?? Math.abs(image.header.height);
            return drawBounded('SetDIBitsToDevice', context);
        },
        /** @param {number} hdc @param {any} request  `StretchDibOptions` of dib.js */
        stretchDIBits(hdc, request){
            const context = contextOf(hdc);
            if (!context)
            {
                return 0;
            }
            begin(f.STRETCH_DIBITS, context);
            const { image, xDest, yDest, destWidth, destHeight } = request;
            dibInto(f.src, image, true);
            boxTo(xDest, yDest, destWidth, destHeight);
            boxFrom(request.xSrc, request.ySrc,
                request.srcWidth, request.srcHeight);
            words[f.rop] = request.rop ?? 0x00cc0020;
            words[f.mode] = stretchModeOf(context);
            brushInto(context);
            const answer = draw('StretchDIBits') === 1 ? words[f.value] | 0 : 0;
            bounded(context) && byShape(context, shapeOf(xDest, yDest, xDest + destWidth,
                yDest + destHeight));
            return answer;
        },
        /** A picture of straight BGRA. @param {number} hdc @param {number} x @param {number} y
         * @param {{ width: number, height: number, bgra: Uint8Array }} picture
         * @param {number} [width] @param {number} [height] */
        drawPicture(hdc, x, y, picture, width = picture.width, height = picture.height){
            const context = contextOf(hdc);
            if (!context || width <= 0 || height <= 0)
            {
                return false;
            }
            begin(f.DRAW_PICTURE, context);
            bindSurface(f.src, { width: picture.width, height: picture.height, bitCount: 32,
                pitch: picture.width * 4, topDown: true, bytes: picture.bgra, offset: 0 },
            PICTURE_ID, null, 0, null);
            boxTo(x, y, width, height);
            drawBounded('DrawIconEx', context);
            return true;
        },
        /** @param {number} hdc @param {any} image  `DibImage` of dib.js, its bits written */
        getDIBits(hdc, image){
            const context = contextOf(hdc);
            if (!context)
            {
                return 0;
            }
            beginDib(f.ENCODE_DIB, context);
            bindRead(f.src, context.surface, context.hdc || 1, context, 0);
            words.fill(0, f.dest, f.dest + f.SURFACE_WORDS);
            words.fill(0, f.dest_masks, f.dest_masks + 4);
            words[f.clipped] = 0;
            words.fill(0, f.clip_lo, f.clip_ready + 1);
            const out = dibInto(f.dest, image);
            words[f.start_scan] = image.startScan ?? 0;
            words[f.scan_lines] = image.scanLines ?? Math.abs(image.header.height);
            drawnOn = null;
            const answer = draw('GetDIBits');
            out && answer > 0 && image.bits.set(out, image.offset ?? 0);
            return answer;
        },        /** The places it has, back to the run. */
        dispose(){
            [...contexts.keys()].forEach(hdc=>this.release(hdc));
            [command, ...scratch ? [scratch] : [], ...outgrown, room]
                .forEach(one=>run.give(one.at));
        },
    };

    /**
     * A DIB as one side of a copy: its header, its table and the scan lines the call was given, in
     * place where they lie in the run.
     *
     * @param {number} base @param {import('./contract.js').DibImage} image
     * @param {boolean} [tail]  a stretch's, told by the tail's fields
     * @returns {Uint8Array | null}  where its bits were laid for the call
     */
    function dibInto(base, image, tail = false){
        const { header, colors, masks, rows, offset = 0 } = image;
        const { width, height, bitCount, compression } = header;
        const plain = compression !== BI_RLE8 && compression !== BI_RLE4;
        const pitch = ((width * bitCount + 31) >>> 5) * 4;
        const scans = Math.min(image.scanLines ?? Math.abs(height), Math.abs(height));
        const own = image.inPlace?.() ?? null;
        const direct = own !== null && inRun(own) ? own : null;
        /** @type {{ at: number, u8: Uint8Array } | null} */
        let laid = null;
        const bytes = direct ? direct.length : rows && plain ? pitch * scans
            : Math.max(0, (image.bits?.length ?? 0) - offset);
        if (direct)
        {
            address(base + f.lo, direct.byteOffset);
        }
        else if (rows && plain)
        {
            laid = copied(bytes);
            for (let row = 0; row < scans; row++)
            {
                rows(row, 0, pitch, laid.u8, pitch * row);
            }
        }
        else if (!inRun(image.bits))
        {
            laid = copied(bytes);
            // cold: for bits that lie outside the run.
            laid.u8.set(image.bits.subarray(offset));
        }
        direct || address(base + f.lo, laid?.at ?? image.bits.byteOffset + offset);
        words[base + f.id] = DIB_ID;
        words[base + f.view] = ++viewsGiven;
        words[base + f.columns] = width;
        words[base + f.rows] = height;
        words[base + f.bytes] = bytes;
        words[base + f.format] = bitCount;
        words[base + f.ready] = 1;
        if (bitCount <= 8 && colors && colors.length > 0)
        {
            tableInto(base, colors, words);
        }
        const given = compression === BI_BITFIELDS && masks ? masks : NO_MASKS;
        words[tail ? f.dib_mode : f.compression] = compression;
        words[tail ? f.dib_red : f.red_mask] = given[0];
        words[tail ? f.dib_green : f.green_mask] = given[1];
        words[tail ? f.dib_blue : f.blue_mask] = given[2];
        return laid?.u8 ?? null;
    }

    /** The glyphs of a string, each with its coverage, laid for the call.
     * @param {string} text @param {import('./contract.js').TextMetrics} metrics
     * @param {number[] | undefined} dx */
    function glyphsOf(text, metrics, dx){
        const row = f.GLYPH_BYTES / 4;
        const at = layClear(f.GLYPH_BYTES * Math.max(1, text.length));
        // Their coverage may go to a larger room than the descriptors are in.
        const to = room.words;
        const first = at - room.at >>> 2;
        let count = 0;
        const add = (/** @type {any} */ glyph)=>{
            if (count >= text.length)
            {
                return;
            }
            const into = first + count++ * row;
            const bytes = glyph.width * glyph.height;
            if (bytes > 0)
            {
                const coverage = lay(bytes);
                for (let k = 0, by = coverage - room.at; k < bytes; k++)
                {
                    room.u8[by + k] = glyph.bytes[glyph.offset + k];
                }
                to[into + f.coverage_lo] = coverage >>> 0;
                to[into + f.coverage_hi] = coverage / 2 ** 32;
                to[into + f.coverage_bytes] = bytes;
                to[into + f.coverage_ready] = 1;
            }
            to[into + f.glyph_width] = glyph.width;
            to[into + f.glyph_height] = glyph.height;
            to[into + f.glyph_pitch] = glyph.width;
            to[into + f.glyph_left] = glyph.left;
            to[into + f.glyph_top] = glyph.top;
            to[into + f.advance] = glyph.advance;
        };
        if (metrics.glyphs)
        {
            metrics.glyphs(text, add, null);
        }
        else
        {
            for (let k = 0; k < text.length; k++)
            {
                add(builtInGlyph(text.charCodeAt(k), metrics, dx?.[k] ?? metrics.cellWidth));
            }
        }
        return at;
    }
}

/** A mitre limit's bits. */
const MITER = new Float32Array(1);
const MITER_WORD = new Uint32Array(MITER.buffer);
