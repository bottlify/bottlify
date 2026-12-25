/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** openmode.js - `ios_base::openmode`'s bits, and the C runtime's mode a file stream opens in. */

export const IN = 0x1;
export const OUT = 0x2;
export const ATE = 0x4;
export const APP = 0x8;
export const TRUNC = 0x10;
export const BINARY = 0x20;
export const NOCREATE = 0x40;
export const NOREPLACE = 0x80;

const FOPEN_MODES = new Map([
    [IN, 'r'], [OUT, 'w'], [OUT | TRUNC, 'w'], [OUT | APP, 'a'], [IN | OUT, 'r+'],
    [IN | OUT | TRUNC, 'w+'], [IN | OUT | APP, 'a+'],
]);

/** fopen's mode for an openmode; undefined where there is none. @param {number} mode */
export const fopenModeOf = mode=>{
    const text = FOPEN_MODES.get(mode & ~(ATE | BINARY));
    return text !== undefined && mode & BINARY ? `${text}b` : text;
};
