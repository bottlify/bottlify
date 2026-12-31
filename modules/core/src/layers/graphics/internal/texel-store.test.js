/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { grainsOf, NoRoom } from '@bottlify/cellar';
import { createTexelStore } from './texel-store.js';
import { openRunCache } from '../../../process/run-cache.js';
import { channelSpace } from '../../cache/module.js';
import { liesIn } from '../../../system/buffer-now.js';

/** A body of a few grains, placed alone. */
const KEPT_FROM = 4 * grainsOf(1);

const turn = ()=>new Promise(resolve=>setTimeout(resolve, 0));

/** A run's cache and one owner's names in it, as a graphics root has them. */
async function owner(){
    const run = await openRunCache({ budget: 16 << 20 });
    const joined = run.join();
    const names = channelSpace(joined, run.serve('texels'));
    const space = names;
    return {
        run, names: space,
        under: ()=>run.under(space.prefix),
        close: async()=>{
            const released = await space.close();
            run.close();
            return released;
        },
    };
}

/** @param {() => boolean} done */
async function until(done){
    for (let turns = 0; turns < 1000 && !done(); turns++)
    {
        await turn();
    }
}

/** @param {number} length @param {number} seed */
const bytesOf = (length, seed)=>new Uint8Array(length).map((_, at)=>(at * 31 + seed) & 0xff);

test('a body put moves into the run\'s cache, is read there in place and taken back as it was',
    async()=>{
        const cache = await owner();
        try
        {
            const store = createTexelStore({ cache: cache.names });
            const made = bytesOf(KEPT_FROM * 2, 5);
            const expected = made.slice();
            store.put('level', made);
            // Readable at once, before the room is granted: from the bytes handed over.
            assert.equal(store.with('level', bytes=>bytes), made);
            await until(()=>store.figures().moved === 1);
            assert.deepEqual(cache.under(), { bodies: 1, bytes: made.length,
                hotBytes: made.length, placedBytes: made.length });
            assert.deepEqual({ plain: store.figures().plainBytes,
                cached: store.figures().cachedBytes }, { plain: 0, cached: made.length });
            // In place: the view handed to `read` is the cache's shared memory.
            const seen = store.with('level', bytes=>({ shared: bytes.buffer instanceof
                SharedArrayBuffer, same: bytes.every((byte, at)=>byte === expected[at]) }));
            assert.deepEqual(seen, { shared: true, same: true });
            const back = /** @type {Uint8Array} */ (store.take('level'));
            assert.ok(!(back.buffer instanceof SharedArrayBuffer), 'the caller\'s own bytes');
            assert.deepEqual(back, expected);
            assert.equal(store.has('level'), false);
            assert.equal(store.figures().takenBytes, made.length, 'one copy out of the cache');
            await until(()=>cache.under().bodies === 0);
            assert.equal(cache.under().bodies, 0, 'and its body gone from there');
        }
        finally
        {
            await cache.close();
        }
    });

test('a body dropped before its room came leaves nothing in the cache and no room held',
    // Room granted and never written holds the owner's end open: without a
    // timeout the test would wait for it rather than fail.
    { timeout: 10_000 }, async()=>{
        const cache = await owner();
        const store = createTexelStore({ cache: cache.names });
        store.put('a', bytesOf(KEPT_FROM, 1));
        store.drop('a');
        store.put('b', bytesOf(KEPT_FROM, 2));
        // Taken back before the room came: the bytes themselves, no copy.
        const handed = bytesOf(KEPT_FROM, 3);
        store.put('c', handed);
        assert.equal(store.take('c'), handed);
        // Put again under one key while the first room is asked for.
        store.put('b', bytesOf(KEPT_FROM, 4));
        await until(()=>store.figures().forgone === 3 && store.figures().moved === 1);
        assert.deepEqual({ forgone: store.figures().forgone, moved: store.figures().moved },
            { forgone: 3, moved: 1 });
        assert.equal(store.with('b', bytes=>bytes[0]), bytesOf(KEPT_FROM, 4)[0]);
        assert.equal(cache.under().bodies, 1, 'the one body kept, nothing of those that went');
        store.drop('b');
        const released = await cache.close();
        assert.deepEqual(released, { bodies: 0, bytes: 0, waiting: 0 },
            'the owner goes holding nothing: no granted room left unwritten');
        assert.deepEqual(cache.run.figures().ownerTails, { owners: 0, bodies: 0, bytes: 0 });
    });

