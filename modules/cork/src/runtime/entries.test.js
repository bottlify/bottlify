/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { random } from '../testing/sequences.js';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { ANY_TOP, createEntries, nextSlot, slotOf } from './entries.js';
import { Tables } from './layout.js';

const fn = ()=>0;

test('an entry is found by its address and answers its function and label', ()=>{
    const entries = createEntries();
    const a = entries.add(0x1000, fn, 0);
    const b = entries.add(0x1010, fn, 1);
    assert.notEqual(a, b);
    assert.equal(entries.entryOf(0x1000), a);
    assert.equal(entries.entryOf(0x1010), b);
    assert.equal(entries.entryOf(0x1004), -1);
    assert.deepEqual(entries.at(b),
        { eip: 0x1010, fn, label: 1, page: 1, top: 8, table: -1, slot: -1, empty: 0, heat: 0 });
    assert.equal(entries.count(), 2);
    assert.equal(entries.add(0x1000, ()=>1, 5), a, 'an address already mapped keeps its entry');
    assert.equal(entries.at(a).label, 0);
});

test('removing a page drops every entry in it and no other', ()=>{
    const entries = createEntries();
    const a = entries.add(0x1000, fn, 0);
    entries.add(0x1ffc, fn, 1);
    const c = entries.add(0x2000, fn, 0);
    assert.equal(entries.removePage(1), 2);
    assert.equal(entries.entryOf(0x1000), -1);
    assert.equal(entries.entryOf(0x1ffc), -1);
    assert.equal(entries.entryOf(0x2000), c);
    assert.equal(entries.count(), 1);
    assert.throws(()=>entries.at(a), /not live/);
    assert.equal(entries.removePage(1), 0, 'nothing left there');
    entries.remove(c);
    assert.equal(entries.count(), 0);
    entries.remove(c);
    assert.equal(entries.count(), 0, 'removing twice changes nothing');
});

test('an entry compiled for an x87 top is found at that top, or under any top', ()=>{
    const entries = createEntries();
    const any = entries.add(0x1000, fn, 0);
    const seven = entries.add(0x2000, fn, 0, 7);
    assert.equal(entries.entryOf(0x1000, 3), any, 'indifferent to the top');
    assert.equal(entries.entryOf(0x2000, 7), seven);
    assert.equal(entries.entryOf(0x2000, 0), -1, 'compiled for another top');
    assert.equal(entries.isSpecialised(0x2000), true);
    assert.equal(entries.isSpecialised(0x1000), false);
    const zero = entries.add(0x2000, fn, 1, 0);
    assert.notEqual(zero, seven);
    assert.equal(entries.entryOf(0x2000, 0), zero);
    entries.remove(seven);
    assert.equal(entries.entryOf(0x2000, 7), -1);
    assert.equal(entries.entryOf(0x2000, 0), zero);
});

test('an entry just found is found again, and an add or a removal there is seen', ()=>{
    // The interpreter stops where it finds an entry and the host asks for the
    // same one next: the second answer is kept, and has to change with the map.
    const entries = createEntries();
    const any = entries.add(0x3000, fn, 0);
    assert.equal(entries.entryOf(0x3000, 5), any);
    assert.equal(entries.entryOf(0x3000, 5), any, 'asked again at once');
    const five = entries.add(0x3000, fn, 1, 5);
    assert.equal(entries.entryOf(0x3000, 5), five, 'one for the top alone comes first');
    assert.equal(entries.entryOf(0x3000, 4), any, 'another top still has the one for any');
    entries.remove(five);
    assert.equal(entries.entryOf(0x3000, 5), any);
    entries.removePage(3);
    assert.equal(entries.entryOf(0x3000, 5), -1, 'nor one kept past its page');
    assert.equal(entries.entryOf(0x3000, 4), -1);
});

