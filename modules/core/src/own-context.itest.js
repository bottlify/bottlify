/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread's own context at both widths, on one executor and on two (`context.c`): the debug,
 * integer, control and floating-point groups set alone by SetThreadContext and
 * NtSetContextThread, NtContinue, and what GetThreadContext reads after. Wine 9.0 passes every
 * line but the segments', which its later test asks for as here.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

/** The lines a width has: the SSE's and the segments' are the 64-bit program's alone. */
const LINES = { context: 52, context64: 68 };

for (const [name, lines] of Object.entries(LINES))
{
    for (const cores of [1, 2])
    {
        test(`a thread sets its own context and goes on from it (${name}, executors ${cores})`,
            { timeout: 120_000 }, async()=>{
                const app = await createApp({ cpu: { cores }, exitNotice: false,
                    executable: new Uint8Array(await readFile(
                        new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
                /** @type {string[]} */
                const said = [];
                app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                    said.push(text));
                try
                {
                    assert.equal(await app.run({ timeoutMs: 60_000 }), 0, said.join(''));
                    assert.equal(said.join('').match(/ok {3}/g)?.length, lines, said.join(''));
                }
                finally
                {
                    await app.dispose();
                }
            });
    }
}
