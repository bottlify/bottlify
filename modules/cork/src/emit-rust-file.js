/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** emit-rust-file - the module of the emitter in Rust: where its file is, and who compiles it. */

import { turning } from '@bottlify/cellar/advanced';

/** The module's files, beside this one: for a memory of 32-bit addresses and for a memory64, which
 * no run without one asks for. A package's build gives them names with their digests. */
const FILE = /** @type {{ BOTTLIFY_EMIT_RUST?: string }} */ (import.meta).BOTTLIFY_EMIT_RUST
    ?? './emit-rust.wasm';
const FILE64 = /** @type {{ BOTTLIFY_EMIT_RUST64?: string }} */ (import.meta).BOTTLIFY_EMIT_RUST64
    ?? './emit-rust64.wasm';

/** @param {URL} url @returns {Promise<WebAssembly.Module>} */
export async function compileFrom(url){
    if (url.protocol === 'file:')
    {
        // At once: read by turns of a thread that a program runs on, it came 0.8 s late.
        const { readFileSync } = await import('node:fs');
        const bytes = readFileSync(url);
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

/** By `wide`. @type {Map<boolean, Promise<WebAssembly.Module>>} */
const compiling = new Map();
/** The emitter's module, a memory64's where `wide`, compiled once a thread or given
 * (`takeRustEmitter`); a failure is not kept, so it is tried again.
 * @param {boolean} [wide] @returns {Promise<WebAssembly.Module>} */
export function loadRustEmitter(wide = false){
    const held = compiling.get(wide) ?? compileFrom(new URL(
        wide ? FILE64 : FILE, import.meta.url)).catch(e=>{
        compiling.delete(wide);
        throw e;
    });
    compiling.set(wide, held);
    return held;
}

/** One compiled on another thread: this one compiles none. @param {WebAssembly.Module} module
 * @param {boolean} wide */
export const takeRustEmitter = (module, wide)=>{
    compiling.set(wide, Promise.resolve(module));
};

/** The message that gives a worker the module, ahead of its runtime's first. */
export const RUST_GIVEN = 'rust-emitter';

/**
 * Gives a worker just opened the module compiled here, one for all that this thread opens: each
 * compiling its own held 1.8 MB for it. A worker given none compiles it itself, and says why
 * where it cannot.
 *
 * @param {{ post: (message: any, transfer: any[]) => void }} worker
 * @param {unknown} emitRust  the setting @param {boolean} [wide]  the run's memory is a memory64
 */
export async function giveRustEmitter(worker, emitRust, wide = false){
    const module = emitRust ? await loadRustEmitter(wide).catch(()=>null) : null;
    module && worker.post({ type: RUST_GIVEN, module, wide }, []);
}
