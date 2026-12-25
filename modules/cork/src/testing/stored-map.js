/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** stored-map - the store's blocks made of a Map, for a test that says them as one. */

import { WordPage } from '../runtime/record-words.js';
import { StoredBlocks } from '../runtime/stored-blocks.js';

/** @param {Map<number, number>} map  owner by block, both as `keyOf` packs them */
export function storedMap(map){
    const rows = new WordPage();
    for (const [block, owner] of map)
    {
        StoredBlocks.putRow(rows, Math.floor(block / 16), block % 16, Math.floor(owner / 16),
            owner % 16);
    }
    return StoredBlocks.fromBytes(rows.bytes.slice(0, rows.next * 4), true);
}
