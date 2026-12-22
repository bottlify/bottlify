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
export const NMCUSTOMDRAW = struct([['hdr', NMHDR], ['dwDrawStage', 'u32'], ['hdc', 'handle'],
    ['rc', RECT], ['dwItemSpec', 'ptr'], ['uItemState', 'u32'], ['lItemlParam', 'iptr']]);

export const HDITEM = struct([['mask', 'u32'], ['cxy', 'i32'], ['pszText', 'iptr'],
    ['hbm', 'handle'], ['cchTextMax', 'i32'], ['fmt', 'u32'], ['lParam', 'iptr'],
    ['iImage', 'i32'], ['iOrder', 'i32'], ['type', 'u32'], ['pvFilter', 'ptr'], ['state', 'u32']]);
export const HDHITTESTINFO = struct([['pt', POINT], ['flags', 'u32'], ['iItem', 'i32']]);
export const HDLAYOUT = struct([['prc', 'ptr'], ['pwpos', 'ptr']]);
export const NMHEADER = struct([['hdr', NMHDR], ['iItem', 'i32'], ['iButton', 'i32'],
    ['pitem', 'ptr']]);
export const NMHDDISPINFO = struct([['hdr', NMHDR], ['iItem', 'i32'], ['mask', 'u32'],
    ['pszText', 'iptr'], ['cchTextMax', 'i32'], ['iImage', 'i32'], ['lParam', 'iptr']]);

export const LVITEM = struct([['mask', 'u32'], ['iItem', 'i32'], ['iSubItem', 'i32'],
    ['state', 'u32'], ['stateMask', 'u32'], ['pszText', 'iptr'], ['cchTextMax', 'i32'],
    ['iImage', 'i32'], ['lParam', 'iptr'], ['iIndent', 'i32'], ['iGroupId', 'i32'],
    ['cColumns', 'u32'], ['puColumns', 'ptr'], ['piColFmt', 'ptr'], ['iGroup', 'i32']]);
export const LVCOLUMN = struct([['mask', 'u32'], ['fmt', 'u32'], ['cx', 'i32'],
    ['pszText', 'iptr'], ['cchTextMax', 'i32'], ['iSubItem', 'i32'], ['iImage', 'i32'],
    ['iOrder', 'i32'], ['cxMin', 'i32'], ['cxDefault', 'i32'], ['cxIdeal', 'i32']]);
export const LVFINDINFO = struct([['flags', 'u32'], ['psz', 'ptr'], ['lParam', 'iptr'],
    ['pt', POINT], ['vkDirection', 'u32']]);
export const LVHITTESTINFO = struct([['pt', POINT], ['flags', 'u32'], ['iItem', 'i32'],
    ['iSubItem', 'i32'], ['iGroup', 'i32']]);
export const NMLISTVIEW = struct([['hdr', NMHDR], ['iItem', 'i32'], ['iSubItem', 'i32'],
    ['uNewState', 'u32'], ['uOldState', 'u32'], ['uChanged', 'u32'], ['ptAction', POINT],
    ['lParam', 'iptr']]);
/** What a click or an activation says of itself: an NMLISTVIEW and the keys held. */
export const NMITEMACTIVATE = struct([[null, NMLISTVIEW], ['uKeyFlags', 'u32']]);
/** commctrl.h packs this one. */
export const NMLVKEYDOWN = struct([['hdr', NMHDR], ['wVKey', 'u16'], ['flags', 'u32']],
    { pack: 1 });
export const NMLVDISPINFO = struct([['hdr', NMHDR], ['item', LVITEM]]);
export const NMLVFINDITEM = struct([['hdr', NMHDR], ['iStart', 'i32'], ['lvfi', LVFINDINFO]]);
export const NMLVODSTATECHANGE = struct([['hdr', NMHDR], ['iFrom', 'i32'], ['iTo', 'i32'],
    ['uNewState', 'u32'], ['uOldState', 'u32']]);
export const NMLVCUSTOMDRAW = struct([[null, NMCUSTOMDRAW], ['clrText', 'u32'],
    ['clrTextBk', 'u32'], ['iSubItem', 'i32'], ['dwItemType', 'u32'], ['clrFace', 'u32'],
    ['iIconEffect', 'i32'], ['iIconPhase', 'i32'], ['iPartId', 'i32'], ['iStateId', 'i32'],
    ['rcText', RECT], ['uAlign', 'u32']]);

