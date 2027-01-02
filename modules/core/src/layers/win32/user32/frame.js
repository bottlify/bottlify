/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a window is: the frame its styles give it, the client area inside the
 * frame, and both of them in screen coordinates.
 *
 * A window record keeps the rectangle CreateWindowEx was given, which is the
 * outside of the frame, relative to the parent's client area for a child.
 * Everything else -- what GetClientRect answers, where a device context on
 * the window draws, which window a point on the screen falls in -- is derived
 * here, from one set of metrics, so that AdjustWindowRect and GetClientRect
 * cannot disagree about how wide a border is.
 */

import { subtractFromArea } from '../gdi32/rects.js';

/** Window styles that decide how much frame a window has. */
export const WS_BORDER = 0x00800000;
export const WS_DLGFRAME = 0x00400000;
export const WS_THICKFRAME = 0x00040000;
export const WS_CAPTION = WS_BORDER | WS_DLGFRAME;
const WS_VSCROLL = 0x00200000;
const WS_HSCROLL = 0x00100000;
export const WS_SYSMENU = 0x00080000;
export const WS_CHILD = 0x40000000;
export const WS_VISIBLE = 0x10000000;
export const WS_DISABLED = 0x08000000;
export const WS_MINIMIZE = 0x20000000;
/** What decides whether a window is top-level, and what every top-level window has. */
const WS_POPUP = 0x80000000;
export const WS_CLIPSIBLINGS = 0x04000000;

/**
 * Extended styles that add frame of their own. A client rectangle grown
 * without them comes out short by the edge on every side.
 */
export const WS_EX_DLGMODALFRAME = 0x00000001;
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_WINDOWEDGE = 0x00000100;
export const WS_EX_CLIENTEDGE = 0x00000200;
export const WS_EX_STATICEDGE = 0x00020000;

/**
 * WS_EX_WINDOWEDGE as a frame asks for it: with a dialog-modal frame, or a
 * dialog or sizing frame that no static edge takes the place of, and never
 * otherwise. What CreateWindowEx shows the CBT hook and the CREATESTRUCT,
 * and what SetWindowLong makes of either style.
 *
 * @param {number} style @param {number} exStyle
 */
export function edgeFor(style, exStyle){
    return ((exStyle & WS_EX_DLGMODALFRAME) !== 0
        || ((exStyle & WS_EX_STATICEDGE) === 0 && (style & (WS_DLGFRAME | WS_THICKFRAME)) !== 0)
        ? exStyle | WS_EX_WINDOWEDGE : exStyle & ~WS_EX_WINDOWEDGE) >>> 0;
}

/**
 * The styles CreateWindowEx leaves a window with once the CBT hook has seen
 * those asked for: a top-level window always clips its siblings and an
 * overlapped one always has a caption, and the window edge then follows the
 * frame -- which a static edge takes the place of only on a child or a popup.
 *
 * @param {number} style @param {number} exStyle  As edgeFor left it.
 */
export function createdStyles(style, exStyle){
    let created = style;
    if ((created & (WS_CHILD | WS_POPUP)) !== WS_CHILD)
    {
        created |= WS_CLIPSIBLINGS | ((created & WS_POPUP) === 0 ? WS_CAPTION : 0);
    }
    const framed = (created & (WS_DLGFRAME | WS_THICKFRAME)) !== 0;
    const replaced = (exStyle & WS_EX_STATICEDGE) !== 0 && (created & (WS_CHILD | WS_POPUP)) !== 0;
    const edged = (exStyle & WS_EX_DLGMODALFRAME) !== 0 || (framed && !replaced);
    return {
        style: created >>> 0,
        exStyle: (edged ? exStyle | WS_EX_WINDOWEDGE
            : framed ? exStyle : exStyle & ~WS_EX_WINDOWEDGE) >>> 0,
    };
}

