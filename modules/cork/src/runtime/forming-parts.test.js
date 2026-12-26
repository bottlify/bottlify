/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A batch formed over several calls (`holdMs`), the guest running between
 * them, and the store's hits compiled off the thread and published a few at a
 * call: what they publish runs as what a batch formed and published whole
 * publishes (the gate of the second path), and a region formed before the
 * guest wrote its code over is not what runs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { createForming } from './forming.js';
import { createRelink } from './relink.js';
import { memoryTranslationStore } from './cache.js';
import { features as probeFeatures } from '../wasm/features.js';
import { callingLoop, machine, observe, piece, translateUntil, untilTranslatorsLoaded }
    from '../testing/seeded-pieces.js';
import { Candidates } from './candidates.js';
import { heldTranslator } from '../testing/held-translator.fixture.js';

/** Why a test of the entry hash cannot run here. */
const NO_TAIL_CALLS = 'this host\'s wasm has no tail calls: every region leaves for the host'
    + ' and there is no entry hash';

/** A share no region fits in: every call forms one candidate and leaves the rest. */
const ONE_A_CALL = { holdMs: 1e-6 };

for (const seed of [21, 22, 23, 24])
{
    test(`a batch formed and published a region a call runs as one formed and published whole`
        + ` (seed ${seed})`, async()=>{
        const config = { worker: true, translators: 1, batchRegions: 4, maxBatchRegions: 4 };
        const whole = await observe(seed, { ...config, holdMs: 0 });
        const parts = await observe(seed, { ...config, ...ONE_A_CALL });
        assert.ok(!whole.runs.includes('untranslated'), 'every start translated');
        assert.equal(whole.formedInPart, 0);
        assert.ok(parts.formedInPart > 0, 'batches were formed over several calls');
        assert.ok(parts.publishedInPart > 0, 'translators\' answers published over several');
        assert.deepEqual(parts.runs, whole.runs);
    });
}

for (const seed of [31, 32, 33])
{
    test(`the store's hits compiled apart and published a few at a call run as published at`
        + ` once (seed ${seed})`, async()=>{
        const kept = { worker: true, translators: 1, batchRegions: 4, maxBatchRegions: 4,
            bundleId: 'test' };
        // Each runtime compiles its hits' modules itself: none kept for the others.
        const config = { ...kept, sharedModuleBytes: 0 };
        const store = memoryTranslationStore();
        const filled = await observe(seed, { ...config, store, holdMs: 0 });
        const whole = await observe(seed, { ...config, store, holdMs: 0 });
        const parts = await observe(seed, { ...config, store, ...ONE_A_CALL });
        assert.ok(!filled.runs.includes('untranslated'), 'every start translated');
        assert.equal(whole.compiledApart, 0);
        assert.ok(whole.cacheHits > 0 && parts.cacheHits > 0, 'the store answered both');
        assert.ok(parts.compiledApart > 0, 'modules compiled off the thread');
        assert.ok(parts.publishedInPart > 0, 'hits published over several calls');
        assert.deepEqual(whole.runs, filled.runs);
        assert.deepEqual(parts.runs, filled.runs);
        // And with them kept: the modules the first compiled, published a few at a call.
        const sharing = memoryTranslationStore();
        await observe(seed, { ...kept, store: sharing, holdMs: 0 });
        const shared = await observe(seed, { ...kept, store: sharing, ...ONE_A_CALL });
        assert.ok(shared.sharedModules > 0, 'modules taken as the first compiled them');
        assert.deepEqual(shared.runs, filled.runs);
    });
}

/**
 * A store that answers at once, as a directory store in a worker does through its synchronous
 * handle (`getNow`).
 * @returns {import('../../../core/src/layers/cpu/engine.js').TranslationStore}
 */
function storeNow(){
    /** @type {Map<string, Uint8Array>} */
    const records = new Map();
    return {
        get: async key=>records.get(key) ?? null,
        getNow: key=>records.get(key) ?? null,
        put: async(key, bytes)=>{
            records.set(key, bytes);
        },
    };
}

