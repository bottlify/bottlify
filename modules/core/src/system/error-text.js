/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An error as text that always says what it was: V8's `stack` begins with the
 * name and message, Safari's holds only the frames - a failed `new
 * WebAssembly.Memory` on an iPhone reached the journal as "Memory@[native
 * code]" and nothing else.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function errorText(error){
    const e = /** @type {any} */ (error);
    if (e === null || typeof e !== 'object')
    {
        return String(e);
    }
    const head = `${e.name ?? 'Error'}: ${e.message ?? ''}`;
    const stack = typeof e.stack === 'string' ? e.stack : '';
    return stack.startsWith(head) || (e.message && stack.includes(e.message)) ? stack
        : stack ? `${head}\n${stack}` : head;
}
