/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * translator-here - a translator on the thread that runs the program (`worker: 'here'`): the code a
 * translation worker by the Rust alone runs, asked over the same messages, which answers at the
 * turn's end. For a run in Node whose tests are to be the Rust's: a program there is often over
 * before a worker has loaded.
 */

import { loadRustEmitter } from '../emit-rust-file.js';

/** @type {(() => import('./translator.js').WorkerAdapter) | null} */
let open = null;

/** Loads what such a translator is made of, for the runtimes this thread makes after.
 * @param {boolean} [wide]  for a memory64 */
export async function loadTranslatorHere(wide = false){
    const [{ emittingByRust }, { connection }] = await Promise.all([
        import('./translating-rust.js'), import('./translating.js'), loadRustEmitter(wide)]);
    open = ()=>{
        /** @type {(data: any) => void} */
        let hear = ()=>{};
        const ask = connection({ ...emittingByRust(), here: true }, message=>{
            // A batch waits for a range it lacks; else a runtime asks for its next as it is told.
            message.lack === undefined ? queueMicrotask(()=>hear(message)) : hear(message);
        });
        return { post: ask, onMessage: on=>{
            hear = on;
        }, onLost(){}, terminate(){
            hear = ()=>{};
        } };
    };
}

/** One such translator, as the connection to a worker is. */
export function translatorHere(){
    if (open === null)
    {
        throw new Error("cork: worker: 'here' before `loadTranslatorHere`");
    }
    return open();
}
