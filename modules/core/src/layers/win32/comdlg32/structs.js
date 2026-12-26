/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct } from '../../../system/layout.js';

/** The common dialogs' structures (commdlg.h), each laid out at the process's width. */

/** OPENFILENAMEA and W: their strings are pointers. Before Windows 2000 it ended at pvReserved. */
export const OPENFILENAME = struct([['lStructSize', 'u32'], ['hwndOwner', 'handle'],
    ['hInstance', 'ptr'], ['lpstrFilter', 'ptr'], ['lpstrCustomFilter', 'ptr'],
    ['nMaxCustFilter', 'u32'], ['nFilterIndex', 'u32'], ['lpstrFile', 'ptr'], ['nMaxFile', 'u32'],
    ['lpstrFileTitle', 'ptr'], ['nMaxFileTitle', 'u32'], ['lpstrInitialDir', 'ptr'],
    ['lpstrTitle', 'ptr'], ['Flags', 'u32'], ['nFileOffset', 'u16'], ['nFileExtension', 'u16'],
    ['lpstrDefExt', 'ptr'], ['lCustData', 'iptr'], ['lpfnHook', 'ptr'], ['lpTemplateName', 'ptr'],
    ['pvReserved', 'ptr'], ['dwReserved', 'u32'], ['FlagsEx', 'u32']]);

/** The other dialogs': one layout for either spelling, their strings being pointers. */
export const CHOOSECOLOR = struct([['lStructSize', 'u32'], ['hwndOwner', 'handle'],
    ['hInstance', 'ptr'], ['rgbResult', 'u32'], ['lpCustColors', 'ptr'], ['Flags', 'u32'],
    ['lCustData', 'iptr'], ['lpfnHook', 'ptr'], ['lpTemplateName', 'ptr']]);

export const CHOOSEFONT = struct([['lStructSize', 'u32'], ['hwndOwner', 'handle'],
    ['hDC', 'handle'], ['lpLogFont', 'ptr'], ['iPointSize', 'i32'], ['Flags', 'u32'],
    ['rgbColors', 'u32'], ['lCustData', 'iptr'], ['lpfnHook', 'ptr'], ['lpTemplateName', 'ptr'],
    ['hInstance', 'ptr'], ['lpszStyle', 'ptr'], ['nFontType', 'u16'], [null, 'u16'],
    ['nSizeMin', 'i32'], ['nSizeMax', 'i32']]);

export const FINDREPLACE = struct([['lStructSize', 'u32'], ['hwndOwner', 'handle'],
    ['hInstance', 'ptr'], ['Flags', 'u32'], ['lpstrFindWhat', 'ptr'], ['lpstrReplaceWith', 'ptr'],
    ['wFindWhatLen', 'u16'], ['wReplaceWithLen', 'u16'], ['lCustData', 'iptr'],
    ['lpfnHook', 'ptr'], ['lpTemplateName', 'ptr']]);

export const PAGESETUPDLG = struct([['lStructSize', 'u32'], ['hwndOwner', 'handle'],
    ['hDevMode', 'ptr'], ['hDevNames', 'ptr'], ['Flags', 'u32'], ['ptPaperSize', 'i32', 2],
    ['rtMinMargin', 'i32', 4], ['rtMargin', 'i32', 4], ['hInstance', 'ptr'], ['lCustData', 'iptr'],
    ['lpfnPageSetupHook', 'ptr'], ['lpfnPagePaintHook', 'ptr'], ['lpPageSetupTemplateName', 'ptr'],
    ['hPageSetupTemplate', 'ptr']]);

export const PRINTDLGEX = struct([['lStructSize', 'u32'], ['hwndOwner', 'handle'],
    ['hDevMode', 'ptr'], ['hDevNames', 'ptr'], ['hDC', 'handle'], ['Flags', 'u32'],
    ['Flags2', 'u32'], ['ExclusionFlags', 'u32'], ['nPageRanges', 'u32'],
    ['nMaxPageRanges', 'u32'], ['lpPageRanges', 'ptr'], ['nMinPage', 'u32'], ['nMaxPage', 'u32'],
    ['nCopies', 'u32'], ['hInstance', 'ptr'], ['lpPrintTemplateName', 'ptr'],
    ['lpCallback', 'ptr'], ['nPropertyPages', 'u32'], ['lphPropertyPages', 'ptr'],
    ['nStartPage', 'u32'], ['dwResultAction', 'u32']]);

const PRINTDLG_FIELDS = /** @type {const} */ ([['lStructSize', 'u32'], ['hwndOwner', 'handle'],
    ['hDevMode', 'ptr'], ['hDevNames', 'ptr'], ['hDC', 'handle'], ['Flags', 'u32'],
    ['nFromPage', 'u16'], ['nToPage', 'u16'], ['nMinPage', 'u16'], ['nMaxPage', 'u16'],
    ['nCopies', 'u16'], ['hInstance', 'ptr'], ['lCustData', 'iptr'], ['lpfnPrintHook', 'ptr'],
    ['lpfnSetupHook', 'ptr'], ['lpPrintTemplateName', 'ptr'], ['lpSetupTemplateName', 'ptr'],
    ['hPrintTemplate', 'ptr'], ['hSetupTemplate', 'ptr']]);
const PRINTDLG32 = struct(PRINTDLG_FIELDS, { pack: 1 });
const PRINTDLG64 = struct(PRINTDLG_FIELDS);
/** PRINTDLG: commdlg.h packs its structures at 32 bits alone, and this one shows it.
 * @param {number} pointerSize */
export const printDlgAt = pointerSize=>
    (pointerSize === 8 ? PRINTDLG64 : PRINTDLG32).at(pointerSize);
