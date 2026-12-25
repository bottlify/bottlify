/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A relink moves the code a program runs a few regions at a time, a while between, where frames
 * pace the run: moved all at once, it ran as the engine's unoptimised code for seconds. What the
 * program does not run waits for nothing; and it answers as it did all the while.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machine, piece, random, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';

const turn = ()=>new Promise(resolve=>setTimeout(resolve, 1));
/** @param {number} i */
const at = i=>0x2000 + i * 0x40;

/**
 * A program relinked once as it runs `live` of its regions over and over, by a clock that
 * stands but between two looks.
 *
 * @param {{ live: number, idle: number, seed: number, config?: object }} of
 */
async function relinked({ live, idle, seed, config = {} }){
    let now = 0;
    const next = random(seed);
    const count = live + idle;
    const m = machine({ worker: true, translators: 1, batchRegions: 11, maxBatchRegions: 11,
        relinkAfter: count, relinkQuiet: 0, relinkUnrun: true, absorb: false, mergeAfter: 0,
        deadShare: 0, ...config }, { now: ()=>now });
    const figures = ()=>/** @type {any} */ (m.runtime.diagnostics());
    try
    {
        await untilTranslatorsLoaded(m, 1);
        // Which run, all over the old modules.
        const order = Array.from({ length: count }, (_, i)=>i).sort(()=>next() - 0.5);
        const running = order.slice(0, live);
        const codes = order.map((_, i)=>piece(i * 7919, 1 + i % 5, i).code);
        codes.forEach((code, i)=>m.write(at(i), code));
        /** What each answers. @type {Map<number, number>} */
        const answers = new Map();
        const runAll = ()=>{
            for (const i of running)
            {
                const entry = m.runtime.entryOf(at(i));
                assert.ok(entry >= 0, `region ${i} has no entry`);
                m.setReg(3, 0);
                m.setReg(4, 0x80000);
                assert.equal(m.runtime.run(entry, 1e5).kind, 'halt');
                assert.equal(m.reg(3), answers.get(i) ?? m.reg(3), `region ${i}`);
                answers.set(i, m.reg(3));
            }
        };
        for (let from = 0; from < count; from += 11)
        {
            const some = order.map((_, i)=>i).slice(from, from + 11);
            some.forEach(i=>m.runtime.noteHot(at(i), 0, 9));
            while (some.some(i=>m.runtime.entryOf(at(i)) < 0))
            {
                await m.runtime.translatePending();
                await turn();
            }
            running.filter(i=>some.includes(i)).forEach(i=>{
                m.setReg(4, 0x80000);
                m.runtime.run(m.runtime.entryOf(at(i)), 1e5);
                m.runtime.run(m.runtime.entryOf(at(i)), 1e5);
            });
        }
        /** Regions moved at each stand of the clock. @type {number[]} */
        const moved = [];
        for (let stand = 0; figures().relinked < count && stand < 200; stand++)
        {
            const before = figures().relinked;
            // As long as anything comes while the clock stands.
            for (let still = 0; still < 12; still++)
            {
                const was = figures().relinked;
                runAll();
                await m.runtime.translatePending();
                await turn();
                still = figures().relinked === was ? still : 0;
            }
            moved.push(figures().relinked - before);
            now += 500;
        }
        runAll();
        assert.equal(figures().relinked, count, 'the relink came to its end');
        return { moved, relinks: figures().relinks, modules: figures().heldModules };
    }
    finally
    {
        await m.runtime.flush();
    }
}

test('of the code a program runs a relink moves no more than a portion, and waits before the next',
    async()=>{
        const { moved, relinks } = await relinked({ live: 200, idle: 0, seed: 5 });
        assert.equal(relinks, 1);
        assert.ok(moved.every(count=>count <= 40), `${moved} moved at once`);
        // Two stands of the clock are a pause: five portions are in after four of them.
        for (let i = 1; i < moved.length; i++)
        {
            assert.ok(moved[i] === 0 || moved[i - 1] === 0, `${moved}: no pause between`);
        }
        assert.ok(moved.length <= 2 * 5 + 2, `${moved.length} stands for five portions`);
    });

test('the code it does not run waits for no pause, and leaves with the module it shares', async()=>{
    const { moved, relinks } = await relinked({ live: 40, idle: 260, seed: 6 });
    assert.equal(relinks, 1);
    assert.ok(moved.length <= 4, `${moved}: idle code waited`);
});

test('with no pause and no bound it is the relink of before: the same answers', async()=>{
    const { moved } = await relinked({ live: 120, idle: 30, seed: 7,
        config: { relinkLive: 512, relinkPauseMs: 0 } });
    assert.ok(Math.max(...moved) >= 120, `${moved}`);
});
