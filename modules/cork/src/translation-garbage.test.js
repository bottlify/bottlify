/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What translating makes of garbage, a byte count an instruction: a game's level load
 * forms and emits thousands of regions, and what each leaves behind is collected on the
 * thread that runs the program or on the translator's. Measured on the benchmark's own
 * images, the 32-bit and the 64-bit build, every function a direct call names formed
 * from its entry, by what the heap grew and its collections freed
 * (`tools/fixtures/allocation.mjs`); each bound sits a little above what the stage makes
 * now, and below what it made before its records were shared or reused. Decoding: an instruction's
 * record, its operands and prefixes; forming: the regions, sharing what forming found
 * (`formShared`) as a batch's regions do; emitting: their functions, in batches as a
 * translator worker emits them; relinking: what a worker makes of a job, its region
 * formed into the worker's own records and emitted; scouting: what the thread that runs
 * the program forms, without records, to know a region by; first: the same on a translator,
 * told what ran.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { allocationPerCall, bytesPerCall, heapPerCall } from '../../../tools/fixtures/allocation.mjs';
import { decode, MODE_64 } from './decode/decoder.js';
import { placeWorkspace, releaseWorkspace } from './emit/workspace.js';
import { formRegion, formShared, instructionCount, REGION_BLOCKS, releaseBlocks }
    from './region.js';
import { emitBatch, relinkBatch, relinkJob, relinkPages } from './runtime/emit-built.js';
import { formBatch } from './runtime/first-batch.js';
import { ownLayout, pagesFor, tablesSize } from './runtime/layout.js';
import { summaryOf, trackedAt } from './runtime/summary.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';
import { rowOk } from './runtime/batch-rows.js';

const BASE = 0x400000;
const IMAGE_BYTES = 0x40000;
/** Features fixed rather than probed, as the emitted-bytes test fixes them. */
const FEATURES = { simd: true, tailCalls: true, defaultNaNNegative: false };
/** A translator worker's batch, at most (`translators.js`), and the regions emitted. */
const BATCH = 32;
const EMITTED = 4 * BATCH;
/**
 * What each stage may make an instruction, by image: the most of a dozen runs, three at a
 * time, and a twentieth (Node 24.22.3, x64).
 */
const BOUNDS = {
    x87: { decode: 204, first: 51, form: 328, emit: 110, relink: 135, scout: 53 },
    x64: { decode: 210, first: 59, form: 345, emit: 126, relink: 159, scout: 58 },
};

/**
 * A benchmark image loaded at its base: its bytes, its code's span, and the entries of
 * the functions its direct calls name (aligned as its compiler aligns a function).
 *
 * @param {'x87' | 'x64'} variant
 */
function imageOf(variant){
    const file = readFileSync(new URL(`../bench/bin/bench-${variant}.exe`, import.meta.url));
    const header = file.readUInt32LE(0x3c);
    const sections = file.readUInt16LE(header + 6);
    const image = new Uint8Array(IMAGE_BYTES);
    let text = [0, 0];
    for (let at = header + 24 + file.readUInt16LE(header + 20), i = 0; i < sections;
        i++, at += 40)
    {
        const address = file.readUInt32LE(at + 12);
        const raw = file.readUInt32LE(at + 20);
        const size = file.readUInt32LE(at + 16);
        if (address + size <= image.length)
        {
            image.set(file.subarray(raw, raw + size), address);
        }
        if (file.toString('latin1', at, at + 5) === '.text')
        {
            text = [BASE + address, BASE + address + file.readUInt32LE(at + 8)];
        }
    }
    const read = (/** @type {number} */ address)=>image[address - BASE] ?? 0;
    /** @type {Set<number>} */
    const entries = new Set();
    for (let at = text[0]; at < text[1] - 5; at++)
    {
        const target = (at + 5 + (read(at + 1) | read(at + 2) << 8 | read(at + 3) << 16
            | read(at + 4) << 24)) >>> 0;
        if (read(at) === 0xe8 && target >= text[0] && target < text[1] && (target & 15) === 0)
        {
            entries.add(target);
        }
    }
    const translatable = (/** @type {number} */ address)=>address >= text[0] && address < text[1];
    const wide = variant === 'x64';
    const mode = wide ? MODE_64 : undefined;
    const regions = [...entries].sort((a, b)=>a - b)
        .map(entry=>formRegion(read, entry, { translatable, mode }));
    return { read, translatable, mode, wide, regions, instructions: countOf(regions) };
}