/** A memory with room for the hash at its start. */
function hashed(){
    const memory = new WebAssembly.Memory({
        initial: Math.ceil(Tables.HASH_SLOTS * Tables.HASH_SLOT / 65536) + 1,
    });
    const hashBase = 16;
    const entries = createEntries({ memory, hashBase });
    const view = ()=>new DataView(memory.buffer);
    /** The slot translated code would find for an address, by its own probe. */
    const probe = (/** @type {number} */ eip)=>{
        let slot = slotOf(eip);
        for (let n = 1; ; n++)
        {
            const at = hashBase + slot * Tables.HASH_SLOT;
            const key = view().getUint32(at, true);
            if (key === eip)
            {
                return {
                    n, table: view().getUint32(at + 4, true), label: view().getUint16(at + 8, true),
                    top: view().getUint8(at + 10),
                };
            }
            if (key === 0)
            {
                return null;
            }
            slot = nextSlot(slot, n, Tables.HASH_SLOTS - 1);
        }
    };
    return { entries, probe };
}

test('add writes the slot the emitter\'s formula reads; remove leaves a tombstone', ()=>{
    const { entries, probe } = hashed();
    const a = entries.add(0x401000, fn, 3, 8, 17);
    assert.deepEqual(probe(0x401000), { n: 1, table: 17, label: 3, top: 8 });
    assert.equal(entries.hashed(), 1);
    entries.add(0x402000, fn, 0, 5, 18);
    assert.deepEqual(probe(0x402000), { n: 1, table: 18, label: 0, top: 5 });
    assert.equal(entries.add(0x403000, fn, 0), entries.entryOf(0x403000),
        'an entry without a table index is in the map alone');
    assert.equal(probe(0x403000), null);
    assert.equal(entries.hashed(), 2);
    entries.remove(a);
    assert.equal(probe(0x401000), null);
    assert.equal(entries.hashed(), 1);
    assert.deepEqual(probe(0x402000), { n: 1, table: 18, label: 0, top: 5 }, 'the other stays');
});

test('forty thousand entries are all found, and a removed one is not', ()=>{
    const { entries, probe } = hashed();
    /** @type {number[]} */
    const eips = [];
    let seed = 12345;
    while (eips.length < 40000)
    {
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
        // Code addresses cluster: mostly near one another, some far apart.
        const eip = 0x400000 + (seed % 4 === 0 ? seed >>> 8 : (seed >>> 20) * 3);
        if (!eips.includes(eip) || eips.length > 100)
        {
            eips.push(eip);
        }
    }
    const unique = [...new Set(eips)];
    const indices = unique.map((eip, i)=>entries.add(eip, fn, i & 63, 8, i));
    assert.equal(entries.hashed(), unique.length);
    let longest = 0;
    unique.forEach((eip, i)=>{
        const found = probe(eip);
        assert.ok(found, `0x${eip.toString(16)} is found`);
        assert.equal(found.table, i);
        longest = Math.max(longest, found.n);
    });
    assert.ok(longest < 256, `the longest probe is ${longest}`);
    // Removing a third leaves the rest found, through the rebuild.
    for (let i = 0; i < unique.length; i += 3)
    {
        entries.remove(indices[i]);
    }
    unique.forEach((eip, i)=>{
        const found = probe(eip);
        if (i % 3 === 0)
        {
            assert.equal(found, null);
        }
        else
        {
            assert.equal(found?.table, i);
        }
    });
    assert.equal(entries.hashed(), unique.length - Math.ceil(unique.length / 3));
});

test('a title\'s hundred thousand entries reach every part of the hash', ()=>{
    // The slot is the product's top bits: with 16 of them the slots began in the first
    // quarter of the hash only, and a title's hundred thousand entries packed it into one
    // run that every miss scanned to its end (tens of thousands of probes a transfer).
    const memory = new WebAssembly.Memory({
        initial: Math.ceil(Tables.HASH_SLOTS * Tables.HASH_SLOT / 65536) + 1,
    });
    const entries = createEntries({ memory, hashBase: 0,
        shift: 32 - Math.log2(Tables.HASH_SLOTS) });
    for (let i = 0; i < 100_000; i++)
    {
        // Block starts of a real image: 0x401000 on, a few bytes apart.
        entries.add(0x401000 + i * 7, ()=>0, 0, 0, 0);
    }
    const view = new DataView(memory.buffer);
    let last = 0;
    for (let slot = 0; slot < Tables.HASH_SLOTS; slot++)
    {
        last = view.getUint32(slot * Tables.HASH_SLOT, true) !== 0 ? slot : last;
    }
    assert.ok(last > Tables.HASH_SLOTS * 0.9, `the last slot used is ${last}`);
});

