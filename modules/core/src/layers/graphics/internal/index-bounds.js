/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { visitRecordRanges } from '../../../system/byte-source.js';
import { wordsOf } from './buffer-words.js';

/**
 * The lowest and the highest vertex a list of indices names, for every API that sends only
 * the vertices a draw reads.
 *
 * @typedef {{ min: number, max: number }} Bounds  `min` is below zero until an index is read
 */

/**
 * The bytes from which a run is read by words. No shorter: V8 keeps a typed array of up to
 * 64 bytes on its heap, and asking such a one for its buffer moves it out.
 */
const BY_WORDS = 65;

/**
 * Widens `into` by `count` indices of `size` bytes from `from`. A long run is read a word at
 * a time, two 16-bit indices to one read: a byte at a time took five times as long.
 *
 * @param {Uint8Array} bytes @param {number} from @param {number} size  1, 2 or 4
 * @param {number} count @param {Bounds} into
 */
export function widenBounds(bytes, from, size, count, into){
    const end = from + count * size;
    const lead = -(bytes.byteOffset + from) & 3;
    if (size === 1 || count * size < BY_WORDS || lead % size !== 0)
    {
        byBytes(bytes, from, size, end, into);
        return;
    }
    const start = from + lead;
    const words = (end - start) >>> 2;
    byBytes(bytes, from, size, start, into);
    (size === 2 ? byPairs : byWords)(wordsOf(bytes.buffer), (bytes.byteOffset + start) >>> 2,
        words, into);
    byBytes(bytes, start + words * 4, size, end, into);
}

/** @param {Uint8Array} bytes @param {number} from @param {number} size @param {number} end @param {Bounds} into */
const byBytes = (bytes, from, size, end, into)=>{
    let { min, max } = into;
    for (let at = from; at < end; at += size)
    {
        const index = size === 4
            ? (bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16 | bytes[at + 3] << 24) >>> 0
            : size === 2 ? bytes[at] | bytes[at + 1] << 8 : bytes[at];
        min = min < 0 || index < min ? index : min;
        max = index > max ? index : max;
    }
    into.min = min;
    into.max = max;
};

/** Two 16-bit indices in each word. @param {Uint32Array} words @param {number} first @param {number} count @param {Bounds} into */
const byPairs = (words, first, count, into)=>{
    let low = into.min < 0 ? 0xffff : into.min;
    let high = into.max;
    for (let at = first, end = first + count; at < end; at++)
    {
        const pair = words[at];
        const one = pair & 0xffff;
        const other = pair >>> 16;
        low = Math.min(low, Math.min(one, other));
        high = Math.max(high, Math.max(one, other));
    }
    into.min = low;
    into.max = high;
};

/** A 32-bit index in each word. @param {Uint32Array} words @param {number} first @param {number} count @param {Bounds} into */
const byWords = (words, first, count, into)=>{
    let { min, max } = into;
    for (let at = first, end = first + count; at < end; at++)
    {
        const index = words[at];
        min = min < 0 || index < min ? index : min;
        max = index > max ? index : max;
    }
    into.min = min;
    into.max = max;
};

// Keep only the numbers between runs. The caller's draw or range can own guest memory.
const FOLD = { size: 0, min: -1, max: 0 };
/** @param {Uint8Array} part @param {number} at @param {number} length */
const widenByRun = (part, at, length)=>widenBounds(part, at, FOLD.size, length / FOLD.size,
    FOLD);

/**
 * `widenBounds` for indices in guest memory, read where they lie.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} address
 * @param {number} size @param {number} count @param {Bounds} into
 */
export function widenGuestBounds(guest, address, size, count, into){
    FOLD.size = size;
    FOLD.min = into.min;
    FOLD.max = into.max;
    visitRecordRanges(guest.foldRuns, address, count, size, widenByRun);
    into.min = FOLD.min;
    into.max = FOLD.max;
}
