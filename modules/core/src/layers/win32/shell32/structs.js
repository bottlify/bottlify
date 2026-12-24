/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The records shellapi.h's calls are given by address, at either pointer width. */

import { struct } from '../../../system/layout.js';

/** Its strings are pointers, so one layout is both spellings'. */
export const SHELLEXECUTEINFO = struct([['cbSize', 'u32'], ['fMask', 'u32'], ['hwnd', 'handle'],
    ['lpVerb', 'ptr'], ['lpFile', 'ptr'], ['lpParameters', 'ptr'], ['lpDirectory', 'ptr'],
    ['nShow', 'i32'], ['hInstApp', 'handle'], ['lpIDList', 'ptr'], ['lpClass', 'ptr'],
    ['hkeyClass', 'handle'], ['dwHotKey', 'u32'], ['hIcon', 'handle'], ['hProcess', 'handle']]);

/** @type {readonly import('../../../system/layout.js').Declared[]} */
const FILE_OPERATION = [['hwnd', 'handle'], ['wFunc', 'u32'], ['pFrom', 'ptr'], ['pTo', 'ptr'],
    ['fFlags', 'u16'], ['fAnyOperationsAborted', 'i32'], ['hNameMappings', 'ptr'],
    ['lpszProgressTitle', 'ptr']];
const PACKED = struct(FILE_OPERATION, { pack: 1 }).at(4);
const NATURAL = struct(FILE_OPERATION).at(8);

/** SHFILEOPSTRUCT: shellapi.h packs it to one byte on Win32 alone. @param {4 | 8} width */
export const fileOperationAt = width=>(width === 8 ? NATURAL : PACKED);

/** What names an icon; its tip and texts are not read. */
export const NOTIFYICONDATA = struct([['cbSize', 'u32'], ['hWnd', 'handle'], ['uID', 'u32']]);

export const APPBARDATA = struct([['cbSize', 'u32'], ['hWnd', 'handle'],
    ['uCallbackMessage', 'u32'], ['uEdge', 'u32'], ['rc', 'i32', 4], ['lParam', 'handle']]);
