/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { storesOnCode } from './code-granules.js';
import { SharedSwitch, createSharedCode, sharedCodeBytes } from './shared-code.js';
import { fakeCompiler } from '../testing/fake-translator.fixture.js';
import { random } from '../testing/sequences.js';
import { PAGE, Tables, frameTableOf, inRun, nullFrameOf, ownLayout, pageFlagsAt, pagesFor,
    tablesSize } from './layout.js';
import { mapFrame } from '@bottlify/cellar';
import { createCodeWrites } from './code-writes.js';
import { createCorkRuntime } from './cork-runtime.js';
import { PageFlag, createPageTable, readableFrameOffset } from './pages.js';
import { unpackRegion } from './cache.js';
import { relinkBatch } from './emit-built.js';
import { keyOf } from './entries.js';

/** The most a test here makes. */
const EXECUTORS = 4;

/** A shared memory with room for the record at its start. */
const memory = ()=>new WebAssembly.Memory({ initial: Math.ceil(sharedCodeBytes(EXECUTORS) / PAGE),
    maximum: Math.ceil(sharedCodeBytes(EXECUTORS) / PAGE), shared: true });

/**
 * Executor `index`'s view of the record at the start of `m`, as its own thread.
 *
 * @param {WebAssembly.Memory} m @param {number} index
 */
const executor = (m, index)=>createSharedCode(m, 0, index);

test('the runtime reuses its journal reader even on empty slices', ()=>{
    const shared = executor(memory(), 0);
    const readers = new Set();
    const { takeCodeWrites } = createCodeWrites({ layout: {}, codeShared: {
        ...shared,
        /** @param {Parameters<typeof shared.take>[0]} apply */
        take(apply){
            readers.add(apply);
            return shared.take(apply);
        },
    } });
    assert.equal(takeCodeWrites(), 0);
    assert.equal(takeCodeWrites(), 0);
    assert.equal(readers.size, 1);
});

test('the write watch fills the caller list from its start and answers how many', ()=>{
    const { a } = sharedRuntimes();
    assert.ok(a.takeWrites);
    const out = [3, 4];
    assert.equal(a.takeWrites(1, 1, out), 1);
    assert.deepEqual(out, [1, 4], 'past the count the list is as it was');
    assert.equal(a.takeWrites(1, 1, out), 0, 'a clean page: none');
    assert.equal(out.length, 2, 'the list keeps its room');
});

test('the record of two executors, in the program\'s RAM, takes no word a page', ()=>{
    assert.ok(sharedCodeBytes(2) < 1 << 20, `${sharedCodeBytes(2)} bytes`);
});

test('a page stays held while any executor holds code on it', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    a.hold(7);
    b.hold(7);
    assert.equal(a.release(7), true, 'b still holds it');
    assert.equal(b.release(7), false, 'nobody does');
    a.hold(9);
    assert.equal(a.release(9), false);
});

/** The pages an executor finds written, as it looks. @param {ReturnType<typeof executor>} who */
const found = who=>{
    /** @type {number[]} */
    const pages = [];
    assert.equal(who.take(page=>pages.push(page)), pages.length);
    return pages;
};

/** Code held on pages, without which an executor is told of no store there.
 * @param {ReturnType<typeof executor>} who @param {number} first @param {number} last */
const holds = (who, first, last)=>{
    for (let page = first; page <= last; page++)
    {
        who.hold(page);
    }
};

test('each executor is told how much code the others have waiting, none of one that ended', ()=>{
    const m = memory();
    const [a, b, c] = [0, 1, 2].map(index=>executor(m, index));
    assert.deepEqual([a.hasAhead(10), b.hasAhead(20), c.hasAhead(5), a.hasAhead(1)],
        [0, 10, 30, 25]);
    a.executorGone(1);
    assert.equal(a.hasAhead(1), 5);
    assert.equal(executor(m, 1).hasAhead(0), 6);
    assert.deepEqual([a.noRoom(2), b.noRoom(1), c.noRoom(0)], [2, 3, 3]);
});

test('each executor finds the pages the others wrote, once however often, and not its own', ()=>{
    const m = memory();
    const [a, b, c] = [0, 1, 2].map(index=>executor(m, index));
    [a, b, c].forEach(who=>holds(who, 1, 4));
    for (let i = 0; i < 10_000; i++)
    {
        a.mark(1, 1);
    }
    b.mark(2, 2);
    a.mark(3, 3);
    assert.deepEqual(found(c), [1, 2, 3]);
    assert.deepEqual(found(b), [1, 3]);
    assert.deepEqual(found(a), [2]);
    assert.deepEqual(found(a), [], 'nothing new');
    a.mark(1, 1);
    assert.deepEqual(found(c), [1], 'written again since');
    // One that joins later finds only what was written after it.
    const d = executor(m, 3);
    holds(d, 1, 4);
    assert.deepEqual(found(d), []);
    b.mark(4, 4);
    assert.deepEqual(found(d), [4]);
    assert.deepEqual(a.counts(), { stores: 10_002, marked: 6, looks: 1, pages: 1 },
        'three pages, each new to two');
    assert.deepEqual(c.counts(), { stores: 0, marked: 0, looks: 2, pages: 4 });
    // A page it holds no code on, or no more, is none of its.
    c.take(()=>{});
    a.mark(5, 5);
    c.release(4);
    a.mark(4, 4);
    assert.deepEqual(found(c), []);
    assert.deepEqual(found(d), [4]);
});

test('executors marking and looking in any order find what a set of pages each would hold', ()=>{
    for (const seed of [1, 2, 3])
    {
        const next = random(seed);
        const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
        const m = memory();
        const all = Array.from({ length: EXECUTORS }, (_, index)=>executor(m, index));
        const waiting = all.map(()=>new Set()), held = all.map(()=>new Set());
        const LAST = 2 ** 20 - 1;
        for (let step = 0; step < 4000; step++)
        {
            const who = pick(EXECUTORS);
            if (pick(4) === 0)
            {
                assert.deepEqual(found(all[who]), [...waiting[who]].sort((x, y)=>x - y));
                waiting[who].clear();
                continue;
            }
            if (pick(3) === 0)
            {
                // Of a word of the marks, or two: most of the stores below fall near some.
                const from = [0, 32 * pick(2 ** 15), LAST - 69][pick(3)];
                for (let page = from; page < from + 70 && page <= LAST; page++)
                {
                    const on = pick(2) === 1;
                    on ? all[who].hold(page) : all[who].release(page);
                    held[who][on ? 'add' : 'delete'](page);
                }
                continue;
            }
            // Close together, at the edges of words and of the block, and now and then long.
            const first = [pick(70), pick(2 ** 20), LAST - pick(70), 32 * pick(2 ** 15)][pick(4)];
            const last = Math.min(LAST, first + (pick(50) === 0 ? pick(5000) : pick(3)));
            all[who].mark(first, last);
            for (let page = first; page <= last; page++)
            {
                waiting.forEach((pages, reader)=>reader !== who && held[reader].has(page)
                    && pages.add(page));
            }
        }
    }
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    holds(b, 0, 2 ** 20 - 1);
    a.mark(0, 2 ** 20 - 1);
    assert.equal(b.take(()=>{}), 2 ** 20, 'the whole block');
});

