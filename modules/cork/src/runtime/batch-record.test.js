/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { observe } from '../testing/seeded-pieces.js';
import { batchWords, readAnswer, readRequest, transferOf, writeAnswer, writeRequest }
    from './batch-record.js';
import { RowWriter, rowAt } from './batch-rows.js';
import { resultOf, resultsOf } from '../testing/batch-results.fixture.js';
import { packRegion, packWords, unpackRegion } from './cache.js';
import { relinkBatch } from './emit-built.js';

/** @param {boolean} indexed @param {number} seed */
async function publish(indexed, seed){
    /** @type {Map<string, Uint8Array>} */
    const records = new Map();
    const store = {
        get: async()=>null,
        put: async(/** @type {string} */ name, /** @type {Uint8Array} */ bytes)=>{
            records.set(name, bytes);
        },
    };
    /** @type {number[][]} */
    const batches = [];
    const { runs } = await observe(seed, { worker: true, translators: 0, holdMs: 0,
        store, bundleId: 'batch', relinkAfter: 0 }, async m=>{
        /** @type {(data: any) => void} */
        let receive;
        /** @type {any} */
        let setup;
        /** @type {Float64Array | null} */
        let words;
        m.runtime.attachTranslator?.({
            post(message, transfer){
                const data = structuredClone(message, { transfer });
                if (data.ready)
                {
                    setup = data.setup;
                    words = batchWords(data.workspace);
                    assert.ok(words);
                    queueMicrotask(()=>receive({ ready: true, indexed }));
                    return;
                }
                const request = indexed ? readRequest(words, data.record, setup.form) : data.relink;
                const { layout, features } = indexed ? setup : data;
                batches.push(request.jobs.map((/** @type {any} */ job)=>job.entry));
                const options = indexed ? { ...setup.options, ...data.options } : data.options;
                const batch = relinkBatch(request, layout, features, options);
                const compiled = new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (
                    batch.module));
                const answer = structuredClone({ id: data.id, compiled,
                    ...indexed ? { record: writeAnswer(words, batch) } : { batch } },
                { transfer: transferOf(batch) });
                assert.equal(batch.module.byteLength, 0);
                queueMicrotask(()=>receive(answer));
            },
            onMessage(handler){ receive = handler; },
            onLost(){},
            terminate(){},
        });
        return 1;
    });
    assert.ok(!runs.includes('untranslated'));
    assert.ok(batches.length > 1);
    assert.ok([...records.keys()].some(key=>key.includes('/module/')));
    assert.ok([...records.keys()].some(key=>!key.includes('/module/')));
    return { batches, records, runs };
}

for (const seed of [11, 23])
{
    test(`indexed and ordinary messages publish identical regions and modules (seed ${seed})`,
        async()=>assert.deepEqual(await publish(true, seed), await publish(false, seed)));
}

test('job offsets preserve optional formation lists, high addresses and an overflow tail', ()=>{
    const form = { maxBlocks: 128 };
    /** @type {Parameters<typeof writeRequest>[1]} */
    const request = { form, formable: [1, 3], from: [undefined, { record: 'r/1', key: 'module/x', module: 'r/2' }], jobs: [
        { entry: 0xfffffff0, hash: 'high', entryTop: 7, floats: true, precision: 'narrow',
            ownWindows: true, copies: true, checked: true, frameFallback: 255, formable: [],
            targets: [[1, [2, 3]], [4, []]], stops: [0xffffffff], bases: [[5, 2 ** 40]] },
        { entry: 0, hash: 'zero', entryTop: -1, checked: false, copies: false, floats: false,
            ownWindows: false, precision: undefined, frameFallback: 0, formable: undefined,
            bases: undefined, stops: undefined },
    ], pages: [[1, new Uint8Array([0x90])]] };
    for (const words of [null, new Float64Array(11), new Float64Array(256)])
    {
        const record = structuredClone(writeRequest(words, request));
        assert.deepEqual(readRequest(words, record, form), { ...request, ram: undefined });
    }
});

