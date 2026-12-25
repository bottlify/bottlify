/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * After any relinks the store holds no module that no record names, and every module one does:
 * a start over it takes each region from there.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { createCacheTranslationStore, fileNameOf }
    from '../../../core/src/layers/cpu/internal/translation-store.js';
import { machine, piece, random, translateUntil } from '../testing/seeded-pieces.js';
import { unpackRegion } from './cache.js';
import { NamedModules } from './named-modules.js';
import * as recordFrames from './record-frame.js';

/** By name, the modules no region's record names, and those one names that are not there.
 * @param {ReturnType<typeof createCacheTranslationStore>} store */
async function modulesIn(store){
    /** @type {string[]} */
    let unnamed = [];
    /** @type {string[]} */
    let missing = [];
    await store.exportSeed({ select: records=>{
        const all = new Map(records.flatMap(([name, bytes])=>{
            const region = unpackRegion(bytes);
            return region === null ? [] : [[name, region]];
        }));
        const named = new Set([...all.values()].flatMap(({ moduleKey })=>(
            moduleKey === undefined ? [] : [fileNameOf(moduleKey)])));
        missing = [...named].filter(name=>!all.has(name));
        // A module's record has no labels.
        unnamed = [...all].filter(([name, { labels }])=>labels.length === 0 && !named.has(name))
            .map(([name])=>name);
        return records;
    } });
    return { unnamed, missing };
}

for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
{
    test(`no module without a record, and none missing one, after relinks: seed ${seed}`,
        async()=>{
            const next = random(seed);
            const run = await openRunCache({ budget: 32 << 20 });
            const store = createCacheTranslationStore(run, 'named', recordFrames);
            const size = 1 + Math.floor(next() * 4);
            const config = { store, bundleId: 'test', batchRegions: size, maxBatchRegions: size,
                absorb: false, relinkUnrun: true };
            const starts = Array.from({ length: 30 }, (_, i)=>0x2000 + i * 0x80);
            const codes = starts.map((_, i)=>piece(i, 20 + Math.floor(next() * 40), 3).code);
            const program = (/** @type {object} */ more)=>{
                const m = machine({ ...config, ...more });
                starts.forEach((at, i)=>m.write(at, codes[i]));
                return m;
            };
            const entered = (/** @type {ReturnType<typeof machine>} */ m,
                /** @type {number[]} */ those)=>those.every(at=>m.runtime.entryOf(at) >= 0);
            const share = 0.1 + 0.8 * next();
            let dropped = 0;
            let forgot = 0;
            // The second start relinks what the first one stored.
            for (let start = 0; start < 2; start++)
            {
                const m = program({ relinkQuiet: 0,
                    // In half of the seeds the first start leaves its small modules as they are.
                    relinkAfter: start === 0 && seed % 2 === 0 ? 1000
                        : 2 + Math.floor(next() * 3) });
                for (let from = 0; from < starts.length;)
                {
                    const some = starts.slice(from, from += 1 + Math.floor(next() * 6));
                    some.forEach(at=>m.runtime.noteHot(at, 0, 9));
                    await translateUntil(m, ()=>entered(m, some));
                    for (let turns = Math.floor(next() * 12); turns > 0; turns--)
                    {
                        await m.runtime.translatePending();
                    }
                }
                for (let turns = 0; turns < 40; turns++)
                {
                    await m.runtime.translatePending();
                }
                // What a start took and never entered it forgets as it ends.
                for (const at of starts.filter(()=>start === 0 || next() < share))
                {
                    m.setReg(4, 0x80000);
                    m.runtime.run(m.runtime.entryOf(at), 1e6);
                }
                await m.runtime.flush();
                forgot += /** @type {any} */ (m.runtime.diagnostics()).forgotten;
                dropped += /** @type {any} */ (m.runtime.diagnostics()).modulesDropped;
                assert.deepEqual(await modulesIn(store), { unnamed: [], missing: [] },
                    `start ${start}`);
            }
            assert.ok(dropped > 0, 'no relink left a module behind');
            const last = program({});
            starts.forEach(at=>last.runtime.noteHot(at, 0, 9));
            await translateUntil(last, ()=>entered(last, starts));
            const { cacheHits, cacheMisses } = /** @type {any} */ (last.runtime.diagnostics());
            assert.ok(forgot > 0, 'the last start forgot nothing');
            assert.deepEqual([cacheHits, cacheMisses], [starts.length - forgot, forgot]);
            await last.runtime.flush();
            run.close();
        });
}

test('a module goes with the last of its names, one of an earlier run once all its regions left',
    ()=>{
        const names = new NamedModules();
        names.made('a', 2);
        assert.deepEqual([names.left('a', 9), names.left('a', 9)], [false, true]);
        assert.deepEqual([1, 2, 3].map(()=>names.left('older', 3)), [false, false, true]);
        assert.equal(names.names.size, 0);
    });