test('retable moves an entry to another function-table index, in the map and in the hash',
    ()=>{
        const memory = new WebAssembly.Memory({
            initial: Math.ceil(Tables.HASH_SLOTS * Tables.HASH_SLOT / 65536) + 1,
        });
        const entries = createEntries({ memory, hashBase: 0,
            shift: 32 - Math.log2(Tables.HASH_SLOTS) });
        const before = ()=>1;
        const after = ()=>2;
        const index = entries.add(0x401000, before, 3, 8, 17);
        entries.retable(index, after, 512);
        const entry = entries.at(index);
        assert.equal(entry.fn, after);
        assert.equal(entry.table, 512);
        assert.equal(entry.label, 3, 'the label stands');
        const at = entry.slot * Tables.HASH_SLOT;
        const view = new DataView(memory.buffer);
        assert.equal(view.getUint32(at, true), 0x401000);
        assert.equal(view.getUint32(at + 4, true), 512, 'the slot names the new index');
        assert.equal(view.getUint16(at + 8, true), 3);
    });

test('the hash is cleared at the start unless it is known zero, and then left untouched', ()=>{
    // The clear wrote every page of the hash's 12 MiB, which a memory just made
    // holds none of: a host that made the memory, or zeroed it, says so.
    const shift = 22;
    const bytes = 2 ** (32 - shift) * Tables.HASH_SLOT;
    for (const zeroed of [false, true])
    {
        const memory = new WebAssembly.Memory({ initial: Math.ceil((bytes + 64) / 65536) });
        const view = new Uint8Array(memory.buffer);
        view.fill(0x5a, 64, 64 + bytes);
        const entries = createEntries({ memory, hashBase: 64, shift, zeroed });
        assert.equal(view.subarray(64, 64 + bytes).every(byte=>byte === (zeroed ? 0x5a : 0)),
            true, zeroed ? 'left as it was' : 'cleared');
        if (!zeroed)
        {
            entries.add(0x401000, fn, 3, 8, 17);
            assert.equal(entries.hashed(), 1);
        }
    }
});

for (const [when, end] of /** @type {const} */ ([
    ['released', (/** @type {any} */ entries)=>entries.release()],
    ['said gone from the run', (/** @type {any} */ _, /** @type {any} */ thread)=>{
        thread.gone = true;
    }],
]))
{
    test(`a runtime ${when} writes nothing into the hash, which is another's by then`, async()=>{
        const run = await createMemory({ memory: { hot: 32 << 20 } });
        const memory = new WebAssembly.Memory({ initial: 1 });
        const shift = 32 - 8;
        const thread = { gone: false };
        const seen = { __proto__: run, identity: { fenced: ()=>thread.gone } };
        const entries = createEntries({ memory, hashBase: 0, shift,
            run: /** @type {any} */ (seen) });
        const indexes = Array.from({ length: 100 }, (_, i)=>entries.add(0x1000 + i, ()=>0, i,
            undefined, i));
        end(entries, thread);
        const next = new Uint8Array(memory.buffer).fill(0x5a);
        entries.add(0x2000, ()=>0, 0, undefined, 200);
        entries.retable(indexes[0], ()=>0, 201);
        // Enough taken out for the hash to be made anew.
        indexes.forEach(index=>entries.remove(index));
        assert.ok(next.every(byte=>byte === 0x5a));
        run.close();
    });
}

