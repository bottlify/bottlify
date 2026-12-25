/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A reader of a held page on a thread of its own, as the graphics worker is: before it is done
 * with the page it needs room, so it puts another frame of the program's out and waits till the
 * disk has it. `word`: 1 as the program is about to store, 2 once the reader is done.
 */

import { parentPort } from 'node:worker_threads';
import { joined } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';

const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const run = await joined();
const { config, other, shared } = run.extra;
await loadHostEngine({ ...config, engine, run });
const seen = { written: false };
const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run, pageFile: {
    evict: ()=>{
        seen.written = true;
        return true;
    },
    restore: ()=>true,
    drop: ()=>true,
} });
const word = new Int32Array(shared);
port.postMessage('ready');
Atomics.wait(word, 0, 0);
// The program's thread is in its slice, on its way into the wait.
Atomics.wait(word, 1, 0, 100);
const until = performance.now() + 5000;
host.frames().evictNow(other, 0x10000);
while (!seen.written && performance.now() < until)
{
    host.frames().settle();
    Atomics.wait(word, 1, 0, 1);
}
Atomics.store(word, 0, 2);
Atomics.notify(word, 0);
port.postMessage(seen);
