/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * commctrl.h's structures, each declared once and laid out at the process's width: what a
 * control's messages point at and what its notifications carry. An `iptr` is the program's
 * own number (an item's lParam) or a text's address that may be LPSTR_TEXTCALLBACK, -1.
 */

import { POINT, RECT, read, struct, write } from '../../../system/layout.js';
import { NMHDR } from './notify.js';

export const TVITEM = struct([['mask', 'u32'], ['hItem', 'handle'], ['state', 'u32'],
    ['stateMask', 'u32'], ['pszText', 'iptr'], ['cchTextMax', 'i32'], ['iImage', 'i32'],
    ['iSelectedImage', 'i32'], ['cChildren', 'i32'], ['lParam', 'iptr']]);
export const TVINSERTSTRUCT = struct([['hParent', 'handle'], ['hInsertAfter', 'handle'],
    ['item', TVITEM]]);
export const TVHITTESTINFO = struct([['pt', POINT], ['flags', 'u32'], ['hItem', 'handle']]);
export const TVSORTCB = struct([['hParent', 'handle'], ['lpfnCompare', 'ptr'],
    ['lParam', 'iptr']]);
export const NMTREEVIEW = struct([['hdr', NMHDR], ['action', 'u32'], ['itemOld', TVITEM],
    ['itemNew', TVITEM], ['ptDrag', POINT]]);
export const NMTVDISPINFO = struct([['hdr', NMHDR], ['item', TVITEM]]);
export const NMTVITEMCHANGE = struct([['hdr', NMHDR], ['uChanged', 'u32'], ['hItem', 'handle'],
    ['uStateNew', 'u32'], ['uStateOld', 'u32'], ['lParam', 'iptr']]);

export const TCITEM = struct([['mask', 'u32'], ['dwState', 'u32'], ['dwStateMask', 'u32'],
    ['pszText', 'iptr'], ['cchTextMax', 'i32'], ['iImage', 'i32'], ['lParam', 'iptr']]);
export const TCHITTESTINFO = struct([['pt', POINT], ['flags', 'u32']]);
export const NMMOUSE = struct([['hdr', NMHDR], ['dwItemSpec', 'iptr'], ['dwItemData', 'iptr'],
    ['pt', POINT], ['dwHitInfo', 'iptr']]);

/**
 * A control's reading and writing of its structures: a field by its name, in the structure's
 * table at the process's width, never by a number.
 *
 * @param {import('../../../system/port.js').Port} guest
 */
export const fieldsIn = guest=>{
    /**
     * @param {number} at @param {import('../../../system/layout.js').Table} table
     * @param {string} name @returns {number}
     */
    const get = (at, table, name)=>Number(read(guest, at, table, name));
    /**
     * @param {number} at @param {import('../../../system/layout.js').Table} table
     * @param {string} name @param {number} value
     */
    const put = (at, table, name, value)=>write(guest, at, table, name, value);
    const [corner, box] = [POINT.at(), RECT.at()];
    return {
        get, put,
        /** An array of `int`s, the same at either width. @param {number} at @param {number} count */
        getInts: (at, count)=>Array.from({ length: count }, (_, index)=>guest.i32(at + index * 4)),
        /** @param {number} at @param {readonly number[]} values */
        putInts: (at, values)=>void guest.set32s(at, values),
        /** @param {number} at */
        getPoint: at=>({ x: get(at, corner, 'x'), y: get(at, corner, 'y') }),
        /** @param {number} at @param {{ x: number, y: number }} point */
        putPoint: (at, { x, y })=>{
            put(at, corner, 'x', x);
            put(at, corner, 'y', y);
        },
        /** @param {number} at */
        getRect: at=>({ left: get(at, box, 'left'), top: get(at, box, 'top'),
            right: get(at, box, 'right'), bottom: get(at, box, 'bottom') }),
        /** @param {number} at @param {import('../user32/controls.js').Rect} rect */
        putRect: (at, { left, top, right, bottom })=>{
            put(at, box, 'left', left);
            put(at, box, 'top', top);
            put(at, box, 'right', right);
            put(at, box, 'bottom', bottom);
        },
    };
};