/** @param {import('./region.js').Region[]} regions */
const countOf = regions=>regions.reduce((sum, { blocks })=>sum
    + blocks.reduce((more, { instructions })=>more + instructions.length, 0), 0);

/** Whether the code at an address ran, for the tests. @param {number} address */
const didRun = address=>(Math.imul(address >>> 2, 0x9e3779b1) >>> 8) % 5 > 1;

/**
 * An image in a guest's memory, asked for by the batch as the engine asks a translator.
 * @param {(address: number) => number} read @param {boolean} wide
 * @param {import('./region.js').Region[]} regions
 */
function batchesOf(read, wide, regions){
    const layout = ownLayout({ ramSize: 16 << 20, hashSlots: 1 << 12,
        ...wide ? { ramBase: 0, bits: 64 } : {} });
    const count = pagesFor(layout, tablesSize(layout));
    const memory = new WebAssembly.Memory({ initial: count, maximum: count, shared: true });
    const bytes = new Uint8Array(memory.buffer);
    for (let at = 0; at < IMAGE_BYTES; at++)
    {
        bytes[layout.ramBase + BASE + at] = read(BASE + at);
    }
    const seen = new Uint8Array(new SharedArrayBuffer(1 << 20));
    for (let at = 0; at < seen.length; at++)
    {
        seen[at] = didRun(BASE + at * 4) ? 1 : 0;
    }
    const entries = regions.map(({ entry })=>entry);
    const ram = relinkPages(memory.buffer, layout, []);
    const ask = (/** @type {number} */ from)=>formBatch({ ram,
        jobs: entries.slice(from, from + BATCH).map(entry=>({ entry, entryTop: 0, checked: false,
            precision: undefined, floats: undefined, frameFallback: undefined,
            ownWindows: false })),
        form: { maxBlocks: REGION_BLOCKS, ...wide ? { mode: MODE_64 } : {} },
        around: { buffer: seen.buffer, seen: { at: 0, mask: (1 << 20) - 1 }, stacks: null,
            claimed: null, held: null, stubs: [], most: BATCH,
            fresh: { checked: false, precision: undefined, floats: undefined,
                frameFallback: undefined, ownWindows: false } } });
    return { ask, entries };
}

// First of the file: lists an earlier test's emitter filled would hide one not emptied.
test('an emitter kept for the next region holds no memory of a run that is over', async()=>{
    setFlagsFromString('--expose_gc');
    const collect = runInNewContext('gc');
    // call F; ret; F: add eax, 1; ret - a region with a guest call in it.
    const code = [0xe8, 1, 0, 0, 0, 0xc3, 0x83, 0xc0, 1, 0xc3];
    const ran = ()=>{
        const memory = new SharedArrayBuffer(1 << 20);
        placeWorkspace(memory, 0, memory.byteLength, ()=>{
            throw new Error('grew');
        }, ()=>{});
        const region = formRegion(address=>code[address - 0x1000] ?? 0, 0x1000, {});
        emitBatch([{ region, entryTop: 0 }], ownLayout({ ramSize: 1 << 20 }), FEATURES,
            { hash: true, callReturn: true });
        releaseWorkspace();
        return new WeakRef(memory);
    };
    try
    {
        const memory = ran();
        for (let round = 0; round < 10 && memory.deref() !== undefined; round++)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
            collect();
        }
        assert.equal(memory.deref(), undefined);
    }
    finally
    {
        await placeTestWorkspace();
    }
});