/** TTTOOLINFO: its version 1 ends before lParam, 2 before lpReserved. */
export const TTTOOLINFO = struct([['cbSize', 'u32'], ['uFlags', 'u32'], ['hwnd', 'handle'],
    ['uId', 'iptr'], ['rect', RECT], ['hinst', 'ptr'], ['lpszText', 'iptr'], ['lParam', 'iptr'],
    ['lpReserved', 'ptr']]);
export const TTHITTESTINFO = struct([['hwnd', 'handle'], ['pt', POINT], ['ti', TTTOOLINFO]]);
export const TTGETTITLE = struct([['dwSize', 'u32'], ['uTitleBitmap', 'u32'], ['cch', 'u32'],
    ['pszTitle', 'ptr']]);
/** @param {'u8' | 'u16'} unit  A character of the text's own buffer. */
const tipDisplay = unit=>struct([['hdr', NMHDR], ['lpszText', 'iptr'], ['szText', unit, 80],
    ['hinst', 'ptr'], ['uFlags', 'u32'], ['lParam', 'iptr']]);
export const NMTTDISPINFOA = tipDisplay('u8');
export const NMTTDISPINFOW = tipDisplay('u16');

/** The same shape in both spellings; version 1 ends before the header's title, 2 before hActCtx. */
export const PROPSHEETPAGE = struct([['dwSize', 'u32'], ['dwFlags', 'u32'], ['hInstance', 'ptr'],
    ['pszTemplate', 'ptr'], ['hIcon', 'ptr'], ['pszTitle', 'ptr'], ['pfnDlgProc', 'ptr'],
    ['lParam', 'iptr'], ['pfnCallback', 'ptr'], ['pcRefParent', 'ptr'], ['pszHeaderTitle', 'ptr'],
    ['pszHeaderSubTitle', 'ptr'], ['hActCtx', 'ptr'], ['hbmHeader', 'ptr']]);
/** Version 1 ends before the watermark. */
export const PROPSHEETHEADER = struct([['dwSize', 'u32'], ['dwFlags', 'u32'],
    ['hwndParent', 'handle'], ['hInstance', 'ptr'], ['hIcon', 'ptr'], ['pszCaption', 'ptr'],
    ['nPages', 'u32'], ['nStartPage', 'ptr'], ['phpage', 'ptr'], ['pfnCallback', 'ptr'],
    ['hbmWatermark', 'ptr'], ['hplWatermark', 'handle'], ['hbmHeader', 'ptr']]);
export const PSHNOTIFY = struct([['hdr', NMHDR], ['lParam', 'iptr']]);

/** fsStyle is followed by room up to the pointer; iString an index, a text's address or -1. */
export const TBBUTTON = struct([['iBitmap', 'i32'], ['idCommand', 'i32'], ['fsState', 'u8'],
    ['fsStyle', 'u8'], ['dwData', 'iptr'], ['iString', 'iptr']]);
export const TBBUTTONINFO = struct([['cbSize', 'u32'], ['dwMask', 'u32'], ['idCommand', 'i32'],
    ['iImage', 'i32'], ['fsState', 'u8'], ['fsStyle', 'u8'], ['cx', 'u16'], ['lParam', 'iptr'],
    ['pszText', 'ptr'], ['cchText', 'i32']]);
/** A module - HINST_COMMCTRL, -1, is comctl32's own - or none, and a resource id or a bitmap. */
export const TBADDBITMAP = struct([['hInst', 'iptr'], ['nID', 'ptr']]);
/** The bitmap a module gave, and the one it gives instead. */
export const TBREPLACEBITMAP = struct([['hInstOld', 'iptr'], ['nIDOld', 'ptr'],
    ['hInstNew', 'iptr'], ['nIDNew', 'ptr'], ['nButtons', 'i32']]);
/** What WM_STYLECHANGED points at. */
export const STYLESTRUCT = struct([['styleOld', 'u32'], ['styleNew', 'u32']]);
export const NMTBHOTITEM = struct([['hdr', NMHDR], ['idOld', 'i32'], ['idNew', 'i32'],
    ['dwFlags', 'u32']]);
