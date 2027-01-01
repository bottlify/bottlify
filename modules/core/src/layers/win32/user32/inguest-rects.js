/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * user32's arithmetic on rectangles, in the guest: each reads all it needs, then writes. A pointer
 * that faults, a null one among them, has the call made anew at the host's handler, which says what
 * comes of it; so a rectangle written over the edge of a page is the host's from the start, as
 * its first half would be written by then.
 */

/** @typedef {import('../msvcrt/guest-code.js').Guest} Guest */
/** @typedef {import('../msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../msvcrt/guest-code.js').i32} i32 */
/** @typedef {import('../msvcrt/guest-code.js').i64} i64 */
/** @typedef {import('../msvcrt/guest-code.js').ptr} ptr */

/** The last place in a page a rectangle begins at and ends in it. */
const LAST = 0xff0;

/**
 * BOOL SetRect(LPRECT lprc, int xLeft, int yTop, int xRight, int yBottom)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {ptr} out @param {i32} left @param {i32} top @param {i32} right
 * @param {i32} bottom
 * @returns {i32}
 */
export function SetRect({ setU32, host }, out, left, top, right, bottom){
    if ((out & 0xfff) > LAST)
    {
        return host();
    }
    setU32(out, left >>> 0);
    setU32(out + 4, top >>> 0);
    setU32(out + 8, right >>> 0);
    setU32(out + 12, bottom >>> 0);
    return 1;
}

/**
 * BOOL SetRectEmpty(LPRECT lprc)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {ptr} out
 * @returns {i32}
 */
export function SetRectEmpty({ setU32, host }, out){
    if ((out & 0xfff) > LAST)
    {
        return host();
    }
    setU32(out, 0);
    setU32(out + 4, 0);
    setU32(out + 8, 0);
    setU32(out + 12, 0);
    return 1;
}

/**
 * BOOL CopyRect(LPRECT lprcDst, const RECT *lprcSrc)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {ptr} out @param {ptr} from
 * @returns {i32}
 */
export function CopyRect({ u32, setU32, host }, out, from){
    if ((out & 0xfff) > LAST)
    {
        return host();
    }
    const left = u32(from);
    const top = u32(from + 4);
    const right = u32(from + 8);
    const bottom = u32(from + 12);
    setU32(out, left);
    setU32(out + 4, top);
    setU32(out + 8, right);
    setU32(out + 12, bottom);
    return 1;
}

/**
 * BOOL EqualRect(const RECT *lprc1, const RECT *lprc2)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {ptr} first @param {ptr} second
 * @returns {i32}
 */
export function EqualRect({ u32, host }, first, second){
    if (first === 0 || second === 0)
    {
        return host();
    }
    if (u32(first) !== u32(second) || u32(first + 4) !== u32(second + 4)
        || u32(first + 8) !== u32(second + 8) || u32(first + 12) !== u32(second + 12))
    {
        return 0;
    }
    return 1;
}

/**
 * BOOL OffsetRect(LPRECT lprc, int dx, int dy)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {ptr} out @param {i32} dx @param {i32} dy
 * @returns {i32}
 */
export function OffsetRect({ i32, setU32, host }, out, dx, dy){
    if ((out & 0xfff) > LAST)
    {
        return host();
    }
    const left = i32(out);
    const top = i32(out + 4);
    const right = i32(out + 8);
    const bottom = i32(out + 12);
    setU32(out, left + dx >>> 0);
    setU32(out + 4, top + dy >>> 0);
    setU32(out + 8, right + dx >>> 0);
    setU32(out + 12, bottom + dy >>> 0);
    return 1;
}

/**
 * BOOL InflateRect(LPRECT lprc, int dx, int dy)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {ptr} out @param {i32} dx @param {i32} dy
 * @returns {i32}
 */
