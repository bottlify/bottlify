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
import { corpus, images, IMAGE_BASE, OPTIONS, RUN_OPTIONS } from '../../../tools/lib/emit-corpus.mjs';
import { rustEmitter } from './emit-rust-regions.js';
import { PLACE_BYTES } from './emit-rust.js';
import { formRegion, formedWith } from './region.js';
import { emitBatch, relinkBatch, relinkJob } from './runtime/emit-built.js';
import { formOptionsOf } from './runtime/form-options.js';
import { flatLayout, inRun, ownLayout, PAGE, placedLayout, sharedLayout }
    from './runtime/layout.js';
import { DEFAULTS } from './runtime/settings.js';
import { VECTOR_OPS, integerProgram } from './testing/integer-programs.js';
import { random } from './testing/sequences.js';
import { FrameFallback, emitFirstBy } from './emit/region.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

const RAM = 16 << 20;
/** A page of the guest's. */
const FRAME = 4096;
/** Regions a batch, as one of a loading program has. */
const BATCH = 4;
const SEEDS = 200;
/** Programs with the x87's instructions among them. */
const X87_SEEDS = 1500;
/** Programs with SSE's: enough that each operation is met. */
const SIMD_SEEDS = 3000;
/** Of the batches of each option set, the share of regions the Rust is known to take. */
const LEAST = 0.3;

before(placeTestWorkspace);

/** The regions, formed once: emitting changes nothing of them. */
function regionsOf(){
    const own = Array.from({ length: SEEDS }, (_, seed)=>({ code: integerProgram(seed + 1),
        at: 0x80000, entry: 0x80000 }));
    return [...corpus(32, 40, 40), ...own].map(({ code, at, entry })=>
        formRegion(address=>code[address - at] ?? 0xf4, entry));
}

/** What a set of the corpus's options is to a batch: its layout and its translator's options.
 * @param {any} set */
function batchOptions({ run, placed, alone, processors = 1, frameFallback = 0, checked = true,
    hostFeatures, ...options })
{
    const own = run === undefined ? ownLayout({ ramSize: RAM, processors, ramBase: PAGE })
        : ownLayout({ ramSize: RAM, processors, ramBase: 0, stateAt: RAM });
    const flat = run === undefined ? own : flatLayout(inRun(own, run));
    const layout = placed ? placedLayout(alone ? flat : sharedLayout(flat)) : flat;
    assert.equal(layout.placed === true, placed === true);
    return { layout, features: hostFeatures,
        options: { ...options, flat: run !== undefined }, job: { frameFallback, checked } };
}

/** The regions of an image as a translator's thread is asked for them: formed there again from the
 * image's pages with what the run saw of their indirect calls - callees, none, or nothing yet.
 * @param {Uint8Array} code @param {number[]} entries @param {any} form @param {boolean} copies */
function relinkOf(code, entries, form, copies){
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
        return relinkJob(region, { entryTop: 0, copies, targets }, {});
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

/** A process of one executor, as a game's: placed, its state and tables in its own range. */
const ALONE = [0, FrameFallback.TABLE, FrameFallback.STACK, FrameFallback.FIXED].map(frameFallback=>
    ({ ...RUN_OPTIONS[0], frameFallback, placed: true, alone: true }));
const RUNS = [...RUN_OPTIONS, ...ALONE];

const pages = Math.ceil(PLACE_BYTES / 65536) + 1;
const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });

