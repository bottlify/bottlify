/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a stored module taken whole because another executor of the process runs it
 * (`sharedWholeBytes`), beside the regions cut out of it (0): two executors over one memory and
 * one store, the second asking for its regions in seeded orders and steps. Either way each
 * function answers the same and the second runs the same regions; whole, it holds no byte the
 * first does not, and is charged a part of it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAGE, executorBytes, executorLayout, ownLayout, pagesFor, sharedLayout, tablesSize }
    from './layout.js';
import { createCorkRuntime } from './cork-runtime.js';
import { sharedCodeBytes } from './shared-code.js';
import { random } from '../testing/sequences.js';

const FUNCTIONS = 128;
const BATCH = 16;
/** @param {number} i */
const startOf = i=>0x100000 + i * 0x100;

/** Two executors of a process over one store, and the charge both take their modules from.
 * @param {Record<string, unknown>} config */
function process(config){
    const own = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16, processors: 2 });
    const first = pagesFor(own, tablesSize(own)) * PAGE;
    const at = first + Math.ceil(executorBytes(own) / PAGE) * PAGE;
    const pages = Math.ceil((at + sharedCodeBytes(2)) / PAGE);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const ram = new Uint8Array(memory.buffer, own.ramBase);
    const state = new DataView(memory.buffer);
    for (let i = 0; i < FUNCTIONS; i++)
    {
        // mov eax, i; mov ecx, 100; L: add eax, ecx; dec ecx; jnz L; hlt
        ram.set([0xb8, i, 0, 0, 0, 0xb9, 100, 0, 0, 0, 0x01, 0xc8, 0x49, 0x75, 0xfb, 0xf4],
            startOf(i));
    }
    /** @type {Map<string, Uint8Array>} */
    const records = new Map();
    const store = {
        get: async(/** @type {string} */ key)=>records.get(key) ?? null,
        put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
            records.set(key, bytes.slice());
        },
        getManyNow: (/** @type {string[]} */ keys)=>keys.map(key=>records.get(key) ?? null),
        // As an executor in a worker of its own has it: no compiled module comes by the store.
        alone: true,
    };
    const clock = { ms: 1 };
    return { clock, executors: [0, 1].map(index=>{
        const layout = index === 0 ? own : executorLayout(own, first, index);
        state.setUint8(layout.x87Empty, 0xff);
        state.setUint16(layout.x87Control, 0x37f, true);
        const charged = { bytes: 0 };
        const runtime = createCorkRuntime({ memory, layout, sharedLayout: sharedLayout(own),
            now: ()=>clock.ms, read: address=>ram[address] ?? 0,
            imports: { trap: ()=>0, rdtsc: ()=>0 },
            // A batch here is a few kilobytes: by what a module costs beside them, all are whole.
            config: { store: { ...store }, bundleId: 'gate', batchRegions: BATCH,
                maxBatchRegions: BATCH, moduleBytes: 0, relinkAfter: 0, codeByBytes: true,
                regionRows: true,
                sharedCode: { at, index }, charge: {
                    take: (/** @type {number} */ bytes)=>{
                        charged.bytes += bytes;
                        return true;
                    },
                    give: (/** @type {number} */ bytes)=>{
                        charged.bytes -= bytes;
                    },
                    overdraw: ()=>assert.fail('never refused'),
                }, ...config } });
        return { runtime, charged,
            /** @param {number[]} wanted @param {number} step */
            async translate(wanted, step){
                for (let from = 0; from < wanted.length; from += step)
                {
                    const now = wanted.slice(from, from + step);
                    now.forEach(i=>runtime.noteHot(startOf(i), 0, 64));
                    while (now.some(i=>runtime.entryOf(startOf(i), 0) < 0))
                    {
                        await runtime.translatePending();
                        await new Promise(resolve=>setImmediate(resolve));
                    }
                }
            },
            /** @param {number} i */
            run(i){
                state.setUint32(layout.eip, startOf(i), true);
                assert.equal(runtime.run(runtime.entryOf(startOf(i), 0), 1_000_000).kind, 'halt');
                return state.getUint32(layout.regs, true);
            },
            /** @returns {import('./held-rows.js').HeldRow[]} */
            rows: ()=>/** @type {any} */ (runtime.diagnostics()).regionRows,
            held(){
                const { heldBytes = 0, heldElsewhereBytes = 0 } = runtime.diagnostics();
                return heldBytes + heldElsewhereBytes;
            },
            counted: ()=>runtime.diagnostics().heldBytes ?? 0,
            end: ()=>runtime.releaseModules?.() };
    }) };
}
const ALL = Array.from({ length: FUNCTIONS }, (_, i)=>i);

/** @param {number[]} list @param {number} seed */
const shuffled = (list, seed)=>{
    const next = random(seed);
    return list.map(one=>({ one, at: next() })).sort((a, b)=>a.at - b.at).map(({ one })=>one);
};

