/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import {
    CACHE_VERSION, RECORD_ROOM, cacheKeys, memoryTranslationStore, moduleKey, packRegion,
    seedRecords, unpackRegion,
} from './cache.js';
import { random } from '../testing/sequences.js';
import { summaryOfLists } from '../testing/summary-lists.js';
import { ModuleBuilder } from '../wasm/encoder.js';

/** What a record says, every part asked for. @param {any} read */
const said = read=>(read === null ? null : { module: [...read.module],
    labels: Array.from(read.labels),
    cut: read.cut, closed: read.closed,
    privateLabels: read.privateLabels && Array.from(read.privateLabels),
    entryTop: read.entryTop, instructions: read.instructions, exportName: read.exportName,
    moduleKey: read.moduleKey, options: read.options, linked: read.linked, shape: read.shape });

test('records of every shape read back as they were put, from any byte; damaged, they are a miss or'
    + ' read without a fault', ()=>{
    const next = random(0x227);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const some = (/** @type {number} */ most, /** @type {() => any} */ one)=>
        Array.from({ length: pick(most) }, one);
    const maybe = (/** @type {any} */ value)=>(pick(2) ? value : {});
    const word = ()=>[pick(2 ** 32), 0xffffffff, 0][pick(3)];
    // As a run's samples and registers give them, past 4 GiB too.
    const address = ()=>[pick(2 ** 32), pick(2 ** 47), 2 ** 32 - 1, -4][pick(4)];
    const flag = (/** @type {string} */ name)=>maybe({ [name]: true });
    let misses = 0;
    for (let round = 0; round < 3000; round++)
    {
        const summary = summaryOfLists({ pages: new Set(some(4, ()=>pick(2 ** 20))), plan: {
            spans: some(5, ()=>[4096, 4096 + pick(99)]), named: some(3, word), tables: [],
            helpers: [] } });
        const region = { module: Uint8Array.from(some(9, ()=>pick(256))),
            labels: some(9, ()=>[word(), pick(65536)]).flat(), cut: some(4, ()=>pick(65536)),
            entryTop: pick(9), instructions: pick(99999),
            ...maybe({ closed: [word(), ...some(3, word)] }),
            ...maybe({ privateLabels: some(3, ()=>[pick(65536), word()]).flat() }),
            ...maybe({ exportName: `r${pick(3000)}` }), ...maybe({ linked: true }),
            ...maybe({ moduleKey: `cork/227st/x-${pick(9)}/a b/module/${pick(1e9).toString(16)}-1f` }),
            ...maybe({ options: `${(1 + pick(2 ** 32 - 1)).toString(16).padStart(8, '0')}${
                word().toString(16).padStart(8, '0')}` }),
            ...maybe({ shape: { hash: pick(2 ** 32).toString(16).padStart(8, '0')
                + pick(2 ** 32).toString(16).padStart(8, '0'),
            ...flag('wide'), ...flag('narrow'), ...flag('floats'), ...flag('moved'),
            ...flag('checked'), ...flag('ownWindows'), ...flag('copies'),
            ...maybe({ frameFallback: 1 + pick(3) }), ...maybe({ stops: some(4, address) }),
            ...maybe({ bases: some(3, ()=>[pick(16), address()]) }),
            ...maybe({ targets: some(3, ()=>[address(), some(4, address)]) }),
            ...maybe({ summary }) } }) };
        const packed = packRegion(/** @type {any} */ (region));
        const past = pick(4);
        const bytes = new Uint8Array(packed.length + past).subarray(past);
        bytes.set(packed);
        assert.deepEqual(said(unpackRegion(bytes)), said({ ...region }), `round ${round}`);
        const damaged = bytes.slice();
        damaged[8 + pick(damaged.length - 8 - region.module.length)] ^= 1 << pick(8);
        misses += said(unpackRegion(damaged)) === null ? 1 : 0;
        const short = said(unpackRegion(bytes.subarray(0, pick(bytes.length))));
        assert.ok(short === null || short.module.length < region.module.length);
    }
    assert.ok(misses > 500, `${misses} damaged records refused`);
});

