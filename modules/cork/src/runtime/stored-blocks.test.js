/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { storedMap } from '../testing/stored-map.js';
import { WordPage } from './record-words.js';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { createCacheTranslationStore }
    from '../../../core/src/layers/cpu/internal/translation-store.js';
import { machine, piece as pieceOfCode, translateUntil } from '../testing/seeded-pieces.js';
import * as recordFrames from './record-frame.js';
import { pieceKeys } from './record-frame.js';
import { StoredBlocks } from './stored-blocks.js';
import { keyOf } from './entries.js';

/** A seeded generator, so a failure names its case. @param {number} seed */
const random = seed=>()=>{
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 2 ** 32;
};

/** A map of blocks over the whole address range and every top. @param {() => number} next @param {number} count */
const someBlocks = (next, count)=>{
    const map = new Map();
    for (let i = 0; i < count; i++)
    {
        map.set(keyOf(Math.floor(next() * 2 ** 32), Math.floor(next() * 9)),
            keyOf(Math.floor(next() * 2 ** 32), Math.floor(next() * 9)));
    }
    return map;
};

test('stored blocks answer as the map they were made from, through a record and back', ()=>{
    for (const seed of [1, 2, 3, 4, 5])
    {
        const next = random(seed);
        const map = someBlocks(next, 2000);
        const blocks = StoredBlocks.fromBytes(storedMap(map).bytes().slice());
        assert.equal(blocks.size, map.size);
        for (const [block, owner] of map)
        {
            assert.equal(blocks.get(block), owner, `seed ${seed}: block ${block}`);
        }
        for (let i = 0; i < 500; i++)
        {
            const absent = keyOf(Math.floor(next() * 2 ** 32), Math.floor(next() * 9));
            assert.equal(blocks.get(absent), map.get(absent));
        }
    }
});

test('a record in the order a map put it is sorted as it is read, and an odd length is none', ()=>{
    const map = new Map([[keyOf(0x500000, 3), keyOf(0x400000, 3)],
        [keyOf(0x100000, 8), keyOf(0x100000, 8)], [keyOf(0x300000, 0), keyOf(0x2ff000, 0)]]);
    const words = new Uint32Array(map.size * 3);
    let at = 0;
    for (const [block, owner] of map)
    {
        words.set([Math.floor(block / 16), Math.floor(owner / 16), (block % 16) << 4 | owner % 16], at);
        at += 3;
    }
    const bytes = new Uint8Array(words.buffer);
    const blocks = StoredBlocks.fromBytes(bytes);
    assert.ok(blocks.sorted());
    assert.deepEqual([...map].map(([block])=>blocks.get(block)), [...map.values()]);
    assert.equal(StoredBlocks.fromBytes(bytes.subarray(0, 13)).size, 0);
    // Unaligned bytes, as a record may be handed in a larger buffer.
    const shifted = new Uint8Array(bytes.length + 1);
    shifted.set(bytes, 1);
    assert.equal(StoredBlocks.fromBytes(shifted.subarray(1)).get(keyOf(0x500000, 3)),
        keyOf(0x400000, 3));
});

test('a record with pieces appended to it reads as the map with the later owners over it', ()=>{
    for (const seed of [11, 12, 13])
    {
        const next = random(seed);
        const map = someBlocks(next, 1500);
        const added = someBlocks(next, 300);
        // Some of them the same as stored, some stored blocks given another owner.
        for (const [block, owner] of [...map].slice(0, 50))
        {
            added.set(block, owner);
        }
        for (const [block] of [...map].slice(50, 100))
        {
            added.set(block, keyOf(0x12345, 1));
        }
        const first = storedMap(map).bytes();
        const piece = storedMap(added).bytes();
        const record = new Uint8Array(first.length + piece.length);
        record.set(first);
        record.set(piece, first.length);
        const blocks = StoredBlocks.fromBytes(record);
        const expected = new Map([...map, ...added]);
        assert.equal(blocks.size, expected.size, `seed ${seed}: each block once`);
        assert.ok(blocks.sorted());
        for (const [block, owner] of expected)
        {
            assert.equal(blocks.get(block), owner, `seed ${seed}: block ${block}`);
        }
    }
});

test('blocks sorted from a map are laid out once, not copied again to their length', ()=>{
    const map = new Map([[keyOf(0x403000, 0), keyOf(0x403000, 0)],
        [keyOf(0x401000, 1), keyOf(0x400f00, 1)], [keyOf(0x402000, 0), keyOf(0x401000, 0)]]);
    const slice = Uint32Array.prototype.slice;
    let sliced = 0;
    /** @type {typeof slice} */
    Uint32Array.prototype.slice = function(start, end){
        sliced++;
        return slice.call(this, start, end);
    };
    let blocks;
    try
    {
        blocks = storedMap(map);
    }
    finally
    {
        Uint32Array.prototype.slice = slice;
    }
    assert.equal(sliced, 0);
    assert.equal(blocks.size, 3);
    for (const [block, owner] of map)
    {
        assert.equal(blocks.get(block), owner);
    }
});