export const NMTBGETINFOTIP = struct([['hdr', NMHDR], ['pszText', 'ptr'], ['cchTextMax', 'i32'],
    ['iItem', 'i32'], ['lParam', 'iptr']]);
/** @param {'u8' | 'u16'} unit  A character of the text's own buffer. */
const endEdit = unit=>struct([['hdr', NMHDR], ['fChanged', 'i32'], ['iNewSelection', 'i32'],
    ['szText', unit, 260], ['iWhy', 'i32']]);
export const NMCBEENDEDITA = endEdit('u8');
export const NMCBEENDEDITW = endEdit('u16');

/** Version 3 ends before cyChild, version 6 before rcChevronLocation. */
export const REBARBANDINFO = struct([['cbSize', 'u32'], ['fMask', 'u32'], ['fStyle', 'u32'],
    ['clrFore', 'u32'], ['clrBack', 'u32'], ['lpText', 'ptr'], ['cch', 'i32'], ['iImage', 'i32'],
    ['hwndChild', 'ptr'], ['cxMinChild', 'i32'], ['cyMinChild', 'i32'], ['cx', 'i32'],
    ['hbmBack', 'ptr'], ['wID', 'u32'], ['cyChild', 'i32'], ['cyMaxChild', 'i32'],
    ['cyIntegral', 'i32'], ['cxIdeal', 'i32'], ['lParam', 'iptr'], ['cxHeader', 'i32'],
    ['rcChevronLocation', RECT], ['uChevronState', 'u32']]);
export const REBARINFO = struct([['cbSize', 'u32'], ['fMask', 'u32'], ['himl', 'ptr']]);
export const RBHITTESTINFO = struct([['pt', POINT], ['flags', 'u32'], ['iBand', 'i32']]);
export const COLORSCHEME = struct([['dwSize', 'u32'], ['clrBtnHighlight', 'u32'],
    ['clrBtnShadow', 'u32']]);
export const NMREBARCHEVRON = struct([['hdr', NMHDR], ['uBand', 'u32'], ['wID', 'u32'],
    ['lParam', 'iptr'], ['rc', RECT], ['lParamNM', 'iptr']]);

export const COMBOBOXEXITEM = struct([['mask', 'u32'], ['iItem', 'iptr'], ['pszText', 'iptr'],
    ['cchTextMax', 'i32'], ['iImage', 'i32'], ['iSelectedImage', 'i32'], ['iOverlay', 'i32'],
    ['iIndent', 'i32'], ['lParam', 'iptr']]);
export const NMCOMBOBOXEX = struct([['hdr', NMHDR], ['ceItem', COMBOBOXEXITEM]]);

export const SYSTEMTIME = struct([['wYear', 'u16'], ['wMonth', 'u16'], ['wDayOfWeek', 'u16'],
    ['wDay', 'u16'], ['wHour', 'u16'], ['wMinute', 'u16'], ['wSecond', 'u16'],
    ['wMilliseconds', 'u16']]);
/** The two moments a range or a selection is given by. */
export const PERIOD = struct([['start', SYSTEMTIME], ['end', SYSTEMTIME]]);
/** Version 5 ends before rc. */
export const MCHITTESTINFO = struct([['cbSize', 'u32'], ['pt', POINT], ['uHit', 'u32'],
    ['st', SYSTEMTIME], ['rc', RECT], ['iOffset', 'i32'], ['iRow', 'i32'], ['iCol', 'i32']]);
export const NMSELCHANGE = struct([['hdr', NMHDR], [null, PERIOD]]);
export const NMDAYSTATE = struct([['hdr', NMHDR], ['stStart', SYSTEMTIME], ['cDayState', 'i32'],
    ['prgDayState', 'ptr']]);
export const NMDATETIMECHANGE = struct([['hdr', NMHDR], ['dwFlags', 'u32'], ['st', SYSTEMTIME]]);
/** DTN_FORMATQUERY's, up to the size it answers with; the format in either spelling. */
export const NMDATETIMEFORMATQUERY = struct([['hdr', NMHDR], ['pszFormat', 'ptr'],
    ['szMax', POINT]]);
