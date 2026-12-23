/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of regions formed first by a translator (`first-batch.js`, `first-asked.js`): they
 * run as those formed on the engine's thread do; two translators asked for places in one
 * region make one of it; and what a translator reads may be written while it reads.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { machine, observe, piece, random, translateUntil, untilTranslatorsLoaded }
    from '../testing/seeded-pieces.js';
import { moduleDigest } from './cache.js';
import { PATIENCE_MS, createClaims, ticketOf } from './claims.js';
import { formBatch } from './first-batch.js';
import { relinkBatch, relinkPages } from './emit-built.js';
import { createLiveBytes } from './live-bytes.js';
import { ownLayout, pageFlagsAt, pagesFor, tablesSize } from './layout.js';
import { PageFlag } from './pages.js';
import { formRegion } from '../region.js';

/** @returns {Promise<any>} */
const runOf = ()=>createMemory({ memory: { hot: 64 << 20 } });

for (const seed of [21, 22, 23, 24])
{
    test(`regions translators form run as those formed here (seed ${seed})`, async()=>{
        const here = await observe(seed, {});
        for (const translators of [1, 3])
        {
            const apart = await observe(seed, { worker: true, translators, run: await runOf() },
                undefined, { shared: true });
            assert.deepEqual(apart.runs, here.runs, `${translators} translators`);
            assert.ok(apart.firstsApart > 0, 'none was formed by a translator');
        }
    });
}

test('a loop met while the region it is in is with a translator is not made twice', async()=>{
    let once = 0;
    for (let round = 0; round < 6; round++)
    {
        const m = machine({ worker: true, translators: 2, batchRegions: 1, maxBatchRegions: 1,
            holdMs: 0, run: await runOf() }, { shared: true });
        try
        {
            await untilTranslatorsLoaded(m, 2);
            const { code, loop } = piece(1, 100, 3);
            m.write(0x2000, code);
            // Both asked for at once: whichever is made first, the other's place answers for it.
            const order = round % 2 ? [0x2000 + loop, 0x2000] : [0x2000, 0x2000 + loop];
            const askedAt = performance.now();
            for (const at of order)
            {
                m.runtime.noteHot(at, 0, 64);
                await m.runtime.translatePending();
            }
            await translateUntil(m, ()=>order.every(at=>m.runtime.entryOf(at) >= 0));
            const { firstsApart, regions } = /** @type {any} */ (m.runtime.diagnostics());
            assert.ok(firstsApart >= 1);
            if (order[0] === 0x2000)
            {
                // The second translator waits for the first so long and no longer: where a
                // busy machine wakes that one later, the loop is made of its own too.
                const waited = performance.now() - askedAt;
                assert.ok(regions === 1 || waited > PATIENCE_MS,
                    `round ${round}: ${regions} regions in ${waited} ms`);
                once += regions === 1 ? 1 : 0;
            }
        }
        finally
        {
            await m.runtime.flush();
        }
    }
    assert.ok(once > 0, 'the loop is the first region\'s');
});

test('a page shut only while a translator looked leaves its code to be translated', async()=>{
    const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16 });
    const m = machine({ worker: true, translators: 1, run: await runOf() }, { shared: true });
    const flags = new Uint8Array(m.memory.buffer, pageFlagsAt(layout), 64);
    const asleep = new Int32Array(new SharedArrayBuffer(4));
    const gone = ()=>/** @type {any} */ (m.runtime.diagnostics()).firstsGone;
    try
    {
        await untilTranslatorsLoaded(m, 1);
        let page = 1;
        // Until one was looked at while shut: a busy machine's worker may wake too late.
        while (gone() === 0)
        {
            assert.ok(++page < 32, 'no translator saw its page shut');
            m.write(page * 4096, piece(1, 100, 3).code);
            m.runtime.noteHot(page * 4096, 0, 64);
            flags[page] |= PageFlag.INACCESSIBLE;
            const asked = m.runtime.translatePending();
            // This thread takes the answer in its next turn: the page is open again by then.
            Atomics.wait(asleep, 0, 0, 100 * page);
            flags[page] &= ~PageFlag.INACCESSIBLE;
            await asked;
            await translateUntil(m, ()=>gone() > 0 || m.runtime.entryOf(page * 4096) >= 0);
        }
        m.runtime.noteHot(page * 4096, 0, 64);
        await translateUntil(m, ()=>m.runtime.entryOf(page * 4096) >= 0);
    }
    finally
    {
        await m.runtime.flush();
    }
});

