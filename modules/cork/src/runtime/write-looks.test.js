/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the look at the write marks (`takeWrites`), which passes over clean pages four at
 * a time: seeded runs beside the same look made page by page, and a look made while two other
 * threads store.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { random } from '../testing/sequences.js';
import { PAGE, ownLayout, pagesFor, tablesSize } from './layout.js';
import { PageFlag, createPageTable, pageOf } from './pages.js';
import { createCorkRuntime } from './cork-runtime.js';
import { sharedCodeBytes } from './shared-code.js';

/**
 * A runtime of one executor, or the first of two sharing their record of code and stacks.
 *
 * @param {boolean} shared @param {number} space
 */
function machine(shared, space){
    const layout = ownLayout({ ramSize: 4 << 20, ramBase: 0, hashSlots: 1 << 16,
        stateAt: 4 << 20, ...space > 2 ** 32 ? { bits: 64, space, codeBase: 0 } : {} });
    const tables = pagesFor(layout, tablesSize(layout));
    const size = tables + Math.ceil(sharedCodeBytes(2) / PAGE);
    const memory = new WebAssembly.Memory({ initial: size, maximum: size, shared: true });
    return { runtime: runtimeOver(memory, layout, shared ? { at: tables * PAGE, index: 0 } : null),
        pages: createPageTable(memory, layout), layout };
}

/**
 * @param {WebAssembly.Memory} memory @param {any} layout
 * @param {{ at: number, index: number } | null} sharedCode
 */
const runtimeOver = (memory, layout, sharedCode)=>createCorkRuntime(/** @type {any} */ ({ memory,
    layout, imports: { trap: ()=>0, rdtsc: ()=>0 }, config: sharedCode ? { sharedCode } : {} }));

/**
 * The look as it is without the words: every page of the range on its own.
 *
 * @param {ReturnType<typeof machine>} on @param {number} address @param {number} length
 */
function pageByPage(on, address, length){
    const out = [];
    const limit = (on.layout.space ?? 2 ** 32) / 4096;
    for (let page = pageOf(address); page <= pageOf(address + Math.max(length, 1) - 1); page++)
    {
        if (page >= limit || !on.runtime.storesTested?.(page) || on.pages.takeWritten(page))
        {
            out.push(page);
        }
    }
    return out;
}

test('a look at the write marks answers the pages a look at each one does, and leaves the same'
    + ' marks', ()=>{
    for (let seed = 1; seed <= 24; seed++)
    {
        const next = random(seed);
        /** @param {number} most */
        const below = most=>Math.floor(next() * most);
        const space = seed % 3 === 0 ? 2 ** 33 : 2 ** 32;
        const [one, other] = [machine(seed % 2 === 0, space), machine(seed % 2 === 0, space)];
        // Around the ends of the low 4 GiB and of the space, and in the middle.
        const bases = [0, 0x300, 0xfffe0, space / 4096 - 0x40].map(page=>page * 4096);
        /** @type {number[]} */
        const written = [];
        let found = 0;
        let clean = 0;
        for (let step = 0; step < 1500; step++)
        {
            const address = bases[below(4)] + below(0x40000);
            const length = [0, 1, 4096, below(0x3000), below(0x40000)][below(5)];
            const what = below(10);
            if (what < 4)
            {
                const few = length % 0x1800;
                [one, other].forEach(({ pages })=>pages.markWrittenRange(address, few));
            }
            else if (what === 4)
            {
                // A page closed, held for a reader, with code on it, away: not its marks.
                const flag = [PageFlag.CLOSED, PageFlag.INACCESSIBLE, PageFlag.HAS_CODE,
                    PageFlag.AWAY, PageFlag.VOLATILE, PageFlag.NO_EXECUTE,
                    // The debug write trace keeps a page both armed and written.
                    PageFlag.WATCH | PageFlag.WRITTEN][below(7)];
                const page = Math.min(pageOf(address), space / 4096 - 1);
                const set = below(2) === 0;
                [one, other].forEach(({ pages })=>(set ? pages.set(page, flag)
                    : pages.clear(page, flag)));
            }
            else if (what === 5 && step % 7 === 0)
            {
                [one, other].forEach(({ runtime })=>runtime.noteStack(address, 0x2000));
            }
            else
            {
                const count = /** @type {any} */ (one.runtime).takeWrites(pageOf(address),
                    pageOf(address + Math.max(length, 1) - 1), written);
                const wanted = pageByPage(other, address, length);
                assert.deepEqual(written.slice(0, count), wanted,
                    `seed ${seed}, step ${step}: 0x${address.toString(16)}+${length}`);
                found += count;
                clean += count === 0 && length > 0x4000 ? 1 : 0;
            }
        }
        for (const base of bases)
        {
            for (let page = base / 4096; page < Math.min(base / 4096 + 0x80, space / 4096); page++)
            {
                assert.equal(one.pages.get(page), other.pages.get(page), `page ${page}`);
            }
        }
        assert.ok(found > 500 && clean > 5,
            `seed ${seed}: ${found} found, ${clean} long clean looks`);
    }
});

