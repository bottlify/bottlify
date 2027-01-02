/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The entry map in Rust held to its reference in JavaScript: the same calls on both, every answer,
 * each index, and the hash translated code reads compared.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { WASM_INTERPRETER_AREA, createWasmInterpreter, loadInterpreter } from '../interp-wasm.js';
import { random } from '../testing/sequences.js';
import { ANY_TOP, createEntries } from './entries.js';
import { createEntriesInRust } from './entries-rust.js';
import { rowIn } from './entries.js';
import { Tables, ownLayout } from './layout.js';
import { PAGE_WORDS } from './paged-words.js';

await loadInterpreter({ bits: 32 });

/**
 * A run, and the interpreter's module over its memory, `past` bytes of it taken first.
 *
 * @param {import('node:test').TestContext} t @param {number} [past]
 */
async function begun(t, past = 0){
    const run = await createMemory({ memory: { hot: 2 ** 26 + past } });
    t.after(()=>run.close());
    if (past > 0)
    {
        run.place(past, { name: 'test' });
        // What is left below it too, a page a time: the next ones lie past it.
        while (run.place(PAGE_WORDS * 4, { name: 'test' }) < past);
    }
    const layout = ownLayout({ ramSize: 0x10000, hashSlots: 1 << 16 });
    const tier = createWasmInterpreter({ memory: run.memory, layout,
        area: run.place(WASM_INTERPRETER_AREA, { name: 'test' }), hotThreshold: 64,
        trapPort: 1, parkBase: 0xffff0000 });
    assert.ok(tier);
    return { run, module: tier.module };
}

for (const [name, slots, pages, near] of /** @type {const} */ ([
    ['few addresses, where tops meet', 12, 40, 300], ['a hash that fills', 10, 20, 400],
    ['many, past every growth', 16, 3000, 4000]]))
{
    test(`the two maps answer alike: ${name}`, async t=>{
        const { run, module } = await begun(t);
        for (const seed of [1, 2, 3])
        {
            const next = random(seed);
            const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
            const shift = 32 - slots;
            const bytes = 2 ** slots * Tables.HASH_SLOT;
            /** @type {number[][][]} */
            const said = [[], []];
            const free = run.pages.free();
            const made = [0, 1].map(k=>{
                const hashBase = run.place(bytes, { name: 'test' });
                new Uint8Array(run.memory.buffer, hashBase, bytes).fill(0x5a);
                const how = { run, hashBase, shift, full: (/** @type {number} */ live,
                    /** @type {number} */ all)=>void said[k].push([live, all]) };
                return { hashBase, map: k === 0 ? createEntries({ ...how, memory: run.memory })
                    : createEntriesInRust(module, how) };
            });
            const both = (/** @type {(map: ReturnType<typeof createEntries>) => any} */ ask)=>{
                const [a, b] = made.map(({ map })=>{
                    try
                    {
                        return ask(map);
                    }
                    catch (e){
                        return `threw ${/** @type {Error} */ (e).message}`;
                    }
                });
                assert.deepEqual(b, a);
                return a;
            };
            const fns = Array.from({ length: 20 }, (_, i)=>()=>i);
            /** @type {number[]} */
            const known = [];
            const any = ()=>(known.length > 0 && pick(50) ? known[pick(known.length)]
                : pick(2 ** 24));
            for (let step = 0; step < 40_000; step++)
            {
                const eip = pick(500) ? 0x7fff0000 + pick(pages) * 4096 + pick(near)
                    : [0, 0xffffffff, 1][pick(3)];
                const top = pick(9), what = next(), index = any();
                both(map=>[map.entryOf(eip, top), map.elsewhere(eip), map.heldAtSomeTop(eip),
                    map.isSpecialised(eip), map.isBlocked(eip), map.holderAt(eip, top)]);
                if (what < (step < 25_000 ? 0.55 : 0.2))
                {
                    const of = [pick(0x10000), pick(3) ? ANY_TOP : top, pick(5000) - 1, pick(4)];
                    const fn = fns[pick(20)];
                    known.push(both(map=>map.add(eip, fn, of[0], of[1], of[2], of[3])));
                }
                else if (what < 0.8)
                {
                    both(map=>void map.remove(index));
                }
                else if (what < 0.85)
                {
                    both(map=>({ ...map.enter(index) }));
                }
                else if (what < 0.88)
                {
                    both(map=>[map.at(index), map.takeHeat([index]), map.labelOf(index),
                        map.eipOf(index), map.topOf(index), map.fnOf(index)]);
                }
                else if (what < 0.92)
                {
                    const table = pick(5000), fn = fns[pick(20)];
                    both(map=>void map.retable(index, fn, table));
                }
                else if (what < 0.95)
                {
                    const facts = pick(20) ? pick(2 ** 20) : 2 ** 24;
                    both(map=>void map.hold(index, facts));
                }
                else
                {
                    both(map=>void map.noteStart(eip));
                }
                if (step % 4000 === 0)
                {
                    both(map=>[map.count(), map.hashed(), map.looks(), map.sizes()]);
                    const [own, its] = made.map(({ hashBase })=>
                        Buffer.from(run.memory.buffer, hashBase, bytes));
                    assert.ok(own.equals(its), 'the hash, byte for byte');
                }
            }
            assert.deepEqual(said[1], said[0]);
            assert.ok(said[0].length === 1 || !name.includes('fills'));
            // What a translator of another thread reads by the places alone.
            const readBy = (/** @type {ReturnType<typeof createEntries>} */ map)=>{
                const { rows, keys, keyMask } = map.places();
                const over = (/** @type {number[]} */ places)=>places.map(at=>
                    new Uint32Array(run.memory.buffer, at, PAGE_WORDS));
                return (/** @type {number} */ eip, /** @type {number} */ top)=>
                    rowIn(over(keys), over(rows), keyMask, eip, top, ANY_TOP);
            };
            const readers = made.map(({ map })=>readBy(map));
            for (let i = 0; i < 300; i++)
            {
                const eip = 0x7fff0000 + pick(pages) * 4096 + pick(near), top = pick(9);
                assert.equal(readers[1](eip, top), readers[0](eip, top));
            }
            both(map=>void map.release());
            both(map=>map.entryOf(0x7fff0000, 0));
            made.forEach(({ hashBase })=>run.give(hashBase));
            assert.equal(run.pages.free(), free, 'every page given back');
        }
    });
}

