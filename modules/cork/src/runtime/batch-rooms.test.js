/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createMemory } from '@bottlify/cellar';
import { createCacheTranslationStore }
    from '../../../core/src/layers/cpu/internal/translation-store.js';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { corpus, HOST } from '../../../../tools/lib/emit-corpus.mjs';
import { MODE_64 } from '../decode/decoder.js';
import { trimBodyBuffers } from '../wasm/encoder.js';
import { WORKER_WORKSPACE_BYTES } from '../emit/workspace.js';
import { formRegion } from '../region.js';
import { machine, observe, piece, random, translateUntil, untilTranslatorsLoaded }
    from '../testing/seeded-pieces.js';
import { createBatchRooms, piecesOf } from './batch-rooms.js';
import { CACHE_VERSION, moduleDigest, packRegion, unpackRegion } from './cache.js';
import { emitBatch } from './emit-built.js';
import { keptEmitCache, putAll, readingSpace } from './kept.js';
import { ownLayout } from './layout.js';

/** The events' turn, and the settled promises before it. */
const turn = ()=>new Promise(resolve=>setImmediate(resolve));

/**
 * A run whose ranges are counted, and full of ones as they go back: bytes read after
 * that are not the batch's. `none`: gives no range but a worker's workspace.
 *
 * @param {{ none?: boolean }} [options]
 */
async function watchedRun({ none = false } = {}){
    const run = await createMemory({ memory: { hot: 32 << 20 } });
    /** @type {Map<number, { bytes: number, workspace: boolean }>} */
    const out = new Map();
    let placed = 0;
    return {
        memory: run.memory,
        rooms: ()=>[...out.values()].filter(one=>!one.workspace).length,
        placed: ()=>placed,
        /** @param {number} bytes */
        place(bytes){
            // An own worker's, a word past its tables.
            const workspace = bytes === WORKER_WORKSPACE_BYTES + 4;
            if (none && !workspace)
            {
                throw new RangeError('no room');
            }
            const at = run.place(bytes);
            placed += workspace ? 0 : 1;
            out.set(at, { bytes, workspace });
            return at;
        },
        /** @param {number} at */
        give(at){
            const one = out.get(at);
            assert.ok(one, 'a range given back twice');
            out.delete(at);
            new Uint8Array(run.memory.buffer, at, one.bytes).fill(0xff);
            run.give(at);
        },
    };
}

/** Seeded batches of the emitter's corpus. @param {32 | 64} bits @param {number} batches */
function* seededBatches(bits, batches){
    const all = [...corpus(bits, 24, 60)];
    const next = random(0xb17e5 + bits);
    for (let i = 0; i < batches; i++)
    {
        const jobs = Array.from({ length: 1 + Math.floor(next() * 24) }, ()=>{
            const { code, at, entry } = all[Math.floor(next() * all.length)];
            const region = formRegion(address=>code[address - at] ?? 0xf4, entry,
                { maxBlocks: 128, ...bits === 64 ? { mode: MODE_64 } : {} });
            return { region, entryTop: 0, checked: next() < 0.5, copies: next() < 0.5 };
        });
        yield { jobs, options: { hash: true, callReturn: next() < 0.5, looseStacks: next() < 0.5 },
            fits: next() };
    }
}

/** Compared in place of the bytes, whose difference takes minutes to print.
 * @param {Uint8Array} bytes */
