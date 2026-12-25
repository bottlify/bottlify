/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An exception nothing handles on a thread of a program whose others run on (`lastchance.c`):
 * the top-level filter is called on that thread, and the process ends with the exception's code,
 * on one executor and on two.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

const CASES = ['lastchance', 'lastchance64'].flatMap(name=>[['fault', 0xc0000005],
    ['raise', 0xe0001234]].flatMap(([mode, code])=>[1, 2].map(cores=>(
    { name, mode, code, cores }))));

for (const { name, mode, code, cores } of CASES)
{
    test(`the last chance is the faulting thread's: ${name}, ${mode}, executors ${cores}`,
        { timeout: 60_000 }, async t=>{
            const app = await createApp({ cpu: { cores }, exitNotice: false,
                commandLine: `program.exe ${mode}`, executable: new Uint8Array(await readFile(
                    new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
            t.after(()=>app.dispose());
            let said = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                said += text;
            });
            assert.equal((await app.run({ timeoutMs: 30_000 })) >>> 0, code, said);
            assert.equal(said.match(/ok {3}/g)?.length, 2, said);
            assert.doesNotMatch(said, /FAIL/);
        });
}
