/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of an image scanned by a translator behind its batches (`image-scans.js`,
 * `scan-job.js`): the map it keeps is the one made here, whatever lay in the pages it was
 * lent and however the file's blocks come; it is made once its code runs hot on any executor,
 * once a process; and the code beside it is translated the same.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { cacheSpace } from '../../../core/src/layers/cache/module.js';
import { createCacheTranslationStore }
    from '../../../core/src/layers/cpu/internal/translation-store.js';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { finish, readerOf } from '../testing/images.js';
import { machine, piece, translateUntil, untilTranslatorsLoaded }
    from '../testing/seeded-pieces.js';
import { codeMapSteps } from './code-map-made.js';
import { SCAN_HOT, SCAN_TAKEN, codeMapKey } from './code-maps.js';
import * as recordFrames from './record-frame.js';
import { openTranslationWorker } from './translator.js';
import { translatorWorkerUrl } from './translators.js';

const BLOCK = 0x4000;
const STARTS = Array.from({ length: 24 }, (_, i)=>0x2000 + 0x1000 * i);
const FILE = new Uint8Array(readFileSync(new URL('../../bench/bin/bench-x64.exe',
    import.meta.url)));
const MAP = /** @type {Uint8Array} */ (finish(codeMapSteps(readerOf(FILE))));

/** A process of one image, its file in the run's cache, with a translator of its own or with
 * those a pool lends it. @param {{ lent?: boolean, runOf?: (memory: any) => any }} [given]
 *     `runOf`: what the translator is given for the run's memory */
async function process({ lent = false, runOf = memory=>memory } = {}){
    const memory = await createMemory({ memory: { hot: 64 << 20 } });
    const cache = await openRunCache({ budget: 32 << 20 });
    const place = { space: 'files', prefix: 'game/', firstBlock: 3, blockSize: BLOCK,
        size: FILE.length };
    const files = cacheSpace(cache.reader, 'files');
    const block = (/** @type {number} */ n)=>files.put(`game/${3 + n}`,
        FILE.subarray(n * BLOCK, (n + 1) * BLOCK));
    for (let n = 0; n * BLOCK < FILE.length; n++)
    {
        assert.ok(block(n));
    }
    const maps = cacheSpace(cache.reader, 'code-maps', { disk: 'kept' });
    const m = machine({ store: createCacheTranslationStore(cache, 'game', recordFrames),
        worker: true, translators: lent ? 0 : 1, batchRegions: 4, maxBatchRegions: 4,
        relinkAfter: 0, functionStarts: true, run: runOf(memory) }, { now: ()=>performance.now() });
    await untilTranslatorsLoaded(m, lent ? 0 : 1);
    /** @type {string[]} */
    const brought = [];
    const words = new Int32Array(new SharedArrayBuffer(4));
    const image = { from: 0, end: 0x100000, words, at: 0, changed: new Int32Array(8),
        live: ()=>true, place, maps,
        shared: cache.join().shared,
        bring: async(/** @type {string} */ key)=>{
            brought.push(key);
            return block(Number(key.slice(5)) - 3);
        } };
    const scans = ()=>/** @type {any} */ (m.runtime.diagnostics()).imageScans;
    return { memory, m, files, maps, place, words, image, brought, scans,
        /** Runs the pieces at `starts` hot until each is translated. @param {number[]} starts */
        async run(starts){
            starts.forEach(at=>m.write(at, piece(at, 50, 3).code));
            starts.forEach(at=>m.runtime.noteHot(at, 0, 2));
            await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
        },
        map: ()=>maps.with(codeMapKey(place), body=>body.slice()),
        async close(){
            await m.runtime.flush();
            m.runtime.releaseModules?.();
            await cache.close();
        } };
}

/** @param {() => boolean} done */
const until = async done=>{
    while (!done())
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
};