const hashOf = bytes=>createHash('sha256').update(bytes).digest('hex');

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a batch made in the run's memory is the one made in its own arrays, stored and read back`
        + ` the same, ${bits} bits`, async()=>{
        const layout = ownLayout({ ramSize: 16 << 20, bits });
        const run = await watchedRun();
        /** @type {string[]} */
        const refused = [];
        const rooms = createBatchRooms(run, reason=>refused.push(reason));
        const cache = await openRunCache({ budget: 32 << 20 });
        const said = (/** @type {string} */ detail)=>assert.fail(detail);
        /** @type {Record<string, ReturnType<typeof createCacheTranslationStore>>} */
        const stores = {};
        let lent = 0, own = 0;
        /** What puts that read late found. @type {string[]} */
        const late = [];
        try
        {
            for (const { jobs, options, fits } of seededBatches(bits, 24))
            {
                /** @param {string} name @param {(length: number) => Uint8Array} [room] */
                const arm = (name, room)=>{
                    if (name !== 'here')
                    {
                        // The buffers a thread keeps spare would take the bodies first.
                        trimBodyBuffers();
                    }
                    const space = readingSpace(()=>undefined, undefined, room);
                    const batch = emitBatch(jobs, layout, HOST, { ...options, room },
                        keptEmitCache(space));
                    const kept = space.taken();
                    const digest = moduleDigest(batch.module);
                    const record = packRegion({ module: batch.module, labels: [], cut: [],
                        entryTop: 0, instructions: 0 }, CACHE_VERSION, true);
                    assert.equal(record.buffer, batch.module.buffer, 'packed in place');
                    const store = stores[name] ??= createCacheTranslationStore(cache, name, said);
                    rooms.readUntil(batch.module, store.put('module', record));
                    rooms.readUntil(batch.module, turn().then(turn).then(()=>{
                        late.push(hashOf(record));
                    }));
                    const entries = kept.map(({ name: key, bytes })=>({ key,
                        length: bytes.length, digest: hashOf(bytes) }));
                    return { batch, store, seen: { digest, record: hashOf(record), entries,
                        results: batch.results, keptAs: batch.keptAs } };
                };
                const plain = arm('own', undefined);
                assert.ok(plain.batch.module.buffer instanceof ArrayBuffer);
                assert.ok(plain.seen.entries.length > 0, 'nothing kept');
                // Every piece an array of its own: what a range holding all of it comes to.
                const single = piecesOf(null);
                const arms = [arm('here', rooms.here), arm('single', single.take)];
                // A range that holds all of it, and one the batch outgrows part of the way.
                for (const share of [1, fits])
                {
                    const range = rooms.forBatch(jobs.length);
                    assert.ok(range);
                    const pieces = piecesOf(range.subarray(0, Math.floor(share * 65536)
                        + (share === 1 ? range.length : 0)));
                    const made = arm('pieces', pieces.take);
                    arms.push(made);
                    assert.equal(pieces.needed, single.needed, 'as many bytes wherever they lie');
                    rooms.answered(range, jobs.length, pieces.needed);
                }
                for (const { batch, seen } of arms)
                {
                    lent += batch.module.buffer instanceof ArrayBuffer ? 0 : 1;
                    own += batch.module.buffer instanceof ArrayBuffer ? 1 : 0;
                    assert.deepEqual(seen, plain.seen);
                    new WebAssembly.Module(/** @type {Uint8Array<any>} */ (batch.module));
                }
                while (late.length < arms.length + 1)
                {
                    await turn();
                }
                await turn();
                assert.deepEqual(late.splice(0), Array(arms.length + 1).fill(plain.seen.record),
                    'a range given back before a put had read it');
                assert.equal(rooms.lent(), 0, 'every range given back');
                // The ranges hold ones now: what the store answers is its own.
                for (const store of Object.values(stores))
                {
                    const back = await store.get('module');
                    assert.ok(back);
                    assert.equal(hashOf(back), plain.seen.record);
                    assert.equal(moduleDigest(unpackRegion(back)?.module ?? back),
                        plain.seen.digest);
                }
            }
            assert.ok(lent > 40 && own > 5, `${lent} lent and ${own} own modules met`);
            assert.deepEqual(refused, []);
        }
        finally
        {
            await cache.close();
        }
    });
}

test('a range is held until the last put reading it settles', async()=>{
    const run = await watchedRun();
    const rooms = createBatchRooms(run, reason=>assert.fail(reason));
    const first = rooms.here(5000);
    // One batch published emits another before its own module is read.
    const nested = rooms.here(5000);
    assert.notEqual(first.byteOffset, nested.byteOffset);
    first.fill(7);
    nested.fill(9);
    let settle = ()=>{};
    rooms.readUntil(first.subarray(128), new Promise(resolve=>{
        settle = ()=>resolve(undefined);
    }));
    await turn();
    assert.equal(rooms.lent(), 1);
    assert.ok(first.every(byte=>byte === 7));
    settle();
    await turn();
    assert.equal(rooms.lent(), 0);
    assert.equal(run.rooms(), 0);
});

