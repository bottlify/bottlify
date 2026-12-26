/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The Rust emitter as `tools/checks/two-emitters.mjs --other` takes a second one: `emitBatch`
 * with the Rust asked first, the plain JavaScript again once it returns. */

import { emitFirstBy } from '../emit/region.js';
import { loadRustEmitter } from '../emit-rust-file.js';
import { rustEmitter } from '../emit-rust-told.js';
import * as built from '../runtime/emit-built.js';
import { memory } from './emit-rust.fixture.js';

const { emitter, told } = rustEmitter(memory, 1024, await loadRustEmitter());

/** How many regions the Rust emitted so far. */
export const taken = ()=>told.taken.regions;
/** Why it left the others. */
export const left = ()=>told.why;

/** @type {typeof built.emitBatch} */
export function emitBatch(...given){
    emitFirstBy(emitter);
    try
    {
        return built.emitBatch(...given);
    }
    finally
    {
        emitFirstBy(null);
    }
}
