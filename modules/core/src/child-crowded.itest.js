/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program and its child in a worker of its own, each of whose memory is most of the RAM, go over
 * it again and again: each brings its frames back from the page file as the other puts them out. A
 * child asks the run's thread for a frame inside a section of its space, which that thread may be
 * waiting for it to leave: it answers in its own waits (`process/beside.js`), or both stand till a
 * wait gives up.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

const MiB = 1 << 20;
const RAM = 128 * MiB;
const FRAME = 0x10000;
const SIZE = 112 * MiB;
/** Committed so much at a time: whole it is more than may be in the memory at once. */
const PART = 8 * MiB;
const ROUNDS = 6;

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/**
 * Goes `ROUNDS` times over `SIZE` bytes, a word a frame: 1 where one is not as it was written. Then
 * it ends with 7, or, with a child started first, with that one's code; 2 where none started, 3
 * where it was refused memory.
 *
 * @param {boolean} starts
 */
const walker = starts=>buildExe({
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'CreateProcessA', 'WaitForSingleObject',
        'GetExitCodeProcess', 'ExitProcess'] },
    data: { command: [...Buffer.from('C:\\child.exe'), 0],
        startup: [...u32(68), ...new Array(64).fill(0)], info: new Array(16).fill(0),
        code: u32(0) },
    codeSize: 0x200,
    code: ({ iat, at })=>{
        const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        const exit = (/** @type {number} */ code)=>[0x6a, code, ...call('ExitProcess')];
        // add ecx, FRAME; cmp ecx, SIZE; jb back
        const over = (/** @type {number[]} */ body)=>[...body, 0x81, 0xc1, ...u32(FRAME),
            0x81, 0xf9, ...u32(SIZE), 0x72, -(body.length + 14) & 0xff];
        const begun = [0x31, 0xc9]; // xor ecx, ecx
        // The block's next part: VirtualAlloc(esi + ebx, PART, MEM_COMMIT); add ebx, PART; till all
        const part = [0x6a, 4, 0x68, ...u32(0x1000), 0x68, ...u32(PART), 0x8d, 0x04, 0x1e, 0x50,
            ...call('VirtualAlloc'), 0x85, 0xc0, 0x75, exit(3).length, ...exit(3),
            0x81, 0xc3, ...u32(PART), 0x81, 0xfb, ...u32(SIZE)];
        const commit = [...part, 0x72, -(part.length + 2) & 0xff];
        const fill = [...begun, ...over([0x8d, 0x14, 0x0e, 0x89, 0x12])]; // [esi + ecx] = where
        // cmp [edx], edx; je past; exit 1; mov [edx + 8], edi
        const round = [...begun, ...over([0x8d, 0x14, 0x0e, 0x39, 0x12, 0x74, exit(1).length,
            ...exit(1), 0x89, 0x7a, 0x08]), 0x4f]; // dec edi
        return [
            ...starts ? [0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
                0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
                0x68, ...u32(at('command')), 0x6a, 0, ...call('CreateProcessA'),
                0x85, 0xc0, 0x75, 8, ...exit(2)] : [],
            0x6a, 4, 0x68, ...u32(0x2000), 0x68, ...u32(SIZE), 0x6a, 0, ...call('VirtualAlloc'),
            0x89, 0xc6, 0x31, 0xdb, ...commit, ...fill, // esi: the block
            0xbf, ...u32(ROUNDS), ...round, //                 edi: the rounds left
            0x0f, 0x85, ...u32(-(round.length + 6)),
            ...starts ? [0x6a, 0xff, 0xff, 0x35, ...u32(at('info')),
                ...call('WaitForSingleObject'), 0x68, ...u32(at('code')),
                0xff, 0x35, ...u32(at('info')), ...call('GetExitCodeProcess'),
                0xff, 0x35, ...u32(at('code')), ...call('ExitProcess')] : exit(7),
        ];
    },
});

test('a program and its child, each with most of the RAM, bring their frames back beside one'
    + ' another and neither waits for the other in vain', { timeout: 120_000 }, async t=>{
    const disk = fakeOpfs();
    Object.defineProperty(navigator, 'storage', { configurable: true, value: {
        estimate: async()=>({ quota: 16 * RAM, usage: disk.used() }) } });
    t.after(()=>Reflect.deleteProperty(navigator, 'storage'));
    const app = await createApp({ executable: walker(true), imagePath: 'C:\\parent.exe',
        concurrency: 2, memorySize: RAM, machineMemory: 3 * RAM, cpu: { cores: 1 },
        pageFile: { root: disk.root },
        storage: { load: async()=>({
            files: [{ path: 'C:\\child.exe', bytes: walker(false) }] }) } });
    t.after(()=>app.dispose());
    /** @type {string[]} */
    const said = [];
    for (const name of ['loss', 'divergence', 'error'])
    {
        app.on(name, (/** @type {any} */ event)=>said.push(`${name}: ${
            event.detail ?? event.error?.message ?? event.reason}`));
    }
    const began = performance.now();
    const code = await app.run({ timeoutMs: 40_000 });
    t.diagnostic(`${Math.round(performance.now() - began)} ms`);
    assert.deepEqual([code, said], [7, []]);
});
