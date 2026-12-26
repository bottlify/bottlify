/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { heapPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { MODE_64 } from '../decode/decoder.js';
import { formRegion, releaseBlocks, waysOn } from '../region.js';
import { createOwnForming } from './own-forming.js';
import { createStore } from './store.js';
import { createVariants } from './variants.js';
import { storedMap } from '../testing/stored-map.js';
import { keyOf } from './entries.js';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { random } from '../testing/sequences.js';
import { summaryOfLists } from '../testing/summary-lists.js';
import { stopsOf } from './translated-once.js';
import { createByFunction } from './by-function.js';
import { NO_FACTS, createRegionFacts } from './region-facts.js';
import { builtWords } from '../testing/built-words.fixture.js';
import { Candidates } from './candidates.js';

const ENTRY = 0x401000;
const absent = ()=>NO_FACTS;
const seen = ()=>true;
const facts = createRegionFacts();
/** @param {number} start @param {number} end */
const factsOf = (start, end)=>facts.put(summaryOfLists({ pages: new Set([start >>> 12]),
    plan: { spans: [[start, end]], named: [], tables: [], helpers: [] } }),
builtWords({}), 0);
const holder = factsOf(ENTRY, ENTRY + 512);
const held = ()=>holder;

// A chain of conditional branches, calling the same leaf from each arm.
const code = new Uint8Array(512);
for (let at = 0; at < 224; at += 7)
{
    code.set([0x75, 5, 0xe8, 224 - at, 0, 0, 0], at);
}
code[224] = code[231] = 0xc3;
/** @param {number} address */
const read = address=>code[address - ENTRY] ?? 0xf4;

for (const bits of [32, 64])
{
    const formHere = { records: false, mode: bits === 64 ? MODE_64 : undefined };
    const region = formRegion(read, ENTRY, formHere);
    const state = { settings: { translateOnce: false }, found: {}, emitLayout: { ramSize: 1 << 20 },
        leaveOut: new Set(), counts: { formedBlocks: 0, formedHeld: 0, onceStops: 0,
            unrunStops: 0, askedBefore: 0, byFunction: { stops: 0, stopped: 0 } },
        entries: { holderAt: absent }, facts,
        seamStops: new Map(), stubPage: ()=>false, formableFrom: ()=>seen, formHere,
        formedAs: '', read, loose: false };
    const former = createOwnForming(Object.assign(state, createByFunction(state)));
    const store = createStore(Object.assign(state, { former }));

    test(`${bits}-bit resuming an answered batch asks only for changed keys`, async t=>{
        const batch = Array.from({ length: 32 }, (_, i)=>{
            const at = ENTRY + 16 * i;
            return at * 16 + i % 8;
        });
        const step = /** @type {import('./state.js').Forming} */ ({ batch, known: new Map() });
        const remote = { get: async()=>null };
        const ask = ()=>new Promise(resolve=>{
            assert.ok(store.askBefore(step, remote, 0, ()=>resolve(null)));
        });
        await ask();
        assert.equal(step.known?.size, 64);
        const resume = ()=>store.askBefore(step, remote, 0, seen);
        assert.equal(resume(), false);
        const heap = await heapPerCall(()=>{ resume(); }, { calls: 400 });
        t.diagnostic(`${heap} B/resume`);
        state.loose = true;
        await ask();
        assert.equal(step.known?.size, 128);
        assert.ok(heap < 300);
    });

    test(`${bits}-bit executor forming after releasing a region`, async t=>{
        const form = ()=>{
            const formed = former.formNew(ENTRY, 0);
            const count = formed.blocks.length;
            releaseBlocks(formed);
            return count;
        };
        assert.equal(form(), 66);
        const heap = await heapPerCall(()=>{ form(); }, { calls: 120 });
        t.diagnostic(`${heap} B/region`);
        assert.ok(heap < 18000);
    });

    test(`${bits}-bit walking conditional exits`, async t=>{
        const block = region.blocks[0];
        assert.equal(block.exit.kind, 'jcc');
        let ways = waysOn(block);
        const heap = await heapPerCall(()=>{ ways = waysOn(block); });
        assert.ok(ways.includes(ENTRY + 7) && ways.includes(ENTRY + 2));
        t.diagnostic(`${heap} B/branch`);
        assert.ok(heap < 16);
    });

    for (const [name, analyze] of /** @type {const} */ ([
        ['loops', ()=>stopsOf(region, 0, absent, facts.holds)],
        ['held', ()=>stopsOf(region, 0, held, facts.holds)],
    ]))
    {
        test(`${bits}-bit ${name} stops with a shared callee`, async t=>{
            // The leaf returns to every caller, closing the loop after the first call.
            assert.deepEqual(analyze(), name === 'held'
                ? region.entries.filter(at=>at >= ENTRY + 7 && at !== ENTRY + 224) : []);
            const heap = await heapPerCall(()=>{ analyze(); }, { calls: 80 });
            t.diagnostic(`${heap} B/region`);
            assert.ok(heap < (name === 'held' ? 18000 : 6000));
        });
    }
}

test('resumed async lookups ask for the same keys as a fresh scan after publication', async()=>{
    const next = random(0xb107);
    const owners = new Map();
    /** @type {number[]} */
    const batch = [];
    for (let i = 0; i < 32; i++)
    {
        const at = ENTRY + 32 * i;
        const key = keyOf(at, Math.floor(next() * 8));
        batch.push(key);
        owners.set(key, keyOf(at + 16, Math.floor(next() * 8)));
    }
    const bytes = storedMap(owners).bytes();
    const candidates = new Candidates(undefined);
    const state = { settings: { store: { get: async()=>bytes } }, found: {},
        emitLayout: { ramSize: 1 << 20 }, leaveOut: new Set(), counts: { askedBefore: 0 },
        entries: { entryOf: ()=>-1 }, recordOf: new Map(), translatable: seen, candidates,
        loose: false, mapped: false, readsChecked: false, formHere: {},
        byMap: false, formsByMap: ()=>state.byMap };
    const store = createStore(state);
    await Promise.resolve();
    const step = ()=>/** @type {import('./state.js').Forming} */ ({ batch, known: new Map() });
    const asyncStep = step();
    const syncStep = step();
    /** @type {string[]} */
    const asked = [];
    const remote = { get: async(/** @type {string} */ key)=>{
        asked.push(key);
        return null;
    } };
    /** @type {string[]} */
    const expected = [];
    const local = { getManyNow(/** @type {string[]} */ keys){
        expected.push(...keys);
        return keys.map(()=>null);
    } };
    for (let turn = 0; turn < 32; turn++)
    {
        const from = turn >> 1;
        store.prefetch(syncStep, local, from);
        await new Promise(resolve=>{
            if (!store.askBefore(asyncStep, remote, from, ()=>resolve(null)))
            {
                resolve(null);
            }
        });
        assert.deepEqual(asked, expected);
        assert.deepEqual(asyncStep.known, syncStep.known);
        for (const owner of owners.values())
        {
            if (next() < 0.3)
            {
                if (candidates.flying(Math.floor(owner / 16), owner % 16))
                {
                    candidates.land(Math.floor(owner / 16), owner % 16);
                }
                else
                {
                    candidates.fly(Math.floor(owner / 16), owner % 16, 0);
                }
            }
        }
        state.loose = (turn & 4) !== 0;
        state.mapped = (turn & 8) !== 0;
        state.readsChecked = (turn & 16) !== 0;
        state.byMap = (turn & 2) !== 0;
    }
    assert.ok(asked.length > 64 * 8);
});

test('a region leaving held counts its page\'s regions without an object a region', async t=>{
    const layout = ownLayout({ ramSize: 1 << 20 });
    /** @type {any[]} */
    const gone = [];
    // As a program's page is: many regions, one of them holding the address.
    const records = Array.from({ length: 64 }, (_, i)=>({ entry: 0x10001000 + 32 * i, entryTop: 0,
        facts: factsOf(0x10001000 + 32 * i, 0x10001000 + 32 * i + 32), ownWindows: false,
        heldMisses: 0, heldSpan: 0 }));
    const { heldMissed } = createVariants(/** @type {any} */ ({ settings: {}, facts,
        layout, view: ()=>null, corkRetired: 2 ** 40,
        memory: new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) }),
        byPage: new Map([[0x10001, new Set(records)]]), counts: { windowsOwn: 0 },
        regions: new Set(),
        unpublish: (/** @type {any[]} */ going)=>gone.push(...going) }));
    const heap = await heapPerCall(()=>{
        records[3].heldMisses = 0;
        heldMissed(records[3].entry + 4);
    }, { calls: 5000 });
    t.diagnostic(`${heap} B a region left held`);
    assert.ok(heap < 32, `${heap} bytes`);
    assert.equal(gone.length, 0);
    for (let i = 1; i < 64; i++)
    {
        heldMissed(records[3].entry + 4);
    }
    assert.deepEqual(gone, [records[3]], 'the 64th makes it test its own windows');
    assert.ok(records.every((record, i)=>i === 3 || record.heldMisses === 0));
    // Formed again meanwhile: counted out by its key, not let go twice.
    heldMissed(records[3].entry + 4);
    assert.equal(gone.length, 1);
});
