/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A stack the program made for itself, one page of it committed and a guard page below, as
 * Wine's kernel32:virtual runs on (test_stack_commit): it grows page by page as it is written,
 * and has its exceptions dispatched where the record goes past what is committed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
const SIZE = 0x40000;
const TOP_PAGE = SIZE - 0x1000;
const GUARD = SIZE - 0x2000;
const HANDLER = 0x180;
const IMPORTS = { 'KERNEL32.dll': ['VirtualAlloc', 'AddVectoredExceptionHandler', 'ExitProcess'] };

/**
 * The program: its stack made and stood on at `stack`, then `body`. `body` writes a dword at
 * each offset of the reservation it lists, or is `fault`, a write to null.
 *
 * @param {32 | 64} bits @param {number} stack @param {number[] | 'fault'} body
 * @param {number} bottom  where its block says the reservation begins
 */
const program = (bits, stack, body, bottom)=>buildExe({ ...bits === 64 ? { bits } : {},
    imports: IMPORTS, codeSize: 0x200, code: ({ iat, code })=>{
        /** @type {number[]} */
        const out = [];
        const put = (/** @type {number[]} */ ...bytes)=>void out.push(...bytes);
        const call = (/** @type {string} */ name)=>put(0xff, 0x15,
            ...u32(iat(name) - (bits === 64 ? code(out.length) + 6 : 0)));
        /**
         * VirtualAlloc, at an offset of the reservation in rbx (ebx), or anywhere.
         *
         * @param {number | null} at @param {number} size @param {number} type
         * @param {number} protect
         */
        const allocate = (at, size, type, protect)=>{
            if (bits === 64)
            {
                put(...at === null ? [0x31, 0xc9] : [0x48, 0x8d, 0x8b, ...u32(at)],
                    0xba, ...u32(size), 0x41, 0xb8, ...u32(type), 0x41, 0xb9, ...u32(protect));
            }
            else
            {
                put(0x68, ...u32(protect), 0x68, ...u32(type), 0x68, ...u32(size),
                    ...at === null ? [0x6a, 0] : [0x8d, 0x83, ...u32(at), 0x50]);
            }
            call('VirtualAlloc');
        };
        const rex = bits === 64 ? [0x48] : [];
        /** The thread's block in eax, and a field of it set to rbx + `at`. */
        const block = ()=>put(...bits === 64 ? [0x65, 0x48, 0x8b, 0x04, 0x25, ...u32(0x30)]
            : [0x64, 0xa1, ...u32(0x18)]);
        const field = (/** @type {number} */ offset, /** @type {number} */ at)=>
            put(...rex, 0x8d, 0x8b, ...u32(at), ...rex, 0x89, 0x88, ...u32(offset));

        put(...rex, 0x83, 0xec, 0x28);
        if (bits === 64)
        {
            put(0xb9, ...u32(1), 0x48, 0x8d, 0x15,
                ...u32(code(HANDLER) - (code(out.length) + 12)));
        }
        else
        {
            put(0x68, ...u32(code(HANDLER)), 0x6a, 1);
        }
        call('AddVectoredExceptionHandler');
        allocate(null, SIZE, 0x2000, 0x04);
        put(...rex, 0x89, 0xc3);
        allocate(TOP_PAGE, 0x1000, 0x1000, 0x04);
        allocate(GUARD, 0x1000, 0x1000, 0x104);
        block();
        const [base, limit, deallocation] = bits === 64 ? [0x08, 0x10, 0x1478]
            : [0x04, 0x08, 0xe0c];
        field(base, SIZE);
        field(limit, TOP_PAGE);
        field(deallocation, bottom);
        put(...rex, 0x8d, 0xa3, ...u32(stack));
        if (body === 'fault')
        {
            put(0x31, 0xc0, 0x89, 0x00);
        }
        else
        {
            body.forEach(at=>put(0x89, 0x83, ...u32(at)));
        }
        block();
        // mov eax, [eax + limit]; sub eax, ebx; shr eax, 12
        put(...rex, 0x8b, 0x40, limit, ...rex, 0x29, 0xd8, 0xc1, 0xe8, 12);
        put(...bits === 64 ? [0x89, 0xc1] : [0x50]);
        call('ExitProcess');
        assert.ok(out.length <= HANDLER);
        out.push(...new Array(HANDLER - out.length).fill(0xcc));
        // The exception's code: [[pointers]].
        put(...bits === 64 ? [0x48, 0x83, 0xec, 0x28, 0x48, 0x8b, 0x01, 0x8b, 0x08]
            : [0x8b, 0x44, 0x24, 0x04, 0x8b, 0x00, 0xff, 0x30]);
        call('ExitProcess');
        return out;
    } });

/** Eight pages down from the guard. */
const DOWN = Array.from({ length: 8 }, (_, page)=>GUARD + 0x800 - page * 0x1000);

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [name, stack, body, expected, bottom = 0] of /** @type {const} */ ([
        ['grows a page at each write past its limit', TOP_PAGE + 0x800, DOWN, (GUARD >> 12) - 7],
        ['is given room for an exception raised on its last committed page', TOP_PAGE + 0x100,
            'fault', 0xc0000005],
        ['is given room for one with next to nothing left on that page', TOP_PAGE + 0x10,
            'fault', 0xc0000005],
        ['overflows where no page is left above its bottom', TOP_PAGE + 0x800,
            DOWN, 0xc00000fd, GUARD - 0x4000],
    ]))
    {
        test(`a ${bits}-bit program's own stack ${name}`, { timeout: 120_000 }, async t=>{
            const app = await createApp({ executable: program(bits, stack, body, bottom),
                imagePath: 'C:\\App\\stack.exe' });
            t.after(()=>app.dispose());
            assert.equal((await app.run({ timeoutMs: 60_000 }) >>> 0).toString(16),
                expected.toString(16));
        });
    }
}
