/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What translated code's nested calls leave of a thread's native stack at `callDepth`: a host
 * call from the deepest one waits, reads the disk or raises a fault some tens of frames deeper,
 * and a stack spent there stops the run. Each level is a function that names every register, SSE
 * and x87 ones too, and asks the host for the time stamp, where what is left is counted in the
 * probe's frames (`stack-probe.js`). A thread starts in V8's quick code, whose frames are larger
 * than its optimised code's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { placeTestWorkspace } from '../testing/workspace.fixture.js';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { createCorkRuntime } from './cork-runtime.js';
import { measuredCallDepth, probeFrames } from './stack-probe.js';
import { CallStack } from './state-places.js';

const CODE = 0x1000, FUNCTION = CODE + 32, STACK = 0x300000;
/** More levels than any thread's `callDepth`. */
const LEVELS = CallStack.LIMIT * 2;
/** What a worker's thread has in Chrome, in MiB. */
const WORKER_STACK = 500 / 1024;

/** @param {number} value */
const le32 = value=>[0, 8, 16, 24].map(shift=>value >>> shift & 0xff);

/** Blocks that name each register. @param {32 | 64} bits @param {number} blocks */
function heavy(bits, blocks){
    /** @type {number[]} */
    const code = [];
    const count = bits === 64 ? 16 : 8;
    for (let block = 0; block < blocks; block++)
    {
        // add ebx, eax; xor edx, ebx; add ebp, edx; mov edi, ebp
        code.push(0x01, 0xc3, 0x31, 0xda, 0x01, 0xd5, 0x89, 0xef);
        for (let r = 8; r < count; r++)
        {
            // add r, rax
            code.push(0x49, 0x01, 0xc0 | r & 7);
        }
        for (let i = 0; i < count; i++)
        {
            // addps xmm(i), xmm(i + 1)
            const other = (i + 1) % count, rex = (i > 7 ? 4 : 0) | (other > 7 ? 1 : 0);
            code.push(...rex > 0 ? [0x40 | rex] : [], 0x0f, 0x58, 0xc0 | (i & 7) << 3 | other & 7);
        }
        // fld1 three times; faddp twice; fstp st0; test al, bit; jz over add eax, ebx
        code.push(0xd9, 0xe8, 0xd9, 0xe8, 0xd9, 0xe8, 0xde, 0xc1, 0xde, 0xc1, 0xdd, 0xd8,
            0xa8, 1 << (block & 7), 0x74, 2, 0x01, 0xd8);
    }
    return code;
}

/**
 * The function called `LEVELS` deep on this thread, twice, the second time measured.
 * @param {32 | 64} bits
 */
async function nested(bits){
    const layout = ownLayout({ bits, ramSize: 4 << 20, hashSlots: 1 << 16 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const bytes = new Uint8Array(memory.buffer), view = new DataView(memory.buffer);
    view.setUint8(layout.x87Empty, 0xff);
    view.setUint16(layout.x87Control, 0x37f, true);
    // mov ecx, LEVELS; mov esi, FUNCTION; call esi; hlt
    bytes.set([0xb9, ...le32(LEVELS), 0xbe, ...le32(FUNCTION), 0xff, 0xd6, 0xf4],
        layout.ramBase + CODE);
    // dec ecx; rdtsc; ...; test ecx, ecx; jz over call esi; ...; ret
    bytes.set([0xff, 0xc9, 0x0f, 0x31, ...heavy(bits, 12), 0x85, 0xc9, 0x74, 2, 0xff, 0xd6,
        ...heavy(bits, 12), 0xc3], layout.ramBase + FUNCTION);
    let measuring = false, deepest = 0, left = Infinity;
    const runtime = createCorkRuntime({ memory, layout,
        config: { callReturn: true, leafCalls: false },
        read: address=>bytes[layout.ramBase + address],
        imports: { trap: ()=>0, rdtsc: ()=>{
            const depth = view.getInt32(layout.regs + CallStack.DEPTH, true);
            if (measuring && depth > deepest)
            {
                deepest = depth;
                left = probeFrames();
            }
            return 0;
        } }, now: ()=>0 });
    for (measuring of [false, true])
    {
        view.setUint32(layout.regs + 4 * bits / 8, STACK, true);
        view.setUint32(layout.eip, CODE, true);
        for (let kind = ''; kind !== 'halt';)
        {
            const eip = view.getUint32(layout.eip, true);
            if (runtime.entryOf(eip, 0) < 0)
            {
                runtime.noteHot(eip, 0);
                await runtime.translatePending();
            }
            ({ kind } = runtime.run(runtime.entryOf(eip, 0), 100_000_000));
        }
    }
    return { all: probeFrames(), callDepth: measuredCallDepth(), deepest, left };
}

if (!isMainThread && workerData?.nested !== undefined)
{
    await placeTestWorkspace();
    parentPort?.postMessage(await nested(workerData.nested));
}
else
{
    for (const bits of [32, 64])
    {
        test(`calls nested to \`callDepth\` leave the host half the thread's stack, ${bits}-bit`,
            async t=>{
                const { all, callDepth, deepest, left } = await new Promise((resolve, reject)=>{
                    const worker = new Worker(new URL(import.meta.url), {
                        workerData: { nested: bits },
                        resourceLimits: { stackSizeMb: WORKER_STACK } });
                    worker.once('message', resolve);
                    worker.once('error', reject);
                });
                t.diagnostic(`${all} frames of the probe, ${callDepth} calls, ${left} left`);
                assert.equal(deepest, callDepth, 'as deep as the thread may go');
                assert.ok(left > all / 2, `${left} of ${all} frames left ${deepest} deep`);
            });
    }
}
