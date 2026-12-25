/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every C runtime's variadic printers and readers as a compiled program calls them
 * (`test/fixtures/src/variadic.c`): a double's two halves are both taken at 64 bits, and
 * what follows it is not moved.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

for (const [name, bits] of /** @type {const} */ ([['variadic', 32], ['variadic64', 64]]))
{
    test(`a double, and what comes after it, reach every variadic function, ${bits} bits`,
        { timeout: 60000 }, async t=>{
            const app = await createApp({ executable: new Uint8Array(await readFile(
                new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
            t.after(()=>app.dispose());
            let output = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                output += text;
            });
            assert.equal(await app.run({ timeoutMs: 50000 }), 0, output);
            const lines = output.split('\r\n').filter(Boolean);
            assert.deepEqual(lines.filter(line=>!line.includes('ok   ')), []);
            assert.equal(lines.length, 48, 'every one was reached');
        });
}
