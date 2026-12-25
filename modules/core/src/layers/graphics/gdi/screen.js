/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The screen as the desktop window manager composes it: the desktop's
 * background, and every top-level window on a surface of its own over it,
 * bottom to top. No window draws on another's pixels, so a window that goes,
 * moves or is covered leaves nothing behind and needs no other window to
 * paint for it to look right.
 *
 * A window's context draws on its top-level window's surface, at its place
 * in it; the background's context on the background; a screen context on the
 * screen as shown, which stays until the screen is composed again -- when a
 * window or the background drew, or a window moved, appeared or went.
 *
 * The surfaces are 32 bits a pixel, top-down, in memory the caller allocates
 * -- guest memory in the engine, so the presenter reads the screen the way it
 * reads a DirectDraw primary. They are made on the first context rather than
 * at start-up, so a program that draws only through a device never pays for
 * them.
 */

import { wordsOf } from '../internal/buffer-words.js';
import { rowsAt, screenSurfaceAt } from './rows.js';
import { dibPitch, viewOf } from './surface.js';

/**
 * @typedef {import('./contract.js').Rect} Rect
 * @typedef {{ buffer: number, pitch: number, bitCount: number, palette: null,
 *     width: number, height: number, surface: import('./contract.js').Surface }} HeldSurface
 * @typedef {{ of: import('./contract.js').Surface, left: number, top: number, right: number,
 *     bottom: number, view: import('./contract.js').Surface }} WindowView
 * @typedef {HeldSurface & { retired: boolean, views: WindowView[] }} HeldWindow
 * @typedef {{ readonly hwnd: number, readonly rect: Rect, readonly shown: boolean,
 *     readonly shape: readonly Rect[] }} ComposedWindow
 */

/** @param {Rect} a @param {Rect} b */
const sameRect = (a, b)=>a.left === b.left && a.top === b.top && a.right === b.right
    && a.bottom === b.bottom;

/**
 * @param {Object} options
 * @param {(bytes: number) => number} options.allocate  An address, or zero.
 * @param {(address: number) => void} [options.free]
 * @param {import('./rows.js').PixelMemory} options.memory
 * @param {() => { width: number, height: number }} options.size  The display's.
 * @param {(hwnd: number) => { hwnd: number, rect: Rect } | null} [options.surfaceOf]
 *        The top-level window whose surface a window draws on, and where it is.
 * @param {() => readonly ComposedWindow[]} [options.windows]  The top-level windows, bottom
 *        to top: one list, never written to, while none of them moves or changes.
 */
