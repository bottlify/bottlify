/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
    agreed, anew, baseline, decide, doubted, grown, grownLines, inDebt, judge, medianOf, owed,
    partOf, refuseOutside, seesWhatItMade, settled, shrink, sleepLines, whose,
} from './check-garbage.mjs';
import { measureWindows, ofKnown, sleepWindows } from './garbage-windows.mjs';

const RUN = 'runHere modules/core/src/threads.js';
/** A thread's measure. @param {Record<string, number>} sites @param {number} [numbers] */
const thread = (sites, numbers = 0)=>({ numbers, grain: 0.1, sites: new Map(Object.entries(sites)
    .map(([site, bytes])=>[site, { bytes, line: 2034, steady: true }])) });

test('a site that is not listed fails, by its line', ()=>{
    const none = { engine: { sites: {}, numbers: 0 } };
    assert.deepEqual(judge({ engine: thread({ [RUN]: 64 }) }, none),
        [`engine: ${RUN}:2034 allocates 64 bytes a step and is not listed`]);
});

test('a listed site may make what it is listed with, and no more', ()=>{
    const listed = { engine: { sites: { [RUN]: 64 }, numbers: 0 } };
    assert.deepEqual(judge({ engine: thread({ [RUN]: 70 }) }, listed), []);
    assert.deepEqual(judge({ engine: thread({ [RUN]: 300 }) }, listed),
        [`engine: ${RUN}:2034 allocates 300 bytes a step, 64 listed`]);
});

test('a small site that wobbles has not grown: it has to weigh in its thread', ()=>{
    // A wait's site by how often the thread slept: 115 bytes for 28, in a thread of 48 KB.
    const listed = { engine: { sites: { 'big a.js': 48000, [RUN]: 28 }, numbers: 0 } };
    assert.deepEqual(judge({ engine: thread({ 'big a.js': 48000, [RUN]: 115 }) }, listed), []);
    assert.equal(judge({ engine: thread({ 'big a.js': 48000, [RUN]: 1200 }) }, listed).length, 1);
    // One that is not listed is held whatever it weighs.
    assert.equal(judge({ engine: thread({ 'big a.js': 48000, [RUN]: 28, 'new b.js': 20 }) },
        listed).length, 1);
});

test('a listed site that makes nothing now fails until it is taken off the list', ()=>{
    const listed = { engine: { sites: { [RUN]: 64 }, numbers: 0 } };
    assert.deepEqual(judge({ engine: thread({}) }, listed),
        [`engine: ${RUN} is listed with 64 bytes a step and makes none: take it off (--write)`]);
    // Too little for the run to have seen it for certain.
    assert.deepEqual(judge({ engine: { ...thread({}), grain: 8 } }, listed), []);
    // Seen now and then is neither: not steady enough to accuse, nor gone.
    const seen = thread({ [RUN]: 1 });
    /** @type {any} */ (seen.sites.get(RUN)).steady = false;
    assert.deepEqual(judge({ engine: seen }, listed), []);
    assert.deepEqual(judge({ engine: seen }, { engine: { sites: {}, numbers: 0 } }), []);
});

test('boxed numbers are held by thread', ()=>{
    const listed = { engine: { sites: {}, numbers: 40 } };
    assert.deepEqual(judge({ engine: thread({}, 140) }, listed), [], 'within the floor');
    assert.deepEqual(judge({ engine: thread({}, 200) }, listed),
        ['engine: 200 bytes of boxed numbers a step, 40 listed']);
    // A graphics worker's 939 a frame had become 2020, under a site's four times.
    const frame = { graphics: { sites: {}, numbers: 939 } };
    assert.deepEqual(judge({ graphics: thread({}, 1200) }, frame), []);
    assert.equal(judge({ graphics: thread({}, 2020) }, frame).length, 1);
});

test('a thread that was listed and not measured, or opened unlisted, fails', ()=>{
    assert.deepEqual(judge({}, { executor: { sites: {}, numbers: 0 } }),
        ['executor: not measured: the run had none']);
    assert.deepEqual(judge({ keeper: thread({}) }, {}), ['keeper: a thread that is not listed']);
});

