/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Stored regions put into one module out of several batches (`gathered.js`): the module is the
 * one emitting those regions together makes, byte for byte, and what comes along with a step is
 * charged. That a program runs the same over it is the gate's (`gathered.itest.js`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FEATURES, regionsOf } from '../testing/image-batches.js';
import { random } from '../testing/sequences.js';
import { emitBatch } from './emit-built.js';
import { Gathered, askedOf, createTaken, gather } from './gathered.js';
import { ModuleFunctions } from './module-functions.js';

const IMAGES = /** @type {const} */ ([[32, 'fmath-pc24.bin'], [32, 'lua-x87.bin'],
    [32, 'str-x87.bin'], [64, 'lua-x64.bin'], [64, 'sort-x64.bin']]);

for (const place of [false, true])
{
    test(`regions of several batches make the module emitting them makes, ${
        place ? 'placed' : 'free'}`, ()=>{
        const next = random(0x51);
        const counts = { modules: 0, regions: 0, copies: 0 };
        for (const [bits, name] of IMAGES)
        {
            const { regions, layout } = regionsOf(bits, name, 60);
            const options = { hash: true, place };
            const metas = regions.map((region, i)=>({ region, entryTop: 0, copies: i % 3 === 0 }));
            const size = 13;
            const batches = Array.from({ length: Math.ceil(metas.length / size) }, (_, k)=>
                metas.slice(k * size, (k + 1) * size));
            const stored = batches.map(those=>emitBatch(those, layout, FEATURES, options).module);
            for (let turn = 0; turn < 12; turn++)
            {
                /** @type {import('./gathered.js').Part[]} */
                const parts = [];
                /** @type {number[]} */
                const from = [];
                for (let k = 0; k < batches.length; k++)
                {
                    const numbers = batches[k].map((_, i)=>i).filter(()=>next() < 0.3);
                    if (numbers.length > 0)
                    {
                        parts.push({ numbers,
                            entries: numbers.map(i=>batches[k][i].region.entry) });
                        from.push(k);
                    }
                }
                const wanted = parts.flatMap(({ numbers }, k)=>
                    numbers.map(i=>batches[from[k]][i]));
                const functions = new ModuleFunctions();
                // Lent until the next is opened: what is taken of one must be the module's own.
                let lent = new Uint8Array(0);
                const made = gather(parts, k=>{
                    lent.fill(0xee);
                    lent = stored[from[k]].slice();
                    return functions.open(lent) ? functions : null;
                }, layout, FEATURES, options);
                lent.fill(0xee);
                assert.ok(made !== null && !made.whole);
                const where = `${name}, turn ${turn}`;
                assert.equal(Buffer.compare(made.wasm,
                    emitBatch(wanted, layout, FEATURES, options).module), 0, where);
                assert.deepEqual(made.parts.map(({ all, bytes })=>[all.length, bytes]),
                    from.map(k=>[batches[k].length, stored[k].length]), where);
                assert.deepEqual(askedOf(parts, false), wanted.map((_, i)=>`r${i}`));
                functions.close();
                assert.equal(functions.wasm.length, 0, 'the last batch is let go of');
                counts.modules++;
                counts.regions += wanted.length;
                counts.copies += wanted.filter(({ copies })=>copies).length;
            }
        }
        assert.ok(counts.regions > 500 && counts.copies > 100, JSON.stringify(counts));
    });
}

test('all of one batch is the batch, and one that cannot be read is no module', ()=>{
    const { regions, layout } = regionsOf(32, 'str-x87.bin', 8);
    const wasm = emitBatch(regions.map(region=>({ region, entryTop: 0 })), layout, FEATURES,
        { hash: true }).module;
    const functions = new ModuleFunctions();
    const open = (/** @type {Uint8Array} */ bytes)=>(functions.open(bytes) ? functions : null);
    const numbers = regions.map((_, i)=>i);
    const part = { numbers, entries: regions.map(({ entry })=>entry) };
    const made = gather([part], ()=>open(wasm), layout, FEATURES, { hash: true });
    assert.equal(made?.whole, true);
    assert.equal(made.wasm, wasm);
    const some = { numbers: [1], entries: [regions[1].entry] };
    assert.equal(gather([some], ()=>open(wasm), layout, FEATURES, null)?.wasm, wasm, 'as it is');
    assert.equal(gather([some, some], k=>(k === 0 ? open(wasm) : null), layout, FEATURES,
        { hash: true }), null);
});

test('what is left of a batch comes along once its steps have cost it, and is found then', ()=>{
    const taken = createTaken(1000);
    const all = Int32Array.from({ length: 10 }, (_, i)=>i);
    /** One region asked of a batch of ten and 5000 bytes, in a module of its own.
     * @param {number} number */
    const step = number=>{
        const parts = taken.partsOf(new Map([['m', { numbers: [number], entries: [number] }]]));
        const gathered = new Gathered(new Uint8Array(0));
        taken.made(gathered, ['m'], parts, { whole: false, parts: [{ all, bytes: 5000 }] },
            500 * parts[0].numbers.length + 200);
        gathered.instance = /** @type {any} */ ({ number });
        return { parts, gathered };
    };
    const kept = [];
    let steps = 0;
    for (const number of all)
    {
        if (taken.homeOf('m', number) !== null)
        {
            continue;
        }
        const { parts, gathered } = step(number);
        kept.push(gathered);
        steps++;
        assert.equal(parts[0].entries.filter(entry=>entry < 0).length,
            parts[0].numbers.length - 1, 'nobody asked for the rest');
        parts[0].numbers.forEach((one, i)=>assert.deepEqual(taken.homeOf('m', one),
            { instance: gathered.instance, number: i }));
    }
    // Each step costs 1000 and the 200 every module has: the fourth's is what six regions weigh.
    assert.equal(steps, 4);
    assert.ok(all.every(number=>taken.homeOf('m', number) !== null));
    assert.deepEqual(taken.said(), { modules: 4, regions: 10, along: 6, parts: 4, whole: 0,
        batches: 1 });
    assert.equal(taken.homeOf('other', 0), null);
});
