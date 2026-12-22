/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODE_WRITE_SLOTS, SHARED_CODE_BYTES, SharedSwitch, createSharedCode }
    from './shared-code.js';
import { PAGE, Tables, frameTableOf, nullFrameOf, ownLayout, pageFlagsAt, pagesFor, tablesSize }
    from './layout.js';
import { createMemory, mapFrame, markFrameClosed } from '@bottlify/cellar';
import { createCodeWrites } from './code-writes.js';
import { createCorkRuntime } from './runtime.js';
import { PageFlag, readableFrameOffset } from './pages.js';
import { unpackRegion } from './cache.js';
import { keyOf } from './entries.js';

/** A shared memory with room for the record at its start. */
const memory = ()=>new WebAssembly.Memory({ initial: Math.ceil(SHARED_CODE_BYTES / PAGE),
    maximum: Math.ceil(SHARED_CODE_BYTES / PAGE), shared: true });

/** The run's memory, whose identities the executors' threads are: one a runtime the file
 * makes, none given back. */
const run = await createMemory({ memory: { hot: 4 << 20 }, threads: 128 });

/**
 * Executor `index`'s view of the record at the start of `m`, as its own thread.
 *
 * @param {WebAssembly.Memory} m @param {number} index
 */
const executor = (m, index)=>createSharedCode(m, 0, index, run.identities.join());

test('the runtime reuses its journal reader even on empty slices', ()=>{
    const shared = executor(memory(), 0);
    const readers = new Set();
    const { takeCodeWrites } = createCodeWrites({ codeShared: {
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
    assert.equal(a.takeWrites(4096, 4, out), 1);
    assert.deepEqual(out, [1, 4], 'past the count the list is as it was');
    assert.equal(a.takeWrites(4096, 4, out), 0, 'a clean page: none');
    assert.equal(out.length, 2, 'the list keeps its room');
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

test('each executor reads the stores into code the others met, in order, and not its own', ()=>{
    const m = memory();
    const [a, b, c] = [0, 1, 2].map(index=>executor(m, index));
    a.publish(0x1000, 4);
    b.publish(0x2000, 8);
    a.publish(0x3000, 1);
    /** @param {ReturnType<typeof createSharedCode>} who */
    const read = who=>{
        /** @type {number[][]} */
        const seen = [];
        who.take((address, size)=>seen.push([address, size]));
        return seen;
    };
    assert.deepEqual(read(c), [[0x1000, 4], [0x2000, 8], [0x3000, 1]]);
    assert.deepEqual(read(b), [[0x1000, 4], [0x3000, 1]]);
    assert.deepEqual(read(a), [[0x2000, 8]]);
    assert.deepEqual(read(a), [], 'nothing new');
    // One that joins later reads only what was written after it.
    const d = executor(m, 3);
    b.publish(0x4000, 2);
    assert.deepEqual(read(d), [[0x4000, 2]]);
});

test('a reader the ring lapped is told everything went', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    for (let i = 0; i <= CODE_WRITE_SLOTS; i++)
    {
        a.publish(i * 16, 1);
    }
    /** @type {number[][]} */
    const seen = [];
    b.take((address, size)=>seen.push([address, size >>> 0]));
    assert.deepEqual(seen, [[0, 0xffffffff]]);
    a.publish(0x5000, 4);
    seen.length = 0;
    b.take((address, size)=>seen.push([address, size]));
    assert.deepEqual(seen, [[0x5000, 4]], 'and goes on from there');
});

test('the journal says how many pages a window of its writes lay on, and how far a reader fell'
    + ' behind', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    // Three in four on one page, the rest on eight others; then half a window more.
    for (let i = 0; i < CODE_WRITE_SLOTS * 1.5; i++)
    {
        a.publish(i % 4 !== 0 ? 0x5000 + i % 4096 : 0x10000 + (i / 4 % 8) * 4096, 1);
        if (i === 99 || i === 1099)
        {
            b.take(()=>{});
        }
    }
    b.take(()=>{});
    b.take(()=>{});
    assert.deepEqual(a.journal(), { writes: 1.5 * CODE_WRITE_SLOTS, windows: 1, pages: 9,
        mostPages: 9, busiest: 0.75 * CODE_WRITE_SLOTS, readings: 0, waiting: 0, mostWaiting: 0,
        records: CODE_WRITE_SLOTS, pagesNow: 9 });
    const { readings, waiting, mostWaiting } = b.journal();
    assert.deepEqual([readings, waiting, mostWaiting], [3, 1.5 * CODE_WRITE_SLOTS,
        1.5 * CODE_WRITE_SLOTS - 1100], 'a look that finds none is no reading');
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
    // The ring is untouched by either.
    a.publish(0x1000, 4);
    /** @type {number[][]} */
    const seen = [];
    b.take((address, size)=>seen.push([address, size]));
    assert.deepEqual(seen, [[0x1000, 4]]);
});

test('a store past 4 GiB reaches the other executors whole', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    a.publish(2 ** 33 + 0x1230, 8);
    /** @type {number[][]} */
    const seen = [];
    b.take((address, size)=>seen.push([address, size]));
    assert.deepEqual(seen, [[2 ** 33 + 0x1230, 8]]);
});

test('an executor\'s second runtime over the record opens it: nothing another executor wrote is'
    + ' dropped', ()=>{
    // A process's executor with a low block runs two runtimes over one record; the second made
    // the journal again, and the first lost a store another executor had published.
    const m = memory();
    const image = executor(m, 0);
    const other = executor(m, 1);
    other.publish(0x1000, 4);
    const low = createSharedCode(m, 0, 0, run.identity);
    other.publish(0x2000, 4);
    /** @param {ReturnType<typeof createSharedCode>} who */
    const read = who=>{
        /** @type {number[][]} */
        const seen = [];
        who.take((address, size)=>seen.push([address, size]));
        return seen;
    };
    assert.deepEqual(read(image), [[0x1000, 4], [0x2000, 4]]);
    assert.deepEqual(read(low), [[0x2000, 4]], 'the low runtime reads from its own start');
});

function sharedRuntimes(layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16 }),
    blockProfile = false, more = {})
{
    const profile = blockProfile ? Tables.BLOCK_PROFILE_SIZE : 0;
    const at = pagesFor(layout, tablesSize(layout) + profile) * PAGE;
    const initial = Math.ceil((at + SHARED_CODE_BYTES) / PAGE);
    const ram = new WebAssembly.Memory({ initial, maximum: initial, shared: true });
    const bytes = new Uint8Array(ram.buffer, layout.ramBase);
    const view = new DataView(ram.buffer);
    const [a, b] = [0, 1].map(index=>createCorkRuntime({
        memory: ram, layout,
        read: address=>bytes[readableFrameOffset(view, layout, address, 1) ?? -1] ?? 0,
        config: { ...more, blockProfile,
            sharedCode: { at, index, identity: run.identities.join() } },
        imports: { trap: ()=>0, rdtsc: ()=>0 },
    }));
    return { a, b, bytes, ram, layout, at };
}

