/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PAGE_BYTES, createMemory, openMemory } from '@bottlify/cellar';
import { createCacheTranslationStore }
    from '../../../core/src/layers/cpu/internal/translation-store.js';
import { fullOfFrames } from '../../../core/src/process/full-of-frames.fixture.js';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { corpus, HOST } from '../../../../tools/lib/emit-corpus.mjs';
import { MODE_64 } from '../decode/decoder.js';
import { trimBodyBuffers } from '../wasm/encoder.js';
import { formRegion } from '../region.js';
import { machine, observe, piece, random, translateUntil, untilTranslatorsLoaded }
    from '../testing/seeded-pieces.js';
import { createBatchRooms, piecesOf } from './batch-rooms.js';
import { CACHE_VERSION, moduleDigest, packRegion, unpackRegion } from './cache.js';
import { emitBatch } from './emit-built.js';
import { ownLayout } from './layout.js';
import * as recordFrames from './record-frame.js';
import { resultsOf } from '../testing/batch-results.fixture.js';


/** The events' turn, and the settled promises before it. */
const turn = ()=>new Promise(resolve=>setImmediate(resolve));

/**
 * A run whose free pages' takes are counted, and full of ones as they go back: bytes read
 * after that are not the batch's. `apart`: its free pages lie in runs of one to three;
 * `none`: none is ever free.
 *
 * @param {{ none?: boolean, apart?: boolean }} [options]
 */
async function watchedRun({ none = false, apart = false } = {}){
    const run = await createMemory({ memory: { hot: 64 << 20 } });
    const next = random(0xa9a27);
    const end = apart ? run.pages.first + run.pages.count : 0;
    // A page held, then the run left free after it.
    for (let page = run.pages.first; page < end; page += 2 + Math.floor(next() * 3))
    {
        run.pages.takeAt(page, 1);
    }
    /** @type {Set<number>} */
    const out = new Set();
    return {
        memory: run.memory,
        place: run.place,
        give: run.give,
        rooms: ()=>out.size,
        pages: {
            free: run.pages.free,
            demand: run.pages.demand,
            run: run.pages.run,
            /** @param {number} length */
            takeRun(length){
                const got = none ? null : run.pages.takeRun(length);
                if (got !== null)
                {
                    for (let k = 0; k < length; k++)
                    {
                        out.add(got.page + k);
                    }
                }
                return got;
            },
            /** @param {number} page */
            give(page){
                assert.ok(out.delete(page), 'a page given back twice');
                new Uint8Array(run.memory.buffer, page * PAGE_BYTES, PAGE_BYTES).fill(0xff);
                run.pages.give(page);
            },
        },
    };
}

/** Seeded batches of the emitter's corpus. @param {32 | 64} bits @param {number} batches */
function* seededBatches(bits, batches){
    const all = [...corpus(bits, 24, 60)];
    const next = random(0xb17e5 + bits);
    for (let i = 0; i < batches; i++)
    {
        const jobs = Array.from({ length: 1 + Math.floor(next() * 24) }, ()=>{
            const { code, at, entry } = all[Math.floor(next() * all.length)];
            const region = formRegion(address=>code[address - at] ?? 0xf4, entry,
                { maxBlocks: 128, ...bits === 64 ? { mode: MODE_64 } : {} });
            return { region, entryTop: 0, checked: next() < 0.5, copies: next() < 0.5 };
        });
        yield { jobs, options: { hash: true, callReturn: next() < 0.5, looseStacks: next() < 0.5 },
            fits: next() };
    }
}

/** Compared in place of the bytes, whose difference takes minutes to print.
 * @param {Uint8Array} bytes */
const hashOf = bytes=>createHash('sha256').update(bytes).digest('hex');

