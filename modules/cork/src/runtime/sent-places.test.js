/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A batch and its answer cross with no buffer of the run's memory in them, and read the same. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { answerOf, batchOf, sentAnswer, sentBatch } from './sent-places.js';

/** The shared buffers a message has, wherever they are. @param {any} value */
const sharedIn = value=>{
    /** @type {Set<SharedArrayBuffer>} */
    const found = new Set();
    const look = (/** @type {any} */ one)=>{
        const buffer = ArrayBuffer.isView(one) ? one.buffer : one;
        if (buffer instanceof SharedArrayBuffer)
        {
            found.add(buffer);
        }
        else if (typeof one === 'object' && one !== null && !ArrayBuffer.isView(one))
        {
            Object.values(one).forEach(look);
        }
    };
    look(value);
    return found;
};

test('a batch names the run\'s memory by places, and is read through one buffer of it', async()=>{
    const { memory, place, close } = await createMemory({ memory: { hot: 16 << 20 } });
    const at = place(1 << 20);
    const { buffer } = memory;
    const room = [new Uint8Array(buffer, at, 4096), new Uint8Array(buffer, at + 8192, 64)];
    room[1].fill(5);
    const batch = { id: 7, ahead: ['r0'], room, storeVersion: 3,
        record: { count: 1, text: ['a'], ram: { buffer, tables: 64, pages: undefined } },
        first: { jobs: [], ram: { buffer, tables: 64, pages: [] },
            around: { buffer, held: { buffer, keys: [1] }, claimed: { buffer, at, length: 8 },
                stubs: [2], images: [{ from: 16, end: 32, place: 'f/',
                    changed: new Int32Array(buffer, at + 12288, 4) }] } } };
    const sent = sentBatch(batch);
    assert.equal(sharedIn(sent).size, 0);
    assert.equal(sharedIn(batch).size, 1, 'the batch itself as it was');
    const read = batchOf(structuredClone(sent), memory);
    assert.deepEqual(read, batch);
    assert.equal(sharedIn(read).size, 1);
    assert.deepEqual([read.room[1][0], read.room[1].byteOffset], [5, at + 8192]);
    // One with nothing of the memory's in it crosses as it is.
    const plain = { id: 8, room: null, record: { count: 0, ram: undefined } };
    assert.deepEqual(batchOf(sentBatch(plain), memory), plain);
    const none = { ...batch, first: { ...batch.first,
        around: { ...batch.first.around, held: null, claimed: null, images: undefined } } };
    assert.deepEqual(batchOf(sentBatch(none), memory), none);

    const own = Uint8Array.of(1, 2, 3);
    const answer = { module: room[1], packed: own, framed: undefined, count: 1 };
    const back = answerOf(structuredClone(sentAnswer(answer)), memory);
    assert.equal(sharedIn(sentAnswer(answer)).size, 0);
    assert.deepEqual(back, answer);
    assert.equal(back.module.byteOffset, at + 8192);
    close();
});
