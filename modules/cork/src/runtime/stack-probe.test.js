/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { createCorkRuntime } from './cork-runtime.js';
import { measuredCallDepth, probeFrames } from './stack-probe.js';
import { placeTestWorkspace } from '../testing/workspace.fixture.js';
import { CallStack } from './state-places.js';

const CODE = 0x1000;
const LEVELS = 100_000;

/**
 * A guest recursing `LEVELS` deep through a register, as a virtual method does, run on
 * this thread: the counter left and the depth measured.
 *
 * mov ecx, LEVELS; mov esi, A; call esi; hlt
 * A: dec ecx; jz 1f; call esi; 1: ret
 * @param {number | undefined} callDepth
 */
async function recurse(callDepth){
    const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const bytes = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    view.setUint8(layout.x87Empty, 0xff);
    view.setUint16(layout.x87Control, 0x37f, true);
    const a = CODE + 13;
    const levels = [0, 8, 16, 24].map(shift=>LEVELS >>> shift & 0xff);
    const program = [0xb9, ...levels, 0xbe, a & 0xff, a >>> 8 & 0xff, a >>> 16 & 0xff, a >>> 24,
        0xff, 0xd6, 0xf4, 0x49, 0x74, 0x02, 0xff, 0xd6, 0xc3];
    bytes.set(program, layout.ramBase + CODE);
    view.setUint32(layout.regs + 4 * 4, 0x300000, true);
    view.setUint32(layout.eip, CODE, true);
    const runtime = createCorkRuntime({
        memory, layout, config: { callReturn: true,
            leafCalls: false, ...callDepth === undefined ? {} : { callDepth } },
        read: address=>bytes[layout.ramBase + address],
        imports: { trap: ()=>0, rdtsc: ()=>0 }, now: ()=>0,
    });
    // As many as the levels take where the thread's stack holds few calls.
    for (let turn = 0; turn < LEVELS; turn++)
    {
        const top = view.getUint8(layout.x87Top);
        const eip = view.getUint32(layout.eip, true);
        if (runtime.entryOf(eip, top) < 0)
        {
            runtime.noteHot(eip, top);
            await runtime.translatePending();
        }
        const entry = runtime.entryOf(view.getUint32(layout.eip, true), top);
        const exit = runtime.run(entry, 100_000_000);
        if (exit.kind === 'halt')
        {
            return { ecx: view.getUint32(layout.regs + 1 * 4, true), probe: measuredCallDepth() };
        }
    }
    throw new Error('the guest did not halt');
}

if (!isMainThread && workerData?.stackTest === true)
{
    try
    {
        // A worker translates in a workspace of its own (`emit/workspace.js`).
        await placeTestWorkspace();
        parentPort?.postMessage({ ok: true, frames: probeFrames(), ...await recurse(undefined) });
    }
    catch (e){
        parentPort?.postMessage({ ok: false, error: String(e) });
    }
}

/** @param {number} stackSizeMb */
function inWorker(stackSizeMb){
    return new Promise((resolve, reject)=>{
        const worker = new Worker(new URL(import.meta.url), { workerData: { stackTest: true },
            resourceLimits: { stackSizeMb } });
        // A worker can exit during Node bootstrap before it can post a result.
        let replied = false;
        worker.once('message', answer=>{
            replied = true;
            resolve(answer);
        });
        worker.once('error', reject);
        worker.once('exit', code=>{
            if (!replied)
            {
                reject(new Error(`stack probe worker (${stackSizeMb} MiB) exited with code ${code}`
                    + ' before reporting its measurement'));
            }
        });
    });
}

// Some Node builds exhaust 256 KiB during startup: the worker exits with code 7, or its
// first require overflows and the worker reports a RangeError.
// Only calibrate the runtime bootstrap. Never retry a failed guest or probe.
async function smallStack(){
    for (const stackSizeMb of [0.25, 0.3125, 0.375, 0.5])
    {
        const ready = await new Promise((resolve, reject)=>{
            const worker = new Worker("require('node:worker_threads').parentPort.postMessage(true)",
                { eval: true, resourceLimits: { stackSizeMb } });
            let started = false;
            worker.once('message', ()=>{ started = true; });
            worker.once('error', error=>{
                if (error instanceof RangeError && !started)
                {
                    resolve(false);
                }
                else
                {
                    reject(error);
                }
            });
            worker.once('exit', code=>{
                if (code === 0 && started)
                {
                    resolve(true);
                }
                else if (code === 7 && !started)
                {
                    resolve(false);
                }
                else
                {
                    reject(new Error(`Node bootstrap exited with code ${code}`));
                }
            });
        });
        if (ready)
        {
            return stackSizeMb;
        }
    }
    throw new Error('Node cannot start a worker with a small stack');
}

const only = isMainThread ? test : ()=>{};

only('the probe counts fewer frames on a smaller native stack, and the depth follows', async()=>{
    const small = /** @type {any} */ (await inWorker(await smallStack()));
    const large = /** @type {any} */ (await inWorker(4));
    assert.ok(small.ok, small.error);
    assert.ok(large.ok, large.error);
    assert.ok(small.frames < large.frames / 4, `${small.frames} frames of ${large.frames}`);
    assert.ok(small.probe < large.probe && small.probe < CallStack.LIMIT,
        `a small stack's depth ${small.probe} under ${large.probe}`);
    assert.equal(measuredCallDepth(()=>0), 1, 'never below one');
    assert.equal(measuredCallDepth(()=>1 << 30), CallStack.LIMIT, 'never above the limit');
});

only('a guest recursing 100000 deep runs to its end on a small native stack', async()=>{
    // The default depth, 256, overflowed this stack as it did Safari's worker.
    const small = /** @type {any} */ (await inWorker(await smallStack()));
    assert.ok(small.ok, small.error);
    assert.equal(small.ecx, 0, 'every level ran');
});
