/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { parentPort, workerData } from 'node:worker_threads';
import { bufferReaching, openMemory } from '@bottlify/cellar';
import { openMessages } from './messages.js';

/** @type {{ memory: WebAssembly.Memory, place: import('./messages.js').Place,
 *     at: number, gate: number, lane: number, count: number, token: number }} */
const { memory, place, at, gate, lane, count, token } = workerData;
const run = openMemory(memory);
const { step, numbers: k, word, epoch } = openMessages(run, place);
const buffer = bufferReaching(memory, at + 1024);
const barrier = new Int32Array(buffer, gate, 1);
const frame = new Uint32Array(buffer, at, k.FRAME_BYTES / 4);
const lo = at >>> 0;
const hi = Math.floor(at / 2 ** 32);
const events = at + k.FRAME_BYTES;
frame.fill(0);
frame[k.TID] = lane + 1;
frame[k.TOKEN] = token;
frame[k.FLAGS] = k.EXPLICIT;
frame[k.TARGET] = 1;
frame[k.KIND] = 0x480;
frame[k.WP] = lane;
frame.set([events >>> 0, Math.floor(events / 2 ** 32), 36, 36], k.EVENTS);
let conflicts = 0;

/** @param {number} op */
function turn(op){
    for (;;)
    {
        const answer = step(word, epoch, op, lo, hi, k.FRAME_BYTES, k.FRAME_BYTES);
        if (answer !== k.BUSY)
        {
            assert.equal(answer, 0);
            return frame[k.RESULT];
        }
        conflicts++;
    }
}

assert.ok(parentPort);
parentPort.postMessage('ready');
Atomics.wait(barrier, 0, 0);
for (let i = 0; i < count; i++)
{
    frame[k.LP] = i;
    assert.equal(turn(k.POST), 1);
    assert.equal(frame[k.EVENT_COUNT], 3);
}
frame[k.WP] = 0;
frame[k.ARG] = 10;
const id = turn(k.SET_TIMER);
frame[k.TARGET] = 0;
frame[k.FLAGS] = 0;
frame[k.KEY] = 65;
frame[k.WP] = 20 + lane;
frame[k.ARG] = 0;
const claimed = turn(k.HOT);
run.close();
parentPort.postMessage({ id, claimed, conflicts });