/**
 * Tells a writer of a region as an emitter does (`Told`, emit/region.js).
 * @param {RowWriter} writer @param {number} row
 * @param {{ entryTop: number, instructions: number, labels: number[], cut: number[],
 *     closed: number[], x87RelaxedReads: number, privateLabels?: number[],
 *     unsupported: [string, number][], refusals: [string, number][],
 *     relaxedReads: [string, number][] }} region
 */
function tell(writer, row, region){
    writer.at(row).emitted(7, { copiesIndex: -1, ...region });
    const { labels, privateLabels = [] } = region;
    for (let i = 0; i < labels.length; i += 2)
    {
        writer.entry(labels[i], labels[i + 1]);
    }
    region.cut.forEach(label=>writer.cutAt(label));
    region.closed.forEach(start=>writer.closedAt(start));
    for (let i = 0; i < privateLabels.length; i += 2)
    {
        writer.copied(privateLabels[i], privateLabels[i + 1]);
    }
    writer.counted(region.x87RelaxedReads, new Map(region.unsupported),
        new Map(region.refusals), new Map(region.relaxedReads));
}

/** A batch of one region with every list, and one that failed. */
function answerOf(){
    const writer = new RowWriter();
    writer.begin(3);
    tell(writer, 0, { entryTop: 6, instructions: 4, labels: [0xffffffff, 2, 3, 5], closed: [3],
        cut: [5], x87RelaxedReads: 9, privateLabels: [7, 3, 8, 3],
        unsupported: [['a', 1], ['z', 4]], refusals: [['b', 2]], relaxedReads: [['c', 3]] });
    writer.failed(1, 'changed');
    tell(writer, 2, { entryTop: 0, instructions: 1, labels: [16, 0], closed: [], cut: [],
        x87RelaxedReads: 0, unsupported: [], refusals: [], relaxedReads: [] });
    return writer.end();
}

test('results own their lists after reuse, including failures and diagnostics', ()=>{
    const body = new Uint8Array([3, 5, 7]);
    /** @type {Parameters<typeof writeAnswer>[1]} */
    const batch = { module: body, packed: body.subarray(0, 2),
        framed: body.subarray(1), digest: 'digest', options: '0123456789abcdef',
        how: ['taken', 'emitted: changed', 'taken'], emitMs: 1, encodeMs: 2, rows: answerOf() };
    const said = [{ ok: true, region: { exportName: 'r0', entryTop: 6, instructions: 4,
        labels: [0xffffffff, 2, 3, 5], closed: [3], cut: [5], x87RelaxedReads: 9,
        privateLabels: [7, 3, 8, 3], unsupported: [['a', 1], ['z', 4]], refusals: [['b', 2]],
        relaxedReads: [['c', 3]] } }, { ok: false, message: 'changed' },
    { ok: true, region: { exportName: 'r2', entryTop: 0, instructions: 1, labels: [16, 0],
        closed: [], cut: [], x87RelaxedReads: 0, unsupported: [], refusals: [],
        relaxedReads: [] } }];
    assert.deepEqual(resultsOf(batch), said);
    const whole = batch.rows.words.length;
    for (const words of [null, new Float64Array(4), new Float64Array(Math.ceil(whole / 2)),
        new Float64Array(256)])
    {
        const record = structuredClone(writeAnswer(words, batch));
        assert.equal(record.rows.words === null, words !== null && 2 * words.length >= whole);
        const answer = readAnswer(words, record);
        words?.fill(0);
        assert.deepEqual(resultsOf(answer), said);
        assert.deepEqual({ ...answer, rows: undefined }, { ...batch, rows: undefined });
        assert.equal(transferOf(answer).length, 1);
    }
});

