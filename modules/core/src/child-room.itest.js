/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that has written nearly all of its bottle's RAM starts another: the tables of the
 * new process, a run of pages, are made room for by the first one's cold frames going to the
 * page file, as any other room is - the child on the parent's thread and in a worker of its own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

const MiB = 1 << 20;
const RAM = 128 * MiB;
const FRAME = 0x10000;

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/** Ends with 7. */
const child = buildExe({
    imports: { 'KERNEL32.dll': ['ExitProcess'] },
    code: ({ iat })=>[0x6a, 7, 0xff, 0x15, ...u32(iat('ExitProcess'))],
});

/**
 * Writes `size` bytes, a word a frame, starts the child and ends with its code once it reads
 * its own words back; 1 where they are not as written, 2 where the child did not start.
 *
 * @param {number} size
 */
const parent = size=>buildExe({
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'CreateProcessA', 'WaitForSingleObject',
        'GetExitCodeProcess', 'ExitProcess'] },
    data: { command: [...Buffer.from('C:\\child.exe'), 0],
        startup: [...u32(68), ...new Array(64).fill(0)], info: new Array(16).fill(0),
        code: u32(0) },
    codeSize: 0x100,
    code: ({ iat, at })=>{
        const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        const nextFrame = [0x81, 0xc1, ...u32(FRAME), 0x81, 0xf9, ...u32(size), 0x72];
        const exit = (/** @type {number} */ code)=>[0x6a, code, ...call('ExitProcess')];
        return [
            0x6a, 4, 0x68, ...u32(0x3000), 0x68, ...u32(size), 0x6a, 0, ...call('VirtualAlloc'),
            0x89, 0xc6, 0x31, 0xc9, //                            esi: the block
            0x8d, 0x14, 0x0e, 0x89, 0x12, ...nextFrame, 0xed, //  [esi + ecx] = its address
            0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
            0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
            0x68, ...u32(at('command')), 0x6a, 0, ...call('CreateProcessA'),
            0x85, 0xc0, 0x75, 8, ...exit(2),
            0x6a, 0xff, 0xff, 0x35, ...u32(at('info')), ...call('WaitForSingleObject'),
            0x68, ...u32(at('code')), 0xff, 0x35, ...u32(at('info')),
            ...call('GetExitCodeProcess'),
            0x31, 0xc9, 0x8d, 0x14, 0x0e, 0x39, 0x12, 0x75, 26, ...nextFrame, 0xeb,
            0xff, 0x35, ...u32(at('code')), ...call('ExitProcess'),
            ...exit(1),
        ];
    },
});

for (const concurrency of /** @type {(1 | 2)[]} */ ([1, 2]))
{
    test('a program that wrote nearly all the RAM starts a child, which is given its tables, '
        + (concurrency === 1 ? 'on its own thread' : 'in a worker of its own'), {
        timeout: 60_000 }, async()=>{
        const disk = fakeOpfs();
        const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
        Object.defineProperty(navigator, 'storage', { configurable: true, value: {
            estimate: async()=>({ quota: 8 * RAM, usage: disk.used() }) } });
        try
        {
            const app = await createApp({ executable: parent(100 * MiB),
                imagePath: 'C:\\parent.exe', concurrency, memorySize: RAM,
                machineMemory: 3 * RAM, cpu: { cores: 1 }, pageFile: { root: disk.root },
                storage: { load: async()=>({
                    files: [{ path: 'C:\\child.exe', bytes: child }] }) } });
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
}
