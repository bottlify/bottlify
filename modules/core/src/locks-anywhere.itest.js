/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two threads of a program over what they lock at any address it may lie at, on one executor and
 * on two: a quadword and the interlocked lists at 4 past 8 (`slist.c`), a critical section and a
 * slim lock whose word crosses two quadwords (`packed.c`). Nothing is lost.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

/** Each program, how many checks it makes, and the executors it runs on. */
const CASES = /** @type {[string, number, number][]} */ ([['slist', 8, 1], ['slist', 8, 2],
    ['packed', 2, 1], ['packed', 2, 2], ['packed64', 2, 1], ['packed64', 2, 2]]);

for (const [name, checks, cores] of CASES)
{
    test(`two threads lock at any address: ${name}, executors ${cores}`,
        { timeout: 60_000 }, async t=>{
            const app = await createApp({ windows: 'auto', cpu: { cores }, exitNotice: false,
                executable: new Uint8Array(await readFile(
                    new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
            t.after(()=>app.dispose());
            let said = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                said += text;
            });
            assert.equal(await app.run({ timeoutMs: 40_000 }), 0, said);
            assert.equal(said.match(/ok {3}/g)?.length, checks, said);
        });
}
