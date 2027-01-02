/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program committed it may use, however late: in memory read by the frame table a frame has
 * its page at its first touch, and by then the memory is full - of what the program committed
 * after it, and of the run's own. The commit is where Windows says no; a touch never does.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const MIB = 2 ** 20;
/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
const WRONG = 0xbad;
/** Memory read by the frame table, each page of a commit given at its first access. */
const AT_TOUCH = { config: { flatSpace: false, pagesAtTouch: true } };

/**
 * A program that commits blocks of a MiB until it is refused, or `most` of them, then has each of
 * its threads write a word in every frame of a share of them and read all back: it exits with how
 * many blocks it was given.
 *
 * @param {number} most @param {1 | 2} threads
 * @param {number} [step]  one frame in so many, a power of two
 */
const program = (most, threads, step = 1)=>{
    const PART = 0x100;
    return buildExe({ codeSize: 0x200, data: { blocks: new Array(4096).fill(0), done: u32(0),
        next: u32(0), count: u32(0) }, imports: { 'KERNEL32.dll': ['VirtualAlloc',
        'CreateThread', 'Sleep', 'ExitProcess'] },
    code: ({ iat, at, code })=>{
        const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        const jump = (/** @type {number[]} */ op, /** @type {number} */ length)=>[...op,
            ...u32(-(length + op.length + 4))];
        // L: VirtualAlloc a MiB; test eax; jz refused; mov [blocks + esi * 4], eax; inc esi;
        // cmp esi, most; jb L
        const kept = [0x89, 0x04, 0xb5, ...u32(at('blocks')), 0x46, 0x81, 0xfe, ...u32(most)];
        const ask = [0x6a, 4, 0x68, ...u32(0x3000), 0x68, ...u32(MIB), 0x6a, 0,
            ...call('VirtualAlloc'), 0x85, 0xc0, 0x74, kept.length + 6, ...kept];
        // Their stacks before the memory is full: they wait for the count.
        const start = [0x6a, 0, 0x6a, 0, 0x6a, 0, 0x68, ...u32(code(PART)), 0x6a, 0, 0x6a, 0,
            ...call('CreateThread')];
        const wait = [0x6a, 1, ...call('Sleep'), 0x83, 0x3d, ...u32(at('done')), threads];
        const main = [...Array.from({ length: threads }, ()=>start).flat(),
            0x31, 0xf6, ...ask, ...jump([0x0f, 0x82], ask.length),
            0x89, 0x35, ...u32(at('count')), ...wait, 0x75, -(wait.length + 2) & 0xff,
            0x56, ...call('ExitProcess')];
        assert.ok(main.length <= PART);
        /** Each frame of the block at ebx. @param {number[]} body */
        const frames = body=>{
            const turn = [...body, 0x81, 0xc3, ...u32(step * 0x10000), 0x49]; // add ebx; dec ecx
            return [0xb9, ...u32(16 / step), ...turn, 0x75, -(turn.length + 2) & 0xff];
        };
        /** Each block this thread takes, by turns with the others: mov ebx, [blocks + eax * 4]
         * @param {number[]} body */
        const each = body=>[0x8b, 0x1c, 0x85, ...u32(at('blocks')), 0x50, ...body, 0x58];
        const bad = [0x68, ...u32(WRONG), ...call('ExitProcess')];
        // cmp dword [ebx], 0; jne bad; mov [ebx], ebx - then cmp [ebx], ebx; jne bad
        const write = frames([0x83, 0x3b, 0, 0x74, bad.length, ...bad, 0x89, 0x1b]);
        const read = frames([0x39, 0x1b, 0x74, bad.length, ...bad]);
        // W: Sleep(1); mov esi, [count]; test esi, esi; jz W; then mov eax, 1; lock xadd [next],
        // eax: this thread's first block
        const ready = [0x6a, 1, ...call('Sleep'), 0x8b, 0x35, ...u32(at('count')), 0x85, 0xf6];
        const own = [...ready, 0x74, -(ready.length + 2) & 0xff, 0xb8, ...u32(1), 0xf0, 0x0f,
            0xc1, 0x05, ...u32(at('next')), 0x89, 0xc5];
        const over = (/** @type {number[]} */ body)=>{
            const turn = [...each(body), 0x83, 0xc0, threads, 0x39, 0xf0]; // cmp eax, esi
            return [0x89, 0xe8, ...turn, ...jump([0x0f, 0x82], turn.length)];
        };
        const part = [...own, ...over(write), ...over(read), 0xf0, 0xff, 0x05,
            ...u32(at('done')), 0x6a, 0xff, ...call('Sleep')];
        return [...main, ...new Array(PART - main.length).fill(0xcc), ...part];
    } });
};

for (const { ram, most, disk, threads } of /** @type {const} */ ([
    { ram: 128, most: 4000, disk: false, threads: 1 },
    { ram: 128, most: 4000, disk: false, threads: 2 },
    { ram: 128, most: 220, disk: true, threads: 1 },
    { ram: 128, most: 220, disk: true, threads: 2 }]))
{
    test(`every frame committed is there at its first touch, however late: ${ram} MiB of RAM, ${
        disk ? 'a page file' : 'no page file'}, threads ${threads}`, async t=>{
        const quota = 4096 * MIB;
        const files = fakeOpfs({ quota });
        if (disk)
        {
            Object.defineProperty(navigator, 'storage', { configurable: true,
                value: { estimate: async()=>({ quota, usage: files.used() }) } });
            t.after(()=>Reflect.deleteProperty(navigator, 'storage'));
        }
        const app = await createApp({ executable: program(most, threads),
            memorySize: ram * MIB, cpu: { cores: threads }, cork: AT_TOUCH,
            pageFile: disk ? { root: files.root } : false });
        t.after(()=>app.dispose());
        /** @type {string[]} */
        const lost = [];
        app.on('loss', (/** @type {{ detail: string }} */ { detail })=>lost.push(detail));
        const blocks = await app.run({ timeoutMs: 100_000 }) >>> 0;
        assert.deepEqual(lost, []);
        assert.notEqual(blocks, WRONG, 'a frame read other than zero, or than what was written');
        disk ? assert.equal(blocks, most) : assert.ok(blocks > ram / 3 && blocks < ram,
            `${blocks} blocks of a MiB`);
    });
}

test('memory a program committed and never touched holds no page', async t=>{
    const quota = 4096 * MIB;
    const files = fakeOpfs({ quota });
    Object.defineProperty(navigator, 'storage', { configurable: true,
        value: { estimate: async()=>({ quota, usage: files.used() }) } });
    t.after(()=>Reflect.deleteProperty(navigator, 'storage'));
    const given = [];
    for (const step of [1, 8])
    {
        const app = await createApp({ executable: program(100, 1, step), memorySize: 256 * MIB,
            cpu: { cores: 1 }, cork: AT_TOUCH, pageFile: { root: files.root } });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 60_000 }) >>> 0, 100);
        const { cork } = (await app.debug.tables())
            .find((/** @type {any} */ one)=>one.name === 'cpu').metrics;
        given.push(cork.frameBacking.zeroFaults);
    }
    // 100 blocks of 16 frames, and 2 of each: the pages given are those written.
    assert.deepEqual(given, [1600, 200]);
});