/**
 * The classic non-client metrics: a border line, a caption, the frame a
 * sizing window carries (a two-pixel outer edge, the sizing border and the
 * border line) and a dialog frame (the outer edge and the border line).
 */
export const BORDER = 1;
export const CAPTION_HEIGHT = 19;
export const SIZE_FRAME = 4;
export const DIALOG_FRAME = 3;
export const SCROLLBAR = 16;
/**
 * A tool window's caption, SM_CYSMCAPTION: the small caption's default
 * height of 15 and a pixel, as an ordinary caption is 18 and a pixel.
 */
export const TOOL_CAPTION_HEIGHT = 16;
/** A menu bar's height, which a top-level window with a menu takes below its caption. */
export const MENU_HEIGHT = 19;

/**
 * @typedef {Object} Rect
 * @property {number} left
 * @property {number} top
 * @property {number} right
 * @property {number} bottom
 */

/**
 * @typedef {Object} Frame
 * @property {number} left     Pixels of frame on the left.
 * @property {number} top      On the top, the caption and the menu bar included.
 * @property {number} right    On the right, a vertical scroll bar included.
 * @property {number} bottom   On the bottom, a horizontal one included.
 * @property {number} edge     The border alone, without caption or bars.
 * @property {number} caption  The caption's height, or zero without one.
 * @property {number} menu     The menu bar's height, or zero without one.
 */

/**
 * How much frame a window's styles give it.
 *
 * The edges add up rather than replace one another: a dialog or sizing
 * frame's outer edge, the sizing border inside it, a border line, and a
 * client edge inside all of them. WS_EX_WINDOWEDGE is the look of the outer
 * edge a dialog or sizing frame already has, not width of its own.
 *
 * @param {number} style @param {number} [exStyle]
 * @param {number} [menu]  Its menu bar's height, 0 for none, as a child window
 *        has none.
 * @returns {Frame}
 */
export function frameOf(style, exStyle = 0, menu = 0){
    const thick = (style & WS_THICKFRAME) !== 0;
    const border = (style & (WS_BORDER | WS_DLGFRAME)) !== 0;
    const modal = (exStyle & WS_EX_DLGMODALFRAME) !== 0;
    const clientEdge = (exStyle & WS_EX_CLIENTEDGE) !== 0;
    const staticEdge = (exStyle & WS_EX_STATICEDGE) !== 0;

    // A static edge on its own is a one-pixel outer edge; a dialog or sizing
    // frame's is two.
    let edge = staticEdge && !modal ? BORDER
        : modal || thick || (style & WS_DLGFRAME) !== 0 ? 2 * BORDER : 0;
    edge += thick ? BORDER : 0;
    edge += border || modal ? BORDER : 0;
    edge += clientEdge ? 2 * BORDER : 0;

    const captioned = (style & WS_CAPTION) === WS_CAPTION;
    const caption = captioned
        ? ((exStyle & WS_EX_TOOLWINDOW) !== 0 ? TOOL_CAPTION_HEIGHT : CAPTION_HEIGHT)
        : 0;
    const bar = (style & WS_CHILD) === 0 ? menu : 0;
    return {
        left: edge,
        top: edge + caption + bar,
        right: edge + ((style & WS_VSCROLL) !== 0 ? SCROLLBAR : 0),
        bottom: edge + ((style & WS_HSCROLL) !== 0 ? SCROLLBAR : 0),
        edge,
        caption,
        menu: bar,
    };
}

/** The system colours a frame is drawn in, as GetSysColor numbers them. */
const COLOR_WINDOWFRAME = 6;
const COLOR_ACTIVEBORDER = 10;
const COLOR_INACTIVEBORDER = 11;
const COLOR_3DFACE = 15;
const COLOR_3DSHADOW = 16;
const COLOR_3DHILIGHT = 20;
const COLOR_3DDKSHADOW = 21;
const COLOR_3DLIGHT = 22;

/**
 * @typedef {{ topLeft: number, bottomRight: number }} FrameRing
 *          One pixel of a frame's edge, all the way round: the system colour
 *          its top and left sides are drawn in, and its bottom and right's.
 */