test('a row is stored as the same bytes as its region written out, and taken back the same', ()=>{
    let state = 7;
    const pick = (/** @type {number} */ n)=>{
        state = Math.imul(state, 1664525) + 1013904223 >>> 0;
        return Math.floor(state / 2 ** 32 * n);
    };
    const some = (/** @type {number} */ most, /** @type {() => number} */ one)=>
        Array.from({ length: pick(most + 1) }, one);
    const word = ()=>pick(2 ** 32);
    const writer = new RowWriter();
    for (let round = 0; round < 200; round++)
    {
        const count = 1 + pick(5);
        writer.begin(count);
        for (let row = 0; row < count; row++)
        {
            const blocks = pick(round % 20 === 0 ? 600 : 12);
            tell(writer, row, { entryTop: pick(8), instructions: pick(500),
                labels: Array.from({ length: 2 * blocks }, word), cut: some(3, word),
                closed: some(3, word), x87RelaxedReads: pick(2),
                ...pick(2) === 0 ? {} : { privateLabels: some(4, word).flatMap(at=>[at, word()]) },
                unsupported: pick(3) === 0 ? [['x', 1]] : [], refusals: [], relaxedReads: [] });
        }
        const rows = writer.end();
        /** @type {[number, number][]} */
        const bases = some(2, word).map(at=>[at, pick(2 ** 40)]);
        /** @type {[number, number[]][]} */
        const targets = some(2, word).map(at=>[at, some(3, word)]);
        const as = { moduleKey: 'cork/1/module/'.padEnd(14 + pick(9), 'k'),
            options: '00ff00ff12345678', linked: pick(2) === 0,
            shape: { hash: '0123456789abcdef', stops: some(3, ()=>pick(2 ** 40)), bases, targets,
                ...pick(2) === 0 ? { wide: true } : {} } };
        for (let row = 0; row < count; row++)
        {
            const one = resultOf(rows, row);
            assert.ok(one.ok);
            const bytes = packWords(rows.words, rowAt(rows, row), as);
            assert.deepEqual(bytes,
                packRegion({ ...one.region, ...as, module: new Uint8Array(0) }));
            const again = new RowWriter();
            again.begin(count);
            again.taken(row, /** @type {any} */ (unpackRegion(bytes)).words);
            assert.deepEqual(resultOf(again.end(), row), { ok: true, region: { ...one.region,
                unsupported: [], x87RelaxedReads: 0 } });
        }
    }
});

test('an answer read and its regions stored make the words they are kept as, and no object a'
    + ' region', async()=>{
    // An answer of these was 700 bytes a region in objects and lists, and a record's writing
    // 920 past the record; an array of its own costs 200 beside its bytes.
    const writer = new RowWriter();
    const count = 32;
    writer.begin(count);
    const labels = Array.from({ length: 40 }, (_, i)=>0x401000 + i);
    for (let row = 0; row < count; row++)
    {
        tell(writer, row, { entryTop: 0, instructions: 90, labels, closed: [0x401002], cut: [3],
            x87RelaxedReads: 0, unsupported: [], refusals: [], relaxedReads: [] });
    }
    const words = new Float64Array(4096);
    const record = writeAnswer(words, { module: new Uint8Array(1), options: '', emitMs: 0,
        encodeMs: 0, rows: writer.end() });
    const kept = 4 * record.length;
    const answer = await bytesPerCall(()=>readAnswer(words, record), { calls: 2000 });
    assert.ok(answer < kept + 32 * count, `${answer} bytes for an answer of ${kept}`);
    const { rows } = readAnswer(words, record);
    const as = { moduleKey: 'cork/1/module/12', options: '00ff00ff12345678',
        shape: { hash: '0123456789abcdef' } };
    let row = 0;
    const { length } = packWords(rows.words, rowAt(rows, 0), as);
    const stored = await bytesPerCall(()=>{
        packWords(rows.words, rowAt(rows, row), as);
        row = (row + 1) % count;
    }, { calls: 5000 });
    assert.ok(stored < length + 260, `${stored} bytes for a record of ${length}`);
});
