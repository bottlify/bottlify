/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** STRRET as shtypes.h declares it: the kind, then the text's pointer, its offset or itself. */

import { struct, union } from '../../../system/layout.js';

export const STRRET_CAPACITY = 260;
export const STRRET = struct([['uType', 'u32'], [null, union([['pOleStr', 'ptr'],
    ['uOffset', 'u32'], ['cStr', 'u8', STRRET_CAPACITY]])]]);
