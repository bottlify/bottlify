/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of `tsc.test.js` that reads the process's counter over and over, and says the first and
 * the last it was told, their sum, and whether each was past the one before.
 */

import { parentPort } from 'node:worker_threads';
import { joined } from '@bottlify/cellar';
import { TSC_CELLS_BYTES, openTsc } from './tsc.js';

const run = await joined();
const { place, reads, gate } = run.extra;
const counter = openTsc({ memory: run.memory, at: run.place(TSC_CELLS_BYTES), place, originMs: 0,
    baseMs: 0, ticksPerMs: 1000 });
const word = new Int32Array(gate);
Atomics.add(word, 1, 1);
Atomics.notify(word, 1);
Atomics.wait(word, 0, 0);
let [before, sum, rises] = [0, 0, true];
for (let read = 0; read < reads; read++)
{
    counter.count();
    const now = counter.last();
    rises &&= now > before;
    before = now;
    sum += now;
}
/** @type {import('node:worker_threads').MessagePort} */ (parentPort).postMessage({ rises, sum });
