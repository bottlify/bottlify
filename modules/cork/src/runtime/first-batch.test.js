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
import { hexOf } from '../hash.js';
import { moduleDigest } from './cache.js';
import { PATIENCE_MS, createClaims, ticketOf } from './claims.js';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { eachKey } from './first-batch.js';
import { formBatch } from './first-forming.js';
import { ANY_TOP, keyOf } from './entries.js';
import { summaryOf } from './summary.js';
import { relinkBatch } from './emit-built.js';
import { relinkPages } from './emit-jobs.js';
import { createLiveBytes } from './live-bytes.js';
import { ownLayout, pageFlagsAt, pagesFor, tablesSize } from './layout.js';
import { PageRuns } from './page-runs.js';
import { PageFlag } from './pages.js';
import { formRegion } from '../region.js';
import { resultOf, resultsOf } from '../testing/batch-results.fixture.js';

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

/**
 * Loops that call through tables of their own: callees of a few instructions, some of more
 * blocks than one formed in may have, one loop with none but those.
 *
 * @param {number} seed
 */
function callingLoops(seed){
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const le = (/** @type {number} */ v)=>[v & 0xff, v >>> 8 & 0xff, v >>> 16 & 0xff, v >>> 24 & 0xff];
    /** @type {[number, number[]][]} */
    const writes = [];
    const callees = Array.from({ length: 24 }, (_, i)=>{
        const at = 0x20000 + i * 0x400;
        const large = i % 4 === 3;
        // add edx, n; then, where it is large, test edx, edx; jz +1; inc edx, many times; ret
        writes.push([at, [0x81, 0xc2, ...le(pick(1000)),
            ...large ? Array.from({ length: 90 }, ()=>[0x85, 0xd2, 0x74, 0x01, 0x42]).flat() : [],
            0xc3]]);
        return { at, large };
    });
    const starts = [0, 1, 2, 3].map(k=>{
        const start = 0x2000 + k * 0x1000;
        const table = 0x80000 + k * 0x100;
        const some = k === 0 ? callees.filter(({ large })=>large)
            : Array.from({ length: 1 + pick(6) }, ()=>callees[pick(24)]);
        const slots = Array.from({ length: 16 }, ()=>some[pick(some.length)].at);
        writes.push([table, slots.flatMap(le)]);
        // mov ecx, 800; L: mov eax, ecx; and eax, 15; mov eax, [table + eax*4]; call eax;
        // dec ecx; jnz L; hlt
        const turn = [0x89, 0xc8, 0x83, 0xe0, 0x0f, 0x8b, 0x04, 0x85, ...le(table), 0xff, 0xd0,
            0x49, 0x75];
        writes.push([start, [0xb9, ...le(800), ...turn, -(turn.length + 1) & 0xff, 0xf4]]);
        return start;
    });
    return { writes, starts, callees: callees.map(({ at })=>at) };
}

for (const seed of [31, 32, 33])
{
    test(`regions translators form again for their calls are those formed here (seed ${seed})`,
        async()=>{
            const { writes, starts, callees } = callingLoops(seed);
            const run = async(/** @type {object} */ config, /** @type {boolean} */ shared)=>{
                const m = machine({ callTargets: true, predictAfter: 32, reformWait: 0,
                    ...config }, { shared });
                const figures = ()=>/** @type {any} */ (m.runtime.diagnostics());
                try
                {
                    await untilTranslatorsLoaded(m, shared ? 1 : 0);
                    writes.forEach(([at, code])=>m.write(at, code));
                    for (const at of [...callees, ...starts])
                    {
                        m.runtime.noteHot(at, 0, 64);
                    }
                    await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
                    /** @type {number[]} */
                    const sums = [];
                    // Until nothing more is formed again: every call due, and its callees in,
                    // refused for good or its samples taken out.
                    for (let turns = 0, still = 0, last = ''; still < 60; turns++)
                    {
                        assert.ok(turns < 4000, `never settled: ${last}`);
                        for (const at of starts)
                        {
                            m.setReg(2, 0);
                            m.setReg(4, 0xf0000);
                            assert.equal(m.runtime.run(m.runtime.entryOf(at), 1e7).kind, 'halt');
                            sums.push(m.reg(2));
                        }
                        await m.runtime.translatePending();
                        await new Promise(resolve=>setTimeout(resolve, 1));
                        const { reforms, prediction } = figures();
                        const now = `${reforms} ${prediction.notFormed} ${prediction.quiet}`;
                        still = now === last ? still + 1 : 0;
                        last = now;
                    }
                    assert.ok(sums.every((sum, i)=>sum === sums[i % starts.length]));
                    // Where each loop came to: its region, and the callees its call has. How
                    // often it was formed on the way is the samples' to say.
                    const ends = starts.map(at=>{
                        const { hash, targets, blocks } = /** @type {any} */ (m.runtime)
                            .recordOf(m.runtime.entryOf(at));
                        return { hash, targets, blocks };
                    });
                    return { figures: figures(), ends, sums: sums.slice(0, starts.length) };
                }
                finally
                {
                    await m.runtime.flush();
                }
            };
            const here = await run({}, false);
            const apart = await run({ worker: true, translators: 1, run: await runOf() }, true);
            assert.deepEqual([apart.ends, apart.sums], [here.ends, here.sums]);
            assert.ok(here.ends.some(({ targets })=>targets?.[0]?.[1].length > 1), 'callees in');
            assert.ok(here.figures.prediction.quiet > 0, 'and a call with none');
            const { reforms, reformsApart } = apart.figures;
            assert.ok(reforms >= 3);
            assert.equal(reformsApart, reforms, 'every one by the translator');
        });
}