test('threads writing and looking at once: a store marked before a look is seen by it', async()=>{
    // Each writer's pages lie among the others', in the same words of marks. It stores to a page
    // plainly, marks it, and then says how far it is: a look begun after that must find the page
    // and read the store. Mostly the same few pages, so that they are often marked already.
    const [PAGES, WRITERS, ROUNDS] = [96, 3, 300_000];
    const m = memory();
    const reader = executor(m, 0);
    holds(reader, 0, PAGES - 1);
    const [code, said] = [0, 1].map(()=>new Int32Array(new SharedArrayBuffer(PAGES * 4)));
    // How many writers ended, and whether the reader has met them at work: on a machine with no
    // core to spare they were through before it looked, so they go on until it has.
    const done = new Int32Array(new SharedArrayBuffer(8));
    const workers = Array.from({ length: WRITERS }, (_, i)=>new Worker(`
        const { workerData: { m, code, said, done, url, i, WRITERS, PAGES, ROUNDS } }
            = require('node:worker_threads');
        import(url).then(({ createSharedCode })=>{
            const own = createSharedCode(m, 0, i + 1);
            for (let n = 1; n <= ROUNDS || Atomics.load(done, 1) === 0; n++)
            {
                const page = i + WRITERS * (n % 50 === 0 ? n / 50 % (PAGES / WRITERS) : n % 2);
                code[page] = n;
                own.mark(page, page);
                Atomics.store(said, page, n);
            }
            Atomics.add(done, 0, 1);
        });`, { eval: true, workerData: { m, code, said, done, i, WRITERS, PAGES, ROUNDS,
        url: new URL('./shared-code.js', import.meta.url).href } }));
    const ended = Promise.all(workers.map(worker=>new Promise((resolve, reject)=>{
        worker.on('error', reject);
        worker.on('exit', resolve);
    })));
    const seen = new Int32Array(PAGES);
    let looks = 0, missed = 0;
    const look = ()=>{
        const before = Array.from(said, (_, page)=>Atomics.load(said, page));
        reader.take(page=>{
            seen[page] = code[page];
        });
        looks++;
        missed += before.filter((n, page)=>seen[page] < n).length;
    };
    while (Atomics.load(done, 0) < WRITERS)
    {
        for (let i = 0; i < 200; i++)
        {
            look();
        }
        Atomics.store(done, 1, Number(reader.counts().looks > 100));
        await new Promise(resolve=>setImmediate(resolve));
    }
    await ended;
    look();
    assert.equal(missed, 0, `of ${looks} looks`);
    assert.deepEqual([...seen], [...code], 'the last store to every page');
    assert.ok(reader.counts().looks > 100, 'the writers were met at work');
});

test('threads taking and leaving one page\'s code at once: whoever holds some finds it marked',
    async()=>{
        const [HOLDERS, ROUNDS] = [2, 200_000];
        const layout = ownLayout({ ramSize: 1 << 20, ramBase: 0, hashSlots: 1 << 16,
            stateAt: 1 << 20 });
        const at = pagesFor(layout, tablesSize(layout)) * PAGE;
        const size = Math.ceil((at + sharedCodeBytes(HOLDERS)) / PAGE);
        const ram = new WebAssembly.Memory({ initial: size, maximum: size, shared: true });
        const met = await Promise.all(Array.from({ length: HOLDERS }, (_, i)=>
            new Promise((resolve, reject)=>{
                const worker = new Worker(`
                    const { workerData: { ram, at, layout, record, pages, i, HOLDERS, ROUNDS },
                        parentPort } = require('node:worker_threads');
                    Promise.all([import(record), import(pages)]).then(([record, pages])=>{
                        const table = pages.createPageTable(ram, { ...layout, processor: 1 },
                            record.createSharedCode(ram, at, i));
                        const met = new Int32Array(ram.buffer, 0, 1);
                        Atomics.add(met, 0, 1);
                        while (Atomics.load(met, 0) < HOLDERS);
                        let unmarked = 0, narrow = 0;
                        for (let n = 0; n < ROUNDS; n++)
                        {
                            table.markCode(0x5000 + i * 0x800, 1);
                            const [from, to] = table.codeRange(5);
                            const own = table.codeRange(5);
                            unmarked += Number((table.get(5) & pages.PageFlag.HAS_CODE) === 0);
                            narrow += Number(to === 0 || own[1] === 0);
                            table.clearCode(5);
                        }
                        parentPort.postMessage({ unmarked, narrow });
                    });`, { eval: true, workerData: { ram, at, layout, i, HOLDERS, ROUNDS,
                    record: new URL('./shared-code.js', import.meta.url).href,
                    pages: new URL('./pages.js', import.meta.url).href } });
                worker.on('message', resolve);
                worker.on('error', reject);
            })));
        assert.deepEqual(met, met.map(()=>({ unmarked: 0, narrow: 0 })));
    });

test('an executor that ended as it let a page go holds up no other, one alive still does', ()=>{
    const m = memory();
    const [gone, b, c] = [0, 1, 2].map(index=>executor(m, index));
    gone.hold(9);
    assert.equal(gone.leaving(5), true);
    assert.equal(b.heldElsewhere(9), true);
    assert.equal(b.leaving(6), false, 'one at a time');
    b.executorGone(0);
    assert.equal(b.leaving(6), true);
    assert.equal(b.heldElsewhere(9), false, 'and holds none itself');
    c.executorGone(0);
    assert.equal(c.leaving(7), false, 'b is alive, and at it');
    b.left();
    // One opened in the place of an executor that ended.
    assert.equal(b.leaving(5), true);
    executor(m, 1);
    assert.equal(c.leaving(7), true);
});

test('code marked by one that waited no longer for a page being let go is marked in the end', ()=>{
    const layout = ownLayout({ ramSize: 1 << 20, ramBase: 0, hashSlots: 1 << 16,
        stateAt: 1 << 20 });
    const at = pagesFor(layout, tablesSize(layout)) * PAGE;
    const size = Math.ceil((at + sharedCodeBytes(2)) / PAGE);
    const ram = new WebAssembly.Memory({ initial: size, maximum: size, shared: true });
    const [slow, other] = [0, 1].map(index=>createSharedCode(ram, at, index));
    const table = createPageTable(ram, layout, other);
    for (const left of [0, 2])
    {
        /** @param {(page: number) => boolean} ask */
        const putOff = ask=>(/** @type {number} */ page)=>{
            const held = ask(page);
            // Put off here, past the other's patience.
            table.markCode(0x5000, 64);
            return held;
        };
        let asked = 0;
        const own = createPageTable(ram, { ...layout, processor: 1 }, { ...slow,
            release: putOff(slow.release),
            heldElsewhere: page=>(asked++ === 0 && left > 0
                ? putOff(slow.heldElsewhere)(page) : slow.heldElsewhere(page)) });
        own.markCode(0x5000, 4096);
        own.clearCode(5, 0, left);
        assert.ok(table.get(5) & PageFlag.HAS_CODE);
        assert.deepEqual(table.codeRange(5), [0, 4096 >> Tables.CODE_GRANULE_SHIFT],
            'as wide as the page: whose granules it was, nobody says');
        table.clearCode(5);
        createPageTable(ram, { ...layout, processor: 1 }, slow).clearCode(5);
        assert.equal(table.get(5) & PageFlag.HAS_CODE, 0);
    }
});

test('a page whose code goes in part stays marked throughout, for a store on another executor',
    async()=>{
        const layout = ownLayout({ ramSize: 1 << 20, ramBase: 0, hashSlots: 1 << 16,
            stateAt: 1 << 20 });
        const at = pagesFor(layout, tablesSize(layout)) * PAGE;
        const size = Math.ceil((at + sharedCodeBytes(2)) / PAGE);
        const ram = new WebAssembly.Memory({ initial: size, maximum: size, shared: true });
        const table = createPageTable(ram, layout, createSharedCode(ram, at, 0));
        // Word 0: 1 once the page is marked, 2 once this side has looked enough.
        const said = new Int32Array(ram.buffer, 0, 1);
        const worker = new Worker(`
            const { ram, at, layout, record, pages }
                = require('node:worker_threads').workerData;
            Promise.all([import(record), import(pages)]).then(([record, pages])=>{
                const table = pages.createPageTable(ram, { ...layout, processor: 1 },
                    record.createSharedCode(ram, at, 1));
                const said = new Int32Array(ram.buffer, 0, 1);
                table.markCode(0x5000, 4096);
                Atomics.store(said, 0, 1);
                while (Atomics.load(said, 0) === 1)
                {
                    table.clearCode(5, 1, 2);
                    table.markCode(0x5000, 4096);
                }
                table.clearCode(5, 1, 2);
            });`, { eval: true, workerData: { ram, at, layout,
            record: new URL('./shared-code.js', import.meta.url).href,
            pages: new URL('./pages.js', import.meta.url).href } });
        const ended = new Promise((resolve, reject)=>{
            worker.on('error', reject);
            worker.on('exit', resolve);
        });
        while (Atomics.load(said, 0) === 0)
        {
            await new Promise(resolve=>setImmediate(resolve));
        }
        let down = 0;
        for (let n = 0; n < 2_000_000; n++)
        {
            down += Number((table.get(5) & PageFlag.HAS_CODE) === 0);
        }
        Atomics.store(said, 0, 2);
        await ended;
        assert.equal(down, 0);
        assert.deepEqual(table.codeRange(5), [1, 2], 'and is as wide as what is left');
    });

