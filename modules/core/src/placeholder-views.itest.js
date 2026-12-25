/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A ring buffer as a program of Windows 10 makes one: an address range held by a placeholder,
 * split in two, and one section mapped into both halves, so what is written at the end of the
 * first is read at the start of the second (VirtualAlloc2, MapViewOfFile3, UnmapViewOfFile2).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const SIZE = 0x20000;
const RESERVE_PLACEHOLDER = 0x42000;
const REPLACE_PLACEHOLDER = 0x4000;
const PRESERVE_PLACEHOLDER = 0x2;
const MEM_RELEASE = 0x8000;
const PAGE_NOACCESS = 1;
const PAGE_READWRITE = 4;
const THIS = 0xffffffff;

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`one section lies in both halves of a placeholder, and gives them back (${bits} bits)`,
        { timeout: 60000 }, async t=>{
            const program = widthProgram(bits, {
                imports: { 'KERNEL32.dll': ['VirtualAlloc2', 'VirtualFree', 'CreateFileMappingA',
                    'MapViewOfFile3', 'UnmapViewOfFile2', 'GetLastError', 'ExitProcess'] },
                data: { ring: 8, half: 8, section: 8, first: 8, second: 8, seen: 8, none: 8 },
            }, w=>{
                /** @param {string} into @param {string} where @param {number} size */
                const map = (into, where, size)=>{
                    // ULONG64 Offset: two slots of a 32-bit call, one of a 64-bit.
                    w.call('MapViewOfFile3', [held('section'), 0, held(where),
                        ...bits === 32 ? [0, 0] : [0], size, REPLACE_PLACEHOLDER, PAGE_READWRITE,
                        0, 0]);
                    w.keep(into);
                };
                w.call('VirtualAlloc2', [0, 0, 2 * SIZE, RESERVE_PLACEHOLDER, PAGE_NOACCESS, 0, 0]);
                w.keep('ring');
                w.keep('half');
                w.add('half', SIZE);
                w.call('VirtualFree', [held('ring'), SIZE, MEM_RELEASE | PRESERVE_PLACEHOLDER]);
                w.fold();                                              // 1
                w.call('CreateFileMappingA', [THIS, 0, PAGE_READWRITE, 0, SIZE, 0]);
                w.keep('section');
                map('first', 'ring', SIZE / 2);
                w.foldSame('first', 'none');                           // 1: not its size
                map('first', 'ring', SIZE);
                w.foldSame('first', 'ring');                           // 1
                map('second', 'half', SIZE);
                w.foldSame('second', 'half');                          // 1
                w.storeThrough('first', 0x10, 0x1234);
                w.load('second');
                w.put(0x8b, 0x40, 0x10);                               // mov eax, [eax+16]
                w.fold();                                              // 0x1234
                w.call('UnmapViewOfFile2', [THIS, held('ring'), PRESERVE_PLACEHOLDER]);
                w.fold();                                              // 1
                w.call('UnmapViewOfFile2', [THIS, held('ring'), PRESERVE_PLACEHOLDER]);
                w.fold();                                              // 0: no view is there
                w.call('GetLastError');
                w.fold();                                              // ERROR_INVALID_ADDRESS
                map('first', 'ring', SIZE);
                w.foldSame('first', 'ring');                           // 1: the placeholder is back
                w.load('first');
                w.put(0x8b, 0x40, 0x10);
                w.fold();                                              // 0x1234: the section's
                w.call('UnmapViewOfFile2', [THIS, held('ring'), 0]);
                w.fold();                                              // 1
                w.call('VirtualFree', [held('ring'), 0, MEM_RELEASE]);
                w.fold();                                              // 0: nothing is left there
                w.exit();
            });
            const seen = [1, 1, 1, 1, 0x1234, 1, 0, 487, 1, 0x1234, 1, 0];
            const app = await createApp({ executable: program, windows: 'win10' });
            t.after(()=>app.dispose());
            assert.equal((await app.run({ timeoutMs: 50000 })) >>> 0, seen.reduce(
                (fold, value)=>(Math.imul(fold, 31) + value) >>> 0, 0));
        });
}