test('a hash written over with no slot left free fails the insert rather than probe for ever', ()=>{
    // The hash lies in the guest's own space under a growing memory: a store that
    // reached it (a stack walking off its end) leaves keys the map never put
    // there, and an open-addressed probe over a hash with no empty slot found
    // none and went round for ever, holding the engine's thread.
    const shift = 22; // the smallest hash: one block's slots
    const bytes = 2 ** (32 - shift) * Tables.HASH_SLOT;
    const memory = new WebAssembly.Memory({ initial: Math.ceil((bytes + 64) / 65536) });
    const entries = createEntries({ memory, hashBase: 64, shift });
    new Uint8Array(memory.buffer).fill(0x5a, 64, 64 + bytes);
    assert.throws(()=>entries.add(0x401000, fn, 3, 8, 17), /entry hash .* no slot/);
});

/** What the entries answer, kept the plain way: an object an entry in a Map by key.
 * @returns {any} */
function model(){
    /** @type {Map<string, any>} */
    const by = new Map();
    const key = (/** @type {number} */ eip, /** @type {number} */ top)=>`${eip}/${top}`;
    return {
        by,
        /** @param {number} eip @param {any} of */
        add(eip, of){
            const known = by.get(key(eip, of.top));
            return known ?? (by.set(key(eip, of.top), { eip, heat: 0, ...of }), null);
        },
        entryOf: (/** @type {number} */ eip, /** @type {number} */ top)=>by.get(key(eip, top))
            ?? by.get(key(eip, 8)),
        remove: (/** @type {any} */ one)=>by.delete(key(one.eip, one.top)),
        page: (/** @type {number} */ page)=>[...by.values()].filter(one=>one.eip >>> 12 === page),
    };
}

for (const where of ['spare pages', 'arrays of its own'])
{
    test(`entries in ${where} answer as an object each would, over seeded adds and removals`,
        async t=>{
            const run = await createMemory({ memory: { hot: 32 << 20 } });
            t.after(()=>run.close());
            const free = run.pages.free();
            for (const seed of [1, 2, 3, 4])
            {
                const next = random(seed);
                const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
                const memory = new WebAssembly.Memory({ initial: 4 });
                const shift = 32 - 12;
                const entries = createEntries({ memory, hashBase: 64, shift,
                    run: where === 'spare pages' ? run : undefined });
                const plain = model();
                const fns = Array.from({ length: 20 }, (_, i)=>()=>i);
                /** @type {number[]} */
                const gone = [];
                // Few addresses, so tops meet; few pages, so a page holds many.
                const eip = ()=>0x7fff0000 + pick(40) * 4096 + pick(300);
                const same = (/** @type {number} */ index, /** @type {any} */ one)=>{
                    const { slot, page, ...rest } = entries.at(index);
                    assert.deepEqual(rest, { eip: one.eip, fn: one.fn, label: one.label,
                        top: one.top, table: one.table, empty: one.empty, heat: one.heat });
                    assert.equal(page, one.eip >>> 12);
                    assert.deepEqual([entries.fnOf(index), entries.labelOf(index),
                        entries.eipOf(index), entries.topOf(index)],
                    [one.fn, one.label, one.eip, one.top]);
                    const view = new DataView(memory.buffer, 64 + slot * Tables.HASH_SLOT);
                    assert.ok(slot < 0 || (view.getUint32(0, true) === one.eip
                        && view.getUint32(4, true) === one.table
                        && view.getUint16(8, true) === one.label && view.getUint8(10) === one.top
                        && view.getUint8(11) === one.empty), 'the hash says the same');
                };
                for (let step = 0; step < 30_000; step++)
                {
                    const at = eip(), top = pick(9), what = next();
                    const index = entries.entryOf(at, top);
                    const one = plain.entryOf(at, top);
                    assert.equal(index >= 0, one !== undefined);
                    if (index >= 0)
                    {
                        same(index, one);
                    }
                    if (what < (step < 20_000 ? 0.6 : 0.2))
                    {
                        const of = { fn: fns[pick(20)], label: pick(0x10000),
                            top: pick(3) ? 8 : top, table: pick(5000), empty: pick(4) };
                        const known = plain.add(at, of);
                        same(entries.add(at, of.fn, of.label, of.top, of.table, of.empty),
                            known ?? plain.entryOf(at, of.top));
                    }
                    else if (what < 0.9 && one)
                    {
                        plain.remove(one);
                        entries.remove(index);
                        gone.push(index);
                    }
                    else if (what < 0.96 && one)
                    {
                        const { fn: enters, label } = entries.enter(index);
                        assert.deepEqual([enters, label], [one.fn, one.label]);
                        one.heat++;
                        if (pick(2))
                        {
                            assert.equal(entries.takeHeat([index]), one.heat);
                            one.heat = 0;
                        }
                        one.fn = fns[pick(20)];
                        one.table = pick(5000);
                        entries.retable(index, one.fn, one.table);
                    }
                    else if (what > 0.9995)
                    {
                        const on = plain.page(at >>> 12);
                        assert.equal(entries.removePage(at >>> 12), on.length);
                        on.forEach(plain.remove);
                    }
                    if (step % 1000 === 0)
                    {
                        assert.equal(entries.count(), plain.by.size);
                        // An index of one gone is told, though its row was taken again.
                        for (const old of gone.splice(0).slice(-50))
                        {
                            assert.throws(()=>entries.at(old), /not live/);
                            assert.throws(()=>entries.enter(old), /not live/);
                            entries.remove(old);
                        }
                        assert.equal(entries.count(), plain.by.size);
                    }
                }
                assert.ok(plain.by.size > 500, `${plain.by.size} left`);
                for (const one of plain.by.values())
                {
                    same(entries.entryOf(one.eip, one.top), one);
                }
                const { shared, own } = entries.bytes();
                assert.deepEqual([shared > 0, own > 0], where === 'spare pages'
                    ? [true, false] : [false, true]);
                assert.ok(run.pages.free() >= free - shared / 65536, 'and no more than that');
                entries.release();
                assert.equal(run.pages.free(), free, 'given back at the end');
                entries.add(0x1000, fns[0], 0);
                assert.equal(run.pages.free(), free, 'and none taken after it');
                entries.release();
                assert.equal(entries.entryOf(0x7fff0000), -1);
                assert.equal(entries.count(), 1, 'as many as lived then');
            }
        });
}

