/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A `PageState` (`process-memory.js`) out of a function that says what a page is, a page a run
 * where it names no end; it throws where the function knows no page, as past the address space.
 *
 * @param {(page: number) => { state: number, protect: number, end?: number }} pageOf
 * @returns {import('./process-memory.js').PageState}
 */
export const pagesBy = pageOf=>(page, until, into)=>{
    const { state, protect, end = page + 0x1000 } = pageOf(page);
    into.set([state, protect, end]);
};
