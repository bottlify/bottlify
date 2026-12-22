/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { createReader, openKeeper, reserveFlags } from '@bottlify/cellar';
import { cacheSpace } from '../../../core/src/layers/cache/module.js';
import { KEPT_OPTIONS, KEPT_SPACE } from '../../../core/src/layers/cpu/internal/store-relay.js';
import { opfsDisk } from '../../../core/src/layers/filesystem/internal/opfs-disk.js';
import { fakeOpfs } from '../../../core/src/layers/filesystem/internal/opfs.fixture.js';
import { formRegion } from '../region.js';
import { relinkBatch } from './emit-built.js';
import { entryOf, keptEmitCache, keptName, putAll, readEntry, readingSpace } from './kept.js';
import { ownLayout } from './layout.js';
import { machine, piece, translateUntil, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';

/** What the translator's functions ask of the cache, as a run's do. */
const KEPT = reserveFlags({ disk: 'never', idle: 'stay' });

const FEATURES = { simd: true, tailCalls: true, defaultNaNNegative: false };
const OPTIONS = { hash: true, place: true, trapPort: 0xb077, profileCalls: true };
const FORM = { maxBlocks: 128, maxBytes: 8192, leafCalls: true };
const BASE = 0x401000;
const PREFIX = 'cork/';
const layout = ownLayout({ ramSize: 16 << 20 });

/** @param {number} n @returns {import('./kept.js').KeptFunction} */
const kept = n=>({ functions: [[n % 7, [n, n + 1], [n], 64]], own: 0, calls: [],
    body: new Uint8Array(64).fill(n & 0xff), region: { labels: [[n, 0]], cut: [], entryTop: 0,
        closed: [], unsupported: [], refusals: [], relaxedReads: [], x87RelaxedReads: 0,
        instructions: n } });

/**
 * A run's cache as the core holds it: a keeper, the reader on its thread, and
 * the space cork keeps through (`cork/`, bodies that stay however long idle,
 * never on a disk); `join` hands another thread what it reads it over.
 *
 * @param {number} [budget]
 */
async function cellarOf(budget = 8 << 20){
    const keeper = await openKeeper({ budget, segmentBytes: 1 << 20 });
    const reader = createReader({ shared: keeper.shared,
        keeper: {
            ownThread: true,
            reserve: keeper.reserve,
            raise: name=>keeper.raise(name),
            raiseLater: name=>{
                keeper.raise(name);
            },
            drop: name=>{
                keeper.drop(name);
            },
        } });
    /** @type {import('./kept.js').KeptSpace} */
    const space = {
        with: (name, read)=>reader.with(PREFIX + name, read),
        put: (name, bytes)=>reader.put(PREFIX + name, bytes, KEPT),
    };
    return {
        keeper, reader, space,
        /** A reader of the same cache that asks the keeper nothing, as a worker's. */
        readOnly(){
            const other = createReader({ shared: keeper.shared,
                keeper: { ownThread: false, reserve: ()=>false, raise: ()=>false,
                    raiseLater(){}, drop(){} } });
            return readingSpace((name, read)=>other.with(PREFIX + name, read));
        },
        join: ()=>({ shared: keeper.shared }),
        close: ()=>keeper.close(),
    };
}

test('a kept function is handed back under its key and shape only, from any reader of the run',
    async()=>{
        const run = await cellarOf();
        const cache = keptEmitCache(run.space);
        cache.keep('a', [1, 2], kept(1));
        assert.deepEqual(cache.take('a', [1, 2]), kept(1));
        assert.equal(cache.take('a', [1, 3]), undefined, 'another shape');
        assert.equal(cache.take('a', [1]), undefined, 'a shorter shape');
        assert.equal(cache.take('b', [1, 2]), undefined, 'another key');
        // A second keep of the same function - a second thread that emitted it
        // too - writes nothing; another under the key is the newer, kept.
        const replaced = run.keeper.figures().replaced;
        cache.keep('a', [1, 2], kept(1));
        assert.equal(run.keeper.figures().replaced, replaced, 'the same body, not written again');
        cache.keep('a', [1, 2], kept(2));
        assert.deepEqual(cache.take('a', [1, 2]), kept(2));
        // A key past ASCII, and keys one unit apart.
        cache.keep('clé:1', [7], kept(3));
        assert.deepEqual(cache.take('clé:1', [7]), kept(3));
        assert.equal(cache.take('clè:1', [7]), undefined);
        assert.deepEqual(keptEmitCache(run.readOnly()).take('a', [1, 2]), kept(2),
            'another thread\'s reader');
        assert.equal(cache.hits, 3);
        run.close();
    });

test('an entry read whole is the key, the shape and the function kept', ()=>{
    const entry = entryOf('cl\u00e9:4198400', [2 ** 31 + 4, -1.5], kept(6));
    const bytes = new Uint8Array(entry.length);
    entry.write(bytes, 0);
    assert.deepEqual(readEntry(bytes), { key: 'cl\u00e9:4198400', shape: [2 ** 31 + 4, -1.5],
        kept: kept(6) });
});

test('a reservation and a handoff keep the same fields, including wide starts and names', ()=>{
    const next = random(37);
    for (let i = 0; i < 128; i++)
    {
        const address = Math.floor(next() * 2 ** 46);
        const key = i % 2 ? `clé:${address}` : `key:${address}`;
        const shape = [address, -1, i / 2, -0];
        const fn = kept(i);
        fn.region.labels.push([address, i]);
        fn.region.privateLabels = [[i + 1, address], [i + 2, address]];
        fn.region.entryTop = -1;
        fn.region.cut.push(i);
        fn.region.closed.push(address);
        fn.region.unsupported.push(['é', 1]);
        fn.region.refusals.push(['unknown', i]);
        fn.region.relaxedReads.push(['adc', 2]);
        fn.region.x87RelaxedReads = i;
        const entry = entryOf(key, shape, fn);
        const bytes = new Uint8Array(new SharedArrayBuffer(entry.length + 11)).fill(31);
        entry.write(bytes, 7);
        const loan = bytes.subarray(7, -4);
        const space = readingSpace(()=>undefined);
        keptEmitCache(space).keep(key, shape, fn);
        assert.deepEqual(space.taken()[0].bytes, loan);
        assert.equal(bytes[6], 31);
        assert.equal(bytes.at(-4), 31);
        assert.ok(entry.same(loan));
        assert.deepEqual(readEntry(loan), { key, shape, kept: fn });
        const cache = keptEmitCache(readingSpace((_, read)=>read(loan)));
        assert.deepEqual(cache.take(key, shape), fn);
        assert.equal(cache.take(key.slice(0, -1) + 'x', shape), undefined);
        assert.equal(cache.take(key + 'x', shape), undefined);
        assert.equal(cache.take(key, [address, -1, i / 2, 0]), undefined);
        loan[3] ^= 1;
        assert.equal(entry.same(loan), false);
        assert.equal(cache.take(key, shape), undefined);
    }
});

test('nested and throwing consumers release their own function loans', ()=>{
    const records = new Map();
    const cache = keptEmitCache({
        with: (name, read)=>records.has(name) ? read(records.get(name)) : undefined,
        put: (name, bytes)=>Boolean(records.set(name, bytes)),
    });
    cache.keep('a', [], kept(1));
    cache.keep('b', [], kept(2));
    /** @type {import('./kept.js').FunctionLoan[]} */
    const loans = [];
    assert.throws(()=>cache.withFunction('a', [], outer=>{
        loans.push(outer);
        cache.withFunction('b', [], inner=>{
            loans.push(inner);
            assert.equal(inner.body[0], 2);
        });
        assert.equal(outer.body[0], 1);
        throw new Error('stop');
    }), /stop/);
    assert.equal(loans.length, 2);
    for (const loan of loans)
    {
        assert.equal(loan.bytes.length, 0);
        assert.equal(loan.body.length, 0);
    }
    assert.deepEqual(cache.take('a', []), kept(1));
});

test('two keys of one name, never one\'s function for the other\'s', async()=>{
    const run = await cellarOf();
    const cache = keptEmitCache(run.space);
    // The body under 'a's name holds another key's entry, as a name two keys
    // hash to alike would.
    const entry = entryOf('not a', [1], kept(4));
    const bytes = new Uint8Array(entry.length);
    entry.write(bytes, 0);
    assert.equal(run.space.put(keptName('a'), bytes), true);
    assert.equal(cache.take('a', [1]), undefined, 'the entry is another key\'s');
    assert.equal(cache.take('not a', [1]), undefined, 'and not under its own name');
    // A body that is no entry at all is no function either.
    run.space.put(keptName('c'), new Uint8Array(12).fill(0xff));
    assert.equal(cache.take('c', []), undefined);
    run.close();
});

test('a function taken is the caller\'s own: the cache\'s bytes may be another\'s after', async()=>{
    const run = await cellarOf();
    const cache = keptEmitCache(run.space);
    cache.keep('k', [2 ** 31 + 4, -1.5], kept(9));
    const first = /** @type {import('./kept.js').KeptFunction} */ (cache.take('k', [2 ** 31 + 4, -1.5]));
    assert.ok(!(first.body.buffer instanceof SharedArrayBuffer), 'a copy of its own');
    first.body.fill(0);
    assert.deepEqual(cache.take('k', [2 ** 31 + 4, -1.5]), kept(9), 'the kept bytes untouched');
    run.close();
});

/** A small seeded generator (mulberry32). @param {number} seed */
function random(seed){
    let state = seed >>> 0;
    return ()=>{
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// The contract against a plain map of the last keep under each key: seeded
// runs of keeps and takes, keys and shapes drawn from small sets so that takes
// hit, miss on the shape and keep again; with room for all, the run's cache
// answers each take as the map does.
for (const seed of [11, 12, 13, 14])
{
    test(`keeps and takes answer as the last keep under each key (seed ${seed})`, async()=>{
        const next = random(seed);
        const run = await cellarOf();
        const ours = keptEmitCache(run.space);
        /** @type {Map<string, { shape: number[], kept: import('./kept.js').KeptFunction }>} */
        const last = new Map();
        let lastHits = 0;
        for (let step = 0; step < 2000; step++)
        {
            const key = `ctx:${Math.floor(next() * 60)}:${next() < 0.1 ? 'clé' : 'h'}`;
            const shape = [Math.floor(next() * 3), next() < 0.5 ? 2 ** 32 + 1 : -0.5];
            if (next() < 0.4)
            {
                const n = Math.floor(next() * 1000);
                last.set(key, { shape, kept: kept(n) });
                ours.keep(key, shape, kept(n));
            }
            else
            {
                const one = last.get(key);
                const theirs = one?.shape.length === shape.length
                    && one.shape.every((value, at)=>value === shape[at])
                    ? one.kept : undefined;
                lastHits += Number(theirs !== undefined);
                assert.deepEqual(ours.take(key, shape), theirs, `step ${step}`);
            }
        }
        assert.equal(ours.hits, lastHits);
        assert.ok(ours.hits > 100);
        run.close();
    });
}

/**
 * Regions at a benchmark program's block starts, as a relink posts them.
 * @param {string} name @param {number} count
 */
function relinkOf(name, count){
    const image = readFileSync(new URL(`../../bench/micro/images/${name}.bin`, import.meta.url));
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

// The gate of the run's cache (a second path beside emitting every function):
// seeded sequences of batches - regions of the benchmark programs in random
// subsets and orders, some checked, some for the wide precision - emitted with
// no cache and through the run's cache by three translators in turn, one that
// writes and two that read and hand their keeps over; each batch's module and
// answers alike in both.
for (const seed of [1, 2, 3, 4, 5, 6])
{
    test(`batches through the run's cache three translators share are the ones emitted afresh`
        + ` (seed ${seed})`, async()=>{
        const next = random(seed);
        const programs = ['load-x87', 'game-x87', 'sort-x87', 'crc-x87'].map(name=>
            relinkOf(name, 40));
        const run = await cellarOf();
        const readers = [run.readOnly(), run.readOnly()];
        const shared = [keptEmitCache(run.space), ...readers.map(space=>keptEmitCache(space))];
        let hits = 0;
        for (let batch = 0; batch < 12; batch++)
        {
            const program = programs[Math.floor(next() * programs.length)];
            const jobs = program.jobs.filter(()=>next() < 0.4)
                .map(job=>(next() < 0.2 ? { ...job, checked: true } : job))
                .sort(()=>next() - 0.5);
            const relink = { ...program, jobs };
            const options = next() < 0.3 ? { ...OPTIONS, wide: true } : OPTIONS;
            const fresh = relinkBatch(relink, layout, FEATURES, options);
            const cache = shared[batch % shared.length];
            const before = cache.hits;
            const viaRun = relinkBatch(relink, layout, FEATURES, options, cache);
            hits += cache.hits - before;
            // A reader's keeps reach the run's cache with its answer.
            readers.forEach(space=>putAll(run.space, space.taken()));
            assert.deepEqual(viaRun.module, fresh.module, `batch ${batch}: the run's cache`);
            assert.deepEqual(viaRun.results, fresh.results, `batch ${batch}: its answers`);
        }
        assert.ok(hits > 0, 'the translators took one another\'s functions');
        run.close();
    });
}

test('translators on threads of their own read what the writing thread keeps, never an entry torn',
    async()=>{
        // The writing thread keeps entries whose bytes are a function of their
        // key; two threads read the newest as they go, in place, through
        // readers of their own. An entry read half written answers bytes that
        // do not match its key.
        const run = await cellarOf(4 << 20);
        const cache = keptEmitCache(run.space);
        const progress = new SharedArrayBuffer(8);
        const keptUrl = JSON.stringify(new URL('./kept.js', import.meta.url).href);
        const cellarUrl = JSON.stringify(import.meta.resolve('@bottlify/cellar'));
        const source = `
            const { parentPort, workerData } = require('node:worker_threads');
            Promise.all([import(${keptUrl}), import(${cellarUrl})]).then(async([kept, cellar])=>{
                const reader = cellar.createReader({ shared: workerData.joined.shared,
                    keeper: { ownThread: false, reserve: ()=>false, raise: ()=>false,
                    raiseLater(){}, drop(){} } });
                const cache = kept.keptEmitCache(kept.readingSpace(
                    (name, read)=>reader.with('cork/' + name, read)));
                const progress = new Int32Array(workerData.progress);
                // Ready: the writer starts once both readers are.
                Atomics.add(progress, 1, 1);
                let torn = 0, found = 0;
                // Read while the writer writes, and some after: a thread the
                // machine schedules late still reads the newest.
                let after = 0;
                const until = Date.now() + 10000;
                for (let turn = 0; Date.now() < until && after < 200; turn++)
                {
                    // A thread that yields now and then, as one does.
                    if (turn % 64 === 63)
                    {
                        await new Promise(resolve=>setImmediate(resolve));
                    }
                    const done = Atomics.load(progress, 0);
                    if (done === 0)
                    {
                        continue;
                    }
                    if (done === 3000)
                    {
                        after++;
                    }
                    const n = done - 1 - Math.floor(Math.random() * Math.min(done, 64));
                    const got = cache.take('k' + n, [n]);
                    if (got !== undefined)
                    {
                        found++;
                        if (got.functions[0][0] !== n || got.region.instructions !== n
                            || got.body.length !== 200 + (n % 300)
                            || got.body.some(byte=>byte !== (n & 0xff)))
                        {
                            torn++;
                        }
                    }
                }
                parentPort.postMessage({ torn, found });
            });`;
        const workers = [0, 1].map(()=>new Worker(source, { eval: true,
            workerData: { joined: run.join(), progress } }));
        const answers = workers.map(worker=>new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        }));
        const counter = new Int32Array(progress);
        while (Atomics.load(counter, 1) < 2)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        for (let n = 0; n < 3000; n++)
        {
            cache.keep(`k${n}`, [n], { functions: [[n, [], [], 200 + (n % 300)]], own: 0,
                calls: [], body: new Uint8Array(200 + (n % 300)).fill(n & 0xff),
                region: kept(n).region });
            Atomics.store(counter, 0, n + 1);
            // The writer yields between keeps, as a thread does.
            if (n % 100 === 0)
            {
                await new Promise(resolve=>setImmediate(resolve));
            }
        }
        const results = /** @type {{ torn: number, found: number }[]} */ (await Promise.all(answers));
        await Promise.all(workers.map(worker=>worker.terminate()));
        for (const { torn, found } of results)
        {
            assert.equal(torn, 0, 'no entry read torn');
            assert.ok(found > 0, 'each thread found the writer\'s functions');
        }
        run.close();
    });

test('a runtime\'s translation worker hands what it emitted to the run\'s cache, and another'
    + ' runtime of the run takes it there instead of emitting it', async()=>{
    const run = await cellarOf();
    /** @type {import('./kept.js').KeptStore} */
    const store = { space: run.space, prefix: PREFIX, join: ()=>run.join() };
    const first = machine({ worker: true, translators: 1, kept: store });
    const second = machine({ kept: store });
    try
    {
        await untilTranslatorsLoaded(first, 1);
        const { code } = piece(3, 50, 5);
        first.write(0x2000, code);
        first.runtime.noteHot(0x2000, 0, 2);
        await translateUntil(first, ()=>first.runtime.entryOf(0x2000) >= 0);
        const handed = /** @type {any} */ (first.runtime.diagnostics()).kept;
        assert.ok(handed.handed >= 1, 'the worker handed its function over with its answer');
        // The other runtime forms the same region and emits it inline: the
        // function is taken from the run's cache.
        second.write(0x2000, code);
        second.runtime.noteHot(0x2000, 0, 2);
        await translateUntil(second, ()=>second.runtime.entryOf(0x2000) >= 0);
        const taken = /** @type {any} */ (second.runtime.diagnostics()).kept;
        assert.ok(taken.inlineHits >= 1, 'taken from the run\'s cache, not emitted again');
        assert.equal(second.runtime.run(second.runtime.entryOf(0x2000), 1000).kind, 'halt');
        assert.equal(second.reg(1), 0, 'and it runs as emitted: its loop counted down');
    }
    finally
    {
        await first.runtime.flush();
        await second.runtime.flush();
        run.close();
    }
});

test('a relink of regions a translation worker emitted takes every function it kept, and'
    + ' says so', async()=>{
    const run = await cellarOf();
    /** @type {import('./kept.js').KeptStore} */
    const store = { space: run.space, prefix: PREFIX, join: ()=>run.join() };
    const m = machine({ worker: true, translators: 1, kept: store, batchRegions: 1,
        maxBatchRegions: 1, relinkAfter: 2, relinkQuiet: 0 });
    try
    {
        await untilTranslatorsLoaded(m, 1);
        const starts = [0x2000, 0x3000, 0x4000, 0x5000];
        for (const [i, at] of starts.entries())
        {
            m.write(at, piece(i, 50, 3).code);
            m.runtime.noteHot(at, 0, 2);
            await translateUntil(m, ()=>m.runtime.entryOf(at) >= 0);
        }
        const report = ()=>/** @type {any} */ (m.runtime.diagnostics());
        await translateUntil(m, ()=>{
            for (const at of starts)
            {
                m.runtime.run(m.runtime.entryOf(at), 1000);
            }
            return report().relinked >= starts.length;
        });
        const { keptBatch, keptRelink, relinked } = report();
        assert.equal(keptBatch.kept, starts.length, JSON.stringify(keptBatch));
        assert.deepEqual(keptRelink, { taken: relinked });
    }
    finally
    {
        await m.runtime.flush();
        run.close();
    }
});

// A keeper across a link (a game's: the run's thread holds it) brings a body back later,
// on its own thread: a relink waits for it, not one look.
/** Where the keeper is, how late it brings a body back (-1: at once), and why the functions left.
 * @type {[string, number, 'room' | 'idle'][]} */
const KEEPERS = [['here', -1, 'room'], ['across a link', 30, 'room'], ['here', -1, 'idle'],
    ['across a link', 30, 'idle']];
for (const [where, later, why] of KEEPERS)
{
    test(`a relink takes the functions the run's cache put out to its disk, not emits them again`
        + ` (keeper ${where}, ${why === 'room' ? 'short of room' : 'idle'})`, async()=>{
        // The run's cache as a game's: a disk, a budget the bottle bounds, the functions kept
        // as the cpu layer keeps them (`KEPT_OPTIONS`).
        let time = 0;
        const keeper = await openKeeper({ budget: 2 << 20, segmentBytes: 1 << 20,
            coldAfterMs: 1000, now: ()=>time, disk: opfsDisk(fakeOpfs().root) });
        await keeper.ready();
        const reader = createReader({ shared: keeper.shared, keeper: { ownThread: true,
            reserve: keeper.reserve, raise: name=>keeper.raise(name),
            raiseLater: name=>{
                if (later < 0)
                {
                    keeper.raise(name);
                    return;
                }
                setTimeout(()=>keeper.raise(name), later);
            },
            drop: name=>{
                keeper.drop(name);
            } } });
        /** @type {import('./kept.js').KeptStore} */
        const store = { space: cacheSpace(reader, KEPT_SPACE, KEPT_OPTIONS),
            prefix: `${KEPT_SPACE}/`,
            join: ()=>({ shared: keeper.shared }) };
        const starts = [0x2000, 0x3000, 0x4000, 0x5000];
        const m = machine({ worker: true, translators: 1, kept: store, batchRegions: 1,
            maxBatchRegions: 1, relinkAfter: starts.length, relinkQuiet: 0 },
        { now: ()=>performance.now() });
        try
        {
            await untilTranslatorsLoaded(m, 1);
            for (const [i, at] of starts.entries())
            {
                m.write(at, piece(i, 50, 3).code);
                m.runtime.noteHot(at, 0, 2);
                await translateUntil(m, ()=>m.runtime.entryOf(at) >= 0);
            }
            if (why === 'idle')
            {
                time += 5000;
                keeper.sweep();
                const { bodies, hotBytes } = keeper.under(`${KEPT_SPACE}/`);
                assert.ok(bodies >= starts.length, `${bodies} functions kept`);
                assert.equal(hotBytes, 0, 'none in memory');
            }
            // Other bodies of the run take the room: the functions leave it.
            const other = cacheSpace(reader, 'other');
            for (let n = 0; n < (why === 'room' ? 16 : 0); n++)
            {
                assert.ok(other.put(`b${n}`, new Uint8Array(256 << 10).fill(n)));
            }
            const report = ()=>/** @type {any} */ (m.runtime.diagnostics());
            await translateUntil(m, ()=>{
                for (const at of starts)
                {
                    assert.equal(m.runtime.run(m.runtime.entryOf(at), 1000).kind, 'halt');
                }
                return report().relinked >= starts.length;
            });
            const { keptBatch, keptRelink, relinked } = report();
            assert.equal(keptBatch.kept, starts.length, JSON.stringify(keptBatch));
            assert.deepEqual(keptRelink, { taken: relinked });
            // One a link away is waited for; one here is back by the next look.
            const { chunks, away, notBack, ms, longestMs } = report().keptWaits;
            assert.ok(chunks > 0 && away > 0, `${chunks} chunks held for ${away} functions`);
            assert.equal(notBack, 0);
            assert.ok(ms >= longestMs && longestMs >= (later < 0 ? 0 : later / 2), `${ms} ms`);
            assert.ok(ms < 10_000, `${ms} ms`);
        }
        finally
        {
            await m.runtime.flush();
            keeper.close();
        }
    });
}

test('the owner fills an entry in place, keeping identical entries and replacing changed ones',
    async()=>{
        const run = await cellarOf();
        try
        {
            const owner = cacheSpace(run.reader, 'owner', { disk: 'never', idle: 'stay' });
            let writes = 0;
            const cache = keptEmitCache({
                with: owner.with,
                put: ()=>assert.fail('staged a complete entry for its owner'),
                fill(name, length, write){
                    writes++;
                    return owner.fill(name, length, write);
                },
            });
            const key = 'clé';
            cache.keep(key, [2, -1.5], kept(9));
            cache.keep(key, [2, -1.5], kept(9));
            assert.equal(writes, 1);
            const changed = kept(9);
            changed.body[19] = 45;
            cache.keep(key, [2, -1.5], changed);
            assert.deepEqual(cache.take(key, [2, -1.5]), changed);
            changed.functions[0][2][0] = 7;
            cache.keep(key, [2, -1.5], changed);
            assert.deepEqual(cache.take(key, [2, -1.5]), changed);
            cache.keep(key, [2, -2.5], changed);
            assert.equal(writes, 4);
            assert.equal(cache.take(key, [2, -1.5]), undefined);
            assert.deepEqual(cache.take(key, [2, -2.5]), changed);
        }
        finally
        {
            run.close();
        }
    });

test('a refused reservation or handed body counts once and keeps nothing', ()=>{
    const counts = { notStored: 0 };
    const space = { with: ()=>undefined, fill: ()=>false, put: ()=>false };
    const owner = keptEmitCache({ ...space, put: ()=>assert.fail('staged after refusal') }, counts);
    owner.keep('a', [1], kept(1));
    assert.equal(counts.notStored, 1);
    assert.equal(owner.take('a', [1]), undefined);
    const copy = keptEmitCache({ ...space, fill: undefined }, counts);
    copy.keep('b', [1], kept(1));
    assert.equal(counts.notStored, 2);
    const received = readingSpace(space.with);
    keptEmitCache(received).keep('x', [1], kept(2));
    const batch = received.taken();
    assert.equal(putAll(space, batch), 1);
    assert.equal(putAll({ ...space, with: (name, read)=>read(batch[0].bytes) }, batch), 0);
});

test('a refused entry is visible while the emitted translation still runs', async()=>{
    const run = await cellarOf();
    const store = { space: { ...run.space, fill: ()=>false }, prefix: PREFIX,
        join: ()=>run.join() };
    const m = machine({ kept: store });
    try
    {
        m.write(0x2000, piece(3, 50, 5).code);
        m.runtime.noteHot(0x2000, 0, 2);
        await translateUntil(m, ()=>m.runtime.entryOf(0x2000) >= 0);
        const stats = /** @type {any} */ (m.runtime.diagnostics()).kept;
        assert.ok(stats.notStored >= 1);
        assert.equal(stats.inlineHits, 0);
        assert.equal(m.runtime.run(m.runtime.entryOf(0x2000), 1000).kind, 'halt');
    }
    finally
    {
        await m.runtime.flush();
        run.close();
    }
});
