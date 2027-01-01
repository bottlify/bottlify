/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What VirtualQuery says of a 64-bit program's own data: a page it wrote is its own, read-write,
 * and one it did not is copy-on-write still, as on Windows, whether or not its frames went to the
 * disk in between. A collector of an old Mono takes the pages of an image that read PAGE_READWRITE
 * for its roots and no others: one answered copy-on-write has what only it leads to freed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

const MiB = 1 << 20;
const RAM = 128 * MiB;
const BLOCK = 4 * MiB;
/** Its one section is code and data both, so each is the executable form. */
const PAGE_EXECUTE_READWRITE = 0x40;
const PAGE_EXECUTE_WRITECOPY = 0x80;
/** MEMORY_BASIC_INFORMATION's Protect, of 48 bytes. */
const PROTECT = 36;

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/**
 * Writes a page of its data, then `blocks` heap blocks of 4 MiB, a word in each 64 KiB, and ends
 * with what VirtualQuery says of that page and, eight bits up, of one it never wrote.
 *
 * @param {number} blocks @param {number} imageBase
 */
const program = (blocks, imageBase)=>buildExe({ bits: 64, imageBase, codeSize: 0x200,
    imports: { 'KERNEL32.dll': ['GetProcessHeap', 'HeapAlloc', 'VirtualQuery', 'ExitProcess'] },
    data: { information: new Array(64).fill(0), pages: new Array(0x5000).fill(0) },
    code: ({ iat, at, code })=>{
        /** @type {number[]} */
        const bytes = [0x48, 0x83, 0xec, 0x28]; //                         sub rsp, 40
        const rip = (/** @type {number[]} */ op, /** @type {number} */ to, after = 0)=>
            bytes.push(...op, ...u32(to - (code(bytes.length) + op.length + 4 + after)));
        const call = (/** @type {string} */ name)=>rip([0xff, 0x15], iat(name));
        const page = Math.ceil(at('pages') / 0x1000) * 0x1000;
        rip([0xc6, 0x05], page + 0x1008, 1); //                            mov byte [page + 1], 7
        bytes.push(7);
        call('GetProcessHeap');
        bytes.push(0x48, 0x89, 0xc6, 0x31, 0xdb); // mov rsi, rax; xor ebx, ebx
        bytes.push(0x81, 0xfb, ...u32(blocks)); //                         cmp ebx, blocks
        const loop = bytes.length - 6;
        bytes.push(0x73, 0); //                                            jae past
        const past = bytes.length;
        // HeapAlloc(heap, 0, 4 MiB)
        bytes.push(0x48, 0x89, 0xf1, 0x31, 0xd2, 0x41, 0xb8, ...u32(BLOCK));
        call('HeapAlloc');
        bytes.push(0x31, 0xc9); //                                         xor ecx, ecx
        const fill = bytes.length;
        bytes.push(0x89, 0x1c, 0x08); //                                   mov [rax + rcx], ebx
        bytes.push(0x81, 0xc1, ...u32(0x10000), 0x81, 0xf9, ...u32(BLOCK));
        bytes.push(0x72, fill - (bytes.length + 2) & 255); //               jb fill
        bytes.push(0xff, 0xc3); //                                         inc ebx
        bytes.push(0xeb, loop - (bytes.length + 2) & 255);
        bytes[past - 1] = bytes.length - past;
        bytes.push(0x31, 0xff); //                                         xor edi, edi
        for (const address of [page + 0x2000, page + 0x1000])
        {
            rip([0x48, 0x8d, 0x0d], address);
            rip([0x48, 0x8d, 0x15], at('information'));
            bytes.push(0x41, 0xb8, ...u32(48));
            call('VirtualQuery');
            bytes.push(0xc1, 0xe7, 8); //                                  shl edi, 8
            rip([0x0b, 0x3d], at('information') + PROTECT); //             or edi, [Protect]
        }
        bytes.push(0x89, 0xf9); //                                         mov ecx, edi
        call('ExitProcess');
        return bytes;
    } });

for (const [what, blocks, base] of /** @type {const} */ ([['with room for all', 0, 0x400000],
    ['after more than its RAM was written', 30, 0x400000],
    ['mapped past 4 GiB', 0, 0x140000000]]))
{
    test(`a 64-bit program's written data is its own, read-write, the rest copy-on-write, ${what}`,
        { timeout: 60_000 }, async()=>{
            const quota = 4 * RAM;
            const disk = fakeOpfs({ quota });
            const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
            Object.defineProperty(navigator, 'storage', { configurable: true, value: {
                estimate: async()=>({ quota, usage: disk.used() }) } });
            try
            {
                const app = await createApp({ executable: program(blocks, base),
                    imagePath: 'C:\\App\\copies.exe', memorySize: RAM, machineMemory: 2 * RAM,
                    cpu: { cores: 1 }, pageFile: { root: disk.root } });
                try
                {
                    const said = await app.run({ timeoutMs: 40_000 });
                    assert.equal(`0x${said.toString(16)}`,
                        `0x${(PAGE_EXECUTE_WRITECOPY << 8 | PAGE_EXECUTE_READWRITE).toString(16)}`);
                    const cpu = (await app.debug.tables()).find((/** @type {any} */ table)=>
                        table.name === 'cpu');
                    assert.equal(cpu.metrics.cork.frameBacking?.evictions > 0, blocks > 0);
                }
                finally
                {
                    await app.dispose();
                }
            }
            finally
            {
                storage ? Object.defineProperty(navigator, 'storage', storage)
                    : Reflect.deleteProperty(navigator, 'storage');
            }
        });
}