for (const step of [1, 3, 8])
{
    test(`an executor takes whole what another runs, ${step} regions at a time, and leaves what`
        + ' it leaves with cuts', async()=>{
        for (const seed of [1, 2, 3, 4])
        {
            // All of the program, or a few functions of each batch.
            const wanted = shuffled(ALL.filter(i=>seed % 2 === 0 || i % BATCH < 3), seed);
            /** @param {number} sharedWholeBytes */
            const run = async sharedWholeBytes=>{
                const { executors: [first, second] } = process({ sharedWholeBytes });
                await first.translate(ALL, FUNCTIONS);
                await second.translate(wanted, step);
                const answers = [...wanted.map(i=>second.run(i)), ...ALL.map(i=>first.run(i))];
                return { answers, first: first.rows(), second: second.rows(), charged:
                    [first.charged.bytes, second.charged.bytes], held: second.held() };
            };
            const [cut, whole] = [await run(0), await run(10 << 20)];
            const said = `seed ${seed}`;
            assert.deepEqual(whole.answers, cut.answers, said);
            assert.deepEqual(whole.answers.slice(0, wanted.length), wanted.map(i=>i + 5050));
            const regions = (/** @type {any[]} */ rows)=>
                rows.map(({ entry, hash, top, form })=>`${entry}:${hash}:${top}:${form}`).sort();
            assert.deepEqual(regions(whole.second), regions(cut.second), said);
            const theirs = new Set(whole.first.map(({ module })=>module));
            assert.ok(whole.second.every(({ module })=>theirs.has(module) && module !== null));
            assert.ok(cut.second.some(({ cutFrom })=>cutFrom !== null), `${said}: nothing was cut`);
            // One pays for the code; the other for a third of what it runs.
            assert.equal(whole.charged[0], cut.charged[0], said);
            assert.ok(Math.abs(whole.charged[1] - whole.held / 3) < FUNCTIONS, said);
            // A cut is its own; a batch it came to take whole after all is the first's.
            assert.ok(cut.charged[1] > whole.charged[1], `${said}: ${cut.charged}`);
        }
    });
}

test('the executor left with a module takes up its whole charge', async()=>{
    const { clock, executors: [first, second] } = process({});
    await first.translate(ALL, FUNCTIONS);
    await second.translate(ALL, 8);
    const held = second.held();
    const part = second.charged.bytes;
    assert.ok(part < held / 2);
    clock.ms += 2000;
    await second.runtime.translatePending();
    assert.equal(second.charged.bytes, part, 'while the first runs them');
    // Its charge goes back with its host's (`release`).
    first.end();
    clock.ms += 2000;
    await second.runtime.translatePending();
    assert.equal(second.charged.bytes, held);
});

test('what executors hold adds up to each module once, whoever pays for it', async()=>{
    const { clock, executors: [first, second] } = process({});
    /** The distinct modules live regions lie in, by the wasm each run says. */
    const both = ()=>{
        const modules = new Map();
        for (const { runtime } of [first, second])
        {
            const { heldDigests } = /** @type {any} */ (runtime.diagnostics());
            heldDigests.modules.forEach((/** @type {[string, number]} */ [key, bytes])=>{
                assert.notEqual(key, '');
                modules.set(key, bytes);
            });
        }
        return [...modules.values()].reduce((sum, bytes)=>sum + bytes, 0);
    };
    await first.translate(ALL.slice(0, 40), 40);
    await second.translate(shuffled(ALL, 5), 8);
    await first.translate(ALL, FUNCTIONS);
    const all = both();
    assert.ok(first.held() + second.held() > all, 'some are run by both');
    assert.equal(first.counted() + second.counted(), all);
    for (const { runtime } of [first, second])
    {
        const { heldBytes = 0, adoptedBytes = 0 } = runtime.diagnostics();
        assert.ok(adoptedBytes >= 0 && adoptedBytes <= heldBytes);
    }
    // The payer's end: the other counts them from its next turn.
    first.end();
    clock.ms += 2000;
    await second.runtime.translatePending();
    assert.equal(second.counted(), second.held());
});

test('an engine that keeps no code by bytes cuts as before, and each pays for what it holds',
    async()=>{
        for (const step of [1, 8, 32])
        {
            /** @param {Record<string, unknown>} config */
            const run = async config=>{
                const { executors: [first, second] } = process(config);
                await first.translate(ALL, FUNCTIONS);
                await second.translate(shuffled(ALL, step), step);
                assert.deepEqual(ALL.map(i=>second.run(i)), ALL.map(i=>i + 5050));
                assert.equal(first.charged.bytes, first.held());
                return { rows: second.rows().map(({ entry, module, cutFrom })=>
                    ({ entry, module, cutFrom })), held: second.held(),
                charged: second.charged.bytes };
            };
            const [none, cut] = [await run({ codeByBytes: false }), await run({
                sharedWholeBytes: 0 })];
            assert.deepEqual(none.rows, cut.rows, `${step} at a time: cut otherwise`);
            assert.ok(none.rows.some(({ cutFrom })=>cutFrom !== null));
            // Batches it came to take whole by their cost are its own as well.
            assert.ok(none.rows.some(({ module })=>module !== null));
            assert.equal(none.charged, none.held);
            assert.ok(cut.charged < cut.held, 'where code is kept, those are in part the first\'s');
        }
    });

test('a module past the size a thread may walk at a time is cut as if nobody ran it', async()=>{
    const { executors: [first, second] } = process({ sharedWholeBytes: 64 });
    await first.translate(ALL, FUNCTIONS);
    await second.translate([5], 1);
    assert.equal(second.run(5), 5055);
    assert.deepEqual(second.rows().map(({ module })=>module), [null]);
});