test('two runs accuse only of what both have', ()=>{
    const one = { engine: thread({ [RUN]: 400, 'late b.js': 16 }, 90) };
    const other = { engine: thread({ [RUN]: 80 }, 40) };
    const both = agreed(one, other);
    assert.deepEqual(judge(both, { engine: { sites: { [RUN]: 64 }, numbers: 30 } }), []);
    assert.equal(both.engine.numbers, 40);
    assert.deepEqual(judge(agreed(one, one), { engine: { sites: { [RUN]: 64 }, numbers: 90 } }),
        [`engine: ${RUN}:2034 allocates 400 bytes a step, 64 listed`,
            'engine: late b.js:2034 allocates 16 bytes a step and is not listed']);
});

test('the list only shrinks when it is written', ()=>{
    const listed = { engine: { sites: { [RUN]: 64, 'gone a.js': 80 }, numbers: 40 } };
    assert.deepEqual(shrink({ engine: thread({ [RUN]: 10, 'new b.js': 16 }, 60) }, listed),
        { engine: { sites: { [RUN]: 10 }, numbers: 40 } });
    assert.deepEqual(shrink({ engine: thread({ [RUN]: 50, 'gone a.js': 80 }, 30) }, listed), listed,
        'a little less is how runs vary, not a site cut');
});

test('the list is written by the median of several runs, not by one low reading', ()=>{
    const listed = { engine: { sites: { [RUN]: 64, 'gone a.js': 80 }, numbers: 40 } };
    const runs = [60, 3, 70].map(bytes=>({ engine: thread({ [RUN]: bytes }, bytes) }));
    assert.deepEqual(shrink(runs[1], listed).engine.sites, { [RUN]: 3 }, 'one run would');
    const middle = medianOf(runs);
    assert.deepEqual([middle.engine.sites.get(RUN)?.bytes, middle.engine.numbers], [60, 60]);
    assert.deepEqual(shrink(middle, listed).engine.sites, { [RUN]: 64 });
    // One run in three had it: its median is none, and it is not gone.
    const once = medianOf([...runs, { engine: thread({ 'gone a.js': 50 }) },
        { engine: thread({}) }]);
    assert.equal(shrink(once, listed).engine.sites['gone a.js'], 80);
});

test('a list made anew has what most of the runs have, at the largest, and apart what few do', ()=>{
    const runs = [40, 60, 0, 50, 55].map((bytes, at)=>({ engine: thread({ [RUN]: bytes,
        ...at < 3 ? { 'seldom b.js': 9 } : {} }, 10 + at) }));
    const listed = anew(runs);
    assert.deepEqual(listed, { engine: { sites: { [RUN]: 60 }, sometimes: { 'seldom b.js': 9 },
        numbers: 14 } });
    for (const run of runs)
    {
        assert.deepEqual(judge(run, listed), [], 'every run it was made of passes');
        assert.deepEqual(doubted(run, listed), []);
    }
    assert.deepEqual(judge({ engine: thread({ [RUN]: 60, 'seldom b.js': 90 }) }, listed),
        ['engine: seldom b.js:2034 allocates 90 bytes a step, 9 listed']);
    // One run's burst is no site's measure: the next as wild has to be seen twice.
    const burst = [180, 175, 3520, 181, 170].map(bytes=>({ engine: thread({ [RUN]: bytes }) }));
    assert.equal(anew(burst).engine.sites[RUN], 180);
    // Written after runs that have none of it, it goes; what some still have stays.
    assert.deepEqual(shrink(medianOf(runs), listed), listed);
    assert.equal(shrink(medianOf(runs.slice(3)), listed).engine.sometimes, undefined);
});

test('a step\'s garbage is in every window, a lump in one', ()=>{
    const window = (/** @type {Record<string, [number, number]>} */ sites)=>({ steps: 100,
        sites: Object.entries(sites).map(([site, [bytes, samples]])=>
            ({ site: `${site}:7`, bytes, samples })) });
    const found = settled([window({ step: [1000, 20], lump: [90000, 80] }),
        window({ step: [1100, 20] }), window({ step: [900, 19], late: [10, 1] })]);
    assert.deepEqual(found.get('step'), { bytes: 10, line: 7, samples: 59, everywhere: true,
        often: true, steady: true });
    assert.equal(found.get('lump')?.steady, false);
    assert.equal(found.get('late')?.steady, false);
});

