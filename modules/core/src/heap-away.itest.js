/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs whose whole heap lies past the last address the bottle has a place of its own for
 * (`heapBase: 'away'`), in one run: every access that translated code makes to it has to look at
 * its address and leave, and one made unlooked at reaches past the memory and traps.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

const MIB = 2 ** 20;

for (const name of ['hello', 'crtdata', 'qsort', 'threads', 'cxxeh', 'seh', 'fibers', 'vc2013',
    'triangle', 'ddraw'])
{
    test(`${name}.exe ends the same with its heap past the last home`, async()=>{
        const executable = new Uint8Array(await readFile(
            new URL(`../test/fixtures/${name}.exe`, import.meta.url)));
        /** @param {object} options */
        const run = async options=>{
            /** @type {string[]} */
            const said = [];
            const app = await createApp({ executable, commandLine: `"C:\\${name}.exe"`,
                memorySize: 512 * MIB, cpu: { cores: 1 }, ...options });
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                said.push(text));
            try
            {
                const code = await app.run({ timeoutMs: 60_000 });
                const tables = app.diagnostics();
                const of = (/** @type {string} */ layer)=>
                    tables.find((/** @type {any} */ one)=>one.name === layer)?.metrics;
                return { ended: { code, said: said.join('') }, heapBase: of('app').heapBase,
                    oneRun: of('cpu').cork.oneRun };
            }
            finally
            {
                await app.dispose();
            }
        };
        const away = await run({ heapBase: 'away' });
        // By the table with the heap at the same place: a program may say its pointers.
        const table = await run({ heapBase: away.heapBase,
            cork: { config: { flatSpace: false } } });
        assert.deepEqual(away.ended, table.ended);
        assert.deepEqual([away.oneRun, away.heapBase], [true, 384 * MIB]);
    });
}
