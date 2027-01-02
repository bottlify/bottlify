/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of an executor opened while a program runs, in the memory and with the settings a
 * program has: it takes the code the program ran lately before a thread is put on it (`warm`),
 * keeps it as the thread comes, and interprets no more there than the process's own does.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
const FUNCTIONS = 1500;
const STRIDE = 16;
const BODIES = 0x200;
const THREAD = 0x100;

/** Two threads that call `FUNCTIONS` functions by a table, over and over, till the process ends. */
const program = buildExe({
    imports: { 'KERNEL32.dll': ['CreateThread', 'ExitProcess'] },
    data: { table: new Array(FUNCTIONS * 4).fill(0) },
    codeSize: BODIES + FUNCTIONS * STRIDE,
    code: ({ iat, at, code })=>{
        // xor ecx, ecx; mov eax, first; L: mov [table + ecx*4], eax; add eax, STRIDE; inc ecx;
        // cmp ecx, FUNCTIONS; jb L; CreateThread(THREAD); jmp THREAD
        const fill = [0x31, 0xc9, 0xb8, ...u32(code(BODIES)), 0x89, 0x04, 0x8d, ...u32(at('table')),
            0x83, 0xc0, STRIDE, 0x41, 0x81, 0xf9, ...u32(FUNCTIONS), 0x72, 0xed];
        const start = [...fill, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x68, ...u32(code(THREAD)), 0x6a, 0,
            0x6a, 0, 0xff, 0x15, ...u32(iat('CreateThread'))];
        const main = [...start, 0xe9, ...u32(THREAD - start.length - 5)];
        // A: xor esi, esi; B: call [table + esi*4]; inc esi; cmp esi, FUNCTIONS; jb B; jmp A
        const thread = [0x31, 0xf6, 0xff, 0x14, 0xb5, ...u32(at('table')), 0x46,
            0x81, 0xfe, ...u32(FUNCTIONS), 0x72, 0xf0, 0xeb, 0xec];
        const pad = (/** @type {number[]} */ bytes, /** @type {number} */ to)=>
            [...bytes, ...new Array(to - bytes.length).fill(0xcc)];
        // mov ecx, 20; L: add eax, ecx; dec ecx; jnz L; ret
        const one = pad([0xb9, ...u32(20), 0x01, 0xc8, 0x49, 0x75, 0xfb, 0xc3], STRIDE);
        return [...pad(pad(main, THREAD).concat(thread), BODIES),
            ...Array.from({ length: FUNCTIONS }, ()=>one).flat()];
    },
});

test('an executor opened while a program runs keeps the code it took as a thread is put on it',
    { timeout: 120_000 }, async t=>{
        const app = await createApp({ executable: program,
            cpu: { cores: 2, eager: false, takeCode: true,
            // Late enough for both threads to have run all of it, translated, more than once.
                executorNeed: { openAfter: 3, atOnceShare: 2 } } });
        t.after(()=>app.dispose());
        app.run({ timeoutMs: 100_000 }).catch(()=>{});
        /** @type {any} */
        let cpu = null;
        const until = Date.now() + 60_000;
        const ran = ()=>cpu?.executors?.find((/** @type {any} */ one)=>one.index === 1)
            ?.instructions ?? 0;
        while (Date.now() < until && ran() < 100_000_000)
        {
            await new Promise(resolve=>setTimeout(resolve, 100));
            const tables = /** @type {any[]} */ (await app.diagnostics());
            cpu = tables.find(table=>table.name === 'cpu').metrics;
        }
        const [opening] = cpu.executorsOpened;
        assert.ok(opening?.taken >= FUNCTIONS * 0.9, JSON.stringify(opening));
        const { instructions, interpreted } = cpu.executors.find((/** @type {any} */ remote)=>remote.index === 1);
        t.diagnostic(`${interpreted} of ${instructions} interpreted; ${JSON.stringify(opening)}`);
        // It takes it as the first one made it, by the state of the processor code is made by.
        assert.ok(opening.made < 100_000, `${opening.made} bytes of code made again`);
        assert.ok(interpreted < 1_000_000, `${interpreted} interpreted of ${instructions}`);
    });