test('a store another thread makes while a look passes is found by that look or the next',
    { timeout: 60_000 }, async t=>{
        const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16 });
        const size = pagesFor(layout, tablesSize(layout));
        const memory = new WebAssembly.Memory({ initial: size, maximum: size, shared: true });
        const runtime = runtimeOver(memory, layout, null);
        const FIRST = 0x101;
        const PAGES = 509;
        const STORES = 200_000;
        // Each thread's stores in their order, the page of each, and how many it has made.
        const logs = [0, 1].map(()=>new Int32Array(new SharedArrayBuffer(4 * (STORES + 1))));
        const threads = logs.map((log, seed)=>new Worker(`
            const { workerData } = require('node:worker_threads');
            import(workerData.pages).then(({ createPageTable })=>{
                const { memory, layout, log, first, count, stores } = workerData;
                const pages = createPageTable(memory, layout);
                let seed = workerData.seed + 1;
                for (let n = 1; n <= stores; n++)
                {
                    seed = Math.imul(seed, 1103515245) + 12345 | 0;
                    const page = first + (seed >>> 8) % count;
                    log[n] = page;
                    pages.markWrittenRange(page * 4096, 4);
                    Atomics.store(log, 0, n);
                }
            });
        `, { eval: true, workerData: { pages: new URL('./pages.js', import.meta.url).href,
            memory, layout, log, first: FIRST, count: PAGES, stores: STORES, seed } }));
        t.after(()=>Promise.all(threads.map(one=>one.terminate())));
        /** @type {number[]} */
        const written = [];
        const seen = [0, 0];
        // Each thread's next store may be marked by now and not said: what the looks found
        // since the one before it was, the look under way then among them.
        const since = [new Set(), new Set()];
        let before = new Set();
        let looks = 0;
        let missed = 0;
        while (seen.some(count=>count < STORES))
        {
            // What was made before the look began is in it, or was in the one before.
            const made = logs.map(log=>Atomics.load(log, 0));
            const count = /** @type {any} */ (runtime).takeWrites(FIRST, FIRST + PAGES - 1,
                written);
            const now = new Set(written.slice(0, count));
            logs.forEach((log, thread)=>{
                const next = seen[thread] + 1;
                for (let n = next; n <= made[thread]; n++)
                {
                    missed += now.has(log[n]) || (n === next ? since[thread] : before).has(log[n])
                        ? 0 : 1;
                }
                since[thread] = new Set([...made[thread] < next ? since[thread] : before, ...now]);
                seen[thread] = made[thread];
            });
            before = now;
            looks++;
            if (looks % 64 === 0)
            {
                await new Promise(resolve=>setImmediate(resolve));
            }
        }
        assert.equal(missed, 0, `of ${2 * STORES} stores, over ${looks} looks`);
        assert.ok(looks > 200, `${looks} looks`);
    });
