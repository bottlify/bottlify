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
import { enterRegion, mathImports } from '../emit/region.js';
import { random } from '../testing/seeded-pieces.js';
import { formRegion } from '../region.js';
import { readAnswer, readRequest, writeAnswer, writeRequest } from './batch-record.js';
import { emitBatch, relinkBatch, relinkJob, relinkPages } from './emit-built.js';
import { keptEmitCache } from './kept.js';
import { frameTableOf, nullFrameOf, ownLayout, pageFlagsAt, pagesFor, placedLayout,
    sharedLayout, tablesSize } from './layout.js';
import { PageFlag } from './pages.js';
import { mapFrame, markFrameClosed } from '@bottlify/cellar';
import { RANGE_IMPORT } from '../wasm/encoder.js';

const meter = await import('../../../../tools/bench/emit-probes.mjs');
const { relink: measured } = await meter.probes();

const FEATURES = { simd: true, tailCalls: true, defaultNaNNegative: false };
const OPTIONS = { hash: true, place: true, trapPort: 0xb077, profileCalls: true };
const FORM = { maxBlocks: 128, maxBytes: 8192, leafCalls: true };
const BASE = 0x401000;
const layout = ownLayout({ ramSize: 16 << 20, hashSlots: 1 << 16 });

/** The functions kept over a space with room for all, as the run's cache keeps them. */
const roomyCache = ()=>{
    /** @type {Map<string, Uint8Array>} */
    const bodies = new Map();
    return keptEmitCache({
        with: (name, read)=>(bodies.has(name) ? read(/** @type {Uint8Array} */ (bodies.get(name)))
            : undefined),
        put: (name, bytes)=>Boolean(bodies.set(name, bytes)),
    });
};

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

test('a relink takes the functions a batch emitted before, the same bytes as emitting'
    + ' them again', ()=>{
    const relink = relinkOf('load-x87', 24);
    const fresh = relinkBatch(relink, layout, FEATURES, OPTIONS);
    const cache = roomyCache();
    const first = relinkBatch(relink, layout, FEATURES, OPTIONS, cache);
    assert.equal(cache.hits, 0);
    assert.deepEqual(first.module, fresh.module);
    // The same regions again, in another order and fewer of them: every one a hit.
    const again = { ...relink, jobs: [...relink.jobs].reverse().slice(0, 20) };
    const kept = relinkBatch(again, layout, FEATURES, OPTIONS, cache);
    assert.equal(cache.hits, 20);
    const emitted = relinkBatch(again, layout, FEATURES, OPTIONS);
    assert.deepEqual(kept.module, emitted.module);
    assert.deepEqual(kept.results, emitted.results);
    // Emitted for other options, the function is another one.
    const wide = relinkBatch(again, layout, FEATURES, { ...OPTIONS, wide: true }, cache);
    assert.equal(cache.hits, 20);
    assert.deepEqual(wide.module,
        relinkBatch(again, layout, FEATURES, { ...OPTIONS, wide: true }).module);
});

test('a region with copies is taken again as its two functions, renumbered where they land,'
    + ' the same bytes as emitting them again', ()=>{
    const relink = relinkOf('sort-x87', 120);
    const cache = roomyCache();
    let groups = 0;
    const keep = cache.keep;
    cache.keep = (key, shape, kept)=>{
        if (kept.functions.length > 1)
        {
            assert.equal(kept.body.length, kept.functions[0][3]);
            assert.equal(kept.second?.length, kept.functions[1][3]);
            groups++;
        }
        keep(key, shape, kept);
    };
    const few = { ...relink, jobs: relink.jobs.slice(0, 24) };
    relinkBatch(few, layout, FEATURES, OPTIONS, cache);
    assert.ok(groups >= 10, `${groups} regions with copies kept`);
    // Their functions land first, in another order, and past a hundred others, where an
    // index takes another number of bytes.
    for (const jobs of [[...few.jobs].reverse(), [...relink.jobs.slice(24), ...few.jobs]])
    {
        const again = { ...relink, jobs };
        const hits = cache.hits;
        const kept = relinkBatch(again, layout, FEATURES, OPTIONS, cache);
        assert.ok(cache.hits - hits >= few.jobs.length);
        const emitted = relinkBatch(again, layout, FEATURES, OPTIONS);
        assert.deepEqual(kept.module, emitted.module);
        assert.deepEqual(kept.results, emitted.results);
    }
});

