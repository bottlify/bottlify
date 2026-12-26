/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that runs hot code of its own from its stack goes on translated: that code is formed by
 * a translator, and so is what runs after it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const TURNS = 100_000_000;
/** @param {number} value */
const u32 = value=>[0, 8, 16, 24].map(at=>value >>> at & 0xff);
/** L: add eax, ecx; dec ecx; jnz L; ret */
const ON_STACK = [0x01, 0xc8, 0x49, 0x75, 0xfb, 0xc3, 0x90, 0x90];

for (const emitRust of /** @type {const} */ ([false, 'alone']))
{
    test(`hot code on the stack, and what runs hot after it, is translated (emitRust ${emitRust})`,
        { timeout: 120_000 }, async t=>{
            const executable = buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] },
                codeSize: 0x100, code: ({ iat })=>[
                    // xor eax, eax; the loop pushed; mov ebx, esp; mov ecx, TURNS; call ebx
                    0x31, 0xc0, 0x68, ...ON_STACK.slice(4), 0x68, ...ON_STACK.slice(0, 4),
                    0x89, 0xe3, 0xb9, ...u32(TURNS), 0xff, 0xd3,
                    // add esp, 8; mov ecx, TURNS; L: xor eax, ecx; rol eax, 3; dec ecx; jnz L
                    0x83, 0xc4, 0x08, 0xb9, ...u32(TURNS), 0x31, 0xc8, 0xc1, 0xc0, 0x03, 0x49,
                    0x75, 0xf8,
                    // ExitProcess(eax & 0x7f)
                    0x83, 0xe0, 0x7f, 0x50, 0xff, 0x15, ...u32(iat('ExitProcess'))] });
            const app = await createApp({ executable, cpu: { cores: 1 },
                cork: { config: { emitRust, worker: true } } });
            t.after(()=>app.dispose());
            /** @type {string[]} */
            const lost = [];
            app.on('loss', (/** @type {{ detail: string }} */ { detail })=>lost.push(detail));
            await app.run({ timeoutMs: 100_000 });
            const { cork } = (await app.diagnostics()).find(
                (/** @type {{ name: string }} */ layer)=>layer.name === 'cpu').metrics;
            assert.deepEqual(lost, []);
            assert.equal(cork.publishing, 0);
            assert.ok(cork.translatedShare > 0.7, `${cork.translatedShare} translated`);
            assert.equal(cork.stackCode, 1, 'stores to the stack are tested from then on');
        });
}