/** @param {number} topLeft @param {number} bottomRight @returns {FrameRing} */
const ring = (topLeft, bottomRight)=>({ topLeft, bottomRight });

/**
 * The rings of a window's edge from the outside in, one per pixel of
 * `frameOf`'s edge, in the order DefWindowProc paints them: a static edge's
 * one sunken ring, or a dialog or sizing frame's two raised ones; the sizing
 * frame's band in the border colour; the border's own ring -- the face
 * colour beside a raised frame or a client edge, and the window-frame colour,
 * black, round a plain WS_BORDER; and innermost the client edge, sunken, two
 * rings deep. An edit or list box with WS_EX_CLIENTEDGE is sunken into its
 * dialog, and a frame drawn raised all the way in stood out of it instead.
 *
 * @param {number} style @param {number} [exStyle]
 * @param {boolean} [active]  Whether the window's top-level window is active,
 *        which is the colour of a sizing frame's band.
 * @returns {FrameRing[]}
 */
export function frameRings(style, exStyle = 0, active = true){
    const modal = (exStyle & WS_EX_DLGMODALFRAME) !== 0;
    const thick = (style & WS_THICKFRAME) !== 0;
    /** @type {FrameRing[]} */
    const rings = [];
    if ((exStyle & WS_EX_STATICEDGE) !== 0 && !modal)
    {
        rings.push(ring(COLOR_3DSHADOW, COLOR_3DHILIGHT));
    }
    else if (modal || thick || (style & WS_DLGFRAME) !== 0)
    {
        rings.push(ring(COLOR_3DLIGHT, COLOR_3DDKSHADOW), ring(COLOR_3DHILIGHT, COLOR_3DSHADOW));
    }
    if (thick)
    {
        const band = active ? COLOR_ACTIVEBORDER : COLOR_INACTIVEBORDER;
        rings.push(ring(band, band));
    }
    if ((style & (WS_BORDER | WS_DLGFRAME)) !== 0 || modal)
    {
        const colour = (exStyle & (WS_EX_DLGMODALFRAME | WS_EX_CLIENTEDGE)) !== 0 ? COLOR_3DFACE
            : (exStyle & WS_EX_STATICEDGE) !== 0 ? COLOR_WINDOWFRAME
                : (style & (WS_DLGFRAME | WS_THICKFRAME)) !== 0 ? COLOR_3DFACE : COLOR_WINDOWFRAME;
        rings.push(ring(colour, colour));
    }
    if ((exStyle & WS_EX_CLIENTEDGE) !== 0)
    {
        rings.push(ring(COLOR_3DSHADOW, COLOR_3DHILIGHT), ring(COLOR_3DDKSHADOW, COLOR_3DLIGHT));
    }
    return rings;
}

/** @typedef {{ readonly x: number, readonly y: number }} Point */
/** @typedef {{ readonly width: number, readonly height: number }} Size */
/** @type {Point} */
export const SCREEN_ORIGIN = Object.freeze({ x: 0, y: 0 });
/** @type {Size} */
const NO_SIZE = Object.freeze({ width: 0, height: 0 });
/** @type {readonly Rect[]} */
const NO_RECTS = Object.freeze([]);

/** The last point answered where it is this one, else this one. @param {Point | null} last
 * @param {number} x @param {number} y @returns {Point} */
const samePoint = (last, x, y)=>(last !== null && last.x === x && last.y === y ? last
    : Object.freeze({ x, y }));

/** The same of a rectangle. @param {Rect | null} last @param {number} left @param {number} top
 * @param {number} right @param {number} bottom @returns {Rect} */
const sameRect = (last, left, top, right, bottom)=>(last !== null && last.left === left
    && last.top === top && last.right === right && last.bottom === bottom ? last
    : Object.freeze({ left, top, right, bottom }));