test('an image whose code runs hot is scanned by the translator, in pages it gives back', async()=>{
    const p = await process();
    try
    {
        // Pages come to it as others left them.
        const dirty = /** @type {{ page: number }} */ (p.memory.pages.takeRun(64));
        new Uint8Array(p.memory.memory.buffer, dirty.page * 65536, 64 * 65536).fill(0xa5);
        for (let k = 0; k < 64; k++)
        {
            p.memory.pages.give(dirty.page + k);
        }
        p.files.drop('game/4');
        p.files.drop('game/7');
        p.m.runtime.imageMapped?.(p.image);
        await p.run(STARTS.slice(0, 8));
        assert.equal(Atomics.load(p.words, 0), 0, 'a few regions do not make it hot');
        const free = p.memory.pages.free();
        await p.run(STARTS);
        assert.ok(Atomics.load(p.words, 0) & SCAN_HOT);
        await until(()=>p.scans().made === 1 && !p.scans().underWay);
        assert.deepEqual(p.map(), MAP);
        assert.deepEqual(p.brought, ['game/4', 'game/7']);
        assert.ok(p.scans().lentMost > 0);
        // What the code beside it took is the only difference.
        assert.ok(free - p.memory.pages.free() < p.scans().lentMost / 65536);
        for (const at of STARTS)
        {
            p.m.setReg(3, 0);
            p.m.runtime.run(p.m.runtime.entryOf(at), 1e6);
            assert.equal(p.m.reg(0), at + 150, 'code translated beside the scan runs right');
        }
    }
    finally
    {
        await p.close();
    }
});

test('an image hot on another executor is scanned, and one whose map there is is not', async()=>{
    const p = await process();
    try
    {
        p.m.runtime.imageMapped?.(p.image);
        Atomics.or(p.words, 0, SCAN_HOT);
        await p.run(STARTS.slice(0, 4));
        await until(()=>p.scans().made === 1);
        // The same file mapped again, its word a new one.
        const words = new Int32Array(new SharedArrayBuffer(4));
        words[0] = SCAN_HOT;
        p.m.runtime.imageMapped?.({ ...p.image, words });
        assert.equal(words[0], SCAN_HOT | SCAN_TAKEN, 'known as it is mapped');
        await p.run(STARTS.slice(4, 12));
        assert.equal(p.scans().made, 1);
        assert.equal(p.scans().underWay, false);
    }
    finally
    {
        await p.close();
    }
});

test('a scan whose block does not come leaves the image as it was, to be tried again',
    async()=>{
        const p = await process();
        try
        {
            p.files.drop('game/5');
            p.m.runtime.imageMapped?.({ ...p.image, bring: async()=>false });
            Atomics.or(p.words, 0, SCAN_HOT);
            await p.run(STARTS.slice(0, 4));
            await until(()=>p.scans().failed === 1 && !p.scans().underWay);
            assert.match(p.scans().why, /game\/5 did not come/);
            assert.equal(p.map(), undefined);
            assert.equal(Atomics.load(p.words, 0), SCAN_HOT, 'to be tried again');
            await p.run(STARTS);
        }
        finally
        {
            await p.close();
        }
    });

test('a run with no pages to spare has no scan, and its code is translated all the same',
    async()=>{
        const p = await process();
        try
        {
            const { pages } = p.memory;
            for (let run = pages.takeRun(16); run !== null; run = pages.takeRun(16))
            {
                // Until what is left is too little to lend.
            }
            p.m.runtime.imageMapped?.(p.image);
            Atomics.or(p.words, 0, SCAN_HOT);
            await p.run(STARTS);
            await until(()=>p.scans().failed === 1 && !p.scans().underWay);
            assert.match(p.scans().why, /bytes to spare/);
            assert.equal(p.map(), undefined);
        }
        finally
        {
            await p.close();
        }
    });

