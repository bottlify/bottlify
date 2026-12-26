/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a relink that takes its functions from the stored modules (`stored-functions.js`):
 * the module it makes is, to the byte, the one that emits every region again, whatever the order
 * and however many batches they come from; and a record that says anything else than the job -
 * other bytes, options or variant, a module gone or cut short - is not taken, and emitted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BATCHES, FEATURES, regionsOf } from '../testing/image-batches.js';
import { random } from '../testing/sequences.js';
import { heapPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { packRegion, unpackRegion } from './cache.js';
import { emitBatch, relinkBatch } from './emit-built.js';
import { relinkJob } from './relink-job.js';
import { frame, plain, unframe } from './record-frame.js';
import { storedFunctions } from './stored-functions.js';
import { cacheSpace } from '../../../core/src/layers/cache/module.js';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { fakeOpfs } from '../../../core/src/layers/filesystem/internal/opfs.fixture.js';
import { createCacheTranslationStore } from '../../../core/src/layers/cpu/internal/translation-store.js';
import { machine, piece, translateUntil, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';
import * as recordFrames from './record-frame.js';
import { resultsOf } from '../testing/batch-results.fixture.js';

const OPTIONS = { hash: true };

/**
 * An image's regions emitted `size` a batch and stored, and what relinks them.
 * @param {{ bits: number, name: string, place: boolean }} of @param {number} size
 * @param {number} [most]  of its regions
 */
function stored({ bits, name, place }, size, most){
    const { regions, read, mode, layout } = regionsOf(bits, name, most);
    /** @type {Map<string, Uint8Array>} */
    const bodies = new Map();
    const options = { ...OPTIONS, place };
    /** @type {{ job: import('./emit-jobs.js').RelinkJob, from: any }[]} */
    const jobs = [];
    for (let at = 0; at < regions.length; at += size)
    {
        const metas = regions.slice(at, at + size).map((region, i)=>
            ({ region, entryTop: 0, copies: (at + i) % 3 === 0 }));
        const batch = emitBatch(metas, layout, FEATURES, options);
        const key = `module/${at}`;
        // Kept as it is or compressed: a store has both.
        const whole = packRegion({ module: batch.module, labels: [], cut: [], entryTop: 0,
            instructions: 0 });
        bodies.set(key, (at / size) % 2 === 0 ? frame(whole) : plain(whole));
        resultsOf(batch).forEach((result, i)=>{
            assert.ok(result.ok);
            const { region, copies } = metas[i];
            const record = `region/${region.entry}`;
            bodies.set(record, frame(packRegion({ ...result.region, module: new Uint8Array(0),
                moduleKey: key, options: batch.options, shape: { hash: region.hash,
                    ...copies ? { copies: true } : {} } })));
            jobs.push({ job: relinkJob(region, { entryTop: 0, copies }, {}),
                from: { record, key, module: key } });
        });
    }
    const pages = new Set(regions.flatMap(region=>[...region.reads ?? region.pages]));
    let reads = 0;
    /** @param {typeof jobs} chosen @param {boolean} [taking] @param {object} [other] */
    const relink = (chosen, taking = true, other = {})=>relinkBatch({
        jobs: chosen.map(one=>one.job),
        ...taking ? { from: chosen.map(one=>one.from) } : {},
        pages: [...pages].map(page=>[page, Uint8Array.from({ length: 4096 },
            (_, i)=>read(page * 4096 + i))]),
        form: { maxBlocks: 128, ...mode } }, layout, FEATURES, { ...options, ...other },
    taking ? storedFunctions((/** @type {string} */ asked, /** @type {any} */ take)=>{
        const body = bodies.get(asked);
        reads += asked.startsWith('module/') ? 1 : 0;
        // Lent for the call: what is taken of it must be the taker's own.
        const lent = body?.slice();
        const answer = lent && take(lent);
        lent?.fill(0xee);
        return answer;
    }) : undefined);
    /** Every region's record read, and each list a relink's answer holds asked for. */
    const unpackAll = ()=>jobs.map(({ from })=>{
        const record = /** @type {any} */ (unpackRegion(/** @type {Uint8Array} */ (
            unframe(/** @type {Uint8Array} */ (bodies.get(from.record))))));
        return [record.shape, record.labels, record.cut, record.closed, record.privateLabels];
    });
    /** The whole relink over again with nothing made for it, for what it leaves itself. */
    const relinkAgain = ()=>{
        const request = { jobs: jobs.map(one=>one.job), from: jobs.map(one=>one.from), pages: [],
            form: { maxBlocks: 128, ...mode } };
        const functions = storedFunctions((/** @type {string} */ asked, /** @type {any} */ take)=>
            take(/** @type {Uint8Array} */ (bodies.get(asked))));
        return ()=>relinkBatch(request, layout, FEATURES, options, functions);
    };
    return { jobs, bodies, relink, relinkAgain, unpackAll, moduleReads: ()=>reads };
}

/** @template T @param {T[]} list @param {() => number} next @returns {T[]} */
const shuffled = (list, next)=>list.map(one=>({ one, at: next() }))
    .sort((a, b)=>a.at - b.at).map(({ one })=>one);

/** What a relink's answer says of a region that its functions do not.
 * @param {ReturnType<typeof resultsOf>[number]} one */
const said = one=>one.ok && [Array.from(one.region.labels), one.region.cut, one.region.closed,
    one.region.privateLabels && Array.from(one.region.privateLabels), one.region.entryTop,
    one.region.instructions];

test('a relink from the stored modules makes the module one that emits every region makes', ()=>{
    const next = random(0x2b);
    const counts = { taken: 0, copies: 0 };
    for (const of of BATCHES)
    {
        for (const size of [1, 7, 24])
        {
            const { jobs, relink, moduleReads } = stored(of, size);
            const batches = Math.ceil(jobs.length / size);
            const emitted = relink(jobs, false);
            assert.equal(emitted.how, undefined, 'asked for none of them');
            const taken = relink(jobs);
            assert.deepEqual(taken.how, jobs.map(()=>'taken'), of.where);
            assert.deepEqual(Buffer.compare(taken.module, emitted.module), 0, of.where);
            assert.deepEqual(resultsOf(taken).map(said), resultsOf(emitted).map(said), of.where);
            assert.equal(moduleReads(), batches, 'each module inflated once, its regions together');
            const order = shuffled(jobs, next).slice(0, 1 + Math.floor(next() * jobs.length));
            assert.equal(Buffer.compare(relink(order).module, relink(order, false).module), 0,
                `${of.where}, in another order`);
            counts.taken += jobs.length + order.length;
            counts.copies += jobs.filter(one=>one.job.copies).length;
        }
    }
    console.log(counts);
    assert.ok(counts.taken > 1000 && counts.copies > 200, JSON.stringify(counts));
});

test('functions taken past a hundred others are renumbered there, where an index is longer', ()=>{
    for (const [bits, name] of /** @type {const} */ ([[32, 'lua-x87.bin'], [64, 'lua-x64.bin']]))
    {
        const { jobs, relink } = stored({ bits, name, place: true }, 32, 300);
        // Those with copies first and last: from indices of one byte to two, and back.
        const copies = jobs.filter(one=>one.job.copies);
        const rest = jobs.filter(one=>!one.job.copies);
        assert.ok(copies.length > 60 && rest.length > 150, `${copies.length}, ${rest.length}`);
        for (const order of [[...copies, ...rest], [...rest, ...copies].reverse(),
            [...rest, ...copies]])
        {
            const taken = relink(order);
            assert.ok(taken.how?.every(how=>how === 'taken'));
            assert.equal(Buffer.compare(taken.module, relink(order, false).module), 0, name);
        }
    }
});

test('a record that is not the job\'s is not taken: the region is emitted, the module the same',
    ()=>{
        const [of] = BATCHES;
        /** @type {[string, RegExp, (one: ReturnType<typeof stored>) => object | void][]} */
        const cases = [
            ['its record gone', /no record/, ({ jobs, bodies })=>{
                bodies.delete(jobs[1].from.record);
            }],
            ['its module gone', /no module/, ({ jobs, bodies })=>{
                bodies.delete(jobs[1].from.module);
            }],
            ['its module cut short', /does not read/, ({ jobs, bodies })=>{
                const body = /** @type {Uint8Array} */ (bodies.get(jobs[1].from.module));
                bodies.set(jobs[1].from.module, body.subarray(0, 40));
            }],
            ['the record of other bytes', /other code/, ({ jobs, bodies })=>{
                bodies.set(jobs[1].from.record, /** @type {Uint8Array} */ (
                    bodies.get(jobs[2].from.record)));
            }],
            ['the record naming another module since', /another module/, ({ jobs })=>{
                jobs[1].from.key = 'module/elsewhere';
            }],
            ['another variant of it', /other code/, ({ jobs })=>{
                jobs[1].job.ownWindows = true;
            }],
            ['the same bytes formed with another callee', /other code/, ({ jobs })=>{
                jobs[1].job.targets = [[jobs[1].job.entry, [0x401000]]];
            }],
            ['the relink under other options', /other options/, ()=>({ looseStacks: true })],
        ];
        for (const [what, why, spoil] of cases)
        {
            const one = stored(of, 1);
            const other = spoil(one) ?? {};
            const { how, module } = one.relink(one.jobs, true, other);
            assert.match(String(how?.[1]), why, what);
            const emitted = one.relink(one.jobs, false, other).module;
            assert.equal(Buffer.compare(module, emitted), 0, what);
        }
    });

for (const [how, config] of /** @type {const} */ ([['a translation worker', { worker: true,
    translators: 1 }], ['this thread', {}]]))
{
    for (const cold of [false, true])
    {
        test(`a run relinks from its store's modules in ${how}${cold ? ', gone to the disk' : ''},`
            + ' a module\'s regions together, and stores the relinked ones', async()=>{
            let time = 0;
            const run = await openRunCache({ budget: 32 << 20, now: ()=>time, sweepMs: 1,
                store: fakeOpfs().root });
            const whole = createCacheTranslationStore(run, 'relinked', recordFrames);
            const kept = { space: cacheSpace(run.reader, 'cork'), prefix: 'cork/',
                join: ()=>run.join() };
            const starts = Array.from({ length: 12 }, (_, i)=>0x2000 + 0x1000 * i);
            const { warm } = whole;
            let warmed = 0;
            whole.warm = key=>{
                warmed++;
                return /** @type {NonNullable<typeof warm>} */ (warm)(key);
            };
            const m = machine({ store: whole, kept, bundleId: 'gate', batchRegions: 3,
                maxBatchRegions: 3, relinkAfter: 4, relinkQuiet: 1 << 12, ...config },
            { now: ()=>performance.now() });
            try
            {
                if ('worker' in config)
                {
                    await untilTranslatorsLoaded(m, 1);
                }
                const next = random(7);
                for (const [i, at] of shuffled(starts, next).entries())
                {
                    m.write(at, piece(i, 50, 3).code);
                    m.runtime.noteHot(at, 0, 2);
                }
                await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
                await m.runtime.flush();
                if (cold)
                {
                    time += 60_000;
                    for (const until = performance.now() + 5000; run.figures().hotBytes > 0
                        && performance.now() < until;)
                    {
                        await new Promise(resolve=>setTimeout(resolve, 5));
                    }
                    assert.equal(run.figures().hotBytes, 0, 'every record on the disk');
                }
                const report = ()=>/** @type {any} */ (m.runtime.diagnostics());
                assert.equal(report().relinked, 0);
                await translateUntil(m, ()=>{
                    for (const at of starts)
                    {
                        assert.equal(m.runtime.run(m.runtime.entryOf(at), 1000).kind, 'halt');
                    }
                    return report().relinked >= starts.length;
                });
                const { relinkHow, relinked } = report();
                assert.deepEqual(relinkHow, { taken: relinked });
                assert.equal(relinked, starts.length);
                assert.equal(warmed > 0, cold, `${warmed} asked back: those not in memory alone`);
                assert.equal(run.figures().spaces.cork, undefined, 'no second copy kept');
            }
            finally
            {
                await m.runtime.flush();
                await whole.close();
                run.close();
            }
        });
    }
}

test('a function taken leaves little on the heap, its record read included', async t=>{
    const { jobs, relinkAgain, unpackAll } = stored({ bits: 32, name: 'lua-x87.bin', place: true },
        32, 200);
    const again = relinkAgain();
    assert.ok(again().how?.every(how=>how === 'taken'));
    // The heap alone: a pass is long enough to collect within itself.
    const whole = await heapPerCall(again, { calls: 20 });
    const records = await heapPerCall(unpackAll, { calls: 20 });
    const each = (whole - records) / jobs.length;
    t.diagnostic(`${Math.round(each)} B a region, its record ${Math.round(records / jobs.length)}`);
    // 7,980 and 2,390 where each list, pair and body was an object of its own.
    assert.ok(each < 1100, `${each} bytes a region`);
    assert.ok(records / jobs.length < 1500, `${records / jobs.length} bytes a record`);
});

test('two readers on a thread share the room a module lies in, and neither the other\'s', ()=>{
    /** @param {number} fill */
    const moduleOf = fill=>frame(packRegion({ labels: [], cut: [], entryTop: 0, instructions: 0,
        // One empty function, and a section of its own whose last byte tells them apart.
        module: Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0,
            3, 2, 1, 0, 10, 4, 1, 2, 0, 0x0b, 0, 3, 1, 0x61, fill]) }));
    const readers = [1, 2].map(fill=>storedFunctions((_, take)=>take(moduleOf(fill))));
    for (let turn = 0; turn < 3; turn++)
    {
        readers.forEach((reader, i)=>assert.equal(reader.module('module/a')?.at(-1), i + 1));
    }
});
