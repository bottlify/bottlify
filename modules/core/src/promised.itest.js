/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/**
 * A small bottle with no disk: what a program is told it can commit is what it is then given, and
 * all it was given is there (`promised.c`), whatever the run takes for itself meanwhile - executors
 * and a process's own worker before, a place asked for after. What does not fit is refused to who
 * asks late, a thread's stack among them, and ends nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

const MIB = 1 << 20;

for (const name of ['promised', 'promised64'])
{
    for (const { ram, cores, concurrency } of /** @type {{ ram: number, cores: number,
        concurrency: 1 | 2 }[]} */ ([{ ram: 128, cores: 1, concurrency: 1 },
            { ram: 256, cores: 4, concurrency: 1 }, { ram: 128, cores: 2, concurrency: 2 }]))
    {
        test(`a program is told the memory it can have, and has it: ${name}, ${ram} MiB, executors`
            + ` ${cores}, concurrency ${concurrency}`, { timeout: 60_000 }, async t=>{
            /** @type {any} */
            let run;
            const app = await createApp({ cpu: { cores }, concurrency, exitNotice: false,
                memorySize: ram * MIB, machineMemory: 2 * ram * MIB,
                onRunMemory: (/** @type {any} */ memory)=>{
                    run = memory;
                },
                executable: new Uint8Array(await readFile(
                    new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
            t.after(()=>app.dispose());
            let said = '';
            let late = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                said += text;
                if (late === '' && said.includes('given '))
                {
                    try
                    {
                        run.place(16 * MIB);
                        late = 'taken';
                    }
                    catch {
                        late = 'refused';
                    }
                }
            });
            const code = await app.run({ timeoutMs: 40_000 });
            assert.equal(code, 0, said);
            assert.equal(said.match(/ok {3}/g)?.length, 3, said);
            const given = Number(/given (\d+)/.exec(said)?.[1]);
            assert.ok(given > ram / 8 && given < ram, `${given} MiB, not all the run has`);
            assert.equal(late, 'refused', 'nor is it taken back');
        });
    }
}
