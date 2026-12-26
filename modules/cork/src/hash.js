/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The hash cork names code and keys by, written once: FNV-1a, 32 bits, and a
 * second lane beside it for a 64-bit key - FNV-1a from its own basis over
 * each byte mixed with its position's low byte, so two inputs one lane takes
 * for one are unlikely to meet in the other as well.
 *
 * The steps rather than whole functions: what is hashed is read through a
 * callback, a byte at a time, from several spans, masked or tagged
 * (`region.js` `hashOfPlan`, `helpers.js` `fingerprint`), and a step each lane
 * lets every such loop keep its shape and make nothing. The answers are kept
 * (record keys in the translation store, the CRT dictionary's fingerprints),
 * so `hash.test.js` holds them to the vectors and to the code they replaced.
 */

/** FNV-1a's offset basis, 32 bits: the hash of nothing. */
export const FNV_OFFSET = 0x811c9dc5;
/** FNV-1a's prime, 32 bits. */
export const FNV_PRIME = 0x01000193;
/** The position lane's basis. */
export const POSITION_OFFSET = 0x050c5d1f;

/**
 * One unit into FNV-1a. Signed: a caller that shows or keeps the hash takes
 * `>>> 0` of it once, at the end.
 *
 * @param {number} hash @param {number} unit
 * @returns {number}
 */
export const fnv1aStep = (hash, unit)=>Math.imul(hash ^ unit, FNV_PRIME);

/**
 * One byte into the position lane, `at` its place in what is hashed.
 *
 * @param {number} hash @param {number} byte @param {number} at
 * @returns {number}
 */
export const positionStep = (hash, byte, at)=>Math.imul(hash ^ byte ^ at & 0xff, FNV_PRIME);

/**
 * FNV-1a over a string's UTF-16 units.
 *
 * @param {string} text
 * @param {number} [hash]  the hash this continues from
 * @returns {number} unsigned
 */
export function fnv1aString(text, hash = FNV_OFFSET){
    let h = hash;
    for (let at = 0; at < text.length; at++)
    {
        h = Math.imul(h ^ text.charCodeAt(at), FNV_PRIME);
    }
    return h >>> 0;
}

const DIGITS = Uint8Array.from('0123456789abcdef', digit=>digit.charCodeAt(0));

/** Two words as sixteen digits, one string made: put together of `toString` and `padStart` it was
 * five times that, of every region. @param {number} high @param {number} low */
export const hexOf = (high, low)=>String.fromCharCode(
    DIGITS[high >>> 28], DIGITS[high >>> 24 & 15], DIGITS[high >>> 20 & 15],
    DIGITS[high >>> 16 & 15], DIGITS[high >>> 12 & 15], DIGITS[high >>> 8 & 15],
    DIGITS[high >>> 4 & 15], DIGITS[high & 15],
    DIGITS[low >>> 28], DIGITS[low >>> 24 & 15], DIGITS[low >>> 20 & 15],
    DIGITS[low >>> 16 & 15], DIGITS[low >>> 12 & 15], DIGITS[low >>> 8 & 15],
    DIGITS[low >>> 4 & 15], DIGITS[low & 15]);

/** Eight digits of a text as a word, 0 for none there, `hexOf` read back. @param {string} digits
 * @param {number} from @param {number} [to] */
export function hexWord(digits, from, to = from + 8){
    let word = 0;
    for (let i = from; i < to && i < digits.length; i++)
    {
        const code = digits.charCodeAt(i) | 0x20;
        word = word << 4 | (code > 0x39 ? code - 0x57 : code - 0x30);
    }
    return word;
}

/** A text in sixteen digits, both lanes over its characters. @param {string} text */
export function digestOfText(text){
    let low = FNV_OFFSET;
    let high = POSITION_OFFSET;
    for (let i = 0; i < text.length; i++)
    {
        const unit = text.charCodeAt(i) & 0xff;
        low = fnv1aStep(low, unit);
        high = positionStep(high, unit, i);
    }
    return hexOf(high, low);
}
