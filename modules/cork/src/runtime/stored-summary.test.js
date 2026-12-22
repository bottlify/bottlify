/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region's summary is kept once, in its record in the store: what a runtime does with
 * it read from there is what one keeping it on the heap does.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { createCacheTranslationStore } from '../../../core/src/layers/cpu/internal/translation-store.js';
import { machine, piece, random, translateUntil } from '../testing/seeded-pieces.js';
import { unpackRegion } from './cache.js';
import * as recordFrames from './record-frame.js';

const starts = Array.from({ length: 12 }, (_, i)=>0x2000 + 0x800 * i);

/** How a store answers a read in place: not, so the runtime keeps the summaries; at once,
 * as a process's; or later, as an executor's whose record is on the disk.
 * @typedef {'never' | 'now' | 'later'} Reads */

/**
 * A seeded program relinked over a store: the summaries its regions held before, and what
 * the store then says of each region.
 *
 * @param {number} seed @param {Reads} reads
 * @param {(store: any, keys: string[]) => void} [between]  before the relink
 */
async function relinked(seed, reads, between){
    const run = await openRunCache({ budget: 16 << 20 });
    const whole = createCacheTranslationStore(run, 'summaries', recordFrames);
    /** @type {Set<string>} */
    const put = new Set();
    const store = { ...whole,
        readCurrent: reads === 'never' ? undefined : reads === 'now' ? whole.readCurrent
            : async(/** @type {string} */ key, /** @type {any} */ read)=>{
                const answer = whole.readCurrent?.(key, read);
                await new Promise(resolve=>setTimeout(resolve, 1));
                return answer;
            },
        /** @param {string} key @param {Uint8Array} bytes @param {any} options */
        put(key, bytes, options){
            put.add(key);
            return whole.put(key, bytes, options);
        } };
    const keys = ()=>[...put].filter(key=>unpackRegion(/** @type {Uint8Array} */ (
        whole.getNow?.(key) ?? new Uint8Array()))?.shape !== undefined).sort();
    const m = machine({ store, bundleId: 'test', batchRegions: 2, maxBatchRegions: 2,
        relinkAfter: 6, relinkQuiet: 1 << 13 });
    const next = random(seed);
    for (const at of starts)
    {
        m.write(at, piece(Math.floor(next() * 9), 20 + Math.floor(next() * 40), 3).code);
        m.runtime.noteHot(at, 0, 2);
    }
    await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
    const texts = starts.map(at=>/** @type {any} */ (m.runtime)
        .recordOf(m.runtime.entryOf(at)).summary);
    assert.equal(m.runtime.diagnostics().relinked, 0);
    between?.(whole, keys());
    await translateUntil(m, ()=>{
        for (const at of starts)
        {
            m.runtime.run(m.runtime.entryOf(at), 100_000);
        }
        return (m.runtime.diagnostics().relinked ?? 0) >= starts.length;
    });
    await new Promise(resolve=>setTimeout(resolve, 5));
    await m.runtime.flush();
    const said = keys().map(key=>{
        const region = unpackRegion(/** @type {Uint8Array} */ (whole.getNow?.(key)));
        assert.match(String(region?.options), /^[0-9a-f]{16}$/, 'what it was emitted under');
        return { key, linked: region?.linked, labels: region?.labels, shape: region?.shape };
    });
    await whole.close();
    run.close();
    return { texts, said };
}

test('a relink stores the summary it read from the region\'s record, as one kept beside it',
    async()=>{
        for (const seed of [3, 17, 40])
        {
            const kept = await relinked(seed, 'never');
            assert.ok(kept.texts.every(words=>words instanceof Uint32Array));
            assert.equal(kept.said.length, starts.length);
            assert.ok(kept.said.every(one=>one.linked && one.shape?.summary));
            for (const reads of /** @type {Reads[]} */ (['now', 'later']))
            {
                const read = await relinked(seed, reads);
                assert.ok(read.texts.every(text=>text === undefined), 'none on the heap');
                assert.deepEqual(read.said, kept.said);
            }
        }
    });

test('a region whose record is gone, or is of other bytes, is stored again with no summary',
    async()=>{
        const { said } = await relinked(3, 'now', (store, [gone, other, ...rest])=>{
            store.forget(gone);
            store.put(other, store.getNow(rest[0]));
        });
        assert.deepEqual(said.map(one=>[one.linked, one.shape?.summary !== undefined]),
            starts.map((_, i)=>[true, i > 1]));
    });