for (const seed of [41, 42, 43])
{
    test(`regions translators form again with copies are those formed here (seed ${seed})`,
        async()=>{
            const next = random(seed);
            const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
            // mov ecx, n; L: call F; dec ecx; jnz L; hlt; F: some of add, xor, inc of edx; ret -
            // F a block of the loop, with no entry until translated code keeps leaving for it.
            const loops = Array.from({ length: 5 }, (_, k)=>({ at: 0x2000 + k * 0x1000,
                code: [0xb9, 50 + pick(200), 0, 0, 0, 0xe8, 0x04, 0, 0, 0, 0x49, 0x75, 0xf8, 0xf4,
                    ...Array.from({ length: 1 + pick(5) }, ()=>[[0x83, 0xc2, pick(128)],
                        [0x83, 0xf2, pick(128)], [0x42]][pick(3)]).flat(), 0xc3] }));
            const inner = loops.map(({ at })=>at + 14);
            const run = async(/** @type {Record<string, unknown>} */ config, /** @type {boolean} */ shared)=>{
                const m = machine({ missThreshold: 64, ...config }, { shared });
                try
                {
                    await untilTranslatorsLoaded(m, shared ? 1 : 0);
                    for (const { at, code } of loops)
                    {
                        m.write(at, code);
                        m.runtime.noteHot(at, 0, 64);
                    }
                    await translateUntil(m, ()=>loops.every(({ at })=>m.runtime.entryOf(at) >= 0));
                    assert.ok(inner.every(at=>m.runtime.entryOf(at) < 0), 'none enters a loop');
                    inner.forEach(at=>Array.from({ length: 64 }, ()=>m.runtime.missAt?.(at)));
                    await translateUntil(m, ()=>inner.every(at=>m.runtime.entryOf(at) >= 0));
                    const ends = [...loops.map(({ at })=>at), ...inner].map(at=>{
                        m.setReg(2, 0);
                        m.setReg(4, 0xf0000);
                        m.write(0xf0000, [0x0d, at >>> 8 & 0xf0, 0, 0]);
                        const { kind } = m.runtime.run(m.runtime.entryOf(at), 1e6);
                        const { hash, blocks } = /** @type {any} */ (m.runtime)
                            .recordOf(m.runtime.entryOf(at));
                        return { at, kind, edx: m.reg(2), hash, blocks };
                    });
                    const { copied, reforms, reformsApart } = /** @type {any} */ (
                        m.runtime.diagnostics());
                    return { ends, copied, reforms, reformsApart };
                }
                finally
                {
                    await m.runtime.flush();
                }
            };
            const here = await run({}, false);
            const apart = await run({ worker: true, translators: 1, run: await runOf() }, true);
            assert.deepEqual(apart.ends, here.ends);
            assert.deepEqual([here.copied, here.reformsApart, here.reforms], [5, 0, 0]);
            assert.deepEqual([apart.copied, apart.reformsApart, apart.reforms], [5, 5, 0]);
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
                stacks: { runs: [3, 4] }, stubs: [], most: 64, fresh: {},
                claimed: { buffer: seen.buffer, at: words.byteOffset, length: words.length,
                    ticket: ticketOf(round), before: [] } },
        }, scribble);
        assert.ok(firsts.length >= starts.length && firsts.length <= 64);
        formed += jobs.length;
        // Emitted over what they were formed over, all are, whatever was written since, and as
        // when read anew where nothing was.
        const again = relinkBatch({ jobs, ram: { ...ram, pages: read }, form: { maxBlocks: 128 } },
            layout, { simd: true, tailCalls: true }, {}, undefined, over);
        assert.ok(resultsOf(again).every(one=>one.ok || one.message !== 'changed'));
        // What a later writing changed is not emitted, and all the rest is.
        const anew = relinkBatch({ jobs, ram: { ...ram, pages: read },
            form: { maxBlocks: 128 } }, layout, { simd: true, tailCalls: true });
        if (resultsOf(anew).every(one=>one.ok))
        {
            assert.equal(moduleDigest(again.module), moduleDigest(anew.module));
            unchanged++;
        }
        jobs.forEach((job, i)=>{
            const now = formRegion(createLiveBytes(ram, null).read, job.entry, { maxBlocks: 128,
                stops: job.stops, translatable: address=>
                    /** @type {number[]} */ (job.formable).includes(address >>> 12) });
            const result = resultOf(anew.rows, i);
            assert.equal(result.ok || result.message !== 'changed', now.hash === job.hash,
                `round ${round}, the region at ${job.entry.toString(16)}`);
            changed += now.hash === job.hash ? 0 : 1;
        });
    }
    assert.ok(formed > 400 && changed > 20 && changed < formed / 2 + formed / 3,
        `${formed} regions formed, ${changed} written since`);
    assert.ok(unchanged >= 10, `${unchanged} batches with nothing written since`);
});

