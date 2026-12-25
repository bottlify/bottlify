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