test('a relink says of every region whether its function was taken from the run\'s cache,'
    + ' and why not', ()=>{
    const relink = relinkOf('sort-x87', 12);
    const count = relink.jobs.length;
    /** @param {string[]} how */
    const only = how=>[...new Set(how)];
    const cache = roomyCache();
    const first = relinkBatch(relink, layout, FEATURES, OPTIONS, cache);
    assert.deepEqual(only(first.keptHow), ['emitted: never emitted in this run']);
    assert.ok(first.keptAs.every(as=>/^\S+ \S+$/.test(as)), first.keptAs.join());
    const kept = first.keptAs;
    assert.deepEqual(relinkBatch({ ...relink, kept }, layout, FEATURES, OPTIONS, cache).keptHow,
        new Array(count).fill('taken'));
    const wide = relinkBatch({ ...relink, kept }, layout, FEATURES, { ...OPTIONS, wide: true },
        cache);
    assert.deepEqual(only(wide.keptHow), ['emitted: context differs']);
    const checked = { ...relink, kept, jobs: relink.jobs.map(job=>({ ...job, checked: true })) };
    assert.deepEqual(only(relinkBatch(checked, layout, FEATURES, OPTIONS, cache).keptHow),
        ['emitted: job differs']);
    assert.deepEqual(only(relinkBatch({ ...relink, kept }, layout, FEATURES, OPTIONS,
        roomyCache()).keptHow), ['emitted: gone from the run\'s cache']);
    const bare = relinkBatch(relink, layout, FEATURES, OPTIONS);
    assert.deepEqual(only(bare.keptAs), ['!no run cache']);
    assert.deepEqual(only(bare.keptHow), ['emitted: no run cache']);
    assert.deepEqual(only(relinkBatch({ ...relink, kept: bare.keptAs }, layout, FEATURES, OPTIONS,
        roomyCache()).keptHow), ['emitted: not kept: no run cache']);
    // A region whose bytes changed is answered so, and keeps where its function was.
    const pages = relink.pages.map(([page, bytes])=>
        /** @type {[number, Uint8Array]} */ ([page, bytes.slice()]));
    pages[0][1][BASE & 0xfff] = 0x90;
    const changed = relinkBatch({ ...relink, pages, kept }, layout, FEATURES, OPTIONS, cache);
    assert.equal(changed.keptHow[0], 'emitted: changed');
    assert.equal(changed.keptAs[0], kept[0]);
});

test('a job that asks the emitter for anything else takes no other job\'s function', ()=>{
    const relink = relinkOf('game-x87', 6);
    const cache = roomyCache();
    relinkBatch(relink, layout, FEATURES, OPTIONS, cache);
    const checked = { ...relink, jobs: relink.jobs.map(job=>({ ...job, checked: true })) };
    const kept = relinkBatch(checked, layout, FEATURES, OPTIONS, cache);
    assert.equal(cache.hits, 0);
    assert.deepEqual(kept.module, relinkBatch(checked, layout, FEATURES, OPTIONS).module);
    relinkBatch(checked, layout, FEATURES, OPTIONS, cache);
    assert.equal(cache.hits, relink.jobs.length);
});

test('a region whose bytes changed is formed again and answered changed, whatever the'
    + ' cache holds', ()=>{
    const relink = relinkOf('crc-x87', 4);
    const cache = roomyCache();
    relinkBatch(relink, layout, FEATURES, OPTIONS, cache);
    const pages = relink.pages.map(([page, bytes])=>
        /** @type {[number, Uint8Array]} */ ([page, bytes.slice()]));
    const [, first] = /** @type {[number, Uint8Array]} */ (pages[0]);
    // The entry's own first instruction, rewritten as a `nop`.
    first[BASE & 0xfff] = 0x90;
    const changed = relinkBatch({ ...relink, pages }, layout, FEATURES, OPTIONS, cache);
    assert.deepEqual(changed.results[0], { ok: false, message: 'changed' });
    // Its arm of the module is left empty: every other job keeps its place, the one its
    // table index is taken from (the last region holds the entry's block too).
    assert.deepEqual(changed.results.map(one=>(one.ok ? one.region.exportName : one.message)),
        ['changed', 'r1', 'r2', 'changed']);
    const exported = WebAssembly.Module.exports(new WebAssembly.Module(changed.module.slice()));
    assert.ok(exported.some(({ name })=>name === 'arms'));
});