test('a store to a page found marked already is seen all the same, however the reader falls'
    + ' between the store and its mark', async()=>{
    // Round by round: the writer stores and marks twice, as fast as it can, while the reader
    // does nothing but look. Found marked by the first, the second mark must still put its store
    // before it: one that only looked at the bit lost it. Stores to lines the thread does not
    // have go first, so that the one to the code waits behind them.
    const ROUNDS = 300_000;
    const m = memory();
    const reader = executor(m, 0);
    holds(reader, 5, 5);
    /** The code; the round asked for; the round done, each on a line of its own. */
    const words = new Int32Array(new SharedArrayBuffer(192));
    words[32] = -1;
    const worker = new Worker(`
        const { workerData: { m, words, url, ROUNDS } } = require('node:worker_threads');
        import(url).then(({ createSharedCode })=>{
            const own = createSharedCode(m, 0, 1);
            const far = new Int32Array(1 << 23);
            Atomics.store(words, 32, 0);
            for (let n = 1; n <= ROUNDS; n++)
            {
                while (Atomics.load(words, 16) !== n) {}
                words[0] = 2 * n - 1;
                own.mark(5, 5);
                for (let k = 0; k < 12; k++)
                {
                    far[Math.imul(12 * n + k, 0x9e3779b1) >>> 9] = n;
                }
                words[0] = 2 * n;
                own.mark(5, 5);
                Atomics.store(words, 32, n);
            }
        });`, { eval: true, workerData: { m, words, ROUNDS,
        url: new URL('./shared-code.js', import.meta.url).href } });
    const ended = new Promise((resolve, reject)=>{
        worker.on('error', reject);
        worker.on('exit', resolve);
    });
    while (Atomics.load(words, 32) !== 0)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
    let seen = 0, missed = 0;
    const apply = ()=>{
        seen = words[0];
    };
    for (let n = 1; n <= ROUNDS; n++)
    {
        Atomics.store(words, 16, n);
        while (Atomics.load(words, 32) !== n)
        {
            reader.take(apply);
        }
        reader.take(apply);
        missed += seen === 2 * n ? 0 : 1;
    }
    await ended;
    assert.equal(missed, 0, `of ${ROUNDS} rounds`);
});

test('code held as it is written over: either its bytes are read after the store, or its page is'
    + ' found written', async()=>{
    // Round by round the writer stores once and marks, while the reader comes to hold the page and
    // then reads the bytes, as a region is published.
    const ROUNDS = 200_000;
    const m = memory();
    const reader = executor(m, 0);
    const words = new Int32Array(new SharedArrayBuffer(192));
    words[32] = -1;
    const worker = new Worker(`
        const { workerData: { m, words, url, ROUNDS } } = require('node:worker_threads');
        import(url).then(({ createSharedCode })=>{
            const own = createSharedCode(m, 0, 1);
            const far = new Int32Array(1 << 23);
            Atomics.store(words, 32, 0);
            for (let n = 1; n <= ROUNDS; n++)
            {
                while (Atomics.load(words, 16) !== n) {}
                for (let k = 0; k < n % 24; k++)
                {
                    far[Math.imul(24 * n + k, 0x9e3779b1) >>> 9] = n;
                }
                words[0] = n;
                own.mark(5, 5);
                Atomics.store(words, 32, n);
            }
        });`, { eval: true, workerData: { m, words, ROUNDS,
        url: new URL('./shared-code.js', import.meta.url).href } });
    const ended = new Promise((resolve, reject)=>{
        worker.on('error', reject);
        worker.on('exit', resolve);
    });
    while (Atomics.load(words, 32) !== 0)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
    let missed = 0, before = 0, after = 0;
    for (let n = 1; n <= ROUNDS; n++)
    {
        reader.release(5);
        reader.take(()=>{});
        Atomics.store(words, 16, n);
        for (let k = (n * 7) % 97; k > 0; k--)
        {
            Atomics.load(words, 48 - 1);
        }
        reader.hold(5);
        const read = words[0];
        while (Atomics.load(words, 32) !== n);
        const told = reader.take(()=>{}) > 0;
        missed += read !== n && !told ? 1 : 0;
        before += told ? 1 : 0;
        after += read === n ? 1 : 0;
    }
    await ended;
    assert.equal(missed, 0, `of ${ROUNDS} rounds, told in ${before}, read after in ${after}`);
    assert.ok(before > 100 && after > 100, `told in ${before}, read after in ${after}`);
});

test('stack pages one executor is told of, and switches one flips, every executor reads', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    a.noteStack(0x50, 0x5f);
    a.noteStack(0xfffff, 0xfffff);
    assert.equal(b.onStack(0x50), true);
    assert.equal(b.onStack(0x5f), true);
    assert.equal(b.onStack(0x60), false);
    assert.equal(b.onStack(0x4f), false);
    assert.equal(b.onStack(0xfffff), true, 'the last page');
    assert.equal(b.switches(), 0);
    b.raise(SharedSwitch.READS_CHECKED);
    a.raise(SharedSwitch.STACKS_TESTED);
    assert.equal(a.switches(), SharedSwitch.READS_CHECKED | SharedSwitch.STACKS_TESTED);
    // The marks are untouched by either.
    b.hold(1);
    a.mark(1, 1);
    assert.deepEqual(found(b), [1]);
});

test('a record is of one block of code: opened for another, it says so', ()=>{
    const m = memory();
    createSharedCode(m, 0, 0, 2 ** 32);
    createSharedCode(m, 0, 1, 2 ** 32);
    assert.throws(()=>createSharedCode(m, 0, 2, 0), /a record of block 1, opened for 0: a process of several executors has one block of code/);
});

function sharedRuntimes(layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16 }),
    blockProfile = false, more = {})
{
    const profile = blockProfile ? Tables.BLOCK_PROFILE_SIZE : 0;
    const at = pagesFor(layout, tablesSize(layout) + profile) * PAGE;
    const initial = Math.ceil((at + sharedCodeBytes(EXECUTORS)) / PAGE);
    const ram = new WebAssembly.Memory({ initial, maximum: initial, shared: true });
    const bytes = new Uint8Array(ram.buffer, layout.ramBase);
    const view = new DataView(ram.buffer);
    const [a, b] = [0, 1].map(index=>createCorkRuntime({
        memory: ram, layout,
        read: address=>bytes[readableFrameOffset(view, layout, address, 1) ?? -1] ?? 0,
        config: { ...more, blockProfile,
            sharedCode: { at, index } },
        imports: { trap: ()=>0, rdtsc: ()=>0 },
    }));
    return { a, b, bytes, ram, layout, at };
}

/** A space of 4 MiB whose first 2 lie in a run at the memory's second page. */
const RUN = { at: 1 << 16, bytes: 2 << 20 };
const inRunOf = ()=>inRun(ownLayout({ ramSize: 4 << 20, ramBase: 0, stateAt: 4 << 20,
    hashSlots: 1 << 16 }), RUN);

test('a frame put elsewhere than its place in the run has every executor read the table',
    async()=>{
        const layout = inRunOf();
        const { a, b, bytes, ram } = sharedRuntimes(layout);
        const table = frameTableOf(ram, layout);
        const empty = nullFrameOf(layout);
        for (let frame = 0; frame < RUN.bytes / PAGE; frame++)
        {
            mapFrame(table, empty, frame, RUN.at + frame * PAGE);
        }
        a.pages.clearRange(0, RUN.bytes, PageFlag.INACCESSIBLE);
        a.framesWritten?.();
        const entry = 0x100000;
        // mov eax, [0x41000]; hlt
        bytes.set([0xa1, 0x00, 0x10, 0x04, 0, 0xf4], RUN.at + entry);
        b.noteHot(entry);
        b.noteHot(entry);
        await b.translatePending();
        assert.ok(b.entryOf(entry) >= 0);
        assert.equal(b.diagnostics().framesMapped, false);
        a.framesWritten?.(7, 8);
        b.takeCodeWrites();
        assert.ok(b.entryOf(entry) >= 0, 'told of a frame at its place, it keeps the region');
        mapFrame(table, empty, 7, RUN.at + 0x90000);
        a.framesWritten?.(7, 8);
        b.takeCodeWrites();
        assert.equal(b.diagnostics().framesMapped, true);
        assert.equal(b.entryOf(entry), -1);
    });