test('the keys a region has entries at are its blocks\', at its own top with x87 in it', async()=>{
    const code = piece(3, 40, 7).code;
    const region = formRegion(at=>code[at - 0x2000] ?? 0xf4, 0x2000, {});
    const summary = summaryOf(region, 5);
    const keysOf = (/** @type {boolean} */ x87)=>{
        /** @type {number[]} */
        const keys = [];
        eachKey({ summary, entryTop: 5, x87 }, key=>keys.push(key));
        return keys;
    };
    assert.ok(region.entries.length > 1);
    assert.deepEqual(keysOf(true), region.entries.map(start=>keyOf(start, 5)));
    assert.deepEqual(keysOf(false), region.entries.map(start=>keyOf(start, ANY_TOP)));
    const first = { summary, entryTop: 5, x87: false };
    let sum = 0;
    const each = (/** @type {number} */ key)=>{ sum += key % 16; };
    const made = await bytesPerCall(()=>eachKey(first, each));
    assert.ok(made < 8 && sum > 0, `${made} bytes a region`);
});

test('a process of one executor, its stacks told as runs, forms what bits of them have formed',
    ()=>{
        const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 12 });
        const pages = pagesFor(layout, tablesSize(layout));
        const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
        const bytes = new Uint8Array(memory.buffer);
        const next = random(11);
        const pick = (/** @type {number} */ most)=>Math.floor(next() * most);
        // Two calls each, into pages of stacks and others: call, call, inc eax, ret.
        const starts = Array.from({ length: 48 }, (_, i)=>0x10000 + i * 0x800);
        for (const at of starts)
        {
            const calls = [0, 5].flatMap(from=>[0xe8, ...new Uint8Array(Int32Array.of(
                starts[pick(starts.length)] - (at + from + 5)).buffer)]);
            bytes.set([...calls, 0x40, 0xc3], layout.ramBase + at);
        }
        let less = 0;
        for (let round = 0; round < 40; round++)
        {
            const bits = new Int32Array(new SharedArrayBuffer(2 ** 20 / 8));
            const stacks = new PageRuns();
            for (let count = pick(6); count > 0; count--)
            {
                const first = 0x10 + pick(24);
                const last = first + pick(5);
                stacks.add(first, last);
                for (let page = first; page <= last; page++)
                {
                    bits[page >>> 5] |= 1 << (page & 31);
                }
            }
            const jobs = [0, 1, 2].map(()=>({ entry: starts[pick(starts.length)], entryTop: 0 }));
            const formedBy = (/** @type {import('./first-batch.js').Marks['stacks']} */ told)=>
                formBatch({ jobs, ram: relinkPages(memory.buffer, layout, []), form: {},
                    around: { buffer: bits.buffer, held: null, seen: null, claimed: null,
                        stacks: told, stubs: [], most: 64, fresh: {} } })
                    .firsts.map(first=>[first.entry, 'none' in first ? first.none
                        : hexOf(first.high, first.low)]);
            const formed = formedBy({ runs: stacks.bounds });
            assert.deepEqual(formed, formedBy({ at: 0 }), `round ${round}`);
            less += Number(formed.length < formedBy(null).length);
        }
        assert.ok(less > 5, `${less} rounds a stack kept a callee out of`);
    });

