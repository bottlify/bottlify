/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Continues with an answer that may still be on its way: a message that
 * reached guest code is answered with a promise, one that did not with a
 * value, and the caller need not care which.
 *
 * @template T
 * @param {T | Promise<T>} value @param {(answer: T) => any} then
 * @returns {any}
 */
export const after = (value, then)=>(typeof (/** @type {any} */ (value))?.then === 'function'
    ? /** @type {Promise<T>} */ (value).then(then)
    : then(/** @type {T} */ (value)));
