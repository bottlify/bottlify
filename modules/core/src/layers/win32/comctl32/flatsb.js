/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Flat scroll bars: a window's scroll bars drawn flat, which comctl32 offers
 * once InitializeFlatSB is called for the window, and otherwise -- as here,
 * where there is no flat look to draw -- each call is the standard scroll
 * bar's: "If flat scroll bars haven't been initialized for the window, the
 * flat scroll bar APIs will defer to the corresponding standard APIs." A
 * framework's scrolling control makes these calls for every window it
 * creates. Wine's comctl32 answers the same: InitializeFlatSB succeeds, the
 * flat-only properties are neither kept nor reported, and the rest is user32.
 */

/** @typedef {(name: string) => ({ handler: (args: number[]) => any } | undefined)} User32 */

import { signed } from '../../../system/signature.js';

/**
 * @param {{ user32?: User32 }} host
 */
export function createFlatScrollBarFunctions(host){
    /**
     * The standard call a flat one defers to, its arguments as they came; a
     * build without user32 behind it answers the failure the call has.
     *
     * @param {string} name @param {number} argBytes
     */
    const deferred = (name, argBytes)=>({
        argBytes,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ args)=>host.user32?.(name)?.handler(args) ?? 0,
    });
    return {
        InitializeFlatSB: { sig: 'BOOL InitializeFlatSB(HWND hwnd)', handler: ()=>1 },
        /** S_FALSE, there being nothing to undo. */
        UninitializeFlatSB: { sig: 'HRESULT UninitializeFlatSB(HWND hwnd)', handler: ()=>1 },
        FlatSB_GetScrollProp: {
            sig: 'BOOL FlatSB_GetScrollProp(HWND hwnd, INT index, '
                + 'LPINT pValue)',
            handler: ()=>0,
        },
        FlatSB_SetScrollProp: {
            sig: 'BOOL FlatSB_SetScrollProp(HWND hwnd, UINT index, '
                + 'INT_PTR newValue, BOOL fRedraw)',
            handler: ()=>0,
        },
        FlatSB_EnableScrollBar: signed(
            'BOOL FlatSB_EnableScrollBar(HWND hwnd, '
                + 'int wSBflags, UINT wArrows)',
            deferred('EnableScrollBar', 12)),
        FlatSB_ShowScrollBar: signed(
            'BOOL FlatSB_ShowScrollBar(HWND hwnd, int code, '
                + 'BOOL fShow)',
            deferred('ShowScrollBar', 12)),
        FlatSB_GetScrollRange: signed(
            'BOOL FlatSB_GetScrollRange(HWND hwnd, int code, '
                + 'LPINT lpMinPos, LPINT lpMaxPos)',
            deferred('GetScrollRange', 16)),
        FlatSB_GetScrollInfo: signed(
            'BOOL FlatSB_GetScrollInfo(HWND hwnd, int code, '
                + 'LPSCROLLINFO lpsi)',
            deferred('GetScrollInfo', 12)),
        FlatSB_GetScrollPos: signed(
            'int FlatSB_GetScrollPos(HWND hwnd, int code)',
            deferred('GetScrollPos', 8)),
        FlatSB_SetScrollPos: signed(
            'int FlatSB_SetScrollPos(HWND hwnd, int code, int pos, '
                + 'BOOL fRedraw)',
            deferred('SetScrollPos', 16)),
        FlatSB_SetScrollInfo: signed(
            'int FlatSB_SetScrollInfo(HWND hwnd, int code, '
                + 'LPSCROLLINFO psi, BOOL fRedraw)',
            deferred('SetScrollInfo', 16)),
        FlatSB_SetScrollRange: signed(
            'int FlatSB_SetScrollRange(HWND hwnd, int code, '
                + 'int min, int max, BOOL fRedraw)',
            deferred('SetScrollRange', 20)),
    };
}