test('closing a page under flat addressing replaces old reads on every executor', async()=>{
    const { a, b, bytes, ram, layout } = sharedRuntimes();
    const entry = 0x100000;
    bytes.set([0xa1, 0x00, 0x10, 0x04, 0, 0xf4], entry);
    const translate = async()=>{
        b.noteHot(entry);
        b.noteHot(entry);
        await b.translatePending();
        assert.ok(b.entryOf(entry) >= 0);
    };
    assert.ok(a.framesWritten && a.readsChecked && b.readsChecked);
    await translate();
    assert.equal(b.readsChecked(), false);
    const table = frameTableOf(ram, layout);
    const empty = nullFrameOf(layout);
    a.pages.markRange(0x41000, 4096, PageFlag.INACCESSIBLE);
    markFrameClosed(table, empty, 4, true);
    a.framesWritten(4, 5);
    b.takeCodeWrites();
    assert.equal(a.readsChecked(), true);
    assert.equal(b.readsChecked(), true);
    assert.equal(b.entryOf(entry), -1);
    assert.equal(b.diagnostics().framesMapped, false);
    await translate();
    b.takeCodeWrites();
    assert.ok(b.entryOf(entry) >= 0, 'a repeated notification keeps the replacement');
    mapFrame(table, empty, 7, 0x90000);
    a.framesWritten(7, 8);
    b.takeCodeWrites();
    assert.equal(b.diagnostics().framesMapped, true);
    assert.equal(b.readsChecked(), false, 'the frame table now checks the closed page');
    assert.equal(b.entryOf(entry), -1);
});

