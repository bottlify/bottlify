/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * word-colour - how a channel of few bits widens to eight, and a 16-bit format's word to a
 * D3DCOLOR by it: the one rule of an upload's tables and of a stretch in the program's memory.
 */

import { D3DFMT } from './constants.js';

/** @param {number} value five bits @returns {number} eight */
const five = value=>(value << 3) | (value >>> 2);
/** @param {number} value four bits @returns {number} eight */
export const four = value=>(value << 4) | value;
/** @param {number} value six bits @returns {number} eight */
const six = value=>(value << 2) | (value >>> 4);

/**
 * The 16-bit pixel formats that can be stretched as D3DCOLOR. The upload
 * tables and the direct guest conversion must widen channels identically.
 * @type {Readonly<Record<number, (word: number) => number>>}
 */
export const WORD_COLOUR = Object.freeze({
    [D3DFMT.R5G6B5]: word=>0xff000000 | five(word >>> 11) << 16
        | six((word >>> 5) & 0x3f) << 8 | five(word & 0x1f),
    [D3DFMT.X1R5G5B5]: word=>0xff000000 | five((word >>> 10) & 0x1f) << 16
        | five((word >>> 5) & 0x1f) << 8 | five(word & 0x1f),
    [D3DFMT.A1R5G5B5]: word=>((word & 0x8000) ? 0xff000000 : 0)
        | five((word >>> 10) & 0x1f) << 16 | five((word >>> 5) & 0x1f) << 8 | five(word & 0x1f),
    [D3DFMT.A4R4G4B4]: word=>four(word >>> 12) << 24 | four((word >>> 8) & 0xf) << 16
        | four((word >>> 4) & 0xf) << 8 | four(word & 0xf),
    [D3DFMT.X4R4G4B4]: word=>0xff000000 | four((word >>> 8) & 0xf) << 16
        | four((word >>> 4) & 0xf) << 8 | four(word & 0xf),
});
