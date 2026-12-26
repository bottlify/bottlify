/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread ended by another at any moment of a call it makes (`test/fixtures/src/ended.c`), the
 * two on executors of their own. The end is another executor's call, answered as the ended
 * thread's own begins: that one is made by nobody then, and nothing of it is done.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

for (const name of ['ended', 'ended64'])
{
    for (const cores of [1, 2, 3])
    {
        test(`${name}: threads are ended in the middle of their calls, on ${cores} executor(s)`,
            { timeout: 120_000 }, async t=>{
                const app = await createApp({ cpu: { cores }, exitNotice: false,
                    executable: new Uint8Array(await readFile(new URL(
                        `../test/fixtures/${name}.exe`, import.meta.url))) });
                t.after(()=>app.dispose());
                let said = '';
                app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                    said += text;
                });
                const code = await app.run({ timeoutMs: 100_000 });
                assert.deepEqual([code, said.trim()],
                    [0, 'ok   each thread is ended, with the code it was given']);
            });
    }
}
