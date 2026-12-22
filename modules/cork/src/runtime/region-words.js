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
export const pair = (words, at)=>[words[at], words[at + 1]];
/** @param {Uint32Array} words @param {number} at @returns {[number, number]} */
const span = (words, at)=>[words[at], endAt(words, at)];
/** An address of two words and a length.
 * @param {Uint32Array} words @param {number} at @returns {[number, number]} */
export const tableAt = (words, at)=>[words[at] + (words[at + 1] | 0) * 2 ** 32, words[at + 2]];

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

/** What the region's hash is taken over. @param {Uint32Array} words @param {number} at
 * @param {number} first @returns {import('../region.js').HashPlan} */
export const planOf = (words, at, first)=>({ spans: spansOf(words, at, first),
    named: listOf(words, partAt(words, at, first, NAMED), words[at + NAMED], 1, one),
    tables: listOf(words, partAt(words, at, first, TABLES), words[at + TABLES], 3, tableAt),
    helpers: listOf(words, partAt(words, at, first, HELPERS), words[at + HELPERS], 2, pair) });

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