test('a batch that failed half way leaves nothing of itself in the next', ()=>{
    const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 12 });
    const pages = pagesFor(layout, tablesSize(layout));
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    // inc eax; ret, twice; the second on a page of stubs in the batch that fails.
    for (const at of [0x1000, 0x2000])
    {
        new Uint8Array(memory.buffer).set([0x40, 0xc3], layout.ramBase + at);
    }
    const claimed = new Int32Array(new SharedArrayBuffer(1 << 16));
    /** @param {number} round @param {number[]} entries @param {(index: number) => void} [progress] */
    const batch = (round, entries, progress = undefined)=>formBatch({
        jobs: entries.map(entry=>({ entry, entryTop: 0 })),
        ram: relinkPages(memory.buffer, layout, []), form: {},
        around: { buffer: claimed.buffer, held: null, seen: null, most: 64, fresh: {},
            stacks: progress === undefined ? null : { runs: [1, 2] },
            stubs: progress === undefined ? [] : [2],
            claimed: { buffer: claimed.buffer, at: 0, length: claimed.length,
                ticket: ticketOf(round), before: [] } } }, progress);
    // Copied: a batch's records are the next one's.
    const whole = structuredClone((({ firsts, jobs, pages: read, stops })=>
        ({ firsts, jobs, pages: read, stops }))(batch(0, [0x1000, 0x2000])));
    assert.deepEqual(whole.firsts.map(first=>'none' in first), [false, false]);
    claimed.fill(0);
    assert.throws(()=>batch(1, [0x2000, 0x1000], index=>{
        if (index === 1)
        {
            throw new Error('its thread is told to stop');
        }
    }), /told to stop/);
    claimed.fill(0);
    const next = batch(2, [0x1000, 0x2000]);
    assert.deepEqual(structuredClone([next.firsts, next.jobs, next.pages, next.stops]),
        [whole.firsts, whole.jobs, whole.pages, whole.stops]);
    assert.equal(next.over.formed?.alone.size, 0);
});

test('a region entered on a stack\'s page is in a batch what it is alone, and formed again', ()=>{
    const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 12 });
    const pages = pagesFor(layout, tablesSize(layout));
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const write = (/** @type {number} */ at, /** @type {number[]} */ code)=>
        new Uint8Array(memory.buffer).set(code, layout.ramBase + at);
    // Both call 0x2ff0, a leaf that goes on to the stack's page: inc eax; jmp 0x3010, and there
    // inc eax; ret. Code off the stacks brings in none on them.
    const OFF = 0x2f00, ON = 0x3100;
    write(OFF, [0xe8, 0xeb, 0, 0, 0, 0xf4]);
    write(ON, [0xe8, 0xeb, 0xfe, 0xff, 0xff, 0xf4]);
    write(0x2ff0, [0x40, 0xe9, 0x1a, 0, 0, 0]);
    write(0x3010, [0x40, 0xc3]);
    const ram = relinkPages(memory.buffer, layout, []);
    const form = { maxBlocks: 128 };
    const batch = (/** @type {number[]} */ entries)=>{
        const { jobs, pages: read } = formBatch({ ram, form,
            jobs: entries.map(entry=>({ entry, entryTop: 0 })),
            around: { buffer: memory.buffer, held: null, seen: null, stacks: { runs: [3, 4] },
                stubs: [], most: entries.length, fresh: {}, claimed: null } });
        const again = relinkBatch({ jobs, ram: { ...ram, pages: read }, form }, layout,
            { simd: true, tailCalls: true });
        return new Map(jobs.map(({ entry, hash }, k)=>[entry, { hash,
            formedAgain: resultOf(again.rows, k).ok }]));
    };
    const alone = new Map([...batch([OFF]), ...batch([ON])]);
    assert.ok([...alone.values()].every(({ formedAgain })=>formedAgain));
    assert.deepEqual(batch([OFF, ON]), alone, 'the one off the stacks first');
    assert.deepEqual(batch([ON, OFF]), new Map([...alone].reverse()), 'the one on them first');
});

