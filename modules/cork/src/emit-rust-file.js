/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** emit-rust-file - the module of the emitter in Rust: where its file is, and who compiles it. */

import { turning } from '@bottlify/cellar/advanced';

/** The module's file, beside this one; a package's build gives it a name with its digest. */
const FILE = /** @type {{ BOTTLIFY_EMIT_RUST?: string }} */ (import.meta).BOTTLIFY_EMIT_RUST
    ?? './emit-rust.wasm';

/** @param {URL} url @returns {Promise<WebAssembly.Module>} */
export async function compileFrom(url){
    if (url.protocol === 'file:')
    {
        const { readFile } = await import('node:fs/promises');
        const bytes = await readFile(url);
        return turning(WebAssembly.compile(bytes));
    }
    const answer = await fetch(url);
    if (!answer.ok)
    {
        throw new Error(`${url.href}: ${answer.status}`);
    }
    // Compiled as it comes, its bytes never in the heap; a server that names the file another
    // type is not taken for that.
    if (answer.headers.get('content-type') === 'application/wasm')
    {
        return turning(WebAssembly.compileStreaming(answer));
    }
    const bytes = await answer.arrayBuffer();
    return turning(WebAssembly.compile(bytes));
}

/** @type {Promise<WebAssembly.Module> | null} */
let compiling = null;
/** The emitter's module, compiled once a thread or given (`takeRustEmitter`); a failure is not
 * kept, so it is tried again. */
export const loadRustEmitter = ()=>compiling ??= compileFrom(new URL(FILE, import.meta.url))
    .catch(e=>{
        compiling = null;
        throw e;
    });

/** One compiled on another thread: this one compiles none. @param {WebAssembly.Module} module */
export const takeRustEmitter = module=>{
    compiling = Promise.resolve(module);
};

/** The message that gives a worker the module, ahead of its runtime's first. */
export const RUST_GIVEN = 'rust-emitter';

/**
 * Gives a worker just opened the module compiled here, one for all that this thread opens: each
 * compiling its own held 1.8 MB for it. A worker given none compiles it itself, and says why
 * where it cannot.
 *
 * @param {{ post: (message: any, transfer: any[]) => void }} worker
 * @param {unknown} emitRust  the setting
 */
export async function giveRustEmitter(worker, emitRust){
    const module = emitRust ? await loadRustEmitter().catch(()=>null) : null;
    module && worker.post({ type: RUST_GIVEN, module }, []);
}
