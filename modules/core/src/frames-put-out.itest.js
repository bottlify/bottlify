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
/** 120 MiB in all, and `SHARE` twice 112: well past what the engine leaves, so that its taking a
 * few less puts frames out still. */
const BLOCK = 4 * MiB;
const BLOCKS = 30;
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
            const cpu = (await app.debug.tables()).find((/** @type {any} */ table)=>table.name === 'cpu');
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

const SHARE = 56 * MiB;
const PASSES = 3;
/**
 * Two threads, each over a block of its own: every frame's address written in it, then read, as
 * often as `PASSES`. 0 where all are as written, 2 where one is not, 1 where a block was refused.
 */
const twoThreads = buildExe({
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'CreateThread', 'WaitForSingleObject',
        'GetExitCodeThread', 'ExitProcess'] },
    data: { code: [0, 0, 0, 0] },
    codeSize: 0x140,
    code: ({ iat, at })=>{
        const PROC = 0xc0;
        const procAt = at('code') - 0x140 + PROC;
        const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        const nextFrame = [0x81, 0xc1, ...u32(FRAME), 0x81, 0xf9, ...u32(SHARE), 0x72];
        const thread = [
            0x53, 0x57, 0x8b, 0x44, 0x24, 0x0c, 0xbf, ...u32(PASSES), //  its block, the passes
            0x31, 0xc9, 0x8d, 0x14, 0x08, 0x89, 0x12, ...nextFrame, 0xed, // each written
            0x31, 0xc9, 0x8d, 0x14, 0x08, 0x39, 0x12, 0x75, 24, ...nextFrame, 0xeb, // the same read
            0x4f, 0x75, 0xd1, 0x31, 0xc0, 0x5f, 0x5b, 0xc2, 4, 0,
            0xb8, ...u32(2), 0x5f, 0x5b, 0xc2, 4, 0,
        ];
        const exit = [0x50, ...call('ExitProcess')];
        const refused = [0xb8, ...u32(1), ...exit];
        const block = [0x6a, 4, 0x68, ...u32(0x3000), 0x68, ...u32(SHARE), 0x6a, 0,
            ...call('VirtualAlloc'), 0x85, 0xc0, 0x75, refused.length, ...refused];
        const main = [...block, 0x89, 0xc6, ...block,
            0x6a, 0, 0x6a, 0, 0x50, 0x68, ...u32(procAt), 0x6a, 0, 0x6a, 0,
            ...call('CreateThread'), 0x89, 0xc3, 0x56];
        main.push(0xe8, ...u32(PROC - main.length - 5), 0x89, 0xc7,
            0x6a, 0xff, 0x53, ...call('WaitForSingleObject'),
            0x68, ...u32(at('code')), 0x53, ...call('GetExitCodeThread'),
            0x89, 0xf8, 0x0b, 0x05, ...u32(at('code')), ...exit);
        assert.ok(main.length <= PROC, `${main.length} bytes before the thread's`);
        return [...main, ...new Array(PROC - main.length).fill(0xcc), ...thread];
    },
});

/**
 * `twoThreads` on three executors, over a disk said to have room that takes `takes` bytes
 * written in all and then no more, as where others fill it.
 *
 * @param {number} takes
 */
const runTwo = async takes=>{
    const disk = fakeOpfs({ takes });
    const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', { configurable: true, value: {
        estimate: async()=>({ quota: 64 * RAM, usage: disk.used() }) } });
    try
    {
        const app = await createApp({ executable: twoThreads, imagePath: 'C:\\App\\two.exe',
            memorySize: RAM, machineMemory: 2 * RAM, cpu: { cores: 3 },
            pageFile: { root: disk.root } });
        try
        {
            /** @type {string[]} */
            const losses = [];
            app.on('loss', (/** @type {any} */ event)=>losses.push(String(event.detail)));
            const ended = await app.run({ timeoutMs: 40_000 }).catch(
                (/** @type {Error} */ error)=>error.message);
            const cpu = (await app.debug.tables()).find((/** @type {any} */ table)=>table.name === 'cpu');
            return { ended, losses, evictions: cpu.metrics.cork.frameBacking.evictions };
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
};

test('two threads on executors have their frames back as written, over a disk with room', {
    timeout: 60_000 }, async()=>{
    const { ended, evictions } = await runTwo(Infinity);
    assert.equal(ended, 0);
    assert.ok(evictions > 0);
});

test('over a disk that fills they end, and it is said which frame could not come back', {
    timeout: 60_000 }, async()=>{
    // Enough for both blocks to be given, too little for what is put out as they are used.
    const { ended, losses } = await runTwo(60 * MiB);
    assert.notEqual(ended, 0);
    assert.doesNotMatch(String(ended), /timed? ?out/i);
    // The first to give up says why, whether or not the other thread gets to say its own.
    const [first] = losses;
    assert.match(first, /^frame 0x[0-9a-f]+ of the space (was given no page: |could not be brought)/);
    assert.doesNotMatch(first, /none yet/, 'the reason, not that this look had not asked');
});
