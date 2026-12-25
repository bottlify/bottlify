/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * C99's rounding and the floating-point environment called by a running program: a 64-bit integer
 * answered in the registers its caller reads, and the rounding a program sets reaching the
 * functions that round by it, in Visual C++ 2013's runtime and the universal one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { widthProgram } from '../../../tools/fixtures/width-program.mjs';

const LARGE = -(2 ** 40) - 0.5;
const [DOWN, UP] = [0x100, 0x200];

/** @param {number} value */
const bytesOf = value=>[...new Uint8Array(Float64Array.of(value).buffer)];

for (const library of ['MSVCR120.dll', 'ucrtbase.dll'])
{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        test(`a program rounds to 64 bits as it set, ${library}, ${bits}-bit`, { timeout: 60_000 },
            async t=>{
                const program = widthProgram(bits, {
                    imports: { [library]: ['fesetround', 'llrint'],
                        'KERNEL32.dll': ['ExitProcess'] },
                    data: { given: bytesOf(LARGE), answer: 8 },
                }, w=>{
                    /** The double given, called with where the convention has it. */
                    const passed = (/** @type {string} */ name)=>{
                        w.address('given');
                        if (bits === 64)
                        {
                            w.put(0xf3, 0x0f, 0x7e, 0x00);              // movq xmm0, [rax]
                            w.call(name);
                            w.keep('answer');
                            return;
                        }
                        w.put(0xff, 0x70, 4, 0xff, 0x30);               // push [eax+4]; push [eax]
                        w.call(name);
                        w.put(0x83, 0xc4, 8);                           // add esp, 8
                        w.keep('answer');
                        w.put(0x89, 0xd0);                              // mov eax, edx
                        w.keep('answer', 4);
                    };
                    for (const round of [DOWN, UP])
                    {
                        w.call('fesetround', [round]);
                        passed('llrint');
                        w.foldWord('answer', 0);
                        w.foldWord('answer', 4);
                    }
                    w.exit();
                });
                const app = await createApp({ executable: program, windows: 'win10' });
                t.after(()=>app.dispose());
                const seen = [Math.floor(LARGE), Math.ceil(LARGE)].flatMap(value=>
                    [Number(BigInt.asUintN(32, BigInt(value))),
                        Number(BigInt.asUintN(32, BigInt(value) >> 32n))]);
                assert.equal((await app.run({ timeoutMs: 50_000 })) >>> 0, seen.reduce(
                    (fold, value)=>(Math.imul(fold, 31) + value) >>> 0, 0));
            });
    }
}
