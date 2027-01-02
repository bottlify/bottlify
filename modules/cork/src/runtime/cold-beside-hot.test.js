/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A module goes whole, so one region a program still runs held all the cold ones beside it: what
 * runs of it is gathered anew and the rest let go (`thinStep`). The program answers as it did, and
 * a region that comes back stays.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machine, piece, random, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';

const turn = ()=>new Promise(resolve=>setTimeout(resolve, 1));
const REGIONS = 120, WINDOW = 20_000;
/** @param {number} i */
const at = i=>0x2000 + i * 0x40;

/**
 * All of a program's regions gathered into modules, then `running` of them run alone for
 * `windows` windows.
 * @param {{ seed: number, running: number, windows: number, coldShare?: number,
 *     relinks?: boolean }} of
 */
async function played({ seed, running, windows, coldShare = 0.75, relinks = true }){
    let now = 0;
    const next = random(seed);
    const m = machine({ worker: true, translators: 1, batchRegions: 11, maxBatchRegions: 11,
        relinkAfter: relinks ? REGIONS : 0, relinkQuiet: 0, relinkUnrun: true, absorb: false,
        mergeAfter: 0,
        deadShare: 0, relinkPauseMs: 0, coldMs: 0, coldShare }, { now: ()=>now });
    const figures = ()=>/** @type {any} */ (m.runtime.diagnostics());
    const all = Array.from({ length: REGIONS }, (_, i)=>i).sort(()=>next() - 0.5);
    /** What each answers. @type {Map<number, number>} */
    const answers = new Map();
    const has = (/** @type {number} */ i)=>m.runtime.entryOf(at(i)) >= 0;
    const run = (/** @type {number} */ i)=>{
        m.setReg(3, 0);
        m.setReg(4, 0x80000);
        assert.equal(m.runtime.run(m.runtime.entryOf(at(i)), 1e5).kind, 'halt');
        assert.equal(m.reg(3), answers.get(i) ?? m.reg(3), `region ${i}`);
        answers.set(i, m.reg(3));
    };
    const looks = async(/** @type {() => boolean} */ done)=>{
        for (let still = 0; still < 2000 && !done(); still++)
        {
            await m.runtime.translatePending();
            await turn();
        }
        assert.ok(done(), 'it came');
    };
    const bring = async(/** @type {number[]} */ some)=>{
        some.forEach(i=>m.runtime.noteHot(at(i), 0, 9));
        await looks(()=>some.every(has));
    };
    /** Windows gone by with only `some` run, or as many as it takes till `done`.
     * @param {number[]} some @param {number} count @param {() => boolean} [done] */
    const pass = async(some, count, done = ()=>false)=>{
        for (let k = 0; k < count; k++)
        {
            now += WINDOW;
            for (let still = 0; still < 25; still++)
            {
                some.forEach(run);
                await m.runtime.translatePending();
                // A translator's answer is taken in here.
                await turn();
                if (done())
                {
                    return;
                }
            }
        }
    };
    await untilTranslatorsLoaded(m, 1);
    all.forEach(i=>m.write(at(i), piece(i * 7919, 1 + i % 5, i).code));
    await bring(all);
    all.forEach(run);
    await looks(()=>!relinks || figures().relinked >= REGIONS);
    all.forEach(run);
    // Some in each module.
    const hot = all.filter((_, i)=>i % (REGIONS / running) === 0);
    const before = figures();
    await pass(hot, windows);
    return { all, hot, cold: all.filter(i=>!hot.includes(i)), has, run, bring, pass, before,
        figures, counts: ()=>/** @type {any} */ (m.runtime).figures(), end: ()=>m.runtime.flush() };
}

test('what still runs of a cold module is gathered anew, and the rest of it let go', async()=>{
    for (const seed of [1, 2, 3])
    {
        const p = await played({ seed, running: 6, windows: 5 });
        try
        {
            const after = p.figures();
            const { moduleFlow: flow } = after;
            assert.ok(!['moduleFlow', 'regionPace'].some(name=>name in p.counts()),
                'both take a walk: a look in play has neither');
            const sum = (/** @type {string} */ what)=>flow.reduce(
                (/** @type {number} */ all, /** @type {any} */ row)=>all + row[what], 0);
            assert.deepEqual([sum('made') - sum('gone'), sum('madeBytes') - sum('goneBytes')],
                [after.heldModules, after.heldBytes], 'what came less what went is held');
            assert.ok(sum('gone') > 0 && flow.length >= 3);
            assert.equal(p.before.heldFunctions, REGIONS);
            assert.equal(after.heldFunctions, p.hot.length, 'nothing cold is held');
            assert.ok(after.heldBytes < p.before.heldBytes / 4,
                `${p.before.heldBytes} bytes to ${after.heldBytes}`);
            assert.deepEqual([after.thinned.moved, after.thinned.letGo],
                [p.hot.length, p.cold.length]);
            assert.ok(after.thinned.most > 0 && after.thinned.most < p.before.heldBytes / 4,
                `${after.thinned.most} bytes more while both were held`);
            assert.ok(p.hot.every(p.has) && !p.cold.some(p.has));
            // All of it answers as before, and what came back is not let go a second time.
            const back = p.cold.slice(0, 20);
            await p.bring(back);
            [...p.hot, ...back].forEach(p.run);
            await p.pass(p.hot, 6);
            assert.ok(back.every(p.has), 'back to stay');
            [...p.hot, ...back].forEach(p.run);
        }
        finally
        {
            await p.end();
        }
    }
});

for (const running of [3, 6])
{
    test(`the most held while a module is gathered anew is told once the new one is in, ${running
    } run`, async()=>{
        const p = await played({ seed: 1, running, windows: 2 });
        try
        {
            await p.pass(p.hot, 3, ()=>p.figures().heldFunctions === p.hot.length);
            const { heldFunctions, heldBytes, thinned } = p.figures();
            assert.deepEqual([heldFunctions, thinned.steps], [p.hot.length, 1]);
            // The old modules, each of which its first region's move may end, and the new one.
            assert.equal(thinned.most, heldBytes);
        }
        finally
        {
            await p.end();
        }
    });
}

test('it waits for three windows, for the share, and not at all where it is off or no relink'
    + ' gathers', async()=>{
    for (const of of [{ running: 6, windows: 2 }, { running: 60, windows: 5 },
        { running: 6, windows: 5, coldShare: 0 }, { running: 6, windows: 5, relinks: false }])
    {
        const p = await played({ seed: 4, ...of });
        try
        {
            assert.equal(p.figures().thinned.steps, 0, JSON.stringify(of));
            assert.ok(p.all.every(p.has));
        }
        finally
        {
            await p.end();
        }
    }
});