/** A profile of `[size, count]` samples under the maker's name. @param {number[][]} samples */
const madeBy = samples=>{
    const frame = (/** @type {string} */ functionName, /** @type {string} */ url)=>
        ({ functionName, url, lineNumber: 35, columnNumber: 0 });
    return { head: { id: 1, callFrame: frame('(root)', ''), selfSize: 0, children: [{ id: 2,
        callFrame: frame('knownGarbage', 'file:///x/tools/lib/garbage-scene.mjs'), selfSize: 1,
        children: [] }] },
    samples: samples.flatMap(([size, count])=>Array.from({ length: count },
        (_, ordinal)=>({ nodeId: 2, size, ordinal }))) };
};

test('a window that does not find what was made in it on purpose measured nothing', ()=>{
    const sees = (/** @type {number[][]} */ samples, word = 8)=>
        seesWhatItMade(ofKnown([madeBy(samples)], word).objects, 4096);
    assert.equal(sees([[1120, 205]]), true, '56 bytes each, one in twenty sampled');
    assert.equal(sees([[1080, 273]]), true, 'a memento after each: 72');
    // Of a run that said it could not measure: 380 296 bytes for 229 376.
    assert.equal(sees([[1080, 297], [26048, 1], [12288, 1], [9544, 1], [9096, 1], [1360, 1]]),
        true, 'code V8 finished meanwhile is none of them');
    assert.equal(sees([[1120, 5]]), false, 'its maker was inlined into its caller');
    assert.equal(sees([[26048, 9]]), false, 'none of them, whatever the bytes');
    assert.equal(sees([]), false);
    assert.equal(seesWhatItMade(0, 0), false, 'nothing was made');
    assert.match(ofKnown([madeBy([[1120, 2], [9544, 1]])], 8).sizes,
        /^1 of 9544 bytes, 2 of 1120 bytes$/);
});

test('a listed site is gone only where no window of either run has it', ()=>{
    // A frame's GPU times are asked for now and then: a median window of none is not gone.
    const listed = { engine: { sites: { [RUN]: 80 }, numbers: 0 } };
    const [none, some] = [{ engine: thread({}) }, { engine: thread({ [RUN]: 0 }) }];
    assert.deepEqual(judge(some, listed), []);
    assert.deepEqual(judge(agreed(none, some), listed), []);
    assert.equal(judge(agreed(none, none), listed).length, 1);
});

/** @param {number} bytes @param {number} was */
const owing = (bytes, was)=>({ engine: { sites: { 'big a.js': 4000 }, numbers: 0,
    debts: { [RUN]: { bytes, was, owner: 'the bridge' } } } });

test('a debt is held closer than a site: past twice it fails, gone it is to be taken off', ()=>{
    const makes = (/** @type {number} */ bytes)=>judge({ engine: thread({ 'big a.js': 4000,
        ...bytes ? { [RUN]: bytes } : {} }) }, owing(100, 10));
    assert.deepEqual(makes(190), []);
    assert.deepEqual(makes(210), [`engine: ${RUN}:2034 allocates 210 bytes a step, 100 listed`]);
    // A site of these bytes may read so: it is under four times, and little of its thread.
    assert.deepEqual(judge({ engine: thread({ 'big a.js': 4000, [RUN]: 210 }) },
        { engine: { sites: { 'big a.js': 4000, [RUN]: 100 }, numbers: 0 } }), []);
    assert.match(makes(0)[0], /makes none: take it off/);
    const doubt = thread({ [RUN]: 100 });
    Object.assign(/** @type {any} */ (doubt.sites.get(RUN)), { steady: false, often: true });
    assert.deepEqual(doubted({ engine: doubt }, owing(100, 10)), []);
});

test('a list written again keeps a debt one until it is what it was', ()=>{
    const runs = (/** @type {number} */ bytes)=>Array.from({ length: 5 }, ()=>({
        engine: thread({ 'big a.js': 4000, [RUN]: bytes }) }));
    const kept = anew(runs(80), owing(100, 10)).engine;
    assert.deepEqual([kept.sites, kept.debts],
        [{ 'big a.js': 4000 }, { [RUN]: { bytes: 80, was: 10, owner: 'the bridge' } }]);
    const paid = anew(runs(9), owing(100, 10)).engine;
    assert.deepEqual([paid.sites, paid.debts], [{ 'big a.js': 4000, [RUN]: 9 }, undefined]);
    const shrunk = (/** @type {number} */ bytes)=>
        shrink(medianOf(runs(bytes)), owing(100, 10)).engine;
    assert.equal(shrunk(20).debts?.[RUN].bytes, 20);
    assert.deepEqual([shrunk(9).debts, shrunk(9).sites[RUN]], [undefined, 9]);
});

