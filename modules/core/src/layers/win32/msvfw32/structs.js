/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The records Video for Windows hands a codec and a program (vfw.h), at the
 * process's width: a codec DLL's DriverProc reads them as its own compiler
 * laid them out, so a 64-bit one finds each pointer whole at its alignment.
 */

import { struct } from '../../../system/layout.js';

/** ICOPEN: what DRV_OPEN is told; dwError an LRESULT, pointer-sized. */
export const ICOPEN = struct([['dwSize', 'u32'], ['fccType', 'u32'], ['fccHandler', 'u32'],
    ['dwVersion', 'u32'], ['dwFlags', 'u32'], ['dwError', 'handle'], ['pV1Reserved', 'ptr'],
    ['pV2Reserved', 'ptr'], ['dnDevNode', 'u32']]);

/** ICDECOMPRESS, ICM_DECOMPRESS's record. */
export const ICDECOMPRESS = struct([['dwFlags', 'u32'], ['lpbiInput', 'ptr'], ['lpInput', 'ptr'],
    ['lpbiOutput', 'ptr'], ['lpOutput', 'ptr'], ['ckid', 'u32']]);

/** ICDECOMPRESSEX: ICDECOMPRESS's pointers, then the destination and source rectangles. */
export const ICDECOMPRESSEX = struct([['dwFlags', 'u32'], ['lpbiSrc', 'ptr'], ['lpSrc', 'ptr'],
    ['lpbiDst', 'ptr'], ['lpDst', 'ptr'], ['xDst', 'i32'], ['yDst', 'i32'], ['dxDst', 'i32'],
    ['dyDst', 'i32'], ['xSrc', 'i32'], ['ySrc', 'i32'], ['dxSrc', 'i32'], ['dySrc', 'i32']]);

/** ICCOMPRESS, ICM_COMPRESS's record: its fields in ICCompress's argument order. */
export const ICCOMPRESS = struct([['dwFlags', 'u32'], ['lpbiOutput', 'ptr'], ['lpOutput', 'ptr'],
    ['lpbiInput', 'ptr'], ['lpInput', 'ptr'], ['lpckid', 'ptr'], ['lpdwFlags', 'ptr'],
    ['lFrameNum', 'i32'], ['dwFrameSize', 'u32'], ['dwQuality', 'u32'], ['lpbiPrev', 'ptr'],
    ['lpPrev', 'ptr']]);

/** COMPVARS, what ICCompressorChoose fills and the ICSeqCompressFrame calls keep their state in. */
export const COMPVARS = struct([['cbSize', 'i32'], ['dwFlags', 'u32'], ['hic', 'handle'],
    ['fccType', 'u32'], ['fccHandler', 'u32'], ['lpbiIn', 'ptr'], ['lpbiOut', 'ptr'],
    ['lpBitsOut', 'ptr'], ['lpBitsPrev', 'ptr'], ['lFrame', 'i32'], ['lKey', 'i32'],
    ['lDataRate', 'i32'], ['lQ', 'i32'], ['lKeyCount', 'i32'], ['lpState', 'ptr'],
    ['cbState', 'i32']]);
