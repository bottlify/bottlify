/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A stored region looked at over the guest's bytes where they lie: what the look reads is what
 * the host's `read` answers, it copies nothing where no other thread writes the code, and where
 * one may, what it keeps is what it hashed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { formRegion, hashRegion } from '../region.js';
import { laneText, lanesAre, lanesNumber, mixLanes, startLanes } from '../region-hash.js';
import { machine, piece, random } from '../testing/seeded-pieces.js';
import { createCodeWrites } from './code-writes.js';
import { FRAME_CHECK } from '@bottlify/cellar';
import { mmuAt, ownLayout, pageFlagsAt, pagesFor, tablesSize } from './layout.js';
import { PageFlag } from './pages.js';
import { sharedCodeBytes } from './shared-code.js';
import { baseState } from './state.js';
import { summaryOf } from './summary.js';
import { regionOfSummary, sourcesOf, startAt, startsOf } from './standing-region.js';
import { memoryTranslationStore } from './cache.js';

const CODE = 0x2000, RAM = 1 << 20;

/** A runtime's base over a memory of its own. @param {number} executors */
function based(executors){
    const layout = ownLayout({ ramSize: RAM, hashSlots: 1 << 16 });
    const at = pagesFor(layout, tablesSize(layout)) * 65536;
    const pages = Math.ceil((at + sharedCodeBytes(2)) / 65536);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const ram = new Uint8Array(memory.buffer, layout.ramBase, RAM);
    let reads = 0;
    const base = baseState({ memory, layout, imports: { trap: ()=>0, rdtsc: ()=>0 },
        config: executors > 1 ? { sharedCode: { at, index: 0 } } : {},
        read: address=>{
            reads++;
            return ram[address] ?? 0;
        } });
    return { base, layout, memory, ram, reads: ()=>reads };
}

/** A region of a loop, as a record says it. @param {(address: number) => number} read */
function recordOf(read){
    const full = formRegion(read, CODE, {});
    return { full, summary: summaryOf(full, 0) };
}

test('a look over the guest\'s bytes reads what the host\'s read answers', ()=>{
    const { base, layout, memory, ram, reads } = based(1);
    const next = random(11);
    for (let i = 0; i < RAM; i++)
    {
        ram[i] = next() * 256;
    }
    // A page not to be read here is the host's to answer.
    const closed = 0x5000 / 4096;
    new Uint8Array(memory.buffer)[pageFlagsAt(layout) + closed] |= PageFlag.INACCESSIBLE;
    new Uint32Array(memory.buffer)[mmuAt(layout) / 4] |= FRAME_CHECK;
    for (let look = 0; look < 40; look++)
    {
        const now = base.readsHere();
        for (let run = 0; run < 20; run++)
        {
            const from = Math.floor(next() * (RAM + 8192));
            for (let at = from; at < from + 40; at++)
            {
                assert.equal(now(at), ram[at] ?? 0, `at 0x${at.toString(16)}`);
            }
        }
    }
    const before = reads();
    const now = base.readsHere();
    for (let at = 0x3000; at < 0x5000; at++)
    {
        now(at);
    }
    assert.equal(reads(), before, 'the bytes there are read without the host');
    now(closed * 4096);
    assert.equal(reads(), before + 1, 'the closed page is asked of it');
});

test('where another executor may write the code, a region keeps the bytes that were hashed', ()=>{
    for (const executors of [1, 2])
    {
        const { base, ram } = based(executors);
        ram.set(piece(5, 40, 3).code, CODE);
        const { full, summary } = recordOf(base.read);
        assert.equal(base.copiesCode !== undefined, executors > 1);
        const was = sourcesOf(summary, base.bytesAt);
        const { copiesCode } = base;
        // The other text is there as soon as the last span is copied.
        let left = was.length;
        const copy = copiesCode && ((/** @type {number} */ start, /** @type {number} */ end)=>{
            const bytes = copiesCode(start, end);
            if (--left === 0)
            {
                ram.set(piece(6, 41, 4).code, CODE);
            }
            return bytes;
        });
        const region = regionOfSummary(CODE, full.hash, summary, { read: base.read,
            now: base.readsHere(), copy, formable: ()=>true, form: ()=>full });
        assert.notEqual(region, null);
        assert.deepEqual(region?.sources, executors > 1 ? was : undefined);
        // And one of other bytes is refused either way.
        ram[CODE + 1] ^= 0xff;
        assert.equal(regionOfSummary(CODE, full.hash, summary, { read: base.read,
            now: base.readsHere(), copy: copiesCode, formable: ()=>true, form: ()=>full }), null);
    }
});

