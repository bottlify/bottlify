/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { parentPort, workerData } from 'node:worker_threads';
import { openMemory } from '@bottlify/cellar';
import { openFileKernel } from './files.js';

const { memory, place, lifetime, low, high, pointerSize } = workerData;
const run = openMemory(memory);
const entry = openFileKernel(run, place, lifetime, pointerSize);
const { word, slots, local, numbers: k } = entry;
assert.ok(parentPort);
parentPort.on('message', op=>{
    if (op === 0)
    {
        entry.dispose();
        run.close();
        parentPort?.close();
        return;
    }
    const result = entry.thunk(word, slots, local, lifetime, op, 2, low, high,
        k.K_BYTES, k.K_BYTES);
    parentPort?.postMessage(result);
});
parentPort.postMessage('ready');
