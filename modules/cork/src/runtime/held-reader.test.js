/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the tables a translator reads unlocked (`held-reader.js`): what it answers is
 * what the engine's own thread does, as regions come and go; and over tables written while it
 * reads, or pages that are another's by then, it answers something and comes back.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { random } from '../testing/sequences.js';
import { ANY_TOP, createEntries } from './entries.js';
import { createHeldReader, heldTables, sameTables } from './held-reader.js';
import { PAGE_WORDS } from './paged-words.js';
import { NO_FACTS, createRegionFacts } from './region-facts.js';
import { SUMMARY_PARTS } from './summary-words.js';
import { SHARED } from './region-words.js';
import { builtWords } from '../testing/built-words.fixture.js';

const fn = ()=>0;

/** Tables in a run's memory, with regions of a few blocks put in and taken out by `seed`.
 * @param {number} seed */
async function tables(seed){
    const run = /** @type {any} */ (await createMemory({ memory: { hot: 64 << 20 } }));
    const entries = createEntries({ run });
    const facts = createRegionFacts(run);
    const draw = random(seed);
    /** @param {number} most */
    const next = most=>Math.floor(draw() * most);
    /** @type {{ at: { facts: number }, slots: number[], blocks: [number, number][] }[]} */
    const regions = [];
    const step = ()=>{
        if (regions.length > 200 && next(3) === 0)
        {
            const [gone] = regions.splice(next(regions.length), 1);
            gone.slots.forEach(slot=>entries.remove(slot));
            facts.drop(gone.at);
            return;
        }
        let at = 0x400000 + next(1 << 16) * 16;
        /** @type {[number, number][]} */
        const blocks = Array.from({ length: 1 + next(6) }, ()=>{
            const start = at;
            at += 1 + next(40);
            const end = at;
            at += next(3) * 8;
            return [start, end];
        });
        const summary = new Uint32Array(SUMMARY_PARTS + 2 * blocks.length);
        summary[0] = blocks.length;
        summary.set(blocks.flat(), SUMMARY_PARTS);
        const held = { facts: facts.put(/** @type {any} */ (summary),
            builtWords({}), 0) };
        const top = next(3) === 0 ? next(8) : ANY_TOP;
        const slots = blocks.filter(([start])=>entries.entryOf(start, top) < 0)
            .map(([start], i)=>entries.add(start, fn, i, top));
        slots.forEach(slot=>entries.hold(slot, held.facts));
        regions.push({ at: held, slots, blocks });
    };
    return { run, entries, facts, next, regions, step };
}

test('a reader of the tables answers as the thread that keeps them', async()=>{
    assert.ok(SHARED > 0);
    const { run, entries, facts, next, regions, step } = await tables(1);
    let found = 0;
    for (let round = 0; round < 40; round++)
    {
        for (let k = 0; k < 100; k++)
        {
            step();
        }
        const { keys, rows } = heldTables(entries, facts, run.memory.buffer);
        assert.ok([...keys, ...rows].every(at=>at >= 0), 'the tables lie in the run');
        const reader = createHeldReader(heldTables(entries, facts, run.memory.buffer));
        /** By entry, the facts of the region that made it. */
        const owner = new Map(regions.flatMap(({ slots, at })=>slots.map(slot=>[slot, at.facts])));
        for (let k = 0; k < 500; k++)
        {
            const { blocks } = regions[next(regions.length)];
            const [start, end] = blocks[next(blocks.length)];
            const address = next(2) === 0 ? start : start + next(2 * (end - start));
            const top = next(9);
            const index = entries.entryOf(address, top);
            const expected = owner.get(index) ?? NO_FACTS;
            assert.equal(entries.holderAt(address, top), expected);
            assert.equal(reader.holderAt(address, top), expected);
            if (expected !== NO_FACTS)
            {
                found++;
                const asked = address + next(120) - 40;
                assert.equal(reader.holds(expected, asked), facts.holds(expected, asked));
            }
        }
    }
    assert.ok(found > 5000, `${found} of the addresses had an entry`);
});

test('a reader over tables that hold anything answers, and comes back', async()=>{
    const { run, entries, facts, next, step } = await tables(2);
    for (let k = 0; k < 2000; k++)
    {
        step();
    }
    const places = heldTables(entries, facts, run.memory.buffer);
    const reader = createHeldReader(places);
    for (let round = 0; round < 60; round++)
    {
        // A page of a table by turns all ones, zeros, or what another would write there.
        const kinds = [places.keys, places.rows, places.facts];
        const kind = kinds[round % 3];
        const words = new Uint32Array(run.memory.buffer, kind[next(kind.length)], PAGE_WORDS);
        const fill = next(3);
        for (let i = 0; i < words.length; i++)
        {
            words[i] = fill === 0 ? 0xffffffff : fill === 1 ? 0 : next(2 ** 32);
        }
        for (let k = 0; k < 300; k++)
        {
            const address = 0x400000 + next(1 << 20);
            const at = reader.holderAt(address, next(9));
            assert.ok(Number.isInteger(at) && at >= NO_FACTS);
            if (at !== NO_FACTS)
            {
                assert.equal(typeof reader.holds(at, address), 'boolean');
            }
        }
    }
});

test('the tables\' places are told again once one of them grew, and not before', async()=>{
    const { run, entries, facts, step } = await tables(4);
    let held = heldTables(entries, facts, run.memory.buffer);
    let told = 0;
    for (let k = 0; k < 20000; k++)
    {
        step();
        const now = heldTables(entries, facts, run.memory.buffer);
        const same = JSON.stringify([now.keyMask, now.keys, now.rows, now.facts])
            === JSON.stringify([held.keyMask, held.keys, held.rows, held.facts]);
        assert.equal(sameTables(held, entries, facts), same, `step ${k}`);
        told += same ? 0 : 1;
        held = now;
    }
    assert.ok(told > 0, 'no table grew');
});
