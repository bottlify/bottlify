/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Direct3D's matrices, for the devices and the renderer alike. */

/** @type {readonly number[]} */
export const IDENTITY = Object.freeze([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
]);

/** The matrices every program may count on, set or not: VIEW, PROJECTION, TEXTURE0 to 7, WORLD. */
export const NAMED_TRANSFORMS = Object.freeze([2, 3, 16, 17, 18, 19, 20, 21, 22, 23, 256]);

/**
 * `a * b` for two row-major matrices in Direct3D's row-vector convention: a point goes through
 * `a` first. WGSL reads the product's memory as column-major, which is its transpose, and its
 * column-vector multiply then comes to the same: nothing is ever transposed on the way.
 *
 * @param {ArrayLike<number>} a @param {ArrayLike<number>} b
 * @param {Float32Array} [out]  where the product goes; fresh when not given
 * @returns {Float32Array}
 */
export function multiplyMatrices(a, b, out = new Float32Array(16)){
    for (let row = 0; row < 4; row++)
    {
        for (let column = 0; column < 4; column++)
        {
            let sum = 0;
            for (let k = 0; k < 4; k++)
            {
                sum += a[row * 4 + k] * b[k * 4 + column];
            }
            out[row * 4 + column] = sum;
        }
    }
    return out;
}