for (const seed of [34, 35, 36])
{
    test(`a batch's lookups answered a record a call run as answered at once (seed ${seed})`,
        async()=>{
            const config = { worker: true, translators: 1, batchRegions: 4, maxBatchRegions: 4,
                bundleId: 'test' };
            const store = storeNow();
            const filled = await observe(seed, { ...config, store, holdMs: 0 });
            const whole = await observe(seed, { ...config, store, holdMs: 0 });
            const parts = await observe(seed, { ...config, store, ...ONE_A_CALL });
            assert.ok(!filled.runs.includes('untranslated'), 'every start translated');
            assert.equal(whole.lookedUpInPart, 0);
            assert.ok(whole.cacheHits > 0 && parts.cacheHits > 0, 'the store answered both');
            assert.ok(parts.lookedUpInPart > 0, 'answers read over several calls');
            assert.deepEqual(whole.runs, filled.runs);
            assert.deepEqual(parts.runs, filled.runs);
        });
}

for (const seed of [51, 52, 53])
{
    test(`a batch formed a region a call while another executor waits for this thread runs as`
        + ` one formed whole (seed ${seed})`, async()=>{
        const config = { worker: true, translators: 1, batchRegions: 4, maxBatchRegions: 4,
            holdMs: 0 };
        const whole = await observe(seed, config);
        const asked = await observe(seed, { ...config, awaited: ()=>true });
        assert.ok(!whole.runs.includes('untranslated'), 'every start translated');
        assert.equal(whole.answeredFirst, 0);
        assert.ok(asked.answeredFirst > 0 && asked.formedInPart > 0,
            'forming stopped at a region for the ask');
        assert.deepEqual(asked.runs, whole.runs);
    });
}

for (const seed of [54, 55])
{
    test(`a batch's lookups stopped for another executor's ask run as answered at once`
        + ` (seed ${seed})`, async()=>{
        const config = { worker: true, translators: 1, batchRegions: 4, maxBatchRegions: 4,
            bundleId: 'test', holdMs: 0 };
        const store = storeNow();
        const filled = await observe(seed, { ...config, store });
        const asked = await observe(seed, { ...config, store, awaited: ()=>true });
        assert.ok(asked.cacheHits > 0, 'the store answered');
        assert.ok(asked.lookedUpInPart > 0, 'answers read over several calls');
        assert.deepEqual(asked.runs, filled.runs);
    });
}

for (const seed of [41, 42])
{
    test(`regions a relink moves a region a call run as moved at once (seed ${seed})`,
        async()=>{
            const config = { worker: true, translators: 1, batchRegions: 2, maxBatchRegions: 2,
                relinkAfter: 2, relinkUnrun: true, relinkRegions: 4, relinkQuiet: 0 };
            const whole = await observe(seed, { ...config, holdMs: 0 });
            const parts = await observe(seed, { ...config, ...ONE_A_CALL });
            assert.ok(!whole.runs.includes('untranslated'), 'every start translated');
            assert.ok(whole.relinked > 0 && parts.relinked > 0, 'relinks moved regions');
            assert.deepEqual(parts.runs, whole.runs);
        });
}

/**
 * What a start runs to from cleared registers: its exit, retired count and registers.
 * @param {ReturnType<typeof machine>} m @param {number} at
 */
const runFrom = (m, at)=>{
    for (let r = 0; r < 8; r++)
    {
        m.setReg(r, r === 4 ? 0x80000 : 0);
    }
    const exit = m.runtime.run(m.runtime.entryOf(at), 1_000_000);
    return [exit.kind, exit.retired, m.reg(0), m.reg(1), m.reg(3)];
};

test('a region formed before the guest wrote its code over is not what runs', async()=>{
    const m = machine({ worker: true, translators: 1, batchRegions: 2, maxBatchRegions: 2,
        ...ONE_A_CALL });
    const written = piece(7, 50, 11).code;
    const reference = machine({});
    try
    {
        await untilTranslatorsLoaded(m, 1);
        m.write(0x2000, piece(1, 100, 3).code);
        m.write(0x3000, piece(2, 100, 5).code);
        // The hotter first, so it is the one formed before the write.
        m.runtime.noteHot(0x2000, 0, 64);
        m.runtime.noteHot(0x3000, 0, 2);
        await m.runtime.translatePending();
        assert.equal(/** @type {any} */ (m.runtime.diagnostics()).formedInPart, 1,
            'one formed, the other left');
        m.write(0x2000, written);
        await translateUntil(m, ()=>m.runtime.entryOf(0x3000) >= 0);
        assert.ok(m.runtime.entryOf(0x3000) >= 0, 'the batch was published');
        // Asked for again by itself, and by now it may be there: of the bytes there now.
        await translateUntil(m, ()=>m.runtime.entryOf(0x2000) >= 0);
        assert.ok(m.runtime.entryOf(0x2000) >= 0, 'formed again');

        reference.write(0x2000, written);
        reference.runtime.noteHot(0x2000, 0, 64);
        await reference.runtime.translatePending();
        assert.deepEqual(runFrom(m, 0x2000), runFrom(reference, 0x2000));
    }
    finally
    {
        await m.runtime.flush();
        await reference.runtime.flush();
    }
});

