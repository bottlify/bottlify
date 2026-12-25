/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the Rust emitter inside the JavaScript one: batches as a translator emits them,
 * several regions a module, first compiles and those with copies, under every option set a run
 * uses. With the Rust asked first the batch's module, its rows and its bodies are the same as
 * without it, whichever of the regions it took.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { corpus } from '../../../tools/lib/emit-corpus.mjs';
import { rustEmitter } from './emit-rust-regions.js';
import { emitFirstBy } from './emit/region.js';
import { formRegion } from './region.js';
import { emitBatch } from './runtime/emit-built.js';
import { batchOptions, LEAST, memory, SETS } from './testing/emit-rust.fixture.js';
import { integerProgram } from './testing/integer-programs.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

/** Regions a batch, as one of a loading program has. */
const BATCH = 4;
const SEEDS = 200;

before(placeTestWorkspace);

/** The regions, formed once: emitting changes nothing of them. */
function regionsOf(){
    const own = Array.from({ length: SEEDS }, (_, seed)=>({
        code: integerProgram(seed + 1, undefined, seed % 2 / 3),
        at: 0x80000, entry: 0x80000 }));
    return [...corpus(32, 40, 40), ...own].map(({ code, at, entry })=>
        formRegion(address=>code[address - at] ?? 0xf4, entry));
}

SETS.forEach((set, which)=>{
    test(`option set ${which}: a batch is the same with the Rust asked first`, ()=>{
        const regions = regionsOf();
        const { layout, features, options, job } = batchOptions(set);
        /** @param {boolean} copies */
        const batches = copies=>{
            const out = [];
            for (let from = 0; from < regions.length; from += BATCH)
            {
                const { module, rows, bodies } = emitBatch(regions.slice(from, from + BATCH)
                    .map(region=>({ region, entryTop: 0, copies, ...job })), layout, features,
                options);
                out.push({ module: Buffer.from(module), rows: structuredClone(rows), bodies });
            }
            return out;
        };
        for (const copies of [false, true])
        {
            emitFirstBy(null);
            const wanted = batches(copies);
            const { emitter, told } = rustEmitter(memory, 1024);
            emitFirstBy(emitter);
            const got = batches(copies);
            emitFirstBy(null);
            got.forEach((batch, k)=>{
                assert.ok(batch.module.equals(wanted[k].module), `batch ${k}: the module`);
                assert.deepEqual(batch.rows, wanted[k].rows, `batch ${k}: the rows`);
                assert.deepEqual(batch.bodies, wanted[k].bodies, `batch ${k}: the bodies`);
            });
            // What it has no code for whole: exact x87 state, and an interrupt word.
            const none = set.precise === true || (set.processors ?? 1) > 1;
            const taken = told.taken.regions;
            assert.ok(none ? taken === 0 : taken >= LEAST * regions.length,
                `${taken} of ${regions.length} taken`);
        }
    });
});