test('every body goes to the run\'s cache in its grains: one under a grain with no group alone',
    async()=>{
        const cache = await owner();
        try
        {
            const store = createTexelStore({ cache: cache.names });
            const small = bytesOf(5, 8);
            store.put('small', small.slice());
            store.put('grain', bytesOf(grainsOf(1) + 1, 7));
            await until(()=>store.figures().moved === 2);
            assert.deepEqual(cache.under(), { bodies: 2, bytes: grainsOf(1) + 6,
                hotBytes: grainsOf(1) + 6, placedBytes: 3 * grainsOf(1) },
            'each placed in its grains: one, and two');
            assert.equal(store.figures().plainBytes, 0, 'nothing left in this heap');
            assert.deepEqual(store.take('small'), small);
            store.drop('grain');
            await until(()=>cache.under().bodies === 0);
            assert.equal(cache.under().bodies, 0);
        }
        finally
        {
            await cache.close();
        }
    });

test('a body the cache cannot give back is a loss, said and counted, and reads as zeros',
    async()=>{
        /** @type {[string, string][]} */
        const said = [];
        /** @type {Map<string, Uint8Array>} */
        const held = new Map();
        // A cache that loses what it held: every read a miss once it is in.
        const losing = {
            space: { look: ()=>null, with: ()=>undefined, put: ()=>false, drop: ()=>{},
                dropPrefix: ()=>{},
                fill: ()=>false,
                hold: ()=>null },
            ask: async()=>true,
            /** @param {string} name @param {Uint8Array} bytes */
            put: (name, bytes)=>{
                held.set(name, bytes);
                return true;
            },
            forgo: ()=>{},
        };
        const store = createTexelStore({ cache: losing,
            divergence: (detail, severity)=>said.push([severity, detail]) });
        store.put('a', bytesOf(KEPT_FROM, 1));
        store.put('b', bytesOf(KEPT_FROM, 2));
        await until(()=>store.figures().moved === 2);
        assert.deepEqual(store.with('a', bytes=>[bytes.length, bytes.some(byte=>byte !== 0)]),
            [KEPT_FROM, false]);
        const back = /** @type {Uint8Array} */ (store.take('b'));
        assert.deepEqual([back.length, back.some(byte=>byte !== 0)], [KEPT_FROM, false]);
        assert.equal(store.figures().lost, 2);
        assert.equal(store.figures().cachedBytes, 0);
        assert.equal(store.has('a'), false, 'a lost body is not held');
        assert.equal(said.length, 2);
        assert.ok(said.every(([severity])=>severity === 'loss'));
    });

test('a body refused room, or with no cache under it, stays till it is let go of', async()=>{
    const refusing = {
        space: { look: ()=>null, with: ()=>undefined, put: ()=>false, drop: ()=>{},
            dropPrefix: ()=>{},
            fill: ()=>false,
            hold: ()=>null },
        ask: async()=>false,
        put: ()=>false,
        forgo: ()=>{},
    };
    for (const cache of [refusing, null])
    {
        /** @type {string[]} */
        const said = [];
        const store = createTexelStore({ cache,
            divergence: (_detail, severity)=>said.push(severity) });
        store.put('a', bytesOf(KEPT_FROM, 9));
        await until(()=>store.figures().refused === 1);
        assert.deepEqual(store.with('a', read=>read.slice()), bytesOf(KEPT_FROM, 9));
        store.fill('b', KEPT_FROM, into=>into.set(bytesOf(KEPT_FROM, 5)));
        await until(()=>store.figures().refused === 2);
        assert.deepEqual(store.take('b'), bytesOf(KEPT_FROM, 5));
        assert.equal(store.figures().lost, 0);
        assert.equal(store.figures().plainBytes, KEPT_FROM, 'counted while it is here');
        store.drop('a');
        assert.equal(store.figures().plainBytes, 0);
        assert.deepEqual(said, [], `cache: ${cache !== null}`);
    }
});

