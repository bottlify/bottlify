/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { StoredBlocks, WORDS, putBlock } from './stored-blocks.js';

/** The blocks of `map`, owner by block, both as `keyOf` packs them. @param {Map<number, number>} map */
export function blocksOf(map){
    const words = new Uint32Array(map.size * WORDS);
    let at = 0;
    for (const [block, owner] of map)
    {
        putBlock(words, at++, block, owner);
    }
    return new StoredBlocks(words).sortedCopy();
}
