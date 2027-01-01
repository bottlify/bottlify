/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a module's code has atomic operations. A compiler of Rust for wasm that is not told
 * `+atomics` makes plain loads, stores and sums of them and says nothing: what another thread
 * added meanwhile is lost, and what it wrote is seen out of its order.
 */

import { posix } from 'node:path';
import { functionReferences } from '../../modules/cork/src/wasm/calls.js';
import { Bytes, CODE, sectionsOf } from '../../modules/cork/src/runtime/module-bytes.js';

/** What a source in Rust names that needs them: an order among its words, or a change no other
 * thread comes into. A load or a store that is `Relaxed` is a plain one. */
const NEEDS = /\bsync::atomic\b[^]*\b(?:SeqCst|AcqRel|Acquire|Release|fetch_\w+|compare_exchange)\b/;
const DIRECT = /\bmemory_atomic_\w+|\bi(?:32|64)_atomic_\w+/;
/** @param {string} source */
export const asksAtomics = source=>NEEDS.test(source) || DIRECT.test(source);

/**
 * The files a root of Rust is made of: itself and those it names with `mod`, theirs with them.
 * One made by a builder is not there to be read.
 *
 * @param {string} root  its path @param {(path: string) => string | null} read
 * @returns {string[]}
 */
export function sourcesOfRoot(root, read){
    const found = [root];
    for (let at = 0; at < found.length; at++)
    {
        const folder = posix.dirname(found[at]);
        const stem = posix.basename(found[at], '.rs');
        const text = read(found[at]) ?? '';
        for (const [, path, name] of text.matchAll(
            /(?:#\[path = "([^"]+)"\]\s*(?:#\[[^\]]*\]\s*)*)?^\s*(?:pub(?:\([^)]*\))? )?mod (\w+);/gm))
        {
            const file = (path ? [path] : [`${name}.rs`, `${name}/mod.rs`, `${stem}/${name}.rs`])
                .map(each=>posix.join(folder, each)).find(each=>read(each) !== null);
            file !== undefined && !found.includes(file) && found.push(file);
        }
    }
    return found;
}
/** The prefix of an atomic operation, and the fence, which a compiler keeps for its own order. */
const [PREFIX, FENCE] = [0xfe, 3];

/** How many atomic operations a module's functions have. @param {Uint8Array} wasm */
export function atomicsOf(wasm){
    let count = 0;
    for (const { id, from, end } of sectionsOf(wasm))
    {
        if (id !== CODE)
        {
            continue;
        }
        const bytes = new Bytes(wasm, from);
        for (let left = bytes.number(); left > 0 && bytes.at < end; left--)
        {
            const size = bytes.number();
            const past = bytes.at + size;
            for (let groups = bytes.number(); groups > 0; groups--)
            {
                bytes.number();
                bytes.at++;
            }
            const start = bytes.at;
            for (let at = wasm.indexOf(PREFIX, start); at >= 0 && at < past;
                at = wasm.indexOf(PREFIX, at + 1))
            {
                // An instruction begins there, and it is no byte of a number, where those before
                // it end there.
                count += wasm[at + 1] !== FENCE
                    && functionReferences(wasm, [], start, at) >= 0 ? 1 : 0;
            }
            bytes.at = past;
        }
    }
    return count;
}
