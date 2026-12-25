/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a 64-bit program gives the thread pool for its callback, an object past 4 GiB or a key
 * that is no address: the callback is handed the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

for (const cores of [1, 2])
{
    test(`the thread pool hands a context back whole (executors ${cores})`,
        { timeout: 120_000 }, async()=>{
            const app = await createApp({ windows: 'auto', cpu: { cores }, exitNotice: false,
                executable: new Uint8Array(await readFile(
                    new URL('../test/fixtures/pool64.exe', import.meta.url))) });
            /** @type {string[]} */
            const lines = [];
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                lines.push(text));
            try
            {
                assert.equal(await app.run({ timeoutMs: 60_000 }), 0, lines.join(''));
                assert.equal(lines.join('').match(/ok {3}/g)?.length, 14, lines.join(''));
            }
            finally
            {
                await app.dispose();
            }
        });
}
