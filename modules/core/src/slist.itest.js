/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two threads of a 32-bit program over one quadword at any address its stack may give, on one
 * executor and on two (`slist.c`): its own `lock cmpxchg8b` and the interlocked lists lose nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

for (const cores of [1, 2])
{
    test(`two threads share a quadword and a list at 4 past 8 and at 8: executors ${cores}`,
        { timeout: 60_000 }, async t=>{
            const app = await createApp({ cpu: { cores }, exitNotice: false,
                executable: new Uint8Array(await readFile(
                    new URL('../test/fixtures/slist.exe', import.meta.url))) });
            t.after(()=>app.dispose());
            let said = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                said += text;
            });
            assert.equal(await app.run({ timeoutMs: 40_000 }), 0, said);
            assert.equal(said.match(/ok {3}/g)?.length, 8, said);
        });
}