test('a batch of formed regions and a relink of the same share what was emitted', ()=>{
    const relink = relinkOf('game-x87', 6);
    const byPage = new Map(relink.pages);
    const read = (/** @type {number} */ address)=>byPage.get(address >>> 12)?.[address & 0xfff]
        ?? 0;
    const translatable = (/** @type {number} */ address)=>byPage.has(address >>> 12);
    const cache = roomyCache();
    const jobs = relink.jobs.map(({ entry })=>({
        region: formRegion(read, entry, { ...FORM, translatable }), entryTop: 0,
    }));
    emitBatch(jobs, layout, FEATURES, OPTIONS, cache);
    const relinked = relinkBatch(relink, layout, FEATURES, OPTIONS, cache);
    assert.equal(cache.hits, jobs.length);
    assert.deepEqual(relinked.module, relinkBatch(relink, layout, FEATURES, OPTIONS).module);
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
    assert.equal(built.results[0].ok, true, JSON.stringify(built.results[0]));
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
            assert.equal(built.results[0].ok, true, `${name} at ${job.entry.toString(16)}`);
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
    assert.deepEqual(relink([...(region.formable ?? [])]).results.map(one=>one.ok), [true],
        'told every page forming was told it may form on');
    assert.deepEqual(relink([...region.pages]).results.map(one=>one.ok), [true],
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
    assert.deepEqual(built.results.map(one=>(one.ok ? 'ok' : one.message)), ['ok', 'ok']);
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
        assert.ok(inPlace.results.length > 0);
        assert.deepEqual(inPlace.results.map(result=>result.ok),
            copied.results.map(result=>result.ok), name);
        assert.deepEqual(inPlace.module, copied.module, `${name}: the same bytes`);
    }
});

// A process's translations are made for its range at 0, its instances given where it lies
// (`placedLayout`): the layout, the bytes and the kept functions are the same wherever the
// run put the range. That every address of the range reads its place is the corpus's to
// judge (`emit/corpus-placed.itest.js`).
test('the translation of a process and its kept functions are the same wherever its range lies',
    ()=>{
        /** A process's layouts with its range at `stateAt`: one executor's, several's shared.
         * @param {number} stateAt */
        const layoutsAt = stateAt=>{
            const options = { ramSize: 64 << 20, ramBase: 0, stateAt, hashSlots: 1 << 16 };
            return [ownLayout(options), sharedLayout(ownLayout({ ...options, processors: 2 }))];
        };
        const elsewhere = layoutsAt(0x2350000);
        const relink = relinkOf('load-x87', 24);
        const again = { ...relink, jobs: [...relink.jobs].reverse().slice(0, 20) };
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
            const cache = roomyCache();
            relinkBatch(relink, placed, FEATURES, OPTIONS, cache);
            const kept = relinkBatch(again, there, FEATURES, OPTIONS, cache);
            assert.equal(cache.hits, 20, 'kept where the range lay elsewhere');
            assert.deepEqual(kept.module, relinkBatch(again, there, FEATURES, OPTIONS).module,
                'kept as made');
        });
    });

test('a function kept is read from the module being built, not copied for the cache', ()=>{
    const relink = relinkOf('load-x87', 4);
    /** @type {Uint8Array[]} */
    const bodies = [];
    const cache = roomyCache();
    const keep = cache.keep;
    cache.keep = (key, shape, kept)=>{
        bodies.push(kept.body);
        if (kept.functions.length === 2)
        {
            assert.ok(kept.second);
            bodies.push(kept.second);
        }
        keep(key, shape, kept);
    };
    relinkBatch(relink, layout, FEATURES, OPTIONS, cache);
    assert.ok(bodies.length > 0, 'functions kept');
    for (const body of bodies)
    {
        assert.ok(body.buffer.byteLength > body.length, 'a view of the builder\'s buffer');
    }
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
        assert.equal(direct.results[0].ok, true);
        assert.deepEqual(direct.module, copied.module);
    }
    const cache = roomyCache();
    const batch = { ...request, ram };
    measured(batch, live, FEATURES, {}, cache);
    const before = meter.formMs;
    measured(batch, live, FEATURES, {}, cache);
    assert.equal(meter.formMs, before);
    bytes[pageFlagsAt(live) + page] = PageFlag.NO_EXECUTE;
    const restricted = measured(batch, live, FEATURES, {}, cache);
    assert.ok(meter.formMs > before);
    assert.equal(cache.hits, 1);
    assert.deepEqual(restricted.module, relinkBatch(batch, live, FEATURES).module);
    bytes[pageFlagsAt(live) + page] = PageFlag.INACCESSIBLE;
    markFrameClosed(table, empty, 3, true);
    const closed = relinkBatch({ ...request, ram }, placedLayout(live), FEATURES);
    assert.equal(closed.results[0].ok, false);
});

