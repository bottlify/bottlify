/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * RpcRaiseException after a wait: a send that fails once its answer is known
 * raises on the thread that made it, from where it was made, at either width.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from '../../../app.js';

for (const name of ['rpcraise', 'rpcraise64'])
{
    test(`a send nobody answers is an exception its caller takes, twenty times over (${name})`,
        { timeout: 60000 }, async t=>{
            const executable = new Uint8Array(await readFile(
                new URL(`../../../../test/fixtures/${name}.exe`, import.meta.url)));
            const app = await createApp({ executable });
            t.after(()=>app.dispose());
            /** @type {string[]} */
            const output = [];
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                output.push(text));
            assert.equal(await app.run({ timeoutMs: 30000 }), 0, output.join(''));
            assert.equal(output.join('').match(/ok {3}/g)?.length, 2, output.join(''));
        });
}