test('a stack that lies elsewhere has every executor test its stores while a page is away', ()=>{
    const { a, b } = sharedRuntimes(inRunOf());
    /** @param {{ stacksLoose?: () => boolean }[]} of */
    const loose = (...of)=>of.map(one=>one.stacksLoose?.());
    for (const one of [a, b])
    {
        one.runWhole?.();
        one.takeCodeWrites();
    }
    assert.deepEqual(loose(a, b), [true, true]);
    b.runHoled?.();
    assert.deepEqual(loose(b), [true], 'every stack is at its place');
    assert.equal(b.codeWaits?.(), false);
    a.stackAstray?.('one of them');
    assert.equal(b.codeWaits?.(), true, 'told as a call comes back, not at the next slice');
    b.takeCodeWrites();
    assert.equal(b.codeWaits?.(), false);
    a.runHoled?.();
    assert.deepEqual(loose(a, b), [false, false]);
    b.runWhole?.();
    assert.deepEqual(loose(b), [true], 'with all there none is tested');
    assert.equal(/** @type {any} */ (b.diagnostics()).stackAstrayFor, 'told by another executor');
});

test('a store beside code drops it once, on whichever executor, and a changed byte of it after',
    async()=>{
        const { a, b, bytes } = sharedRuntimes();
        for (const local of [true, false])
        {
            const entry = local ? 0x100000 : 0x110000;
            const variable = entry + 0x800;
            const store = (/** @type {number} */ address, /** @type {number} */ value)=>{
                bytes[address] = value;
                local ? b.codeWritten(address, 1) : a.codeWritten(address, 1);
                b.takeCodeWrites();
            };
            const translate = async()=>{
                b.noteHot(entry);
                b.noteHot(entry);
                await b.translatePending();
                assert.ok(b.entryOf(entry) >= 0);
            };
            // nop; hlt
            bytes.set([0x90, 0xf4], entry);
            await translate();
            store(variable, 1);
            assert.equal(b.entryOf(entry), -1, 'formed before any store there');
            await translate();
            for (let value = 2; value < 50; value++)
            {
                store(variable, value);
                assert.ok(b.entryOf(entry) >= 0, 'nothing of it changed');
            }
            store(entry, 0x90);
            assert.ok(b.entryOf(entry) >= 0, 'the byte that is there');
            store(entry, 0xf4);
            assert.equal(b.entryOf(entry), -1);
        }
    });

test('stores meet each 4 GiB code block only in their intersection, including remote ones',
    async()=>{
        const base = 2 ** 32;
        const layout = ownLayout({ ramSize: 4 << 20, ramBase: 0, hashSlots: 1 << 16,
            stateAt: 4 << 20, bits: 64, space: base * 2, codeBase: base });
        const { a, b, bytes, ram } = sharedRuntimes(layout);
        const entry = 0x100;
        const frame = 0x30000;
        mapFrame(frameTableOf(ram, layout), nullFrameOf(layout), base / PAGE, frame);
        bytes.fill(0, pageFlagsAt(layout) + base / 4096, pageFlagsAt(layout) + base / 4096 + 16);
        a.noteStack(0, 4096);
        for (const local of [false, true])
        {
            bytes[frame + entry] = 0xf4;
            b.noteHot(entry);
            b.noteHot(entry);
            await b.translatePending();
            assert.ok(b.entryOf(entry) >= 0);
            assert.equal(b.diagnostics().looseStacks, true,
                'publishing high code over the low stack offset keeps loose stores');
            a.codeWritten(entry, 1);
            b.takeCodeWrites();
            assert.ok(b.entryOf(entry) >= 0, 'a low-block write leaves the high block alone');
            b.stored(base - 16, 16);
            assert.ok(b.entryOf(entry) >= 0, 'a range ending at the block does not touch it');
            bytes[frame + entry] = 0xc3;
            if (local)
            {
                b.stored(base - 16, entry + 17);
            }
            else
            {
                a.codeWritten(base - 16, entry + 17);
                b.takeCodeWrites();
            }
            assert.equal(b.entryOf(entry), -1);
        }
    });

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`an executor asleep through any number of stores drops the pages written alone,`
        + ` ${bits}-bit`,
    async()=>{
        const { memoryTranslationStore } = await import('./cache.js');
        const turn = ()=>new Promise(resolve=>setTimeout(resolve, 1));
        let read = 0;
        // Every record is answered a turn later, as one gone to the disk is.
        const store = { ...memoryTranslationStore(), readCurrent: async()=>{
            read++;
            await turn();
            return null;
        } };
        const { a, b, bytes } = sharedRuntimes(ownLayout({ ramSize: 4 << 20,
            hashSlots: 1 << 16, bits }), false, { store, bundleId: 'test' });
        const starts = Array.from({ length: 30 }, (_, i)=>0x100000 + i * 0x1000);
        for (const [i, at] of starts.entries())
        {
            // mov eax, i; jnz over the hlt; hlt; hlt
            bytes.set([0xb8, i, 0, 0, 0, 0x75, 0x01, 0xf4, 0xf4], at);
            b.noteHot(at);
            b.noteHot(at);
        }
        while (starts.some(at=>b.entryOf(at) < 0))
        {
            await b.translatePending();
            await turn();
        }
        const rewritten = starts.filter((_, i)=>i % 7 === 3);
        read = 0;
        // Far more than the journal of stores held that lay here before.
        for (let i = 0; i < 20_000; i++)
        {
            const at = rewritten[i % rewritten.length];
            bytes[at + 1] = i;
            a.codeWritten(at + 1, 1);
        }
        assert.ok(starts.every(at=>b.entryOf(at) >= 0), 'not told before it looks');
        assert.equal(b.takeCodeWrites(), rewritten.length);
        assert.deepEqual(starts.filter(at=>b.entryOf(at) < 0), rewritten);
        assert.equal(read, 0, 'the store was not asked');
        assert.equal(b.takeCodeWrites(), 0);
        const { stores, marked } = /** @type {any} */ (a.diagnostics()).codeMarks;
        assert.deepEqual([stores, marked], [20_000, rewritten.length]);
    });
}

test('the stores into code are told on it from beside it by what the reader drops', async()=>{
    const { a, b, bytes } = sharedRuntimes();
    const at = 0x100000;
    // Two functions, 0x400 of data between them.
    for (const entry of [at, at + 0x440])
    {
        bytes.set([0x40, 0xf4], entry);
        b.noteHot(entry);
        b.noteHot(entry);
    }
    await b.translatePending();
    assert.ok(b.entryOf(at) >= 0 && b.entryOf(at + 0x440) >= 0);
    for (let i = 0; i < 100; i++)
    {
        a.codeWritten(at + 0x100 + i, 1);
    }
    a.codeWritten(at + 1, 1);
    a.codeWritten(at + 0x441, 64);
    b.takeCodeWrites();
    const { on, beside, unknown, unplaced, long, pages } = storesOnCode([a, b].map(runtime=>
        /** @type {any} */ (runtime.diagnostics()).codeMarks.granules));
    assert.deepEqual([on, beside, unknown, unplaced, long], [2, 100, 0, 0, 1]);
    assert.deepEqual(pages, [{ page: 0x100, stores: 102, beside: 100, granules: 2 }]);
});

