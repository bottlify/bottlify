/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A waiting thread's context read and put back on either side of the APC that ends its wait
 * (`resent.c`), at both widths, on one executor and on two. The record read after the APC says
 * where the thread now stands, not where the record put back before it did.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

for (const name of ['resent', 'resent64'])
{
    for (const cores of [1, 2])
    {
        test(`a context put back before an APC and again after it keeps the stack (${name},`
            + ` executors ${cores})`, async t=>{
            const app = await createApp({ cpu: { cores }, exitNotice: false,
                executable: new Uint8Array(await readFile(
                    new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
            t.after(()=>app.dispose());
            let said = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                said += text;
            });
            const code = await app.run({ timeoutMs: 20_000 });
            assert.equal(code, 0, said);
            assert.equal(said.match(/ok {3}/g)?.length, 5, said);
        });
    }
}
