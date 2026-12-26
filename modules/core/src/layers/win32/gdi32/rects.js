/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An area as a list of rectangles that do not overlap: what a clip region and
 * the part of the screen no window covers both are. The pieces never share a
 * pixel, so a drawing done once inside each of them touches every pixel of
 * the area exactly once -- which an XOR raster operation depends on.
 */

/**
 * @typedef {Object} Rect
 * @property {number} left
 * @property {number} top
 * @property {number} right
 * @property {number} bottom
 */

/** @param {Rect} rect */
export const isEmptyRect = rect=>rect.right <= rect.left || rect.bottom <= rect.top;

/** @param {Rect} a @param {Rect} b @returns {Rect} */
const intersectRect = (a, b)=>({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
});

/**
 * What is left of a rectangle once another is taken out of it: up to four
 * pieces, the bands above and below the hole and the ones beside it.
 *
 * @param {Rect} rect @param {Rect} hole
 * @returns {Rect[]}
 */
const subtractRect = (rect, hole)=>{
    const cut = intersectRect(rect, hole);
    if (isEmptyRect(cut))
    {
        return [rect];
    }
    return [
        { left: rect.left, top: rect.top, right: rect.right, bottom: cut.top },
        { left: rect.left, top: cut.top, right: cut.left, bottom: cut.bottom },
        { left: cut.right, top: cut.top, right: rect.right, bottom: cut.bottom },
        { left: rect.left, top: cut.bottom, right: rect.right, bottom: rect.bottom },
    ].filter(piece=>!isEmptyRect(piece));
};

/** @param {Rect} a @param {Rect} b  Whether they share a pixel. */
const meet = (a, b)=>Math.max(a.left, b.left) < Math.min(a.right, b.right)
    && Math.max(a.top, b.top) < Math.min(a.bottom, b.bottom);

/** @param {Rect} piece @param {Rect} rect  Whether it is a rectangle, and inside the other. */
const lies = (piece, rect)=>!isEmptyRect(piece) && piece.left >= rect.left
    && piece.top >= rect.top && piece.right <= rect.right && piece.bottom <= rect.bottom;

/**
 * An area less a rectangle: the area itself, as every area is a list nobody writes to, where
 * the rectangle touches none of it.
 *
 * @param {Rect[]} area @param {Rect} hole
 * @returns {Rect[]}
 */
export function subtractFromArea(area, hole){
    for (let at = 0; at < area.length; at++)
    {
        if (meet(area[at], hole))
        {
            return lessHole(area, hole);
        }
    }
    return area;
}

/** Apart, as its function is made on entry. @param {Rect[]} area @param {Rect} hole */
const lessHole = (area, hole)=>area.flatMap(piece=>subtractRect(piece, hole));

/**
 * The part of an area inside a rectangle: the area itself where all of it is.
 *
 * @param {Rect[]} area @param {Rect} rect
 * @returns {Rect[]}
 */
export function intersectArea(area, rect){
    for (let at = 0; at < area.length; at++)
    {
        if (!lies(area[at], rect))
        {
            return cutTo(area, rect);
        }
    }
    return area;
}

/** @param {Rect[]} area @param {Rect} rect */
const cutTo = (area, rect)=>area.map(piece=>intersectRect(piece, rect))
    .filter(piece=>!isEmptyRect(piece));

/**
 * The pixels in both areas.
 *
 * @param {Rect[]} a @param {Rect[]} b
 * @returns {Rect[]}
 */
export const intersectAreas = (a, b)=>(a.length === 1 ? intersectArea(b, a[0])
    : b.length === 1 ? intersectArea(a, b[0]) : eachInside(a, b));

/** @param {Rect[]} a @param {Rect[]} b */
const eachInside = (a, b)=>a.flatMap(piece=>intersectArea(b, piece));

/**
 * The smallest rectangle holding every piece; an empty one for no pieces.
 *
 * @param {Rect[]} area
 * @returns {Rect}
 */
export const boundsOf = area=>(area.length === 0
    ? { left: 0, top: 0, right: 0, bottom: 0 }
    : area.reduce((box, piece)=>({
        left: Math.min(box.left, piece.left),
        top: Math.min(box.top, piece.top),
        right: Math.max(box.right, piece.right),
        bottom: Math.max(box.bottom, piece.bottom),
    })));
