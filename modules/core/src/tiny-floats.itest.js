/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that has SSE take the smallest numbers for zero through Windows rather than by
 * `ldmxcsr`: `_controlfp` of a 64-bit runtime, and SetThreadContext at both widths. Each is told
 * in the journal once, and the word the program reads back is what it asked.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
const DEFAULT = 0x1f80;
const FTZ = 0x8000;
const DAZ = 0x40;
const KERNEL32 = ['GetCurrentThread', 'GetThreadContext', 'SetThreadContext', 'Sleep',
    'ExitProcess'];

/** Sets the own thread's MXCSR through its context, sleeps, exits with MXCSR. */
const context32 = ()=>buildExe({
    imports: { 'KERNEL32.dll': KERNEL32 },
    data: { ctx: new Array(0x2cc).fill(0), word: [0, 0, 0, 0] },
    codeSize: 0x200,
    code: ({ iat, at })=>{
        const call = (/** @type {string} */ fn)=>[0xff, 0x15, ...u32(iat(fn))];
        const ctx = at('ctx');
        const own = (/** @type {string} */ fn)=>[0x68, ...u32(ctx), ...call('GetCurrentThread'),
            0x50, ...call(fn)];
        return [0xc7, 0x05, ...u32(ctx), ...u32(0x10020), // CONTEXT_EXTENDED_REGISTERS
            ...own('GetThreadContext'),
            0xc7, 0x05, ...u32(ctx + 0xcc + 24), ...u32(DEFAULT | FTZ | DAZ),
            ...own('SetThreadContext'), 0x6a, 5, ...call('Sleep'),
            0x0f, 0xae, 0x1d, ...u32(at('word')), //         stmxcsr [word]
            0xff, 0x35, ...u32(at('word')), ...call('ExitProcess')];
    },
});

/** The same at 64 bits, or `_controlfp` with `control` of the denormal bits. */
const program64 = (/** @type {number | null} */ control)=>buildExe({
    bits: 64,
    imports: { 'KERNEL32.dll': KERNEL32, 'msvcrt.dll': ['_controlfp'] },
    data: { ctx: new Array(0x4d0).fill(0), word: [0, 0, 0, 0] },
    codeSize: 0x200,
    code: ({ iat, at, code })=>{
        /** @type {number[]} */
        const bytes = [];
        const emit = (/** @type {number[]} */ ...b)=>bytes.push(...b);
        const call = (/** @type {string} */ fn)=>emit(0xff, 0x15,
            ...u32(iat(fn) - code(bytes.length + 6)));
        const data = (/** @type {number[]} */ head, /** @type {string} */ name)=>emit(...head,
            ...u32(at(name) - code(bytes.length + head.length + 4)));
        const own = (/** @type {string} */ fn)=>{
            call('GetCurrentThread');
            emit(0x48, 0x89, 0xc1, 0x48, 0x89, 0xfa); //     mov rcx, rax; mov rdx, rdi
            call(fn);
        };
        emit(0x48, 0x83, 0xec, 0x28); //                     sub rsp, 40
        if (control === null)
        {
            data([0x48, 0x8d, 0x3d], 'ctx'); //              lea rdi, [ctx]
            emit(0xc7, 0x47, 0x30, ...u32(0x100008)); //     CONTEXT_FLOATING_POINT
            own('GetThreadContext');
            emit(0xc7, 0x47, 0x34, ...u32(DEFAULT | FTZ | DAZ));
            emit(0xc7, 0x87, ...u32(0x118), ...u32(DEFAULT | FTZ | DAZ));
            own('SetThreadContext');
        }
        else
        {
            emit(0xb9, ...u32(control), 0xba, ...u32(0x03000000)); // mov ecx; mov edx, _MCW_DN
            call('_controlfp');
        }
        emit(0xb9, ...u32(5));
        call('Sleep');
        data([0x0f, 0xae, 0x1d], 'word'); //                 stmxcsr [word]
        data([0x8b, 0x0d], 'word'); //                       mov ecx, [word]
        call('ExitProcess');
        return bytes;
    },
});

/** @type {[string, () => Uint8Array, number, string][]} */
const WAYS = [
    ['SetThreadContext, 32-bit', context32, FTZ | DAZ, 'FTZ and DAZ'],
    ['SetThreadContext, 64-bit', ()=>program64(null), FTZ | DAZ, 'FTZ and DAZ'],
    ['_controlfp(_DN_FLUSH)', ()=>program64(0x01000000), FTZ | DAZ, 'FTZ and DAZ'],
    ['_controlfp(_DN_FLUSH_OPERANDS_SAVE_RESULTS)', ()=>program64(0x02000000), DAZ, 'DAZ'],
    ['_controlfp(_DN_SAVE_OPERANDS_FLUSH_RESULTS)', ()=>program64(0x03000000), FTZ, 'FTZ'],
    ['_controlfp(_DN_SAVE)', ()=>program64(0), 0, ''],
];

for (const cores of [1, 2])
{
    for (const [name, program, bits, modes] of WAYS)
    {
        test(`${name}: what it asks of SSE is ${modes ? 'told once' : 'nothing to tell'
        } (executors ${cores})`, { timeout: 60_000 }, async()=>{
            const app = await createApp({ cpu: { cores }, exitNotice: false,
                executable: program() });
            /** @type {string[]} */
            const told = [];
            app.on('divergence', (/** @type {any} */ seen)=>{
                seen.detail.includes('below the least normal') && told.push(seen.detail);
            });
            try
            {
                const word = await app.run({ timeoutMs: 30_000 });
                assert.equal((word & (FTZ | DAZ)) >>> 0, bits, `0x${word.toString(16)}`);
                assert.equal(told.length, modes ? 1 : 0, told.join('\n'));
                modes && assert.ok(told[0].includes(`(${modes})`), told[0]);
            }
            finally
            {
                await app.dispose();
            }
        });
    }
}