export const NMDATETIMEWMKEYDOWN = struct([['hdr', NMHDR], ['nVirtKey', 'i32'],
    ['pszFormat', 'ptr'], ['st', SYSTEMTIME]]);
export const NMDATETIMESTRING = struct([['hdr', NMHDR], ['pszUserString', 'ptr'],
    ['st', SYSTEMTIME], ['dwFlags', 'u32']]);
/** Its szDisplay, 64 characters of either spelling, follows. */
export const NMDATETIMEFORMAT = struct([['hdr', NMHDR], ['pszFormat', 'ptr'], ['st', SYSTEMTIME],
    ['pszDisplay', 'ptr']]);

/** The notifications a pager hands on that no control here sends. */
export const NMLVGETINFOTIP = struct([['hdr', NMHDR], ['dwFlags', 'u32'], ['pszText', 'ptr'],
    ['cchTextMax', 'i32'], ['iItem', 'i32'], ['iSubItem', 'i32'], ['lParam', 'iptr']]);
export const NMTVGETINFOTIP = struct([['hdr', NMHDR], ['pszText', 'ptr'], ['cchTextMax', 'i32'],
    ['hItem', 'handle'], ['lParam', 'iptr']]);
export const NMTOOLBAR = struct([['hdr', NMHDR], ['iItem', 'i32'], ['tbButton', TBBUTTON],
    ['cchText', 'i32'], ['pszText', 'ptr'], ['rcButton', RECT]]);
/** @param {'u8' | 'u16'} unit */
const dragBegin = unit=>struct([['hdr', NMHDR], ['iItemid', 'i32'], ['szText', unit, 260]]);
export const NMCBEDRAGBEGINA = dragBegin('u8');
export const NMCBEDRAGBEGINW = dragBegin('u16');
/** What HDITEM's pvFilter points at for a filter of text. */
export const HDTEXTFILTER = struct([['pszText', 'ptr'], ['cchTextMax', 'i32']]);
export const NMPGCALCSIZE = struct([['hdr', NMHDR], ['dwFlag', 'u32'], ['iWidth', 'i32'],
    ['iHeight', 'i32']]);

/**
 * comctl32's own arrays. DPA: the count, the pointer block, its heap, how many slots it has and
 * grows by. DSA: the count, the item block, its room, an item's size, the growth.
 */
export const DPA = struct([['COUNT', 'i32'], ['PTRS', 'ptr'], ['HEAP', 'ptr'],
    ['CAPACITY', 'i32'], ['GROW', 'i32']]);
export const DSA = struct([['COUNT', 'i32'], ['ITEMS', 'ptr'], ['CAPACITY', 'i32'],
    ['ITEM_SIZE', 'i32'], ['GROW', 'i32']]);
export const DPASTREAMINFO = struct([['iPos', 'i32'], ['pvItem', 'ptr']]);
/** What DPA_SaveStream writes before the items: its bytes with them, 1, how many. */
export const DPA_STREAM_HEADER = struct([['size', 'u32'], ['format', 'u32'], ['count', 'i32']]);

export const NMUPDOWN = struct([['hdr', NMHDR], ['iPos', 'i32'], ['iDelta', 'i32']]);
export const PBRANGE = struct([['iLow', 'i32'], ['iHigh', 'i32']]);
/** DLLVERSIONINFO, of 20 bytes, ends before dwFlags; ullVersion a word each, the major on top. */
export const DLLVERSIONINFO2 = struct([['cbSize', 'u32'], ['dwMajorVersion', 'u32'],
    ['dwMinorVersion', 'u32'], ['dwBuildNumber', 'u32'], ['dwPlatformID', 'u32'],
    ['dwFlags', 'u32'], ['ullVersion', 'u64']]);
export const COLORMAP = struct([['from', 'u32'], ['to', 'u32']]);
export const BITMAPFILEHEADER = struct([['bfType', 'u16'], ['bfSize', 'u32'],
    ['bfReserved', 'u32'], ['bfOffBits', 'u32']], { pack: 2 });