test('entries far more than a page of words hold are found past every growth, and their room'
    + ' is used again', ()=>{
    const entries = createEntries();
    const at = (/** @type {number} */ i)=>0x400000 + i * 5;
    for (let i = 0; i < 50_000; i++)
    {
        entries.add(at(i), fn, i & 0xff);
    }
    assert.ok(Array.from({ length: 50_000 }, (_, i)=>i)
        .every(i=>entries.labelOf(entries.entryOf(at(i))) === (i & 0xff)));
    const { own } = entries.bytes();
    assert.ok(own < 50_000 * 44, `${own} bytes`);
    for (let round = 0; round < 300; round++)
    {
        for (let i = 0; i < 200; i++)
        {
            entries.remove(entries.entryOf(at(i)));
            entries.add(at(i), fn, 1);
        }
    }
    assert.equal(entries.bytes().own, own);
    assert.throws(()=>entries.add(2 ** 32 + 8, fn, 0), RangeError);
});

test('entries that lie together in the code do in the hash: 8 KB of it in three pages', ()=>{
    const pagesOf = (/** @type {number[]} */ addresses, /** @type {number} */ shift)=>
        new Set(addresses.map(eip=>slotOf(eip, shift) * Tables.HASH_SLOT >>> 12)).size;
    // A megabyte of code with an entry every 28 bytes, at a base such as a library's.
    const code = Array.from({ length: (1 << 20) / 28 | 0 }, (_, i)=>0x10001000 + i * 28);
    for (const slots of [1 << 16, 1 << 18, 1 << 20])
    {
        const shift = 32 - Math.log2(slots);
        assert.ok(code.every(eip=>slotOf(eip, shift) < slots));
        const block = code.filter(eip=>eip >>> 13 === 0x10002000 >>> 13);
        assert.ok(pagesOf(block, shift) <= 3, `${pagesOf(block, shift)} pages, ${slots} slots`);
    }
    assert.ok(pagesOf(code, 12) <= 3 * 129, `${pagesOf(code, 12)} pages of ${3 << 10}`);
    const homes = new Set(code.map(eip=>slotOf(eip, 12)));
    assert.ok(homes.size > 0.75 * code.length, `${homes.size} homes for ${code.length} entries`);
    assert.equal(slotOf(0xfffffff0, 22) < 1024, true, 'the smallest hash is one block of slots');
});

