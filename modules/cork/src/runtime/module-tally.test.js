/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { cacheSpace } from '../../../core/src/layers/cache/module.js';
import { createCacheTranslationStore } from '../../../core/src/layers/cpu/internal/translation-store.js';
import { machine, piece, translateUntil } from '../testing/seeded-pieces.js';
import * as recordFrames from './record-frame.js';
import { createModuleTally } from './module-tally.js';

const none = { modules: 0, bytes: 0 };

test('a module is told by who read it before a relink replaced it', ()=>{
    /** @type {Set<string>} */
    const names = new Set();
    const space = { put: (/** @type {string} */ name)=>Boolean(names.add(name)),
        look: (/** @type {string} */ name)=>(names.has(name) ? /** @type {const} */ ('hot') : null) };
    let time = 100;
    const [writer, reader] = [0, 1].map(()=>createModuleTally(space, ()=>time));
    writer.put('a', 10);
    writer.put('b', 20);
    writer.put('b', 20);
    reader.read('b', 20);
    // Read again by its writer, and one no runtime of this run put.
    writer.read('b', 20);
    reader.read('older', 40);
    time = 350;
    writer.replaced('a');
    writer.replaced('b');
    writer.replaced('not mine');
    assert.deepEqual(writer.figures(), { put: { modules: 2, bytes: 30 }, read: none,
        readFromEarlierRun: none, replaced: { modules: 2, bytes: 30 },
        replacedUnread: { modules: 1, bytes: 10 }, replacedMs: 500, replacedLongestMs: 250 });
    assert.deepEqual(reader.figures(), { put: none, read: { modules: 1, bytes: 20 },
        readFromEarlierRun: { modules: 1, bytes: 40 }, replaced: none, replacedUnread: none,
        replacedMs: 0, replacedLongestMs: 0 });
});

test('a run counts its modules replaced by a relink, and a later run what it read', async()=>{
    const run = await openRunCache({ budget: 16 << 20 });
    const starts = [0x2000, 0x3000, 0x4000, 0x5000];
    /** @param {string} name  its run's marks @param {number} relinkAfter */
    const play = async(name, relinkAfter)=>{
        // A store of its own: compiled modules are kept for the runtimes of one.
        const store = createCacheTranslationStore(run, 'tally', recordFrames);
        const m = machine({ timings: true, store, bundleId: 'test', batchRegions: 1,
            maxBatchRegions: 1, relinkAfter, relinkQuiet: 0,
            kept: { space: cacheSpace(run.reader, name), prefix: `${name}/`, join: null } });
        const report = ()=>/** @type {any} */ (m.runtime.diagnostics());
        for (const [i, at] of starts.entries())
        {
            m.write(at, piece(i, 50, 3).code);
            m.runtime.noteHot(at, 0, 2);
            await translateUntil(m, ()=>m.runtime.entryOf(at) >= 0);
        }
        await translateUntil(m, ()=>{
            for (const at of starts)
            {
                m.runtime.run(m.runtime.entryOf(at), 1000);
            }
            return relinkAfter === 0 || report().relinked >= starts.length;
        });
        await m.runtime.flush();
        await store.close();
        return report().storedModules;
    };
    try
    {
        const first = await play('first', 4);
        assert.equal(first.put.modules, starts.length + 1, 'a module a batch and the relinked one');
        assert.deepEqual(first.replaced.modules, starts.length);
        assert.deepEqual(first.replacedUnread, first.replaced);
        assert.equal(first.read.modules + first.readFromEarlierRun.modules, 0);
        const second = await play('second', 0);
        assert.equal(second.put.modules, 0);
        assert.equal(second.readFromEarlierRun.modules, 1, 'the relinked one alone');
        assert.equal(second.readFromEarlierRun.bytes, first.put.bytes - first.replaced.bytes);
    }
    finally
    {
        run.close();
    }
});
