/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** rust-module - a renderer in Rust compiled from its file, beside the code that plays it. */

import { turning } from '@bottlify/cellar/advanced';

/** @param {URL} url @returns {Promise<WebAssembly.Module>} */
export async function compiledAt(url){
    if (url.protocol === 'file:')
    {
        // cold: once a renderer
        const { readFile } = await import('node:fs/promises');
        // cold: once a renderer
        const bytes = await readFile(url);
        return turning(WebAssembly.compile(bytes));
    }
    // cold: once a renderer
    const answer = await fetch(url);
    if (!answer.ok)
    {
        throw new Error(`${url.href}: ${answer.status}`);
    }
    // A server that names its files otherwise is no reason to go without.
    if ((answer.headers.get('content-type') ?? '').startsWith('application/wasm'))
    {
        return turning(WebAssembly.compileStreaming(answer));
    }
    // cold: once a renderer
    const bytes = await answer.arrayBuffer();
    return turning(WebAssembly.compile(bytes));
}