test('a record round-trips, and bytes of another version or shape are a miss', ()=>{
    const region = {
        module: new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 9, 9]),
        labels: [0x1000, 0, 0x1010, 1],
        cut: [1], entryTop: 6, instructions: 42,
    };
    const bytes = packRegion(region);
    const back = unpackRegion(bytes);
    assert.ok(back);
    assert.deepEqual([...back.module], [...region.module]);
    assert.deepEqual(Array.from(back.labels), region.labels);
    assert.deepEqual(back.cut, [1]);
    assert.equal(back.entryTop, 6);
    assert.equal(back.instructions, 42);
    assert.equal(back.closed, undefined, 'no closed blocks, none kept');
    assert.deepEqual(unpackRegion(packRegion({ ...region, closed: [0x1010] }))?.closed, [0x1010],
        'the blocks inside the loops with no entry, which the runtime answers for');
    assert.equal(back.shape, undefined, 'a module\'s record has no shape');
    /** @type {import('./cache.js').RegionShape} */
    const shape = { hash: '0123456789abcdef', targets: [[0x1004, [0x2000]]],
        narrow: true, checked: true };
    assert.deepEqual(unpackRegion(packRegion({ ...region, shape }))?.shape, shape,
        'what forming made of the region, to form it again so');
    // A summary comes back as its words, at whatever byte they lay; the module after it whole.
    const summary = summaryOfLists({ pages: new Set([1]), plan: { spans: [[0x1000, 0x1010]],
        named: [7], tables: [], helpers: [] } });
    for (const past of [0, 1, 2, 3])
    {
        const packed = packRegion({ ...region, shape: { ...shape, summary } });
        const summed = new Uint8Array(packed.length + past).subarray(past);
        summed.set(packed);
        const read = unpackRegion(summed);
        assert.deepEqual(read?.shape, { ...shape, summary });
        assert.deepEqual([...read?.module ?? []], [...region.module]);
        assert.equal(unpackRegion(summed.subarray(0, summed.length - region.module.length - 4)),
            null, 'a summary past the end');
        const wrong = summed.slice();
        // Its first word, how many blocks it says.
        wrong[summed.length - region.module.length - summary.byteLength]++;
        assert.equal(unpackRegion(wrong), null, 'words that are no whole summary');
    }
    const other = new Uint8Array(bytes);
    new DataView(other.buffer).setUint32(4, CACHE_VERSION + 1, true);
    assert.equal(unpackRegion(other), null, 'another version');
    assert.equal(unpackRegion(bytes.subarray(0, 8)), null, 'too short');
    const torn = new Uint8Array(bytes);
    new DataView(torn.buffer).setUint32(8, 1 << 20, true);
    assert.equal(unpackRegion(torn), null, 'a header past the end');
    assert.equal(unpackRegion(new Uint8Array(40)), null, 'not a record');
});

test('the key changes with every input', ()=>{
    const base = {
        version: 1, features: { simd: true, tailCalls: true }, layoutId: 'abc', bundleId: 'game',
        entry: 0x401000, kept: '3-s',
    };
    const key = cacheKeys(base)(base.entry, base.kept);
    assert.equal(key, 'cork/1st-/abc/game/401000/3-s');
    for (const change of [
        { version: 2 }, { features: { simd: false, tailCalls: true } }, { layoutId: 'abd' },
        { bundleId: 'other' }, { entry: 0x401001 }, { kept: '3' },
        { features: { simd: true, tailCalls: true, defaultNaNNegative: true } },
        { variant: 'S' }, { variant: 'pb077' },
    ])
    {
        const other = { ...base, ...change };
        assert.notEqual(cacheKeys(other)(other.entry, other.kept), key, JSON.stringify(change));
    }
});

test('the memory store keeps what it is given', async()=>{
    const store = memoryTranslationStore();
    assert.equal(await store.get('a'), null);
    await store.put('a', new Uint8Array([1, 2]));
    assert.deepEqual([...(await store.get('a') ?? [])], [1, 2]);
    assert.equal(store.size(), 1);
});

test('a growing memory record reuses its capacity and exposes only the written bytes', async()=>{
    const store = memoryTranslationStore();
    const source = new Uint8Array(100).fill(3);
    await store.put('blocks', source.subarray(5, 6));
    const buffers = new Set();
    const expected = Uint8Array.from({ length: 1025 }, (_, i)=>i ? i : 3);
    for (let i = 1; i < expected.length; i++)
    {
        await store.append('blocks', Uint8Array.of(expected[i]));
        store.withRecord?.('blocks', bytes=>{
            buffers.add(bytes.buffer);
            assert.equal(bytes.length, i + 1);
            assert.equal(bytes[i], expected[i]);
        });
    }
    assert.ok(buffers.size <= 20, `${buffers.size} arrays for 1024 additions`);
    assert.ok(source.every(byte=>byte === 3), 'no writes into the supplied array beyond its view');
    const copy = await store.get('blocks');
    assert.deepEqual(copy, expected);
    copy?.fill(0);
    const laid = new Uint8Array(expected.length);
    assert.equal(store.layRecord?.('blocks', (length, write)=>{
        assert.equal(length, expected.length);
        write(laid);
        return true;
    }), true);
    assert.deepEqual(laid, expected, 'a caller owns its get result');
    await store.put('blocks', Uint8Array.of(7));
    await store.append('blocks', new Uint8Array(0));
    assert.deepEqual(await store.get('blocks'), Uint8Array.of(7));
    await store.append('new', Uint8Array.of(8));
    assert.deepEqual(await store.get('new'), Uint8Array.of(8));
    assert.equal(store.size(), 2);
});