test('a run with no page left keeps no entry, and says so by none', async t=>{
    const { run, module } = await begun(t);
    const none = { __proto__: run, place(){
        throw Object.assign(new Error('no room'), { name: 'RoomRefused' });
    }, pages: { __proto__: run.pages, free: ()=>0, demand: ()=>0, run: ()=>null } };
    const map = createEntriesInRust(module, { run: /** @type {any} */ (none) });
    assert.equal(map.add(0x1000, ()=>0, 0), -1);
    map.noteStart(0x2000);
    assert.deepEqual([map.count(), map.entryOf(0x1000), map.isBlocked(0x2000)], [0, -1, false]);
    map.release();
});

test('a hash written over by something else fails the add, and holds no thread', async t=>{
    const { run, module } = await begun(t);
    const shift = 22, bytes = 2 ** (32 - shift) * Tables.HASH_SLOT;
    const hashBase = run.place(bytes, { name: 'test' });
    const map = createEntriesInRust(module, { run, hashBase, shift });
    map.add(0x400000, ()=>0, 0, ANY_TOP, 1);
    new Uint8Array(run.memory.buffer).fill(0x5a, hashBase, hashBase + bytes);
    assert.throws(()=>map.add(0x401000, ()=>0, 3, 8, 17), /entry hash .* no slot/);
    map.release();
});

test('a runtime said gone from its run writes nothing into the hash', async t=>{
    const { run, module } = await begun(t);
    const shift = 22, bytes = 2 ** (32 - shift) * Tables.HASH_SLOT;
    const hashBase = run.place(bytes, { name: 'test' });
    let gone = false;
    const seen = { __proto__: run, identity: { fenced: ()=>gone } };
    const map = createEntriesInRust(module, { run: /** @type {any} */ (seen), hashBase, shift });
    const indexes = Array.from({ length: 400 }, (_, i)=>map.add(0x1000 + i, ()=>0, i, ANY_TOP, i));
    gone = true;
    const hash = new Uint8Array(run.memory.buffer, hashBase, bytes).fill(0x5a);
    map.add(0x2000, ()=>0, 0, ANY_TOP, 200);
    map.retable(indexes[0], ()=>0, 201);
    indexes.forEach(index=>map.remove(index));
    assert.ok(hash.every(byte=>byte === 0x5a));
    map.release();
});

test('a map that lies past 2 GiB says where its tables are, and gives back all it took', async t=>{
    const { run, module } = await begun(t, 2 ** 31);
    const free = run.pages.free();
    const map = createEntriesInRust(module, { run });
    for (let eip = 0x1000; eip < 0x1000 + 9000 * 16; eip += 16)
    {
        assert.ok(map.add(eip, ()=>0, 1) >= 0);
    }
    const { rows, keys } = map.places();
    assert.ok(map.mapAt() >= 2 ** 31 && rows.length > 1 && keys.length > 1);
    for (const at of [...rows, ...keys])
    {
        assert.ok(at >= 2 ** 31 && at < run.memory.buffer.byteLength, `a table at ${at}`);
    }
    map.release();
    assert.equal(run.pages.free(), free);
});
