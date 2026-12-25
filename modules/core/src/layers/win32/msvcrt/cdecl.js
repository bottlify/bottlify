/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A C runtime function made of its prototype: cdecl, so the bytes its signature
 * derives are what the bridge reads of the stack, and the caller pops.
 */

/**
 * @template R
 * @param {string} sig  `RET Name(params)`
 * @param {(args: number[]) => R} handler
 */
export const cdecl = (sig, handler)=>({ sig, convention: /** @type {'cdecl'} */ ('cdecl'),
    handler });
