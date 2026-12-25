/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A launcher waits for what it starts through the C runtime: the child runs beside it with the
 * arguments and the environment it was given, and the call answers with its exit code.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [P_WAIT, P_NOWAIT, ANSWER] = [0, 1, 0x35];

/** Exits with the first character of the variable `GIVEN`, 0 where there is none. */
const child = (/** @type {32 | 64} */ bits)=>widthProgram(bits, { imports: { 'KERNEL32.dll':
    ['GetEnvironmentVariableA', 'ExitProcess'] }, text: { name: 'GIVEN' }, data: { value: 8 } },
w=>{
    w.call('GetEnvironmentVariableA', [at('name'), at('value'), 8]);
    w.foldWord('value');
    w.exit();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const concurrency of /** @type {const} */ ([1, 2]))
    {
        test(`_P_WAIT and _cwait answer the child's exit code, ${bits}-bit, concurrency ${
            concurrency}`, { timeout: 120_000 }, async t=>{
            const program = widthProgram(bits, { imports: {
                'MSVCRT.dll': ['_spawnl', '_cwait', '_putenv'], 'KERNEL32.dll': ['ExitProcess'] },
            text: { file: 'C:\\App\\child.exe', name: 'child.exe', set: 'GIVEN=5' },
            data: { process: 8, code: 4 } }, w=>{
                w.call('_spawnl', [P_WAIT, at('file'), at('name'), 0]);
                w.fold();
                // What the program set in its own environment is the child's too.
                w.call('_putenv', [at('set')]);
                w.call('_spawnl', [P_NOWAIT, at('file'), at('name'), 0]);
                w.keep('process');
                w.call('_cwait', [at('code'), held('process'), 0]);
                w.foldWord('code');
                w.exit();
            });
            const app = await createApp({ executable: program, imagePath: 'C:\\App\\parent.exe',
                concurrency, exitNotice: false,
                files: [{ path: 'C:\\App\\child.exe', bytes: child(bits) }] });
            t.after(()=>app.dispose());
            assert.equal((await app.run({ timeoutMs: 100_000 })) >>> 0, ANSWER);
        });
    }
}