test('blocks are sorted with nothing made for each', async()=>{
    const count = 1000;
    const words = new Uint32Array(storedMap(someBlocks(random(7), count)).words);
    const blocks = new StoredBlocks(words);
    const made = await bytesPerCall(()=>blocks.sortedCopy(), { calls: 400 });
    // Its own words, 12 bytes a block, their order beside them, and what the sort itself takes.
    assert.ok(made / count < 80, `${(made / count).toFixed(0)} bytes a block`);
});

test('an aligned owned record is the block table, a loan or unaligned record is not', ()=>{
    const record = storedMap(new Map([[keyOf(1, 0), keyOf(2, 0)]])).bytes();
    assert.equal(StoredBlocks.fromBytes(record, true).words.buffer, record.buffer);
    assert.notEqual(StoredBlocks.fromBytes(record).words.buffer, record.buffer);
    const offset = new Uint8Array(record.length + 1);
    offset.set(record, 1);
    const blocks = StoredBlocks.fromBytes(offset.subarray(1), true);
    assert.notEqual(blocks.words.buffer, offset.buffer);
    assert.equal(blocks.get(keyOf(1, 0)), keyOf(2, 0));
});

test('blocks gathered for a send are laid out with nothing made for each', async()=>{
    const count = 1000;
    const next = random(9);
    const rows = new WordPage();
    const made = await bytesPerCall(()=>{
        rows.next = 0;
        for (let i = 0; i < count; i++)
        {
            StoredBlocks.putRow(rows, 0x400000 + (next() * 2 ** 24 | 0), 8, 0x400000, 0);
        }
        StoredBlocks.fromRows(rows);
    }, { calls: 300 });
    // By a Map of them it was some 150.
    assert.ok(made / count < 80, `${(made / count).toFixed(0)} bytes a block`);
});

test('what is gathered next leaves the blocks sent before as they were', ()=>{
    const rows = new WordPage();
    StoredBlocks.putRow(rows, 0x1000, 8, 0x2000, 1);
    StoredBlocks.putRow(rows, 0x1000, 8, 0x3000, 2);
    const sent = StoredBlocks.fromRows(rows);
    rows.next = 0;
    StoredBlocks.putRow(rows, 0x9000, 0, 0x9000, 0);
    assert.equal(sent.size, 1);
    assert.equal(sent.get(keyOf(0x1000, 8)), keyOf(0x3000, 2), 'the last owner stands');
});

test('the blocks a store keeps in pieces beside its map are met by the next start', async t=>{
    t.mock.timers.enable({ apis: ['setInterval'] });
    const settle = ()=>new Promise(resolve=>setImmediate(resolve));
    const run = await openRunCache({ budget: 16 << 20 });
    const store = createCacheTranslationStore(run, 'pieces', recordFrames);
    let mapKey = '';
    const seen = { ...store, append: (/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
        mapKey = key;
        return store.append(key, bytes);
    } };
    const starts = Array.from({ length: 24 }, (_, i)=>0x2000 + i * 0x40);
    const program = ()=>{
        const m = machine({ store: seen, bundleId: 'test', batchRegions: 1 });
        starts.forEach(at=>m.write(at, pieceOfCode(at, 20, 3).code));
        return m;
    };
    const first = program();
    await settle();
    for (const at of starts)
    {
        first.runtime.noteHot(at, 0, 9);
        await translateUntil(first, ()=>first.runtime.entryOf(at) >= 0);
        // Each region a send of its own.
        t.mock.timers.tick(3000);
        await settle();
    }
    const there = pieceKeys(mapKey).filter(key=>store.getNow(key) !== null).length;
    assert.ok(there > 0, 'nothing lies in pieces');
    const second = program();
    await settle();
    // Its loops alone, met before their regions' entries.
    for (const at of starts)
    {
        second.runtime.noteHot(at + 10, 0, 9);
    }
    for (let turns = 0; turns < 100; turns++)
    {
        await second.runtime.translatePending();
        await settle();
    }
    assert.deepEqual(starts.filter(at=>second.runtime.entryOf(at) < 0), []);
    const figures = /** @type {any} */ (second.runtime.diagnostics());
    assert.deepEqual([figures.toStoredRegion, figures.cacheMisses], [starts.length, 0]);
    await Promise.all([first.runtime.flush(), second.runtime.flush()]);
    run.close();
});
