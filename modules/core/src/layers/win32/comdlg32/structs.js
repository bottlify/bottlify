/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { POINT, RECT, struct } from '../../../system/layout.js';

/** The common dialogs' structures (commdlg.h), each laid out at the process's width. */

/** OPENFILENAMEA and W: their strings are pointers. Before Windows 2000 it ended at pvReserved. */
export const OPENFILENAME = struct([['lStructSize', 'u32'], ['hwndOwner', 'handle'],
    ['hInstance', 'ptr'], ['lpstrFilter', 'ptr'], ['lpstrCustomFilter', 'ptr'],
    ['nMaxCustFilter', 'u32'], ['nFilterIndex', 'u32'], ['lpstrFile', 'ptr'], ['nMaxFile', 'u32'],
    ['lpstrFileTitle', 'ptr'], ['nMaxFileTitle', 'u32'], ['lpstrInitialDir', 'ptr'],
    ['lpstrTitle', 'ptr'], ['Flags', 'u32'], ['nFileOffset', 'u16'], ['nFileExtension', 'u16'],
    ['lpstrDefExt', 'ptr'], ['lCustData', 'iptr'], ['lpfnHook', 'ptr'], ['lpTemplateName', 'ptr'],
    ['pvReserved', 'ptr'], ['dwReserved', 'u32'], ['FlagsEx', 'u32']]);

const HEAD = /** @type {const} */ ([['lStructSize', 'u32'], ['hwndOwner', 'handle']]);
const DEVICE = /** @type {const} */ ([['hDevMode', 'ptr'], ['hDevNames', 'ptr']]);
const CHOOSECOLOR = struct([...HEAD, ['hInstance', 'ptr'], ['rgbResult', 'u32'],
    ['lpCustColors', 'ptr'], ['Flags', 'u32'], ['lCustData', 'iptr'], ['lpfnHook', 'ptr'],
    ['lpTemplateName', 'ptr']]);
const CHOOSEFONT = struct([...HEAD, ['hDC', 'handle'], ['lpLogFont', 'ptr'],
    ['iPointSize', 'i32'], ['Flags', 'u32'], ['rgbColors', 'u32'], ['lCustData', 'iptr'],
    ['lpfnHook', 'ptr'], ['lpTemplateName', 'ptr'], ['hInstance', 'ptr'], ['lpszStyle', 'ptr'],
    ['nFontType', 'u16'], [null, 'u16'], ['nSizeMin', 'i32'], ['nSizeMax', 'i32']]);
const PRINTDLG = /** @type {const} */ ([...HEAD, ...DEVICE, ['hDC', 'handle'], ['Flags', 'u32'],
    ['nFromPage', 'u16'], ['nToPage', 'u16'], ['nMinPage', 'u16'], ['nMaxPage', 'u16'],
    ['nCopies', 'u16'], ['hInstance', 'ptr'], ['lCustData', 'iptr'], ['lpfnPrintHook', 'ptr'],
    ['lpfnSetupHook', 'ptr'], ['lpPrintTemplateName', 'ptr'], ['lpSetupTemplateName', 'ptr'],
    ['hPrintTemplate', 'ptr'], ['hSetupTemplate', 'ptr']]);
/** commdlg.h packs its structures to a byte in a 32-bit program, which only this one shows. */
const PRINTDLG_LAYOUTS = Object.freeze({ 4: struct(PRINTDLG, { pack: 1 }), 8: struct(PRINTDLG) });
const PRINTDLGEX = struct([...HEAD, ...DEVICE, ['hDC', 'handle'], ['Flags', 'u32'],
    ['Flags2', 'u32'], ['ExclusionFlags', 'u32'], ['nPageRanges', 'u32'],
    ['nMaxPageRanges', 'u32'], ['lpPageRanges', 'ptr'], ['nMinPage', 'u32'], ['nMaxPage', 'u32'],
    ['nCopies', 'u32'], ['hInstance', 'ptr'], ['lpPrintTemplateName', 'ptr'],
    ['lpCallback', 'ptr'], ['nPropertyPages', 'u32'], ['lphPropertyPages', 'ptr'],
    ['nStartPage', 'u32'], ['dwResultAction', 'u32']]);
const PAGESETUPDLG = struct([...HEAD, ...DEVICE, ['Flags', 'u32'], ['ptPaperSize', POINT],
    ['rtMinMargin', RECT], ['rtMargin', RECT], ['hInstance', 'ptr'], ['lCustData', 'iptr'],
    ['lpfnPageSetupHook', 'ptr'], ['lpfnPagePaintHook', 'ptr'],
    ['lpPageSetupTemplateName', 'ptr'], ['hPageSetupTemplate', 'ptr']]);
const FINDREPLACE = struct([...HEAD, ['hInstance', 'ptr'], ['Flags', 'u32'],
    ['lpstrFindWhat', 'ptr'], ['lpstrReplaceWith', 'ptr'], ['wFindWhatLen', 'u16'],
    ['wReplaceWithLen', 'u16'], ['lCustData', 'iptr'], ['lpfnHook', 'ptr'],
    ['lpTemplateName', 'ptr']]);

/**
 * The other dialogs' structures at a process's width, the same in either spelling: their
 * strings are pointers.
 *
 * @param {4 | 8} width
 */
export const dialogLayouts = width=>({ CHOOSECOLOR: CHOOSECOLOR.at(width),
    CHOOSEFONT: CHOOSEFONT.at(width), PRINTDLG: PRINTDLG_LAYOUTS[width].at(width),
    PRINTDLGEX: PRINTDLGEX.at(width), PAGESETUPDLG: PAGESETUPDLG.at(width),
    FINDREPLACE: FINDREPLACE.at(width) });