export function createScreen(options){
    /** How many views of a window's surface are kept: its client area's, the whole's, a few
     * children's. */
    const VIEWS_KEPT = 8;
    const free = options.free ?? (()=>{});
    const DETACHED = new Uint8Array(0);
    /** A row between two surfaces that share no view. */
    let row = new Uint32Array(0);

    /**
     * @param {number} buffer @param {number} pitch
     * @param {number} width @param {number} height
     */
    const viewOfBuffer = (buffer, pitch, width, height)=>screenSurfaceAt(options.memory, buffer,
        { width, height, pitch });
    /** @param {number} width @param {number} height @returns {HeldSurface | null} */
    const allocate = (width, height)=>{
        const pitch = dibPitch(width, 32);
        const buffer = options.allocate(pitch * height) >>> 0;
        if (buffer === 0)
        {
            return null;
        }
        const surface = viewOfBuffer(buffer, pitch, width, height);
        surface.fill?.(0, 0, width, height, 0);
        return { buffer, pitch, bitCount: 32, palette: null, width, height, surface };
    };
    /**
     * The surface, its view taken again when the memory grew or the pixels' pages were
     * moved: the pixels are still at the same address.
     *
     * @template {HeldSurface} T @param {T} held @returns {T}
     */
    const fresh = held=>{
        if (!held.surface.stands?.())
        {
            held.surface = viewOfBuffer(held.buffer, held.pitch, held.width, held.height);
        }
        return held;
    };
    /**
     * Two surfaces seen through the one buffer the memory has now: grown between
     * the two, it has another over the same bytes, and their rows would go view
     * by view for good. One in frames apart has no view.
     *
     * @param {HeldSurface} one @param {HeldSurface} other
     */
    const seenAlike = (one, other)=>{
        if (one.surface.bytes.buffer !== other.surface.bytes.buffer && one.surface.words
            && other.surface.words)
        {
            for (const held of [one, other])
            {
                held.surface = viewOfBuffer(held.buffer, held.pitch, held.width, held.height);
            }
        }
    };
    /** @param {HeldSurface | null} held @returns {HeldSurface | null} it at the display's size */
    const displaySized = held=>{
        const size = options.size();
        if (held && (held.width !== size.width || held.height !== size.height))
        {
            free(held.buffer);
            held = null;
        }
        return held ? fresh(held) : allocate(size.width, size.height);
    };
    /**
     * Copies a rectangle between two surfaces, a row at a time.
     *
     * @param {HeldSurface} from @param {number} fromX @param {number} fromY
     * @param {HeldSurface} to @param {number} toX @param {number} toY
     * @param {number} width @param {number} height
     */
    const copyRows = (from, fromX, fromY, to, toX, toY, width, height)=>{
        seenAlike(fresh(from), fresh(to));
        // The second, read back from the disk, may have sent the first there: by rows then.
        const both = from.surface.stands?.() && to.surface.stands?.();
        const one = both ? from.surface : rowsAt(options.memory, from);
        const other = both ? to.surface : rowsAt(options.memory, to);
        const source = one.bytes;
        const target = other.bytes;
        if (!one.words || !other.words)
        {
            if (row.length < width)
            {
                row = new Uint32Array(width);
            }
            for (let y = 0; y < height; y++)
            {
                one.loadWords?.(fromY + y, fromX, width, row, 0);
                other.storeWords?.(toY + y, toX, width, row, 0);
            }
            return;
        }
        const words = wordsOf(source.buffer);
        let at = (source.byteOffset + fromY * from.pitch) / 4 + fromX;
        let into = (target.byteOffset + toY * to.pitch) / 4 + toX;
        for (let y = 0; y < height; y++)
        {
            words.copyWithin(into, at, at + width);
            at += from.pitch / 4;
            into += to.pitch / 4;
        }
    };

    /** @type {HeldSurface | null} the desktop's background, under every window */
    let background = null;
    /** @type {HeldSurface | null} the screen: the background and the windows over it */
    let shown = null;
    const backgroundSurface = ()=>(background = displaySized(background));
    const screenSurface = ()=>(shown = displaySized(shown));

    /**
     * Each top-level window's surface, its whole rectangle, by handle.
     * `retired` is set when it is given up -- the window resized or gone --
     * and every view of it then reads as detached, which has a context bound
     * to it take a view again before its next draw.
     *
     * `views` are those contexts were last given of it (`viewOn`).
     *
     * @type {Map<number, HeldWindow>}
     */
    const windows = new Map();
    /** @param {HeldWindow} held */
    const retire = held=>{
        held.retired = true;
        free(held.buffer);
    };
    /**
     * A top-level window's surface at its size now. Resized, what it showed
     * stays at its corner and the rest is the window's to paint, as user32
     * marks it.
     *
     * @param {number} hwnd @param {Rect} rect
     */
    const windowSurface = (hwnd, rect)=>{
        const width = Math.max(1, rect.right - rect.left);
        const height = Math.max(1, rect.bottom - rect.top);
        const held = windows.get(hwnd);
        if (held && held.width === width && held.height === height)
        {
            return fresh(held);
        }
        const made = allocate(width, height);
        if (!made)
        {
            return null;
        }
        const next = { ...made, retired: false, views: [] };
        if (held)
        {
            copyRows(held, 0, 0, next, 0, 0,
                Math.min(width, held.width), Math.min(height, held.height));
            retire(held);
        }
        windows.set(hwnd, next);
        return next;
    };

    /** Whether a window's or the background's pixels may have changed since it was composed. */
    let stale = true;
    /** The windows and the screen's buffer when it was composed.
     * @type {readonly ComposedWindow[] | null} */
    let composed = null;
    let composedInto = 0;
    /** @type {readonly ComposedWindow[]} */
    const NO_WINDOWS = [];

    /** Gives up the surfaces of windows not listed any more.
     * @param {readonly ComposedWindow[]} listed */
    const letGone = listed=>{
        const live = new Set(listed.map(each=>each.hwnd));
        for (const [hwnd, held] of windows)
        {
            if (!live.has(hwnd))
            {
                retire(held);
                windows.delete(hwnd);
            }
        }
    };

    /** Whether two lists show the same windows in the same places. @type {(
     *     one: readonly ComposedWindow[], other: readonly ComposedWindow[] | null) => boolean} */
    const placedAlike = (one, other)=>{
        if (one === other)
        {
            return true;
        }
        return other !== null && one.length === other.length && one.every(({ hwnd, shape }, at)=>
            hwnd === other[at].hwnd && shape.length === other[at].shape.length
                && shape.every((piece, which)=>sameRect(piece, other[at].shape[which])));
    };

    /** Whether one piece of a window with a surface covers the whole screen.
     * @param {ComposedWindow} window @param {HeldSurface} target */
    const fills = ({ hwnd, rect, shape, shown: seen }, target)=>{
        const held = seen ? windows.get(hwnd) : undefined;
        if (!held || rect.left > 0 || rect.top > 0
            || Math.min(rect.left + held.width, rect.right) < target.width
            || Math.min(rect.top + held.height, rect.bottom) < target.height)
        {
            return false;
        }
        for (let at = 0; at < shape.length; at++)
        {
            const piece = shape[at];
            if (piece.left <= 0 && piece.top <= 0 && piece.right >= target.width
                && piece.bottom >= target.height)
            {
                return true;
            }
        }
        return false;
    };

    /**
     * Copies a window's surface onto the screen, where its shape keeps it.
     *
     * @param {HeldSurface} target @param {HeldSurface} held @param {Rect} rect
     * @param {readonly Rect[]} shape
     */
    const layOn = (target, held, rect, shape)=>{
        const right = Math.min(rect.left + held.width, rect.right, target.width);
        const bottom = Math.min(rect.top + held.height, rect.bottom, target.height);
        for (let at = 0; at < shape.length; at++)
        {
            const piece = shape[at];
            const fromX = Math.max(piece.left, rect.left, 0);
            const fromY = Math.max(piece.top, rect.top, 0);
            const width = Math.min(piece.right, right) - fromX;
            const height = Math.min(piece.bottom, bottom) - fromY;
            if (width > 0 && height > 0)
            {
                copyRows(held, fromX - rect.left, fromY - rect.top, target, fromX, fromY,
                    width, height);
            }
        }
    };

    /**
     * The screen's pixels now: the background, then each shown top-level
     * window's surface where its region keeps it, bottom to top -- composed
     * again only when something changed. The surfaces of windows that are
     * gone are given up here.
     *
     * @returns {HeldSurface | null}
     */
    const compose = ()=>{
        const target = screenSurface();
        if (!target)
        {
            return null;
        }
        const listed = options.windows?.() ?? NO_WINDOWS;
        if (listed !== composed)
        {
            letGone(listed);
        }
        if (!stale && composedInto === target.buffer && placedAlike(listed, composed))
        {
            return target;
        }
        stale = false;
        composed = listed;
        composedInto = target.buffer;
        // Nothing under a window that fills the screen, as a game's does, is seen.
        let from = listed.length - 1;
        while (from >= 0 && !fills(listed[from], target))
        {
            from--;
        }
        const base = from < 0 ? backgroundSurface() : null;
        if (base)
        {
            copyRows(base, 0, 0, target, 0, 0, target.width, target.height);
        }
        for (let at = Math.max(from, 0); at < listed.length; at++)
        {
            const { hwnd, rect, shape, shown: seen } = listed[at];
            const held = seen ? windows.get(hwnd) : undefined;
            if (held)
            {
                layOn(target, held, rect, shape);
            }
        }
        return fresh(target);
    };

    /**
     * The view a window context draws through: its top-level window's
     * surface, at the context's place in it; null for a context on no window.
     *
     * @param {{ window?: number, bounds?: Rect | null }} dc
     */
    const windowView = dc=>{
        const owner = dc.window ? options.surfaceOf?.(dc.window) ?? null : null;
        const held = owner ? windowSurface(owner.hwnd, owner.rect) : null;
        if (!owner || !held)
        {
            return null;
        }
        const bounds = dc.bounds ?? owner.rect;
        return viewOn(held, bounds.left - owner.rect.left, bounds.top - owner.rect.top,
            bounds.right - owner.rect.left, bounds.bottom - owner.rect.top);
    };

    /**
     * A view of a window's surface, the one made before where it is still of that surface: a
     * program that takes a context every frame takes the same place in it, and nobody writes
     * to a view but through it.
     *
     * @param {HeldWindow} held @param {number} left @param {number} top
     * @param {number} right @param {number} bottom
     */
    const viewOn = (held, left, top, right, bottom)=>{
        const { surface: under, views } = held;
        for (let at = 0; at < views.length; at++)
        {
            const one = views[at];
            if (one.of === under && one.left === left && one.top === top
                && one.right === right && one.bottom === bottom)
            {
                return one.view;
            }
        }
        if (views.length === VIEWS_KEPT || (views.length > 0 && views[0].of !== under))
        {
            views.length = 0;
        }
        const view = newView(held, under, { left, top, right, bottom });
        views.push({ of: under, left, top, right, bottom, view });
        return view;
    };
    /** @param {HeldWindow} held @param {import('./contract.js').Surface} under
     * @param {Rect} rect */
    const newView = (held, under, rect)=>{
        const view = viewOf(under, rect);
        const bytes = view.bytes;
        Object.defineProperty(view, 'bytes', { get: ()=>(held.retired ? DETACHED : bytes) });
        return Object.assign(view, { stands: ()=>!held.retired && !!under.stands?.() });
    };

    return {
        background: backgroundSurface,
        /** The screen's surface, as last composed. */
        screen: screenSurface,
        compose,
        windowSurface,
        copyRows,
        /** The next composition is a whole one: something changed under the screen. */
        invalidate(){
            stale = true;
        },
        /**
         * A draw through a context was shown: one on a window or the background
         * has the screen composed again; one on the screen itself is shown as
         * drawn. Without a context, anything may have changed.
         *
         * @param {{ window?: number, background?: boolean }} [dc]
         */
        drawnOn(dc){
            if (!dc || dc.background || (dc.window && options.surfaceOf?.(dc.window)))
            {
                stale = true;
            }
        },
        /**
         * The pixels a window, background or screen context draws on.
         *
         * @param {{ window?: number, background?: boolean, bounds?: Rect | null }} dc
         */
        surfaceFor(dc){
            const onWindow = dc.background ? null : windowView(dc);
            if (onWindow)
            {
                return onWindow;
            }
            // A screen context draws over what is shown now.
            const held = dc.background ? backgroundSurface() : compose();
            if (!held)
            {
                return null;
            }
            return viewOf(held.surface, dc.bounds
                ?? { left: 0, top: 0, right: held.width, bottom: held.height });
        },
    };
}
