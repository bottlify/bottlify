/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A reader of lent pages on a thread of its own, as the graphics worker is: it reads the lends it
 * was told of, one after another, and says each read. `words`: how many it was told of, how many
 * it has read.
 */

import { parentPort, workerData } from 'node:worker_threads';

const words = new Int32Array(workerData);
/** @type {import('node:worker_threads').MessagePort} */ (parentPort).postMessage('ready');
for (let read = 0; ; read++)
{
    while (Atomics.load(words, 0) <= read)
    {
        Atomics.wait(words, 0, Atomics.load(words, 0));
    }
    // A read of 64 KiB, uploaded.
    Atomics.wait(words, 2, 0, 1);
    Atomics.store(words, 1, read + 1);
}