for (const [bits, apart] of /** @type {[32 | 64, boolean][]} */ ([[32, false], [64, false],
    [32, true], [64, true]]))
{
    test(`a batch made in the run's memory is the one made in its own arrays, stored and read back`
        + ` the same, ${bits} bits, its free pages ${apart ? 'apart' : 'in a row'}`, async()=>{
        const layout = ownLayout({ ramSize: 16 << 20, bits });
        const run = await watchedRun({ apart });
        /** @type {string[]} */
        const refused = [];
        const rooms = createBatchRooms(run, reason=>refused.push(reason));
        const cache = await openRunCache({ budget: 32 << 20 });
        const said = (/** @type {string} */ detail)=>assert.fail(detail);
        /** @type {Record<string, ReturnType<typeof createCacheTranslationStore>>} */
        const stores = {};
        let lent = 0, own = 0;
        /** What puts that read late found. @type {string[]} */
        const late = [];
        try
        {
            for (const { jobs, options, fits } of seededBatches(bits, 24))
            {
                /** @param {string} name @param {(length: number) => Uint8Array} [room] */
                const arm = (name, room)=>{
                    if (name !== 'here')
                    {
                        // The buffers a thread keeps spare would take the bodies first.
                        trimBodyBuffers();
                    }
                    const batch = emitBatch(jobs, layout, HOST, { ...options, room });
                    const digest = moduleDigest(batch.module);
                    const record = packRegion({ module: batch.module, labels: [], cut: [],
                        entryTop: 0, instructions: 0 }, CACHE_VERSION, true);
                    assert.equal(record.buffer, batch.module.buffer, 'packed in place');
                    const store = stores[name] ??= createCacheTranslationStore(cache, name,
                        recordFrames, said);
                    rooms.readUntil(batch.module, Promise.resolve(store.put('module', record)));
                    rooms.readUntil(batch.module, turn().then(turn).then(()=>{
                        late.push(hashOf(record));
                    }));
                    return { batch, store, seen: { digest, record: hashOf(record),
                        results: resultsOf(batch) } };
                };
                const plain = arm('own', undefined);
                assert.ok(plain.batch.module.buffer instanceof ArrayBuffer);
                // Every piece an array of its own: what a range holding all of it comes to.
                const single = piecesOf(null);
                const arms = [arm('here', rooms.here), arm('single', single.take)];
                // Room for all of it, ranges it outgrows part of the way, and scraps.
                for (const cut of [Infinity, fits * PAGE_BYTES, 5000])
                {
                    const ranges = rooms.forBatch(jobs.length);
                    assert.ok(ranges);
                    const pieces = piecesOf(cut === 5000
                        ? ranges.flatMap(range=>[range.subarray(0, 4096),
                            range.subarray(4096, 4096 + 20000), range.subarray(24096)])
                        : ranges.map(range=>range.subarray(0, cut)));
                    const made = arm('pieces', pieces.take);
                    arms.push(made);
                    assert.equal(pieces.needed, single.needed, 'as many bytes wherever they lie');
                    rooms.answered(ranges, jobs.length, pieces);
                }
                for (const { batch, seen } of arms)
                {
                    lent += batch.module.buffer instanceof ArrayBuffer ? 0 : 1;
                    own += batch.module.buffer instanceof ArrayBuffer ? 1 : 0;
                    assert.deepEqual(seen, plain.seen);
                    new WebAssembly.Module(/** @type {Uint8Array<any>} */ (batch.module));
                }
                while (late.length < arms.length + 1)
                {
                    await turn();
                }
                await turn();
                assert.deepEqual(late.splice(0), Array(arms.length + 1).fill(plain.seen.record),
                    'a range given back before a put had read it');
                assert.equal(rooms.lent(), 0, 'every range given back');
                // The ranges hold ones now: what the store answers is its own.
                for (const store of Object.values(stores))
                {
                    const back = await store.get('module');
                    assert.ok(back);
                    assert.equal(hashOf(back), plain.seen.record);
                    assert.equal(moduleDigest(unpackRegion(back)?.module ?? back),
                        plain.seen.digest);
                }
            }
            assert.ok(lent > (apart ? 20 : 40) && own > 5,
                `${lent} lent and ${own} own modules met`);
            assert.deepEqual(refused, []);
        }
        finally
        {
            await cache.close();
        }
    });
}