test('a page dropped for a store says how many of its regions a store had changed', async()=>{
    const { a, b, bytes } = sharedRuntimes();
    const [data, patched] = [0x100000, 0x110000];
    const translate = async()=>{
        for (const [runtime, at] of /** @type {const} */ ([[a, data], [b, data], [b, data + 0x80],
            [b, patched], [b, patched + 0x80]]))
        {
            bytes.set([0x40, 0xf4], at);
            runtime.noteHot(at);
            runtime.noteHot(at);
            await runtime.translatePending();
            assert.ok(runtime.entryOf(at) >= 0);
        }
    };
    await translate();
    // Data between the two functions of one page; the first of the other's rewritten.
    bytes[data + 0x40] = 9;
    a.codeWritten(data + 0x40, 1);
    bytes[patched] = 0x48;
    a.codeWritten(patched, 1);
    b.takeCodeWrites();
    const dropsOf = (/** @type {any} */ runtime)=>runtime.diagnostics().codeMarks.drops;
    assert.deepEqual(dropsOf(a).found, { pages: 1, unchanged: 1, regions: 1, same: 1 });
    assert.deepEqual(dropsOf(b).looked, { pages: 2, unchanged: 1, regions: 4, same: 3 });
    assert.deepEqual([dropsOf(a).looked.pages, dropsOf(b).found.pages], [0, 0]);
    // Formed again they are known by their bytes, and no page goes whole.
    await translate();
    bytes[data + 0x40] = 10;
    a.codeWritten(data + 0x40, 1);
    bytes[patched] = 0x48;
    a.codeWritten(patched, 1);
    b.takeCodeWrites();
    assert.deepEqual(dropsOf(b).looked, { pages: 2, unchanged: 1, regions: 4, same: 3 });
    assert.ok(b.entryOf(data) >= 0 && b.entryOf(patched) < 0 && b.entryOf(patched + 0x80) >= 0);
});

test('a range crossing the far end also invalidates the last page of the low block', async()=>{
    const end = 2 ** 32;
    const layout = ownLayout({ ramSize: 4 << 20, ramBase: 0, hashSlots: 1 << 16,
        stateAt: 4 << 20, bits: 64, space: end * 2, codeBase: 0 });
    const { b, bytes, ram } = sharedRuntimes(layout);
    const entry = end - 256;
    mapFrame(frameTableOf(ram, layout), nullFrameOf(layout), end / PAGE - 1, 0x30000);
    bytes[pageFlagsAt(layout) + end / 4096 - 1] = 0;
    bytes[0x40000 - 256] = 0xf4;
    b.noteHot(entry);
    b.noteHot(entry);
    await b.translatePending();
    assert.ok(b.entryOf(entry) >= 0);
    b.stored(end, 16);
    assert.ok(b.entryOf(entry) >= 0);
    b.stored(entry, 257);
    assert.equal(b.entryOf(entry), -1);
});

test('a shared high code block clips stacks and refuses partial publication across its end',
    ()=>{
        const base = 2 ** 32;
        const layout = ownLayout({ ramSize: 4 << 20, ramBase: 0, hashSlots: 1 << 16,
            stateAt: 4 << 20, bits: 64, space: base * 2, codeBase: base });
        const { a, b, ram, at } = sharedRuntimes(layout);
        const observer = createSharedCode(ram, at, 2, base);
        a.noteStack(0x7000, 4096);
        assert.equal(observer.onStack(7), true);
        a.noteStack(base - 2, 4);
        assert.equal(observer.onStack(0xfffff), true, 'the low part of a crossing stack');
        assert.equal(observer.onStack(0), false);
        assert.equal(observer.onStack(1), false);
        b.noteStack(base * 2 - 4097, 4097);
        assert.equal(observer.onStack(0xffffe), false, 'a high stack never marks a low alias');
        assert.ok(a.storesTested && b.storesTested && a.takeWrites);
        assert.equal(a.storesTested(0), true);
        assert.equal(b.storesTested(7), false, 'even a high image uses the low stack');
        assert.equal(a.storesTested(base / 4096 - 1), false);
        assert.equal(a.storesTested(base * 2 / 4096 - 1), true);
        assert.equal(b.storesTested(base / 4096 + 7), true);
        /** @type {number[]} */
        const written = [];
        assert.deepEqual(written.slice(0, a.takeWrites(base / 4096, base / 4096, written)), [base / 4096]);
        assert.deepEqual(written.slice(0, a.takeWrites(base / 4096, base / 4096, written)), []);

        const last = base * 2 / 4096 - 1;
        const flags = b.pages.get(last);
        assert.throws(()=>a.pages.markCode(base * 2 - 4, 8), RangeError);
        assert.equal(b.pages.get(last), flags, 'no partial publication');
        assert.equal(observer.release(0xfffff), false, 'no stale holder');
        assert.throws(()=>a.pages.markCode(base - 1, 2), RangeError);
        assert.throws(()=>a.pages.clearCode(0), RangeError);
        a.pages.markCode(base * 2 - 4, 4);
        assert.ok(b.pages.get(last) & PageFlag.HAS_CODE);
        assert.equal(observer.release(0xfffff), true);
        a.pages.clearCode(last);
        assert.equal(observer.release(0xfffff), false);
    });

test('a 64-bit high window publishes the last two bytes with their exact exclusive end',
    async()=>{
        const base = 2 ** 32;
        const layout = ownLayout({ ramSize: 4 << 20, ramBase: 0, hashSlots: 1 << 16,
            stateAt: 4 << 20, bits: 64, space: base * 2, codeBase: base });
        const { b, bytes, ram } = sharedRuntimes(layout, true);
        const entry = base - 2;
        const frame = 0x30000;
        const page = 2 * base / 4096 - 1;
        mapFrame(frameTableOf(ram, layout), nullFrameOf(layout), 2 * base / PAGE - 1, frame);
        bytes[pageFlagsAt(layout) + page] = 0;
        bytes.set([0x90, 0xf4], frame + PAGE - 2);
        b.noteHot(entry);
        b.noteHot(entry);
        await b.translatePending();
        assert.ok(b.entryOf(entry) >= 0);
        const regions = /** @type {any} */ (b.diagnostics()).regionBytes;
        assert.deepEqual(regions[0].slice(0, 3), [entry, 2, [[entry, base]]]);
        assert.ok(b.pages.get(page) & PageFlag.HAS_CODE);
        b.stored(base + entry, 1);
        assert.equal(b.entryOf(entry), -1);
    });

test('one executor of a process relinks at a time', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    assert.equal(a.claimRelink(), true);
    assert.equal(a.claimRelink(), true, 'its own again');
    assert.equal(b.claimRelink(), false);
    b.releaseRelink();
    assert.equal(b.claimRelink(), false, 'only the holder gives it back');
    a.releaseRelink();
    assert.equal(b.claimRelink(), true);
});

test('a stored module run whole is known to the others, one of whom pays for its code', ()=>{
    const shared = memory();
    const [first, second, third] = [0, 1, 2].map(index=>createSharedCode(shared, 0, index));
    assert.equal(first.moduleElsewhere('m'), false);
    assert.equal(first.holdModule('m'), 'pays');
    assert.deepEqual([first, second].map(one=>one.moduleElsewhere('m')), [false, true]);
    assert.equal(second.holdModule('m'), 'paid');
    assert.equal(third.holdModule('m'), 'paid');
    assert.equal(second.payForModule('m'), false, 'the first pays still');
    first.dropModule('m');
    assert.equal(second.payForModule('m'), true, 'one takes it up');
    assert.equal(third.payForModule('m'), false, 'and one alone');
    second.dropModule('m');
    third.dropModule('m');
    assert.equal(first.moduleElsewhere('m'), false);
    assert.equal(third.payForModule('m'), false, 'nobody runs it');
    // One that ended without a word runs nothing once its place is opened again.
    third.holdModule('n');
    createSharedCode(shared, 0, 2);
    assert.equal(first.moduleElsewhere('n'), false);
    assert.equal(first.holdModule('n'), 'pays');
    second.holdModule('n');
    second.executorGone(0);
    assert.deepEqual([second.moduleElsewhere('n'), second.payForModule('n')], [false, true]);
});

