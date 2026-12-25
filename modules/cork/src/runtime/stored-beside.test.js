/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What lies in the store goes while no translator is free: a hit asks nothing of one. Met with
 * every translator busy it waited for a batch of other code, interpreted all the while.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heldTranslator } from '../testing/held-translator.fixture.js';
import { machine, piece } from '../testing/seeded-pieces.js';
import { random } from '../testing/sequences.js';
import { resultsOf } from '../testing/batch-results.fixture.js';
import { relinkBatch } from './emit-built.js';

const COUNT = 24;
/** @param {number} i */
const startOf = i=>0x2000 + i * 0x40;
const ALL = Array.from({ length: COUNT }, (_, i)=>i);
const turn = ()=>new Promise(resolve=>setTimeout(resolve, 1));

/** A store in memory that answers at once. */
function storeNow(){
    /** @type {Map<string, Uint8Array>} */
    const records = new Map();
    /** How often each was asked for. @type {Map<string, number>} */
    const asked = new Map();
    const getNow = (/** @type {string} */ key)=>{
        asked.set(key, (asked.get(key) ?? 0) + 1);
        return records.get(key) ?? null;
    };
    return { asked, store: { getNow, get: async(/** @type {string} */ key)=>getNow(key),
        put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
            records.set(key, bytes.slice());
        } } };
}

/** A machine with the pieces written, `changed` of them otherwise than they are stored.
 * @param {any} store @param {Record<string, unknown>} [config] @param {number[]} [changed] */
function program(store, config = {}, changed = []){
    const m = machine({ store, bundleId: 'beside', batchRegions: 8, maxBatchRegions: 64,
        ...config });
    for (const i of ALL)
    {
        m.write(startOf(i), piece(i, 20, changed.includes(i) ? 5 : 3).code);
    }
    return m;
}

/** The store with those of the pieces translated. @param {number[]} those */
async function stored(those){
    const kept = storeNow();
    const m = program(kept.store);
    for (const i of those)
    {
        m.runtime.noteHot(startOf(i), 0, 9);
    }
    for (let turns = 0; turns < 200 && those.some(i=>m.runtime.entryOf(startOf(i)) < 0); turns++)
    {
        await m.runtime.translatePending();
        await turn();
    }
    assert.ok(those.every(i=>m.runtime.entryOf(startOf(i)) >= 0));
    await m.runtime.flush();
    kept.asked.clear();
    return kept;
}

/** A cold start whose only translator has a batch it does not answer.
 * @param {any} store @param {number[]} [changed] @param {Record<string, unknown>} [config] */
async function busy(store, changed = [], config = {}){
    const m = program(store, { worker: true, translators: 0, ...config }, changed);
    const translator = heldTranslator();
    m.runtime.attachTranslator?.(translator.adapter);
    translator.ready();
    m.write(0x8000, piece(77, 20, 9).code);
    m.runtime.noteHot(0x8000, 0, 64);
    for (let turns = 0; turns < 500 && translator.held.length === 0; turns++)
    {
        await m.runtime.translatePending();
        await turn();
    }
    assert.equal(translator.held.length, 1, 'its translator is busy');
    return { m, translator };
}

/** @param {Awaited<ReturnType<typeof busy>>['m']} m @param {number} turns */
async function goOn(m, turns){
    for (let i = 0; i < turns; i++)
    {
        await m.runtime.translatePending();
        await turn();
    }
}

/** @param {Awaited<ReturnType<typeof busy>>['m']} m @returns {number[]} */
const entered = m=>ALL.filter(i=>m.runtime.entryOf(startOf(i)) >= 0);

