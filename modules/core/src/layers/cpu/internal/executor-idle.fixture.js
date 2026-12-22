/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process in a worker of its own whose executor's store asks are answered
 * with records longer than the link's ring (`executor.test.js`): the process
 * blocks writing an answer until the executor reads, so an executor that
 * sleeps between slices without reading what came before holds the process
 * for good. Posts `done` once the program halted, or the error.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { createCorkHost } from './cork-host.js';
import { createRemoteExecutor } from './executor.js';
import { testAccount, testAccountCalls, testRun } from '../testing.fixture.js';
import { LINK_BYTES } from './executor-channel.js';

// The translator by the URL the test hands over: core's own code imports no engine package.
const ENGINE_URL = /** @type {string} */ (workerData.engineUrl);
const engine = await import(ENGINE_URL);
await engine.loadInterpreter();
const CODE = 0x20000;
const CONFIG = { memoryBudget: testAccount(), memorySize: 4 << 20, trapPort: 0xb077,
    entryVector: 0x7000, initialStack: 0x300000, closedBelow: 0x10000, executors: 2,
    cork: { hotThreshold: 4, wasmInterpreter: true, sliceMs: Infinity, bundleId: 'test' } };
/** Every record asked for: four times the ring, sent in parts. */
const RECORD = new Uint8Array(4 * LINK_BYTES);

try
{
    let asked = 0;
    const store = { get: async()=>{
        asked++;
        return RECORD;
    }, put: async()=>{} };
    const process = createCorkHost({ ...CONFIG, engine, run: testRun });
    process.onTrap(()=>{});
    const remote = await createRemoteExecutor({ storeFailed: ()=>{}, run: testRun,
        account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
        config: CONFIG, store });
    // mov ecx, 2000; L: add eax, ecx; dec ecx; jnz L; hlt
    process.writePhysical(CODE, Uint8Array.of(0xb9, 0xd0, 0x07, 0, 0, 0x01, 0xc8, 0x49,
        0x75, 0xfa, 0xf4));
    process.writeReg32('esp', 0x300000);
    process.writeReg32('eip', CODE);
    remote.block().set(process.block());
    let slice = remote.runSlice(50);
    for (let turn = 1; turn < 10_000 && !slice.halted; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 0));
        slice = remote.runSlice(50);
    }
    await remote.close();
    parentPort?.postMessage({ done: slice.halted, asked });
}
catch (e){
    parentPort?.postMessage({ error: String(/** @type {any} */ (e)?.stack ?? e) });
}
