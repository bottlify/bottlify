/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * translating-rust - how a translator by the Rust alone emits (`translating.js`): what forms,
 * decodes and builds modules in JavaScript is not loaded. What the Rust has no code for is a
 * failure said with its reason, and the interpreter's to run.
 */

import { beginRustModule } from '../emit-rust-module.js';
import { rustEmitterBy } from '../emit-rust-regions.js';
import { NO_STRETCH } from './emitters.js';

/** One translator's. @returns {import('./translating.js').Emitting} */
export function emittingByRust(){
    /** @type {ReturnType<typeof rustEmitterBy> | null} */
    let rust = null;
    /** @type {ReturnType<typeof import('./batch-pieces.js').piecesOf> | null} */
    let room = null;

    /** What this worker emits the Rust has formed, in the program's memory. */
    const formed = {
        /** @returns {never} */
        form(){
            throw new Error(`the Rust does not form it: ${rust?.emitter.why
                || 'its code is not in the run\'s memory at 32 bits'}`);
        },
        begins(){},
        end(){},
    };

    return {
        relinkForming: ()=>formed,
        firstForming: null,
        load: async()=>({
            rustEmitter: (memory, place, module, options)=>rustEmitterBy(null, memory, place,
                module, options),
        }),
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
                throw new Error(NO_STRETCH);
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
    };
}