test('a cache hit reaches the builder during the loan, with no detached body copy', ()=>{
    const relink = relinkOf('load-x87', 4);
    /** @type {Map<string, Uint8Array>} */
    const storage = new Map();
    const cache = keptEmitCache({
        with(name, read){
            const bytes = storage.get(name);
            if (!bytes)
            {
                return undefined;
            }
            bytes.slice = ()=>assert.fail('copied the cached function');
            try
            {
                return read(bytes);
            }
            finally
            {
                bytes.fill(0);
            }
        },
        put: (name, bytes)=>Boolean(storage.set(name, bytes)),
    });
    const first = relinkBatch(relink, layout, FEATURES, OPTIONS, cache);
    assert.ok(storage.size > 0);
    const next = relinkBatch(relink, layout, FEATURES, OPTIONS, cache);
    assert.equal(cache.hits, relink.jobs.length);
    assert.deepEqual(next.results, first.results);
    assert.deepEqual(next.module, first.module);
    assert.ok([...storage.values()].every(bytes=>bytes.every(byte=>byte === 0)));
});

test('verified kept functions need no forming on relink', ()=>{
    const batch = relinkOf('load-x87', 20);
    const cache = roomyCache();
    const before = meter.formMs;
    const first = measured(batch, layout, FEATURES, OPTIONS, cache);
    const formed = meter.formMs;
    assert.ok(formed > before);
    const again = measured(batch, layout, FEATURES, OPTIONS, cache);
    assert.equal(cache.hits, 20);
    assert.deepEqual(again.module, first.module);
    assert.equal(meter.formMs - formed, 0);
});

