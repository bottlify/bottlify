/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * FDIIsCabinet of a handle that is no file, in a program: its seek fails, so nothing is read
 * and there is nothing to look at, as Wine's cabinet:fdi asks first. The answer is FALSE; the
 * empty window over the file was looked for at address 0 and the program ended on it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
const SEEK = 0x80;
const FREE = 0x90;
const ALLOC = 0xa0;

test('FDIIsCabinet of a handle whose seek fails answers FALSE', { timeout: 120_000 }, async t=>{
    const executable = buildExe({
        imports: { 'cabinet.dll': ['FDICreate', 'FDIIsCabinet'],
            'KERNEL32.dll': ['ExitProcess', 'GetProcessHeap', 'HeapAlloc'] },
        codeSize: 0x100,
        code: ({ iat, code })=>{
            const out = [
                0x81, 0xec, ...u32(0x40), 0x89, 0xe6, // sub esp, 40h; mov esi, esp
                // FDICreate(alloc, free, open, read, write, close, seek, cpu, erf)
                0x56, 0x6a, 0, 0x68, ...u32(code(SEEK)),
                ...[SEEK, SEEK, SEEK, SEEK, FREE, ALLOC].flatMap(at=>[0x68, ...u32(code(at))]),
                0xff, 0x15, ...u32(iat('FDICreate')), 0x83, 0xc4, 36,
                // FDIIsCabinet(hfdi, -1, info)
                0x8d, 0x4e, 0x10, 0x51, 0x6a, 0xff, 0x50,
                0xff, 0x15, ...u32(iat('FDIIsCabinet')), 0x83, 0xc4, 12,
                0x83, 0xc0, 0x21, 0x50, // the answer and 0x21
                0xff, 0x15, ...u32(iat('ExitProcess')),
            ];
            assert.ok(out.length <= SEEK);
            out.push(...new Array(SEEK - out.length).fill(0xcc));
            out.push(0x83, 0xc8, 0xff, 0xc3, ...new Array(12).fill(0xcc)); // or eax, -1; ret
            out.push(0xc3, ...new Array(15).fill(0xcc));
            // HeapAlloc(GetProcessHeap(), 0, [esp + 4])
            out.push(0xff, 0x74, 0x24, 0x04, 0x6a, 0, 0xff, 0x15, ...u32(iat('GetProcessHeap')),
                0x50, 0xff, 0x15, ...u32(iat('HeapAlloc')), 0xc3);
            return out;
        },
    });
    const app = await createApp({ executable, imagePath: 'C:\\App\\probe.exe' });
    t.after(()=>app.dispose());
    assert.equal(await app.run({ timeoutMs: 60_000 }) >>> 0, 0x21);
});
