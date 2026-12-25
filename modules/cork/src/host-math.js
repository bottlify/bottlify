/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */
/**
 * The host's math library where a browser's answers are not the processor's: what the model, the
 * interpreter in wasm and translated code take in place of `Math`'s own.
 */

/**
 * `host`, or over it where it loses the sign of a result that underflows - Chrome 159 answers
 * +0 for atan2(-5e-324, 3) - an atan2 that keeps it, as `fpatan` does. The host's own otherwise:
 * an engine calls it from wasm with no JavaScript between.
 *
 * @param {(y: number, x: number) => number} host
 * @returns {(y: number, x: number) => number}
 */
export const signedAtan2 = host=>(Object.is(host(-5e-324, 3), -0) ? host : (y, x)=>{
    const angle = host(y, x);
    // Of x above zero alone: past it the angle is near pi, and no zero.
    return angle === 0 && y < 0 ? -0 : angle;
});

/** This host's, with the sign. */
export const atan2 = signedAtan2(Math.atan2);