test('a claim is the first batch\'s until it is released, and no more', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(4 * 1024));
    const claims = createClaims(words);
    const [first, second, third] = [1022, 1023, 1024].map(ticketOf);
    const keys = Array.from({ length: 40 }, (_, i)=>(0x400000 + i * 64) * 16 + 8);
    for (const key of keys)
    {
        claims.claim(key, second);
        assert.deepEqual([first, second, third].map(ticket=>claims.taken(key, ticket)),
            [false, false, true]);
        // One sent later does not have it from one before; one sent before does.
        claims.claim(key, third);
        assert.ok(claims.taken(key, third));
        claims.claim(key, first);
        assert.ok(claims.taken(key, second));
        claims.release(key, second);
        assert.ok(claims.taken(key, second), 'another batch\'s claim stays');
        claims.release(key);
        assert.equal(claims.taken(key, third), false);
    }
    keys.forEach(key=>claims.claim(key, first));
    claims.clear();
    assert.ok(keys.every(key=>!claims.taken(key, second)));
});

test('what is written as a translator reads it costs a region, not an answer', ()=>{
    const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 12 });
    const pages = pagesFor(layout, tablesSize(layout));
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const bytes = new Uint8Array(memory.buffer);
    const draw = random(7);
    const next = (/** @type {number} */ most)=>Math.floor(draw() * most);
    const starts = Array.from({ length: 24 }, (_, i)=>{
        const at = 0x2000 + i * 0x40;
        bytes.set(piece(next(1e9), 1 + next(300), next(1e9)).code, layout.ramBase + at);
        return at;
    });
    /** Tables a reader is given, each written with anything between two regions. */
    const seen = new Uint8Array(new SharedArrayBuffer(1 << 17));
    const words = new Int32Array(seen.buffer, 1 << 16, 1 << 14);
    const flags = pageFlagsAt(layout);
    let formed = 0, changed = 0, unchanged = 0;
    for (let round = 0; round < 40; round++)
    {
        const scribble = ()=>{
            for (let i = 0; i < 64; i++)
            {
                seen[next(1 << 16)] = next(256);
                words[next(words.length)] = next(2 ** 32) | 0;
            }
            // Now and then, in the code itself; of each fourth batch never.
            if (round % 4 !== 0 && next(4) === 0)
            {
                bytes[layout.ramBase + 0x2000 + next(24 * 0x40)] = next(256);
            }
            bytes[flags + 2] = next(8) === 0 ? 32 : 0;
        };
        words.fill(0);
        const ram = relinkPages(memory.buffer, layout, []);
        const { firsts, jobs, pages: read, over } = formBatch({
            jobs: starts.map(entry=>({ entry, entryTop: 0 })),
            ram,
            form: { maxBlocks: 128 },
            around: { buffer: seen.buffer, held: null, seen: { at: 0, mask: (1 << 16) - 1 },
                stacks: { pages: [3] }, stubs: [], most: 64, fresh: {},
                claimed: { buffer: seen.buffer, at: words.byteOffset, length: words.length,
                    ticket: ticketOf(round), before: [] } },
        }, scribble);
        assert.ok(firsts.length >= starts.length && firsts.length <= 64);
        formed += jobs.length;
        // Emitted over what they were formed over, all are, whatever was written since, and as
        // when read anew where nothing was.
        const again = relinkBatch({ jobs, ram: { ...ram, pages: read }, form: { maxBlocks: 128 } },
            layout, { simd: true, tailCalls: true }, {}, undefined, over);
        assert.ok(again.results.every(one=>one.ok || one.message !== 'changed'));
        // What a later writing changed is not emitted, and all the rest is.
        const { results, module } = relinkBatch({ jobs, ram: { ...ram, pages: read },
            form: { maxBlocks: 128 } }, layout, { simd: true, tailCalls: true });
        if (results.every(one=>one.ok))
        {
            assert.equal(moduleDigest(again.module), moduleDigest(module));
            unchanged++;
        }
        jobs.forEach((job, i)=>{
            const now = formRegion(createLiveBytes(ram, null).read, job.entry, { maxBlocks: 128,
                stops: job.stops, translatable: address=>
                    /** @type {number[]} */ (job.formable).includes(address >>> 12) });
            const result = results[i];
            assert.equal(result.ok || result.message !== 'changed', now.hash === job.hash,
                `round ${round}, the region at ${job.entry.toString(16)}`);
            changed += now.hash === job.hash ? 0 : 1;
        });
    }
    assert.ok(formed > 400 && changed > 20 && changed < formed / 2 + formed / 3,
        `${formed} regions formed, ${changed} written since`);
    assert.ok(unchanged >= 10, `${unchanged} batches with nothing written since`);
});
