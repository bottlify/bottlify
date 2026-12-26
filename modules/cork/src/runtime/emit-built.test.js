/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MODE_64 } from '../decode/decoder.js';
import { buildHelpersModule } from '../emit/helpers.js';
import { enterRegion } from '../emit/module.js';
import { mathImports } from '../emit/math-imports.js';
import { random } from '../testing/seeded-pieces.js';
import { formRegion } from '../region.js';
import { RecordWords, readAnswer, readRequest, writeAnswer, writeRequest }
    from './batch-record.js';
import { emitRegion } from '../emit/region.js';
import { beginModule } from './built-module.js';
import { emitBatch, relinkBatch } from './emit-built.js';
import { emitBatchBy, relinkPages } from './emit-jobs.js';
import { relinkJob } from './relink-job.js';
import { frameTableOf, nullFrameOf, ownLayout, pageFlagsAt, pagesFor, placedLayout,
    sharedLayout, tablesSize } from './layout.js';
import { PageFlag } from './pages.js';
import { mapFrame, markFrameClosed } from '@bottlify/cellar';
import { RANGE_IMPORT } from '../wasm/encoder.js';
import { resultsOf } from '../testing/batch-results.fixture.js';

const FEATURES = { simd: true, tailCalls: true, defaultNaNNegative: false };
const OPTIONS = { hash: true, place: true, trapPort: 0xb077, profileCalls: true };
const FORM = { maxBlocks: 128, maxBytes: 8192, leafCalls: true };
const BASE = 0x401000;
const layout = ownLayout({ ramSize: 16 << 20, hashSlots: 1 << 16 });

/**
 * A relink of the regions at a benchmark program's first block starts, over a
 * copy of its pages, as the runtime posts one.
 *
 * @param {string} name @param {number} count
 */
function relinkOf(name, count){
    const image = readFileSync(new URL(`../../bench/micro/images/${name}.bin`,
        import.meta.url));
    /** @type {Map<number, Uint8Array>} */
    const pages = new Map();
    for (let at = 0; at < image.length; at += 4096)
    {
        const page = new Uint8Array(4096);
        page.set(image.subarray(at, at + 4096));
        pages.set((BASE + at) >>> 12, page);
    }
    const read = (/** @type {number} */ address)=>image[address - BASE] ?? 0;
    const translatable = (/** @type {number} */ address)=>pages.has(address >>> 12);
    // The program's regions as a run meets them: its entry, then wherever
    // their blocks lead, the calls' callees and returns among them.
    /** @type {{ entry: number, entryTop: number, hash: string }[]} */
    const jobs = [];
    const queue = [BASE];
    const seen = new Set(queue);
    while (queue.length > 0 && jobs.length < count)
    {
        const entry = /** @type {number} */ (queue.shift());
        const region = formRegion(read, entry, { ...FORM, translatable });
        jobs.push({ entry, entryTop: 0, hash: region.hash });
        for (const block of region.blocks)
        {
            for (const target of [...block.exit.targets, block.exit.next])
            {
                if (!seen.has(target) && translatable(target))
                {
                    seen.add(target);
                    queue.push(target);
                }
            }
        }
    }
    return { jobs, pages: [...pages], form: FORM };
}

test('a region whose bytes changed is formed again and answered changed', ()=>{
    const relink = relinkOf('crc-x87', 4);
    const pages = relink.pages.map(([page, bytes])=>
        /** @type {[number, Uint8Array]} */ ([page, bytes.slice()]));
    const [, first] = /** @type {[number, Uint8Array]} */ (pages[0]);
    // The entry's own first instruction, rewritten as a `nop`.
    first[BASE & 0xfff] = 0x90;
    const changed = relinkBatch({ ...relink, pages }, layout, FEATURES, OPTIONS);
    assert.deepEqual(resultsOf(changed)[0], { ok: false, message: 'changed' });
    // Its arm of the module is left empty: every other job keeps its place, the one its
    // table index is taken from (the last region holds the entry's block too).
    assert.deepEqual(resultsOf(changed).map(one=>(one.ok ? one.region.exportName : one.message)),
        ['changed', 'r1', 'r2', 'changed']);
    const exported = WebAssembly.Module.exports(new WebAssembly.Module(changed.module.slice()));
    assert.ok(exported.some(({ name })=>name === 'arms'));
});

