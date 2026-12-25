/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Values found by words: what a draw's state came to before, asked for at every draw.
 */

import { fnv1aKey } from '../../../../system/hash.js';

/** How many a table holds before it is emptied: a frame's states are some hundreds. */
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

/**
 * A table from words to values. Looked up by an FNV-1a hash of them, with nothing built for a
 * hit; a hit is compared in full, so a collision costs a comparison and never finds another's.
 * Full, it forgets everything: a value has to be one its words can make again.
 *
 * @template V
 * @param {(words: Int32Array, count: number) => V} make  the value of words not met before
 * @returns {((words: Int32Array, count: number) => V) & { held: () => number }}  `held`: how many
 */
export function createWordTable(make){
    /** @type {Map<number, { words: Int32Array, value: V }[]>} */
    const buckets = new Map();
    let size = 0;
    /** @param {Int32Array} words @param {number} count */
    const find = (words, count)=>{
        const hash = fnv1aKey(words, count);
        const bucket = buckets.get(hash);
        if (bucket !== undefined)
        {
            for (let index = 0; index < bucket.length; index++)
            {
                if (sameWords(bucket[index].words, words, count))
                {
                    return bucket[index].value;
                }
            }
        }
        if (size >= LIMIT)
        {
            buckets.clear();
            size = 0;
        }
        const entry = { words: words.slice(0, count), value: make(words, count) };
        const held = buckets.get(hash);
        if (held === undefined)
        {
            buckets.set(hash, [entry]);
        }
        else
        {
            held.push(entry);
        }
        size++;
        return entry.value;
    };
    return Object.assign(find, { held: ()=>size });
}