test('a range is held until the last put reading it settles', async()=>{
    const run = await watchedRun();
    const rooms = createBatchRooms(run, reason=>assert.fail(reason));
    const first = rooms.here(5000);
    // One batch published emits another before its own module is read.
    const nested = rooms.here(5000);
    assert.notEqual(first.byteOffset, nested.byteOffset);
    first.fill(7);
    nested.fill(9);
    let settle = ()=>{};
    rooms.readUntil(first.subarray(128), new Promise(resolve=>{
        settle = ()=>resolve(undefined);
    }));
    await turn();
    assert.equal(rooms.lent(), 1);
    assert.ok(first.every(byte=>byte === 7));
    settle();
    await turn();
    assert.equal(rooms.lent(), 0);
    assert.equal(run.rooms(), 0);
});

test('with no page to spare a batch goes into arrays of its own', async()=>{
    const rooms = createBatchRooms(await watchedRun({ none: true }), reason=>assert.fail(reason));
    assert.ok(rooms.here(100).buffer instanceof ArrayBuffer);
    assert.equal(rooms.forBatch(4), null);
    const { batches, none, ranges, ownBytes } = rooms.figures();
    assert.deepEqual({ batches, none, ranges, ownBytes },
        { batches: 1, none: 1, ranges: 0, ownBytes: 100 });
    // A run of one thread has no memory a worker could write in.
    const fail = ()=>assert.fail('asked');
    const single = createBatchRooms({ memory: new WebAssembly.Memory({ initial: 1 }),
        place: fail, give: fail, pages: { free: fail, takeRun: fail, give: fail, demand: fail,
            run: fail } }, ()=>{});
    assert.equal(single.forBatch(4), null);
});

test('a batch takes only pages free now, a share of them: no frame of the program goes and'
    + ' nothing is waited for', async t=>{
    const { home, space, run, close } = await fullOfFrames();
    t.after(close);
    const rooms = createBatchRooms(run, reason=>assert.fail(reason));
    const { wait } = Atomics;
    t.after(()=>{ Atomics.wait = wait; });
    Atomics.wait = /** @type {any} */ (()=>assert.fail('waited'));
    // What the program and the cache have in memory and lost of it, and what is asked.
    const figures = ()=>{
        const { resident, evictions, pagesOut, gaveForRun } = space.figures();
        return { resident, evictions, pagesOut, gaveForRun, cache: home.reader.names('').length,
            demand: run.pages.demand(), run: run.pages.run() };
    };
    const emits = ()=>{
        const before = figures();
        const here = rooms.here(PAGE_BYTES);
        const ranges = rooms.forBatch(32) ?? [];
        assert.equal(here.length, PAGE_BYTES);
        assert.deepEqual(figures(), before);
        rooms.answered(ranges, 32, undefined);
        return { here: here.buffer instanceof SharedArrayBuffer,
            pages: ranges.reduce((sum, { length })=>sum + length / PAGE_BYTES, 0) };
    };
    assert.equal(run.pages.free(), 0);
    assert.deepEqual(emits(), { here: false, pages: 0 });
    // Every other frame let go: their pages are free, no two in a row.
    for (let frame = 0; frame < 48; frame += 2)
    {
        assert.equal(space.unmap(frame * PAGE_BYTES, PAGE_BYTES), true);
    }
    space.settle();
    assert.equal(run.pages.takeRun(2), null, 'none in a row');
    // The keeper asked for a page as the fixture filled the memory: one free is its own.
    assert.equal(run.pages.run()?.length, 1);
    assert.deepEqual(emits(), { here: false, pages: 0 }, 'a run asked for left to its asker');
    run.pages.dropRun();
    const free = run.pages.free();
    assert.ok(free >= 17 && free <= 24, `${free} pages free`);
    assert.deepEqual(emits(), { here: true, pages: 2 }, 'an eighth of those free each time');
    await turn();
    assert.equal(run.pages.free(), free, 'given back');
});

