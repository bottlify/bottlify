/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Words other threads read, stored without a number made of any.
 *
 * `Atomics.store` takes its value as an object, and Chrome keeps only integers of 31 bits
 * without one (node 32): a clock's low word, stored at every turn, was garbage at every turn.
 */

/**
 * Copies `count` words of `from` into shared `words` from `at`, by plain stores, which never
 * tear. For between two ordered accesses of the writer: the load of `before`, a word it has
 * just stored to in order, keeps these behind that store, and its next ordered store or
 * exchange comes after them. `before` holds a small number, or its load makes one too.
 *
 * @param {Int32Array} words @param {number} before @param {number} at
 * @param {Int32Array} from @param {number} count
 */
export function storeBetween(words, before, at, from, count){
    Atomics.load(words, before);
    for (let i = 0; i < count; i++)
    {
        words[at + i] = from[i];
    }
}