test('modules held and dropped in any order are known as a map of them would', ()=>{
    const shared = memory();
    const executors = [0, 1, 2].map(index=>createSharedCode(shared, 0, index));
    const next = random(0x51ab);
    const keys = Array.from({ length: 600 }, (_, i)=>`cork/x/module/${(i * 2654435761 >>> 0)
        .toString(16)}-${i}`);
    /** @type {Map<string, Set<number>>} */
    const known = new Map(keys.map(key=>[key, new Set()]));
    let refused = 0;
    for (let step = 0; step < 30_000; step++)
    {
        const key = keys[(next() >>> 0) % keys.length];
        const who = (next() >>> 0) % 3;
        const holders = /** @type {Set<number>} */ (known.get(key));
        if (holders.has(who))
        {
            executors[who].dropModule(key);
            holders.delete(who);
        }
        else if (executors[who].holdModule(key) !== null)
        {
            holders.add(who);
        }
        else
        {
            refused++;
        }
        const asked = keys[(next() >>> 0) % keys.length];
        const by = /** @type {Set<number>} */ (known.get(asked));
        executors.forEach((one, i)=>assert.equal(one.moduleElsewhere(asked),
            [...by].some(other=>other !== i), `${asked} by ${i} after ${step}`));
    }
    assert.ok(refused < 300, `${refused} without a place`);
});

test('a window of the entered bytes is one executor\'s to end, once it is over', context=>{
    context.mock.timers.enable({ apis: ['Date'], now: 2 ** 31 - 10 });
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    assert.deepEqual([a.endWindow(20), b.endWindow(20)], [false, false], 'the first begins');
    context.mock.timers.tick(19);
    assert.deepEqual([a.endWindow(20), b.endWindow(20)], [false, false], 'not over');
    context.mock.timers.tick(1);
    assert.deepEqual([b.endWindow(20), a.endWindow(20)], [true, false], 'over, the clock\'s'
        + ' word begun anew meanwhile');
    context.mock.timers.tick(20);
    assert.deepEqual([a.endWindow(20), b.endWindow(20)], [true, false]);
});

/**
 * Two runtimes of a process on one memory and one store, the second reaching it as an
 * executor's relay does (sharing no compiled module); `place(entry, i)` writes a small
 * region at `entry`.
 *
 * @param {32 | 64} bits @param {object[]} configs  each runtime's own settings
 * @param {boolean} [placed]  its code made for a range placed anywhere
 * @param {((() => number) | undefined)[]} [clocks]  each runtime's own, for one that has it
 */
const executorPair = (bits, configs, placed = false, clocks = [])=>{
    const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16, bits,
        ...placed ? { ramBase: 0, stateAt: 16 << 20, processors: 2 } : {} });
    const at = pagesFor(layout, tablesSize(layout)) * PAGE;
    const initial = Math.ceil((at + sharedCodeBytes(EXECUTORS)) / PAGE);
    const ram = new WebAssembly.Memory({ initial, maximum: initial, shared: true });
    const bytes = new Uint8Array(ram.buffer, layout.ramBase);
    const view = new DataView(ram.buffer);
    /** @type {Map<string, Uint8Array>} */
    const records = new Map();
    /** The keys each runtime read. @type {Set<string>[]} */
    const read = [new Set(), new Set()];
    /** Each runtime's reads of the store failing, as a store whose disk refused them. */
    const failing = [false, false];
    /** @param {number} index @param {string} key */
    const readOf = (index, key)=>{
        if (failing[index])
        {
            throw new Error('the store failed');
        }
        read[index].add(key);
        return records.get(key) ?? null;
    };
    /** @param {number} index */
    const storeOf = index=>({ getNow: (/** @type {string} */ key)=>readOf(index, key),
        get: async(/** @type {string} */ key)=>readOf(index, key),
        put: async(/** @type {string} */ key, /** @type {Uint8Array} */ record)=>{
            records.set(key, record.slice());
        } });
    const [a, b] = [storeOf(0), { alone: true, ...storeOf(1) }].map((one, index)=>
        createCorkRuntime({
            memory: ram, layout,
            read: address=>bytes[readableFrameOffset(view, layout, address, 1) ?? -1] ?? 0,
            config: { store: one, bundleId: 'test', relinkAfter: 1, relinkQuiet: 0,
                relinkUnrun: true,
                sharedCode: { at, index }, ...configs[index] },
            imports: { trap: ()=>0, rdtsc: ()=>0 },
            ...clocks[index] === undefined ? {} : { now: clocks[index] },
        }));
    /** @param {number} entry @param {number} i */
    const place = (entry, i)=>bytes.set([0x05, i, 0, 0, 0, 0x35, 7, 0, 0, 0, 0xf4], entry);
    return { a, b, records, read, failing, at, ram, place };
};

/** A pool's translator lent and taken back idle. @param {ReturnType<typeof createCorkRuntime>} to */
const lendOnce = to=>{
    /** @type {((data: any) => void) | undefined} */
    let answer;
    const adapter = { post: ()=>{}, terminate: ()=>{}, onLost: ()=>{},
        onMessage: (/** @type {(data: any) => void} */ on)=>{
            answer = on;
        } };
    to.attachTranslator?.(adapter);
    answer?.({ ready: true });
    to.detachTranslator?.(adapter);
};

/**
 * `executorPair` run over the same 40 small regions until each has them relinked or
 * `turns` are out.
 *
 * @param {32 | 64} bits @param {object[]} configs @param {number} [turns]
 * @param {(b: ReturnType<typeof createCorkRuntime>) => void} [before]
 */
const relinkPair = async(bits, configs, turns = 50, before = ()=>{})=>{
    const { a, b, records, read, at, ram, place } = executorPair(bits, configs);
    before(b);
    const entries = Array.from({ length: 40 }, (_, i)=>0x100000 + i * 64);
    entries.forEach(place);
    /** @param {ReturnType<typeof createCorkRuntime>} who */
    const done = who=>(who.diagnostics().relinked ?? 0) >= entries.length;
    for (let turn = 0; turn < turns && !(done(a) && done(b)); turn++)
    {
        for (const who of [a, b])
        {
            for (const entry of entries)
            {
                if (who.entryOf(entry) < 0)
                {
                    who.noteHot(entry);
                    who.noteHot(entry);
                }
            }
            await who.translatePending();
        }
        await new Promise(resolve=>setTimeout(resolve, 0));
    }
    return { a, b, records, read, entries, at, ram };
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`the executors of a process relink each region once and hold the same modules,`
    + ` ${bits}-bit`, async()=>{
        // Each relinked its own copy of the same code: two modules of other bytes, which the
        // wasm engine compiles and keeps twice in the process.
        const { a, b, records, read, entries } = await relinkPair(bits, [{}, {}]);
        // One relinks at a time; each takes what the other relinked, and relinks the rest.
        const [one, other] = [a.diagnostics(), b.diagnostics()];
        const made = (one.relinkBytes ?? 0) + (other.relinkBytes ?? 0);
        assert.equal(one.heldBytes, made, 'each holds the modules made once in the process');
        assert.equal(other.heldBytes, made);
        for (const who of [one, other])
        {
            assert.equal(who.relinked, entries.length);
        }
        assert.equal(entries.length * 2 - (one.adopted ?? 0) - (other.adopted ?? 0),
            entries.length, 'each region relinked once');
        // Taken from the store, by the keys of their bytes.
        const linked = new Set([...records.values()].map(record=>unpackRegion(record))
            .filter(record=>record?.linked === true)
            .map(record=>/** @type {string} */ (record?.moduleKey)));
        assert.ok(linked.size > 0);
        assert.ok([...linked].every(key=>read[0].has(key) || read[1].has(key)));
    });

    // Nor waits for a translator to, where a pool took its last back in quiet play.
    for (const alone of [false, true])
    {
        test(`an executor that never relinks takes the modules another relinked${
            alone ? ' with no translator' : ''}, ${bits}-bit`,
        async()=>{
            // Doom 3's engine thread never came to a relink of its own, and so never looked
            // for the worker executor's: both held a copy of the same code.
            const { a, b, entries } = await relinkPair(bits, [{}, { relinkAfter: 0,
                ...alone ? { worker: true, translators: 0, holdMs: 0 } : {} }], 50,
            alone ? lendOnce : undefined);
            const [one, other] = [a.diagnostics(), b.diagnostics()];
            assert.equal(other.relinks, 0);
            assert.equal(other.relinked, entries.length);
            assert.equal(other.adopted, entries.length);
            assert.ok((other.adoptions ?? 0) >= 1);
            assert.equal(other.heldBytes, one.relinkBytes, 'the same modules, held once more');
            assert.equal(other.adoptedBytes, other.heldBytes, 'all of them another\'s');
        });
    }

    for (const kept of [true, false])
    {
        test(`an executor that meets new code all the time relinks its own when another relinks,`
        + ` ${kept ? '' : 'no store between them, '}${bits}-bit`, async()=>{
        // Doom 3's second executor never came to a quiet stretch of its own: it held 482
        // batch modules of its own code while the first, relinking, held 29.
            const { a, b, place } = executorPair(bits, [{ quiet: 0 }, { quiet: 2 ** 30 }]
                .map(({ quiet })=>({ relinkQuiet: quiet, ...kept ? {} : { store: null } })));
            /** @param {ReturnType<typeof createCorkRuntime>} who @param {number[]} entries */
            const meet = async(who, entries)=>{
                for (const entry of entries)
                {
                    if (who.entryOf(entry) < 0)
                    {
                        who.noteHot(entry);
                        who.noteHot(entry);
                    }
                }
                await who.translatePending();
            };
            const shared = Array.from({ length: 16 }, (_, i)=>0x100000 + i * 64);
            shared.forEach(place);
            /** @type {number[]} */
            const ownA = [];
            /** @type {number[]} */
            const ownB = [];
            for (let turn = 0; turn < 40; turn++)
            {
            // The second meets a region of its own every turn, never quiet for 2^30; the
            // first, a few every eighth turn.
                ownB.push(0x200000 + turn * 64);
                place(ownB[turn], turn);
                if (turn % 8 === 0)
                {
                    for (let i = 0; i < 4; i++)
                    {
                        ownA.push(0x300000 + (turn * 4 + i) * 64);
                        place(ownA[ownA.length - 1], i);
                    }
                }
                await meet(a, [...shared, ...ownA]);
                await meet(b, [...shared, ...ownB]);
                await new Promise(resolve=>setTimeout(resolve, 0));
            }
            const [one, other] = [a.diagnostics(), b.diagnostics()];
            assert.ok((one.relinks ?? 0) >= 3, `the first relinked ${one.relinks} times`);
            assert.ok((other.relinks ?? 0) >= 1,
                `the second relinked ${other.relinks} times as the first did`);
            const { batch } = /** @type {NonNullable<typeof other.heldKinds>} */ (other.heldKinds);
            assert.ok(batch.modules < ownB.length / 2,
                `${batch.modules} batch modules held for ${ownB.length} regions of its own`);
        });
    }
}

