/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * region-words - the parts of a region's words that its stored summary (`summary.js`) and a
 * running region's facts (`region-facts.js`) both begin with, laid out once: a header says
 * how many of each, and the parts follow it in this order, so one is copied from the other.
 */

import { laneText, mixBytes, mixLanes, mixWord, startLanes } from '../region.js';

/** The header's first places. BLOCKS: a start and an end each, in address order; PAGES: a
 * number and what it is to the region (`OWN`...); then what the hash is taken over besides
 * the blocks: NAMED callees, TABLES, an address of two words and a length, and HELPERS, an
 * address and a length. */
export const BLOCKS = 0, PAGES = 1, NAMED = 2, TABLES = 3, HELPERS = 4;
export const SHARED = 5;
/** The words one of a shared part takes. */
export const WIDTHS = Object.freeze([2, 1, 1, 3, 2]);

/** What a page is to a region: its code or a table of it lies there; forming read it; forming
 * was told it may form code on it. */
export const OWN = 1, READ = 2, FORMABLE = 4;
export const PAGE_BITS = 3;

/** A block's end, exclusive, given where its start lies. One starting above zero can end at
 * 4 GiB, which is zero in a word; [0, 0) remains the empty cut at zero.
 * @param {Uint32Array} words @param {number} at */
export const endAt = (words, at)=>words[at + 1] || (words[at] ? 2 ** 32 : 0);

/** Where a shared part begins; SHARED: past the last. @param {Uint32Array} words
 * @param {number} at  the header's place @param {number} first  the first part's
 * @param {number} part */
export function partAt(words, at, first, part){
    for (let before = 0; before < part; before++)
    {
        first += words[at + before] * WIDTHS[before];
    }
    return first;
}

/** `count` items of `width` words from `at`, each made something of.
 * @template T @param {Uint32Array} words @param {number} at @param {number} count
 * @param {number} width @param {(words: Uint32Array, at: number) => T} make @returns {T[]} */
export function listOf(words, at, count, width, make){
    const list = new Array(count);
    for (let i = 0; i < count; i++)
    {
        list[i] = make(words, at + i * width);
    }
    return list;
}

/** @param {Uint32Array} words @param {number} at @returns {number} */
export const one = (words, at)=>words[at];
/** @param {Uint32Array} words @param {number} at @returns {[number, number]} */
const span = (words, at)=>[words[at], endAt(words, at)];
/** An address of two words and a length.
 * @param {Uint32Array} words @param {number} at @returns {[number, number]} */
export const tableAt = (words, at)=>[words[at] + (words[at + 1] | 0) * 2 ** 32, words[at + 2]];

/**
 * Whether an address lies in one of the blocks: a binary search, as they are in address order.
 * @param {Uint32Array} words @param {number} first  where they begin @param {number} blocks
 * @param {number} address
 */
export function holdsIn(words, first, blocks, address){
    let low = 0, high = blocks;
    while (low < high)
    {
        const middle = low + high >> 1;
        if (endAt(words, first + 2 * middle) <= address)
        {
            low = middle + 1;
        }
        else
        {
            high = middle;
        }
    }
    return low < blocks && words[first + 2 * low] <= address;
}

/** The blocks as `[start, end)`. @param {Uint32Array} words @param {number} at
 * @param {number} first */
export const spansOf = (words, at, first)=>listOf(words, first, words[at + BLOCKS], 2, span);

/** The pages that are `bit` to the region, in their order. @param {Uint32Array} words
 * @param {number} at @param {number} first @param {number} bit @returns {number[]} */
export function pagesBy(words, at, first, bit){
    const pages = [];
    const from = partAt(words, at, first, PAGES);
    for (let i = from; i < from + words[at + PAGES]; i++)
    {
        if ((words[i] & bit) !== 0)
        {
            pages.push(words[i] >>> PAGE_BITS);
        }
    }
    return pages;
}

/**
 * The hash of the bytes a region was formed of, as they are now, taken over its words as they
 * lie: what `hashRegion` answers of its blocks. A store's hit and a lap of the code journal ask
 * it of every region, and lists made for it were a sixteenth of a hit's garbage.
 *
 * @param {(address: number) => number} read @param {Uint32Array} words @param {number} at
 * @param {number} first @returns {string}
 */
export function hashOfWords(read, words, at, first){
    startLanes();
    let place = first;
    for (let i = 0; i < words[at + BLOCKS]; i++, place += WIDTHS[BLOCKS])
    {
        mixBytes(read, words[place], endAt(words, place));
    }
    place += words[at + PAGES] * WIDTHS[PAGES];
    for (let i = 0; i < words[at + NAMED]; i++, place += WIDTHS[NAMED])
    {
        mixWord(words[place]);
    }
    for (let i = 0; i < words[at + TABLES]; i++, place += WIDTHS[TABLES])
    {
        const start = words[place] + (words[place + 1] | 0) * 2 ** 32;
        mixBytes(read, start, start + words[place + 2]);
    }
    for (let i = 0; i < words[at + HELPERS]; i++, place += WIDTHS[HELPERS])
    {
        // Tagged, as `hashRegion` tags the bytes formed in as a leaf callee.
        mixLanes(0x48);
        mixBytes(read, words[place], words[place] + words[place + 1]);
    }
    return laneText(2) + laneText(0);
}

/** Each piece of the region's code, `[start, end)`: its blocks, and the runtime helpers and
 * stubs formed in. @param {Uint32Array} words @param {number} at @param {number} first
 * @param {(start: number, end: number) => void} each */
export function eachPiece(words, at, first, each){
    for (let i = 0; i < words[at + BLOCKS]; i++)
    {
        each(words[first + 2 * i], endAt(words, first + 2 * i));
    }
    const helpers = partAt(words, at, first, HELPERS);
    for (let i = 0; i < words[at + HELPERS]; i++)
    {
        const start = words[helpers + 2 * i];
        each(start, start + words[helpers + 2 * i + 1]);
    }
}

/** Whether a byte of `[from, to)` is one the hash is taken over (`hashOfWords`).
 * @param {Uint32Array} words @param {number} at @param {number} first
 * @param {number} from @param {number} to */
export function hashedIn(words, at, first, from, to){
    for (let i = 0; i < words[at + BLOCKS]; i++)
    {
        if (words[first + 2 * i] < to && endAt(words, first + 2 * i) > from)
        {
            return true;
        }
    }
    const tables = partAt(words, at, first, TABLES);
    for (let i = 0; i < words[at + TABLES]; i++)
    {
        const start = words[tables + 3 * i] + (words[tables + 3 * i + 1] | 0) * 2 ** 32;
        if (start < to && start + words[tables + 3 * i + 2] > from)
        {
            return true;
        }
    }
    const helpers = partAt(words, at, first, HELPERS);
    for (let i = 0; i < words[at + HELPERS]; i++)
    {
        const start = words[helpers + 2 * i];
        if (start < to && start + words[helpers + 2 * i + 1] > from)
        {
            return true;
        }
    }
    return false;
}
