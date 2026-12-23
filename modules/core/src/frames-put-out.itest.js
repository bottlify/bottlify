/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that writes nearly all of its bottle's RAM, of which the engine takes its share: its
 * cold frames go to the run's page file and come back with what was written. The app is
 * assembled as a page's is, so the page file's way to the process is held here whole.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

const MiB = 1 << 20;
const RAM = 128 * MiB;
const BLOCK = 16 * MiB;
const BLOCKS = 7;
const FRAME = 0x10000;

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/** Takes `BLOCKS` heap blocks, the address of each frame written in it, then reads every one:
 * 0 where all are as written, 2 where one is not, 1 where a block was refused. */
const writer = buildExe({
    imports: { 'KERNEL32.dll': ['GetProcessHeap', 'HeapAlloc', 'ExitProcess'] },
    data: { blocks: new Array(4 * BLOCKS).fill(0) },
    codeSize: 0xc0,
    code: ({ iat, at })=>{
        const exit = (/** @type {number} */ code)=>[0x6a, code,
            0xff, 0x15, ...u32(iat('ExitProcess'))];
        const nextFrame = [0x81, 0xc1, ...u32(FRAME), 0x81, 0xf9, ...u32(BLOCK), 0x72];
        const nextBlock = [0x43, 0x83, 0xfb, BLOCKS, 0x72];
        return [
            0xff, 0x15, ...u32(iat('GetProcessHeap')), 0x89, 0xc6, 0x31, 0xdb,
            0x68, ...u32(BLOCK), 0x6a, 0, 0x56, 0xff, 0x15, ...u32(iat('HeapAlloc')),
            0x85, 0xc0, 0x74, 88, 0x89, 0x04, 0x9d, ...u32(at('blocks')), 0x31, 0xc9,
            0x8d, 0x14, 0x08, 0x89, 0x12, ...nextFrame, 0xed, //  [eax + ecx] = its address
            ...nextBlock, 0xcc,
            0x31, 0xdb,
            0x8b, 0x04, 0x9d, ...u32(at('blocks')), 0x31, 0xc9,
            0x8d, 0x14, 0x08, 0x39, 0x12, 0x75, 28, ...nextFrame, 0xeb, // the same read
            ...nextBlock, 0xdc,
            ...exit(0), ...exit(2), ...exit(1),
        ];
    },
});

test('a program whose memory does not fit beside the engine\'s has it back as it was written', {
    timeout: 60_000 }, async()=>{
    // The quota is what says how large the page file is; Node has no storage manager of its own.
    const quota = 4 * RAM;
    const disk = fakeOpfs({ quota });
    const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', { configurable: true, value: {
        estimate: async()=>({ quota, usage: disk.used() }) } });
    try
    {
        const app = await createApp({ executable: writer, imagePath: 'C:\\App\\writer.exe',
            memorySize: RAM, machineMemory: 2 * RAM, cpu: { cores: 1 },
            pageFile: { root: disk.root } });
        try
        {
            /** @type {any[]} */
            const losses = [];
            app.on('loss', (/** @type {any} */ event)=>losses.push(event));
            const code = await app.run({ timeoutMs: 40_000 });
            assert.deepEqual(losses, []);
            assert.equal(code, 0, 'every frame read as it was written');
            const cpu = app.diagnostics().find((/** @type {any} */ table)=>table.name === 'cpu');
            const { evictions, pagesIn } = cpu.metrics.cork.frameBacking;
            assert.ok(evictions > 0 && pagesIn > 0,
                `${evictions} frames put out, ${pagesIn} brought back`);
        }
        finally
        {
            await app.dispose();
        }
    }
    finally
    {
        if (storage)
        {
            Object.defineProperty(navigator, 'storage', storage);
        }
        else
        {
            Reflect.deleteProperty(navigator, 'storage');
        }
    }
});
