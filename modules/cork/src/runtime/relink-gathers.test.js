/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What brings the next relink: regions new to the run, however many modules they came in, and
 * not one a relink let go of that the store gives back as the program comes to it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { machine, piece, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';
import { memoryTranslationStore } from './cache.js';

const COUNT = 240;
/** @param {number} i */
const at = i=>0x2000 + i * 0x40;

/** @param {object} config */
function program(config){
    const m = machine({ store: memoryTranslationStore(), bundleId: 'test', absorb: false,
        batchRegions: 8, maxBatchRegions: 8, relinkQuiet: 0, relinkAfter: 40, ...config });
    for (let i = 0; i < 2 * COUNT; i++)
    {
        m.write(at(i), piece(i, 20, 3).code);
    }
    const step = async(/** @type {number} */ turns)=>{
        for (; turns > 0; turns--)
        {
            await m.runtime.translatePending();
        }
    };
    /** Runs a start, translated first where it has no entry. @param {number} i */
    const comeTo = async i=>{
        for (let turns = 0; turns < 20 && m.runtime.entryOf(at(i)) < 0; turns++)
        {
            m.runtime.noteHot(at(i), 0, 64);
            await step(1);
        }
        m.setReg(4, 0x80000);
        assert.equal(m.runtime.run(m.runtime.entryOf(at(i)), 1e5).kind, 'halt');
    };
    const figures = ()=>/** @type {any} */ (m.runtime.diagnostics());
    return { m, step, comeTo, figures };
}

test('code a relink let go of and the store gives back brings no other relink; new code does',
    async()=>{
        const { m, step, comeTo, figures } = program({});
        // A load: all made ahead, a sixth of it entered.
        for (let i = 0; i < COUNT; i++)
        {
            m.runtime.noteHot(at(i), 0, 9);
        }
        await step(80);
        for (let i = 0; i < COUNT; i += 6)
        {
            await comeTo(i);
        }
        await step(40);
        const load = figures();
        assert.ok(load.relinks > 0 && load.unrunLetGo > 100, 'the load was relinked');
        for (let i = 0; i < COUNT; i++)
        {
            await comeTo(i);
            await step(2);
        }
        await step(20);
        const back = figures();
        assert.ok(back.cacheHits >= load.unrunLetGo - 40, `${back.cacheHits} came back`);
        assert.equal(back.relinks, load.relinks, 'a relink for what the store gave back');
        assert.equal(back.moduleBytes, load.moduleBytes, 'wasm made for it');
        for (let i = COUNT; i < 2 * COUNT; i++)
        {
            await comeTo(i);
            await step(2);
        }
        await step(20);
        const more = figures().relinks - back.relinks;
        assert.ok(more >= 3 && more <= COUNT / 40, `${more} relinks of ${COUNT} regions more`);
        await m.runtime.flush();
    });

test('a start over a store that has it all is relinked by its regions, as one that made them',
    async()=>{
        const store = memoryTranslationStore();
        // The first start leaves its small modules as they are.
        for (const relinkAfter of [0, 40])
        {
            const { m, comeTo, step, figures } = program({ store, relinkAfter });
            for (let i = 0; i < COUNT; i++)
            {
                await comeTo(i);
            }
            await step(20);
            assert.equal(figures().cacheHits, relinkAfter === 0 ? 0 : COUNT);
            assert.ok(relinkAfter === 0 || figures().relinks > 0, 'its hits do not count');
            await m.runtime.flush();
        }
    });

test('new code that never stops coming puts a relink off no longer than its wait', async()=>{
    for (const relinkWait of [2e5, 1e12])
    {
        // Each new region well within the quiet asked for.
        const { m, comeTo, step, figures } = program({ relinkQuiet: 1e9, relinkWait });
        for (let i = 0; i < 2 * COUNT; i++)
        {
            await comeTo(i);
            for (let again = 0; again < 40; again++)
            {
                await comeTo(i % 40);
            }
            await step(1);
        }
        assert.equal(figures().relinks > 0, relinkWait < 1e9, `a wait of ${relinkWait}`);
        await m.runtime.flush();
    }
});

test('a relink among new code lets go of none the program had no time to come to', async()=>{
    // Begun by its wait, never quiet: each region is entered some turns after it is there.
    const { m, comeTo, step, figures } = program({ store: null, relinkQuiet: 1e6,
        relinkWait: 2e4 });
    const LATE = 24;
    let gone = 0;
    for (let i = 0; i < 2 * COUNT; i++)
    {
        for (let turns = 0; turns < 20 && m.runtime.entryOf(at(i)) < 0; turns++)
        {
            m.runtime.noteHot(at(i), 0, 64);
            await step(1);
        }
        if (i >= LATE)
        {
            gone += Number(m.runtime.entryOf(at(i - LATE)) < 0);
            await comeTo(i - LATE);
        }
        for (let again = 0; again < Math.min(i - LATE, 20); again++)
        {
            await comeTo(again);
        }
        await step(1);
    }
    assert.ok(figures().relinks >= 2, `${figures().relinks} relinks`);
    assert.equal(gone, 0, 'made, let go of and to be made again');
    assert.equal(figures().unrunCameBack, 0);
    await m.runtime.flush();
});

for (const [translators, emitRust] of /** @type {const} */ (
    [[1, false], [2, false], [1, true], [2, true]]))
{
    test(`a relink that is due begins while new code is out, with ${translators} to make it`
        + `, emitRust ${emitRust}`,
    { timeout: 120000 }, async()=>{
        // Asked for at once: something waits whenever a translator is free, as one is while
        // the engine compiles the batch it answered.
        const count = 600;
        const m = machine({ worker: true, translators, batchRegions: 8, maxBatchRegions: 8,
            relinkAfter: 100, relinkQuiet: 0, relinkUnrun: true, relinkPauseMs: 0,
            emitRust, run: await createMemory({ memory: { hot: 2 ** 26 }, threads: 4 }) },
        { shared: true, now: ()=>performance.now() });
        try
        {
            const starts = Array.from({ length: count }, (_, i)=>0x100000 + i * 0x200);
            starts.forEach(start=>m.write(start, piece(start, 40, 3).code));
            // Of a layout with no run the Rust makes code that reads the frame table.
            emitRust && m.runtime.runLeft?.();
            await untilTranslatorsLoaded(m, translators);
            starts.forEach(start=>m.runtime.noteHot(start, 0, 2));
            const figures = ()=>/** @type {any} */ (m.runtime.diagnostics());
            const missing = ()=>starts.filter(start=>m.runtime.entryOf(start) < 0).length;
            // As the first began: how many are held later is by how long the engine compiles it.
            let held = 0, began = false;
            while (missing() > 0)
            {
                await m.runtime.translatePending();
                began ||= figures().relinks > 0;
                held = began ? held : figures().heldModules;
                await new Promise(resolve=>setTimeout(resolve, 1));
            }
            assert.equal(figures().emitters?.taken.regions > 0, emitRust !== false);
            assert.ok(began, 'none began while new code was out');
            assert.ok(held < count / 8 / 2, `${held} modules held as the first began`);
        }
        finally
        {
            await m.runtime.flush();
        }
    });
}

test('with no store too what was never entered goes as a relink begins, and made again as the'
    + ' program comes to it brings no other', async()=>{
    const { m, step, comeTo, figures } = program({ store: null });
    for (let i = 0; i < COUNT; i++)
    {
        m.runtime.noteHot(at(i), 0, 9);
    }
    await step(80);
    for (let i = 0; i < COUNT; i += 6)
    {
        await comeTo(i);
    }
    await step(40);
    const load = figures();
    assert.ok(load.relinks > 0 && load.unrunLetGo > 100, `${load.unrunLetGo} let go`);
    assert.ok(load.regions < COUNT / 2, `${load.regions} regions held of ${COUNT}`);
    for (let i = 0; i < COUNT; i++)
    {
        await comeTo(i);
        await step(2);
    }
    await step(20);
    assert.equal(figures().relinks, load.relinks, 'a relink for what was made again');
    await m.runtime.flush();
});