test('a look at a stored region copies none of its code', async()=>{
    const { base, ram } = based(1);
    ram.set(piece(5, 40, 3).code, CODE);
    const { full, summary } = recordOf(base.read);
    const from = { read: base.read, copy: base.copiesCode, formable: ()=>true, form: ()=>full };
    const look = (/** @type {typeof base.copiesCode} */ copy)=>bytesPerCall(()=>{
        regionOfSummary(CODE, full.hash, summary, { ...from, now: base.readsHere(), copy });
    });
    const [bare, copied] = [await look(base.copiesCode), await look(base.bytesAt)];
    assert.ok(bare + 150 < copied, `${bare} bytes a look, ${copied} with its code copied`);
});

/** `createCodeWrites` with nothing running. @param {ReturnType<typeof based>['base']} base */
function writesOver(base){
    const none = new Set();
    return createCodeWrites({ ...base, byPage: new Map(), counts: { invalidations: 0,
        queueDrops: 0 }, candidates: { forget: ()=>0 }, hotWaits: { leftOn(){} },
    watched: ()=>true, unpublish(){},
    bringsIn: none, readsFaulted: none, stackCodeSeen: none, stackPages: none,
    untestedFrom: new Map() });
}

test('a region in flight is written when any byte forming looked at is, past its blocks too', ()=>{
    for (const executors of [1, 2])
    {
        const { base, ram } = based(executors);
        const next = random(17);
        ram.fill(0xf4);
        // mov ecx, 9; L: call F; dec ecx; jnz L; hlt. F: a callee that loops, so none formed in.
        ram.set([0xb9, 9, 0, 0, 0, 0xe8, 0xf6, 0, 0, 0, 0x49, 0x75, 0xf8, 0xf4], CODE);
        ram.set([0xba, 3, 0, 0, 0, 0x4a, 0x75, 0xfd, 0x83, 0xc0, 1, 0xc3], CODE + 0x100);
        const { full, summary } = recordOf(base.read);
        const writes = writesOver(base);
        const region = /** @type {import('./summary.js').SummedRegion} */ (regionOfSummary(CODE,
            full.hash, summary, { read: base.read, now: base.readsHere(), copy: base.copiesCode,
                formable: ()=>true, form: ()=>full }));
        assert.equal(writes.regionWritten(region), false);
        let past = 0;
        const looked = new Set();
        for (const { start, bytes } of sourcesOf(summary, base.bytesAt))
        {
            for (let at = start; at < start + bytes.length; at++)
            {
                looked.add(at);
                const change = 1 + Math.floor(next() * 255);
                ram[at] ^= change;
                assert.equal(writes.regionWritten(region), true, `at 0x${at.toString(16)}`);
                past += Number(hashRegion(base.read, full) === full.hash);
                ram[at] ^= change;
            }
        }
        // The hash of its code alone says nothing of these.
        assert.ok(past > 0, 'nothing was read past its blocks');
        for (let i = 0; i < 200; i++)
        {
            const at = CODE + Math.floor(next() * 0x300);
            const was = ram[at];
            ram[at] ^= 0x5a;
            assert.equal(writes.regionWritten(region), looked.has(at), `at 0x${at.toString(16)}`);
            ram[at] = was;
        }
    }
});

test('a stamp moves when any of its pages is written, and no write takes it back', ()=>{
    const { base } = based(1);
    const writes = writesOver(base);
    const next = random(3);
    const pages = [2, 3, 7, 9];
    let last = writes.stamp(pages);
    for (let i = 0; i < 200; i++)
    {
        const page = Math.floor(next() * 12);
        writes.invalidatePage(page);
        const now = writes.stamp(pages);
        assert.equal(now > last, pages.includes(page), `page ${page}`);
        assert.ok(now >= last);
        last = now;
    }
});