test('a batch left half formed is formed on with no further ask', async()=>{
    const m = machine({ worker: true, translators: 1, batchRegions: 3, maxBatchRegions: 3,
        ...ONE_A_CALL });
    try
    {
        await untilTranslatorsLoaded(m, 1);
        const starts = [0x2000, 0x3000, 0x4000];
        starts.forEach((at, i)=>m.write(at, piece(i, 100, 3).code));
        for (const at of starts)
        {
            m.runtime.noteHot(at, 0, 2);
        }
        await m.runtime.translatePending();
        // Only the event loop from here: the runtime calls itself back.
        while (!starts.every(at=>m.runtime.entryOf(at) >= 0))
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        assert.deepEqual(starts.map(at=>m.runtime.entryOf(at) >= 0), [true, true, true]);
        assert.equal(/** @type {any} */ (m.runtime.diagnostics()).formedInPart, 2);
    }
    finally
    {
        await m.runtime.flush();
    }
});

const turn = ()=>new Promise(resolve=>setTimeout(resolve, 5));

/**
 * Has a batch of two half formed, and the translator it was taken for taken back before the
 * runtime's own call forms the other. On a loaded machine that call may come within a turn
 * here, and the batch is out: false, and the caller begins again with another machine.
 *
 * @param {ReturnType<typeof machine>} m @param {ReturnType<typeof heldTranslator>} translator
 */
async function takenHalfFormed(m, translator){
    const formedInPart = ()=>/** @type {any} */ (m.runtime.diagnostics()).formedInPart;
    // Asked until the credit an earlier batch spent has come back.
    while (formedInPart() === 0 && translator.held.length === 0)
    {
        await turn();
        await m.runtime.translatePending();
    }
    if (translator.held.length > 0)
    {
        return false;
    }
    assert.equal(formedInPart(), 1, 'one of the two formed');
    m.runtime.detachTranslator?.(translator.adapter);
    return true;
}

/** @param {() => Promise<boolean>} attempt  whether it met the moment it is about */
async function untilMet(attempt){
    for (let tries = 0; tries < 50; tries++)
    {
        if (await attempt())
        {
            return;
        }
    }
    assert.fail('the batch was out before its translator was taken, fifty times');
}

test('a batch formed whole after the pool took its translator back waits for another one',
    ()=>untilMet(async()=>{
        const m = machine({ worker: true, translators: 0, batchRegions: 2, maxBatchRegions: 2,
            ...ONE_A_CALL });
        const busy = heldTranslator();
        const taken = heldTranslator();
        try
        {
            m.runtime.attachTranslator?.(busy.adapter);
            busy.ready();
            m.runtime.attachTranslator?.(taken.adapter);
            taken.ready();
            [0x2000, 0x3000, 0x4000].forEach((at, i)=>m.write(at, piece(i, 100, 3).code));
            m.runtime.noteHot(0x2000, 0, 64);
            await m.runtime.translatePending();
            assert.equal(busy.held.length, 1, 'the first batch is with the first translator');
            m.runtime.noteHot(0x3000, 0, 2);
            m.runtime.noteHot(0x4000, 0, 2);
            const diagnostics = ()=>/** @type {any} */ (m.runtime.diagnostics());
            if (!await takenHalfFormed(m, taken))
            {
                return false;
            }
            while (diagnostics().formedWaiting === 0)
            {
                await turn();
                await m.runtime.translatePending();
            }
            assert.ok(diagnostics().formedWaiting > 0, 'formed whole, and waiting');
            assert.deepEqual([m.runtime.entryOf(0x3000), m.runtime.entryOf(0x4000)], [-1, -1],
                'not emitted on this thread');
            const lent = heldTranslator();
            m.runtime.attachTranslator?.(lent.adapter);
            lent.ready();
            while (lent.held.length === 0)
            {
                await turn();
            }
            assert.equal(lent.held.length, 1, 'the translator lent next takes it');
            assert.equal(lent.held[0].relink.jobs.length, 2);
            return true;
        }
        finally
        {
            await m.runtime.flush();
        }
    }));

