/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A translation worker's workspace is a range it cannot grow (`WORKER_WORKSPACE_BYTES`):
 * a translation past it is lost. The largest regions forming makes - its own caps of
 * 8192 bytes and 128 blocks, and past them the room of thirty-two predicted callees -
 * formed and emitted at both widths in a worker, each its own thread so the peak
 * (`workspaceMost`) is its translation's alone. The bounds sit a few percent over what
 * the tables take: the planner's access table sized for two accesses an instruction
 * where it makes one (`planInTables`) goes past them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { WORKER_WORKSPACE_BYTES } from './workspace.js';

const AT = 0x400000;
/** `mov eax, [ebx+16]`: one access. */
const LOAD = [0x8b, 0x43, 0x10];
/** `push dword [ebx]` (`push qword [rbx]`): two. */
const PUSH_MEMORY = [0xff, 0x33];

/**
 * Blocks of `per` instructions each and a `jz` on to the next, past `bytes`: forming
 * cuts it at its caps.
 * @param {number[]} instruction @param {number} per @param {number} bytes @param {number[]} code
 */
function blocksOf(instruction, per, bytes, code = []){
    const start = code.length;
    while (code.length - start < bytes)
    {
        for (let k = 0; k < per; k++)
        {
            code.push(...instruction);
        }
        code.push(0x74, 0x00);
    }
    return code;
}

/**
 * The caps with the predicted callees' room: an indirect call at the entry told
 * thirty-two callees, each a leaf of fifteen blocks near its 512 bytes.
 * @returns {{ code: number[], targets: number[] }}
 */
function predictedCaps(){
    const code = blocksOf(PUSH_MEMORY, 30, 8256, [0xff, 0xd0]);
    code.push(0xc3);
    /** @type {number[]} */
    const targets = [];
    for (let c = 0; c < 32; c++)
    {
        while (code.length % 16 !== 0)
        {
            code.push(0xcc);
        }
        targets.push(AT + code.length);
        const start = code.length;
        blocksOf(PUSH_MEMORY, 16, 15 * 34, code);
        while (code.length - start < 511)
        {
            code.push(0x90);
        }
        code.push(0xc3);
    }
    return { code, targets };
}

/**
 * Forms and emits `code` in a worker whose workspace is `bytes` it cannot grow.
 * @param {number[]} code @param {32 | 64} bits @param {number} bytes
 * @param {number[]} [targets]  the callees of the call at the entry
 * @returns {Promise<{ peak: number, instructions: number, blocks: number }>}
 */
function translateInWorker(code, bits, bytes, targets){
    const source = `
        const { parentPort, workerData } = require('node:worker_threads');
        (async()=>{
            const { placeWorkerWorkspace, workspaceMost } = await import(workerData.workspace);
            const { regionModule } = await import(workerData.module);
            const { code, bits, bytes, targets, at } = workerData;
            placeWorkerWorkspace(new WebAssembly.Memory({ initial: Math.ceil(bytes / 65536) }),
                0, bytes);
            const form = targets === undefined ? {} : { callTargets: new Map([[at, targets]]) };
            const m = regionModule({ code, at, bits, form });
            parentPort.postMessage({ peak: workspaceMost(), blocks: m.blocks.length,
                instructions: m.blocks.reduce((n, b)=>n + b.instructions, 0) });
        })().catch(error=>parentPort.postMessage({ error: String(error) }));`;
    const worker = new Worker(source, { eval: true, workerData: { code, bits, bytes, targets,
        at: AT, workspace: new URL('./workspace.js', import.meta.url).href,
        module: new URL('../region-module.js', import.meta.url).href } });
    return new Promise((resolve, reject)=>{
        worker.once('message', message=>{
            void worker.terminate();
            if (message.error !== undefined)
            {
                reject(new Error(message.error));
            }
            resolve(message);
        });
        worker.once('error', reject);
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`the region's own caps of one-access instructions fit a worker's range, ${bits}-bit`,
        async()=>{
            const { peak, instructions, blocks } = await translateInWorker(
                blocksOf(LOAD, 20, 8256), bits, WORKER_WORKSPACE_BYTES);
            assert.ok(blocks >= 128 && instructions > 2800, `${blocks} blocks, ${instructions}`);
            // Measured 2026-12-19: 55.3 KB and 68.2 KB; an access table of two an
            // instruction takes 11 KB more.
            assert.ok(peak <= (bits === 64 ? 72_000 : 59_000), `${peak} bytes`);
        });

    test(`the region's own caps of two-access instructions fit a worker's range, ${bits}-bit`,
        async()=>{
            const { peak, instructions } = await translateInWorker(
                blocksOf(PUSH_MEMORY, 30, 8256), bits, WORKER_WORKSPACE_BYTES);
            assert.ok(instructions > 4000, `${instructions} instructions`);
            // Measured: 88.8 KB and 101.8 KB.
            assert.ok(peak <= (bits === 64 ? 108_000 : 94_000), `${peak} bytes`);
        });

    test(`the caps with every predicted callee formed in, ${bits}-bit`, async()=>{
        // The worst case a worker's range is sized for: measured 285 KB and 346 KB.
        const { code, targets } = predictedCaps();
        const { peak, instructions, blocks } = await translateInWorker(code, bits,
            WORKER_WORKSPACE_BYTES, targets);
        assert.ok(blocks > 600 && instructions > 12000, `${blocks} blocks, ${instructions}`);
        assert.ok(peak <= (bits === 64 ? 365_000 : 300_000), `${peak} bytes`);
    });
}
