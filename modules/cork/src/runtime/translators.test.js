/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Several translators to one runtime: each takes a batch of its own, so that
 * many are out at once, and what they publish runs as what one translator,
 * or none, publishes (the gate of the second path).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CACHE_VERSION, moduleDigest, packRegion, unpackRegion } from './cache.js';
import { WORKER_WORKSPACE_BYTES, workspaceRun } from '../emit/workspace.js';
import { fakeCompiler, fakeTranslator } from '../testing/fake-translator.fixture.js';
import { relinkBatch } from './emit-built.js';
import { tablesSize } from './layout.js';
import { growElsewhere } from '../../../core/src/system/memory-reach.fixture.js';
import { batchWords, readRequest } from './batch-record.js';
import { machine, observe, piece, translateUntil, untilTranslatorsLoaded }
    from '../testing/seeded-pieces.js';
import { resultsOf } from '../testing/batch-results.fixture.js';

test('three translators take a batch each, all out at once, and each is published', async()=>{
    // With forming unbounded: a first region formed on a cold start takes the
    // share (`holdMs`), and the asks after it wait for it to come back.
    const m = machine({ worker: true, translators: 3, batchRegions: 1, maxBatchRegions: 1,
        holdMs: 0 });
    try
    {
        await untilTranslatorsLoaded(m, 3);
        const starts = [0x2000, 0x3000, 0x4000];
        starts.forEach((at, i)=>m.write(at, piece(i, 100, 3).code));
        let most = 0;
        for (const at of starts)
        {
            m.runtime.noteHot(at, 0, 2);
            await m.runtime.translatePending();
            most = Math.max(most, /** @type {any} */ (m.runtime.diagnostics()).batchesOut);
        }
        assert.ok(most >= 2, `${most} batches out at once`);
        await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
        for (const at of starts)
        {
            assert.ok(m.runtime.entryOf(at) >= 0, `${at.toString(16)} published`);
        }
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('a candidate a batch out holds as a block is not formed again beside it', async()=>{
    const m = machine({ worker: true, translators: 2, batchRegions: 1, maxBatchRegions: 1 });
    try
    {
        await untilTranslatorsLoaded(m, 2);
        const { code, loop } = piece(1, 100, 3);
        m.write(0x2000, code);
        m.runtime.noteHot(0x2000, 0, 2);
        await m.runtime.translatePending();
        // The loop's head, met while the piece's region is with a translator.
        m.runtime.noteHot(0x2000 + loop, 0, 64);
        await m.runtime.translatePending();
        await translateUntil(m, ()=>m.runtime.entryOf(0x2000) >= 0);
        assert.ok(m.runtime.entryOf(0x2000 + loop) >= 0, 'the head is an entry of the region');
        assert.equal(m.runtime.diagnostics().regions, 1, 'the head is not a region of its own');
    }
    finally
    {
        await m.runtime.flush();
    }
});

// The gate: seeded programs translated inline, by one translator, and by three
// with their batches out at once run alike, start by start.
for (const seed of [11, 12, 13, 14])
{
    test(`what three translators publish runs as what one and none publish (seed ${seed})`,
        async()=>{
            const { runs: inline } = await observe(seed, {});
            const { runs: one } = await observe(seed, { worker: true, translators: 1 });
            const { runs: three } = await observe(seed, { worker: true, translators: 3 });
            assert.ok(!inline.includes('untranslated'), 'inline translated every start');
            assert.deepEqual(one, inline, 'one translator');
            assert.deepEqual(three, inline, 'three translators');
        });
}

test('a module a translator answers is stored under what its bytes hash to, packed as here',
    async()=>{
        /** @type {Map<string, Uint8Array>} */
        const records = new Map();
        const store = {
            get: async(/** @type {string} */ key)=>records.get(key) ?? null,
            put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
                records.set(key, bytes);
            },
        };
        const m = machine({ worker: true, translators: 1, store, bundleId: 'test' });
        try
        {
            await untilTranslatorsLoaded(m, 1);
            const starts = [0x2000, 0x3000];
            starts.forEach((at, i)=>m.write(at, piece(i, 100, 3).code));
            for (const at of starts)
            {
                m.runtime.noteHot(at, 0, 2);
            }
            await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
            const modules = [...records].filter(([key])=>key.includes('/module/'));
            assert.ok(modules.length > 0, 'a module stored');
            for (const [key, bytes] of modules)
            {
                const { module } = /** @type {any} */ (unpackRegion(bytes, CACHE_VERSION));
                assert.ok(key.endsWith(`/module/${moduleDigest(module)}`), key);
                assert.deepEqual(bytes, packRegion({ module, labels: [], cut: [], entryTop: 0,
                    instructions: 0 }, CACHE_VERSION));
            }
        }
        finally
        {
            await m.runtime.flush();
        }
    });

/** @param {number} ms */
const later = ms=>new Promise(resolve=>setTimeout(resolve, ms));

test('a worker that says it goes on keeps its batch past the limit, and the answer is published',
    async()=>{
        // A worker short of a processor: its batch takes several limits' time, a word
        // before each region. Given up by when the batch went, its work was thrown
        // away and the next batch waited behind it, late in its turn - for ever.
        const m = machine({ worker: true, translators: 0, inFlightMs: 150 });
        const fake = fakeTranslator();
        try
        {
            m.runtime.attachTranslator?.(fake.adapter);
            m.write(0x2000, piece(1, 100, 3).code);
            m.runtime.noteHot(0x2000, 0, 2);
            while (fake.batches.length === 0)
            {
                await m.runtime.translatePending();
                await later(5);
            }
            const [{ id, relink, layout, features, options }] = fake.batches;
            for (let n = 0; n < 12; n++)
            {
                fake.say({ id, alive: 0 });
                await later(50);
                await m.runtime.translatePending();
            }
            assert.equal(m.runtime.diagnostics().refused['worker: no answer'], undefined,
                'six limits on, the batch is still its worker\'s');
            assert.equal(fake.batches.length, 1, 'and nothing was sent behind it');
            fake.say({ id, batch: relinkBatch(relink, layout, features, options) });
            await translateUntil(m, ()=>m.runtime.entryOf(0x2000) >= 0);
            assert.ok(m.runtime.entryOf(0x2000) >= 0, 'published from the late answer');
            assert.ok(!fake.terminated());
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('a worker is given the whole memory, though this thread sees it as before another grew it',
    async()=>{
        // Node hands a worker the whole of a short buffer; Chrome as short as it is here, and
        // a page past its end read as zeros is a batch refused.
        const m = machine({ worker: true, translators: 0 }, { shared: true, room: 1 });
        const fake = fakeTranslator();
        try
        {
            m.runtime.attachTranslator?.(fake.adapter);
            m.write(0x2000, piece(1, 100, 3).code);
            const { at, buffer } = growElsewhere(m.memory, 1);
            assert.equal(m.memory.buffer.byteLength, at);
            m.runtime.noteHot(0x2000, 0, 2);
            while (fake.batches.length === 0)
            {
                await m.runtime.translatePending();
                await later(5);
            }
            const [{ id, relink, layout, features, options }] = fake.batches;
            assert.equal(relink.ram.buffer.byteLength, buffer.byteLength);
            fake.say({ id, batch: relinkBatch(relink, layout, features, options) });
            await translateUntil(m, ()=>m.runtime.entryOf(0x2000) >= 0);
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('a worker whose emitter in Rust did not load says so, and still takes batches', async()=>{
    /** @type {string[]} */
    const lost = [];
    const m = machine({ worker: true, translators: 0, onLoss: (/** @type {string} */ detail)=>lost.push(detail) });
    const fake = fakeTranslator();
    try
    {
        m.runtime.attachTranslator?.({ ...fake.adapter, post(message, transfer){
            message.ready === true ? fake.say({ ready: true, noRust: 'no file' })
                : fake.adapter.post(message, transfer);
        } });
        assert.deepEqual(lost, ['the emitter in Rust did not load: no file']);
        assert.equal(m.runtime.diagnostics().refused['emitter in Rust: no file'], 1);
        m.write(0x2000, piece(1, 100, 3).code);
        m.runtime.noteHot(0x2000, 0, 2);
        await m.runtime.translatePending();
        assert.equal(fake.batches.length, 1);
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('a worker gone silent on a region loses its batch and goes; the region is not asked for again',
    async()=>{
        const m = machine({ worker: true, translators: 0, inFlightMs: 150 });
        const fake = fakeTranslator();
        try
        {
            m.runtime.attachTranslator?.(fake.adapter);
            m.write(0x2000, piece(1, 100, 3).code);
            m.write(0x3000, piece(2, 100, 3).code);
            m.runtime.noteHot(0x2000, 0, 2);
            while (fake.batches.length === 0)
            {
                await m.runtime.translatePending();
                await later(5);
            }
            const [{ id, relink }] = fake.batches;
            fake.say({ id, alive: 0 });
            // Nothing more from it: the limit, and the event loop round twice.
            for (let n = 0; n < 12 && !fake.terminated(); n++)
            {
                await later(50);
                await m.runtime.translatePending();
            }
            const d = /** @type {any} */ (m.runtime.diagnostics());
            assert.equal(d.refused['worker: no answer'], 1);
            assert.ok(fake.terminated(), 'the worker that answers no more is let go');
            const why = Object.keys(d.refusedWhy).find(key=>key.startsWith('worker: no answer'));
            assert.match(why ?? '', /a batch of 1 at 2000, silent at 2000/);
            assert.equal(relink.jobs[0].entry, 0x2000);
            // Its answer, should it come after all, is nobody's.
            assert.ok(m.runtime.entryOf(0x2000) < 0);
            // What is asked for next is emitted here: no translator is left.
            m.runtime.noteHot(0x3000, 0, 2);
            await translateUntil(m, ()=>m.runtime.entryOf(0x3000) >= 0);
            assert.ok(m.runtime.entryOf(0x3000) >= 0, 'translation goes on without it');
            m.runtime.noteHot(0x2000, 0, 64);
            await m.runtime.translatePending();
            await later(20);
            await m.runtime.translatePending();
            assert.ok(m.runtime.entryOf(0x2000) < 0, 'the region it stopped at stays out');
        }
        finally
        {
            await m.runtime.flush();
        }
    });

/**
 * A request's pages: where they lie when the memory is shared, a copy of each only when not.
 *
 * @param {any} asked @param {boolean} shared @param {any} m
 */
function assertPagesGiven(asked, shared, m){
    if (shared)
    {
        assert.equal(asked.relink.ram.buffer, m.memory.buffer,
            'the guest\'s memory itself, shared with the worker');
        assert.equal(asked.relink.pages, undefined, 'and no page copied');
        assert.deepEqual(asked.transfer, []);
    }
    else
    {
        assert.equal(asked.relink.ram, undefined);
        assert.ok(asked.relink.pages.length > 0, 'a copy of each page');
        assert.equal(asked.transfer.length, asked.relink.pages.length,
            'given over, not cloned');
    }
}

test('a relink has a worker compile ahead the functions the program entered, and no other',
    async()=>{
        const m = machine({ worker: true, translators: 0, relinkAfter: 2, relinkQuiet: 0,
            relinkUnrun: true,
            batchRegions: 1, maxBatchRegions: 1 }, { shared: true });
        const fake = fakeTranslator();
        const starts = [0x2000, 0x3000];
        try
        {
            m.runtime.attachTranslator?.(fake.adapter);
            starts.forEach((at, i)=>m.write(at, piece(i, 100, 3).code));
            let answered = 0;
            for (const at of starts)
            {
                m.runtime.noteHot(at, 0, 2);
                while (m.runtime.entryOf(at) < 0)
                {
                    await m.runtime.translatePending();
                    await later(5);
                    if (fake.batches.length > answered)
                    {
                        const { id, relink, layout, features, options, ahead }
                            = fake.batches[answered++];
                        assert.equal(ahead, undefined, 'new code is compiled as it is called');
                        fake.say({ id,
                            batch: relinkBatch(relink, layout, features, options) });
                    }
                }
                if (at === starts[0])
                {
                    m.runtime.run(m.runtime.entryOf(at), 1000);
                }
            }
            // The one that ran and the one that did not, each in a chunk of its own.
            for (const [at, compiled] of /** @type {const} */ ([[starts[0], ['r0']],
                [starts[1], []]]))
            {
                while (fake.batches.length === answered)
                {
                    await m.runtime.translatePending();
                    await later(5);
                }
                const { id, relink, layout, features, options, ahead }
                    = fake.batches[answered++];
                assert.deepEqual(relink.jobs.map((/** @type {any} */ job)=>job.entry), [at]);
                assert.deepEqual(ahead, compiled);
                fake.say({ id,
                    batch: relinkBatch(relink, layout, features, options) });
            }
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('a batch and a relink hand a worker the pages where they lie when the memory is shared,'
    + ' and a copy of each only when it is not', async()=>{
    for (const shared of [true, false])
    {
        const m = machine({ worker: true, translators: 0, relinkAfter: 1,
            relinkUnrun: true, relinkQuiet: 0 },
        { shared });
        const fake = fakeTranslator();
        try
        {
            m.runtime.attachTranslator?.(fake.adapter);
            m.write(0x2000, piece(1, 100, 3).code);
            m.runtime.noteHot(0x2000, 0, 2);
            while (fake.batches.length === 0)
            {
                await m.runtime.translatePending();
                await later(5);
            }
            const [first] = fake.batches;
            assertPagesGiven(first, shared, m);
            fake.say({ id: first.id,
                batch: relinkBatch(first.relink, first.layout, first.features, first.options) });
            // Its batch module, then the relink that forms it again on its own.
            while (fake.batches.length === 1)
            {
                await m.runtime.translatePending();
                await later(5);
            }
            const asked = fake.batches[1];
            assert.deepEqual(asked.relink.jobs.map((/** @type {any} */ job)=>job.entry), [0x2000]);
            assertPagesGiven(asked, shared, m);
            const batch = relinkBatch(asked.relink, asked.layout, asked.features, asked.options);
            assert.ok(resultsOf(batch).every(result=>result.ok), 'formed as the run formed it');
            fake.say({ id: asked.id, batch });
            await translateUntil(m, ()=>(m.runtime.diagnostics().relinked ?? 0) >= 1);
            assert.equal(m.runtime.run(m.runtime.entryOf(0x2000), 1000).kind, 'halt',
                `shared ${shared}: the relinked region runs`);
            assert.equal(m.reg(1), 0, 'its loop counted down');
        }
        finally
        {
            await m.runtime.flush();
        }
    }
});

test('a silent loan names the current job and a late answer cannot read its workspace', async()=>{
    const run = workspaceRun();
    assert.ok(run);
    const at = run.place(4);
    const progress = new Int32Array(run.memory.buffer, at, 1);
    const fake = fakeTranslator(progress);
    let returned = false;
    const space = run.place(WORKER_WORKSPACE_BYTES);
    const m = machine({ worker: true, translators: 0, inFlightMs: 100, holdMs: 0,
        batchRegions: 2, maxBatchRegions: 2, run: { memory: run.memory, pages: run.pages,
            // The workspace's range, and the runtime's tables in places of their own.
            place: (/** @type {number} */ bytes)=>(bytes === WORKER_WORKSPACE_BYTES ? space
                : run.place(bytes)),
            give(/** @type {number} */ from){
                returned ||= from === space;
                from !== space && run.give(from);
            } } });
    try
    {
        m.runtime.attachTranslator?.(fake.adapter);
        await untilTranslatorsLoaded(m, 1);
        for (const address of [0x2000, 0x3000])
        {
            m.write(address, piece(2, 100, 3).code);
            m.runtime.noteHot(address, 0, address === 0x2000 ? 8 : 2);
        }
        await translateUntil(m, ()=>fake.batches.length > 0);
        const [sent] = fake.batches;
        const { id, relink } = readRequest(batchWords({ memory: run.memory, at: space,
            bytes: WORKER_WORKSPACE_BYTES }), sent, { maxBlocks: 128 }, run.memory);
        assert.equal(relink.jobs.length, 2);
        assert.equal(Atomics.load(progress, 0), 0);
        for (let job = 1; job <= 2; job++)
        {
            Atomics.store(progress, 0, job);
            await later(60);
            await m.runtime.translatePending();
            assert.ok(!fake.terminated());
        }
        await translateUntil(m, fake.terminated);
        const { refusedWhy } = /** @type {any} */ (m.runtime.diagnostics());
        assert.match(Object.keys(refusedWhy).join(), /silent at 3000/);
        assert.equal(returned, false);
        fake.say({ batch: id, get tail(){
            throw new Error('read a cancelled record');
        } });
        assert.ok(m.runtime.entryOf(0x3000) < 0);
    }
    finally
    {
        await m.runtime.flush();
        run.give(space);
        run.give(at);
    }
});

test('what holds the engine\'s thread past its share is told, by what it was and for how long',
    async t=>{
        const m = machine({ worker: true, translators: 1, timings: true });
        try
        {
            await untilTranslatorsLoaded(m, 1);
            // Every look at the clock finds a millisecond gone.
            let passed = 0;
            const { now } = performance;
            t.mock.method(performance, 'now', ()=>now.call(performance) + ++passed);
            m.write(0x2000, piece(0, 100, 3).code);
            m.runtime.noteHot(0x2000, 0, 64);
            await translateUntil(m, ()=>m.runtime.entryOf(0x2000) >= 0);
            const { held, heldOver } = /** @type {any} */ (m.runtime.diagnostics());
            assert.ok(held['a batch\'s answer'].times === 1, JSON.stringify(held));
            for (const { times, longestMs } of Object.values(held))
            {
                assert.ok(times >= 1 && longestMs >= heldOver);
            }
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('a run that ends in the middle of publishing a batch has stored the whole of it', async()=>{
    /** @type {Map<string, Uint8Array>} */
    const records = new Map();
    const store = { get: async(/** @type {string} */ key)=>records.get(key) ?? null,
        put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
            records.set(key, bytes.slice());
        } };
    // A share of the thread so small that a call publishes one region.
    const m = machine({ worker: true, translators: 0, store, bundleId: 'test', holdMs: 1e-6,
        leafCalls: false, formsApart: false });
    const fake = fakeTranslator();
    const starts = Array.from({ length: 12 }, (_, k)=>0x2000 + k * 0x200);
    m.runtime.attachTranslator?.(fake.adapter);
    starts.forEach((at, k)=>m.write(at, piece(k, 20, 2).code));
    starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
    const published = ()=>starts.filter(at=>m.runtime.entryOf(at) >= 0).length;
    let answered = 0;
    while (published() === 0)
    {
        await m.runtime.translatePending();
        await later(1);
        for (; answered < fake.batches.length; answered++)
        {
            const { id, relink, layout, features, options } = fake.batches[answered];
            fake.say({ id,
                batch: relinkBatch(relink, layout, features, options) });
        }
    }
    const made = fake.batches.reduce((sum, { relink })=>sum + relink.jobs.length, 0);
    assert.ok(published() < made, `${published()} of ${made} published`);
    await m.runtime.flush();
    const regions = [...records.keys()].filter(key=>!key.includes('/module/'));
    assert.equal(regions.length, made, regions.join(' '));
});

for (const [when, config, wait] of /** @type {const} */ ([
    ['its answer comes', { translators: 0 }, 'batch'],
    ['a batch is half published', { translators: 0, holdMs: 1e-6 }, 'one'],
]))
{
    test(`a runtime that ended writes nothing more into its tables: ended as ${when}`, async()=>{
        // An executor closed and opened again has the same pages, cleared for it. The one before,
        // its worker not stopped at once, published a translator's answer there: the new one's
        // code called functions its table never had.
        const m = machine({ worker: true, leafCalls: false, formsApart: false, ...config });
        const fake = fakeTranslator();
        const starts = Array.from({ length: 12 }, (_, k)=>0x2000 + k * 0x200);
        m.runtime.attachTranslator?.(fake.adapter);
        starts.forEach((at, k)=>m.write(at, piece(k, 20, 2).code));
        starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
        const answers = ()=>fake.batches.splice(0).forEach(
            ({ id, relink, layout, features, options })=>fake.say({ id,
                batch: relinkBatch(relink, layout, features, options) }));
        const published = ()=>starts.filter(at=>m.runtime.entryOf(at) >= 0).length;
        while (wait === 'batch' ? fake.batches.length === 0 : published() === 0)
        {
            await m.runtime.translatePending();
            await later(1);
            if (wait === 'one')
            {
                answers();
            }
        }
        assert.ok(published() < starts.length, `${published()} published`);
        m.runtime.releaseModules?.();
        const tables = new Uint8Array(m.memory.buffer, m.layout.tables, tablesSize(m.layout));
        tables.fill(0);
        answers();
        for (let turn = 0; turn < 20; turn++)
        {
            await later(2);
        }
        const written = tables.findIndex(byte=>byte !== 0);
        assert.equal(written, -1, `byte ${written} of its tables`);
    });
}

/** A batch of three regions a translator answered, the second with a function its first call
 * would be felt of. */
async function withOneLarge(config = {}){
    const compiler = fakeCompiler();
    const m = machine({ worker: true, translators: 0, leafCalls: false, formsApart: false,
        openAhead: compiler.open, ...config }, { placed: true });
    const fake = fakeTranslator();
    const starts = [0x2000, 0x3000, 0x4000];
    m.runtime.attachTranslator?.(fake.adapter);
    starts.forEach((at, k)=>m.write(at, piece(k + 1, 20, 2).code));
    starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
    while (fake.batches.length === 0)
    {
        await m.runtime.translatePending();
        await later(1);
    }
    const { id, relink, layout, features, options } = fake.batches[0];
    const batch = relinkBatch(relink, layout, features, options);
    const entries = relink.jobs.map((/** @type {any} */ job)=>job.entry);
    assert.equal(entries.length, 3);
    fake.say({ id, batch, large: ['r1'] });
    const has = ()=>entries.map((/** @type {number} */ at)=>m.runtime.entryOf(at) >= 0);
    while (!has()[0] || !has()[2])
    {
        await m.runtime.translatePending();
        await later(1);
    }
    return { m, fake, compiler, held: entries[1], published: ()=>has()[1] };
}

/** `WebAssembly.compile` answering only as the test says, till `restore`. */
function compileHeld(){
    const { compile } = WebAssembly;
    /** @type {(() => void)[]} */
    const held = [];
    WebAssembly.compile = /** @type {any} */ ((/** @type {any} */ bytes)=>{
        const module = compile(bytes);
        return new Promise(resolve=>{
            held.push(()=>resolve(module));
        });
    });
    return { held, restore: ()=>{ WebAssembly.compile = compile; } };
}

/** A translator's answer whose module the engine is compiling still. @param {number[]} starts */
async function answeredUncompiled(starts, config = {}){
    const m = machine({ worker: true, translators: 0, formsApart: false, ...config });
    const fake = fakeTranslator();
    m.runtime.attachTranslator?.(fake.adapter);
    starts.forEach((at, k)=>m.write(at, piece(k + 1, 20, 2).code));
    starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
    while (fake.batches.length === 0)
    {
        await m.runtime.translatePending();
        await later(1);
    }
    const compiles = compileHeld();
    const { id, relink, layout, features, options } = fake.batches[0];
    const batch = relinkBatch(relink, layout, features, options);
    fake.say({ id, batch });
    return { m, fake, batch, compiles, async turns(){
        for (let turn = 0; turn < 20; turn++)
        {
            await m.runtime.translatePending();
            await later(1);
        }
    } };
}

test('a region whose module the engine compiles is on its way: not asked for again, nor there yet,'
    + ' and its translator takes the next batch', async()=>{
    const { m, fake, compiles, turns } = await answeredUncompiled([0x2000, 0x3000]);
    try
    {
        assert.equal(compiles.held.length, 1);
        m.runtime.noteHot(0x2000, 0, 64);
        m.runtime.noteHot(0x3000 + piece(0, 0, 0).loop, 0, 64);
        await turns();
        assert.deepEqual([fake.batches.length, m.runtime.entryOf(0x2000)], [1, -1]);
        m.write(0x5000, piece(9, 20, 2).code);
        m.runtime.noteHot(0x5000, 0, 64);
        await turns();
        assert.deepEqual(fake.batches[1]?.relink.jobs.map((/** @type {any} */ job)=>job.entry),
            [0x5000]);
        compiles.held[0]();
        await translateUntil(m, ()=>m.runtime.entryOf(0x2000) >= 0
            && m.runtime.entryOf(0x3000) >= 0);
        m.setReg(4, 0x80000);
        assert.equal(m.runtime.run(m.runtime.entryOf(0x2000), 1000).kind, 'halt');
    }
    finally
    {
        compiles.restore();
        await m.runtime.flush();
    }
});

test('code written over while its module compiles is not what runs: it is asked for again',
    async()=>{
        const { m, fake, compiles, turns } = await answeredUncompiled([0x2000]);
        try
        {
            // mov eax, 7; hlt
            m.write(0x2000, [0xb8, 7, 0, 0, 0, 0xf4]);
            m.runtime.codeWritten(0x2000, 6);
            compiles.held[0]();
            compiles.restore();
            await turns();
            assert.equal(m.runtime.entryOf(0x2000), -1, 'the old code is not published');
            m.runtime.noteHot(0x2000, 0, 64);
            await turns();
            const { id, relink, layout, features, options } = fake.batches[1];
            fake.say({ id, batch: relinkBatch(relink, layout, features, options) });
            await translateUntil(m, ()=>m.runtime.entryOf(0x2000) >= 0);
            assert.equal(m.runtime.run(m.runtime.entryOf(0x2000), 1000).kind, 'halt');
            assert.equal(m.reg(0), 7);
        }
        finally
        {
            compiles.restore();
            await m.runtime.flush();
        }
    });

test('an answer that cannot be published is said as a loss, and its translator goes on', async()=>{
    /** @type {string[]} */
    const lost = [];
    const { m, fake, batch, compiles, turns } = await answeredUncompiled([0x2000],
        { onLoss: (/** @type {string} */ said)=>lost.push(said) });
    try
    {
        // The rows of the answer are gone by the time it is published.
        batch.rows.words = /** @type {any} */ (null);
        compiles.held[0]();
        await turns();
        assert.equal(lost.length, 1);
        assert.match(lost[0], /publishing hot code failed/);
        m.write(0x5000, piece(9, 20, 2).code);
        m.runtime.noteHot(0x5000, 0, 64);
        await turns();
        assert.equal(fake.batches[1]?.relink.jobs.at(-1).entry, 0x5000);
    }
    finally
    {
        compiles.restore();
        await m.runtime.flush();
    }
});

test('a module compiled after its machine closed publishes nothing', async()=>{
    const { m, compiles } = await answeredUncompiled([0x2000]);
    await m.runtime.flush();
    compiles.held[0]();
    compiles.restore();
    await later(5);
    assert.equal(m.runtime.entryOf(0x2000), -1);
    assert.deepEqual(/** @type {any} */ (m.runtime.diagnostics()).refused, {});
});

test('where the engine compiles nothing at a first call no translator is handed a module',
    async()=>{
        const { m, fake, compiler, published } = await withOneLarge({ engine: 'JavaScriptCore',
            maxRegionBlocks: undefined });
        try
        {
            await translateUntil(m, published);
            assert.deepEqual([fake.batches.length, compiler.workers.opened], [1, 0],
                'the batch alone');
            assert.equal(/** @type {any} */ (m.runtime.diagnostics()).firstCalls.left, 0);
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('a region with a function its first call would be felt of waits for it, and no other does',
    async()=>{
        const { m, fake, compiler, held, published } = await withOneLarge();
        try
        {
            const [asked] = compiler.asked;
            assert.deepEqual([asked.ahead, published()], [['r1'], false]);
            // Its loop's head met meanwhile is on its way: not formed again. Another is taken.
            m.write(0x5000, piece(9, 20, 2).code);
            m.runtime.noteHot(held + piece(0, 0, 0).loop, 0, 64);
            m.runtime.noteHot(0x5000, 0, 64);
            while (fake.batches.length === 1)
            {
                await m.runtime.translatePending();
                await later(1);
            }
            assert.deepEqual(fake.batches[1].relink.jobs.map((/** @type {any} */ job)=>job.entry),
                [0x5000]);
            assert.equal(published(), false);
            asked.say(1);
            await translateUntil(m, published);
            assert.ok(published());
            const { waitedCompiled } = /** @type {any} */ (m.runtime.diagnostics());
            assert.equal(waitedCompiled, 1);
            m.setReg(4, 0x80000);
            assert.equal(m.runtime.run(m.runtime.entryOf(held), 1000).kind, 'halt');
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('a translator silent over a large function does not keep its region from running', async()=>{
    const { m, published } = await withOneLarge({ inFlightMs: 60 });
    try
    {
        assert.equal(published(), false);
        await translateUntil(m, published);
        assert.ok(published());
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('a region that waits for its large function is not published once its code is written',
    async()=>{
        const { m, compiler, held, published } = await withOneLarge();
        try
        {
            m.write(held, piece(77, 20, 2).code);
            m.runtime.stored(held, 16);
            compiler.asked[0].say(1);
            await later(5);
            await m.runtime.translatePending();
            assert.equal(published(), false);
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('a region that waits for its large function is in the store meanwhile', async()=>{
    /** @type {Map<string, Uint8Array>} */
    const records = new Map();
    const { m, published } = await withOneLarge({ bundleId: 'test',
        store: { get: async(/** @type {string} */ key)=>records.get(key) ?? null,
            put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
                records.set(key, bytes.slice());
            } } });
    const stored = ()=>[...records.keys()].filter(key=>!key.includes('/module/')).length;
    assert.deepEqual([published(), stored()], [false, 3]);
    await m.runtime.flush();
    assert.equal(stored(), 3);
});

for (const seed of [21, 22])
{
    test(`held back for its functions to be compiled, every region runs the same (seed ${seed})`,
        async()=>{
            const { runs: inline } = await observe(seed, {}, undefined, { placed: true });
            const { runs, waited } = await observe(seed, { worker: true, translators: 2,
                firstCallBytes: 1 }, undefined, { placed: true });
            assert.deepEqual(runs, inline);
            assert.ok(waited >= 12, `${waited} waited`);
        });
}

for (const gatherMs of [0, 300])
{
    test(`new code met after a batch ${gatherMs === 0 ? 'goes at once'
        : 'waits for more, and goes with it on time, nobody asking'}`, async()=>{
        const m = machine({ worker: true, translators: 0, gatherMs, holdMs: 1000 });
        const fakes = [fakeTranslator(), fakeTranslator(), fakeTranslator()];
        const sent = ()=>fakes.map(({ batches })=>batches.length);
        /** @param {number} at */
        const met = async at=>{
            m.write(at, piece(at >> 12, 100, 3).code);
            m.runtime.noteHot(at, 0, 2);
            await m.runtime.translatePending();
        };
        try
        {
            fakes.forEach(({ adapter })=>m.runtime.attachTranslator?.(adapter));
            await later(20);
            await met(0x2000);
            const from = performance.now();
            assert.equal(sent().reduce((sum, one)=>sum + one), 1, 'the first waits for nothing');
            await met(0x3000);
            await met(0x4000);
            if (gatherMs === 0)
            {
                assert.deepEqual(sent(), [1, 1, 1], 'each is a batch of its own');
                return;
            }
            assert.equal(sent().reduce((sum, one)=>sum + one), 1, 'the next two wait');
            while (sent().reduce((sum, one)=>sum + one) === 1 && performance.now() - from < 5000)
            {
                await later(5);
            }
            assert.ok(performance.now() - from >= gatherMs - 20, 'no sooner');
            const jobs = fakes.flatMap(({ batches })=>batches).slice(1)
                .map(({ relink, first })=>(relink ?? first).jobs.length);
            assert.deepEqual(jobs, [2], 'in one');
        }
        finally
        {
            await m.runtime.flush();
        }
    });
}

test('new code that waits goes as a translator answers, though its timer never comes', async()=>{
    const GATHER = 300;
    const m = machine({ worker: true, translators: 0, gatherMs: GATHER, holdMs: 1000 });
    // One with a batch out, one free: what waits, waits for more to go with it alone.
    const fakes = [fakeTranslator(), fakeTranslator()];
    const sent = ()=>fakes.flatMap(({ batches })=>batches);
    const { setTimeout: set } = globalThis;
    // A worker's timer comes only once its messages are through, on one engine.
    globalThis.setTimeout = /** @type {any} */ ((/** @type {any} */ run, /** @type {number} */ ms,
        /** @type {any[]} */ ...rest)=>(ms > GATHER / 2 && ms <= GATHER ? 0
        : set(run, ms, ...rest)));
    try
    {
        fakes.forEach(({ adapter })=>m.runtime.attachTranslator?.(adapter));
        await later(20);
        for (const at of [0x2000, 0x3000])
        {
            m.write(at, piece(at >> 12, 100, 3).code);
            m.runtime.noteHot(at, 0, 2);
            await m.runtime.translatePending();
        }
        assert.equal(sent().length, 1);
        await new Promise(resolve=>set(resolve, GATHER + 20));
        assert.equal(sent().length, 1, 'no timer came, and nobody asked');
        // An answer with nothing to publish.
        const from = fakes.find(({ batches })=>batches.length > 0);
        from?.say({ id: from.batches[0].id, batch: null, message: 'the worker failed' });
        await later(50);
        assert.equal(sent().length, 2);
    }
    finally
    {
        globalThis.setTimeout = set;
        await m.runtime.flush();
    }
});
