/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { parentPort, workerData } from 'node:worker_threads';
import { openMemory } from '@bottlify/cellar';
import { openFileKernel, openFileTree } from './files.js';

const { memory, place, width, pid, tid, low, high } = workerData;
const run = openMemory(memory);
const entry = openFileKernel(run, place, tid, width, pid, tid);
const tree = openFileTree(run, place);
const { word, slots, local, numbers: k } = entry;
assert.ok(parentPort);
parentPort.on('message', ([op, unit])=>{
    if (op === 0)
    {
        tree.dispose();
        entry.dispose();
        run.close();
        parentPort?.close();
        return;
    }
    const answer = op === k.SOURCE_DIR
        ? tree.media(op, unit, 0, 0, 0, low, high, k.MEDIA_BYTES, k.MEDIA_BYTES)
        : entry.thunk(word, slots, local, tid, op, unit, low, high, k.K_BYTES, k.K_BYTES);
    parentPort?.postMessage(answer);
});
parentPort.postMessage('ready');