test('a site has grown where no run of either tree reads as the other\'s, not by its largest', ()=>{
    const runs = (/** @type {number[]} */ ...bytes)=>bytes.map(one=>({
        engine: thread(one > 0 ? { [RUN]: one } : {}) }));
    const was = runs(18, 0, 4, 150, 9);
    assert.deepEqual(grown(was, runs(148, 16, 20, 30, 12)), {}, 'the ranges overlap');
    assert.deepEqual(grown(was, runs(160, 170, 155, 190, 165)), { engine: { [RUN]: 9 } });
    assert.deepEqual(grown(runs(0, 0, 0), runs(80, 90, 85)), { engine: { [RUN]: 0 } });
    assert.deepEqual(grown(runs(0, 0, 0), runs(8, 9, 8)), {}, 'too little to tell');
    assert.deepEqual(grown(runs(28, 28, 28), runs(30, 30, 31)), {}, 'and so by how much');
    // A part of `sleepOver` under a name of its own: 343 before, 54 and 209 after.
    const bell = (/** @type {Record<string, number>} */ sites)=>[1, 2, 3].map(()=>({
        engine: thread(Object.fromEntries(Object.entries(sites)
            .map(([name, bytes])=>[`${name} cellar/src/bell.js`, bytes]))) }));
    assert.deepEqual(grown(bell({ sleepOver: 343 }), bell({ sleepOver: 54, ownAnswer: 209 })), {});
    assert.deepEqual(grown(bell({ sleepOver: 100 }), bell({ sleepOver: 54, ownAnswer: 209 })),
        { engine: { 'ownAnswer cellar/src/bell.js': 0 } });
});

test('what grew goes among the debts with nobody named, a debt that did not is a site again', ()=>{
    const listed = owing(100, 10);
    const { sites, debts } = inDebt(listed, { engine: { 'big a.js': 3000 } }).engine;
    assert.deepEqual([sites, debts], [{ [RUN]: 100 },
        { 'big a.js': { bytes: 4000, was: 3000, owner: 'nobody yet' } }]);
    assert.deepEqual(inDebt(listed, { engine: { [RUN]: 12 } }).engine.debts,
        { [RUN]: { bytes: 100, was: 12, owner: 'the bridge' } });
});

test('what is owed is told with whose it is and what it was', ()=>{
    assert.deepEqual(owed(owing(100, 10)),
        ['owed by the bridge: engine runHere threads.js 100, was 10']);
    assert.deepEqual(owed({ engine: { sites: {}, numbers: 0 } }), []);
});

test('sleeps are told by the step, a ring\'s apart, with the records of each', ()=>{
    const window = { steps: 100, records: 600, threads: {
        engine: { asked: 60, slept: 50, rings: 0 },
        graphics: { asked: 200, slept: 200, rings: 150 } } };
    assert.deepEqual(sleepLines([window, window]), [
        'sleeps a step: engine 0.5 (0.6 asked), 0 on a ring\'s bell, 0.5 elsewhere',
        'sleeps a step: graphics 2 (2 asked), 1.5 on a ring\'s bell, 0.5 elsewhere;'
            + ' 6 records, 4 for each sleep on the bell']);
});

test('a list that names a folder of this machine is not written', ()=>{
    const listed = (/** @type {string} */ site)=>({ gl: { engine: { sites: { [site]: 5 },
        numbers: 0 } } });
    refuseOutside(listed('wait cellar/src/bell.js'));
    refuseOutside(listed('(no JS caller)'));
    assert.throws(()=>refuseOutside(listed('wait ../../cel2/src/bell.js')), /this machine/);
});