test('a region formed through an import slot is formed the same on the worker', ()=>{
    // call dword [slot]; ret -- the slot, on a data page of its own, holds a leaf that
    // the call is formed into (mov eax, 1; ret). The worker forms from copies of the pages
    // read: the slot's page must be among them, or its read answers 0 there, nothing is
    // predicted and the region hashes apart ('changed'). A write to it drops nothing.
    const code = BASE;
    const slot = BASE + 0x2000;
    const leaf = BASE + 0x3000;
    /** @type {Map<number, Uint8Array>} */
    const memory = new Map([code, slot, leaf].map(at=>[at >>> 12, new Uint8Array(4096)]));
    const put = (/** @type {number} */ at, /** @type {number[]} */ bytes)=>
        /** @type {Uint8Array} */ (memory.get(at >>> 12)).set(bytes, at & 0xfff);
    put(code, [0xff, 0x15, ...new Uint8Array(Uint32Array.of(slot).buffer), 0xc3]);
    put(slot, [...new Uint8Array(Uint32Array.of(leaf).buffer)]);
    put(leaf, [0xb8, 1, 0, 0, 0, 0xc3]);
    const read = (/** @type {number} */ address)=>memory.get(address >>> 12)?.[address & 0xfff]
        ?? 0;
    const region = formRegion(read, code, { ...FORM, translatable: ()=>true });
    assert.ok(region.blocks.some(block=>block.start === leaf), 'the leaf is formed in');
    assert.ok(region.reads?.has(slot >>> 12), 'the slot\'s page is among the pages read');
    assert.ok(!region.pages.has(slot >>> 12), 'and not among those a write to drops it');
    const pages = [...(region.reads ?? [])].map(page=>/** @type {[number, Uint8Array]} */ (
        [page, /** @type {Uint8Array} */ (memory.get(page)).slice()]));
    const built = relinkBatch({ jobs: [{ entry: code, entryTop: 0, hash: region.hash }], pages,
        formable: [...region.pages], form: FORM }, layout, FEATURES, OPTIONS);
    assert.equal(resultsOf(built)[0].ok, true, JSON.stringify(resultsOf(built)[0]));
});

test('every region is formed the same on the worker from its own pages alone', ()=>{
    // The runtime sends the worker copies of the pages forming read and the regions' own
    // pages to form over: from them alone the worker forms every region as it was formed.
    for (const name of ['load-x87', 'game-x87', 'crc-x87'])
    {
        const relink = relinkOf(name, 40);
        const all = new Map(relink.pages);
        const read = (/** @type {number} */ address)=>all.get(address >>> 12)?.[address & 0xfff]
            ?? 0;
        for (const job of relink.jobs)
        {
            const region = formRegion(read, job.entry, { ...FORM,
                translatable: address=>all.has(address >>> 12) });
            const own = [...(region.reads ?? [])].filter(page=>all.has(page)).map(page=>
                /** @type {[number, Uint8Array]} */ ([page, /** @type {Uint8Array} */ (
                    all.get(page))]));
            const built = relinkBatch({ jobs: [job], pages: own, formable: [...region.pages],
                form: FORM }, layout, FEATURES, OPTIONS);
            assert.equal(resultsOf(built)[0].ok, true, `${name} at ${job.entry.toString(16)}`);
        }
    }
});

