/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * STRRET, by which a shell folder names an item: a string of the task allocator's, an offset
 * into the item, or the text in place. The union holds a pointer, so a 64-bit program has it at 8.
 */

import { struct, union } from '../../../system/layout.js';

export const STRRET_WSTR = 0;
export const STRRET_OFFSET = 1;
export const STRRET_CSTR = 2;
/** The bytes there are for the text in place, its terminator with it. */
export const STRRET_CAPACITY = 260;

export const STRRET = struct([['uType', 'u32'], [null, union([['pOleStr', 'ptr'],
    ['uOffset', 'u32'], ['cStr', 'u8', STRRET_CAPACITY]])]]);