/** A window region's rectangles, placed and cut to the window.
 * @param {Rect} rect @param {readonly Rect[]} pieces */
const piecesOf = (rect, pieces)=>pieces.map(piece=>intersect(rect, {
    left: rect.left + piece.left, top: rect.top + piece.top,
    right: rect.left + piece.right, bottom: rect.top + piece.bottom }));

/**
 * What `createGeometry` last answered of a window (`placedOf`), and what its frame was made of.
 *
 * @typedef {{ style: number, exStyle: number, bar: number,
 *     styled: Frame | null, inner: object | null, framed: Frame | null, size: Size | null,
 *     origin: Point | null, client: Point | null, window: Rect | null, shaped: Rect | null,
 *     clientArea: Rect | null, visibleClient: Rect | null, visibleWindow: Rect | null,
 *     shape: { of: Rect, pieces: readonly Rect[] | undefined, rects: readonly Rect[] } | null
 * }} Placed
 */

/** No frame at all: what a window covering the display is given. */
const NO_FRAME = Object.freeze({
    left: 0, top: 0, right: 0, bottom: 0, edge: 0, caption: 0, menu: 0,
});

/**
 * @typedef {Object} PlacedWindow
 * @property {number} hwnd
 * @property {number} parent
 * @property {number} style
 * @property {number} exStyle
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 * @property {boolean} [frameless]
 *           A window a fullscreen device took over: it covers the display,
 *           and the frame its style describes is not drawn and takes no room.
 * @property {number} [menu]  The menu a window that is not a child has, or zero.
 * @property {(Rect & { rects?: Rect[] }) | null} [regionBox]
 *           The region SetWindowRgn shaped it with, in window coordinates: the
 *           rectangle around it, and its rectangles when it is more than one.
 * @property {{ left: number, top: number, right: number, bottom: number } | null}
 *           [ncFrame]  How far in from each edge its procedure put the client
 *           area when WM_NCCALCSIZE asked, where that is not what its style
 *           says: a skinned window's whole rectangle, say.
 * @property {Placed} [placed]  What was last answered of where it is.
 */

/**
 * Answers about where windows are, over whatever holds the records.
 *
 * @param {(hwnd: number) => PlacedWindow | null} windowOf
 *        A window by handle, live or not; null for a handle that is no window.
 * @param {(record: any) => number} [barHeight]  How tall the bar of a window with a menu is.
 */
