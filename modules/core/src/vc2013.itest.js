/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program built with Visual C++ 2013 with no copy of that runtime in the
 * bottle, at both widths (`test/fixtures/src/vc2013.cpp` says which
 * properties): MSVCR120 and MSVCP120 are the engine's, and what the C++
 * library throws is caught by the program's own tables.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

for (const [name, checks] of /** @type {[string, number][]} */ ([['vc2013', 18], ['vc2013_64', 19]]))
{
    test(`${name}: a program of Visual C++ 2013's runs on the engine's runtime`,
        { timeout: 120000 }, async t=>{
            const app = await createApp({ executable: new Uint8Array(await readFile(
                new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
            t.after(()=>app.dispose());
            /** @type {string[]} */
            const output = [];
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                output.push(text));
            const code = await app.run({ timeoutMs: 100000 });
            const lines = output.join('').split('\r\n').filter(Boolean);
            assert.deepEqual(lines.filter(line=>!line.startsWith('ok   ')), []);
            assert.equal(lines.length, checks, 'every one was reached');
            assert.equal(code, 0);
        });
}
