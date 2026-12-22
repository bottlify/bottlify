/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observe } from '../testing/seeded-pieces.js';
import { batchWords, readAnswer, readRequest, transferOf, writeAnswer, writeRequest }
    from './batch-record.js';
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
                    ...indexed ? { record: writeAnswer(words, batch, []) } : { batch } },
                { transfer: transferOf(batch, []) });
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
    const request = { form, formable: [1, 3], kept: ['old', 'other'], jobs: [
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

test('results own their lists after reuse, including failures, diagnostics and kept bodies', ()=>{
    const body = new Uint8Array([3, 5, 7]);
    const kept = [{ name: 'one', bytes: body }, { name: 'two', bytes: body.subarray(1) }];
    /** @type {Parameters<typeof writeAnswer>[1]} */
    const batch = { module: body, packed: body.subarray(0, 2),
        framed: body.subarray(1), digest: 'digest', options: '0123456789abcdef',
        keptAs: ['a', 'b'], keptHow: ['taken', 'emitted: changed'], emitMs: 1, encodeMs: 2,
        results: [{ ok: true, region: { exportName: 'r0', entryTop: 6, instructions: 4,
            labels: [[0xffffffff, 2], [3, 5]], closed: [3], cut: [5], x87RelaxedReads: 9,
            privateLabels: [[7, 3], [8, 3]],
            unsupported: [['a', 1]], refusals: [['b', 2]], relaxedReads: [['c', 3]] } },
        { ok: false, message: 'changed' }] };
    for (const words of [null, new Float64Array(4), new Float64Array(256)])
    {
        const answer = readAnswer(words, structuredClone(writeAnswer(words, batch, kept)));
        words?.fill(0);
        assert.deepEqual(answer, { batch, kept });
        assert.equal(transferOf(answer.batch, answer.kept).length, 1);
    }
});