for (const variant of /** @type {const} */ (['x87', 'x64']))
{
    const { read, translatable, mode, wide, regions, instructions } = imageOf(variant);
    const perInstruction = (/** @type {number} */ perRegion)=>perRegion * regions.length
        / instructions;

    const bound = BOUNDS[variant];

    test(`decoding an instruction of the ${variant} image makes at most ${bound.decode} bytes`,
        async t=>{
            const at = regions.flatMap(({ blocks })=>blocks.flatMap(block=>block.instructions
                .filter(instruction=>instruction.op !== 'crt').map(instruction=>instruction.eip)));
            let next = 0;
            const bytes = await bytesPerCall(()=>{
                decode(read, at[next], mode);
                next = next + 1 === at.length ? 0 : next + 1;
            }, { calls: at.length });
            t.diagnostic(`${bytes.toFixed(0)} bytes an instruction`);
            assert.ok(bytes < bound.decode, `${bytes.toFixed(0)} bytes an instruction`);
        });

    test(`forming the ${variant} image's regions first, as a translator does, makes at most `
        + `${bound.first} bytes an instruction`, async t=>{
        // Whole batches over the guest's memory, told what ran, with their summaries and jobs.
        const { ask, entries } = batchesOf(read, wide, regions);
        let made = 0;
        for (let at = 0; at < entries.length; at += BATCH)
        {
            for (const first of ask(at).firsts)
            {
                made += 'none' in first ? 0 : formRegion(read, first.entry, { translatable, mode,
                    ran: didRun, stops: first.stops, records: false }).blocks
                    .reduce((sum, block)=>sum + instructionCount(block), 0);
            }
        }
        const batches = Math.ceil(entries.length / BATCH);
        let next = 0;
        const bytes = await heapPerCall(()=>{
            ask(next * BATCH);
            next = next + 1 === batches ? 0 : next + 1;
        }, { calls: batches });
        const each = bytes * batches / made;
        t.diagnostic(`${each.toFixed(0)} bytes an instruction`);
        assert.ok(each < bound.first, `${each.toFixed(0)} bytes an instruction`);
    });

    test(`a region of the ${variant} image read before the next is formed is as one kept`, ()=>{
        /** With what it has none of said too, as a kept record says it.
         * @param {import('./region.js').SwitchTable | undefined} table */
        const tableOf = table=>table && { entrySize: undefined, before: undefined, ...table };
        const lists = (/** @type {import('./region.js').Region} */ one)=>({
            entry: one.entry, hash: one.hash, bytes: one.bytes, full: one.full, moved: one.moved,
            entries: [...one.entries], stops: one.stops && [...one.stops], bases: one.bases,
            pages: [...one.pages], reads: [...one.reads ?? []], formable: [...one.formable ?? []],
            refused: [...one.refused], tables: one.tables?.map(tableOf),
            read: one.spans === undefined
                ? one.sources?.map(({ start, bytes })=>[start, bytes.length])
                : Array.from({ length: one.spans.count / 2 }, (_, i)=>[
                    /** @type {any} */ (one.spans).words[2 * i] >>> 0,
                    /** @type {any} */ (one.spans).words[2 * i + 1]]),
            summary: [...summaryOf(one, 0)],
            blocks: one.blocks.map(({ start, end, exit, first, count })=>
                ({ start, end, exit: { ...exit, targets: [...exit.targets],
                    table: tableOf(exit.table) }, first, count })) });
        for (const { entry } of regions)
        {
            for (const ran of [undefined, didRun])
            {
                const options = { translatable, mode, ran, records: false };
                const kept = lists(formRegion(read, entry, options));
                assert.deepEqual(lists(formRegion(read, entry, { ...options, once: true })), kept);
            }
        }
    });

    test(`forming the ${variant} image's regions makes at most ${bound.form} bytes an `
        + 'instruction', async t=>{
        let next = 0;
        /** @type {ReturnType<typeof formShared>} */
        let shared = formShared();
        const bytes = await bytesPerCall(()=>{
            if (next === 0)
            {
                shared = formShared();
            }
            formRegion(read, regions[next].entry, { translatable, mode, shared });
            next = next + 1 === regions.length ? 0 : next + 1;
        }, { calls: regions.length });
        t.diagnostic(`${perInstruction(bytes).toFixed(0)} bytes an instruction`);
        assert.ok(perInstruction(bytes) < bound.form,
            `${perInstruction(bytes).toFixed(0)} bytes an instruction`);
    });

    test(`emitting the ${variant} image's regions makes at most ${bound.emit} bytes an `
        + 'instruction', async t=>{
        const layout = ownLayout({ ramSize: 64 << 20,
            ...wide ? { ramBase: 0, bits: 64 } : {} });
            // The first batches alone: emitting is the slow stage, and these are a few
            // hundred functions of every kind the image has.
        const emitted = regions.slice(0, EMITTED);
        const batches = Math.ceil(emitted.length / BATCH);
        const made = countOf(emitted);
        let next = 0;
        // The heap alone: a batch collects garbage within itself, so no call of
        // it runs clear of a collection and its buffers cannot be read here -
        // the next test reads them a region at a time.
        const bytes = await heapPerCall(()=>{
            emitBatch(emitted.slice(next * BATCH, (next + 1) * BATCH)
                .map(region=>({ region, entryTop: 0 })), layout, FEATURES,
            { hash: true, trapPort: 0xb077, resume: true, callReturn: true });
            next = next + 1 === batches ? 0 : next + 1;
        }, { calls: batches });
        const perEmitted = bytes * batches / made;
        t.diagnostic(`${perEmitted.toFixed(0)} bytes an instruction`);
        assert.ok(perEmitted < bound.emit, `${perEmitted.toFixed(0)} bytes an instruction`);
    });

    test(`relinking the ${variant} image's regions makes at most ${bound.relink} bytes an `
        + 'instruction', async t=>{
        const layout = ownLayout({ ramSize: 64 << 20,
            ...wide ? { ramBase: 0, bits: 64 } : {} });
        /** @type {[number, Uint8Array][]} */
        const pages = Array.from({ length: IMAGE_BYTES / 4096 }, (_, i)=>[(BASE >>> 12) + i,
            Uint8Array.from({ length: 4096 }, (__, k)=>read(BASE + i * 4096 + k))]);
        const jobs = regions.map(region=>relinkJob(region,
            { entryTop: 0, checked: true, copies: false }, {}));
        const form = { maxBlocks: REGION_BLOCKS, mode };
        const batches = Math.floor(jobs.length / BATCH);
        let next = 0;
        // As the emitting above, a batch collects garbage within itself.
        const bytes = await heapPerCall(()=>{
            const { rows } = relinkBatch({ jobs: jobs.slice(next * BATCH, (next + 1) * BATCH),
                pages, form }, layout, FEATURES,
            { hash: true, trapPort: 0xb077, resume: true, callReturn: true });
            for (let row = 0; row < rows.count; row++)
            {
                assert.ok(rowOk(rows, row));
            }
            next = next + 1 === batches ? 0 : next + 1;
        }, { calls: batches });
        const perRelinked = bytes * batches / countOf(regions.slice(0, batches * BATCH));
        t.diagnostic(`${perRelinked.toFixed(0)} bytes an instruction`);
        assert.ok(perRelinked < bound.relink, `${perRelinked.toFixed(0)} bytes an instruction`);
    });

    test(`scouting the ${variant} image's regions makes at most ${bound.scout} bytes an `
        + 'instruction', async t=>{
        let next = 0;
        let shared = formShared();
        const bytes = await bytesPerCall(()=>{
            shared = next === 0 ? formShared() : shared;
            releaseBlocks(formRegion(read, regions[next].entry, { translatable, mode, shared,
                records: false }));
            next = next + 1 === regions.length ? 0 : next + 1;
        }, { calls: regions.length });
        t.diagnostic(`${perInstruction(bytes).toFixed(0)} bytes an instruction`);
        assert.ok(perInstruction(bytes) < bound.scout,
            `${perInstruction(bytes).toFixed(0)} bytes an instruction`);
    });

    test(`emitting one of the ${variant} image's regions makes no buffer but its module`,
        async t=>{
            const layout = ownLayout({ ramSize: 64 << 20,
                ...wide ? { ramBase: 0, bits: 64 } : {} });
            const emitted = regions.slice(0, EMITTED);
            /** @param {number} at */
            const emitOne = at=>emitBatch([{ region: emitted[at], entryTop: 0 }], layout, FEATURES,
                { hash: true, trapPort: 0xb077, resume: true, callReturn: true });
            // The module a call answers is what it is for: the buffers it may
            // make are that module's bytes, as they average over these regions.
            let modules = 0;
            for (let at = 0; at < emitted.length; at++)
            {
                modules += emitOne(at).module.buffer.byteLength;
            }
            const modulePerCall = modules / emitted.length;
            let next = 0;
            const { buffers } = await allocationPerCall(()=>{
                emitOne(next);
                next = next + 1 === emitted.length ? 0 : next + 1;
            }, { calls: emitted.length });
            t.diagnostic(`${buffers.toFixed(0)} buffer bytes a region beside its module of`
                + ` ${modulePerCall.toFixed(0)}`);
            assert.ok(buffers <= modulePerCall * 1.25, `${buffers.toFixed(0)} buffer bytes a region`
                + ` beside its module of ${modulePerCall.toFixed(0)}`);
        });
}