test('what a wait makes, and a thread\'s numbers, are held by the waits a step has', ()=>{
    const WAIT = 'idleAsync modules/core/src/system/run-link.js';
    const listed = { engine: { sites: { [WAIT]: 80, [RUN]: 80 }, numbers: 1000, waits: 2,
        numbersWaits: 2 } };
    const run = (/** @type {Record<string, number>} */ sites, /** @type {number} */ numbers,
        /** @type {number} */ waits)=>({ engine: { ...thread(sites, numbers), waits,
        numbersWaits: waits } });
    assert.deepEqual(judge(run({ [WAIT]: 300, [RUN]: 80 }, 1900, 4), listed), []);
    assert.equal(judge(run({ [WAIT]: 370, [RUN]: 80 }, 1900, 2), listed).length, 2,
        'as many waits as listed: the garbage of each has grown');
    assert.equal(judge(run({ [WAIT]: 80, [RUN]: 370 }, 1000, 4), listed).length, 1,
        'no other site is allowed more');
    assert.equal(judge(run({ [WAIT]: 370, [RUN]: 80 }, 1000, 1), listed).length, 1,
        'fewer waits take nothing off what is allowed, nor add to it');
    const OTHER = 'serveLoop cellar/src/link.js';
    assert.deepEqual(judge(run({ [OTHER]: 150, [RUN]: 80 }, 1000, 2), listed), [],
        'which of a wait\'s sites makes it is how it was woken');
    assert.equal(judge(run({ [WAIT]: 80, [OTHER]: 150, [RUN]: 80 }, 1000, 2), listed).length, 1,
        'and together they are held');
    const both = agreed(run({ [WAIT]: 400 }, 0, 5), run({ [WAIT]: 90 }, 0, 2));
    assert.equal(both.engine.waits, 2);
    assert.equal(anew([run({ [WAIT]: 80 }, 0, 3)]).engine.waits, 3);
});

/** A site as windows of so many samples show it. @param {number[]} samples */
const windowsOf = samples=>settled(samples.map(count=>({ steps: 100,
    sites: count === 0 ? [] : [{ site: `${RUN}:7`, bytes: count * 1000, samples: count }] })));
/** @param {number[]} samples */
const sampledIn = samples=>({ engine: { numbers: 0, grain: 0.1, sites: windowsOf(samples) } });
const NONE = { engine: { sites: {}, numbers: 0 } };

test('a thread whose waits are not counted is allowed a sleep a step, and no more', ()=>{
    const [look, slept] = ['lookAsync cellar/src/bell.js', 'sleptAsync cellar/src/bell.js'];
    // Behind the engine it slept in one step of twenty as the list was made.
    const listed = { graphics: { sites: { [look]: 1.4, [slept]: 1.5, [RUN]: 1000 }, numbers: 0 } };
    const run = (/** @type {number} */ bytes, /** @type {any} */ more = {})=>judge({ graphics: {
        ...thread({ [look]: bytes, [RUN]: 1000 }), ...more } }, listed);
    assert.deepEqual(run(80), []);
    assert.equal(run(500).length, 1);
    assert.equal(run(80, { waits: 1 }).length, 1, 'counted, they are held to the list');
});

test('a thread whose sleeps have a price is held to it, by as many as it has, and to their'
    + ' most', ()=>{
    const look = 'lookAsync cellar/src/bell.js';
    const listed = { graphics: { sites: { [look]: 300, [RUN]: 1000 }, numbers: 0,
        sleep: { bytes: 280, most: 4, owner: 'the bell' } } };
    const run = (/** @type {number} */ bytes, /** @type {number[]} */ sleeps)=>judge({
        graphics: { ...thread({ [look]: bytes, [RUN]: 1000 }), ...sleeps.length > 0
            ? { sleeps: sleeps[0] } : {} } }, listed);
    assert.deepEqual(run(840, [3]), [], 'three of them');
    assert.match(run(840, [1])[0], /a sleep allocates 840 bytes, 280 listed/);
    assert.match(run(1400, [5])[0], /sleeps 5 times a step, 4 at most/);
    assert.match(run(300, [])[0], /were not counted/);
    assert.match(owed(listed).join(), /owed by the bell: graphics, a sleep 280, 4 a step/);
    const measured = { graphics: { ...thread({ [look]: 840 }), sleeps: 3 } };
    assert.deepEqual([shrink(measured, listed), anew([measured], listed)]
        .map(list=>list.graphics.sleep), [listed.graphics.sleep, listed.graphics.sleep]);
});

