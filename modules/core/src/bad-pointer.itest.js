/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A pointer to memory the program never had, handed to a system call, is the
 * program's access violation at that address, as on Windows, not the engine's
 * end: one no region holds, and one inside the span its heap may grow over,
 * where nothing was given yet.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { at, held, run, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** @param {number} value */
const u64 = value=>[...u32(value % 2 ** 32), ...u32(Math.floor(value / 2 ** 32))];
const STATUS_ACCESS_VIOLATION = 0xc0000005;

/** What the handler exits with: the address, where the record says a write faulted there. */
const signature = (/** @type {number} */ pointer)=>
    (pointer % 2 ** 32 ^ Math.floor(pointer / 2 ** 32) ^ STATUS_ACCESS_VIOLATION ^ 1) >>> 0;

/** GetSystemTime(pointer), under a vectored handler. @param {number} pointer */
const writesAt32 = pointer=>buildExe({
    imports: { 'KERNEL32.dll': ['AddVectoredExceptionHandler', 'GetSystemTime', 'ExitProcess'] },
    codeSize: 0x100,
    code: ({ iat, code })=>[
        0x68, ...u32(code(0x40)), 0x6a, 1, 0xff, 0x15, ...u32(iat('AddVectoredExceptionHandler')),
        0x68, ...u32(pointer), 0xff, 0x15, ...u32(iat('GetSystemTime')),
        0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')),
        ...new Array(0x40 - 32).fill(0xcc),
        // The record: its code, ExceptionInformation[0] (1, a write) and [1], the address.
        0x8b, 0x44, 0x24, 0x04, 0x8b, 0x00, 0x8b, 0x08, 0x33, 0x48, 0x14, 0x33, 0x48, 0x18,
        0x51, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

/** The same in a 64-bit program. @param {number} pointer */
const writesAt64 = pointer=>buildExe({
    bits: 64, codeSize: 0x100,
    imports: { 'KERNEL32.dll': ['AddVectoredExceptionHandler', 'GetSystemTime', 'ExitProcess'] },
    code: ({ iat, code })=>{
        /** @type {number[]} */
        const bytes = [];
        /** @param {string} name  a call through its slot */
        const call = name=>{
            bytes.push(0xff, 0x15, ...u32(iat(name) - (code(bytes.length) + 6)));
        };
        bytes.push(0x48, 0x83, 0xec, 0x28, 0xb9, ...u32(1));
        bytes.push(0x48, 0x8d, 0x15, ...u32(code(0x60) - (code(bytes.length) + 7)));
        call('AddVectoredExceptionHandler');
        bytes.push(0x48, 0xb9, ...u64(pointer));
        call('GetSystemTime');
        bytes.push(0x31, 0xc9);
        call('ExitProcess');
        while (bytes.length < 0x60)
        {
            bytes.push(0xcc);
        }
        // mov rax, [rcx]; mov ecx, [rax]; xor ecx, [rax+32]; and both halves of [rax+40]
        bytes.push(0x48, 0x83, 0xec, 0x28, 0x48, 0x8b, 0x01, 0x8b, 0x08, 0x33, 0x48, 0x20,
            0x33, 0x48, 0x28, 0x33, 0x48, 0x2c);
        call('ExitProcess');
        return bytes;
    },
});

for (const [name, build, pointers] of /** @type {const} */ ([
    ['32-bit', writesAt32, [0xdeadbeef, 0x5ead0010]],
    ['64-bit', writesAt64, [0xdeadbeef, 0x5ead0010, 0x5_dead_0010, 0x7fff_dead_0010]]]))
{
    for (const pointer of pointers)
    {
        test(`a ${name} call given 0x${pointer.toString(16)} faults there, in the program`,
            { timeout: 120_000 }, async t=>{
                const app = await createApp({ executable: build(pointer),
                    imagePath: 'C:\\App\\bad.exe' });
                t.after(()=>app.dispose());
                assert.equal((await app.run({ timeoutMs: 60_000 }) >>> 0).toString(16),
                    signature(pointer).toString(16));
            });
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`zeroes do not land in memory nobody has given, ${bits}-bit`, async()=>{
        // GetWindowText empties the buffer first, and answers 0 where it cannot: zeroes sent to
        // memory not given yet were dropped, and the text after them faulted.
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['ExitProcess'],
                'USER32.dll': ['CreateWindowExA', 'GetWindowTextA'] },
            data: { window: 8 }, text: { name: 'static', text: 'hello' },
        }, w=>{
            w.call('CreateWindowExA', [0, at('name'), at('text'), 0, 0, 0, 10, 10, 0, 0, 0, 0]);
            w.keep('window');
            w.call('GetWindowTextA', [held('window'), 0x70000000, 0x1000]);
            w.fold();
            w.exit();
        });
        assert.equal((await run(executable, /^$/)).code, 0);
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a range freed is reserved again, its bytes zero once committed, ${bits}-bit`, async()=>{
        // Reserving zeroes what the last owner left; the frames it gave back are not there to fill.
        const SIZE = 0x1000000;
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['ExitProcess', 'VirtualAlloc', 'VirtualFree'] },
            data: { block: 8 },
        }, w=>{
            w.call('VirtualAlloc', [0, SIZE, 0x3000, 4]);
            w.keep('block');
            w.call('VirtualFree', [held('block'), 0, 0x8000]);
            w.call('VirtualAlloc', [0, SIZE, 0x2000, 4]);
            w.keep('block');
            w.call('VirtualAlloc', [held('block'), SIZE, 0x1000, 4]);
            w.test();
            w.jump('jz', 'failed');
            w.call('ExitProcess', [0]);
            w.label('failed');
            w.call('ExitProcess', [1]);
        });
        assert.equal((await run(executable, /^$/)).code, 0);
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a native call refuses a structure in memory nobody has given, ${bits}-bit`, async()=>{
        // Read as zeros, the name there was an empty one, and the mutant was made.
        const pointer = bits / 8;
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['ExitProcess'], 'ntdll.dll': ['NtCreateMutant'] },
            data: { made: 8, attributes: [6 * pointer, ...new Array(6 * pointer - 1).fill(0)] },
        }, w=>{
            w.store('attributes', 2 * pointer, 0x70000000);
            w.call('NtCreateMutant', [at('made'), 0x1f0001, at('attributes'), 0]);
            w.fold();
            w.exit();
        });
        assert.equal((await run(executable, /^$/)).code >>> 0, STATUS_ACCESS_VIOLATION);
    });
}