test('an emitter kept for the next region holds nothing of the last', async()=>{
    setFlagsFromString('--expose_gc');
    const collect = runInNewContext('gc');
    // mov ecx, 5; L: dec ecx; jnz L; ret
    const code = [0xb9, 5, 0, 0, 0, 0x49, 0x75, 0xfd, 0xc3];
    const emitted = ()=>{
        const region = formRegion(address=>code[address - 0x1000] ?? 0, 0x1000, {});
        const layout = ownLayout({ ramSize: 1 << 20 });
        emitBatch([{ region, entryTop: 0 }], layout, FEATURES, { hash: true });
        return [new WeakRef(region), new WeakRef(layout)];
    };
    const held = emitted();
    const left = ()=>held.filter(one=>one.deref() !== undefined).length;
    for (let round = 0; round < 10 && left() > 0; round++)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
        collect();
    }
    assert.equal(left(), 0);
});

test('a region done with holds none of the memory it was formed over', async()=>{
    setFlagsFromString('--expose-gc');
    const collect = /** @type {() => void} */ (runInNewContext('gc'));
    // fld1; fstp st(0); ret: x87, so that its stack is tracked and the last tracked is kept.
    const formed = ()=>{
        const memory = Uint8Array.from([0xd9, 0xe8, 0xdd, 0xd8, 0xc3]);
        const region = formRegion(address=>memory[address] ?? 0, 0,
            { records: false, once: true });
        assert.ok(region.spans !== undefined && summaryOf(region, 0).length > 0);
        trackedAt(region, 0);
        releaseBlocks(region);
        return new WeakRef(memory);
    };
    const held = formed();
    for (let round = 0; round < 10 && held.deref() !== undefined; round++)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
        collect();
    }
    assert.equal(held.deref(), undefined);
});

