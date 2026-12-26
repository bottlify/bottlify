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

import { beginRustModule } from '../emit-rust-module.js';
import { rustEmitter } from '../emit-rust-told.js';
import { ROOM } from './emitters.js';
import { FORMING } from './first-forming.js';
import { relinkForming } from './relink-forming.js';
import { createScanJobs } from './scan-job.js';
import { translate } from './translating.js';

/** @type {ReturnType<typeof rustEmitter> | null} */
let rust = null;
/** @type {ReturnType<typeof import('./batch-rooms.js').piecesOf> | null} */
let room = null;

await translate({
    relinkForming,
    firstForming: FORMING,
    scanJobs: createScanJobs,
    load: async()=>({ rustEmitter }),
    first(emitter, pieces){
        rust = emitter;
        room = pieces;
    },
    beginModule(layout, features, options, jobs){
        if (rust === null)
        {
            throw new Error('the run has no room for the emitter in Rust');
        }
        const place = room?.whole() ?? null;
        if (place === null)
        {
            throw new Error(`a batch's module has no ${ROOM}`);
        }
        const module = beginRustModule(rust, place, layout, features, options, jobs);
        if (typeof module === 'string')
        {
            throw new Error(`the module in Rust is not made so: ${module}`);
        }
        return module;
    },
    emitRegion(context, region, options){
        if (rust === null)
        {
            throw new Error('the run has no room for the emitter in Rust');
        }
        const { emitter } = rust;
        const made = emitter.ask(context, region, options);
        if (made === null)
        {
            emitter.left(region, 0);
            throw new Error(`the emitter in Rust has no code for it: ${emitter.why}`);
        }
        return made;
    },
});