/** What a batch with no other beside it makes of the places asked for in some code at 0x2000: what
 * is said of each, the entries of the regions emitted, and every start they have.
 * @param {number[]} code @param {number[]} asked @param {number} maxBlocks */
function madeOf(code, asked, maxBlocks){
    const layout = ownLayout({ ramSize: 1 << 20 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    new Uint8Array(memory.buffer).set(code, layout.ramBase + 0x2000);
    const { firsts, jobs } = formBatch({ jobs: asked.map(entry=>({ entry, entryTop: 0 })),
        ram: relinkPages(memory.buffer, layout, []), form: { maxBlocks },
        around: { buffer: memory.buffer, held: null, seen: null, stacks: null, stubs: [],
            claimed: null, most: 64, fresh: {} } });
    /** @type {Set<number>} */
    const starts = new Set();
    firsts.forEach(one=>'none' in one || eachKey(one, key=>starts.add(Math.floor(key / 16))));
    return { said: firsts.map(one=>('none' in one ? one.none : '')),
        entries: jobs.map(({ entry })=>entry), starts,
        covered: firsts.filter(one=>'none' in one && one.none === 'covered')
            .map(({ entry })=>entry) };
}

/** `test al, 1; jz past; inc eax`: two blocks, the next unit the third. */
const UNIT = [0xa8, 1, 0x74, 1, 0x40];
/** Units one after another, then `ret`. @param {number} count */
const units = count=>[...Array.from({ length: count }, ()=>UNIT).flat(), 0xc3];

test('a region whose every start another of its batch has is left to that one, whichever was asked'
    + ' for first', ()=>{
    const INSIDE = 0x2000 + 2 * UNIT.length;
    /** @param {number[]} asked @param {number} maxBlocks */
    const of = (asked, maxBlocks)=>{
        const { said, entries } = madeOf(units(8), asked, maxBlocks);
        return [said, entries];
    };
    assert.deepEqual(of([INSIDE, 0x2000], 128), [['covered', ''], [0x2000]]);
    assert.deepEqual(of([0x2000, INSIDE], 128), [['', 'covered'], [0x2000]]);
    // Cut short of its end, the larger has not all of it.
    assert.deepEqual(of([INSIDE, 0x2000], 5), [['', ''], [INSIDE, 0x2000]]);
});

test('one that has another whole is left to a third only with the starts it took over', ()=>{
    // The last units; from the third on, those with them; from the first, cut short of the last.
    const last = 0x2000 + 6 * UNIT.length, middle = 0x2000 + 3 * UNIT.length;
    const { said, entries, starts } = madeOf(units(8), [last, middle, 0x2000], 6);
    assert.deepEqual([said, entries], [['covered', '', ''], [middle, 0x2000]]);
    assert.ok([...madeOf(units(8), [last], 6).starts].every(start=>starts.has(start)));
});

test('an address said to be covered is a start of a region the batch emits', ()=>{
    let covered = 0;
    for (let seed = 1; seed <= 300; seed++)
    {
        const next = random(seed);
        const pick = (/** @type {number} */ below)=>Math.floor(next() * below);
        const count = 6 + pick(20);
        const code = units(count);
        // Some skip units ahead or go back: jz to another's start.
        for (let k = 0; k < count; k++)
        {
            const to = pick(3) === 0 ? pick(count) : k + 1;
            pick(2) === 0 && (code[UNIT.length * k + 3] = to * UNIT.length - k * UNIT.length - 4
                & 0xff);
        }
        const asked = [...new Set(Array.from({ length: 2 + pick(6) }, ()=>0x2000
            + UNIT.length * pick(count) + (pick(4) === 0 ? 4 : 0)))];
        const made = madeOf(code, asked, 2 + pick(12));
        for (const entry of made.covered)
        {
            assert.ok(made.starts.has(entry), `seed ${seed}: ${entry.toString(16)} of ${
                asked.map(at=>at.toString(16))} is in none`);
            covered++;
        }
    }
    assert.ok(covered > 200, `${covered} covered`);
});
