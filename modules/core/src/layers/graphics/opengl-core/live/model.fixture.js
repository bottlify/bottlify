/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The core in Rust as the engine's side of a context, for the gates of that side to run over it. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRustRoot } from './bridge.mjs';

/** What stands where (`gl-threads.fixture.js`), none for JavaScript everywhere. */
export const MODELS = process.env.BOTTLIFY_GL_MODELS;
/** @type {WebAssembly.Module | null} */
let core = null;
export const coreOf = ()=>core ??= new WebAssembly.Module(
    readFileSync(new URL('./renderer.wasm', import.meta.url)));

/** A run's memory for it, apart from the program's.
 * @param {{ most: number }} [room]  the largest block it has now */
export const roomOf = (room = { most: Infinity })=>{
    const memory = new WebAssembly.Memory({ initial: 256, maximum: 32768, shared: true });
    let next = 1 << 17;
    /** What was given back, by its size, and the size of each. @type {Map<number, number[]>} */
    const spare = new Map();
    /** @type {Map<number, number>} */
    const sizes = new Map();
    return { memory,
        give(/** @type {number} */ at){
            const size = sizes.get(at);
            if (size !== undefined)
            {
                spare.has(size) || spare.set(size, []);
                spare.get(size)?.push(at);
            }
        },
        place(/** @type {number} */ asked){
            if (asked > room.most)
            {
                return 0;
            }
            const size = (asked + 15) & ~15;
            const again = spare.get(size)?.pop();
            if (again !== undefined)
            {
                return again;
            }
            const at = next;
            sizes.set(at, size);
            next += size;
            const lacks = next - memory.buffer.byteLength;
            lacks > 0 && memory.grow((lacks + 65535) >>> 16);
            return at;
        } };
};

/**
 * The root of contexts that answer and draw nothing.
 *
 * @param {any} given @param {any} [run]  one of its own unless given
 * @param {boolean} [named]  whether the player is Rust too: JavaScript's keeps
 *     lists of indices in another way, so none is named to it by its address
 */
export const modelRoot = (given, run = roomOf(), named = MODELS === 'both')=>createRustRoot({
    ...given, run, keep: named || !given.keep ? given.keep
        : Object.assign(given.keep.bind(null), given.keep, { stillAt: ()=>null }) },
coreOf(), ()=>assert.fail('a model made a device'));
