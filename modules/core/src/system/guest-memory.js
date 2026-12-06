/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A guest memory's head and each thread's name in it. The head holds Cellar's
 * table of identities, then the account of the pages it hands out; the pages
 * begin at the first whole page past both. Every thread that opens a Cellar
 * primitive over the memory joins the table once, here, and its parent says
 * it gone when it ends (`sayGone`), so what it held is repaired.
 */

import { identitiesBytes, openIdentities, openPages, pagesAccountBytes }
    from '@bottlify/cellar';

/** The threads one memory names at once: every worker of a run, with room. */
const THREADS = 1024;

/**
 * The head of a memory of `bytes`: where the pages' account lies, and the pages it
 * hands out.
 *
 * @param {number} bytes  the memory's whole length, its maximum
 */
export function guestHead(bytes){
    const pages = bytes / 65536;
    const accountAt = identitiesBytes(THREADS);
    const first = Math.ceil((accountAt + pagesAccountBytes(pages)) / 65536);
    return { accountAt, first, count: pages - first };
}

/** @param {WebAssembly.Memory} memory */
const tableOf = memory=>openIdentities({ memory, at: 0, count: THREADS });

/**
 * This thread's identity in `memory`, joined at its first asking.
 *
 * @type {WeakMap<WebAssembly.Memory, import('@bottlify/cellar').Identity>}
 */
const joined = new WeakMap();

/** @param {WebAssembly.Memory} memory */
export function identityIn(memory){
    let identity = joined.get(memory);
    if (identity === undefined)
    {
        identity = tableOf(memory).join();
        joined.set(memory, identity);
    }
    return identity;
}

/**
 * The id this thread goes by in `memory`, 0 where it never joined: what a worker
 * tells its parent, which says it gone.
 *
 * @param {WebAssembly.Memory} memory
 */
export const joinedId = memory=>joined.get(memory)?.id ?? 0;

/**
 * A thread of `memory` ended: fenced, what it held repaired, its place freed.
 * Said on a thread that opened the pages itself, whose repairs run here.
 *
 * @param {WebAssembly.Memory} memory @param {number} id  0 for one that never joined
 */
export function sayGone(memory, id){
    if (id !== 0)
    {
        identityIn(memory).identities.gone(id);
    }
}

/**
 * The pages of a memory of `bytes` (`guestHead`), opened with this thread's identity.
 *
 * @param {WebAssembly.Memory} memory @param {number} bytes
 */
export function openGuestPages(memory, bytes){
    const { accountAt, first, count } = guestHead(bytes);
    return openPages({ memory, at: accountAt, first, count, identity: identityIn(memory) });
}