test('a region formed again on a worker is the region the runtime formed, wherever forming'
    + ' looked', ()=>{
    // 0x401000: call [0x403000]; ret -- the slot names a small function on a
    // page of its own, 0x402000: ret. Forming looks at the callee where it is
    // code it may form, and a region already at its most blocks takes none of
    // it: the callee's page is in no block. A prediction with no callee formed
    // in would leave the region at every call, so the call stays a wasm call
    // as one nothing predicted is, and a worker told only the region's own
    // pages forms the same region.
    const form = { ...FORM, maxBlocks: 1 };
    /** @type {Map<number, Uint8Array>} */
    const pages = new Map([
        [0x401, [0xff, 0x15, 0x00, 0x30, 0x40, 0x00, 0xc3]],
        [0x402, [0xc3]],
        [0x403, [0x00, 0x20, 0x40, 0x00]],
    ].map(([page, bytes])=>{
        const copy = new Uint8Array(4096);
        copy.set(/** @type {number[]} */ (bytes));
        const at = /** @type {number} */ (page);
        return [at, copy];
    }));
    const read = (/** @type {number} */ address)=>pages.get(address >>> 12)?.[address & 0xfff] ?? 0;
    const region = formRegion(read, 0x401000, { ...form,
        translatable: address=>pages.has(address >>> 12) });
    assert.ok(region.blocks.every(block=>!block.exit.predicted), 'no call is predicted');
    assert.ok(!region.pages.has(0x402), 'and the callee\'s page is none of the region\'s');
    const relink = (/** @type {number[]} */ formable)=>relinkBatch({
        jobs: [{ entry: 0x401000, entryTop: 0, hash: region.hash }],
        pages: [...(region.reads ?? region.pages)].map(page=>[page,
            /** @type {Uint8Array} */ (pages.get(page))]),
        formable, form,
    }, layout, FEATURES, OPTIONS);
    assert.deepEqual(resultsOf(relink([...(region.formable ?? [])])).map(one=>one.ok), [true],
        'told every page forming was told it may form on');
    assert.deepEqual(resultsOf(relink([...region.pages])).map(one=>one.ok), [true],
        'told only the pages of its code');
    // With room for the callee it is formed in, and its page is the region's.
    const roomy = formRegion(read, 0x401000, { ...FORM,
        translatable: address=>pages.has(address >>> 12) });
    assert.ok(roomy.blocks.some(block=>block.exit.predicted), 'the call is predicted');
    assert.ok(roomy.pages.has(0x402));
});

test('regions of one batch are formed on the worker over each one\'s own pages, not all of'
    + ' theirs', ()=>{
    // 0x401000: nop; jmp 0x402000, formed where 0x402 may not be formed on from it (a page
    // of stubs, which holds only regions entered there); 0x402000: ret, entered there, on
    // its own page. Batched together, the first told the pages both may form on went on
    // into the second's page, its hash was not the runtime's, and its entry was answered
    // `changed` - barren for good, its bytes never written.
    /** @type {Map<number, Uint8Array>} */
    const pages = new Map([[0x401, [0x90, 0xe9, 0xfa, 0x0f, 0x00, 0x00]], [0x402, [0xc3]]]
        .map(([page, bytes])=>{
            const copy = new Uint8Array(4096);
            copy.set(/** @type {number[]} */ (bytes));
            const at = /** @type {number} */ (page);
            return [at, copy];
        }));
    const read = (/** @type {number} */ address)=>pages.get(address >>> 12)?.[address & 0xfff] ?? 0;
    const jump = formRegion(read, 0x401000, { ...FORM,
        translatable: address=>address >>> 12 === 0x401 });
    const stub = formRegion(read, 0x402000, { ...FORM,
        translatable: address=>address >>> 12 === 0x402 });
    assert.ok(!jump.pages.has(0x402), 'the jump\'s region stops at the stub page');
    const built = relinkBatch({
        jobs: [{ entry: 0x401000, entryTop: 0, hash: jump.hash, formable: [...jump.pages] },
            { entry: 0x402000, entryTop: 0, hash: stub.hash, formable: [...stub.pages] }],
        pages: [...pages], form: FORM,
    }, layout, FEATURES, OPTIONS);
    assert.deepEqual(resultsOf(built).map(one=>(one.ok ? 'ok' : one.message)), ['ok', 'ok']);
});

