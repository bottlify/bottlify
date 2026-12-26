/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { observe } from '../testing/seeded-pieces.js';
import { RecordWords, batchWords, isBatch, readAnswer, readRequest, transferOf, writeAnswer,
    writeRequest } from './batch-record.js';
import { RowWriter, rowAt } from './batch-rows.js';
import { resultOf, resultsOf } from '../testing/batch-results.fixture.js';
import { packRegion, packWords, unpackRegion } from './cache.js';
import { hexOf } from '../hash.js';
import { relinkBatch } from './emit-built.js';

/** @param {boolean} indexed @param {number} seed */
async function publish(indexed, seed){
    /** As text: what differs of two maps of bytes took gigabytes to say. @type {Map<string, string>} */
    const records = new Map();
    const store = {
        get: async()=>null,
        put: async(/** @type {string} */ name, /** @type {Uint8Array} */ bytes)=>{
            records.set(name, Buffer.from(bytes).toString('base64'));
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
        /** @type {ReturnType<typeof batchWords>} */
        let words;
        m.runtime.attachTranslator?.({
            post(message, transfer){
                const data = structuredClone(message, { transfer });
                if (data.ready)
                {
                    setup = data.setup;
                    words = batchWords(data.workspace);
                    assert.ok(words.limit > 0);
                    queueMicrotask(()=>receive({ ready: true, indexed }));
                    return;
                }
                assert.equal(isBatch(data), indexed);
                const asked = indexed ? readRequest(words, data, setup.form) : data;
                const request = asked.relink;
                const { layout, features } = indexed ? setup : data;
                batches.push(request.jobs.map((/** @type {any} */ job)=>job.entry));
                const options = indexed ? { ...setup.options, ...asked.options } : data.options;
                const batch = relinkBatch(request, layout, features, options);
                const answer = structuredClone(indexed ? writeAnswer(words, { id: asked.id, batch })
                    : { id: data.id, batch }, { transfer: transferOf(batch) });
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
        async t=>{
            // A region stops at a loop already published, and takes in one that is not yet: with
            // modules compiled beside the test, which it is was the engine's to say.
            t.mock.method(WebAssembly, 'compile',
                async(/** @type {Uint8Array<ArrayBuffer>} */ bytes)=>new WebAssembly.Module(bytes));
            assert.deepEqual(await publish(true, seed), await publish(false, seed));
        });
}

/** A job read, without what it is kept by. @param {any} job */
const asSent = job=>{
    const { high, low, ...sent } = structuredClone({ ...job });
    assert.equal(sent.hash, hexOf(high, low));
    delete sent.room;
    return sent;
};

test('job offsets preserve optional formation lists, high addresses and an overflow tail', ()=>{
    const form = { maxBlocks: 128 };
    /** @type {Parameters<typeof writeRequest>[1]['relink']} */
    const request = { form, formable: [1, 3], from: [undefined, { record: 'r/1', key: 'module/x',
        module: 'r/2' }], jobs: [
        { entry: 0xfffffff0, hash: 'fedcba9876543210', entryTop: 7, floats: true,
            precision: 'narrow',
            ownWindows: true, copies: true, checked: true, frameFallback: 255, formable: [],
            targets: [[1, [2, 3]], [4, []]], stops: [0xffffffff], bases: [[5, 2 ** 40]] },
        { entry: 0, hash: '0000000000000001', entryTop: -1, checked: false, copies: false,
            floats: false,
            ownWindows: false, precision: undefined, frameFallback: 0, formable: undefined,
            bases: undefined, stops: undefined, targets: undefined },
    ], pages: [[1, new Uint8Array([0x90])]] };
    const options = { checkReads: true, flat: false, looseStacks: true };
    for (const words of [null, new Float64Array(11), new Float64Array(256)])
    {
        const row = new RecordWords(words);
        const sent = structuredClone(writeRequest(row, { id: 7, relink: request, options,
            keeps: true, ahead: ['r1'], storeVersion: 316, frames: true }));
        assert.ok(isBatch(sent));
        const read = readRequest(row, sent, form);
        const relink = { ...read.relink, jobs: read.relink.jobs.map(asSent) };
        assert.deepEqual({ ...read, relink },
            { id: 7, relink: { ...request, ram: undefined }, options, keeps: true, ahead: ['r1'],
                storeVersion: 316, frames: true, first: undefined, room: null });
    }
});

/** What a runtime asks of a translator with all the run's places in it. @param {number} high */
const firstAsked = high=>{
    const { buffer } = RUN;
    const ram = { buffer, tables: high + 1, mmu: undefined, pageFlags: high + 3,
        entryBytes: /** @type {const} */ (8), ramBase: high, codeBase: 2 ** 33, pages: [] };
    return { relink: { form: { maxBlocks: 128 }, jobs: [],
        ram: { ...ram, pages: [5, 2 ** 20] } }, first: {
        jobs: Uint32Array.of(1, 0xffffffff, 3), count: 1, ram, around: { buffer, most: 100,
            held: { buffer, keyMask: 0xffff, keys: [high, -1, 4096], rows: [8192], facts: [] },
            switchOnce: true, seen: { at: high + 9, mask: 0xfffff },
            stacks: { runs: [1, 5, 9, 12] }, stubs: [7, 8],
            claimed: { buffer, at: 4096, length: 1024, ticket: 1023, before: [3, 4] },
            fresh: { checked: true, precision: /** @type {const} */ ('wide'), floats: undefined,
                frameFallback: 5, ownWindows: true } } },
    room: [new Uint8Array(buffer, 65536, 4096), new Uint8Array(buffer, 0, 8)] };
};
const RUN = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });

test('a batch whose places are the run\'s is a number, whatever it asks to be formed', ()=>{
    const row = new RecordWords(new Float64Array(512));
    for (const high of [16, 2 ** 40])
    {
        const { relink, first, room } = firstAsked(high);
        const sent = writeRequest(row, { id: 3, relink, first, room, ownRam: true,
            ownAround: true });
        assert.equal(sent, 3);
        const asked = readRequest(row, sent, relink.form, RUN);
        assert.deepEqual(asked.relink.ram, relink.ram);
        const { jobs, ...rest } = /** @type {NonNullable<typeof asked.first>} */ (asked.first);
        const { jobs: given, ...wanted } = first;
        assert.deepEqual([...jobs.subarray(0, 3)], [...given]);
        assert.deepEqual(rest, wanted);
        assert.deepEqual(asked.room?.map(one=>[one.byteOffset, one.length]),
            [[65536, 4096], [0, 8]]);
        // The next one's, with none of it: nothing of the last is left.
        const bare = { ...first, around: { ...first.around, held: null, seen: null, stacks: null,
            stubs: [], claimed: null } };
        writeRequest(row, { id: 4, relink, first: bare, ownRam: true, ownAround: true });
        assert.deepEqual(readRequest(row, 4, relink.form, RUN).first?.around, bare.around);
    }
});

test('memories that are not the run\'s go with the message', ()=>{
    const { relink, first } = firstAsked(16);
    const row = new RecordWords(new Float64Array(512));
    const other = new SharedArrayBuffer(16);
    const sent = writeRequest(row, { id: 3, relink: { ...relink, ram: { ...relink.ram,
        buffer: other } }, first: { ...first, ram: { ...first.ram, buffer: other } },
    ownAround: true });
    const asked = readRequest(row, sent, relink.form, RUN);
    assert.deepEqual([asked.relink.ram?.buffer, asked.first?.ram.buffer], [other, other]);
    assert.equal(asked.first?.around.buffer, RUN.buffer);
});

/** A batch of one region with every list, and one that failed. */
function answerOf(){
    const writer = new RowWriter();
    writer.begin(3);
    writer.emitted(0, { entryTop: 6, instructions: 4, labels: [0xffffffff, 2, 3, 5], closed: [3],
        cut: [5], x87RelaxedReads: 9, privateLabels: [7, 3, 8, 3],
        unsupported: [['a', 1], ['z', 4]], refusals: [['b', 2]], relaxedReads: [['c', 3]] });
    writer.failed(1, 'changed');
    writer.emitted(2, { entryTop: 0, instructions: 1, labels: [16, 0], closed: [], cut: [],
        x87RelaxedReads: 0, unsupported: [], refusals: [], relaxedReads: [] });
    return writer.end();
}

/** What a translator says past its batch. */
const PAST = { large: ['r1'], firstCalls: { functions: 2, bytes: 300, largest: 200 }, busyMs: 1.5,
    packMs: 0.25, made: { needed: 4096, own: 3, short: true },
    emitters: { counts: [1, 20, 0.5, 0, 0, 0, 1, 20, 0.125], why: /** @type {[string, number][]} */ (
        [['a routine', 2]]), layers: undefined },
    formed: { stops: { unrun: 2, held: 1 }, rows: { count: 1, text: ['c8'],
        words: Uint32Array.of(1, 0xffffffff, 3) } } };

test('an answer that lies in the run is a number', ()=>{
    const module = new Uint8Array(RUN.buffer, 128, 64);
    const batch = { module, packed: new Uint8Array(RUN.buffer, 64, 128),
        options: '0123456789abcdef',
        emitMs: 0, encodeMs: 0, digest: '1fedcba98-40',
        rows: { count: 1, text: [], words: Uint32Array.of(0, 0) } };
    const row = new RecordWords(new Float64Array(128));
    const { formed } = PAST;
    const sent = writeAnswer(row, { ...PAST, id: 5, batch,
        emitters: { counts: PAST.emitters.counts },
        formed: { ...formed, rows: { ...formed.rows, text: [] } } });
    assert.equal(sent, 5);
    const answer = readAnswer(row, sent, RUN);
    assert.deepEqual([answer.batch.module.byteOffset, answer.batch.module.length,
        answer.batch.packed?.byteOffset, answer.batch.digest], [128, 64, 64, '1fedcba98-40']);
    assert.deepEqual(transferOf(batch), []);
});

test('results own their lists after reuse, including failures and diagnostics', ()=>{
    const body = new Uint8Array([3, 5, 7]);
    /** @type {Parameters<typeof writeAnswer>[1]['batch']} */
    const batch = { module: body, packed: body.subarray(0, 2),
        framed: body.subarray(1), digest: 'abc01234567-3', options: '0123456789abcdef',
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
        const row = new RecordWords(words);
        const sent = structuredClone(writeAnswer(row, { id: 9, batch, ...PAST }));
        assert.equal(/** @type {any} */ (sent).rows === undefined, words?.length === 256);
        const { id, batch: answer, ...past } = readAnswer(row, sent);
        assert.deepEqual({ ...past, formed: { ...past.formed, rows: { ...past.formed?.rows,
            words: [...past.formed?.rows.words ?? []] } } }, { ...PAST, formed: { ...PAST.formed,
            rows: { ...PAST.formed.rows, words: [...PAST.formed.rows.words] } } });
        words?.fill(0);
        assert.equal(id, 9);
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
            writer.emitted(row, { entryTop: pick(8), instructions: pick(500),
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
        writer.emitted(row, { entryTop: 0, instructions: 90, labels, closed: [0x401002], cut: [3],
            x87RelaxedReads: 0, unsupported: [], refusals: [], relaxedReads: [] });
    }
    const words = new RecordWords(new Float64Array(4096));
    const rowsMade = writer.end();
    const record = writeAnswer(words, { id: 1, batch: { module: new Uint8Array(1),
        options: '0123456789abcdef', emitMs: 0, encodeMs: 0, rows: rowsMade } });
    const kept = 4 * rowsMade.words.length;
    const answer = await bytesPerCall(()=>readAnswer(words, record), { calls: 2000 });
    assert.ok(answer < kept + 32 * count, `${answer} bytes for an answer of ${kept}`);
    const { batch: { rows } } = readAnswer(words, record);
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
