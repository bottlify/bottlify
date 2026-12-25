/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A 64-bit thread's exceptions beside a thread that computes: a longjmp puts the mark's control
 * word back on the thread that jumped, and the last-chance filter runs on the one that faulted,
 * each after a handler that waited. On two executors both went to the engine's own thread, and the
 * filter's frame onto another's stack. Wine 9.0 passes every line.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

for (const cores of [1, 2])
{
    test(`what follows an exception's handlers is its thread's (executors ${cores})`,
        { timeout: 120_000 }, async()=>{
            const app = await createApp({ cpu: { cores }, exitNotice: false,
                executable: new Uint8Array(await readFile(
                    new URL('../test/fixtures/beside64.exe', import.meta.url))) });
            /** @type {string[]} */
            const lines = [];
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                lines.push(text));
            try
            {
                assert.equal(await app.run({ timeoutMs: 60_000 }), 0, lines.join(''));
                assert.equal(lines.join('').match(/ok {3}/g)?.length, 6, lines.join(''));
            }
            finally
            {
                await app.dispose();
            }
        });
}
