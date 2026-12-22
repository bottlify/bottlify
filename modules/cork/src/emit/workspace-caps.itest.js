/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Each case has a fresh thread so its workspace peak belongs to that translation alone. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { random } from '../testing/sequences.js';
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
 * @param {number[]} [instruction]
 * @returns {{ code: number[], targets: number[] }}
 */
function predictedCaps(instruction = PUSH_MEMORY){
    const code = blocksOf(instruction, 60 / instruction.length, 8256, [0xff, 0xd0]);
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
        blocksOf(instruction, 32 / instruction.length, 15 * 34, code);
        while (code.length - start < 511)
        {
            code.push(0x90);
        }
        code.push(0xc3);
    }
    return { code, targets };
}

/** Every switch has a different full table. The first three cases reach the other switches.
 * @param {32 | 64} bits */
function switches(bits){
    const size = bits / 8;
    const cases = 4096 + 4 * 1024 * size;
    const code = Buffer.alloc(cases + 4096);
    code.fill(0xc3, cases);
    for (let i = 0; i < 4; i++)
    {
        const table = 4096 + i * 1024 * size;
        code.set([0x25, 0xff, 3, 0, 0, 0xff, 0x24, bits === 64 ? 0xc5 : 0x85], i * 16);
        code.writeUInt32LE(AT + table, i * 16 + 8);
        for (let j = 0; j < 1024; j++)
        {
            const target = i === 0 && j < 3 ? (j + 1) * 16 : cases + i * 1024 + j;
            code.writeUInt32LE(AT + target, table + j * size);
        }
    }
    return [...code];
}

/** @typedef {{ code: number[], calls?: Map<number, number[]>, forming?: boolean }} Program */

/** Each call names a fresh set of leaves. Only the ones that fit can join their caller. */
function manyCalls(){
    const code = new Array(4096 + 4 * 4096).fill(0xc3);
    const calls = new Map();
    for (let i = 0; i < 128; i++)
    {
        code[2 * i] = 0xff;
        code[2 * i + 1] = 0xd0;
        const targets = [];
        for (let j = 0; j < 32; j++)
        {
            const offset = 4096 + 4 * (i * 32 + j);
            code[offset] = j % 2 ? 0xc3 : 0xf4;
            targets.push(AT + offset);
        }
        calls.set(AT + 2 * i, targets);
    }
    return { code, calls };
}

/**
 * @param {Program} program @param {32 | 64} bits @param {number} [bytes]  its range's
 * @returns {Promise<{ peak: number, instructions: number, blocks: number, wasm: string,
 *     tables?: number, sources?: number }>}
 */