test('a relink formed where the pages lie in the guest\'s memory makes the module copies of'
    + ' them make; a page past the memory reads as zeros, as its copy did', ()=>{
    for (const name of ['load-x87', 'vcall-x87'])
    {
        const relink = relinkOf(name, 24);
        const at = 0x10000;
        const last = Math.max(...relink.pages.map(([page])=>page));
        // The memory ends a page short of the last one: read there as zeros, the
        // copy of which is a page of zeros.
        const memory = new Uint8Array(at + last * 4096);
        for (const [page, bytes] of relink.pages)
        {
            if (page < last)
            {
                memory.set(bytes, at + page * 4096);
            }
        }
        const copies = relink.pages.map(([page, bytes])=>
            /** @type {[number, Uint8Array]} */ ([page, page < last ? bytes : new Uint8Array(4096)]));
        const copied = relinkBatch({ ...relink, pages: copies }, layout, FEATURES, OPTIONS);
        const { pages, ...rest } = relink;
        const ram = relinkPages(memory.buffer, { ...layout, ramBase: at },
            pages.map(([page])=>page));
        const inPlace = relinkBatch({ ...rest, ram }, layout, FEATURES, OPTIONS);
        assert.ok(resultsOf(inPlace).length > 0);
        assert.deepEqual(resultsOf(inPlace).map(result=>result.ok),
            resultsOf(copied).map(result=>result.ok), name);
        assert.deepEqual(inPlace.module, copied.module, `${name}: the same bytes`);
    }
});

// A process's translations are made for its range at 0, its instances given where it lies
// (`placedLayout`): the layout and the bytes are the same wherever the
// run put the range. That every address of the range reads its place is the corpus's to
// judge (`emit/corpus-placed-N.itest.js`).
test('the translation of a process is the same wherever its range lies', ()=>{
    /** A process's layouts with its range at `stateAt`: one executor's, several's shared.
     * @param {number} stateAt */
    const layoutsAt = stateAt=>{
        const options = { ramSize: 64 << 20, ramBase: 0, stateAt, hashSlots: 1 << 16 };
        return [ownLayout(options), sharedLayout(ownLayout({ ...options, processors: 2 }))];
    };
    const elsewhere = layoutsAt(0x2350000);
    const relink = relinkOf('load-x87', 24);
    layoutsAt(0x1230000).forEach((process, k)=>{
        const placed = placedLayout(process);
        const there = placedLayout(elsewhere[k]);
        assert.equal(placed.id, there.id, 'one layout');
        const made = relinkBatch(relink, placed, FEATURES, OPTIONS).module;
        assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(
            /** @type {Uint8Array<ArrayBuffer>} */ (made)))
            .find(one=>one.kind === 'global'),
        { module: RANGE_IMPORT.module, name: RANGE_IMPORT.field, kind: 'global' },
        'its first global where the range lies');
        assert.deepEqual(relinkBatch(relink, there, FEATURES, OPTIONS).module, made);
    });
});