test('a translator called back in the middle of a scan ends it first, and gives its pages back',
    async()=>{
        const p = await process({ lent: true });
        const adapter = await openTranslationWorker(String(translatorWorkerUrl()));
        assert.ok(adapter);
        let ended = false;
        const lent = { ...adapter, terminate: ()=>{
            ended = true;
            return adapter.terminate();
        } };
        try
        {
            p.m.runtime.attachTranslator?.(lent);
            await untilTranslatorsLoaded(p.m, 1);
            /** @type {(came: boolean) => void} */
            let come = ()=>{};
            p.files.drop('game/5');
            p.m.runtime.imageMapped?.({ ...p.image,
                bring: ()=>new Promise(resolve=>{
                    come = resolve;
                }) });
            await p.run(STARTS.slice(0, 4));
            Atomics.or(p.words, 0, SCAN_HOT);
            const free = p.memory.pages.free();
            await p.run(STARTS.slice(4, 8));
            await until(()=>p.scans().underWay && p.scans().lentMost > 0);
            p.m.runtime.detachTranslator?.(lent);
            assert.equal(ended, false, 'it may be writing still');
            await until(()=>ended && !p.scans().underWay);
            come(true);
            assert.match(p.scans().why, /called back/);
            assert.ok(free - p.memory.pages.free() < p.scans().lentMost / 65536);
            assert.equal(Atomics.load(p.words, 0), SCAN_HOT);
        }
        finally
        {
            await p.close();
        }
    });

/** A scan stopped where it asks for a block that does not come: its room lent, no turn run.
 * @param {Awaited<ReturnType<typeof process>>} p */
async function waiting(p){
    p.files.drop('game/5');
    p.m.runtime.imageMapped?.({ ...p.image, bring: ()=>new Promise(()=>{}) });
    Atomics.or(p.words, 0, SCAN_HOT);
    await p.run(STARTS.slice(0, 4));
    await until(()=>p.scans().underWay && p.scans().lentMost > 0);
}

test('what a scan holds for seconds is placed, no page of it only taken', async()=>{
    const p = await process();
    try
    {
        await waiting(p);
        const { unplaced } = /** @type {any} */ (p.memory.pages.figures());
        assert.equal(unplaced, 0, 'a frame whose home it is would wait for it, and be refused');
    }
    finally
    {
        await p.close();
    }
});

test('a scan is lent room in a memory another thread grew since this one looked', async()=>{
    let stale = 0;
    const p = await process({ runOf: memory=>{
        const shown = { ...memory, pages: memory.pages, memory: memory.memory };
        shown.give = (/** @type {number} */ at)=>memory.give(at);
        shown.place = (/** @type {number} */ bytes, /** @type {any} */ options)=>{
            const at = memory.place(bytes, options);
            // As a thread sees it whose buffer is from before: short until it is asked again.
            if (options?.wait === false)
            {
                const whole = memory.memory;
                let asked = 0;
                stale++;
                shown.memory = new Proxy(whole, { get: (_, key)=>(key === 'buffer'
                    ? asked++ < 2 ? new SharedArrayBuffer(65536) : whole.buffer
                    : (/** @type {number} */ pages)=>whole.grow(pages)) });
            }
            return at;
        };
        return shown;
    } });
    try
    {
        p.m.runtime.imageMapped?.(p.image);
        await p.run(STARTS);
        await until(()=>!p.scans().underWay && p.scans().made + p.scans().failed > 0);
        assert.ok(stale > 0);
        assert.deepEqual([p.scans().made, p.scans().why], [1, '']);
        assert.deepEqual(p.map(), MAP);
    }
    finally
    {
        await p.close();
    }
});

