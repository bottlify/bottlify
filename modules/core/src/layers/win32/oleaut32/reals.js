/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A variant's float or double as bits and back. JavaScriptCore keeps no more of a NaN that became
 * a number than that it is one, so a value carries a NaN's sign and payload beside it (`nan`).
 */

import { isNaNWords, singleNaN } from '../msvcrt/float.js';

/** @typedef {import('../msvcrt/float.js').Words} Words */

/** One of each, not a buffer made at every value. */
const SCRATCH = new DataView(new ArrayBuffer(8));

/** A float's value. @param {number} bits @returns {{ real: number, nan: Words | null }} */
export const singleReal = bits=>{
    SCRATCH.setUint32(0, bits >>> 0, true);
    return { real: SCRATCH.getFloat32(0, true), nan: singleNaN(bits) };
};

/** A double's or a DATE's. @param {number} low @param {number} high */
export const doubleReal = (low, high)=>{
    SCRATCH.setUint32(0, low >>> 0, true);
    SCRATCH.setUint32(4, high >>> 0, true);
    /** @type {Words} */
    const words = [low >>> 0, high >>> 0];
    return { real: SCRATCH.getFloat64(0, true), nan: isNaNWords(words) ? words : null };
};

/** The negation, a NaN's own sign turned. @param {{ real: number | null, nan: Words | null }} value */
export const negated = ({ real, nan })=>({ real: -Number(real),
    /** @type {Words | null} */
    nan: nan && [nan[0], (nan[1] ^ 0x80000000) >>> 0] });

/**
 * A value laid down as a float or a double, at the start of `view`.
 *
 * @param {DataView} view @param {{ real: number | null, nan: Words | null }} value
 * @param {boolean} single
 */
export const putReal = (view, { real, nan }, single)=>{
    if (nan === null || !Number.isNaN(real))
    {
        single ? view.setFloat32(0, Number(real), true) : view.setFloat64(0, Number(real), true);
        return;
    }
    const [low, high] = nan;
    if (single)
    {
        view.setUint32(0, (high & 0x80000000 | 0x7fc00000 | (high & 0xfffff) << 3
            | low >>> 29) >>> 0, true);
        return;
    }
    view.setUint32(0, low, true);
    view.setUint32(4, high, true);
};
