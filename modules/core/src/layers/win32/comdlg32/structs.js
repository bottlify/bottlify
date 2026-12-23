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
