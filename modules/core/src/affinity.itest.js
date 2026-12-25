/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The process's processors, a thread's and what is refused outside them, whichever of kernel32
 * and ntdll asks (`affinity.c`), on a machine of two processors.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

for (const name of ['affinity', 'affinity64'])
{
    test(`one mask is the process's and its threads', read and set by every call: ${name}`,
        { timeout: 60_000 }, async t=>{
            const app = await createApp({ windows: 'auto', cpu: { cores: 2 }, exitNotice: false,
                executable: new Uint8Array(await readFile(
                    new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
            t.after(()=>app.dispose());
            let said = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                said += text;
            });
            assert.equal(await app.run({ timeoutMs: 40_000 }), 0, said);
            assert.equal(said.match(/ok {3}/g)?.length, 20, said);
        });
}