test('a batch formed whole while the only translator is replaced waits for the one loading',
    ()=>untilMet(async()=>{
        const m = machine({ worker: true, translators: 0, batchRegions: 2, maxBatchRegions: 2,
            ...ONE_A_CALL });
        const first = heldTranslator();
        try
        {
            m.runtime.attachTranslator?.(first.adapter);
            first.ready();
            [0x3000, 0x4000].forEach((at, i)=>m.write(at, piece(i, 100, 3).code));
            m.runtime.noteHot(0x3000, 0, 2);
            m.runtime.noteHot(0x4000, 0, 2);
            const diagnostics = ()=>/** @type {any} */ (m.runtime.diagnostics());
            if (!await takenHalfFormed(m, first))
            {
                return false;
            }
            // The pool lends another in its place, still loading.
            const next = heldTranslator();
            m.runtime.attachTranslator?.(next.adapter);
            while (diagnostics().formedWaiting === 0)
            {
                await turn();
                await m.runtime.translatePending();
            }
            assert.ok(diagnostics().formedWaiting > 0, 'formed whole, and waiting');
            assert.deepEqual([m.runtime.entryOf(0x3000), m.runtime.entryOf(0x4000)], [-1, -1],
                'not emitted on this thread');
            next.ready();
            while (next.held.length === 0)
            {
                await turn();
            }
            assert.equal(next.held.length, 1, 'the translator loaded takes it');
            assert.equal(next.held[0].relink.jobs.length, 2);
            return true;
        }
        finally
        {
            await m.runtime.flush();
        }
    }));

test('nothing is emitted here while the translator loads: the batch waits for it', async()=>{
    const config = { worker: true, translators: 0, batchRegions: 4, maxBatchRegions: 4 };
    const starts = [0x2000, 0x3000, 0x4000];
    /** @param {ReturnType<typeof machine>} m */
    const translated = m=>starts.filter(at=>m.runtime.entryOf(at) >= 0).length;
    /** @param {ReturnType<typeof machine>} m */
    const lend = m=>{
        const loading = heldTranslator();
        m.runtime.attachTranslator?.(loading.adapter);
        starts.forEach((at, i)=>m.write(at, piece(i, 100, 3).code));
        for (const at of starts)
        {
            m.runtime.noteHot(at, 0, 2);
        }
        return loading;
    };
    const whole = machine({ ...config, holdMs: 0 });
    const held = machine(config);
    try
    {
        lend(whole);
        await turn();
        await whole.runtime.translatePending();
        assert.equal(translated(whole), starts.length, 'unbounded, one batch emitted here');
        const loading = lend(held);
        for (let i = 0; i < 40; i++)
        {
            await turn();
            await held.runtime.translatePending();
        }
        assert.equal(translated(held), 0, 'nothing emitted here');
        assert.ok(/** @type {any} */ (held.runtime.diagnostics()).formedWaiting > 0,
            'formed, and waiting');
        loading.ready();
        while (loading.held.length === 0)
        {
            await turn();
        }
        assert.equal(loading.held.length, 1, 'the translator loaded takes the batch');
        assert.equal(loading.held[0].relink.jobs.length, starts.length);
    }
    finally
    {
        await whole.runtime.flush();
        await held.runtime.flush();
    }
});