test('beside a program\'s homes a batch has the cache move nothing and waits for none of it,'
    + ' whichever thread the cache is kept on', async t=>{
    const run = await createMemory({ memory: { hot: 256 << 20, window: 1 << 30,
        limit: 768 << 20 }, threads: 4 });
    t.after(()=>run.close());
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    for (let n = 0; n < 60; n++)
    {
        assert.ok(reader.put(`body/${n}`, new Uint8Array(1 << 20)));
    }
    // Below the homes nothing is free but what the cache's bodies would leave, as beside a
    // program's tables and libraries; past them the free pages lie one to three in a row.
    const { pages } = run;
    const fill = ()=>{
        for (let page = pages.first; page < pages.homesAt; page++)
        {
            pages.takeAt(page, 1);
        }
    };
    fill();
    const next = random(0x5ca1e);
    for (let page = pages.homesAt; page < pages.first + pages.count;
        page += 2 + Math.floor(next() * 3))
    {
        pages.takeAt(page, 1);
    }
    const { wait } = Atomics;
    t.after(()=>{ Atomics.wait = wait; });
    let waits = 0;
    Atomics.wait = /** @type {any} */ ((/** @type {any[]} */ ...args)=>{
        waits++;
        return Reflect.apply(wait, Atomics, args);
    });
    // The second is a thread's the cache is not kept on, which can only wait for it.
    for (const on of [run, openMemory(run.memory)])
    {
        const rooms = createBatchRooms(on, reason=>assert.fail(reason));
        const { moved } = keeper.figures();
        for (let batch = 0; batch < 8; batch++)
        {
            const ranges = rooms.forBatch(16);
            rooms.answered(ranges, 16, undefined);
            await turn();
            assert.equal(rooms.lent(), 0);
            fill();
        }
        const { none, ranges } = rooms.figures();
        assert.deepEqual({ none, waits, moved: keeper.figures().moved - moved },
            { none: 0, waits: 0, moved: 0 });
        assert.ok(ranges >= 8, `${ranges} ranges`);
    }
});

/** Programs down the translation worker, by what the run gives its batches. */
for (const none of [false, true])
{
    test(`a worker's batches publish as inline ones do where the run gives ${none ? 'no' : 'a'}`
        + ' range', { timeout: 120000 }, async()=>{
        for (const seed of [3, 11, 29])
        {
            const run = await watchedRun({ none });
            const inline = await observe(seed, { worker: false, run });
            const worker = await observe(seed, { worker: true, translators: 1, run });
            assert.deepEqual(worker.runs, inline.runs);
            assert.ok(!worker.runs.includes('untranslated'));
            await turn();
            assert.equal(run.rooms(), 0, 'every range given back');
            assert.equal(worker.ranges > 0, !none);
        }
    });
}

for (const lent of [true, false])
{
    test(`a module a worker made is stored whole by a store that ${lent ? 'reads it late'
        : 'keeps what it is given'}`, { timeout: 120000 }, async()=>{
        const run = await watchedRun();
        /** @type {Map<string, Uint8Array>} */
        const records = new Map();
        let shared = 0;
        /** @type {Promise<void>[]} */
        const puts = [];
        const store = {
            ...lent ? { lent } : {},
            get: async()=>null,
            /** @param {string} key @param {Uint8Array} bytes @param {{ framed?: Uint8Array }} [options] */
            put: (key, bytes, options)=>{
                const framed = options?.framed;
                assert.equal(framed !== undefined, lent && key.includes('/module/'));
                shared += key.includes('/module/') && !(bytes.buffer instanceof ArrayBuffer) ? 1 : 0;
                const done = new Promise(resolve=>setTimeout(resolve, lent ? 30 : 0)).then(()=>{
                    records.set(key, lent ? new Uint8Array(bytes) : bytes);
                    if (framed)
                    {
                        assert.deepEqual(hashOf(framed), hashOf(recordFrames.frame(bytes)),
                            'as the store frames it');
                    }
                });
                puts.push(done);
                return done;
            },
        };
        const m = machine({ worker: true, translators: 1, run, store });
        try
        {
            await untilTranslatorsLoaded(m, 1);
            const starts = [0x2000, 0x3000, 0x4000];
            for (const [i, at] of starts.entries())
            {
                m.write(at, piece(i, 50, 3).code);
                m.runtime.noteHot(at, 0, 2);
            }
            await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
            await Promise.all(puts);
            await turn();
            const modules = [...records].filter(([key])=>key.includes('/module/'));
            assert.ok(modules.length > 0);
            assert.equal(shared, lent ? modules.length : 0, 'lent only to a store that says so');
            for (const [key, record] of modules)
            {
                const module = unpackRegion(record)?.module;
                assert.ok(module);
                assert.ok(key.endsWith(moduleDigest(module)), 'the bytes its key names');
            }
        }
        finally
        {
            await m.runtime.flush();
            m.runtime.releaseModules?.();
            assert.equal(run.rooms(), 0, 'at the runtime\'s end');
        }
    });
}

