/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread's words (`thread-words.js`) over a test's own memory, and the functions that go by
 * them: what a library of the runtime is handed when it is made by itself.
 */

import { createThreadWords, threadFunctions } from './thread-words.js';

/**
 * @param {{ guest: import('../common/guest.js').Guest, allocate: (bytes: number) => number }} host
 */
export function oneThread({ guest, allocate }){
    const words = createThreadWords({ guest, allocate, runtime: ()=>null });
    return { words, functions: /** @type {Record<string, any>} */ (threadFunctions(guest, words)) };
}
