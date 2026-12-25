/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Tables, closeFramesPastRam, executorBytes, executorLayout, frameTableOf, mmuAt,
    ownLayout, pageFlagsAt, pagesFor, tablesSize } from './layout.js';
import { PageFlag, createPageTable, readableFrameOffset } from './pages.js';
import { FRAME_CHECK, FRAME_CLOSED } from '@bottlify/cellar';

function machine(){
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    return { layout, memory, pages: createPageTable(memory, layout) };
}

test('an executor past the first opens over the tables in use: the pages the program holds past'
    + ' the RAM stay open, their frames where they are', ()=>{
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16, processors: 2 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout,
        executorBytes(layout)) + pagesFor(layout, tablesSize(layout)) });
    const table = frameTableOf(memory, layout);
    const pages = createPageTable(memory, layout);
    closeFramesPastRam(memory, layout);
    const held = 0x30000000;
    assert.equal(pages.get(held / 4096), PageFlag.INACCESSIBLE);
    pages.clearRange(held, 0x10000, PageFlag.INACCESSIBLE);
    const before = table.slice();

    const second = executorLayout(layout, Math.ceil((layout.tables + tablesSize(layout)) / 0x10000)
        * 0x10000);
    const its = createPageTable(memory, second);
    closeFramesPastRam(memory, second);
    assert.equal(its.get(held / 4096), 0, 'open still');
    assert.equal(its.get(held / 4096 + 16), PageFlag.INACCESSIBLE, 'the next frame closed');
    assert.deepEqual(table, before);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`code readers reject a closed subpage and use the untagged frame offset (${bits})`, ()=>{
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
        const bytes = new Uint8Array(memory.buffer);
        const view = new DataView(memory.buffer);
        view.setUint32(mmuAt(layout) + 3 * 4, 0x10000 | FRAME_CHECK | FRAME_CLOSED, true);
        bytes[pageFlagsAt(layout) + 0x31] = PageFlag.INACCESSIBLE;
        for (const reader of [view, bytes])
        {
            assert.equal(readableFrameOffset(reader, layout, 0x30fff, 2), null);
            assert.equal(readableFrameOffset(reader, layout, 0x31000, 4096), null);
            assert.equal(readableFrameOffset(reader, layout, 0x30004, 4), 0x40004);
        }
    });
}

test('a range marks exactly the pages it touches', ()=>{
    const { pages } = machine();
    pages.markRange(0x40000000, 0x1000, PageFlag.INACCESSIBLE);
    assert.equal(pages.get(0x40000), PageFlag.INACCESSIBLE);
    assert.equal(pages.get(0x3ffff), PageFlag.INACCESSIBLE, 'beyond RAM already');
    assert.equal(pages.get(0x40001), PageFlag.INACCESSIBLE, 'beyond RAM already');
    pages.markRange(0x2ffe, 4, PageFlag.HAS_CODE);
    assert.equal(pages.get(2), PageFlag.HAS_CODE, 'the first byte\'s page');
    assert.equal(pages.get(3), PageFlag.HAS_CODE, 'the last byte\'s page');
    assert.equal(pages.get(1), 0);
    assert.equal(pages.get(4), 0);
});

test('pages beyond RAM are inaccessible from the start, pages in RAM are not', ()=>{
    const { pages } = machine();
    assert.equal(pages.get(0), 0, 'the null page is not marked');
    assert.equal(pages.get(0xff), 0);
    assert.equal(pages.get(0x100), PageFlag.INACCESSIBLE, 'the first page past 1 MiB');
    assert.equal(pages.get(0xfffff), PageFlag.INACCESSIBLE, 'the last page of the space');
});

test('clearing a partial page clears the whole page: the granularity is the page', ()=>{
    const { pages } = machine();
    pages.markRange(0x5000, 0x2000, PageFlag.HAS_CODE | PageFlag.VOLATILE);
    pages.clearRange(0x5800, 0x10, PageFlag.HAS_CODE);
    assert.equal(pages.get(5), PageFlag.VOLATILE, 'HAS_CODE cleared for the whole page');
    assert.equal(pages.get(6), PageFlag.HAS_CODE | PageFlag.VOLATILE);
    pages.clear(6, PageFlag.VOLATILE);
    pages.set(7, PageFlag.HAS_CODE);
    assert.equal(pages.get(6), PageFlag.HAS_CODE);
    assert.equal(pages.get(7), PageFlag.HAS_CODE);
});

