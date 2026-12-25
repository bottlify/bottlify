/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The store's map of blocks to the regions holding them, as its record keeps
 * it: twelve bytes a block (its address, its region's entry, and both tops in
 * the third word), sorted by block, and read by binary search. Every process of
 * a run reads it as its runtime starts; held as a Map of `keyOf` numbers it
 * cost some 55 bytes a block (the keys past a small integer are heap numbers),
 * 66 MB in 3DMark06's engine thread for 1.2 million blocks, once more in every
 * process.
 */

import { keyOf } from './entries.js';

/** The words of a block's entry: its address, its region's entry, the tops. */
const WORDS = 3;

/** @param {Uint32Array} words @param {number} at  the entry's index */
const blockAt = (words, at)=>keyOf(words[at * WORDS], words[at * WORDS + 2] >>> 4);

/** Whether the block at `a` is not past the one at `b`. By words: `keyOf` of an address is past a
 * small integer, a number on the heap wherever it is handed on.
 * @param {Uint32Array} words @param {number} a @param {number} b */
const notPast = (words, a, b)=>words[a * WORDS] < words[b * WORDS]
    || words[a * WORDS] === words[b * WORDS]
        && words[a * WORDS + 2] >>> 4 <= words[b * WORDS + 2] >>> 4;

/**
 * The indices of `size` blocks in the blocks' order, those of one block as they lie: runs merged,
 * twice as long each time, between two arrays. `sort` with a comparator copied them all into
 * objects first.
 *
 * @param {Uint32Array} words @param {number} size
 */
function sortedOrder(words, size){
    let order = new Uint32Array(size), other = new Uint32Array(size);
    for (let at = 0; at < size; at++)
    {
        order[at] = at;
    }
    for (let run = 1; run < size; run *= 2)
    {
        for (let from = 0; from < size; from += 2 * run)
        {
            const middle = Math.min(from + run, size), end = Math.min(from + 2 * run, size);
            for (let to = from, left = from, right = middle; to < end; to++)
            {
                other[to] = right === end
                    || left < middle && notPast(words, order[left], order[right])
                    ? order[left++] : order[right++];
            }
        }
        const merged = other;
        other = order;
        order = merged;
    }
    return order;
}

export class StoredBlocks {
    /**
     * @param {Uint32Array} words  `WORDS` a block, sorted by `keyOf` of the block
     */
    constructor(words){
        this.words = words;
        this.size = words.length / WORDS;
    }

    /** The bytes of a block in the record. */
    static BYTES = WORDS * 4;

    /** None. */
    static empty(){
        return new StoredBlocks(new Uint32Array(0));
    }

    /**
     * The map as the store's record holds it. A record put before the map was
     * kept sorted is sorted here once; a record of a length no map has is none.
     *
     * @param {Uint8Array} bytes @param {boolean} [owned] the caller gives up these bytes
     */
    static fromBytes(bytes, owned = false){
        if (bytes.length % (WORDS * 4) !== 0)
        {
            return StoredBlocks.empty();
        }
        const take = owned && bytes.byteOffset % 4 === 0;
        const words = take ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
            : new Uint32Array(bytes.length / 4);
        if (!take)
        {
            // The table outlives the read. Keep its one aligned representation.
            new Uint8Array(words.buffer).set(bytes);
        }
        const blocks = new StoredBlocks(words);
        return blocks.sorted() ? blocks : blocks.sortedCopy();
    }

    /** A block put after the rows of others, in any order: the last of a block's stands.
     * @param {import('./record-words.js').WordPage} rows @param {number} eip
     * @param {number} top @param {number} owner  its region's entry @param {number} ownerTop */
    static putRow(rows, eip, top, owner, ownerTop){
        rows.put(eip);
        rows.put(owner);
        rows.put(top << 4 | ownerTop);
    }

    /** Whether each block is past the one before it. */
    sorted(){
        for (let at = 1; at < this.size; at++)
        {
            if (blockAt(this.words, at - 1) >= blockAt(this.words, at))
            {
                return false;
            }
        }
        return true;
    }

    /** The same blocks sorted, the last of a block kept where it came twice. */
    sortedCopy(){
        const from = this.words;
        const order = sortedOrder(from, this.size);
        const words = new Uint32Array(from.length);
        let kept = 0;
        for (let index = 0; index < order.length; index++)
        {
            const at = order[index];
            if (index + 1 < order.length && blockAt(from, order[index + 1]) === blockAt(from, at))
            {
                continue;
            }
            // Word by word: a view of each row was most of what this made.
            for (let word = 0; word < WORDS; word++)
            {
                words[kept * WORDS + word] = from[at * WORDS + word];
            }
            kept++;
        }
        // Cut to what was kept only when a block came twice: a map's own blocks
        // never do, and a record's repeats are rare.
        return new StoredBlocks(kept === this.size ? words : words.slice(0, kept * WORDS));
    }

    /**
     * The region holding a block, as `keyOf` packs its entry, or undefined.
     *
     * @param {number} block  as `keyOf` packs it
     */
    get(block){
        let low = 0;
        let high = this.size - 1;
        while (low <= high)
        {
            const middle = (low + high) >>> 1;
            const here = blockAt(this.words, middle);
            if (here === block)
            {
                return keyOf(this.words[middle * WORDS + 1], this.words[middle * WORDS + 2] & 15);
            }
            if (here < block)
            {
                low = middle + 1;
            }
            else
            {
                high = middle - 1;
            }
        }
        return undefined;
    }

    /** The record's bytes. */
    bytes(){
        return new Uint8Array(this.words.buffer, this.words.byteOffset, this.words.byteLength);
    }
}