test('shared stores replace the page without keeping a comparison copy', async()=>{
    const { a, b, bytes } = sharedRuntimes();
    const entry = 0x100000;
    bytes[entry] = 0xf4;
    for (const local of [true, false])
    {
        b.noteHot(entry);
        b.noteHot(entry);
        await b.translatePending();
        assert.ok(b.entryOf(entry) >= 0);
        assert.equal(b.diagnostics().stateBytes?.sources, 0);
        if (local)
        {
            b.stored(entry + 0x800, 4);
        }
        else
        {
            a.codeWritten(entry + 0x800, 4);
            b.takeCodeWrites();
        }
        assert.equal(b.entryOf(entry), -1);
        assert.equal(b.diagnostics().codePageCopies, 0);
        assert.equal(b.diagnostics().stateBytes?.codePages, 0);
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

test('a lapped journal drops the regions whose bytes changed and keeps the rest', async()=>{
    const { a, b, bytes } = sharedRuntimes();
    // Two regions on pages of their own: one rewritten while the reader was lapped.
    const kept = 0x100000;
    const written = 0x102000;
    bytes[kept] = 0xf4;
    bytes[written] = 0xf4;
    for (const entry of [kept, written])
    {
        b.noteHot(entry);
        b.noteHot(entry);
    }
    await b.translatePending();
    assert.ok(b.entryOf(kept) >= 0 && b.entryOf(written) >= 0);
    bytes[written] = 0xc3;
    for (let i = 0; i <= CODE_WRITE_SLOTS; i++)
    {
        a.codeWritten(written, 1);
    }
    b.takeCodeWrites();
    assert.equal(b.entryOf(written), -1, 'the region whose byte changed goes');
    assert.ok(b.entryOf(kept) >= 0, 'the region whose bytes are as formed stays');
    assert.equal(b.diagnostics().invalidations, 1);
    const { ms, longestMs, journal, ...laps } = /** @type {any} */ (b.diagnostics()).journalLaps;
    assert.deepEqual(laps, { laps: 1, checked: 2, dropped: 1 });
    assert.ok(ms > 0 && ms === longestMs, 'its one lap timed');
    assert.deepEqual([journal.readings, journal.mostWaiting], [1, CODE_WRITE_SLOTS + 1]);
    assert.equal(/** @type {any} */ (a.diagnostics()).journalLaps.laps, 0, 'its own writes');
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a lap with every region's record on the disk drops the changed ones alone, ${bits}-bit`,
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
            rewritten.forEach(at=>{
                bytes[at + 1] ^= 0x80;
            });
            read = 0;
            for (let i = 0; i <= CODE_WRITE_SLOTS; i++)
            {
                a.codeWritten(starts[0], 1);
            }
            b.takeCodeWrites();
            assert.deepEqual(starts.filter(at=>b.entryOf(at) < 0), rewritten);
            assert.equal(read, 0, 'the store was not asked');
            const { laps, checked, dropped } = /** @type {any} */ (b.diagnostics()).journalLaps;
            assert.deepEqual([laps, checked, dropped], [1, 30, rewritten.length]);
        });
}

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
        const observer = createSharedCode(ram, at, 2, run.identities.join());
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
        assert.deepEqual(written.slice(0, a.takeWrites(base, 4, written)), [base / 4096]);
        assert.deepEqual(written.slice(0, a.takeWrites(base, 4, written)), []);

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

/**
 * Two runtimes of a process on one memory and one store, the second reaching it as an
 * executor's relay does (sharing no compiled module); `place(entry, i)` writes a small
 * region at `entry`.
 *
 * @param {32 | 64} bits @param {object[]} configs  each runtime's own settings
 */
const executorPair = (bits, configs)=>{
    const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16, bits });
    const at = pagesFor(layout, tablesSize(layout)) * PAGE;
    const initial = Math.ceil((at + SHARED_CODE_BYTES) / PAGE);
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
                sharedCode: { at, index, identity: run.identities.join() }, ...configs[index] },
            imports: { trap: ()=>0, rdtsc: ()=>0 },
        }));
    /** @param {number} entry @param {number} i */
    const place = (entry, i)=>bytes.set([0x05, i, 0, 0, 0, 0x35, 7, 0, 0, 0, 0xf4], entry);
    return { a, b, records, read, failing, at, ram, place };
};

/**
 * `executorPair` run over the same 40 small regions until each has them relinked or
 * `turns` are out.
 *
 * @param {32 | 64} bits @param {object[]} configs @param {number} [turns]
 */
const relinkPair = async(bits, configs, turns = 50)=>{
    const { a, b, records, read, at, ram, place } = executorPair(bits, configs);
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

    test(`an executor that never relinks takes the modules another relinked, ${bits}-bit`,
        async()=>{
            // Doom 3's engine thread never came to a relink of its own, and so never looked
            // for the worker executor's: both held a copy of the same code.
            const { a, b, entries } = await relinkPair(bits, [{}, { relinkAfter: 0 }]);
            const [one, other] = [a.diagnostics(), b.diagnostics()];
            assert.equal(other.relinks, 0);
            assert.equal(other.relinked, entries.length);
            assert.equal(other.adopted, entries.length);
            assert.ok((other.adoptions ?? 0) >= 1);
            assert.equal(other.heldBytes, one.relinkBytes, 'the same modules, held once more');
            assert.equal(other.adoptedBytes, other.heldBytes, 'all of them another\'s');
        });

    test(`an executor that meets new code all the time relinks its own when another relinks,`
        + ` ${bits}-bit`, async()=>{
        // Doom 3's second executor never came to a quiet stretch of its own: it held 482
        // batch modules of its own code while the first, relinking, held 29.
        const { a, b, place } = executorPair(bits, [{}, { relinkQuiet: 2 ** 30 }]);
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
        const initial = Math.ceil((at + SHARED_CODE_BYTES) / PAGE);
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
                sharedCode: { at, index: 0, identity: run.identities.join() } },
            imports: { trap: ()=>0, rdtsc: ()=>0 },
        });
        createSharedCode(ram, at, 1, run.identities.join()).markForming(keyOf(entry, 0));
        for (const [ms, formed] of /** @type {const} */ ([[60_000, false], [0, true]]))
        {
            const one = runtime(ms);
            one.noteHot(entry);
            one.noteHot(entry);
            await one.translatePending();
            assert.equal(one.entryOf(entry) >= 0, formed);
            assert.equal(one.diagnostics().formingElsewhere, formed ? 0 : 1);
        }
    });
}
