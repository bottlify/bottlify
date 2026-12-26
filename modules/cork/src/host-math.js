/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */
/**
 * The host's math library where a browser's answers are not the processor's: what the model, the
 * interpreter in wasm and translated code take in place of `Math`'s own.
 */

/** `keepingSign`'s module, in base64: `Math.atan2`, and -0 for a zero of a `y` below zero.
 * Bytes, as a thread that emits by the Rust has no encoder; `host-math.test.js` makes the same. */
export const ATAN2_BYTES =
    'AGFzbQEAAAABBwFgAnx8AXwCDgEETWF0aAVhdGFuMgAAAwIBAAYBAAcJAQVhdGFuMgABCQEACjQBMgEBfCAAIAEQ'
    + 'ACICRAAAAAAAAAAAYSAARAAAAAAAAAAAY3EEQEQAAAAAAAAAgA8LIAIL';

/** A module kept as text. @param {string} base64 */
export const moduleOf = base64=>new WebAssembly.Module(
    Uint8Array.from(atob(base64), letter=>letter.charCodeAt(0)));

/**
 * `host`, or over it where it loses the sign of a result that underflows - Chrome 159 answers
 * +0 for atan2(-5e-324, 3) - an atan2 that keeps it, as `fpatan` does. The host's own otherwise:
 * an engine calls it from wasm with no JavaScript between. So is the one that keeps the sign, a
 * wasm function: a JavaScript one had each number made an object on its way, 36 bytes a call.
 *
 * @param {(y: number, x: number) => number} host
 * @returns {(y: number, x: number) => number}
 */
export const signedAtan2 = host=>(Object.is(host(-5e-324, 3), -0) ? host : keepingSign(host));

/** @param {(y: number, x: number) => number} host @returns {(y: number, x: number) => number} */
export const keepingSign = host=>/** @type {any} */ (
    new WebAssembly.Instance(moduleOf(ATAN2_BYTES), { Math: { atan2: host } }).exports.atan2);

/** This host's, with the sign. */
export const atan2 = signedAtan2(Math.atan2);