test('an unlisted site in most windows with too few samples in one is in doubt, not passed', ()=>{
    assert.deepEqual(judge(sampledIn([5, 3, 8]), NONE), []);
    assert.deepEqual(doubted(sampledIn([5, 3, 8]), NONE).map(({ site })=>site), [RUN]);
    assert.equal(doubted(sampledIn([5, 0, 8]), NONE).length, 1, 'by chance a window has none');
    assert.deepEqual(doubted(sampledIn([0, 0, 8]), NONE), [], 'a lump: no step\'s');
    assert.deepEqual(doubted(sampledIn([5, 4, 8]), NONE), [], 'accused, not in doubt');
    assert.deepEqual(doubted(sampledIn([5, 3, 8]),
        { engine: { sites: { [RUN]: 5 }, numbers: 0 } }), [], 'listed');
    // One run accused it and the next had it in fewer samples: this passed.
    const both = agreed(sampledIn([5, 4, 8]), sampledIn([6, 2, 7]));
    assert.deepEqual(judge(both, NONE), []);
    assert.equal(doubted(both, NONE).length, 1);
});

test('longer windows accuse a site in doubt or clear it; one they cannot is said', async()=>{
    const doubts = doubted(sampledIn([5, 3, 8]), NONE);
    /** @param {number[][]} runs  the samples of each longer run's windows */
    const by = async runs=>{
        /** @type {number[]} */
        const asked = [];
        const found = await decide(doubts, async longer=>{
            asked.push(longer);
            return { engine: windowsOf(runs[asked.length - 1]) };
        });
        return { asked, found };
    };
    assert.deepEqual(await by([[20, 24, 19], [22, 21, 20]]), { asked: [4, 4],
        found: [`engine: ${RUN}:7 allocates 200 bytes a step and is not listed`] });
    assert.deepEqual(await by([[9, 0, 0]]), { asked: [4], found: [] });
    assert.deepEqual(await by([[20, 24, 19], [0, 0, 0]]), { asked: [4, 4], found: [] },
        'made in one run and not in the next');
    assert.deepEqual(await by([[27, 0, 0]]), { asked: [4], found: [] }, 'it stops as V8 warms up');
    // Within chance of one sample for each ordinary window: the longest say.
    assert.deepEqual(await by([[4, 5, 4], [19, 18, 16], [5, 4, 4]]), { asked: [4, 16, 4],
        found: [`engine: ${RUN}:7 allocates 180 bytes a step and is not listed`] });
    assert.deepEqual(await by([[4, 5, 4], [13, 14, 16]]), { asked: [4, 16], found: [] });
    // In every window and steady there, but too rare for the list to be sure to have had it.
    assert.deepEqual(await by([[2, 1, 2]]), { asked: [4], found: [] });
    assert.deepEqual(await by([[3, 3, 3], [8, 7, 9]]), { asked: [4, 16], found: [] });
    assert.match((await decide(doubts, async()=>({}))).join(), /not decided/, 'its thread is gone');
    assert.deepEqual(await decide([], ()=>assert.fail('nothing in doubt, nothing measured')), []);
});

test('four runs that agree have seen four runs\' samples, not eight', ()=>{
    // gl-high: 26.5 bytes listed, none in runs of 1.5 bytes a sample: some 70 samples missed in
    // four, too few to say it is gone. It was said, once numbers had called for the fourth.
    const run = ()=>({ engine: { ...thread({}), grain: 1.5 } });
    const four = agreed(agreed(agreed(run(), run()), run()), run());
    assert.ok(Math.abs(four.engine.grain - 1.5 / 4) < 1e-9, `${four.engine.grain}`);
    assert.deepEqual(judge(four, { engine: { sites: { [RUN]: 26.5 }, numbers: 0 } }), []);
    assert.equal(judge(four, { engine: { sites: { [RUN]: 40 }, numbers: 0 } }).length, 1);
});

test('numbers are held by the waits of the pass that read them, not of the one that names '
    + 'objects', ()=>{
    // Read so in `gl-high`: 1.1 waits a step where objects are named, 3 as V8 compiles.
    const run = (/** @type {number} */ numbers, /** @type {number} */ numbersWaits)=>({
        engine: { ...thread({ [RUN]: 80 }, numbers), waits: 1.1, numbersWaits } });
    const listed = anew([run(18_600, 3), run(18_600, 3), run(18_600, 3)]);
    assert.deepEqual([listed.engine.waits, listed.engine.numbersWaits], [1.1, 3]);
    assert.deepEqual(judge(run(18_600, 3), listed), []);
    assert.equal(judge(run(30_000, 3), listed).length, 1, 'as many waits, more numbers');
    assert.deepEqual(judge(run(30_000, 5), listed), [], 'more waits, their numbers');
    assert.deepEqual(shrink(run(18_600, 3), listed), listed, 'a list lowered keeps both');
});