function translateInWorker(program, bits, bytes = WORKER_WORKSPACE_BYTES){
    const source = `
        const { parentPort, workerData } = require('node:worker_threads');
        (async()=>{
            const { placeWorkerWorkspace, workspaceMost } = await import(workerData.workspace);
            const { regionModule } = await import(workerData.module);
            const { code, bits, bytes, calls, at } = workerData;
            placeWorkerWorkspace(new WebAssembly.Memory({ initial: Math.ceil(bytes / 65536) }),
                0, bytes);
            const form = { callTargets: calls };
            if (workerData.forming)
            {
                const { formRegion, instructionCount } = await import(workerData.region);
                const { DecodeWorkspace } = await import(workerData.decoder);
                const read = address=>code[address - at] ?? 0xf4;
                const mode = { bits };
                const workspace = new DecodeWorkspace();
                const full = formRegion(read, at, { ...form, mode, workspace });
                const recordedPeak = workspaceMost();
                const lean = formRegion(read, at, { ...form, mode, records: false });
                const assert = require('node:assert/strict');
                assert.ok(recordedPeak <= 106_000, recordedPeak + ' bytes with records');
                assert.ok(workspaceMost() <= 353_000, workspaceMost() + ' bytes with notes');
                assert.deepEqual(lean.entries, full.blocks.map(block=>block.start));
                assert.equal(lean.hash, full.hash);
                for (const table of full.tables)
                {
                    assert.equal(table.entries.length, 1024);
                    assert.equal(new Set(table.entries).size, 1024);
                }
                assert.deepEqual(lean.sources, full.sources);
                for (const { start, bytes } of full.sources)
                {
                    assert.deepEqual([...bytes], code.slice(start - at, start - at + bytes.length));
                }
                assert.deepEqual(lean.blocks.map(instructionCount),
                    full.blocks.map(instructionCount));
                parentPort.postMessage({ peak: workspaceMost(), blocks: full.blocks.length,
                    tables: full.tables.length, sources: full.sources.length,
                    instructions: full.blocks.reduce((n, b)=>n + instructionCount(b), 0) });
                return;
            }
            const m = regionModule({ code, at, bits, form });
            const { createHash } = require('node:crypto');
            parentPort.postMessage({ peak: workspaceMost(), blocks: m.blocks.length,
                wasm: createHash('sha256').update(m.wasm).digest('hex'),
                instructions: m.blocks.reduce((n, b)=>n + b.instructions, 0) });
        })().catch(error=>parentPort.postMessage({ error: error.stack }));`;
    const worker = new Worker(source, { eval: true, workerData: { ...program, bits,
        bytes, region: new URL('../region.js', import.meta.url).href,
        decoder: new URL('../decode/decoder.js', import.meta.url).href,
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
    test(`inherited disjoint pushes share storage, ${bits}-bit`, async()=>{
        const code = blocksOf([0x50, 0x83, 0xec, 4], 4, 120 * 18);
        code.push(0xf4);
        const { peak, blocks } = await translateInWorker({ code }, bits);
        assert.equal(blocks, 121);
        assert.ok(peak <= 90_000, `${peak} bytes`);
    });

    test(`loads replacing their own base at predicted caps, ${bits}-bit`, async()=>{
        const { code, targets } = predictedCaps([0x8b, 0x00]);
        const { peak, blocks, instructions } = await translateInWorker(
            { code, calls: new Map([[AT, targets]]) }, bits);
        assert.ok(blocks > 600 && instructions > 12000, `${blocks} blocks, ${instructions}`);
        assert.ok(peak <= 240_000, `${peak} bytes`);
    });

    test(`the worker can leave excess stores to individual checks, ${bits}-bit`, async()=>{
        const { code, targets } = predictedCaps([0x89, 0x10, 0x8b, 0x00]);
        const { blocks, instructions } = await translateInWorker(
            { code, calls: new Map([[AT, targets]]) }, bits);
        assert.ok(blocks > 600 && instructions > 12000, `${blocks} blocks, ${instructions}`);
    });

    test(`a region's code does not hang on the room its worker has, ${bits}-bit`, async()=>{
        // The most ways out a region has: its tables of them are what met the range's end.
        const { code, targets } = predictedCaps([0x89, 0x10, 0x8b, 0x00]);
        const program = { code, calls: new Map([[AT, targets]]) };
        const whole = await translateInWorker(program, bits);
        assert.ok(whole.peak <= 430_000, `${whole.peak} bytes`);
        const roomier = await translateInWorker(program, bits, WORKER_WORKSPACE_BYTES + 0x40000);
        assert.equal(roomier.wasm, whole.wasm);
    });

    test(`mixed store chains use linear workspace, ${bits}-bit`, async()=>{
        const next = random(0x5eed);
        for (const length of [32, 64, 120])
        {
            const code = [];
            for (let t = 0; t < length; t++)
            {
                for (let k = 0; k < 4; k++)
                {
                    code.push(0x8b, 0x00, 0x50);
                    if (bits === 64)
                    {
                        code.push(0x48);
                    }
                    code.push(0x83, 0xec, 1 + Math.floor(next() * 4));
                }
                code.push(0x74, 0);
            }
            code.push(0xf4);
            const { peak, blocks, instructions } = await translateInWorker({ code }, bits);
            assert.equal(blocks, length + 1);
            assert.equal(instructions, 13 * length + 1);
            // Forming sizes its tables once from the caps: a floor of 50 KB.
            assert.ok(peak <= Math.max(51_200, 16_384 + 512 * length),
                `${length} blocks, ${peak} bytes`);
        }
    });

    test(`the region's own caps of one-access instructions fit a worker's range, ${bits}-bit`,
        async()=>{
            const { peak, instructions, blocks } = await translateInWorker(
                { code: blocksOf(LOAD, 20, 8256) }, bits);
            assert.ok(blocks >= 128 && instructions > 2800, `${blocks} blocks, ${instructions}`);
            // Budgeting two accesses per instruction here would take another 11 KB.
            assert.ok(peak <= 70_000, `${peak} bytes`);
        });

    test(`the region's own caps of two-access instructions fit a worker's range, ${bits}-bit`,
        async()=>{
            const { peak, instructions } = await translateInWorker(
                { code: blocksOf(PUSH_MEMORY, 30, 8256) }, bits);
            assert.ok(instructions > 4000, `${instructions} instructions`);
            assert.ok(peak <= 88_000, `${peak} bytes`);
        });

    test(`the caps with every predicted callee formed in, ${bits}-bit`, async()=>{
        const { code, targets } = predictedCaps();
        const { peak, instructions, blocks } = await translateInWorker(
            { code, calls: new Map([[AT, targets]]) }, bits);
        assert.ok(blocks > 600 && instructions > 12000, `${blocks} blocks, ${instructions}`);
        assert.ok(peak <= 326_000, `${peak} bytes`);
    });

    test(`four full switches fit while forming, ${bits}-bit`, async()=>{
        const result = await translateInWorker({ code: switches(bits), forming: true }, bits);
        assert.equal(result.tables, 4);
        assert.equal(result.blocks, 256);
    });

    test(`predictions at every call fill the block cap, ${bits}-bit`, async()=>{
        const result = await translateInWorker({ ...manyCalls(), forming: true }, bits);
        assert.equal(result.blocks, 640);
        assert.equal(result.sources, 1 + 2 * (640 - 129));
    });

    test(`fallthroughs fill the byte cap with single-byte instructions, ${bits}-bit`, async()=>{
        const code = blocksOf([0x90], 126, 16512);
        const result = await translateInWorker({ code, forming: true }, bits);
        assert.equal(result.instructions, 128 * 127);
    });

    test(`one-byte callees fill the instruction table, ${bits}-bit`, async()=>{
        const code = new Array(24576).fill(0x90);
        code[0] = 0xff;
        code[1] = 0xd0;
        code[8191] = 0xc3;
        const targets = [];
        for (let i = 8192; i < code.length; i += 512)
        {
            targets.push(AT + i);
            code[i + 511] = 0xc3;
        }
        const calls = new Map([[AT, targets]]);
        const result = await translateInWorker({ code, calls, forming: true }, bits);
        assert.equal(result.instructions, code.length - 1);
        assert.equal(result.blocks, 34);
    });
}
