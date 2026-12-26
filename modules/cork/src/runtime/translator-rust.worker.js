/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * translator-rust.worker - a translator that emits by the Rust alone (`emitRust: 'alone'`): the
 * emitter in JavaScript is not loaded. What the Rust has no code for is a failure said with its
 * reason, and the interpreter's to run. What it does not form is formed here as elsewhere.
 */

import { loadRustEmitter, rustEmitter } from '../emit-rust-told.js';
import { FORMING } from './first-forming.js';
import { relinkForming } from './relink-forming.js';
import { createScanJobs } from './scan-job.js';
import { translate } from './translating.js';

/** @type {import('../emit/region.js').Emitter | null} */
let rust = null;

await translate({
    relinkForming,
    firstForming: FORMING,
    scanJobs: createScanJobs,
    load: async()=>({ loadRustEmitter, rustEmitter }),
    first(emitter){
        rust = emitter;
    },
    emitRegion(context, region, options){
        if (rust === null)
        {
            throw new Error('the emitter in Rust is not here: no room for it, or not loaded');
        }
        const made = rust.ask(context, region, options);
        if (made === null)
        {
            rust.left(region, 0);
            throw new Error(`the emitter in Rust has no code for it: ${rust.why}`);
        }
        return made;
    },
});