/** @type {any[]} */ ([...OPTIONS, ...RUNS]).forEach((set, which)=>{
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

test('regions formed in a translator, their calls predicted and noted: the same modules', ()=>{
    let [taken, predicted, cold, regions] = [0, 0, 0, 0];
    for (const set of [...RUN_OPTIONS, ALONE[0]])
    {
        const { layout, features, options } = batchOptions(set);
        const form = formOptionsOf(/** @type {any} */ (DEFAULTS), layout);
        const under = { ...options, profileCalls: true, place: true, resume: true,
            trapPort: 0xb077, memory: { shared: true, maxPages: 16384 } };
        for (const { file, code, entries } of [coldProgram(), ...images(32, 40)])
        {
            for (const copies of [false, true])
            {
                const asked = relinkOf(code, entries, form, copies);
                predicted += asked.predicted;
                cold += asked.cold;
                regions += entries.length;
                emitFirstBy(null);
                const wanted = relinkBatch(asked.relink, layout, features, under);
                const rows = structuredClone(wanted.rows);
                const module = Buffer.from(wanted.module);
                const { emitter, told } = rustEmitter(memory, 1024);
                emitFirstBy(emitter);
                const got = relinkBatch(asked.relink, layout, features, under);
                emitFirstBy(null);
                assert.ok(module.equals(got.module), `${file}: the module`);
                assert.deepEqual(got.rows, rows, `${file}: the rows`);
                taken += told.taken.regions;
                assert.ok(file !== 'cold' || told.taken.regions === 1, 'the cold branch\'s region');
            }
        }
    }
    assert.ok(predicted > 100 && cold > 0, `${predicted} predicted, ${cold} left as cold`);
    assert.ok(taken >= LEAST * regions, `${taken} of ${regions} taken`);
});

/** Each program the same with the Rust asked first, and every one taken.
 * @param {((floats?: boolean) => { module: Buffer, rows: any, bodies: any })[]} asked
 * @param {{ module: Buffer, rows: any, bodies: any }[]} wanted  the JavaScript's own */
function sameByRust(asked, wanted){
    const { emitter, told } = rustEmitter(memory, 1024);
    emitFirstBy(emitter);
    try
    {
        asked.forEach((emit, seed)=>{
            const { module, rows, bodies } = emit();
            assert.ok(module.equals(wanted[seed].module), `seed ${seed + 1}: the module`);
            assert.deepEqual(rows, wanted[seed].rows, `seed ${seed + 1}: the rows`);
            assert.deepEqual(bodies, wanted[seed].bodies, `seed ${seed + 1}: the bodies`);
        });
    }
    finally
    {
        emitFirstBy(null);
    }
    assert.deepEqual([...told.why], []);
    assert.equal(told.taken.regions, asked.length);
}

/** What a set of options asks that is the JavaScript's alone: exact x87 state, an interrupt word. */
const SEEDED = /** @type {any[]} */ ([...OPTIONS, ...RUNS])
    .filter(({ precise, processors = 1 })=>!precise && processors === 1);

test('seeded x87 programs, entered at any top under each precision: every one taken, the same',
    ()=>{
        const sets = SEEDED.map(batchOptions);
        const precisions = /** @type {const} */ (['mixed', 'wide', 'narrow', 'narrow', undefined]);
        const met = new Set();
        const asked = Array.from({ length: X87_SEEDS }, (_, seed)=>{
            const code = integerProgram(seed + 1, undefined, 0.3 + seed % 7 * 0.1);
            const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
            region.blocks.forEach(({ instructions })=>instructions.forEach(({ op })=>
                op[0] === 'f' && met.add(op)));
            const { layout, features, options, job } = sets[seed % sets.length];
            return (floats = seed % 4 > 0)=>{
                const { module, rows, bodies } = emitBatch([{ region, ...job,
                    copies: seed % 2 === 0, entryTop: (seed >> 1) % 8, checked: seed % 3 === 0,
                    precision: precisions[seed % 5], floats }], layout, features, options);
                return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
            };
        });
        emitFirstBy(null);
        const wanted = asked.map(emit=>emit());
        // Else the arithmetic in floats was asked for and never met: it needs a stack in order.
        const inFloats = asked.filter((emit, seed)=>
            !emit(false).module.equals(wanted[seed].module)).length;
        assert.ok(inFloats > X87_SEEDS / 8, `${inFloats} programs compute in floats`);
        sameByRust(asked, wanted);
        assert.ok(met.size >= 80, `${met.size} of the x87's operations met`);
    });

test('seeded SSE programs, on hosts of either NaN and either kind: every one taken, the same', ()=>{
    // What a processor's own NaN and its loads of a lane decide (`owesLoads` in simd.js).
    const hosts = [{ defaultNaNNegative: true }, { defaultNaNNegative: false },
        { defaultNaNNegative: false, armHost: false }];
    const sets = SEEDED.map(batchOptions);
    const met = new Set();
    const asked = Array.from({ length: SIMD_SEEDS }, (_, seed)=>{
        const code = integerProgram(seed + 1, undefined, seed % 5 === 0 ? 0.2 : 0,
            0.3 + seed % 7 * 0.1);
        const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
        region.blocks.forEach(({ instructions })=>instructions.forEach(({ op })=>met.add(op)));
        const { layout, features, options, job } = sets[seed % sets.length];
        return ()=>{
            const { module, rows, bodies } = emitBatch([{ region, ...job, copies: seed % 2 === 0,
                entryTop: 0, checked: true }], layout, { ...features, simd: true, tailCalls: true,
                ...hosts[seed % hosts.length] }, options);
            return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
        };
    });
    emitFirstBy(null);
    sameByRust(asked, asked.map(emit=>emit()));
    assert.deepEqual(VECTOR_OPS.filter(op=>!met.has(op)), []);
});