test('a relink reads mapped code through the live tables even for a placed emission layout', ()=>{
    const live = ownLayout({ ramSize: 4 << 20, ramBase: 0, stateAt: 4 << 20,
        hashSlots: 1 << 16 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(live, tablesSize(live)) });
    const table = frameTableOf(memory, live);
    const empty = nullFrameOf(live);
    mapFrame(table, empty, 3, 0x50000);
    const bytes = new Uint8Array(memory.buffer);
    const entry = 0x31000;
    const page = entry >>> 12;
    const frame = 0x51000;
    bytes[entry] = 0xc3;
    bytes[frame] = 0xf4;
    const region = formRegion(address=>bytes[frame + address - entry], entry,
        { ...FORM, translatable: address=>address >>> 12 === page });
    const request = { jobs: [{ entry, entryTop: 0, hash: region.hash }], form: FORM };
    const ram = relinkPages(memory.buffer, live, [page]);
    for (const emit of [live, placedLayout(live), placedLayout(sharedLayout(live))])
    {
        const direct = relinkBatch({ ...request, ram }, emit, FEATURES);
        const copied = relinkBatch({ ...request, pages: [[page,
            bytes.subarray(frame, frame + 4096)]] }, emit, FEATURES);
        assert.equal(resultsOf(direct)[0].ok, true);
        assert.deepEqual(direct.module, copied.module);
    }
    bytes[pageFlagsAt(live) + page] = PageFlag.INACCESSIBLE;
    markFrameClosed(table, empty, 3, true);
    const closed = relinkBatch({ ...request, ram }, placedLayout(live), FEATURES);
    assert.equal(resultsOf(closed)[0].ok, false);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded ${bits}-bit relinks execute alike from copied pages, in place and across a`
        + ' worker', ()=>{
        const next = random(0xb077 + bits);
        const state = ownLayout({ bits, ramSize: 1 << 20 });
        const form = { ...FORM, mode: bits === 64 ? MODE_64 : undefined };
        const entry = 0x2000;
        const page = entry >>> 12;
        const data = 0x5000;
        const code = new Uint8Array(4096);
        const words = new RecordWords(new Float64Array(256));
        const pages = pagesFor(state, tablesSize(state));
        const memory = new WebAssembly.Memory({ initial: pages });
        const shared = new SharedArrayBuffer(memory.buffer.byteLength);
        const bytes = new Uint8Array(memory.buffer);
        const helpers = new WebAssembly.Instance(new WebAssembly.Module(
            buildHelpersModule(state).slice()), { env: { memory } }).exports;
        const env = { memory, ...helpers, ...mathImports(), trap: ()=>0, rdtsc: ()=>0 };
        /** @param {import('./emit-jobs.js').BuiltBatch} built */
        const run = built=>{
            bytes.fill(0);
            bytes.set(code, state.ramBase + entry);
            const result = resultsOf(built)[0];
            assert.ok(result.ok);
            const instance = new WebAssembly.Instance(new WebAssembly.Module(built.module.slice()),
                { env });
            const fn = /** @type {import('./entries.js').Entry['fn']} */ (instance.exports.r0);
            const exit = enterRegion(fn, result.region.labels[1], 1000,
                new DataView(memory.buffer), state);
            assert.ok(bytes[state.ramBase + data] || bytes[state.ramBase + data + 1]);
            return { exit, memory: bytes.slice() };
        };
        for (let i = 0; i < 12; i++)
        {
            // mov edi, data; mov eax, seed; mov ecx, count; loop over arithmetic
            // and a store through edi, then halt.
            const word = ()=>Math.floor(next() * 256);
            code.set([0xbf, 0, 0x50, 0, 0, 0xb8, word(), word(), word(), word(),
                0xb9, 2 + word() % 30, 0, 0, 0, next() < 0.5 ? 0x05 : 0x35,
                word(), word(), word(), word(), 0x89, 0x07, 0xff, 0xc9, 0x75, 0xf5, 0xf4]);
            const region = formRegion(at=>code[at - entry], entry, form);
            const { hash } = region;
            const job = { entry, hash, entryTop: 0, copies: i % 2 === 0, formable: [page] };
            /** @type {Parameters<typeof relinkBatch>[0]} */
            const batch = { jobs: [job], form, pages: [[page, code]] };
            const fresh = relinkBatch(batch, state, FEATURES);
            const owned = emitBatch([{ region, entryTop: 0, copies: job.copies }], state, FEATURES);
            assert.deepEqual(fresh.module, owned.module);
            assert.deepEqual(resultsOf(fresh), resultsOf(owned));
            const ram = relinkPages(shared, state, [page]);
            new Uint8Array(shared).set(code, state.ramBase + entry);
            const live = { jobs: [job], form, ram };
            const taken = relinkBatch(live, state, FEATURES);
            const request = structuredClone(writeRequest(words, { id: i,
                relink: i % 2 ? batch : live }));
            const across = relinkBatch(readRequest(words, request, form).relink, state, FEATURES);
            const { batch: reply } = readAnswer(words, structuredClone(writeAnswer(words,
                { id: i, batch: across })));
            for (const one of [taken, reply])
            {
                assert.deepEqual(one.module, fresh.module);
                assert.deepEqual(resultsOf(one), resultsOf(fresh));
            }
            assert.deepEqual(run(taken), run(fresh));
        }
    });
}

test('regions formed in shared memory see the same bytes as copied pages across jobs and reused'
    + ' scratch', ()=>{
    const memory = new Uint8Array(new SharedArrayBuffer(2 << 20));
    const pages = [0, 1, 17, 33];
    const next = random(413);
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        const state = ownLayout({ bits, ramSize: memory.length, ramBase: 0 });
        const ram = relinkPages(memory.buffer, state, pages);
        const form = { ...FORM, mode: bits === 64 ? MODE_64 : undefined };
        const jobs = [];
        for (const entry of [4090, 17 * 4096, 33 * 4096])
        {
            for (let i = 0; i < 2048; i++)
            {
                memory[entry + i] = next() < 0.5 ? 0x90 : 0xf8;
            }
            memory[entry + 2048] = 0xf4;
            const { hash } = formRegion(address=>memory[address], entry, form);
            jobs.push({ entry, entryTop: 0, hash });
        }
        const copied = relinkBatch({ jobs, form, pages: pages.map(page=>
            [page, memory.slice(page * 4096, (page + 1) * 4096)]) }, state, FEATURES, OPTIONS);
        const shared = relinkBatch({ jobs, form, ram }, state, FEATURES, OPTIONS);
        assert.ok(resultsOf(shared).every(r=>r.ok));
        assert.deepEqual(shared.module, copied.module);
        assert.deepEqual(resultsOf(shared), resultsOf(copied));

        // A writer may change the same address between two jobs of one batch.
        const entry = jobs[0].entry;
        const before = memory[entry];
        memory[entry] = 0xf4;
        const changed = formRegion(address=>memory[address], entry, form);
        memory[entry] = before;
        assert.notEqual(changed.hash, jobs[0].hash);
        const pair = [jobs[0], { entry, entryTop: 0, hash: changed.hash }];
        const mixed = relinkBatch({ jobs: pair, form, ram }, state, FEATURES, {
            progress(index){
                if (index === 1)
                {
                    memory[entry] = 0xf4;
                }
            },
        });
        assert.ok(resultsOf(mixed)[0].ok && resultsOf(mixed)[1].ok);
    }
});

test('a store with the watch off emits the same bytes', ()=>{
    const code = [0x89, 0x07, 0xf4];
    const jobs = [{ region: formRegion(at=>code[at - BASE] ?? 0, BASE), entryTop: 0 }];
    const plain = emitBatch(jobs, layout, FEATURES, OPTIONS);
    const armed = emitBatch(jobs, layout, FEATURES, { ...OPTIONS, watchWrites: true });
    assert.notDeepEqual(armed.module, plain.module);
    const off = emitBatch(jobs, layout, FEATURES, { ...OPTIONS, watchWrites: false });
    assert.deepEqual(off.module, plain.module);
});

test('a batch says the options its functions were emitted under: alike for the same, across'
    + ' batches and a relink, and another for each that changes the code', ()=>{
    const region = formRegion(at=>[0x40, 0xf4][at - 0x1000] ?? 0xf4, 0x1000, {});
    const state = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16 });
    /** @param {object} [options] @param {object} [given] */
    const said = (options = {}, given = {})=>emitBatch([{ region, entryTop: 0 }], state,
        { ...FEATURES, ...given }, { hash: true, ...options }).options;
    const own = said();
    assert.match(own, /^[0-9a-f]{16}$/);
    assert.equal(said({ timings: true }), own, 'one that changes no code');
    const { module, options } = relinkBatch({ jobs: [relinkJob(region, { entryTop: 0 }, {})],
        form: { maxBlocks: 128 }, pages: [[1, Uint8Array.from({ length: 4096 },
            (_, i)=>[0x40, 0xf4][i] ?? 0xf4)]] }, state, FEATURES, { hash: true });
    assert.ok(module.length > 0);
    assert.equal(options, own);
    const others = [said({ looseStacks: true }), said({ checkReads: true }),
        said({ precise: true }), said({ atomic: true }), said({ hash: false }),
        said({ leaveOut: ['x'] }), said({}, { tailCalls: false })];
    assert.equal(new Set([own, ...others]).size, others.length + 1);
});

test('an answer that is the next batch\'s too says what one of its own does', ()=>{
    const all = [relinkOf('calls4096-order-x87', 24), relinkOf('crc-x87', 12)];
    const next = random(0x6e);
    /** @type {{ stands: any, was: any }[]} */
    const own = [];
    let changed = 0, longer = 0;
    for (let round = 0; round < 24; round++)
    {
        const { jobs, ...rest } = all[round % 2];
        const from = Math.floor(next() * jobs.length);
        // Longer and shorter, some of bytes that changed, their rows with a text.
        const asked = { ...rest, jobs: jobs.slice(from, from + 1 + Math.floor(next() * 12))
            .map(job=>(next() < 0.2 ? { ...job, hash: '0123456789abcdef' } : job)) };
        const wanted = relinkBatch(asked, layout, FEATURES, OPTIONS);
        const got = relinkBatch(asked, layout, FEATURES, { ...OPTIONS, kept: true });
        assert.deepEqual(resultsOf(got), resultsOf(wanted), `round ${round}`);
        assert.ok(Buffer.from(got.module).equals(wanted.module), `round ${round}: the module`);
        const bodies = (/** @type {typeof got} */ of)=>of.bodies?.items.slice(0, of.bodies.length);
        assert.deepEqual(bodies(got), bodies(wanted));
        assert.deepEqual([got.options, got.how], [wanted.options, wanted.how]);
        changed += resultsOf(wanted).filter(one=>!one.ok).length;
        longer += Number(got.rows.words.length > (got.rows.length ?? 0));
        own.push({ stands: wanted, was: structuredClone(wanted) });
    }
    assert.ok(changed > 10 && longer > 10, `${changed} changed, ${longer} in longer words`);
    // One of its own is nobody else's, whatever was asked since.
    own.forEach(({ stands, was })=>assert.deepEqual(structuredClone(stands), was));
});

test('a region the emitter fails on after putting functions in leaves none of them', ()=>{
    const jobs = [0x40, 0x41, 0x42].map(op=>({ entryTop: 0,
        region: formRegion(at=>[op, 0xf4][at - 0x1000] ?? 0xf4, 0x1000, {}) }));
    /** @type {typeof emitRegion} */
    const failing = (context, region, told)=>{
        const made = emitRegion(context, region, told);
        if (region === jobs[1].region)
        {
            throw new Error('cut');
        }
        return made;
    };
    const { module } = emitBatchBy({ emitRegion: failing, beginModule }, jobs, layout, FEATURES,
        OPTIONS);
    assert.deepEqual(module, emitBatch([jobs[0], null, jobs[2]], layout, FEATURES, OPTIONS).module);
});