test('the table survives a grow of the memory', ()=>{
    const { pages, memory } = machine();
    pages.set(3, PageFlag.HAS_CODE);
    memory.grow(1);
    assert.equal(pages.get(3), PageFlag.HAS_CODE);
    assert.equal(pages.get(0x100), PageFlag.INACCESSIBLE);
});

test('code marked on a page keeps a range of granules; data beside it is outside', ()=>{
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const pages = createPageTable(memory, layout);
    pages.markCode(0x1040, 0x30);                       // granules 2..3 of page 1
    assert.equal(pages.get(1) & PageFlag.HAS_CODE, PageFlag.HAS_CODE);
    assert.deepEqual(pages.codeRange(1), [2, 4]);
    pages.markCode(0x1000, 8);                          // widens down to granule 0
    assert.deepEqual(pages.codeRange(1), [0, 4]);
    pages.markCode(0x1ff0, 0x20);                       // across into page 2
    assert.deepEqual(pages.codeRange(1), [0, 128]);
    assert.deepEqual(pages.codeRange(2), [0, 1]);
    pages.clearCode(1);
    assert.equal(pages.get(1) & PageFlag.HAS_CODE, 0);
    assert.deepEqual(pages.codeRange(1), [0, 0]);
    assert.deepEqual(pages.codeRange(2), [0, 1], 'the other page keeps its range');
});

test('the table reads and writes the same bytes after the memory grows', ()=>{
    const { layout, memory, pages } = machine();
    pages.markCode(0x41000, 16);
    const before = memory.buffer;
    memory.grow(1);
    assert.equal(before.byteLength, 0, 'growing detached the buffer the views were over');
    assert.equal(pages.get(0x41), PageFlag.HAS_CODE);
    assert.deepEqual(pages.codeRange(0x41), [0, 1]);
    pages.set(0x42, PageFlag.VOLATILE);
    const raw = new Uint8Array(memory.buffer, layout.tables + Tables.PAGE_FLAGS,
        Tables.PAGE_FLAGS_SIZE);
    assert.equal(raw[0x42], PageFlag.VOLATILE, 'the write reached the grown memory');
    new DataView(memory.buffer).setUint32(layout.tables + Tables.STALE_LOW, ~0x41008, true);
    new DataView(memory.buffer).setUint32(layout.tables + Tables.STALE_END, 0x4100c, true);
    assert.equal(pages.staleAddress(), 0x41008);
    assert.equal(pages.staleSize(), 4);
    pages.clearStale();
    assert.equal(pages.staleSize(), 0, 'nothing once looked at');
});