test('an accusation names the boxed numbers\' sites, and whose a browser\'s are', ()=>{
    const boxes = (/** @type {Record<string, number>} */ sites)=>thread(sites).sites;
    const line = `engine: ${RUN}:7 allocates 64 bytes a step and is not listed`;
    const none = 'engine: none b.js:7 allocates 9 bytes a step and is not listed';
    const numbers = 'engine: 300 bytes of boxed numbers a step, 20 listed';
    const thing = 'audio: a thread that is not listed';
    const measured = { engine: { ...thread({}), boxes: boxes({ 'few c.js': 40, [RUN]: 260 }) } };
    const node = { engine: { ...thread({ [RUN]: 12, 'none b.js': 0 }),
        boxes: boxes({ 'few c.js': 3 }) } };
    assert.deepEqual(whose([line, none, numbers, thing], measured, node), [
        `${line}; IN NODE TOO, 12 bytes a step`, `${none}; CHROME'S ALONE`, numbers,
        `    ${RUN}:2034 260; CHROME'S ALONE`,
        '    few c.js:2034 40; IN NODE TOO, 3 bytes a step', thing]);
    assert.deepEqual(whose([line, numbers], measured, null),
        [line, numbers, `    ${RUN}:2034 260`, '    few c.js:2034 40']);
});

test('a listed site grown within the room a run has is named, and accuses nobody', ()=>{
    const listed = { engine: { sites: { [RUN]: 73, 'big b.js': 3000, 'small c.js': 4,
        'turn cellar/src/bell.js': 90 }, numbers: 0 } };
    const run = { engine: thread({ [RUN]: 127, 'big b.js': 3100, 'small c.js': 9,
        'turn cellar/src/bell.js': 170, 'new d.js': 0 }) };
    assert.deepEqual(judge(run, listed).filter(line=>!line.includes('new d.js')), []);
    assert.deepEqual(grownLines(run, listed),
        [`grown, engine: ${RUN}:2034 allocates 127 bytes a step by the median of five runs,`
            + ' 73 listed']);
    assert.deepEqual(grownLines({ engine: thread({ [RUN]: 105 }) }, listed), []);
    assert.deepEqual(grownLines({ other: thread({ [RUN]: 999 }) }, listed), []);
    const owes = { engine: { sites: {}, debts: { [RUN]: { bytes: 73, was: 0, owner: 'sound' } },
        numbers: 0 } };
    assert.equal(grownLines({ engine: thread({ [RUN]: 127 }) }, owes).length, 1, 'a debt too');
});

test('the parts of a gate are all its scenarios, each once', ()=>{
    const all = Object.keys(baseline());
    assert.ok(all.length > 8);
    for (const of of [1, 2, 4, 5])
    {
        const parts = Array.from({ length: of }, (_, n)=>partOf(all, `${n + 1}/${of}`));
        assert.deepEqual(parts.flat().sort(), [...all].sort());
        assert.ok(parts.every(part=>part.length >= Math.floor(all.length / of)));
    }
    assert.equal(partOf(all, undefined), all);
    // A part that is none would pass with nothing run.
    for (const none of ['0/4', '5/4', '1/99', '', 'x'])
    {
        assert.throws(()=>partOf(all, none), /no part/);
    }
});

test('a program the translator has made nothing of is not measured, and says so', async()=>{
    const mark = ()=>({ steps: 1, waits: 0, records: 0, regions: 0, at: 0, ended: '' });
    const none = /not measured: the translator had made no region/;
    let opened = 0;
    await assert.rejects(measureWindows({ mark, known: ()=>{}, word: 8, end: async()=>[],
        begin: async()=>{
            opened++;
        } }, { what: 'objects', longer: 1 }), none);
    await assert.rejects(sleepWindows({ mark, counts: ()=>({}) }, { longer: 1 }), none);
    assert.equal(opened, 0, 'before a window opens');
});
