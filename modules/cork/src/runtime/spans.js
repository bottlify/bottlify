/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A running region's blocks as `[start, end)` spans in address order, kept as one
 * flat array of pairs rather than an array of two-element arrays: a record lives as
 * long as its region, and Doom 3's second executor held 305 726 such small arrays
 * (17.8 MB) for 4 094 regions.
 *
 * @typedef {Uint32Array} Spans
 */

/** @param {Iterable<[number, number]>} pairs @returns {Spans} */
export function flatSpans(pairs){
    const list = [...pairs];
    const spans = new Uint32Array(list.length * 2);
    list.forEach(([start, end], at)=>{
        spans[2 * at] = start;
        spans[2 * at + 1] = end;
    });
    return spans;
}

// End is exclusive. A block starting above zero can end at 4 GiB,
// which is zero in the array. [0, 0) remains the empty cut at zero.
/** @param {Spans} spans @param {number} at */
const endAt = (spans, at)=>spans[at + 1] || (spans[at] ? 2 ** 32 : 0);

/** How many blocks. @param {Spans} spans */
export const spanCount = spans=>spans.length >> 1;

/** @param {Spans} spans @returns {Generator<[number, number]>} */
export function* spanPairs(spans){
    for (let at = 0; at < spans.length; at += 2)
    {
        yield [spans[at], endAt(spans, at)];
    }
}

/**
 * Whether an address lies in a block of the spans; with `start`, whether it is a
 * block's start. In address order, so a binary search.
 *
 * @param {Spans} spans @param {number} address @param {boolean} [start]
 */
export function spansHold(spans, address, start = false){
    let lo = 0;
    let hi = spans.length >> 1;
    while (lo < hi)
    {
        const mid = (lo + hi) >> 1;
        if (endAt(spans, 2 * mid) <= address)
        {
            lo = mid + 1;
        }
        else
        {
            hi = mid;
        }
    }
    if (lo >= spans.length >> 1 || spans[2 * lo] > address)
    {
        return false;
    }
    return !start || spans[2 * lo] === address;
}
