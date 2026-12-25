/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { packRegion, unpackRegion } from '../runtime/cache.js';

/** A region's translation as words that begin at 0 (`record-words.js`), of its lists.
 * @param {Partial<import('../runtime/cache.js').CachedRegion>} lists */
export const builtWords = lists=>/** @type {import('../runtime/cache.js').StoredRegion} */ (
    unpackRegion(packRegion({ module: new Uint8Array(0), labels: [], cut: [], entryTop: 0,
        instructions: 0, ...lists }))).words;
