/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A NaN through the C runtime's maths in a running program: the process hands the runtime the way
 * to answer by a double's words, on the x87's stack and in XMM0. Chrome's engine keeps the bits by
 * a number too; what fails without the way is Safari's (`tools/run/test-jsc.mjs`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

const LOW = 0x23456780;

/** @param {import('node:test').TestContext} t @param {32 | 64} bits */
async function keepsBits(t, bits){
    const NAMES = ['cosh', 'atan', '_j0'];
    const program = widthProgram(bits, {
        imports: { 'MSVCR120.dll': NAMES, 'KERNEL32.dll': ['ExitProcess'] },
        data: { given: [...u32(LOW), ...u32(0xfff80001)], answer: 8 },
    }, w=>{
        for (const name of NAMES)
        {
            if (bits === 32)
            {
                w.address('given');
                w.put(0xff, 0x70, 4, 0xff, 0x30);              // push [eax+4]; push [eax]
                w.call(name);
                w.put(0x83, 0xc4, 8);                          // add esp, 8
                w.address('answer');
                w.put(0xdd, 0x18);                             // fstp qword [eax]
            }
            else
            {
                w.address('given');
                w.put(0xf3, 0x0f, 0x7e, 0x00);                 // movq xmm0, [rax]
                w.call(name);
                w.address('answer');
                w.put(0x66, 0x0f, 0xd6, 0x00);                 // movq [rax], xmm0
            }
            w.foldWord('answer', 0);
            w.foldWord('answer', 4);
        }
        w.exit();
    });
    const app = await createApp({ executable: program });
    t.after(()=>app.dispose());
    const seen = NAMES.flatMap(()=>[LOW, 0xfff80001]);
    assert.equal((await app.run({ timeoutMs: 50000 })) >>> 0, seen.reduce(
        (fold, value)=>(Math.imul(fold, 31) + value) >>> 0, 0));
}

test('a 32-bit program\'s maths keeps a NaN\'s bits', { timeout: 60000 }, t=>keepsBits(t, 32));
test('a 64-bit program\'s maths keeps a NaN\'s bits', { timeout: 60000 }, t=>keepsBits(t, 64));