test('what a stored region covers is read from its summary, with no list made of it', ()=>{
    const { base, ram } = based(1);
    ram.set(piece(5, 40, 3).code, CODE);
    const { full, summary } = recordOf(base.read);
    const stands = /** @type {import('./summary.js').SummedRegion & { starts: any }} */ (
        regionOfSummary(CODE, full.hash, summary, { read: base.read, formable: ()=>true,
            form: ()=>full }));
    const startsIn = (/** @type {import('./summary.js').SummedRegion} */ region)=>
        Array.from({ length: startsOf(region) }, (_, i)=>startAt(region, i));
    assert.ok(full.entries.length > 1);
    assert.deepEqual(startsIn(stands), full.entries);
    assert.equal(stands.starts, null, 'its list was made');
    assert.deepEqual(startsIn(full), full.entries);
});

test('a region the store holds is published with no list of its pages made', async()=>{
    const store = memoryTranslationStore();
    const { code } = piece(3, 40, 7);
    const run = async()=>{
        const m = machine({ store, bundleId: 'test' });
        m.write(0x2000, code);
        m.runtime.noteHot(0x2000, 0, 64);
        for (let turn = 0; turn < 40 && m.runtime.entryOf(0x2000) < 0; turn++)
        {
            await m.runtime.translatePending();
        }
        assert.ok(m.runtime.entryOf(0x2000) >= 0);
        return m;
    };
    const first = await run();
    await first.runtime.flush();
    // What stands for a stored region, by one of them.
    const region = formRegion(at=>code[at - 0x2000] ?? 0xf4, 0x2000, {});
    const standing = /** @type {any} */ (regionOfSummary(0x2000, region.hash,
        summaryOf(region, 0), { read: at=>code[at - 0x2000] ?? 0xf4, formable: ()=>true,
            form: ()=>region }));
    const pages = /** @type {PropertyDescriptor} */ (
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(standing), 'pages'));
    let lists = 0;
    Object.defineProperty(Object.getPrototypeOf(standing), 'pages', { ...pages, get(){
        lists++;
        return pages.get?.call(this);
    } });
    try
    {
        assert.deepEqual([...standing.pages], [2]);
        assert.equal(lists, 1, 'it counts');
        const second = await run();
        assert.equal(second.runtime.diagnostics().cacheHits, 1);
        assert.equal(lists, 1);
    }
    finally
    {
        Object.defineProperty(Object.getPrototypeOf(standing), 'pages', pages);
    }
});

test('a hash is told from its lanes as from its text, a look\'s number moves with a byte', ()=>{
    const next = random(23);
    /** @param {Uint8Array} bytes */
    const mixed = bytes=>{
        startLanes();
        bytes.forEach(mixLanes);
        return laneText(2) + laneText(0);
    };
    const seen = new Set();
    for (let round = 0; round < 300; round++)
    {
        const bytes = Uint8Array.from({ length: 1 + Math.floor(next() * 40) },
            ()=>Math.floor(next() * 256));
        const text = mixed(bytes);
        assert.equal(lanesAre(text), true, text);
        const number = lanesNumber();
        assert.ok(Number.isSafeInteger(number) && number >= 0, `${number}`);
        seen.add(number);
        // One digit of it another, or more of them.
        const at = Math.floor(next() * 16);
        const other = ((parseInt(text[at], 16) + 1 + Math.floor(next() * 15)) % 16).toString(16);
        assert.equal(lanesAre(text.slice(0, at) + other + text.slice(at + 1)), false);
        assert.equal(lanesAre(`${text}0`), false);
        bytes[Math.floor(next() * bytes.length)] ^= 1 + Math.floor(next() * 255);
        mixed(bytes);
        assert.notEqual(lanesNumber(), number);
    }
    assert.ok(seen.size > 295, `${seen.size} numbers of 300`);
});