test('a module\'s key sees its bytes past 32 bits, and the emitting settings', ()=>{
    const of = { version: 1, features: { simd: true, tailCalls: true }, layoutId: 'abc',
        bundleId: 'game' };
    const key = moduleKey(of, new Uint8Array([1, 2, 3]));
    assert.match(key, /^cork\/1st-\/abc\/game\/module\/[0-9a-f]{9,16}-3$/);
    assert.notEqual(moduleKey(of, new Uint8Array([1, 2, 4])), key);
    assert.notEqual(moduleKey({ ...of, variant: 'S' }, new Uint8Array([1, 2, 3])), key);
});

test('a seed takes the region records and the modules they name, and nothing else', ()=>{
    const nameOf = (/** @type {string} */ key)=>`name(${key})`;
    const module = (/** @type {number} */ fill)=>packRegion({ module: new Uint8Array(8).fill(fill),
        labels: [], cut: [], entryTop: 0, instructions: 0 });
    const region = (/** @type {string} */ key, linked = false)=>packRegion({
        module: new Uint8Array(0), moduleKey: key, labels: [0x1000, 0], cut: [], entryTop: 0,
        instructions: 3, exportName: 'r0', ...(linked ? { linked: true } : {}) });
    const otherVersion = region('batch');
    new DataView(otherVersion.buffer).setUint32(4, CACHE_VERSION - 1, true);
    /** @type {[string, Uint8Array][]} */
    const records = [
        ['a', region('relinked', true)], ['b', region('batch')],
        ['name(batch)', module(1)], ['name(relinked)', module(2)],
        ['name(gone)', module(3)], ['old', otherVersion],
    ];
    assert.deepEqual(seedRecords(records, nameOf).map(([name])=>name),
        ['a', 'b', 'name(batch)', 'name(relinked)']);
});

test('a record is kept and read under the version it is asked for', ()=>{
    const bytes = packRegion({ module: Uint8Array.of(1, 2, 3), labels: [], cut: [], entryTop: 0,
        instructions: 1 }, CACHE_VERSION + 5);
    assert.equal(unpackRegion(bytes), null, 'the translator\'s own version is another');
    assert.deepEqual([...(unpackRegion(bytes, CACHE_VERSION + 5)?.module ?? [])], [1, 2, 3]);
});

test('a module made with room before it is packed with its record\'s header there, not copied',
    ()=>{
        const builder = new ModuleBuilder();
        const module = builder.toBytes(RECORD_ROOM);
        assert.equal(module.byteOffset, RECORD_ROOM, 'room before the bytes, in their buffer');
        const region = { module, labels: [], cut: [],
            entryTop: 0, instructions: 0 };
        const record = packRegion(region, CACHE_VERSION, true);
        assert.equal(record.buffer, module.buffer, 'a view over the module\'s buffer');
        assert.deepEqual([...record], [...packRegion(region)], 'the same bytes as a copy');
        const back = unpackRegion(record);
        assert.deepEqual([...(back?.module ?? [])], [...module]);
        const tight = new Uint8Array(module);
        assert.notEqual(packRegion({ ...region, module: tight }, CACHE_VERSION, true).buffer,
            tight.buffer, 'no room, copied');
    });

test('regions of many batches looked up together have their modules\' keys made once', async()=>{
    const keys = Array.from({ length: 60 }, (_, i)=>`cork/300stS/layout/title.exe/module/${
        (0x9e3779b1 * (i + 1) >>> 0).toString(16)}-${i}`);
    const records = keys.map(key=>unpackRegion(packRegion({ module: new Uint8Array(0),
        labels: [0x401000, 0], cut: [], entryTop: 0, instructions: 1, moduleKey: key })));
    assert.deepEqual(records.map(record=>record?.moduleKey), keys);
    const made = await bytesPerCall(()=>{
        for (let i = 0; i < records.length; i++)
        {
            assert.ok(records[i]?.moduleKey !== undefined);
        }
    }, { calls: 1000 });
    assert.ok(made / records.length < 8, `${(made / records.length).toFixed(0)} bytes a record`);
});
