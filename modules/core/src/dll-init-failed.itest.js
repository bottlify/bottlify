/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A library whose initialisation fails is not loaded: a DllMain that answers
 * FALSE to DLL_PROCESS_ATTACH is told DLL_PROCESS_DETACH and unloaded, and one
 * that raises is ended by the loader's own frame, its exception never reaching
 * the program. Either way LoadLibrary answers NULL with ERROR_DLL_INIT_FAILED
 * and the library is not among the process's modules (DllMain's contract;
 * Wine's kernel32:loader loads libraries whose entry points fault).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { callProgram } from '../../../tools/fixtures/call-program.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

const ERROR_DLL_INIT_FAILED = 1114;

/** @typedef {32 | 64} Bits */

/**
 * A library whose DllMain runs `attach` on DLL_PROCESS_ATTACH and answers
 * TRUE to every other reason.
 *
 * @param {Bits} bits @param {number[]} attach  ends with the answer in EAX
 */
const library = (bits, attach)=>{
    const back = bits === 64 ? [0xc3] : [0xc2, 0x0c, 0x00]; // ret, or ret 12
    return buildExe({
        bits,
        dll: true,
        imageBase: 0x10000000,
        imports: { 'KERNEL32.dll': ['GetCurrentThreadId'] },
        code: ()=>[
            // cmp edx, DLL_PROCESS_ATTACH; or [esp+8]
            ...bits === 64 ? [0x83, 0xfa, 0x01] : [0x83, 0x7c, 0x24, 0x08, 0x01],
            0x74, 5 + back.length, // je attach
            0xb8, ...u32(1), // mov eax, TRUE
            ...back,
            ...attach, ...back,
        ],
    });
};

/**
 * A program that loads C:\App\lib.dll and exits with the error, or, loaded, its handle
 * twice: LoadLibrary's answer and GetModuleHandle's.
 *
 * @param {Bits} bits
 */
const program = bits=>callProgram({
    bits,
    imports: { 'KERNEL32.dll': ['LoadLibraryA', 'GetModuleHandleA', 'GetLastError',
        'SetLastError'] },
    cells: ['loaded', 'error', 'module'],
    data: { name: [...'C:\\App\\lib.dll'].map(c=>c.charCodeAt(0)).concat(0) },
    routines: {},
    main: p=>{
        p.call('SetLastError', 0);
        p.call('LoadLibraryA', p.at('name'));
        p.keep('loaded');
        p.call('GetLastError');
        p.keep('error');
        p.call('GetModuleHandleA', p.at('name'));
        p.keep('module');
    },
});

/** @param {any} t @param {Bits} bits @param {number[]} attach */
const run = async(t, bits, attach)=>{
    const app = await createApp({
        executable: program(bits), imagePath: 'C:\\App\\main.exe',
        storage: { load: async()=>({ files: [{ path: 'C:\\App\\lib.dll',
            bytes: library(bits, attach) }] }) },
    });
    t.after(()=>app.dispose());
    return await app.run({ timeoutMs: 30_000 }) >>> 0;
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a DllMain that answers FALSE fails the load and leaves no module, ${bits}-bit`,
        { timeout: 60_000 }, async t=>{
            // xor eax, eax
            assert.equal(await run(t, bits, [0x31, 0xc0]), ERROR_DLL_INIT_FAILED);
        });

    test(`a DllMain that faults fails the load, unseen by the program, ${bits}-bit`,
        { timeout: 60_000 }, async t=>{
            // xor ecx, ecx; mov eax, [ecx]
            assert.equal(await run(t, bits, [0x31, 0xc9, 0x8b, 0x01]), ERROR_DLL_INIT_FAILED);
        });

    test(`a DllMain that answers TRUE is loaded, ${bits}-bit`, { timeout: 60_000 }, async t=>{
        const handles = await run(t, bits, [0xb8, ...u32(1)]);
        assert.ok(handles > 0x10000 && handles / 2 % 0x10000 === 0, `0x${handles.toString(16)}`);
    });
}