test('with no translator left, a batch emitted here is one region', async()=>{
    const m = machine({ worker: true, translators: 0, batchRegions: 4, maxBatchRegions: 4 });
    const starts = [0x2000, 0x3000, 0x4000];
    const translated = ()=>starts.filter(at=>m.runtime.entryOf(at) >= 0).length;
    // Counted by module, each batch emitted here being one: a call that overdrew the
    // credit (`holdMs`) has the runtime call itself back once it is back, which may be
    // during a turn below, so the regions one of these calls finds new may be two batches.
    const batchesOfOne = ()=>{
        const { regions, modules } = /** @type {any} */ (m.runtime.diagnostics());
        return regions === modules;
    };
    try
    {
        const gone = heldTranslator();
        m.runtime.attachTranslator?.(gone.adapter);
        gone.lose();
        starts.forEach((at, i)=>m.write(at, piece(i, 100, 3).code));
        for (const at of starts)
        {
            m.runtime.noteHot(at, 0, 2);
        }
        while (translated() < starts.length)
        {
            await turn();
            await m.runtime.translatePending();
            assert.ok(batchesOfOne(), 'a region a batch');
        }
        assert.equal(translated(), starts.length, 'each emitted here in a batch of its own');
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('a batch\'s store hits start compiling their modules a share at a call', async()=>{
    // Compiled by the runtime itself, not taken as the filling one compiled them.
    const config = { worker: true, translators: 1, bundleId: 'test', sharedModuleBytes: 0 };
    const store = memoryTranslationStore();
    const starts = [0x2000, 0x3000, 0x4000, 0x5000];
    /** @param {ReturnType<typeof machine>} m */
    const translated = m=>starts.every(at=>m.runtime.entryOf(at) >= 0);
    // Stored a region a batch: a module of its own each.
    const fill = machine({ ...config, store, batchRegions: 1, maxBatchRegions: 1, holdMs: 0 });
    try
    {
        await untilTranslatorsLoaded(fill, 1);
        starts.forEach((at, i)=>fill.write(at, piece(i, 100, 3).code));
        for (const at of starts)
        {
            fill.runtime.noteHot(at, 0, 2);
        }
        await translateUntil(fill, ()=>translated(fill));
        assert.ok(translated(fill), 'every start translated and stored');
    }
    finally
    {
        await fill.runtime.flush();
    }
    const m = machine({ ...config, store, batchRegions: 4, maxBatchRegions: 4, ...ONE_A_CALL });
    // The compiles started in one run of this thread, at most: the share a call allows.
    const compile = WebAssembly.compile;
    let inRun = 0;
    let most = 0;
    WebAssembly.compile = bytes=>{
        if (inRun++ === 0)
        {
            queueMicrotask(()=>{
                inRun = 0;
            });
        }
        most = Math.max(most, inRun);
        return compile(bytes);
    };
    try
    {
        await untilTranslatorsLoaded(m, 1);
        starts.forEach((at, i)=>m.write(at, piece(i, 100, 3).code));
        for (const at of starts)
        {
            m.runtime.noteHot(at, 0, 2);
        }
        await translateUntil(m, ()=>translated(m));
        assert.ok(translated(m), 'every start published from the store');
        assert.equal(/** @type {any} */ (m.runtime.diagnostics()).compiledApart, starts.length,
            'each hit\'s module compiled once');
        assert.equal(most, 1, 'a module started at a time');
    }
    finally
    {
        WebAssembly.compile = compile;
        await m.runtime.flush();
    }
});

test('regions formed again with their calls\' callees are formed a share at a call', async t=>{
    if (!probeFeatures().tailCalls)
    {
        t.skip(NO_TAIL_CALLS);
        return;
    }
    // A call is due at its first sample, so both are due in one reading.
    const m = machine({ worker: true, translators: 1, callTargets: true, callReturn: false,
        predictAfter: 1, ...ONE_A_CALL });
    const starts = [0x2000, 0x3000];
    const reforms = ()=>/** @type {any} */ (m.runtime.diagnostics()).reforms;
    /** The loop at `at`, 1600 calls: F and G 800 times each. @param {number} at */
    const run = at=>{
        m.setReg(1, 0);
        m.setReg(2, 0);
        m.setReg(4, 0x80000);
        assert.equal(m.runtime.run(m.runtime.entryOf(at), 1_000_000).kind, 'halt');
        assert.equal(m.reg(2), 800 + 800 * 3);
    };
    try
    {
        await untilTranslatorsLoaded(m, 1);
        for (const at of starts)
        {
            const { code, table, slots, f, g } = callingLoop(at);
            m.write(at, code);
            m.write(table, slots);
            for (const hot of [f, g, at])
            {
                m.runtime.noteHot(hot, 0, 64);
            }
        }
        await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
        assert.equal(reforms(), 0);
        let most = 0;
        while (reforms() < starts.length)
        {
            starts.forEach(run);
            const before = reforms();
            await m.runtime.translatePending();
            most = Math.max(most, reforms() - before);
            await turn();
        }
        assert.equal(reforms(), starts.length, 'both regions formed again');
        assert.equal(most, 1, 'one a call');
        starts.forEach(run);
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('running regions are formed again by a translator alone, however long one is away',
    async t=>{
        if (!probeFeatures().tailCalls)
        {
            t.skip(NO_TAIL_CALLS);
            return;
        }
        // The pool takes an idle translator back in quiet play: forming again then emitted
        // here, up to a batch of regions in one frame.
        const m = machine({ worker: true, translators: 0, callTargets: true, callReturn: false,
            predictAfter: 1, ...ONE_A_CALL });
        const idle = heldTranslator();
        const at = 0x2000;
        const run = ()=>{
            m.setReg(1, 0);
            m.setReg(2, 0);
            m.setReg(4, 0x80000);
            assert.equal(m.runtime.run(m.runtime.entryOf(at), 1_000_000).kind, 'halt');
        };
        try
        {
            m.runtime.attachTranslator?.(idle.adapter);
            idle.ready();
            m.runtime.detachTranslator?.(idle.adapter);
            const { code, table, slots, f, g } = callingLoop(at);
            m.write(at, code);
            m.write(table, slots);
            for (const hot of [f, g, at])
            {
                m.runtime.noteHot(hot, 0, 64);
            }
            await translateUntil(m, ()=>m.runtime.entryOf(at) >= 0);
            const { reforms } = /** @type {any} */ (m.runtime.diagnostics());
            for (let i = 0; i < 20; i++)
            {
                run();
                await m.runtime.translatePending();
                await turn();
            }
            assert.equal(/** @type {any} */ (m.runtime.diagnostics()).reforms, reforms,
                'none on this thread');
            const lent = heldTranslator();
            m.runtime.attachTranslator?.(lent.adapter);
            lent.ready();
            for (let i = 0; i < 200 && lent.held.length === 0; i++)
            {
                run();
                await m.runtime.translatePending();
                await turn();
            }
            assert.equal(lent.held.length, 1, 'the translator lent next takes it');
            assert.deepEqual(lent.held[0].relink.jobs.map((/** @type {any} */ job)=>job.entry), [at]);
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('regions formed again with copies of their loops are formed a share at a call', async()=>{
    const m = machine({ worker: true, translators: 1, ...ONE_A_CALL });
    // mov ecx, 1000; L: call F; dec ecx; jnz L; hlt; F: inc edx; ret -- F is a block
    // of the loop, which the region is formed with no entry into.
    const loop = [0xb9, 0xe8, 0x03, 0, 0, 0xe8, 0x04, 0, 0, 0, 0x49, 0x75, 0xf8, 0xf4, 0x42, 0xc3];
    const starts = [0x2000, 0x3000];
    try
    {
        await untilTranslatorsLoaded(m, 1);
        for (const at of starts)
        {
            m.write(at, loop);
            m.runtime.noteHot(at, 0, 64);
        }
        await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
        assert.deepEqual(starts.map(at=>m.runtime.entryOf(at + 14)), [-1, -1]);
        for (const at of starts)
        {
            for (let i = 0; i < 64; i++)
            {
                m.runtime.missAt?.(at + 14);
            }
        }
        const copied = ()=>/** @type {any} */ (m.runtime.diagnostics()).copied;
        while (copied() === 0)
        {
            await turn();
            await m.runtime.translatePending();
        }
        assert.equal(copied(), 1, 'one formed again in the call that found the share spent');
        await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at + 14) >= 0));
        assert.equal(copied(), 2, 'and the other in a call after');
        for (const at of starts)
        {
            m.setReg(4, 0x80000);
            m.setReg(2, 0);
            assert.equal(m.runtime.run(m.runtime.entryOf(at), 1_000_000).kind, 'halt');
            assert.equal(m.reg(2), 1000);
        }
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('a runtime with no translator says it emitted on its own thread, timings off as shipped',
    async()=>{
        // What a pool that took the translator back reads to lend one again.
        const m = machine({ worker: false, timings: false });
        m.write(0x2000, piece(0, 100, 3).code);
        assert.equal(m.runtime.translatedHere?.(), 0);
        m.runtime.noteHot(0x2000, 0, 64);
        while (m.runtime.entryOf(0x2000) < 0)
        {
            await m.runtime.translatePending();
            await turn();
        }
        assert.ok((m.runtime.translatedHere?.() ?? 0) > 0, 'the time it emitted here');
    });

test('a block of a region formed and not yet published is not queued when it is noted again',
    async()=>{
        // Noted by the interpreter while the region holding it was with the
        // translator, a block was queued, taken into a batch, found covered and
        // dropped, and noted again: a .NET runtime's load spent a seventh of
        // the engine thread over a window doing so.
        const m = machine({ worker: true, translators: 0, batchRegions: 2, maxBatchRegions: 2,
            ...ONE_A_CALL });
        const held = heldTranslator();
        try
        {
            m.runtime.attachTranslator?.(held.adapter);
            held.ready();
            // test eax, eax; jz +1; nop; ret - blocks at 0x2000, 0x2004 and 0x2005.
            m.write(0x2000, [0x85, 0xc0, 0x74, 0x01, 0x90, 0xc3]);
            m.runtime.noteHot(0x2000, 0, 64);
            await m.runtime.translatePending();
            assert.equal(held.held.length, 1, 'the region is with the translator');
            const diagnostics = ()=>/** @type {any} */ (m.runtime.diagnostics());
            assert.equal(diagnostics().queued, 0);
            m.runtime.noteHot(0x2005, 0, 64);
            m.runtime.noteHot(0x2004, 0, 64);
            assert.equal(diagnostics().queued, 0, 'its blocks wait for it, not in the queue');
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('an idle feed checks the workers and hot buckets in place', async()=>{
    const translator = { pending: null };
    const { translateNow } = createForming({
        settings: { translate: true }, profileAt: 0, sampleCalls(){}, readModules(){},
        translators: [translator], freeTranslator: ()=>translator, batchesOut: ()=>false,
        takingOver: ()=>false, toPublish: [],
        leaveOut: new Set(), againDue: ()=>false, candidates: new Candidates(undefined),
        HOT_BUCKET: 3,
        reformStep: ()=>false, relinkStep: ()=>false,
    });
    const bytes = await bytesPerCall(translateNow);
    assert.equal(translateNow(), 0);
    assert.ok(bytes < 16, `${bytes.toFixed(1)} bytes a feed`);
});

test('with no calls due, reforming needs no budget or iterators', ()=>{
    let checks = 0;
    const { reformStep } = createRelink({ settings: {}, holding: ()=>{
        checks++;
        return false;
    } });
    assert.equal(reformStep(null), false);
    assert.equal(checks, 0);
});

test('a merge checks the worker pool only for a new reading', ()=>{
    let checks = 0;
    const { relinkStep } = createRelink({
        settings: { mergeAfter: 1, relinkAfter: 0 }, placedLive: new Set(),
        translatorReady(){
            checks++;
            return false;
        },
    });
    assert.equal(relinkStep(null), false);
    assert.equal(checks, 0);
});

test('regions their records stand for, sent to a translator for want of their module, are not'
    + ' formed here', async()=>{
    /** @type {Map<string, Uint8Array>} */
    const records = new Map();
    const store = {
        get: async(/** @type {string} */ key)=>records.get(key) ?? null,
        put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
            records.set(key, bytes);
        },
    };
    /** @param {object} config @param {(m: ReturnType<typeof machine>) => void} [attach] */
    const run = async(config, attach)=>{
        const m = machine({ store, bundleId: 'test', sharedModuleBytes: 0, ...config });
        attach?.(m);
        [0x2000, 0x3000].forEach((at, i)=>m.write(at, piece(i, 100, 3).code));
        m.runtime.noteHot(0x2000, 0, 64);
        m.runtime.noteHot(0x3000, 0, 64);
        for (let i = 0; i < 20; i++)
        {
            await m.runtime.translatePending();
            await turn();
        }
        const diagnostics = /** @type {any} */ (m.runtime.diagnostics());
        await m.runtime.flush();
        return diagnostics;
    };
    assert.equal((await run({})).cacheMisses, 2);
    // The records stay and their batch's module goes: each region is taken by its record
    // and emitted again.
    for (const key of [...records.keys()].filter(one=>one.includes('/module/')))
    {
        records.delete(key);
    }
    const translator = heldTranslator();
    const again = await run({ worker: true, translators: 0 }, m=>{
        m.runtime.attachTranslator?.(translator.adapter);
        translator.ready();
    });
    assert.deepEqual([again.takenUnformed, again.missNoModule], [2, 2]);
    assert.equal(translator.held[0]?.relink.jobs.length, 2, 'both sent to the translator');
    assert.equal(again.storedFormed, 0, 'the translator forms them; this thread does not');
});

for (const how of /** @type {const} */ (['written', 'lost', 'failed']))
{
    test(`a region that did not come of its batch is sent again: ${how}`, async()=>{
        const m = machine({ worker: true, translators: 0, ...ONE_A_CALL });
        const first = heldTranslator();
        const next = heldTranslator();
        const at = 0x2000;
        const sent = (/** @type {typeof first} */ { held })=>held.flatMap(message=>
            message.relink?.jobs ?? []).map((/** @type {any} */ job)=>job.entry);
        const until = async(/** @type {() => boolean} */ done)=>{
            for (let i = 0; i < 60 && !done(); i++)
            {
                await m.runtime.translatePending();
                await turn();
            }
        };
        try
        {
            m.runtime.attachTranslator?.(first.adapter);
            m.write(at, piece(1, 100, 3).code);
            how !== 'written' && first.ready();
            m.runtime.noteHot(at, 0, 256);
            const waits = ()=>/** @type {any} */ (m.runtime.diagnostics()).formedWaiting > 0;
            await until(how === 'written' ? waits : ()=>first.held.length > 0);
            if (how === 'written')
            {
                // Formed, it waits for the translator to load.
                assert.ok(waits());
                m.write(at, piece(2, 100, 5).code);
                m.runtime.codeWritten(at, 0x20);
                first.ready();
                await until(()=>first.held.length > 0);
                assert.deepEqual(sent(first), [at]);
                return;
            }
            assert.deepEqual(sent(first), [at]);
            how === 'lost' ? first.lose() : first.fail();
            m.runtime.attachTranslator?.(next.adapter);
            next.ready();
            await until(()=>next.held.length + first.held.length > 1);
            assert.deepEqual([...sent(first).slice(1), ...sent(next)], [at]);
        }
        finally
        {
            await m.runtime.flush();
        }
    });
}

test('regions asked for within gatherMs share a module, and none waits for more than that',
    async()=>{
        for (const [gatherMs, most] of [[0, 8], [200, 1]])
        {
            const m = machine({ worker: true, translators: 1, relinkAfter: 0, gatherMs });
            try
            {
                await untilTranslatorsLoaded(m, 1);
                const starts = Array.from({ length: 8 }, (_, k)=>0x2000 + k * 0x400);
                starts.forEach((at, k)=>m.write(at, piece(k, 10, 3).code));
                const askedAt = performance.now();
                for (const at of starts)
                {
                    m.runtime.noteHot(at, 0, 9);
                    const gone = performance.now() + 5;
                    // Asked once each: what waits goes by its own clock.
                    void m.runtime.translatePending();
                    while (performance.now() < gone)
                    {
                        await new Promise(resolve=>setImmediate(resolve));
                    }
                }
                while (starts.some(at=>m.runtime.entryOf(at) < 0))
                {
                    assert.ok(performance.now() - askedAt < 20_000, 'left in the queue');
                    await new Promise(resolve=>setTimeout(resolve, 5));
                }
                const { modules } = /** @type {any} */ (m.runtime.diagnostics());
                assert.ok(gatherMs > 0 ? modules === most : modules > 1 && modules <= most,
                    `${gatherMs} ms: ${modules} modules`);
                assert.ok(performance.now() - askedAt >= gatherMs, 'gone before its time');
            }
            finally
            {
                await m.runtime.flush();
            }
        }
    });

test('code met on and on does not wait for gatherMs, and what waits goes with it', async()=>{
    const m = machine({ worker: true, translators: 1, relinkAfter: 0, gatherMs: 60_000 });
    try
    {
        await untilTranslatorsLoaded(m, 1);
        const starts = [0x2000, 0x2400, 0x2800];
        starts.forEach((at, k)=>m.write(at, piece(k, 10, 3).code));
        const there = ()=>starts.filter(at=>m.runtime.entryOf(at) >= 0).length;
        starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
        for (let asks = 0; asks < 20; asks++)
        {
            await m.runtime.translatePending();
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        assert.equal(there(), 0);
        m.runtime.noteHot(starts[1], 0, 128);
        await translateUntil(m, ()=>there() === starts.length);
        assert.equal(/** @type {any} */ (m.runtime.diagnostics()).modules, 1);
    }
    finally
    {
        await m.runtime.flush();
    }
});
