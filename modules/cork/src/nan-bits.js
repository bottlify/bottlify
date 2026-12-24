/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * nan-bits - a NaN moved, widened and narrowed by its bits. A JavaScript number does not carry
 * them: an engine may put its own NaN in place of one read out of memory or handed to a
 * function (JavaScriptCore does until the code is hot), and the processor keeps the sign and
 * the payload. So whether a value is a NaN, and which, is asked of its words.
 */

/** @param {number} word a single's */
export const isSingleNaN = word=>(word & 0x7fffffff) > 0x7f800000;

/** @param {number} low @param {number} high a double's */
export const isDoubleNaN = (low, high)=>(high & 0x7ff00000) === 0x7ff00000
    && ((high & 0xfffff) !== 0 || low !== 0);

/** A single NaN as a double, quieted as every conversion of the processor's does.
 * @param {number} word @param {Uint32Array} into its low and high words */
export function widenNaN(word, into){
    into[0] = word << 29;
    into[1] = word & 0x80000000 | 0x7ff80000 | word >>> 3 & 0xfffff;
}

/** A double NaN as a single's word, quieted. @param {number} low @param {number} high */
export const narrowNaN = (low, high)=>
    (high & 0x80000000 | 0x7fc00000 | (high & 0x7ffff) << 3 | low >>> 29) >>> 0;
