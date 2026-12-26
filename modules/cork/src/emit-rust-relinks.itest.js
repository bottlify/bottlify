/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the Rust emitter in a translator: regions formed there from an image's pages, as a
 * run asks for them, their indirect calls predicted, noted or left alone, their branches to cold
 * code left, and programs that call their host through stubs and slots. The modules and their
 * rows are those of the JavaScript alone.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { imageEntries, images, IMAGE_BASE, RUN_OPTIONS } from '../../../tools/lib/emit-corpus.mjs';
import { loadRustEmitter } from './emit-rust-file.js';
import { rustEmitter } from './emit-rust-told.js';
import { emitFirstBy } from './emit/region.js';
import { formRegion } from './region.js';
import { formedWith } from './region-told.js';
import { relinkBatch } from './runtime/emit-built.js';
import { relinkJob } from './runtime/relink-job.js';
import { formOptionsOf } from './runtime/form-options.js';
import { DEFAULTS } from './runtime/settings.js';
import { ALONE, batchOptions, LEAST, memory } from './testing/emit-rust.fixture.js';
import { HOST_PORT, hostedProgram } from './testing/integer-programs.js';
import { random } from './testing/sequences.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

const MODULE = await loadRustEmitter();

/** A page of the guest's. */
const FRAME = 4096;
const HOSTED = 60;

before(placeTestWorkspace);

/** The regions of an image as a translator's thread is asked for them: formed there again from the
 * image's pages with what the run saw of their indirect calls - callees, none, or nothing yet.
 * @param {Uint8Array} code @param {number[]} entries @param {any} form @param {boolean} copies
 * @param {number} frameFallback */
function relinkOf(code, entries, form, copies, frameFallback){
    const seeded = random(code.length);
    const next = (/** @type {number} */ most)=>Math.floor(seeded() * most);
    /** @type {[number, Uint8Array][]} */
    const pages = [];
    for (let at = 0; at < code.length; at += FRAME)
    {
        const page = new Uint8Array(FRAME);
        page.set(code.subarray(at, at + FRAME));
        pages.push([(IMAGE_BASE + at) >>> 12, page]);
    }
    const read = (/** @type {number} */ address)=>code[address - IMAGE_BASE] ?? 0;
    const forming = { ...form, translatable: (/** @type {number} */ address)=>
        address >>> 12 >= pages[0][0] && address >>> 12 < pages[0][0] + pages.length };
    let predicted = 0, cold = 0;
    const jobs = entries.map(entry=>{
        /** @type {[number, number[]][]} */
        const targets = [];
        for (const { exit, instructions } of formRegion(read, entry, forming).blocks)
        {
            const last = instructions[instructions.length - 1];
            if (exit.kind === 'indirect' && last?.op === 'call' && next(4) > 0)
            {
                targets.push([last.eip, Array.from({ length: next(12) },
                    ()=>entries[next(entries.length)])]);
            }
        }
        const region = formRegion(read, entry, { ...forming, ...formedWith({ targets }) });
        predicted += region.blocks.filter(({ exit })=>exit.predicted).length;
        cold += region.blocks.filter(({ exit })=>exit.cold !== undefined).length;
        return relinkJob(region, { entryTop: 0, copies, targets },
            { frameFallback });
    });
    return { relink: { jobs, pages, form }, predicted, cold };
}

/** Two calls of a function whose branch goes far past it: left as cold code, its taking noted. */
function coldProgram(){
    const code = new Uint8Array(FRAME * 3).fill(0xf4);
    code.set([0xe8, 0x1b, 0, 0, 0, 0xe8, 0x16, 0, 0, 0, 0xc3]);
    // test eax, eax; jnz far; inc ecx; ret - and there: inc edx; ret.
    code.set([0x85, 0xc0, 0x0f, 0x85, 0xf8, 0x1f, 0, 0, 0x41, 0xc3], 0x20);
    code.set([0x42, 0xc3], 0x2020);
    return { file: 'cold', code, entries: [IMAGE_BASE] };
}

const calling = ()=>Array.from({ length: HOSTED }, (_, seed)=>{
    const code = hostedProgram(seed, IMAGE_BASE, seed % 2 * 0.5, seed % 3 === 0 ? 0.3 : 0);
    return { file: `hosted ${seed}`, code, entries: imageEntries(code, 32, 12) };
});

[...RUN_OPTIONS, ALONE[0], ALONE[1]].forEach((set, which)=>{
    test(`run ${which}: regions formed in a translator, the same modules`, ()=>{
        let [taken, predicted, cold, regions, hosted] = [0, 0, 0, 0, 0];
        const { layout, features, options, job } = batchOptions(set);
        const form = formOptionsOf(/** @type {any} */ (DEFAULTS), layout);
        const under = { ...options, profileCalls: true, place: true, resume: true,
            trapPort: HOST_PORT, memory: { shared: true, maxPages: 16384 } };
        for (const { file, code, entries } of [coldProgram(), ...calling(), ...images(32, 40)])
        {
            for (const copies of [false, true])
            {
                const asked = relinkOf(code, entries, form, copies, job.frameFallback);
                predicted += asked.predicted;
                cold += asked.cold;
                regions += entries.length;
                emitFirstBy(null);
                const wanted = relinkBatch(asked.relink, layout, features, under);
                const rows = structuredClone(wanted.rows);
                const module = Buffer.from(wanted.module);
                const { emitter, told } = rustEmitter(memory, 1024, MODULE);
                emitFirstBy(emitter);
                const got = relinkBatch(asked.relink, layout, features, under);
                emitFirstBy(null);
                assert.ok(module.equals(got.module), `${file}: the module`);
                assert.deepEqual(got.rows, rows, `${file}: the rows`);
                taken += told.taken.regions;
                if (file.startsWith('hosted'))
                {
                    hosted += told.left.regions;
                }
                assert.ok(file !== 'cold' || told.taken.regions === 1, 'the cold branch\'s region');
            }
        }
        assert.equal(hosted, 0, 'every region that calls its host taken');
        assert.ok(predicted > 30 && cold > 0, `${predicted} predicted, ${cold} left as cold`);
        assert.ok(taken >= LEAST * regions, `${taken} of ${regions} taken`);
    });
});