/** Vector code as a compiler writes it: moves, loads, a store, arithmetic whole and of one lane,
 * shuffles, a word out. The images above have next to none. */
const VECTORS = [0x0f, 0x28, 0xc1, 0x0f, 0x58, 0xc2, 0x0f, 0x59, 0xcb, 0x0f, 0x10, 0x03,
    0x0f, 0x11, 0x43, 0x10, 0xf3, 0x0f, 0x10, 0x4b, 0x04, 0xf3, 0x0f, 0x59, 0xc8,
    0x66, 0x0f, 0xfe, 0xc1, 0x0f, 0xc6, 0xc0, 0x1b, 0x66, 0x0f, 0x6f, 0xd1, 0x0f, 0x57, 0xdb,
    0x66, 0x0f, 0x70, 0xe0, 0x4e, 0x66, 0x0f, 0x7e, 0xc0, 0x66, 0x0f, 0xd4, 0xc1];

for (const [bits, most] of /** @type {const} */ ([[32, 244], [64, 244]]))
{
    test(`emitting ${bits}-bit vector code makes at most ${most} bytes an instruction`, async t=>{
        const code = [...VECTORS, ...VECTORS, ...VECTORS, ...VECTORS, 0xc3];
        const wide = bits === 64;
        const regions = Array.from({ length: BATCH }, (_, k)=>formRegion(
            address=>code[address - BASE - k * 0x1000] ?? 0, BASE + k * 0x1000,
            { mode: wide ? MODE_64 : undefined }));
        const layout = ownLayout({ ramSize: 64 << 20, ...wide ? { ramBase: 0, bits } : {} });
        const heap = await heapPerCall(()=>{
            emitBatch(regions.map(region=>({ region, entryTop: 0 })), layout, FEATURES,
                { hash: true, callReturn: true });
        }, { calls: 20 });
        const each = heap / countOf(regions);
        t.diagnostic(`${each.toFixed(0)} bytes an instruction`);
        assert.ok(each <= most, `${each.toFixed(0)} bytes an instruction`);
    });
}
