/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor of `page-races.itest.js`: a loop of 16-byte stores into the page the process
 * holds, puts out and brings back meanwhile, until told to stop or a store faults.
 */

import { parentPort } from 'node:worker_threads';
import { joined } from '@bottlify/cellar';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const run = await joined();
const { engineUrl, config, code, stop } = run.extra;
const engine = await import(engineUrl);
await engine.loadInterpreter();
const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
    // What the frame held is not looked at, only that it goes and comes.
    pageFile: { evict: ()=>true, restore: ()=>true, drop: ()=>true } });
// The hold ends by itself, so an access there is one to make again.
let held = 0;
host.onHeldPage(()=>{
    held++;
    return true;
});
const word = new Int32Array(stop);
port.postMessage('ready');
let slices = 0;
host.writeReg32('eip', code);
while (Atomics.load(word, 0) === 0 && host.fault() === null)
{
    host.runSlice(2000);
    slices++;
}
port.postMessage({ slices, held, fault: host.fault() });
