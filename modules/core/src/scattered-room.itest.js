/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that filled its bottle and let go of a block here and there starts another: many
 * times the pages the new process's tables take are free, no two rows of them long enough. The
 * program's own frames are moved to make one, with no page file to put them out to, and it finds
 * every byte where it wrote it - as Doom 3's installer starts a notepad at its end.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const MiB = 1 << 20;
const RAM = 512 * MiB;
const FRAME = 0x10000;

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/** Ends with 7. */
const child = buildExe({
    imports: { 'KERNEL32.dll': ['ExitProcess'] },
    code: ({ iat })=>[0x6a, 7, 0xff, 0x15, ...u32(iat('ExitProcess'))],
});

/**
 * Takes `blocks` of 1 MiB, writes each frame's address into it, frees every third block, starts
 * the child, and ends with its code once every block left reads as written; 1 where one does
 * not, 2 where the child did not start.
 *
 * @param {number} blocks
 */
const parent = blocks=>buildExe({
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'VirtualFree', 'CreateProcessA',
        'WaitForSingleObject', 'GetExitCodeProcess', 'ExitProcess'] },
    data: { command: [...Buffer.from('C:\\child.exe'), 0],
        startup: [...u32(68), ...new Array(64).fill(0)], info: new Array(16).fill(0),
        code: u32(0), list: new Array(4 * blocks).fill(0) },
    codeSize: 0x200,
    code: ({ iat, at })=>{
        const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        const exit = (/** @type {number} */ code)=>[0x6a, code, ...call('ExitProcess')];
        const list = u32(at('list'));
        /**
         * `body` for edi from `from` by `step` below `blocks`.
         *
         * @param {number} from @param {number} step @param {number[]} body
         */
        const each = (from, step, body)=>{
            const whole = [...body, 0x83, 0xc7, step, 0x81, 0xff, ...u32(blocks)];
            return [0xbf, ...u32(from), ...whole, 0x0f, 0x82, ...u32(-(whole.length + 6))];
        };
        /** Each frame of the block at eax, ecx its offset. @param {number[]} body */
        const frames = body=>{
            const whole = [...body, 0x81, 0xc1, ...u32(FRAME), 0x81, 0xf9, ...u32(MiB)];
            return [0x31, 0xc9, ...whole, 0x72, 256 - whole.length - 2];
        };
        // lea edx, [eax + ecx]; cmp [edx], edx; je past the exit.
        const reads = (/** @type {number} */ from)=>each(from, 3, [0x8b, 0x04, 0xbd, ...list,
            ...frames([0x8d, 0x14, 0x08, 0x39, 0x12, 0x74, 8, ...exit(1)])]);
        return [
            ...each(0, 1, [0x6a, 4, 0x68, ...u32(0x3000), 0x68, ...u32(MiB), 0x6a, 0,
                ...call('VirtualAlloc'), 0x89, 0x04, 0xbd, ...list,
                ...frames([0x8d, 0x14, 0x08, 0x89, 0x12])]),
            ...each(0, 3, [0x68, ...u32(0x8000), 0x6a, 0, 0xff, 0x34, 0xbd, ...list,
                ...call('VirtualFree')]),
            0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
            0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
            0x68, ...u32(at('command')), 0x6a, 0, ...call('CreateProcessA'),
            0x85, 0xc0, 0x75, 8, ...exit(2),
            0x6a, 0xff, 0xff, 0x35, ...u32(at('info')), ...call('WaitForSingleObject'),
            0x68, ...u32(at('code')), 0xff, 0x35, ...u32(at('info')),
            ...call('GetExitCodeProcess'),
            ...reads(1), ...reads(2),
            0xff, 0x35, ...u32(at('code')), ...call('ExitProcess'),
        ];
    },
});

// As many blocks as the bottle holds beside the run's own pages, which are more with a worker.
for (const [concurrency, blocks] of /** @type {[1 | 2, number][]} */ ([[1, 478], [2, 446]]))
{
    test('a program whose bottle is free only here and there, with no page file, starts a child '
        + (concurrency === 1 ? 'on its own thread' : 'in a worker of its own'), {
        timeout: 60_000 }, async()=>{
        const app = await createApp({ executable: parent(blocks), imagePath: 'C:\\parent.exe',
            concurrency, memorySize: RAM, cpu: { cores: 1 }, pageFile: false,
            storage: { load: async()=>({ files: [{ path: 'C:\\child.exe', bytes: child }] }) } });
        try
        {
            /** @type {string[]} */
            const said = [];
            for (const name of ['loss', 'divergence', 'error'])
            {
                app.on(name, (/** @type {any} */ event)=>said.push(`${name}: ${
                    event.detail ?? event.error?.message ?? event.reason}`));
            }
            const code = await app.run({ timeoutMs: 40_000 });
            assert.equal(code, 7, `ended with ${code}; ${said.join('; ')}`);
        }
        finally
        {
            await app.dispose();
        }
    });
}
