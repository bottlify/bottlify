/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A message's WPARAM and LPARAM as user32 keeps them: whole, a number each. Only a value no
 * number holds - a 64-bit program's own quadword past 2^53 - is its dword there, which is what
 * the procedures on this side reckon with, and lies beside it as it came, for the program's
 * procedures to be handed (`paramsOf`).
 */

import { lowDword } from '../../../system/address.js';

/**
 * @typedef {{ wParam: number, lParam: number,
 *     whole?: [wParam: number | bigint, lParam: number | bigint] }} Params
 */

/** What a window procedure is called as. */
export const WINDOW_PROCEDURE = 'LRESULT WNDPROC(HWND hwnd, UINT uMsg, WPARAM wParam, '
    + 'LPARAM lParam)';
/** And a subclass's, by comctl32. */
export const SUBCLASS_PROCEDURE = 'LRESULT SUBCLASSPROC(HWND hWnd, UINT uMsg, WPARAM wParam, '
    + 'LPARAM lParam, UINT_PTR uIdSubclass, DWORD_PTR dwRefData)';

/** A pointer-sized integer to a caller that reckons in numbers. @param {number | bigint} value */
export const numberOf = value=>(typeof value === 'bigint' ? lowDword(value) | 0 : value);

/**
 * A message's parameters of the values a call was given: in a 32-bit process each its dword
 * unsigned, in a 64-bit one a WPARAM unsigned and an LPARAM by its sign.
 *
 * @param {number | bigint} wParam @param {number | bigint} lParam @param {number} pointerSize
 * @returns {Params}
 */
export function messageParams(wParam, lParam, pointerSize){
    if (pointerSize !== 8)
    {
        return { wParam: lowDword(wParam), lParam: lowDword(lParam) };
    }
    const w = typeof wParam === 'number' && wParam < 0 ? lowDword(wParam) : wParam;
    return typeof w === 'number' && typeof lParam === 'number' ? { wParam: w, lParam }
        : { wParam: typeof w === 'number' ? w : lowDword(w), lParam: numberOf(lParam),
            whole: [w, lParam] };
}

/** The one as a program's procedure is handed it, or a MSG holds it. @param {Params} message */
export const wholeWParam = message=>(message.whole ? message.whole[0] : message.wParam);
/** @param {Params} message */
export const wholeLParam = message=>(message.whole ? message.whole[1] : message.lParam);
/** Both, in a procedure's order. @param {Params} message */
export const paramsOf = message=>[wholeWParam(message), wholeLParam(message)];

/**
 * A message with one parameter another's - a translated string's address, a character of the
 * other encoding.
 *
 * @template {Params} M
 * @param {M} message @param {{ wParam?: number, lParam?: number }} given
 * @returns {M}
 */
export const withParams = (message, given)=>({ ...message, ...given,
    ...message.whole ? { whole: [given.wParam ?? message.whole[0],
        given.lParam ?? message.whole[1]] } : {} });
