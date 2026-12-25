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
import { batchesOf, compareRoom } from '../../../tools/lib/two-emitters.mjs';
import { rustEmitter } from './emit-rust-regions.js';
import { copyLoopOf } from './emit/copy-loop.js';
import { emitFirstBy } from './emit/region.js';
import { formRegion } from './region.js';
import { emitBatch } from './runtime/emit-built.js';
import { batchOptions, LEAST, memory, SETS } from './testing/emit-rust.fixture.js';
import { MMX_OPS, VECTOR_OPS, integerProgram } from './testing/integer-programs.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

/** Regions a batch, as one of a loading program has. */
const BATCH = 4;
const SEEDS = 200;
/** Programs with the x87's instructions among them. */
const X87_SEEDS = 1500;
/** Programs with string instructions: enough that each form is met. */
const STRING_SEEDS = 4000;
/** Programs with SSE's: enough that each operation is met. */
const SIMD_SEEDS = 3000;
/** Programs with MMX's. */
const MMX_SEEDS = 2000;

before(placeTestWorkspace);

/** The regions, formed once: emitting changes nothing of them. */
function regionsOf(){
    const own = Array.from({ length: SEEDS }, (_, seed)=>({
        code: integerProgram(seed + 1, undefined, 0, seed % 2 / 3),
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
            // What it has no code for whole: exact x87 state.
            const none = set.precise === true;
            const taken = told.taken.regions;
            assert.ok(none ? taken === 0 : taken >= LEAST * regions.length,
                `${taken} of ${regions.length} taken`);
        }
    });
});

test('where the Rust runs out of room the region is the JavaScript\'s, and the next is whole', ()=>{
    /** What an emitter with so much room takes and leaves. @type {number[][]} */
    const met = [];
    const batches = [...batchesOf(32, { regions: 6, sequences: 0 })].filter((_, k)=>k % 7 === 0);
    for (const batch of batches)
    {
        const { differences, refused } = compareRoom(emitBatch, (bytes, run)=>{
            const { emitter, told } = rustEmitter(memory, 1024, { room: bytes });
            emitFirstBy(emitter);
            try
            {
                run();
            }
            finally
            {
                emitFirstBy(null);
            }
            met.push([told.taken.regions, told.why.get('room') ?? 0]);
            assert.ok(![...told.why.keys()].some(why=>why.startsWith('fault')), [...told.why.keys()]
                .join(', '));
        }, batch, [150 << 10, 200 << 10, 300 << 10, 512 << 10]);
        assert.deepEqual(differences, []);
        assert.equal(refused, 0);
    }
    const sum = (/** @type {number} */ k)=>met.reduce((all, one)=>all + one[k], 0);
    assert.ok(sum(0) > 0 && sum(1) > 0, `${sum(0)} taken, ${sum(1)} out of room`);
});

/** Each program the same with the Rust asked first, and every one taken but the locked.
 * @param {((floats?: boolean) => { module: Buffer, rows: any, bodies: any })[]} asked
 * @param {{ module: Buffer, rows: any, bodies: any }[]} wanted  the JavaScript's own
 * @param {number} locked  programs left to the JavaScript for a locked instruction */
function sameByRust(asked, wanted, locked){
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
    assert.ok([...told.why.keys()].every(why=>locked > 0 && why.startsWith('form: ')),
        [...told.why].join());
    assert.equal(told.taken.regions, asked.length - locked);
}

/** Exact x87 state is the JavaScript's alone. */
const SEEDED = SETS.filter(({ precise })=>!precise);

/** Whether a region has a locked instruction among several executors: the JavaScript's alone.
 * @param {{ atomic?: boolean }} options @param {import('./region.js').Region} region */
const asksLock = (options, region)=>options.atomic === true
    && region.blocks.some(({ instructions })=>instructions.some(({ op, prefixes, operands })=>
        operands.some(({ kind })=>kind === 'mem') && (prefixes.lock || op === 'xchg')));

