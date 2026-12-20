/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { registerHooks } from 'node:module';
import * as emitter from '../../modules/cork/src/emit/region.js';
import * as decoder from '../../modules/cork/src/decode/decoder.js';
import * as region from '../../modules/cork/src/region.js';

export * from '../../modules/cork/src/region.js';
export * from '../../modules/cork/src/decode/decoder.js';

/** Negative entries distinguish the scratch decoder even at address zero. @type {number[]} */
export const trace = [];
/** @type {typeof decoder.decode} */
export function decode(read, address, mode){
    trace.push(address);
    return decoder.decode(read, address, mode);
}
/** @type {typeof decoder.decodeScratch} */
export function decodeScratch(read, address, mode){
    trace.push(-1 - address);
    return decoder.decodeScratch(read, address, mode);
}

/** @type {((stage: string) => void) | undefined} */
let mark;

/** @param {(stage: string) => void} [record] */
export function markFormation(record){
    mark = record;
}

export let formMs = 0;
export const clocks = { get form(){ return formMs; }, prepare: 0, emit: 0, lookup: 0 };

/** @param {import('../../modules/cork/src/runtime/emit-built.js').EmitCache} cache */
export function timeLookup(cache){
    const lookup = cache.withFunction;
    cache.withFunction = (key, shape, consume)=>{
        const start = performance.now();
        // A hit installs the function inside the loan. Stop at delivery.
        let found;
        const result = lookup(key, shape, loan=>{
            found = performance.now();
            return consume(loan);
        });
        clocks.lookup += (found ?? performance.now()) - start;
        return result;
    };
}

/** @type {typeof emitter.prepareModule} */
export function prepareModule(m, layout, features, memory, options){
    const start = performance.now();
    const context = emitter.prepareModule(m, layout, features, memory, options);
    clocks.prepare += performance.now() - start;
    return context;
}

/** @type {typeof emitter.emitRegion} */
export function emitRegion(context, formed, options){
    const start = performance.now();
    const result = emitter.emitRegion(context, formed, options);
    clocks.emit += performance.now() - start;
    return result;
}

/** @type {typeof emitter.finishModule} */
export function finishModule(context, functions){
    const start = performance.now();
    emitter.finishModule(context, functions);
    clocks.emit += performance.now() - start;
}

/** @type {typeof region.formRegion} */
export function formRegion(read, entry, options){
    mark?.('freshForm');
    const start = performance.now();
    const result = region.formRegion(read, entry, options);
    formMs += performance.now() - start;
    mark?.('fresh');
    return result;
}

// Only the private module instances see these imports. Ordinary formation runs without probes.
export async function probes(){
    const root = new URL('../../modules/cork/src/', import.meta.url);
    const traced = new URL('region.js?trace', root).href;
    const timed = new URL('runtime/emit-built.js?timed', root).href;
    const hook = registerHooks({
        resolve(specifier, context, next){
            if ((context.parentURL === traced && specifier === './decode/decoder.js')
                || (context.parentURL === timed && ['../region.js', '../emit/region.js'].includes(specifier)))
            {
                return { url: import.meta.url, shortCircuit: true };
            }
            return next(specifier, context);
        },
    });
    try
    {
        /** @type {typeof region} */
        const recording = await import(traced);
        /** @type {typeof import('../../modules/cork/src/runtime/emit-built.js')} */
        const batch = await import(timed);
        return { record: recording.formRegion, relink: batch.relinkBatch };
    }
    finally
    {
        hook.deregister();
    }
}