test('a scan whose room cannot be lent for an error ends, gives all back, and is no last one',
    async()=>{
        let broken = true;
        const p = await process({ runOf: memory=>({ ...memory, pages: memory.pages,
            memory: memory.memory, give: (/** @type {number} */ at)=>memory.give(at),
            place(/** @type {number} */ bytes, /** @type {any} */ options){
                if (broken && options?.wait === false)
                {
                    throw new RangeError('memory: 1 bytes asked of a memory of 0');
                }
                return memory.place(bytes, options);
            } }) });
        try
        {
            p.m.runtime.imageMapped?.(p.image);
            Atomics.or(p.words, 0, SCAN_HOT);
            await p.run(STARTS.slice(0, 4));
            await until(()=>p.scans().failed === 1 && !p.scans().underWay);
            assert.match(p.scans().why, /asked of a memory/);
            broken = false;
            // Another image is scanned as ever.
            const words = new Int32Array(new SharedArrayBuffer(4));
            words[0] = SCAN_HOT;
            p.m.runtime.imageMapped?.({ ...p.image, words, from: 0x100000, end: 0x200000 });
            await p.run(STARTS.slice(4, 8));
            await until(()=>p.scans().made === 1);
        }
        finally
        {
            await p.close();
        }
    });

test('what a scan was lent comes back where its translator is lost, in no turn or in one',
    async()=>{
        const p = await process({ lent: true });
        const adapter = await openTranslationWorker(String(translatorWorkerUrl()));
        assert.ok(adapter);
        /** @type {(why: string) => void} */
        let lose = ()=>{};
        /** @type {Int32Array | undefined} */
        let guard;
        const lent = { ...adapter, onLost: (/** @type {(why: string) => void} */ handler)=>{
            lose = handler;
        }, post: (/** @type {any} */ message, /** @type {any} */ transfer)=>{
            guard ??= message.guard;
            adapter.post(message, transfer);
        } };
        try
        {
            p.m.runtime.attachTranslator?.(lent);
            await untilTranslatorsLoaded(p.m, 1);
            await p.run(STARTS.slice(4, 8));
            await waiting(p);
            const lentPages = p.scans().lentMost / 65536;
            // As one in a turn: nothing of its is another's until it is out of it.
            const word = /** @type {Int32Array} */ (guard);
            await until(()=>Atomics.load(word, 0) === 0);
            Atomics.store(word, 0, 1);
            const free = p.memory.pages.free();
            lose('the worker exited');
            await new Promise(resolve=>setTimeout(resolve, 60));
            // The translator's own workspace alone, half a megabyte, is back.
            assert.ok(p.memory.pages.free() - free < lentPages, 'held still');
            assert.equal(p.scans().underWay, false);
            assert.equal(Atomics.load(p.words, 0), SCAN_HOT, 'to be tried by another');
            Atomics.store(word, 0, 0);
            await until(()=>p.memory.pages.free() - free >= lentPages);
            assert.equal(p.scans().keptBytes, 0);
        }
        finally
        {
            await p.close();
        }
    });

test('a process that ends in the middle of a scan leaves none of its pages taken, its thread alive',
    async t=>{
        // As it waits for a block, and at a moment of its work, whatever that is.
        for (const working of [false, true])
        {
            const p = await process();
            try
            {
                const { pages } = p.memory;
                if (working)
                {
                    p.m.runtime.imageMapped?.(p.image);
                    Atomics.or(p.words, 0, SCAN_HOT);
                    await p.run(STARTS.slice(0, 4));
                    await until(()=>p.scans().lentMost > 0);
                }
                else
                {
                    await waiting(p);
                }
                const { underWay, lentMost } = p.scans();
                assert.ok(underWay && lentMost > 0, 'it ends in a scan');
                const before = pages.free();
                await p.m.runtime.flush();
                p.m.runtime.releaseModules?.();
                await until(()=>pages.free() - before >= lentMost / 65536);
                t.diagnostic(`${working ? 'at work' : 'waiting'}: ${before} pages free before its`
                    + ` end, ${pages.free()} after, ${lentMost / 65536} lent`);
                assert.equal(/** @type {any} */ (pages.figures()).unplaced, 0);
            }
            finally
            {
                await p.close();
            }
        }
    });