test('seeded x87 programs, entered at any top under each precision: every one taken, the same',
    ()=>{
        const sets = SEEDED.map(batchOptions);
        const precisions = /** @type {const} */ (['mixed', 'wide', 'narrow', 'narrow', undefined]);
        const met = new Set();
        let locked = 0;
        const asked = Array.from({ length: X87_SEEDS }, (_, seed)=>{
            const code = integerProgram(seed + 1, undefined, 0.3 + seed % 7 * 0.1,
                seed % 3 * 0.1);
            const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
            region.blocks.forEach(({ instructions })=>instructions.forEach(({ op })=>
                op[0] === 'f' && met.add(op)));
            const { layout, features, options, job } = sets[seed % sets.length];
            locked += Number(asksLock(options, region));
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
        sameByRust(asked, wanted, locked);
        assert.ok(met.size >= 84, `${met.size} of the x87's operations met`);
    });

test('seeded SSE programs, on hosts of either NaN and either kind: every one taken, the same', ()=>{
    // What a processor's own NaN and its loads of a lane decide (`owesLoads` in simd.js).
    const hosts = [{ defaultNaNNegative: true }, { defaultNaNNegative: false },
        { defaultNaNNegative: false, armHost: false },
        { defaultNaNNegative: false, armHost: true }];
    const sets = SEEDED.map(batchOptions);
    const met = new Set();
    let locked = 0;
    const asked = Array.from({ length: SIMD_SEEDS }, (_, seed)=>{
        const code = integerProgram(seed + 1, undefined, seed % 5 === 0 ? 0.2 : 0,
            seed % 4 === 0 ? 0.2 : 0, 0.3 + seed % 7 * 0.1);
        const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
        region.blocks.forEach(({ instructions })=>instructions.forEach(({ op })=>met.add(op)));
        const { layout, features, options, job } = sets[seed % sets.length];
        locked += Number(asksLock(options, region));
        return ()=>{
            const { module, rows, bodies } = emitBatch([{ region, ...job, copies: seed % 2 === 0,
                entryTop: 0, checked: true }], layout, { ...features, simd: true, tailCalls: true,
                ...hosts[seed % hosts.length] }, options);
            return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
        };
    });
    emitFirstBy(null);
    sameByRust(asked, asked.map(emit=>emit()), locked);
    assert.deepEqual(VECTOR_OPS.filter(op=>!met.has(op)), []);
});

test('seeded MMX programs, alone and beside the x87\'s and SSE\'s: every one taken, the same', ()=>{
    const sets = SEEDED.map(batchOptions);
    const met = new Set();
    let both = 0;
    let locked = 0;
    const asked = Array.from({ length: MMX_SEEDS }, (_, seed)=>{
        // Few beside much x87 code: an `emms` with no MMX register in the region.
        const code = integerProgram(seed + 1, undefined, [0, 0.3, 0.75][seed % 3],
            seed % 4 === 0 ? 0.2 : 0, seed % 5 === 0 ? 0.3 : 0, [0.3, 0.6, 0.06][seed % 3]);
        const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
        const all = region.blocks.flatMap(({ instructions })=>instructions);
        all.forEach(({ op })=>met.add(op));
        both += Number(all.some(({ op })=>/^f/.test(op))
            && all.some(({ operands })=>operands.some(({ kind })=>kind === 'mm')));
        const { layout, features, options, job } = sets[seed % sets.length];
        locked += Number(asksLock(options, region));
        return ()=>{
            const { module, rows, bodies } = emitBatch([{ region, ...job, copies: seed % 2 === 0,
                entryTop: (seed >> 1) % 8, checked: seed % 5 < 2, floats: true,
                precision: seed % 2 ? 'narrow' : 'mixed' }], layout, features, options);
            return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
        };
    });
    emitFirstBy(null);
    sameByRust(asked, asked.map(emit=>emit()), locked);
    assert.deepEqual(MMX_OPS.filter(op=>!met.has(op)), []);
    assert.ok(both > MMX_SEEDS / 4, `${both} programs with both of the registers' views`);
});

test('seeded string programs: each form, those done at once and the loops made of them', ()=>{
    const hosts = [{ defaultNaNNegative: true }, { defaultNaNNegative: false, armHost: true }];
    const sets = SEEDED.map(batchOptions);
    /** What was met, by how many programs. @type {Map<string, number>} */
    const met = new Map();
    let locked = 0;
    const asked = Array.from({ length: STRING_SEEDS }, (_, seed)=>{
        const code = integerProgram(seed + 1, undefined, seed % 5 === 0 ? 0.2 : 0,
            seed % 4 === 0 ? 0.2 : 0, seed % 7 === 0 ? 0.2 : 0, 0, 0.2 + seed % 5 * 0.15);
        const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
        const seen = new Set(region.blocks.flatMap(block=>[
            ...copyLoopOf(block) === null ? [] : ['a copy loop'],
            ...block.instructions.filter(({ op })=>/^(movs|stos|lods|scas|cmps)$/.test(op))
                .map(({ op, size, prefixes: { rep, repne, segment } })=>`${rep ? 'rep ' : repne
                    ? 'repne ' : ''}${op} ${size}${segment === 4 ? ' fs' : ''}`)]));
        seen.forEach(form=>met.set(form, (met.get(form) ?? 0) + 1));
        const { layout, features, options, job } = sets[seed % sets.length];
        locked += Number(asksLock(options, region));
        return ()=>{
            const { module, rows, bodies } = emitBatch([{ region, ...job, copies: seed % 2 === 0,
                entryTop: 0, checked: true }], layout, { ...features,
                ...hosts[seed % hosts.length] }, options);
            return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
        };
    });
    emitFirstBy(null);
    sameByRust(asked, asked.map(emit=>emit()), locked);
    const every = ['movs', 'stos', 'lods', 'scas', 'cmps'].flatMap(op=>[1, 2, 4].flatMap(size=>
        ['', 'rep ', 'repne '].map(prefix=>`${prefix}${op} ${size}`)));
    assert.deepEqual([...every, 'a copy loop', 'rep movs 4 fs', 'lods 1 fs', 'rep cmps 1 fs']
        .filter(form=>!met.has(form)), []);
});