/** A word of the program's own a call answers through a pointer. */
export const PROGRAM_WORD = struct([['value', 'iptr']]);
export const INITCOMMONCONTROLSEX = struct([['cbSize', 'u32'], ['dwICC', 'u32']]);
/** What a list draws by, as long at least as its third version: up to dwRop, dwRop with it. */
export const IMAGELISTDRAWPARAMS = struct([['cbSize', 'u32'], ['himl', 'ptr'], ['i', 'i32'],
    ['hdcDst', 'handle'], ['x', 'i32'], ['y', 'i32'], ['cx', 'i32'], ['cy', 'i32'],
    ['xBitmap', 'i32'], ['yBitmap', 'i32'], ['rgbBk', 'u32'], ['rgbFg', 'u32'], ['fStyle', 'u32'],
    ['dwRop', 'u32'], ['fState', 'u32'], ['Frame', 'u32'], ['crEffect', 'u32']]);
export const IMAGEINFO = struct([['hbmImage', 'handle'], ['hbmMask', 'handle'],
    ['Unused1', 'i32'], ['Unused2', 'i32'], ['rcImage', RECT]]);

/**
 * A moment as SYSTEMTIME holds it.
 *
 * @typedef {Object} Time
 * @property {number} year @property {number} month @property {number} dow
 * @property {number} day @property {number} hour @property {number} minute
 * @property {number} second @property {number} ms
 */

/** A Time's parts in SYSTEMTIME's order, and its fields. */
const TIME_PARTS = /** @type {[keyof Time, string][]} */ ([['year', 'wYear'], ['month', 'wMonth'],
    ['dow', 'wDayOfWeek'], ['day', 'wDay'], ['hour', 'wHour'], ['minute', 'wMinute'],
    ['second', 'wSecond'], ['ms', 'wMilliseconds']]);

/**
 * A control's reading and writing of its structures: a field by its name, in the structure's
 * table at the process's width, never by a number.
 *
 * @param {import('../../../system/port.js').Port} guest
 */
export const fieldsIn = guest=>{
    /**
     * A field. No structure here has a 64-bit integer, so only an `iptr` can be a bigint: the
     * program's own word past 2^53, which a control keeps and hands back and never counts with.
     *
     * @param {number} at @param {import('../../../system/layout.js').Table} table
     * @param {string} name @returns {number}
     */
    const get = (at, table, name)=>/** @type {number} */ (read(guest, at, table, name));
    /**
     * @param {number} at @param {import('../../../system/layout.js').Table} table
     * @param {string} name @param {number} value
     */
    const put = (at, table, name, value)=>write(guest, at, table, name, value);
    const [corner, box, moment, period] = [POINT, RECT, SYSTEMTIME, PERIOD].map(each=>each.at());
    /** @param {number} at @returns {Time} */
    const getTime = at=>/** @type {Time} */ (Object.fromEntries(
        TIME_PARTS.map(([part, name])=>[part, get(at, moment, name)])));
    /** @param {number} at @param {Time} time */
    const putTime = (at, time)=>TIME_PARTS.forEach(
        ([part, name])=>put(at, moment, name, time[part]));
    return {
        get, put, getTime, putTime,
        /** @param {number} at @returns {[Time, Time]} */
        getPeriod: at=>[getTime(at + period.start), getTime(at + period.end)],
        /** @param {number} at @param {Time} start @param {Time} end */
        putPeriod: (at, start, end)=>{
            putTime(at + period.start, start);
            putTime(at + period.end, end);
        },
        /**
         * Only the moments that are others now: the rest is the program's, and may be constant.
         *
         * @param {number} at @param {Time[]} before @param {Time[]} now
         */
        amendPeriod: (at, before, now)=>[period.start, period.end].forEach((offset, index)=>{
            if (now[index] !== before[index])
            {
                putTime(at + offset, now[index]);
            }
        }),
        /** An array of pointers. @param {number} at @param {number} count */
        getPointers: (at, count)=>Array.from({ length: count },
            (_, index)=>guest.ptr(at + index * guest.pointerSize)),
        /** @param {number} at @param {readonly number[]} values */
        putPointers: (at, values)=>values.forEach(
            (value, index)=>guest.setPtr(at + index * guest.pointerSize, value)),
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