test('an offer over the in-flight limit is not taken, and one the cache refuses goes back to'
    + ' its owner: nothing lost, no zeros', async()=>{
    /** @type {string[]} */
    const said = [];
    const refusing = {
        space: { look: ()=>null, with: ()=>undefined, put: ()=>false, drop: ()=>{},
            dropPrefix: ()=>{},
            fill: ()=>false,
            hold: ()=>null },
        ask: async()=>false,
        put: ()=>false,
        forgo: ()=>{},
        inFlightLimit: 2 * KEPT_FROM,
    };
    const store = createTexelStore({ cache: refusing,
        divergence: (_detail, severity)=>said.push(severity) });
    /** @type {Uint8Array[]} */
    const back = [];
    const kept = [1, 2, 3].map(seed=>bytesOf(KEPT_FROM, seed));
    const taken = kept.map((bytes, at)=>store.offer(`l${at}`, bytes, own=>back.push(own)));
    assert.deepEqual(taken, [true, true, false], 'the third is over the limit');
    assert.equal(store.has('l2'), false, 'and not held');
    await until(()=>back.length === 2);
    assert.equal(back[0], kept[0], 'the very bytes come back');
    assert.deepEqual({ plain: store.figures().plainBytes, lost: store.figures().lost,
        declined: store.figures().declined, deferred: store.figures().deferred },
    { plain: 0, lost: 0, declined: 2, deferred: 1 });
    assert.deepEqual(said, []);
    // No cache at all: refused as no room is - the bytes go back to their owner, none kept here.
    /** @type {Uint8Array[]} */
    const given = [];
    const bare = createTexelStore();
    bare.offer('a', kept[0], bytes=>given.push(bytes));
    await until(()=>given.length === 1);
    assert.equal(given[0], kept[0]);
    assert.equal(bare.figures().plainBytes, 0);
});

test('a channel fill uses run memory until grant, drop, take, clear or a failed write', async()=>{
    const cache = await owner();
    const run = await trackedRun();
    const store = createTexelStore({ cache: { ...cache.names, run } });
    try
    {
        const length = KEPT_FROM;
        /** @param {Uint8Array} into */
        const write = into=>{
            assert.ok(liesIn(into, run.memory));
            into.fill(42);
        };
        assert.throws(()=>store.fill('failed', length, ()=>{ throw new Error('stop'); }), /stop/);
        assert.equal(run.count(), 0);
        assert.equal(store.has('failed'), false);
        store.fill('level', length, write);
        assert.equal(run.count(), 1);
        assert.equal(store.with('level', bytes=>bytes[0]), 42);
        await until(()=>store.figures().moved === 1);
        assert.equal(run.count(), 0);
        assert.equal(store.with('level', bytes=>bytes[0]), 42);
        store.fill('one', length, write);
        store.fill('two', length, write);
        store.fill('three', length, write);
        assert.equal(run.count(), 3);
        store.drop('one');
        const taken = store.take('two');
        assert.equal(run.count(), 1);
        store.clear();
        assert.equal(run.count(), 0);
        await until(()=>store.figures().forgone === 3);
        assert.equal(store.figures().forgone, 3);
        assert.equal(taken?.[0], 42);
        assert.notEqual(taken?.buffer, run.memory.buffer);
    }
    finally
    {
        await cache.close();
        run.close();
    }
});

test('refused direct, staged and channel fills are kept, and in no bytes of the run', async()=>{
    const cache = await owner();
    const run = await trackedRun();
    try
    {
        const denied = { ...run, place: ()=>{ throw new NoRoom('texels', 64, 'not-ready'); } };
        for (const into of [
            { ...cache.names, fill: ()=>false },
            { ...cache.names, run: denied },
            { ...cache.names, run, ask: async()=>false },
        ])
        {
            const store = createTexelStore({ cache: into });
            store.fill('level', 64, bytes=>bytes.fill(7));
            await until(()=>store.figures().refused === 1);
            assert.equal(run.count(), 0);
            assert.equal(store.figures().refused, 1);
            assert.deepEqual(store.with('level', bytes=>bytes.slice()),
                new Uint8Array(64).fill(7));
            assert.deepEqual([store.figures().lost, store.figures().cachedBytes,
                store.figures().plainBytes], [0, 0, 64]);
            store.clear();
            assert.equal(store.figures().plainBytes, 0);
        }
    }
    finally
    {
        await cache.close();
        run.close();
    }
});

test('the line says what is kept now and how long ago the oldest of it was put', async()=>{
    const cache = await owner();
    try
    {
        const store = createTexelStore({ cache: cache.names });
        assert.equal(store.line(), '0: 0.00 MiB of 0 put, 0.00 MiB in all');
        store.put('forgotten', new Uint8Array(1 << 20));
        for (let frame = 0; frame < 9; frame++)
        {
            store.put('upload', new Uint8Array(1 << 19));
            store.drop('upload');
        }
        assert.equal(store.line(),
            '1: 1.00 MiB of 10 put, 5.50 MiB in all; the oldest 9 puts ago');
    }
    finally
    {
        await cache.close();
    }
});
