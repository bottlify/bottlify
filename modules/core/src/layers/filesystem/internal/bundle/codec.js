/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What a block was written with. A reader must handle all three. */
export const Codec = {
    STORED: 0,
    DEFLATE_RAW: 1,
    ZSTD: 2,
};
