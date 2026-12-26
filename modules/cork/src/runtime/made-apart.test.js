/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a stored batch's module read, cut and compiled on a translator (`makeStored`)
 * beside the engine's thread doing it: the same regions come from the store, as many cut out
 * or taken whole, its functions compiled ahead there, and the code runs alike, its records in
 * memory or on the disk.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheSpace } from '../../../core/src/layers/cache/module.js';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { fakeOpfs } from '../../../core/src/layers/filesystem/internal/opfs.fixture.js';
import { createCacheTranslationStore } from '../../../core/src/layers/cpu/internal/translation-store.js';
import { machine, piece, translateUntil, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';
import { watchMessages } from '../testing/worker-messages.fixture.js';
import { workspaceRun } from '../emit/workspace.js';
import * as recordFrames from './record-frame.js';

// A module's functions are compiled ahead on this memory, and the module asks for as much as the
// machines here have.
const ofThread = /** @type {import('../emit/workspace.js').WorkspaceRun} */ (workspaceRun());
ofThread.give(ofThread.place(8 << 20));

const STARTS = Array.from({ length: 12 }, (_, i)=>0x2000 + 0x1000 * i);

for (const [name, moduleBytes, wanted] of /** @type {[string, number, number[]][]} */ ([
    ['a few of a batch, cut out', 0, STARTS.filter((_, i)=>i % 6 === 1)],
    ['a batch taken whole', 16 << 10, STARTS]]))
{
    for (const cold of [false, true])
    {
        test(`a stored module made on a translator is the one made here: ${name}`
            + `${cold ? ', its record on the disk' : ''}`, async()=>{
            let time = 0;
            const messages = watchMessages();
            const run = await openRunCache({ budget: 32 << 20, now: ()=>time, sweepMs: 1,
                store: fakeOpfs().root });
            const store = createCacheTranslationStore(run, 'made', recordFrames);
            const kept = { space: cacheSpace(run.reader, 'cork'), prefix: 'cork/',
                join: ()=>run.join() };
            /** Translates the pieces at `starts` and runs each: what is left in the registers,
             * and the runtime's figures. @param {any} from @param {number[]} starts */
            const ran = async(from, starts, config = {})=>{
                const m = machine({ store: from, kept, bundleId: 'gate', worker: true,
                    batchRegions: 6, maxBatchRegions: 6, relinkAfter: 0, moduleBytes,
                    // None of the last machine's modules to take in place of the store's.
                    sharedModuleBytes: 0, ...config },
                // Functions are compiled ahead only for a range placed nowhere.
                { now: ()=>performance.now(), placed: true });
                try
                {
                    await untilTranslatorsLoaded(m, 1);
                    STARTS.forEach((at, i)=>m.write(at, piece(i, 50, 3).code));
                    starts.forEach(at=>m.runtime.noteHot(at, 0, 2));
                    await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
                    const left = starts.map(at=>{
                        for (let r = 0; r < 4; r++)
                        {
                            m.setReg(r, r + 1);
                        }
                        assert.equal(m.runtime.run(m.runtime.entryOf(at), 1000).kind, 'halt');
                        return [0, 1, 2, 3].map(r=>m.reg(r));
                    });
                    const { madeApart, compiledAhead, cacheHits, cacheMisses, cuts, refused }
                        = /** @type {any} */ (m.runtime.diagnostics());
                    return { left, madeApart, compiledAhead,
                        same: { cacheHits, cacheMisses, cuts, refused } };
                }
                finally
                {
                    await m.runtime.flush();
                }
            };
            try
            {
                const first = await ran(store, STARTS);
                assert.equal(first.madeApart, 0);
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
                const apart = await ran(store, wanted);
                // A store no translator reads: made on the engine's thread.
                const here = await ran({ ...store, recordIndex: undefined }, wanted);
                assert.ok(apart.madeApart > 0, 'none made on the translator');
                assert.ok(apart.compiledAhead >= wanted.length, `${apart.compiledAhead} compiled`
                    + ` ahead of ${wanted.length}: ${JSON.stringify(apart.same.refused)}`);
                assert.equal(here.madeApart, 0);
                const none = await ran(store, wanted, { firstCallBytes: Infinity });
                assert.deepEqual([none.madeApart > 0, none.compiledAhead], [true, 0],
                    'none compiled ahead where a first call compiles nothing');
                assert.deepEqual(none.left, here.left);
                assert.equal(apart.same.cacheHits, wanted.length);
                assert.deepEqual(apart.same, here.same);
                assert.ok(messages.counts.asked > 4 && messages.counts.answered > 4);
                // The machine's memory is none of the run's here, so its pages are sent.
                assert.deepEqual([...messages.carried].filter(one=>one !== 'asked.ram'), [],
                    'no message carries shared memory');
                assert.deepEqual(apart.left, here.left);
                assert.deepEqual(apart.left, first.left.filter((_, i)=>
                    wanted.includes(STARTS[i])));
            }
            finally
            {
                messages.stop();
                await store.close();
                run.close();
            }
        });
    }
}