test('regions the store holds are entered while the only translator is busy', async()=>{
    const { store } = await stored(ALL);
    const { m, translator } = await busy(store);
    try
    {
        ALL.forEach(i=>m.runtime.noteHot(startOf(i), 0, 2));
        await goOn(m, 60);
        assert.deepEqual(entered(m), ALL);
        assert.equal(translator.held.length, 1, 'which answered nothing and was sent nothing');
        const { takenBeside, queued } = /** @type {any} */ (m.runtime.diagnostics());
        assert.deepEqual([takenBeside, queued], [COUNT, 0]);
        for (const i of ALL)
        {
            m.setReg(4, 0x80000);
            assert.equal(m.runtime.run(m.runtime.entryOf(startOf(i)), 1e6).kind, 'halt');
        }
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('one with no record, or of other bytes, keeps its place in the queue and is looked for once',
    async()=>{
        // Of each three one is stored, one is not, and one was stored of other bytes.
        const { store, asked } = await stored(ALL.filter(i=>i % 3 !== 1));
        const other = ALL.filter(i=>i % 3 === 2);
        const { m, translator } = await busy(store, other);
        try
        {
            ALL.forEach(i=>m.runtime.noteHot(startOf(i), 0, 2));
            await goOn(m, 60);
            assert.deepEqual(entered(m), ALL.filter(i=>i % 3 === 0));
            const left = ALL.filter(i=>i % 3 !== 0);
            assert.equal(m.runtime.diagnostics().queued, left.length);
            const looked = [...asked.values()].reduce((sum, one)=>sum + one, 0);
            await goOn(m, 60);
            assert.equal([...asked.values()].reduce((sum, one)=>sum + one, 0), looked,
                'not looked for again');
            // A translator free, they go to it as they were asked for.
            const next = heldTranslator();
            m.runtime.attachTranslator?.(next.adapter);
            next.ready();
            /** @type {number[]} */
            const sent = [];
            for (let turns = 0; turns < 60 && next.held.length === 0; turns++)
            {
                await goOn(m, 1);
            }
            next.held.forEach(({ relink })=>relink.jobs.forEach(
                (/** @type {any} */ job)=>sent.push(job.entry)));
            assert.ok(sent.length > 0);
            assert.deepEqual(sent, left.slice(0, sent.length).map(startOf));
            assert.equal(translator.held.length, 1);
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('they go in parts of the thread\'s share as any work here does', async()=>{
    const { store } = await stored(ALL);
    const { m } = await busy(store, [], { holdMs: 0.01 });
    try
    {
        ALL.forEach(i=>m.runtime.noteHot(startOf(i), 0, 2));
        for (let turns = 0; turns < 2000 && entered(m).length < COUNT; turns++)
        {
            await goOn(m, 1);
        }
        assert.deepEqual(entered(m), ALL);
        assert.ok(/** @type {any} */ (m.runtime.diagnostics()).formedInPart > 0);
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('a store with none of them is asked for a key as it waits and as it is formed, no more',
    async()=>{
        const { store, asked } = storeNow();
        const m = program(store);
        try
        {
            ALL.forEach(i=>m.runtime.noteHot(startOf(i), 0, 2));
            await goOn(m, 20);
            assert.deepEqual(entered(m), ALL);
            assert.ok(asked.size >= COUNT);
            const most = Math.max(...asked.values());
            assert.ok(most <= 2, `a key asked for ${most} times`);
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('a hit that takes the place of a region a relink has out stays, and the chunk\'s function for'
    + ' it goes unused', async()=>{
    // Each piece is stored whole and as its loop alone; `whole` has the loop's entry too.
    const loopOf = (/** @type {number} */ i)=>startOf(i) + 10;
    const apart = { translateOnce: false, relinkQuiet: 0 };
    const kept = storeNow();
    for (const at of [loopOf, startOf])
    {
        const m = program(kept.store, apart);
        ALL.forEach(i=>m.runtime.noteHot(at(i), 0, 9));
        await goOn(m, 20);
        assert.ok(ALL.every(i=>m.runtime.entryOf(at(i)) >= 0));
        await m.runtime.flush();
    }
    const m = program(kept.store, { ...apart, worker: true, translators: 0, relinkAfter: 1,
        relinkRegions: COUNT, relinkUnrun: true });
    const translator = heldTranslator();
    const figures = ()=>/** @type {any} */ (m.runtime.diagnostics());
    const functionAt = (/** @type {number} */ at)=>{
        const { entry, linked, hash } = /** @type {any} */ (m.runtime)
            .recordOf(m.runtime.entryOf(at));
        return { entry, linked, hash };
    };
    try
    {
        m.runtime.attachTranslator?.(translator.adapter);
        translator.ready();
        const half = ALL.slice(0, COUNT / 2);
        half.forEach(i=>m.runtime.noteHot(loopOf(i), 0, 2));
        for (let turns = 0; turns < 300 && translator.held.length === 0; turns++)
        {
            await goOn(m, 1);
        }
        const [chunk] = translator.held;
        assert.ok(chunk?.relink.from !== undefined, 'a relink\'s chunk is out');
        const out = chunk.relink.jobs.map((/** @type {any} */ job)=>job.entry);
        assert.ok(out.includes(loopOf(0)) && out.includes(loopOf(1)));
        // Two of its regions give way meanwhile to hits that have their entries.
        const given = [0, 1];
        given.forEach(i=>m.runtime.noteHot(startOf(i), 0, 2));
        await goOn(m, 30);
        given.forEach(i=>assert.deepEqual([functionAt(startOf(i)).entry,
            functionAt(loopOf(i)).entry], [startOf(i), startOf(i)], 'the whole one runs'));
        const before = given.map(i=>functionAt(loopOf(i)));
        const batch = relinkBatch(chunk.relink, chunk.layout, chunk.features, chunk.options);
        assert.ok(resultsOf(batch).every(one=>one.ok));
        translator.answer({ id: chunk.id, batch, compiled: new WebAssembly.Module(
            /** @type {Uint8Array<ArrayBuffer>} */ (batch.module)) });
        await goOn(m, 30);
        assert.equal(figures().relinked, out.length - given.length, 'the others moved');
        assert.deepEqual(given.map(i=>functionAt(loopOf(i))), before, 'and these did not');
        half.filter(i=>!given.includes(i)).forEach(i=>assert.equal(functionAt(loopOf(i)).linked,
            true));
        const { batch: { modules, regions }, relinked } = figures().heldKinds;
        assert.deepEqual([modules, regions, relinked.modules, relinked.regions], [1, given.length,
            1, out.length - given.length], 'the chunk\'s module and the hits\', the old ones gone');
        for (const i of half)
        {
            const at = given.includes(i) ? startOf(i) : loopOf(i);
            m.setReg(4, 0x80000);
            m.setReg(1, 3);
            assert.equal(m.runtime.run(m.runtime.entryOf(at), 1e6).kind, 'halt');
        }
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('one whose bytes are not the record\'s waits for a translator that is loading', async()=>{
    const { store } = await stored(ALL);
    const m = program(store, { worker: true, translators: 0 }, ALL);
    const translator = heldTranslator();
    m.runtime.attachTranslator?.(translator.adapter);
    try
    {
        ALL.forEach(i=>m.runtime.noteHot(startOf(i), 0, 2));
        await goOn(m, 40);
        assert.deepEqual(entered(m), [], 'none emitted on the engine\'s thread');
        translator.ready();
        for (let turns = 0; turns < 60 && translator.held.length === 0; turns++)
        {
            await goOn(m, 1);
        }
        assert.ok(translator.held.length > 0, 'it has them once it is there');
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('none is published of bytes written while it was on its way', async()=>{
    const { store } = await stored(ALL);
    const next = random(0x57a1e);
    const pick = (/** @type {number} */ of)=>Math.floor(next() * of);
    let wrote = 0;
    let taken = 0;
    for (let round = 0; round < 12; round++)
    {
        const { m } = await busy(store, [], { holdMs: [0.001, 0.02, 4][round % 3] });
        /** Those whose code is not the store's now. @type {Set<number>} */
        const others = new Set();
        try
        {
            ALL.forEach(i=>m.runtime.noteHot(startOf(i), 0, 2));
            for (let turns = 0; turns < 120; turns++)
            {
                if (pick(3) === 0)
                {
                    const i = pick(COUNT);
                    const seed = pick(3) === 0 ? 3 : 5 + pick(3);
                    const { code } = piece(i, 20, seed);
                    m.write(startOf(i), code);
                    // Told of, or not where no page of it is marked yet: as a store there is.
                    if (m.runtime.entryOf(startOf(i)) >= 0 || pick(4) > 0)
                    {
                        m.runtime.codeWritten(startOf(i), code.length);
                    }
                    seed === 3 ? others.delete(i) : others.add(i);
                    m.runtime.noteHot(startOf(i), 0, 2);
                    wrote++;
                }
                await goOn(m, 1);
                // Its translator answers nothing: what is entered is the store's.
                assert.deepEqual(entered(m).filter(i=>others.has(i)), [],
                    `round ${round}, turn ${turns}`);
            }
            taken += /** @type {any} */ (m.runtime.diagnostics()).takenBeside;
        }
        finally
        {
            await m.runtime.flush();
        }
    }
    assert.ok(wrote > 300 && taken > 100, `${wrote} written, ${taken} taken`);
});

test('where work here is bounded and no translator comes, one refused is built a call, no more',
    async()=>{
        const { store } = await stored(ALL);
        // Bounded as a run that wants a worker is, the one it had gone for good.
        const m = program(store, { worker: true, translators: 0 }, ALL);
        const translator = heldTranslator();
        m.runtime.attachTranslator?.(translator.adapter);
        translator.ready();
        m.runtime.detachTranslator?.(translator.adapter);
        try
        {
            ALL.forEach(i=>m.runtime.noteHot(startOf(i), 0, 2));
            let there = 0;
            for (let turns = 0; turns < 600 && there < COUNT; turns++)
            {
                await m.runtime.translatePending();
                const now = entered(m).length;
                assert.ok(now - there <= 1, `${now - there} in one call`);
                there = now;
                await turn();
                there = entered(m).length;
            }
            assert.equal(there, COUNT);
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('one looked for as it waited is not asked for again as it is formed', async()=>{
    const { store, asked } = storeNow();
    const { m, translator } = await busy(store);
    try
    {
        ALL.forEach(i=>m.runtime.noteHot(startOf(i), 0, 2));
        await goOn(m, 40);
        const before = [...asked.values()].reduce((sum, times)=>sum + times, 0);
        assert.ok(before >= 2 * COUNT, 'each was looked for, at its top and at any');
        // Its translator is free: the next batch is formed and given to it.
        translator.fail();
        await goOn(m, 40);
        assert.equal(translator.held.length, 2);
        // Those met while it was busy, not the code it was busy with.
        const own = ALL.map(i=>`/${startOf(i).toString(16)}/`);
        assert.deepEqual([...asked].filter(([key, times])=>times > 1
            && own.some(entry=>key.includes(entry))), []);
    }
    finally
    {
        await m.runtime.flush();
    }
});
