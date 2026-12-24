/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program built with Visual C++ 2013 with no copy of that runtime in the
 * bottle, at both widths (`test/fixtures/src/vc2013.cpp` says which
 * properties): MSVCR120 and MSVCP120 are the engine's, and what the C++
 * library throws is caught by the program's own tables. Its threads run on one
 * executor and on three (`vcthreads.cpp`), and its files are `vcfiles.cpp`'s. 2015's
 * (`vc2015.cpp`), whose MSVCP140 is the engine's too, runs beside them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

/**
 * Each program, how many properties it prints, the executors it runs on, and the Windows:
 * a program without a privilege makes symbolic links on 7, not on XP.
 *
 * @type {[string, number, number[], 'winxp' | 'win7'][]}
 */
const PROGRAMS = [
    ['vc2013', 18, [1], 'winxp'], ['vc2013_64', 19, [1], 'winxp'],
    ['vcthreads', 23, [1, 3], 'winxp'], ['vcthreads64', 23, [1, 3], 'winxp'],
    ['vcfiles', 35, [1], 'win7'], ['vcfiles64', 35, [1], 'win7'],
    ['vc2015', 24, [1, 3], 'win7'], ['vc2015_64', 24, [1, 3], 'win7'],
];

for (const [name, checks, cores, windows] of PROGRAMS.flatMap(([program, count, executors, on])=>
    executors.map(each=>/** @type {const} */ ([program, count, each, on]))))
{
    test(`${name}: a program of Visual C++ runs on the engine's runtime, ${cores} at once`,
        { timeout: 120000 }, async t=>{
            const app = await createApp({ executable: new Uint8Array(await readFile(
                new URL(`../test/fixtures/${name}.exe`, import.meta.url))), cpu: { cores },
            windows });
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
