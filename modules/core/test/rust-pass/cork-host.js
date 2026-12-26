/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * cork-host - the host as the tests that build one themselves have it in a pass by the Rust
 * (`tools/run/test-stages.mjs --rust`; `src/process/rust-here.preload.js` puts it in the host's
 * place): what names no emitter is translated by the Rust, on this thread, and what asks for what
 * the JavaScript alone does is left to it and said by name, not passed off as tried.
 */

import { appendFileSync } from 'node:fs';
import * as inJavaScript from '../../../cork/src/index.js';
import * as byRust from '../../../cork/src/index-rust.js';
import { JAVASCRIPT_ONLY } from '../../src/process/cork-emitter.js';
import { createCorkHost as create } from '../../src/layers/cpu/internal/cork-host.js';

export * from '../../src/layers/cpu/internal/cork-host.js';

await byRust.loadTranslatorHere(false);
await byRust.loadTranslatorHere(true);

/** The test's file, or its worker's. */
const FILE = String(process.argv.find(one=>/test\.js$/.test(one)) ?? process.argv[1])
    .replaceAll('\\', '/').split('/modules/').pop();

/** `regions`: 0 as a host is made, 1 as code of the Rust's is seen in it.
 * @typedef {{ file: string, java?: string[], regions?: 0 | 1 }} Told */
/** @param {Omit<Told, 'file'>} one */
const tell = one=>{
    const { BOTTLIFY_RUST_PASS: to } = process.env;
    to && appendFileSync(to, `${JSON.stringify({ file: FILE, ...one })}\n`);
};

/** What of a test's own setting needs the JavaScript. @param {Record<string, any>} cork */
const asksJavaScript = cork=>Object.entries(JAVASCRIPT_ONLY).filter(([name, needs])=>
    cork[name] !== undefined && cork[name] !== null && needs(cork[name])).map(([name])=>name);

/** What a runtime counts, without a look at each region and frame where it can say so: asked at
 * every slice, that look was four fifths of a long test. @param {any} runtime */
const figuresOf = runtime=>(runtime.figures ?? runtime.diagnostics)();

/** Whether what was asked for is not in the run yet. @param {any} runtime */
const isBusy = runtime=>{
    const told = figuresOf(runtime);
    // Of two blocks of code the lower has a runtime of its own (`codeBase`).
    return [told, told.belowBlock ?? told].some(({ batchesOut, publishing })=>
        batchesOut + publishing > 0);
};

/** @param {any} runtime @returns {number} */
const madeIn = runtime=>figuresOf(runtime).emitters?.taken.regions ?? 0;

/** How many regions came by it, as what makes them on the spot answers.
 * @param {any} runtime @param {number} before */
async function published(runtime, before){
    for (let turns = 0; turns < 2000 && isBusy(runtime); turns++)
    {
        await new Promise(resolve=>setImmediate(resolve));
        byRust.answerHere();
    }
    return madeIn(runtime) - before;
}

/** @type {typeof create} */
export function createCorkHost(config){
    const cork = /** @type {Record<string, any>} */ (config.cork ?? {});
    // One that names its emitter is about that one, and one that translates nothing the model.
    if (cork.emitRust !== undefined || cork.translate === false)
    {
        cork.emitRust === false && tell({ java: ['emitRust'] });
        return create(config);
    }
    const java = asksJavaScript(cork);
    // The Rust reads the program where a program lies, in the run's memory: a host whose RAM is a
    // memory of its own, as no program's is, it would find no code in.
    config.space === undefined && java.push('RAM outside the run');
    // The store of translations is the JavaScript's (A363).
    cork.store && java.push('store');
    if (java.length > 0)
    {
        tell({ java });
        return create(config);
    }
    // What a test put in the engine's place stays there.
    const own = Object.fromEntries(Object.entries(config.engine).filter(([name, value])=>
        value !== /** @type {any} */ (inJavaScript)[name]));
    const host = create({ ...config, engine: /** @type {any} */ ({ ...byRust, ...own }),
        cork: { ...cork, emitRust: 'alone', worker: 'here' } });
    byRust.answerHere();
    const runtime = /** @type {any} */ (host.cork());
    const { runSlice } = host;
    const { translatePending } = runtime;
    // Asked for by a test, it is there once waited for, as what is made on the spot is.
    runtime.translatePending = ()=>{
        const before = madeIn(runtime);
        const asked = translatePending.call(runtime);
        byRust.answerHere();
        return isBusy(runtime) ? asked.then(()=>published(runtime, before)) : asked;
    };
    tell({ regions: 0 });
    let slices = 0, seen = false;
    /** Says once that code of the Rust's is in the run: looked for ever more seldom. */
    const look = ()=>{
        slices++;
        if (!seen && (slices & slices - 1) === 0 && figuresOf(runtime).regions > 0)
        {
            seen = true;
            tell({ regions: 1 });
        }
    };
    host.runSlice = (/** @type {Parameters<typeof runSlice>} */ ...asked)=>{
        const ran = runSlice(...asked);
        byRust.answerHere();
        look();
        return ran;
    };
    return host;
}
