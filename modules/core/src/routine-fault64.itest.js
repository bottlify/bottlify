/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A fault inside one of our routines, guest code or host call, taken by the
 * `__except` of the 64-bit program that called it (`test/fixtures/src/routine-fault64.c`):
 * the handler is entered with the exception's code, and finds the stack and
 * every register a callee keeps as its frame had them. Of the guest code, the
 * exports that say they are leaves; no other can be unwound yet
 * (`roadmap/decisions.md`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

const FIXTURE = new URL('../test/fixtures/routine-fault64.exe', import.meta.url);
const ROUTINES = 14;

for (const cores of [1, 2])
{
    test(`a 64-bit program's __except takes a fault inside our routines, its registers whole, on`
        + ` ${cores} executor${cores > 1 ? 's' : ''}`, { timeout: 60_000 }, async t=>{
        const app = await createApp({ executable: new Uint8Array(await readFile(FIXTURE)),
            cpu: { cores } });
        t.after(()=>app.dispose());
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 50_000 });
        const text = output.join('');
        assert.doesNotMatch(text, /FAIL/, text);
        assert.equal(text.match(/^ok /gm)?.length, ROUTINES, text);
        assert.equal(code, 0);
    });
}