export function InflateRect({ i32, setU32, host }, out, dx, dy){
    if ((out & 0xfff) > LAST)
    {
        return host();
    }
    const left = i32(out);
    const top = i32(out + 4);
    const right = i32(out + 8);
    const bottom = i32(out + 12);
    setU32(out, left - dx >>> 0);
    setU32(out + 4, top - dy >>> 0);
    setU32(out + 8, right + dx >>> 0);
    setU32(out + 12, bottom + dy >>> 0);
    return 1;
}

/**
 * BOOL PtInRect(const RECT *lprc, POINT pt)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {ptr} rect @param {i64} point
 * @returns {i32}
 */
export function PtInRect({ i32, low64, high64, host }, rect, point){
    if (rect === 0)
    {
        return host();
    }
    const x = low64(point) | 0;
    const y = high64(point) | 0;
    if (x < i32(rect) || x >= i32(rect + 8) || y < i32(rect + 4) || y >= i32(rect + 12))
    {
        return 0;
    }
    return 1;
}

/**
 * BOOL IsRectEmpty(const RECT *lprc)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {ptr} rect
 * @returns {i32}
 */
export function IsRectEmpty({ i32, host }, rect){
    if (rect === 0)
    {
        return host();
    }
    if (i32(rect + 8) <= i32(rect) || i32(rect + 12) <= i32(rect + 4))
    {
        return 1;
    }
    return 0;
}

/**
 * BOOL IntersectRect(LPRECT lprcDst, const RECT *lprcSrc1, const RECT *lprcSrc2)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {ptr} out @param {ptr} first @param {ptr} second
 * @returns {i32}
 */
export function IntersectRect({ i32, setU32, host }, out, first, second){
    if ((out & 0xfff) > LAST)
    {
        return host();
    }
    let left = i32(first);
    let top = i32(first + 4);
    let right = i32(first + 8);
    let bottom = i32(first + 12);
    const itsLeft = i32(second);
    const itsTop = i32(second + 4);
    const itsRight = i32(second + 8);
    const itsBottom = i32(second + 12);
    if (itsLeft > left)
    {
        left = itsLeft;
    }
    if (itsTop > top)
    {
        top = itsTop;
    }
    if (itsRight < right)
    {
        right = itsRight;
    }
    if (itsBottom < bottom)
    {
        bottom = itsBottom;
    }
    let met = 1;
    if (right <= left || bottom <= top)
    {
        left = 0;
        top = 0;
        right = 0;
        bottom = 0;
        met = 0;
    }
    setU32(out, left);
    setU32(out + 4, top);
    setU32(out + 8, right);
    setU32(out + 12, bottom);
    return met;
}

/**
 * BOOL UnionRect(LPRECT lprcDst, const RECT *lprcSrc1, const RECT *lprcSrc2)
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {ptr} out @param {ptr} first @param {ptr} second
 * @returns {i32}
 */
export function UnionRect({ i32, setU32, host }, out, first, second){
    if ((out & 0xfff) > LAST)
    {
        return host();
    }
    let left = i32(first);
    let top = i32(first + 4);
    let right = i32(first + 8);
    let bottom = i32(first + 12);
    const itsLeft = i32(second);
    const itsTop = i32(second + 4);
    const itsRight = i32(second + 8);
    const itsBottom = i32(second + 12);
    let none = 0;
    if (right <= left || bottom <= top)
    {
        none = 1;
    }
    if (itsRight <= itsLeft || itsBottom <= itsTop)
    {
        if (none !== 0)
        {
            left = 0;
            top = 0;
            right = 0;
            bottom = 0;
        }
    }
    else if (none !== 0)
    {
        left = itsLeft;
        top = itsTop;
        right = itsRight;
        bottom = itsBottom;
        none = 0;
    }
    else
    {
        if (itsLeft < left)
        {
            left = itsLeft;
        }
        if (itsTop < top)
        {
            top = itsTop;
        }
        if (itsRight > right)
        {
            right = itsRight;
        }
        if (itsBottom > bottom)
        {
            bottom = itsBottom;
        }
    }
    setU32(out, left);
    setU32(out + 4, top);
    setU32(out + 8, right);
    setU32(out + 12, bottom);
    return 1 - none | 0;
}