/**
 * The second executor (`relinkAfter` 1000: no count of its own comes due) runs `own` and
 * `shared` into batches; then the first runs `shared` and relinks it, the second going on.
 *
 * @param {32 | 64} bits
 * @param {{ disjoint?: boolean, failing?: boolean, again?: boolean }} [options]
 *     With `again`, the first publishes again before the second can relink.
 */
const takingUp = async(bits, { disjoint = false, failing = false, again = false } = {})=>{
    const pair = executorPair(bits, [{}, { relinkAfter: 1000 }]);
    const { a, b, place } = pair;
    const shared = Array.from({ length: 16 }, (_, i)=>0x100000 + i * 64);
    const own = Array.from({ length: 16 }, (_, i)=>0x200000 + i * 64);
    const second = disjoint ? own : [...shared, ...own];
    [...shared, ...own].forEach(place);
    /** @param {ReturnType<typeof createCorkRuntime>} who @param {number[]} entries */
    const meet = async(who, entries)=>{
        for (const entry of entries)
        {
            if (who.entryOf(entry) < 0)
            {
                who.noteHot(entry);
                who.noteHot(entry);
            }
        }
        await who.translatePending();
        await new Promise(resolve=>setTimeout(resolve, 0));
    };
    for (let turn = 0; turn < 40 && !second.every(at=>b.entryOf(at) >= 0); turn++)
    {
        await meet(b, second);
    }
    if (again)
    {
        // Pause after adoption so another relink arrives before cleanup.
        for (let turn = 0; turn < 40 && !b.diagnostics().adoptions; turn++)
        {
            await meet(a, shared);
            await meet(b, second);
        }
        assert.equal(b.diagnostics().adoptions, 1);
        assert.equal(b.diagnostics().relinks ?? 0, 0);
        const extra = [0x300000];
        extra.forEach(place);
        for (let turn = 0; turn < 40; turn++)
        {
            await meet(a, extra);
        }
    }
    pair.failing[1] = failing;
    for (let turn = 0; turn < 40; turn++)
    {
        await meet(a, shared);
        await meet(b, second);
    }
    return { first: a.diagnostics(), other: b.diagnostics(), shared, own, second, b };
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`what an executor's taking up of another's relink leaves in its batches is relinked`
        + ` with it, ${bits}-bit`, async()=>{
        // The second's own code stayed in its batches beside the functions of the regions
        // taken up, which stayed alive with them, until a count of its own batches came due -
        // which an executor that meets little new code of its own never reaches.
        const { first, other, shared, own, b } = await takingUp(bits);
        assert.ok((other.adoptions ?? 0) >= 1, 'the second took up the first\'s relink');
        assert.equal(other.adopted, shared.length);
        assert.equal(first.relinked, shared.length);
        const { batch } = /** @type {NonNullable<typeof other.heldKinds>} */ (other.heldKinds);
        assert.equal(batch.modules, 0, `${batch.regions} regions left in ${batch.modules}`
            + ' batch modules');
        assert.equal(other.relinked, shared.length + own.length);
        assert.equal(other.heldFunctions, shared.length + own.length,
            'no function of a region gone held');
        assert.ok([...shared, ...own].every(at=>b.entryOf(at) >= 0), 'all of it runs');
    });

    for (const failing of [false, true])
    {
        const reason = failing ? 'the store fails' : 'the next relink is disjoint';
        test(`batch cleanup survives a second adoption when ${reason}, ${bits}-bit`, async()=>{
            const { other, shared, own } = await takingUp(bits, { again: true, failing });
            assert.equal(other.adoptions, 2);
            assert.equal(other.adopted, shared.length);
            assert.equal(other.heldKinds?.batch.regions, 0);
            assert.equal(other.heldFunctions, shared.length + own.length);
        });
    }

    for (const early of [53, 13])
    {
        test(`what another relinked is taken over by portions of what runs, ${bits}-bit${early < 53
            ? ', some of it met only after' : ''}`, async()=>{
            // The adopting executor's clock stands but between two looks.
            let now = 0;
            const portion = 5;
            const { a, b, place } = executorPair(bits, [{}, { relinkAfter: 0, worker: true,
                translators: 0, relinkLive: portion }], false, [undefined, ()=>now]);
            lendOnce(b);
            const live = Array.from({ length: 23 }, (_, i)=>0x100000 + i * 64);
            const idle = Array.from({ length: 30 }, (_, i)=>0x200000 + i * 64);
            const all = [...live, ...idle];
            // What it has by then moves; what it meets later comes from the store as relinked.
            const had = all.slice(0, early);
            all.forEach(place);
            const turn = ()=>new Promise(resolve=>setTimeout(resolve, 0));
            const adopted = ()=>b.diagnostics().adopted ?? 0;
            /** Each runs what it has entries for: the first all of it, the second its live code.
             * @param {typeof a} who @param {number[]} those */
            const run = (who, those)=>{
                for (const at of those)
                {
                    const entry = who.entryOf(at);
                    entry >= 0 && who.run(entry, 100);
                    entry < 0 && who.noteHot(at, 0, 64);
                }
            };
            // As many turns as a busy machine takes: the test's own timeout is the bound.
            while (!had.every(at=>b.entryOf(at) >= 0))
            {
                run(b, had.filter(at=>b.entryOf(at) < 0));
                await b.translatePending();
                await turn();
            }
            // Long after all of it was made, what runs is what was entered lately.
            now += 100_000;
            for (let i = 0; i < 3; i++)
            {
                run(b, live.slice(0, early));
                await b.translatePending();
            }
            while ((a.diagnostics().relinked ?? 0) < all.length)
            {
                run(a, all);
                await a.translatePending();
                await turn();
            }
            /** Moved at each stand of the clock. @type {number[]} */
            const moved = [];
            for (let stand = 0; stand < 60 && adopted() < had.length; stand++)
            {
                const before = adopted();
                for (let i = 0; i < 20; i++)
                {
                    run(b, live);
                    await b.translatePending();
                    await turn();
                }
                moved.push(adopted() - before);
                now += 500;
            }
            assert.equal(adopted(), had.length, `${moved}`);
            assert.ok(moved.every(count=>count <= portion + idle.length), `${moved} at once`);
            assert.ok(moved.filter(count=>count > 0).length >= Math.ceil(
                Math.min(early, live.length) / portion),
            `${moved}: more than a portion of what runs`);
            while (!all.every(at=>b.entryOf(at) >= 0))
            {
                run(b, all);
                await b.translatePending();
                await turn();
            }
            assert.ok(all.every(at=>/** @type {any} */ (b).recordOf(b.entryOf(at)).linked),
                'none stays on a module of before the relink');
            assert.ok(live.every(at=>b.run(b.entryOf(at), 100).kind === 'halt'));
            await Promise.all([a.flush(), b.flush()]);
        });
    }

    for (const [why, options] of /** @type {const} */ ([['runs none of its code',
        { disjoint: true }], ['cannot read the store', { failing: true }]]))
    {
        test(`an executor that ${why} does not relink early when another relinks, ${bits}-bit`,
            async()=>{
                // Nothing moved: the process's relink covered none of this one's code, and a
                // relink here would compile it all again before its own count came due.
                const { other, second, b } = await takingUp(bits, options);
                assert.ok((other.adoptions ?? 0) >= 1, 'the second looked at the first\'s relink');
                assert.equal(other.adopted ?? 0, 0);
                assert.equal(other.relinks ?? 0, 0, 'no relink of its own');
                assert.ok(second.every(at=>b.entryOf(at) >= 0), 'all of it runs');
            });
    }
}

