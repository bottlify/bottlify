/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { cacheSpace } from '../../../core/src/layers/cache/module.js';
import { formRegion } from '../region.js';
import { machine, piece, translateUntil, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';
import { relinkBatch, relinkJob } from './emit-built.js';
import { keptEmitCache } from './kept.js';
import { createKeptTally } from './kept-tally.js';
import { ownLayout } from './layout.js';

const ok = /** @type {any} */ ({ ok: true });

/** Where the tallies of one run leave their marks. */
const marks = ()=>{
    /** @type {Set<string>} */
    const names = new Set();
    return { put: (/** @type {string} */ name)=>Boolean(names.add(name)),
        look: (/** @type {string} */ name)=>(names.has(name) ? /** @type {const} */ ('hot') : null) };
};
const none = { bodies: 0, bytes: 0 };

test('a body is counted by its reads, its region\'s relink and who wrote it', ()=>{
    const tally = createKeptTally();
    for (const [name, bytes] of /** @type {[string, number][]} */ ([['a', 10], ['b', 20],
        ['c', 40]]))
    {
        tally.wrote(name, bytes);
    }
    // A relink takes a; b's region is emitted again as d; c's code changed, and it stays.
    tally.wrote('d', 80);
    const changed = /** @type {any} */ ({ ok: false, message: 'changed' });
    tally.batch({ results: [ok, ok, changed], keptAs: ['x a', 'x d', 'x c'],
        keptHow: ['taken', 'emitted: context differs', 'emitted: changed'] },
    ['x a', 'x b', 'x c']);
    // Another runtime's body, and one not kept.
    tally.batch({ results: [ok, ok], keptAs: ['x other', '!too large'],
        keptHow: ['taken', 'emitted: never'] });
    assert.deepEqual(tally.figures([{ kept: 'x c' }]), {
        written: { bodies: 4, bytes: 150 }, neverRead: { bodies: 3, bytes: 140 },
        readOnce: { bodies: 1, bytes: 10 }, readMore: { bodies: 0, bytes: 0 },
        relinked: { bodies: 3, bytes: 110 },
        unread: { waiting: { bodies: 1, bytes: 40 }, adopted: none, gone: none,
            emittedAnew: { bodies: 2, bytes: 100 } },
        elsewhere: { bodies: 1, reads: 1, byBatches: 1, afterWriter: 0, afterOther: 0 } });
    const c = { bodies: 1, bytes: 40 };
    assert.deepEqual(tally.figures([{ kept: 'x c', linked: true }]).unread.adopted, c);
    assert.deepEqual(tally.figures([{ kept: '!too large' }, {}]).unread.gone, c);
    tally.batch({ results: [ok], keptAs: ['x a'], keptHow: ['taken'] });
    assert.deepEqual(tally.figures([]).readMore, { bodies: 1, bytes: 10 });
    // Another function under the name is another body.
    tally.wrote('a', 11);
    assert.deepEqual(tally.figures([]).neverRead, { bodies: 4, bytes: 151 });
});

test('a take of another runtime\'s function is told apart by whose relink came before it', ()=>{
    const space = marks();
    const [writer, other, third] = [0, 1, 2].map(()=>createKeptTally(space));
    writer.wrote('a', 10);
    const take = { results: [ok], keptAs: ['x a'], keptHow: ['taken'] };
    const seen = (/** @type {typeof writer} */ tally)=>tally.figures([]).elsewhere;
    other.batch(take);
    assert.deepEqual(seen(other),
        { bodies: 1, reads: 1, byBatches: 1, afterWriter: 0, afterOther: 0 });
    // Its own relink takes it: after no one's.
    other.batch(take, ['x a']);
    assert.deepEqual(seen(other),
        { bodies: 1, reads: 2, byBatches: 1, afterWriter: 0, afterOther: 0 });
    third.batch(take);
    assert.deepEqual(seen(third),
        { bodies: 1, reads: 1, byBatches: 1, afterWriter: 0, afterOther: 1 });
    writer.batch(take, ['x a']);
    third.batch(take, ['x a']);
    assert.deepEqual(seen(third),
        { bodies: 1, reads: 2, byBatches: 1, afterWriter: 1, afterOther: 2 });
    assert.deepEqual(seen(writer),
        { bodies: 0, reads: 0, byBatches: 0, afterWriter: 0, afterOther: 0 });
});

test('a relink told what its regions were kept as counts the function it takes', ()=>{
    const layout = ownLayout({ ramSize: 16 << 20 });
    const features = { simd: true, tailCalls: true, defaultNaNNegative: false };
    const { code } = piece(3, 50, 5);
    const page = new Uint8Array(4096).fill(0xf4);
    page.set(code);
    const region = formRegion(address=>page[address & 0xfff], 0x2000, { maxBlocks: 128 });
    const relink = { jobs: [relinkJob(region, { entryTop: 0 }, {})],
        pages: /** @type {[number, Uint8Array][]} */ ([[2, page]]), form: { maxBlocks: 128 } };
    /** @type {Map<string, Uint8Array>} */
    const bodies = new Map();
    const tally = createKeptTally();
    const cache = keptEmitCache({
        with: (name, read)=>(bodies.has(name)
            ? read(/** @type {Uint8Array} */ (bodies.get(name))) : undefined),
        put: ()=>false,
        fill(name, length, write){
            const bytes = new Uint8Array(length);
            write(bytes);
            bodies.set(name, bytes);
            return true;
        } }, undefined, tally);
    const first = relinkBatch(relink, layout, features, { hash: true }, cache);
    const [[, { length }]] = bodies;
    const all = { bodies: 1, bytes: length };
    assert.deepEqual([tally.figures([]).neverRead, tally.figures([]).relinked],
        [all, { bodies: 0, bytes: 0 }]);
    const second = relinkBatch({ ...relink, kept: first.keptAs }, layout, features,
        { hash: true }, cache);
    assert.deepEqual(second.keptHow, ['taken']);
    assert.deepEqual([tally.figures([]).readOnce, tally.figures([]).relinked], [all, all]);
});

for (const worker of [true, false])
{
    test(`a relink's reads of the kept functions are counted as the space saw them, emitted ${worker
        ? 'by a worker' : 'here'}`, { timeout: 60000 }, async()=>{
        const run = await openRunCache({ budget: 16 << 20 });
        const inner = cacheSpace(run.reader, 'cork');
        /** What was put, by name. @type {Map<string, number>} */
        const put = new Map();
        const space = { ...inner,
            /** @param {string} name @param {Uint8Array} bytes */
            put(name, bytes){
                if (!name.startsWith('relinked-by-'))
                {
                    put.set(name, bytes.length);
                }
                return inner.put(name, bytes);
            },
            fill: /** @type {NonNullable<typeof inner.fill>} */ ((name, length, write)=>{
                put.set(name, length);
                return /** @type {any} */ (inner.fill)(name, length, write);
            }) };
        const m = machine({ worker, translators: 1, timings: true, batchRegions: 1,
            maxBatchRegions: 1, relinkAfter: 2, relinkQuiet: 0,
            kept: { space, prefix: 'cork/', join: ()=>run.join() } });
        try
        {
            if (worker)
            {
                await untilTranslatorsLoaded(m, 1);
            }
            const starts = [0x2000, 0x3000, 0x4000, 0x5000];
            for (const [i, at] of starts.entries())
            {
                m.write(at, piece(i, 50, 3).code);
                m.runtime.noteHot(at, 0, 2);
                await translateUntil(m, ()=>m.runtime.entryOf(at) >= 0);
            }
            const report = ()=>/** @type {any} */ (m.runtime.diagnostics());
            await translateUntil(m, ()=>{
                for (const at of starts)
                {
                    m.runtime.run(m.runtime.entryOf(at), 1000);
                }
                return report().relinked >= starts.length;
            });
            const figures = report().kept.bodies;
            assert.ok(figures);
            assert.equal(figures.written.bodies, put.size);
            assert.equal(figures.written.bytes, [...put.values()].reduce((a, b)=>a + b, 0));
            assert.equal(figures.readOnce.bodies + figures.readMore.bodies, starts.length);
            assert.equal(figures.relinked.bodies, starts.length);
            assert.equal(figures.elsewhere.reads, 0);
            // Another runtime of the run comes to the same code only now.
            const late = machine({ timings: true, kept: { space, prefix: 'cork/',
                join: ()=>run.join() } });
            late.write(starts[0], piece(0, 50, 3).code);
            late.runtime.noteHot(starts[0], 0, 2);
            await translateUntil(late, ()=>late.runtime.entryOf(starts[0]) >= 0);
            const { elsewhere } = /** @type {any} */ (late.runtime.diagnostics()).kept.bodies;
            assert.deepEqual(elsewhere,
                { bodies: 1, reads: 1, byBatches: 1, afterWriter: 1, afterOther: 0 });
            await late.runtime.flush();
        }
        finally
        {
            await m.runtime.flush();
            run.close();
        }
    });
}