for (const change of ['byte', 'permission', 'stop', 'switch base', 'prediction', 'form', 'emit'])
{
    test(`a changed ${change} makes the relink form and emit again`, ()=>{
        // A leaf inspected but left out by the block limit. Its bytes and permission
        // matter to forming even though neither changes the caller's hash.
        const page = BASE >>> 12;
        const code = new Uint8Array(4096);
        code.set([0xe8, 0xfb, 0x0f, 0, 0, 0xc3]);
        const leaf = new Uint8Array(4096);
        leaf.set([0xb8, 1, 0, 0, 0, 0xc3]);
        const form = { ...FORM, maxBlocks: 1 };
        const region = formRegion(at=>at < BASE + 4096 ? code[at - BASE] : leaf[at & 4095],
            BASE, form);
        assert.ok(region.reads?.has(page + 1) && !region.pages.has(page + 1));
        /** @type {import('./emit-built.js').RelinkJob} */
        const job = { entry: BASE, entryTop: 0, hash: region.hash, formable: [page, page + 1] };
        /** @type {Parameters<typeof relinkBatch>[0]} */
        const batch = { jobs: [job], pages: [[page, code], [page + 1, leaf]], form };
        const cache = roomyCache();
        assert.ok(measured(batch, layout, FEATURES, OPTIONS, cache).results[0].ok);
        const options = { ...OPTIONS };
        switch (change)
        {
            case 'byte': leaf[1]++; break;
            case 'permission': job.formable = [page]; break;
            case 'stop': job.stops = [BASE + 4096]; break;
            case 'switch base': job.bases = [[1, BASE]]; break;
            case 'prediction': job.targets = [[BASE, [BASE + 4096]]]; break;
            case 'form': form.leafCalls = false; break;
            case 'emit': options.profileCalls = false; break;
        }
        const before = meter.formMs;
        const next = measured(batch, layout, FEATURES, options, cache);
        assert.ok(meter.formMs > before);
        const fresh = relinkBatch(batch, layout, FEATURES, options);
        assert.ok(fresh.results[0].ok);
        assert.deepEqual(next.results, fresh.results);
        assert.deepEqual(next.module, fresh.module);
        assert.equal(cache.hits, 0);
        assert.ok(next.keptHow[0].startsWith('emitted:'));
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded ${bits}-bit relinks execute alike with and without forming`, ()=>{
        const next = random(0xb077 + bits);
        const state = ownLayout({ bits, ramSize: 1 << 20 });
        const form = { ...FORM, mode: bits === 64 ? MODE_64 : undefined };
        const entry = 0x2000;
        const page = entry >>> 12;
        const data = 0x5000;
        const code = new Uint8Array(4096);
        const words = new Float64Array(256);
        const cache = roomyCache();
        const pages = pagesFor(state, tablesSize(state));
        const memory = new WebAssembly.Memory({ initial: pages });
        const shared = new SharedArrayBuffer(memory.buffer.byteLength);
        const bytes = new Uint8Array(memory.buffer);
        const helpers = new WebAssembly.Instance(new WebAssembly.Module(
            buildHelpersModule(state).slice()), { env: { memory } }).exports;
        const env = { memory, ...helpers, ...mathImports(), trap: ()=>0, rdtsc: ()=>0 };
        /** @param {import('./emit-built.js').BuiltBatch} built */
        const run = built=>{
            bytes.fill(0);
            bytes.set(code, state.ramBase + entry);
            const result = built.results[0];
            assert.ok(result.ok);
            const instance = new WebAssembly.Instance(new WebAssembly.Module(built.module.slice()),
                { env });
            const fn = /** @type {import('./entries.js').Entry['fn']} */ (instance.exports.r0);
            const exit = enterRegion(fn, result.region.labels[0][1], 1000,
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
            assert.deepEqual(fresh.results, owned.results);
            const ram = relinkPages(shared, state, [page]);
            new Uint8Array(shared).set(code, state.ramBase + entry);
            const live = { jobs: [job], form, ram };
            measured(i % 2 ? live : batch, state, FEATURES, {}, cache);
            const before = meter.formMs;
            const taken = measured(i % 2 ? batch : live, state, FEATURES, {}, cache);
            const request = structuredClone(writeRequest(words, i % 2 ? batch : live));
            const replay = measured(readRequest(words, request, form), state, FEATURES, {}, cache);
            const reply = readAnswer(words, structuredClone(writeAnswer(words, replay, [])));
            assert.deepEqual(reply.batch.results, taken.results);
            assert.deepEqual(reply.batch.module, taken.module);
            assert.deepEqual(reply.batch.keptHow, taken.keptHow);
            assert.equal(meter.formMs, before);
            assert.deepEqual(taken.keptHow, ['taken']);
            assert.deepEqual(taken.module, fresh.module);
            assert.deepEqual(taken.results, fresh.results);
            assert.deepEqual(run(taken), run(fresh));
        }
    });
}

test('shared misses see the same bytes as copied pages across jobs and reused scratch', ()=>{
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
        const shared = relinkBatch({ jobs, form, ram }, state, FEATURES, OPTIONS, roomyCache());
        assert.ok(shared.results.every(r=>r.ok));
        assert.deepEqual(shared.module, copied.module);
        assert.deepEqual(shared.results, copied.results);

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
        }, roomyCache());
        assert.ok(mixed.results[0].ok && mixed.results[1].ok);
    }
});

test('a store with the watch off emits the same bytes and shares no watched function', ()=>{
    const code = [0x89, 0x07, 0xf4];
    const jobs = [{ region: formRegion(at=>code[at - BASE] ?? 0, BASE), entryTop: 0 }];
    const cache = roomyCache();
    const plain = emitBatch(jobs, layout, FEATURES, OPTIONS, cache);
    const armed = emitBatch(jobs, layout, FEATURES, { ...OPTIONS, watchWrites: true }, cache);
    assert.equal(cache.hits, 0);
    assert.notDeepEqual(armed.module, plain.module);
    const off = emitBatch(jobs, layout, FEATURES, { ...OPTIONS, watchWrites: false }, cache);
    assert.equal(cache.hits, 1);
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
    const others = [said({ looseStacks: true }), said({ checkReads: true }), said({ flat: true }),
        said({ precise: true }), said({ atomic: true }), said({ hash: false }),
        said({ leaveOut: ['x'] }), said({}, { tailCalls: false })];
    assert.equal(new Set([own, ...others]).size, others.length + 1);
});