test('an executor forming a region marks it for the others, for a while', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    const key = 0x7fff_f000 * 16 + 3;
    a.markForming(key);
    assert.equal(a.formingElsewhere(key, 1000), false, 'its own');
    assert.equal(b.formingElsewhere(key, 1000), true);
    assert.equal(b.formingElsewhere(key + 16, 1000), false, 'another key');
    assert.equal(b.formingElsewhere(key, 0), false, 'too old');
    // A 64-bit address apart by 2^32 is another key.
    assert.equal(b.formingElsewhere(key + 2 ** 36, 1000), false);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a region another executor forms is waited for, not made again, ${bits}-bit`, async()=>{
        // Two executors meeting one thread's new code together each made a module of it.
        const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16, bits });
        const at = pagesFor(layout, tablesSize(layout)) * PAGE;
        const initial = Math.ceil((at + sharedCodeBytes(EXECUTORS)) / PAGE);
        const ram = new WebAssembly.Memory({ initial, maximum: initial, shared: true });
        const bytes = new Uint8Array(ram.buffer, layout.ramBase);
        const view = new DataView(ram.buffer);
        const entry = 0x100000;
        bytes.set([0x05, 1, 0, 0, 0, 0xf4], entry);
        /** @param {number} formingMarkMs */
        const runtime = formingMarkMs=>createCorkRuntime({
            memory: ram, layout,
            read: address=>bytes[readableFrameOffset(view, layout, address, 1) ?? -1] ?? 0,
            config: { store: { getNow: ()=>null, get: async()=>null, put: async()=>{} },
                bundleId: 'test', formingMarkMs,
                sharedCode: { at, index: 0 } },
            imports: { trap: ()=>0, rdtsc: ()=>0 },
        });
        createSharedCode(ram, at, 1).markForming(keyOf(entry, 0));
        for (const [ms, formed] of /** @type {const} */ ([[60_000, false], [0, true]]))
        {
            const one = runtime(ms);
            one.noteHot(entry);
            one.noteHot(entry);
            await one.translatePending();
            assert.equal(one.entryOf(entry) >= 0, formed);
            assert.equal(one.diagnostics().formingElsewhere, formed ? 0 : 1);
            // What is left to the other is asked for again until its mark is old, a minute here.
            await one.flush();
        }
    });
}

test('a region left to another executor is asked for again with no word from the host', async()=>{
    // The host tells of a start as hot but once, and a thread may stand in it.
    const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16 });
    const at = pagesFor(layout, tablesSize(layout)) * PAGE;
    const initial = Math.ceil((at + sharedCodeBytes(EXECUTORS)) / PAGE);
    const ram = new WebAssembly.Memory({ initial, maximum: initial, shared: true });
    const view = new DataView(ram.buffer);
    const entry = 0x100000;
    const bytes = new Uint8Array(ram.buffer, layout.ramBase);
    bytes.set([0x05, 1, 0, 0, 0, 0xf4], entry);
    const one = createCorkRuntime({ memory: ram, layout,
        read: address=>bytes[readableFrameOffset(view, layout, address, 1) ?? -1] ?? 0,
        config: { store: { getNow: ()=>null, get: async()=>null, put: async()=>{} },
            bundleId: 'test', formingMarkMs: 100, sharedCode: { at, index: 0 } },
        imports: { trap: ()=>0, rdtsc: ()=>0 } });
    // Another executor that marked it and never comes back with it.
    createSharedCode(ram, at, 1).markForming(keyOf(entry, 0));
    one.noteHot(entry, 0, 64);
    await one.translatePending();
    assert.ok(one.entryOf(entry) < 0);
    const until = performance.now() + 5000;
    while (one.entryOf(entry) < 0 && performance.now() < until)
    {
        await new Promise(resolve=>setTimeout(resolve, 10));
    }
    assert.ok(one.entryOf(entry) >= 0, 'formed here once the mark was old');
    assert.ok(Number(one.diagnostics().formingElsewhere) > 1);
    await one.flush();
});

test('a relink is the executor\'s till its last region has moved, one that waits for its large'
    + ' function too', async()=>{
    const compiler = fakeCompiler();
    const { a, at, ram, place } = executorPair(32,
        [{ worker: true, translators: 0, openAhead: compiler.open }, {}], true);
    const other = createSharedCode(ram, at, 1);
    /** @type {any[]} */
    const posts = [];
    /** @type {(data: any) => void} */
    let answer = ()=>{};
    a.attachTranslator?.({ post: (/** @type {any} */ message)=>posts.push(message),
        terminate: ()=>{}, onLost: ()=>{}, onMessage: on=>{
            answer = on;
        } });
    answer({ ready: true });
    const entries = [0x100000, 0x100040, 0x100080];
    entries.forEach(place);
    /** Turns until `done`, each batch answered; of a relink, its first region is large.
     * @param {() => boolean} done */
    const turnsUntil = async done=>{
        for (let turn = 0; turn < 500 && !done(); turn++)
        {
            entries.filter(entry=>a.entryOf(entry) < 0).forEach(entry=>a.noteHot(entry, 0, 64));
            await a.translatePending();
            await new Promise(resolve=>setTimeout(resolve, 1));
            for (const { id, relink, layout, features, options, ahead } of posts.splice(0))
            {
                const batch = relink && relinkBatch(relink, layout, features, options);
                relink && answer({ id, batch, large: ahead === undefined ? [] : ['r0'] });
            }
        }
        assert.ok(done());
    };
    const relinked = ()=>a.diagnostics().relinked ?? 0;
    await turnsUntil(()=>compiler.asked.length > 0 && relinked() === entries.length - 1);
    await a.translatePending();
    assert.equal(other.claimRelink(), false, 'one has not moved yet');
    // A relink is let in over minutes, and the runtime is asked every turn meanwhile.
    const idle = a.translatePending();
    assert.equal(a.translatePending(), idle, 'no promise made while there is nothing to end');
    compiler.asked[0].say(1);
    await turnsUntil(()=>relinked() === entries.length);
    await a.translatePending();
    assert.equal(other.claimRelink(), true);
    await a.flush?.();
});