test('a module made in place has the longest stretch, and what is left of it is lent on', ()=>{
    const memory = new WebAssembly.Memory({ initial: 8, maximum: 8, shared: true }).buffer;
    const range = (/** @type {number} */ page, /** @type {number} */ pages)=>
        new Uint8Array(memory, page * PAGE_BYTES, pages * PAGE_BYTES);
    const pieces = piecesOf([range(0, 1), range(2, 4)]);
    const place = pieces.whole();
    assert.deepEqual([place?.at, place?.bytes], [2 * PAGE_BYTES, 4 * PAGE_BYTES]);
    const module = new Uint8Array(memory, 2 * PAGE_BYTES + 128, 1000);
    assert.equal(place?.ended?.(module), module);
    assert.deepEqual([pieces.needed, pieces.short], [1128, false]);
    assert.equal(pieces.take(2 * PAGE_BYTES).byteOffset, 2 * PAGE_BYTES + 1128);

    const short = piecesOf([range(0, 1)]);
    const small = short.whole();
    assert.equal(small?.grow?.(5000), 0);
    small?.ended?.(new Uint8Array(memory, 128, 8));
    assert.deepEqual([short.needed, short.short], [PAGE_BYTES + 5000, true]);
    assert.equal(piecesOf(null).whole(), null);

    // A store that keeps what it is put is given bytes of its own.
    const kept = piecesOf([range(0, 1)], true);
    const copy = kept.whole()?.ended?.(new Uint8Array(memory, 128, 8));
    assert.ok(copy?.buffer instanceof ArrayBuffer && copy.byteOffset === 128);
});

test('a batch whose module lies nowhere else is given a stretch, free pages or not', async()=>{
    const run = await watchedRun({ none: true });
    const rooms = createBatchRooms(/** @type {any} */ (run), assert.fail);
    assert.equal(rooms.forBatch(1), null);
    const ranges = rooms.forBatch(1, true);
    assert.equal(ranges?.length, 1);
    // One that was short has what it lacked, whole.
    const other = rooms.forBatch(1, true);
    rooms.answered(ranges, 1, { needed: 3 << 20, own: 0, short: true });
    // Another worker's answer, of a batch that had less, takes nothing from that.
    rooms.answered(other, 1, { needed: 8, own: 0 });
    const next = rooms.forBatch(1, true);
    assert.ok(next?.some(({ length })=>length >= 3 << 20));
    rooms.answered(next, 1, { needed: 8, own: 0 });
    await turn();
    assert.equal(rooms.lent(), 0);
});

test('a batch\'s stretch is of the pages free now, shorter where none is so long, never asked'
    + ' of the program', async()=>{
    const run = await watchedRun({ none: true });
    /** The longest stretch free. */
    let longest = 0;
    /** @type {(boolean | undefined)[]} */
    const waits = [];
    const place = (/** @type {number} */ bytes, /** @type {{ wait?: boolean } | undefined} */ options)=>{
        waits.push(options?.wait);
        return bytes > longest ? -1 : run.place(bytes);
    };
    const rooms = createBatchRooms({ ...run, place }, reason=>assert.fail(reason));
    assert.equal(rooms.forBatch(8, true), null, 'it waits');
    assert.equal(rooms.more(2 * PAGE_BYTES), null);
    longest = PAGE_BYTES;
    assert.equal(rooms.more(2 * PAGE_BYTES), null, 'one more is whole or none');
    const ranges = rooms.forBatch(8, true);
    assert.deepEqual(ranges?.map(({ length })=>length), [PAGE_BYTES]);
    assert.ok(waits.length > 4 && waits.every(wait=>wait === false));
    rooms.back(ranges);
    await turn();
    assert.equal(rooms.lent(), 0);
});
