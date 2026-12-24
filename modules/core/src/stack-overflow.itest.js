/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread whose stack runs out stops its process. Translated code writes
 * through esp without testing the page, so there is no guard page for a push
 * to touch: a thread pushing past its stack walked on through what lay below
 * it - the other threads' stacks, then the process's copy of the engine's
 * tables - and the engine's thread hung in its entry hash, which the pushes
 * had written over. The scheduler sees the stack pointer past its stack at the
 * next turn (`leftItsStack`) and has every push tested from then on: the next
 * faults where nothing lies, with no stack to dispatch the exception on.
 *
 * A program may keep any number in esp between two pushes, as on Windows.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/** `push eax; jmp` back to it: a stack that never comes back up. */
const PUSHING = [0x50, 0xeb, 0xfd];

/** A thread that pushes, started by the main thread, which waits for it. */
const program = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ExitProcess'] },
    codeSize: 0x80,
    code: ({ iat, code })=>[
        0x6a, 0, 0x6a, 0, 0x6a, 0,
        0x68, ...u32(code(0x40)),
        0x6a, 0, 0x6a, 0,
        0xff, 0x15, ...u32(iat('CreateThread')),
        0x6a, 0xff, 0x50,
        0xff, 0x15, ...u32(iat('WaitForSingleObject')),
        0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ].concat(new Array(0x40).fill(0x90)).slice(0, 0x40).concat(PUSHING),
});

// A thread's stack is in the pool, over the gap above the engine's tables: a
// turn's pushes reach no further than that gap. The main thread's stack, low in
// the space, has the engine's first pages and address 0 a megabyte or two below
// it, which a turn of a million pushes passes; that walk ends in a fault of the
// engine's memory, not a hang, and is cork's to stop (an esp floor at back edges).
for (const [name, cpu] of /** @type {[string, Record<string, unknown>][]} */ ([
    // No frame under the stack: the push faults there, and the exception has no stack
    // left to be dispatched on.
    [', in a space larger than its RAM', {}],
]))
{
    test(`a thread pushing past its stack stops the process on the overflow${name}`,
        { timeout: 300_000 }, async()=>{
            const app = await createApp({ cpu, executable: program(),
                imagePath: 'C:\\App\\push.exe' });
            try
            {
                await assert.rejects(app.run({ maxTurns: 100_000 }),
                    (/** @type {any} */ error)=>{
                        assert.equal(error.reason, 'guest-fault', String(error.message));
                        assert.match(String(error.message), /past the bottom of its stack/);
                        return true;
                    });
            }
            finally
            {
                await app.dispose();
            }
        });
}

/** The thread block's DeallocationStack: where the thread's stack's reservation begins. */
const STACK_BEGINS = { 32: [0x64, 0x8b, 0x05, ...u32(0xe0c)],
    64: [0x65, 0x48, 0x8b, 0x04, 0x25, ...u32(0x1478)] };
const TURNS = 3_000_000;

/**
 * A program that counts with esp a number `below` its stack, where no memory of its lies, for
 * longer than a turn, and exits with whether it is a stack again: by its first thread, or by a
 * second one while the first sleeps.
 *
 * @param {32 | 64} bits @param {number} below @param {boolean} second
 */
const counting = (bits, below, second)=>buildExe({ bits, codeSize: 0x200,
    imports: { 'KERNEL32.dll': ['CreateThread', 'Sleep', 'ExitProcess'] },
    code: ({ iat, code })=>{
        const W = bits === 64 ? [0x48] : [];
        const AT = 0x100;
        /** @param {number[]} bytes @param {number} from @param {string} name */
        const call = (bytes, from, name)=>bytes.push(0xff, 0x15,
            ...u32(bits === 32 ? iat(name) : iat(name) - code(from + bytes.length + 6)));
        const from = second ? AT : 0;
        const body = [
            ...bits === 64 ? [0x48, 0x83, 0xec, 0x28] : [],
            // mov eax, the stack's begin; sub eax, below
            ...STACK_BEGINS[bits], ...W, 0x2d, ...u32(below),
            ...W, 0x89, 0xe5, ...W, 0x89, 0xc4, //                mov ebp, esp; mov esp, eax
            0xb9, ...u32(TURNS), 0x31, 0xd2, //                   mov ecx, TURNS; xor edx, edx
            0x01, 0xe2, 0xff, 0xc9, 0x75, 0xfa, //                add edx, esp; dec ecx; jnz
            ...W, 0x89, 0xec, 0x51, 0x59, //                      mov esp, ebp; push ecx; pop ecx
            0x83, 0xc1, 0x07, ...bits === 64 ? [] : [0x51], //    add ecx, 7
        ];
        call(body, from, 'ExitProcess');
        if (!second)
        {
            return body;
        }
        const start = bits === 32
            ? [0x6a, 0, 0x6a, 0, 0x6a, 0, 0x68, ...u32(code(AT)), 0x6a, 0, 0x6a, 0]
            : [0x48, 0x83, 0xec, 0x38, 0x31, 0xc0, 0x48, 0x89, 0x44, 0x24, 0x20,
                0x48, 0x89, 0x44, 0x24, 0x28, 0x45, 0x31, 0xc9, 0x31, 0xd2, 0x31, 0xc9,
                0x41, 0xb8, ...u32(code(AT))];
        call(start, 0, 'CreateThread');
        start.push(...bits === 32 ? [0x6a, 0xff] : [0x83, 0xc9, 0xff]);
        call(start, 0, 'Sleep');
        return [...start, ...new Array(AT - start.length).fill(0xcc), ...body];
    } });

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const second of [false, true])
    {
        test(`a ${bits}-bit program's esp is a number until something is put on it, ${second
            ? 'a second' : 'the first'} thread's`, { timeout: 120_000 }, async()=>{
            for (const cores of [1, 2])
            {
                const app = await createApp({ executable: counting(bits, 0x10000, second),
                    cpu: { cores }, exitNotice: false });
                try
                {
                    assert.equal(await app.run({ timeoutMs: 60_000 }), 7, `${cores} executors`);
                }
                finally
                {
                    await app.dispose();
                }
            }
        });
    }
}
