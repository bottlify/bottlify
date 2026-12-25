/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a read's bytes go, part by part: a view of where they lie and where
 * in the range it goes, valid only inside the call and never written to. A
 * synchronous device may fill the destination itself: every view returned by
 * `into` ends with `adopted`, length zero if the device declined it.
 *
 * @typedef {((bytes: Uint8Array, at: number) => void) & {
 *     into?: (at: number, length: number) => Uint8Array | null,
 *     adopted?: (at: number, length: number) => void }} Put
 */

/**
 * `put` for a part of a range that begins `by` into it.
 *
 * @param {Put} put @param {number} by
 * @returns {Put}
 */
export const putAt = (put, by)=>(by === 0 ? put : shifted(put, by));

/**
 * Apart from `putAt`: most parts are a whole range, and what a function holds for one it
 * makes is made at each of its calls.
 *
 * @param {Put} put @param {number} by @returns {Put}
 */
function shifted(put, by){
    /** @type {Put} */
    const part = (bytes, at)=>put(bytes, by + at);
    if (put.into && put.adopted)
    {
        part.into = (at, length)=>put.into?.(by + at, length) ?? null;
        part.adopted = (at, length)=>put.adopted?.(by + at, length);
    }
    return part;
}
