/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The structures fdi.h and fci.h declare, laid out by `system/layout.js` at
 * the process's width: a notification's names, its pv and its file handle
 * are pointer-sized, the rest are fixed.
 */

import { struct } from '../../../system/layout.js';

/** ERF: what went wrong, the C runtime's errno, and whether anything did. */
export const ERF = struct([['erfOper', 'i32'], ['erfType', 'i32'], ['fError', 'i32']]).at(4);

/** CCAB: the cabinet to make, its names char[256] each. */
export const CCAB_LAYOUT = struct([['cb', 'u32'], ['cbFolderThresh', 'u32'],
    ['cbReserveCFHeader', 'u32'], ['cbReserveCFFolder', 'u32'], ['cbReserveCFData', 'u32'],
    ['iCab', 'i32'], ['iDisk', 'i32'], ['fFailOnIncompressible', 'i32'], ['setID', 'u16'],
    ['szDisk', 'u8', 256], ['szCab', 'u8', 256], ['szCabPath', 'u8', 256]]);

/** FDINOTIFICATION: what FDICopy tells its notify callback. */
export const FDINOTIFICATION = struct([['cb', 'i32'], ['psz1', 'ptr'], ['psz2', 'ptr'],
    ['psz3', 'ptr'], ['pv', 'ptr'], ['hf', 'handle'], ['date', 'u16'], ['time', 'u16'],
    ['attribs', 'u16'], ['setID', 'u16'], ['iCabinet', 'u16'], ['iFolder', 'u16'],
    ['fdie', 'u32']]);

/** FDICABINETINFO: a cabinet's head, as FDIIsCabinet answers it. */
export const FDICABINETINFO = struct([['cbCabinet', 'i32'], ['cFolders', 'u16'],
    ['cFiles', 'u16'], ['setID', 'u16'], ['iCabinet', 'u16'], ['fReserve', 'i32'],
    ['hasprev', 'i32'], ['hasnext', 'i32']]).at(4);