test('two threads changing one page at once lose neither\'s flag nor its granules', async()=>{
    const { Worker } = await import('node:worker_threads');
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16 });
    const size = pagesFor(layout, tablesSize(layout));
    const memory = new WebAssembly.Memory({ initial: size, maximum: size, shared: true });
    const pages = createPageTable(memory, layout);
    const PAGE = 0x40;
    const MS = 300;
    // Both start together (the word) and go on for the same time: each sets a
    // flag of its own on the page and clears it again, the other thread doing
    // the same with another flag, and one that finds its flag gone right after
    // setting it lost it to the other's write. Each widens one end of the
    // page's code range as it goes.
    const start = new Int32Array(new SharedArrayBuffer(8));
    const other = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.pages).then(({ PageFlag, createPageTable })=>{
            const pages = createPageTable(workerData.memory, workerData.layout);
            Atomics.store(workerData.start, 0, 1);
            Atomics.notify(workerData.start, 0);
            Atomics.wait(workerData.start, 1, 0);
            let lost = 0;
            const until = performance.now() + workerData.ms;
            for (let turn = 0; performance.now() < until; turn++)
            {
                pages.set(workerData.page, PageFlag.VOLATILE);
                lost += (pages.get(workerData.page) & PageFlag.VOLATILE) === 0 ? 1 : 0;
                pages.clear(workerData.page, PageFlag.VOLATILE);
                pages.markCode(workerData.page * 4096 + 0xf00 - (turn & 0x7f), 1);
            }
            parentPort.postMessage(lost);
        });
    `, { eval: true, workerData: { pages: new URL('./pages.js', import.meta.url).href, memory,
        layout, ms: MS, page: PAGE, start } });
    const done = new Promise(resolve=>other.once('message', resolve));
    while (Atomics.load(start, 0) === 0)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    Atomics.store(start, 1, 1);
    Atomics.notify(start, 1);
    let lost = 0;
    const until = performance.now() + MS;
    for (let turn = 0; performance.now() < until; turn++)
    {
        pages.set(PAGE, PageFlag.CLOSED);
        lost += (pages.get(PAGE) & PageFlag.CLOSED) === 0 ? 1 : 0;
        pages.clear(PAGE, PageFlag.CLOSED);
        pages.markCode(PAGE * 4096 + 0x100 + (turn & 0x7f), 1);
    }
    const lostThere = await done;
    await other.terminate();
    assert.equal(lost, 0, 'this thread\'s flag');
    assert.equal(lostThere, 0, 'the other\'s');
    assert.equal(pages.get(PAGE) & PageFlag.HAS_CODE, PageFlag.HAS_CODE);
    // Granules of 32 bytes: 0x100 is the 9th, 0xf00 the 121st.
    assert.deepEqual(pages.codeRange(PAGE), [0x100 >>> 5, (0xf00 >>> 5) + 1]);
});

test('no page\'s mark is lost once its loop is hot, on Safari\'s engine too', async()=>{
    // The tables of one process after another, each beside the last, with time between for the
    // engine to compile the loop for good; a space's addresses, whose page may be a fraction to it.
    const frames = 16384;
    const memory = new WebAssembly.Memory({ initial: 512, maximum: 65536, shared: true });
    /** Pages of a table that `change` left without `bit` as `want` has it.
     * @param {number} was @param {number} bit @param {number} want
     * @param {(pages: ReturnType<typeof createPageTable>) => void} change */
    const wrong = async(was, bit, want, change)=>{
        const lost = [];
        for (let round = 0; round < 16; round++)
        {
            const layout = ownLayout({ ramSize: 0x40000000, ramBase: 0, bits: 64, space: 2 ** 33,
                stateAt: 0x200000 + 0x20000 * (round % 6) });
            const flags = new Uint8Array(memory.buffer, pageFlagsAt(layout), frames * 16);
            const pages = createPageTable(memory, layout);
            flags.fill(was);
            change(pages);
            lost.push(flags.reduce((count, flag)=>count + ((flag & bit) === want ? 0 : 1), 0));
            await new Promise(next=>setTimeout(next, 20));
        }
        return lost;
    };
    const none = new Array(16).fill(0);
    const { INACCESSIBLE, WATCH } = PageFlag;
    assert.deepEqual(await wrong(0, INACCESSIBLE, INACCESSIBLE, pages=>{
        for (let frame = 0; frame < frames; frame++)
        {
            pages.markRange(frame * 0x10000, 0x10000, INACCESSIBLE);
        }
    }), none, 'marked');
    assert.deepEqual(await wrong(0xff, INACCESSIBLE, 0, pages=>{
        for (let frame = 0; frame < frames; frame++)
        {
            pages.clearRange(frame * 0x10000, 0x10000, INACCESSIBLE);
        }
    }), none, 'cleared');
    assert.deepEqual(await wrong(0, WATCH, WATCH, pages=>{
        for (let page = 0; page < frames * 16; page++)
        {
            pages.set(page, WATCH);
        }
    }), none, 'set alone');
});

test('a range of pages is marked and cleared whole, and nothing beside it', ()=>{
    const { memory, layout, pages } = machine();
    const flags = new Uint8Array(memory.buffer, pageFlagsAt(layout), 64);
    for (let first = 0; first < 12; first++)
    {
        for (let count = 1; count < 14; count++)
        {
            const inside = (/** @type {number} */ page)=>page >= first && page < first + count;
            flags.fill(PageFlag.WATCH);
            pages.markRange(first * 4096, count * 4096, PageFlag.INACCESSIBLE);
            flags.forEach((flag, page)=>assert.equal(flag, PageFlag.WATCH
                | (inside(page) ? PageFlag.INACCESSIBLE : 0), `${first}+${count}: ${page}`));
            flags.fill(0xff);
            pages.clearRange(first * 4096, count * 4096, PageFlag.WATCH);
            flags.forEach((flag, page)=>assert.equal(flag, inside(page) ? 0xff & ~PageFlag.WATCH
                : 0xff, `${first}+${count}: ${page}`));
        }
    }
});
