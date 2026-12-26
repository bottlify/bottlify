/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Values found by words: what a draw's state came to before, asked for at every draw.
 */

import { fnv1aKey } from '../../../../system/hash.js';

/** How many a table meets before those it has not been asked for since are let go of. */
const LIMIT = 1024;

/** @param {Int32Array} stored @param {Int32Array} words @param {number} count */
const sameWords = (stored, words, count)=>{
    if (stored.length !== count)
    {
        return false;
    }
    for (let index = 0; index < count; index++)
    {
        if (stored[index] !== words[index])
        {
            return false;
        }
    }
    return true;
};

/** @template V @typedef {{ words: Int32Array, value: V, next: Entry<V> | null }} Entry */

/**
 * The entry of some words in a chain of one hash.
 *
 * @template V
 * @param {Entry<V> | undefined} chain @param {Int32Array} words @param {number} count
 */
const entryIn = (chain, words, count)=>{
    for (let entry = chain ?? null; entry !== null; entry = entry.next)
    {
        if (sameWords(entry.words, words, count))
        {
            return entry;
        }
    }
    return null;
};

/**
 * A table from words to values: a hit is compared in full and makes nothing. In two halves: what
 * is asked for goes to the newer, and where that is full, a value not met before has the older let
 * go of. None in use goes: turned by an old one asked for, it lost some of a large frame each time.
 *
 * @template V
 * @param {(words: Int32Array, count: number) => V} make  what words come to, again where let go of
 * @returns {((words: Int32Array, count: number) => V) & { held: () => number }}  `held`: in both
 */
export function createWordTable(make){
    /** @type {Map<number, Entry<V>>} */
    let newer = new Map();
    /** @type {Map<number, Entry<V>>} */
    let older = new Map();
    let size = 0;
    let olderSize = 0;
    /** The older half goes, the newer becomes it. */
    const turn = ()=>{
        const emptied = older;
        older = newer;
        olderSize = size;
        newer = emptied;
        newer.clear();
        size = 0;
    };
    /** @param {number} hash @param {Int32Array} words @param {V} value */
    const keep = (hash, words, value)=>{
        newer.set(hash, { words, value, next: newer.get(hash) ?? null });
        size++;
        return value;
    };
    /** @param {Int32Array} words @param {number} count */
    const find = (words, count)=>{
        const hash = fnv1aKey(words, count);
        const found = entryIn(newer.get(hash), words, count);
        if (found !== null)
        {
            return found.value;
        }
        // An entry of its own in the newer half: the older's chain stays whole for the others.
        const before = entryIn(older.get(hash), words, count);
        if (before !== null)
        {
            return keep(hash, before.words, before.value);
        }
        size >= LIMIT && turn();
        return keep(hash, words.slice(0, count), make(words, count));
    };
    return Object.assign(find, { held: ()=>size + olderSize });
}
