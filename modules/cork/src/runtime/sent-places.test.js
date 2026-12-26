/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { placeTestWorkspace } from '../testing/workspace.fixture.js';
import { machine, piece, translateUntil } from '../testing/seeded-pieces.js';
import { openTranslationWorker } from './translator.js';
import { translatorWorkerUrl } from './runtime.js';
import { bytesHere, bytesSent, placeHere, placeSent } from './sent-places.js';

before(placeTestWorkspace);

/**
 * Every shared buffer a message carries, and by what name.
 * @param {any} value @param {string} [name] @returns {[string, SharedArrayBuffer][]}
 */
function buffersIn(value, name = ''){
    if (value instanceof SharedArrayBuffer)
    {
        return [[name, value]];
    }
    if (value === null || typeof value !== 'object' || value instanceof ArrayBuffer)
    {
        return [];
    }
    if (ArrayBuffer.isView(value))
    {
        return buffersIn(value.buffer, name);
    }
    if (value instanceof WebAssembly.Memory)
    {
        return [[name, /** @type {any} */ (value.buffer)]];
    }
    return Object.entries(value).flatMap(([key, one])=>buffersIn(one, `${name}.${key}`));
}

test('past the first message none between a runtime and its translator carries the run\'s memory',
    async()=>{
        const run = await createMemory({ memory: { hot: 64 << 20 } });
        const m = machine({ worker: true, translators: 0, run, relinkAfter: 4, relinkQuiet: 0,
            relinkUnrun: true, batchRegions: 2 }, { shared: true });
        const own = m.memory.buffer.byteLength;
        assert.notEqual(own, run.memory.buffer.byteLength, 'told apart by their lengths');
        const adapter = await openTranslationWorker(/** @type {string} */ (translatorWorkerUrl()));
        assert.ok(adapter);
        /** @type {string[]} */
        const carried = [];
        const seen = { first: 0, relink: 0, lent: 0, answers: 0, inPlace: 0, setup: 0 };
        const note = (/** @type {string} */ way, /** @type {any} */ message)=>carried.push(
            ...buffersIn(message).filter(([, { byteLength }])=>byteLength !== own)
                .map(([name])=>way + name));
        const starts = Array.from({ length: 12 }, (_, i)=>0x2000 + 0x1000 * i);
        try
        {
            m.runtime.attachTranslator?.({ ...adapter,
                post(message, transfer){
                    if (message.ready === true)
                    {
                        seen.setup += buffersIn(message).length;
                    }
                    else
                    {
                        note('asked', message);
                        seen.first += Number(message.first !== undefined);
                        seen.relink += Number(message.record?.ram !== undefined);
                        seen.lent += message.room?.length ?? 0;
                    }
                    adapter.post(message, transfer);
                },
                onMessage: handler=>adapter.onMessage(data=>{
                    if (data.record !== undefined)
                    {
                        note('answered', data);
                        seen.answers++;
                        seen.inPlace += Number(typeof data.record.module.at === 'number');
                    }
                    handler(data);
                }) });
            starts.forEach((at, i)=>m.write(at, piece(i, 50, 3).code));
            starts.forEach(at=>m.runtime.noteHot(at, 0, 2));
            await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0)
                && /** @type {any} */ (m.runtime.diagnostics()).relinks > 0);
            for (const [i, at] of starts.entries())
            {
                assert.equal(m.runtime.run(m.runtime.entryOf(at), 1000).kind, 'halt', `piece ${i}`);
            }
        }
        finally
        {
            await m.runtime.flush();
        }
        assert.ok(Object.values(seen).every(count=>count > 0), JSON.stringify(seen));
        assert.deepEqual([...new Set(carried)], []);
    });

test('bytes and buffers come back as they were: the run\'s by their place, others themselves', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 3, shared: true });
    const there = new Uint8Array(memory.buffer, 100, 7);
    there.set([1, 2, 3, 4, 5, 6, 7]);
    memory.grow(2);
    const back = bytesHere(structuredClone(bytesSent(there)), memory);
    assert.deepEqual([back.byteOffset, [...back]], [100, [1, 2, 3, 4, 5, 6, 7]]);
    const own = new Uint8Array(4).subarray(1, 3);
    assert.equal(bytesHere(bytesSent(own), memory), own);
    assert.equal(bytesHere(bytesSent(undefined), memory), undefined);
    const other = new SharedArrayBuffer(8);
    assert.equal(placeSent({ buffer: memory.buffer }, true).buffer, null);
    assert.equal(placeHere({ buffer: null }, memory).buffer.byteLength, 3 * 65536);
    assert.equal(placeHere(placeSent({ buffer: other }, false), memory).buffer, other);
});