test('a hash past its share of live slots says so once, and what has no room is found by the'
    + ' host', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1 });
    /** @type {number[][]} */
    const said = [];
    const entries = createEntries({ memory, hashBase: 0, shift: 22,
        full: (live, slots)=>said.push([live, slots]) });
    const added = Array.from({ length: 768 }, (_, i)=>entries.add(0x1000 + i * 8, fn, 0, 8, i));
    assert.deepEqual(said, [], 'three quarters fit');
    added.push(...[0x9000, 0x9010].map((eip, i)=>entries.add(eip, fn, 0, 8, 768 + i)));
    assert.deepEqual(said, [[768, 1024]]);
    assert.deepEqual([767, 768].map(i=>entries.at(added[i]).slot >= 0), [true, false]);
    assert.equal(entries.entryOf(0x9000), added[768]);
});

test('a block of code with more entries than slots spills over others, and no search is long', ()=>{
    // Entries two bytes apart: four for each slot their blocks have.
    const memory = new WebAssembly.Memory({
        initial: Math.ceil(Tables.HASH_SLOTS * Tables.HASH_SLOT / 65536) + 1 });
    const shift = 32 - Math.log2(Tables.HASH_SLOTS);
    const entries = createEntries({ memory, hashBase: 0, shift });
    const view = new DataView(memory.buffer);
    for (let i = 0; i < 60_000; i++)
    {
        entries.add(0x401000 + i * 2, fn, 0, 8, i);
    }
    const looksFor = (/** @type {number} */ eip)=>{
        for (let slot = slotOf(eip, shift), looks = 1; ; slot = nextSlot(slot, looks++,
            Tables.HASH_SLOTS - 1))
        {
            const key = view.getUint32(slot * Tables.HASH_SLOT, true);
            if (key === eip || key === 0)
            {
                return { looks, found: key === eip };
            }
        }
    };
    let longest = 0;
    for (let i = 0; i < 60_000; i++)
    {
        const there = looksFor(0x401000 + i * 2), none = looksFor(0x401001 + i * 2);
        assert.ok(there.found && !none.found);
        longest = Math.max(longest, there.looks, none.looks);
    }
    assert.ok(longest <= 40, `${longest} looks`);
});

test('an entry written into the hash and taken out makes no view of the memory', async()=>{
    // Doom 3 made one an entry, 156 thousand in its first two minutes.
    const memory = new WebAssembly.Memory({ initial: 32, maximum: 64 });
    const entries = createEntries({ memory, hashBase: 65536, shift: 20 });
    const code = /** @type {any} */ (()=>0);
    for (let i = 0; i < 64; i++)
    {
        entries.add(0x400000 + i * 16, code, i, ANY_TOP, i, 0);
    }
    let at = 0;
    const bytes = await bytesPerCall(()=>{
        const slot = entries.add(0x400800 + (at++ & 63) * 16, code, 1, ANY_TOP, 9, 0);
        entries.remove(slot);
    });
    assert.ok(bytes < 24, `${bytes} bytes an entry`);
    // Grown, an unshared memory's old buffer is gone: what is written then is found.
    memory.grow(4);
    entries.add(0x600000, code, 7, ANY_TOP, 9, 0);
    const words = new Uint32Array(memory.buffer, 65536, 4096 * Tables.HASH_SLOT / 4);
    assert.ok(words.includes(0x600000));
    entries.release();
});