export function createGeometry(windowOf, barHeight = ()=>MENU_HEIGHT){
    /**
     * What was last answered of a window. An answer is made again only where its numbers are
     * others, so one that stays where it is makes nothing, whoever asks and however often; it
     * is frozen, as whoever asked before may hold it still.
     *
     * @param {PlacedWindow} record @returns {Placed}
     */
    const placedOf = record=>(record.placed ??= { style: 0, exStyle: 0, bar: 0,
        styled: null, inner: null, framed: null, size: null, origin: null, client: null,
        window: null, shaped: null, clientArea: null, visibleClient: null, visibleWindow: null,
        shape: null });

    /**
     * The frame its style describes, which DefWindowProc's WM_NCCALCSIZE
     * answers and the frame is painted by.
     *
     * @param {PlacedWindow} record @returns {Frame}
     */
    const styleFrame = record=>{
        if (record.frameless)
        {
            return NO_FRAME;
        }
        const placed = placedOf(record);
        const bar = (record.menu ?? 0) !== 0 ? barHeight(record) : 0;
        if (placed.styled === null || placed.style !== record.style
            || placed.exStyle !== record.exStyle || placed.bar !== bar)
        {
            placed.style = record.style;
            placed.exStyle = record.exStyle;
            placed.bar = bar;
            placed.styled = Object.freeze(frameOf(record.style, record.exStyle, bar));
            placed.framed = null;
        }
        return placed.styled;
    };

    /**
     * The frame the client area is placed inside: the style's, or what the
     * window's procedure answered WM_NCCALCSIZE with instead.
     *
     * @param {PlacedWindow} record @returns {Frame}
     */
    const frame = record=>{
        const styled = styleFrame(record);
        if (!record.ncFrame || record.frameless)
        {
            return styled;
        }
        const placed = placedOf(record);
        if (placed.framed === null || placed.inner !== record.ncFrame)
        {
            placed.inner = record.ncFrame;
            placed.framed = Object.freeze({ ...styled, ...record.ncFrame });
        }
        return placed.framed;
    };

    /**
     * The window a child is placed inside. An owned top-level window names
     * its owner in the same field and is placed on the screen regardless:
     * only WS_CHILD makes the position relative.
     *
     * @param {PlacedWindow} record
     */
    const container = record=>((record.style & WS_CHILD) !== 0 && record.parent
        ? windowOf(record.parent)
        : null);

    /**
     * The client area's size: the window less its frame, never negative.
     *
     * @param {PlacedWindow} record @returns {Size}
     */
    const clientSize = record=>{
        // A minimised window has no client area (WM_SIZE SIZE_MINIMIZED says 0 by 0).
        if ((record.style & WS_MINIMIZE) !== 0)
        {
            return NO_SIZE;
        }
        const edges = frame(record);
        const width = Math.max(0, record.width - edges.left - edges.right);
        const height = Math.max(0, record.height - edges.top - edges.bottom);
        const placed = placedOf(record);
        const { size } = placed;
        return size !== null && size.width === width && size.height === height ? size
            : placed.size = Object.freeze({ width, height });
    };

    /**
     * Where the window's own rectangle begins on the screen. A child's
     * position is relative to its parent's client area, so the parents are
     * walked up to the top.
     *
     * @param {PlacedWindow} record @returns {Point}
     */
    const windowOrigin = record=>{
        const parent = container(record);
        const from = parent ? clientOrigin(parent) : SCREEN_ORIGIN;
        const placed = placedOf(record);
        return placed.origin = samePoint(placed.origin, from.x + record.x, from.y + record.y);
    };

    /**
     * Where the client area begins on the screen.
     *
     * @param {PlacedWindow} record @returns {Point}
     */
    const clientOrigin = record=>{
        const origin = windowOrigin(record);
        const edges = frame(record);
        const placed = placedOf(record);
        return placed.client = samePoint(placed.client, origin.x + edges.left,
            origin.y + edges.top);
    };

    /** @param {PlacedWindow} record @returns {Rect} the window on the screen */
    const windowRect = record=>{
        const { x, y } = windowOrigin(record);
        const placed = placedOf(record);
        return placed.window = sameRect(placed.window, x, y, x + record.width,
            y + record.height);
    };

    /**
     * The part of the screen a window takes: its rectangle, cut to the region
     * SetWindowRgn shaped it with when it has one -- kept in window
     * coordinates, as the region is given. "The system does not display any
     * portion of a window that lies outside of the window region": there it
     * covers nothing, is hit nowhere and draws nothing, and what is beneath
     * it shows and paints. A window shaped to an empty region takes none of
     * the screen while it stays visible.
     *
     * @param {PlacedWindow} record
     * @returns {Rect}
     */
    const shapedRect = record=>{
        const rect = windowRect(record);
        const region = record.regionBox;
        if (!region)
        {
            return rect;
        }
        const placed = placedOf(record);
        return placed.shaped = sameRect(placed.shaped,
            Math.max(rect.left, rect.left + region.left),
            Math.max(rect.top, rect.top + region.top),
            Math.min(rect.right, rect.left + region.right),
            Math.min(rect.bottom, rect.top + region.bottom));
    };

    /**
     * The window's shape on the screen: the rectangles of its window region,
     * placed and cut to the window, or its rectangle when it has none. What
     * it covers and is hit in; a region of many rectangles -- one cut from a
     * picture around its transparent colour -- shows the window only there.
     *
     * @param {PlacedWindow} record
     * @returns {readonly Rect[]}
     */
    const shapeRects = record=>{
        const pieces = record.regionBox?.rects;
        const rect = pieces ? windowRect(record) : shapedRect(record);
        const placed = placedOf(record);
        const { shape } = placed;
        if (shape !== null && shape.of === rect && shape.pieces === pieces)
        {
            return shape.rects;
        }
        const rects = Object.freeze((pieces ? piecesOf(rect, pieces) : [rect])
            .filter(piece=>!isEmpty(piece)));
        placed.shape = { of: rect, pieces, rects };
        return rects;
    };

    /**
     * The parts of the rectangle around a window's shape that its region
     * leaves out: where it draws nothing and what is beneath shows.
     *
     * @param {PlacedWindow} record
     * @returns {readonly Rect[]}
     */
    const holesOf = record=>(record.regionBox?.rects
        ? shapeRects(record).reduce((area, piece)=>subtractFromArea(area, piece),
            [shapedRect(record)])
        : NO_RECTS);

    /** @param {PlacedWindow} record @returns {Rect} the client area on the screen */
    const clientRect = record=>{
        const { x, y } = clientOrigin(record);
        const { width, height } = clientSize(record);
        const placed = placedOf(record);
        return placed.clientArea = sameRect(placed.clientArea, x, y, x + width, y + height);
    };

    /**
     * A window's rectangle cut down by every ancestor's, the last answer where it is the same.
     *
     * @param {PlacedWindow} record @param {Rect} area @param {Rect} shaped
     * @param {Rect | null} last
     */
    const cutToAncestors = (record, area, shaped, last)=>{
        let left = Math.max(area.left, shaped.left);
        let top = Math.max(area.top, shaped.top);
        let right = Math.min(area.right, shaped.right);
        let bottom = Math.min(area.bottom, shaped.bottom);
        for (let parent = container(record); parent; parent = container(parent))
        {
            const inside = clientRect(parent);
            const shape = shapedRect(parent);
            left = Math.max(left, inside.left, shape.left);
            top = Math.max(top, inside.top, shape.top);
            right = Math.min(right, inside.right, shape.right);
            bottom = Math.min(bottom, inside.bottom, shape.bottom);
        }
        return sameRect(last, left, top, right, bottom);
    };

    /**
     * The part of the client area a window may actually draw in: its own
     * client rectangle, cut down by every ancestor's. A child that hangs out
     * of its parent is clipped there, as it is on the screen.
     *
     * @param {PlacedWindow} record
     * @returns {Rect}
     */
    const visibleClientRect = record=>{
        const placed = placedOf(record);
        return placed.visibleClient = cutToAncestors(record, clientRect(record),
            shapedRect(record), placed.visibleClient);
    };

    /**
     * The window's whole rectangle, frame included, cut down the same way:
     * what a context on the window rather than its client area covers.
     *
     * @param {PlacedWindow} record
     * @returns {Rect}
     */
    const visibleWindowRect = record=>{
        const placed = placedOf(record);
        const shaped = shapedRect(record);
        return placed.visibleWindow = cutToAncestors(record, shaped, shaped,
            placed.visibleWindow);
    };

    return {
        frame, styleFrame, container, clientSize, windowOrigin, clientOrigin, windowRect,
        shapedRect, shapeRects, holesOf, clientRect, visibleClientRect, visibleWindowRect,
    };
}

/** @param {Rect} a @param {Rect} b @returns {Rect} the overlap, possibly empty */
export function intersect(a, b){
    return {
        left: Math.max(a.left, b.left),
        top: Math.max(a.top, b.top),
        right: Math.min(a.right, b.right),
        bottom: Math.min(a.bottom, b.bottom),
    };
}

/** @param {Rect} rect */
export function isEmpty(rect){
    return rect.right <= rect.left || rect.bottom <= rect.top;
}

/** @param {Rect} rect @param {number} x @param {number} y */
export function contains(rect, x, y){
    return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
}