test('with no range to be had a batch goes into arrays of its own, and says so', async()=>{
    /** @type {string[]} */
    const refused = [];
    const rooms = createBatchRooms(await watchedRun({ none: true }), reason=>refused.push(reason));
    assert.ok(rooms.here(100).buffer instanceof ArrayBuffer);
    assert.equal(rooms.forBatch(4), null);
    assert.equal(refused.length, 2);
    // A run of one thread has no memory a worker could write in.
    const single = createBatchRooms({ memory: new WebAssembly.Memory({ initial: 1 }),
        place: ()=>assert.fail('placed'), give(){} }, ()=>{});
    assert.equal(single.forBatch(4), null);
});

test('functions handed over in a range are put from there', async()=>{
    const range = new Uint8Array(new SharedArrayBuffer(4096));
    const pieces = piecesOf(range);
    /** @type {Map<string, Uint8Array>} */
    const bodies = new Map();
    const entries = ['a', 'b'].map((name, i)=>({ name, bytes: pieces.take(100).fill(i + 1) }));
    assert.equal(putAll({ with: ()=>undefined,
        put: (name, bytes)=>Boolean(bodies.set(name, new Uint8Array(bytes))) }, entries), 0);
    assert.ok(entries.every(({ bytes })=>bytes.buffer === range.buffer));
    assert.deepEqual([...bodies.values()].map(bytes=>bytes[99]), [1, 2]);
});

/** Programs down the translation worker, by what the run gives its batches. */
for (const none of [false, true])
{
    test(`a worker's batches publish as inline ones do where the run gives ${none ? 'no' : 'a'}`
        + ' range', { timeout: 120000 }, async()=>{
        for (const seed of [3, 11, 29])
        {
            const run = await watchedRun({ none });
            const inline = await observe(seed, { worker: false, run });
            const worker = await observe(seed, { worker: true, translators: 1, run });
            assert.deepEqual(worker.runs, inline.runs);
            assert.ok(!worker.runs.includes('untranslated'));
            await turn();
            assert.equal(run.rooms(), 0, 'every range given back');
            assert.equal(run.placed() > 0, !none);
        }
    });
}

for (const lent of [true, false])
{
    test(`a module a worker made is stored whole by a store that ${lent ? 'reads it late'
        : 'keeps what it is given'}`, { timeout: 120000 }, async()=>{
        const run = await watchedRun();
        /** @type {Map<string, Uint8Array>} */
        const records = new Map();
        let shared = 0;
        /** @type {Promise<void>[]} */
        const puts = [];
        const store = {
            ...lent ? { lent } : {},
            get: async()=>null,
            /** @param {string} key @param {Uint8Array} bytes */
            put: (key, bytes)=>{
                shared += key.includes('/module/') && !(bytes.buffer instanceof ArrayBuffer) ? 1 : 0;
                const done = new Promise(resolve=>setTimeout(resolve, lent ? 30 : 0)).then(()=>{
                    records.set(key, lent ? new Uint8Array(bytes) : bytes);
                });
                puts.push(done);
                return done;
            },
        };
        const m = machine({ worker: true, translators: 1, run, store });
        try
        {
            await untilTranslatorsLoaded(m, 1);
            const starts = [0x2000, 0x3000, 0x4000];
            for (const [i, at] of starts.entries())
            {
                m.write(at, piece(i, 50, 3).code);
                m.runtime.noteHot(at, 0, 2);
            }
            await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
            await Promise.all(puts);
            await turn();
            const modules = [...records].filter(([key])=>key.includes('/module/'));
            assert.ok(modules.length > 0);
            assert.equal(shared, lent ? modules.length : 0, 'lent only to a store that says so');
            for (const [key, record] of modules)
            {
                const module = unpackRegion(record)?.module;
                assert.ok(module);
                assert.ok(key.endsWith(moduleDigest(module)), 'the bytes its key names');
            }
            assert.equal(run.rooms(), 0);
        }
        finally
        {
            await m.runtime.flush();
        }
    });
}
