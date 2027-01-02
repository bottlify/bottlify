/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * wincrypt.h's DATA_BLOB, which every CRYPT_*_BLOB and CERT_*_BLOB is too: a count, then a
 * pointer on its own alignment, so at 8 in a 64-bit process.
 */

import { struct } from '../../../system/layout.js';

export const DATA_BLOB = struct([['cbData', 'u32'], ['pbData', 'ptr']]);
