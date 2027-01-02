/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process that ends while its threads wait on objects its parent holds (`leavers.c`): once the
 * parent is told of the end, what it gives such an object is there for the living, and none of it
 * goes to a thread that is gone - on the parent's thread and in a worker of the child's own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

for (const name of ['leavers', 'leavers64'])
{
    for (const [way, how] of [['0', 'ends itself'], ['1', 'is ended by its parent']])
    {
        for (const concurrency of /** @type {const} */ ([1, 2]))
        {
            test(`${name}: a child that ${how} takes nothing with it, concurrency ${concurrency}`,
                { timeout: 90_000 }, async()=>{
                    const executable = new Uint8Array(await readFile(
                        new URL(`../test/fixtures/${name}.exe`, import.meta.url)));
                    const app = await createApp({ executable, imagePath: 'C:\\leavers.exe',
                        commandLine: `leavers.exe ${way}`, exitNotice: false, concurrency,
                        storage: { load: async()=>({ files: [
                            { path: 'C:\\leavers.exe', bytes: executable }] }) } });
                    try
                    {
                        assert.equal(await app.run({ timeoutMs: 60_000 }) >>> 0, 0,
                            'a bit for each object whose release a dead thread took');
                    }
                    finally
                    {
                        await app.dispose();
                    }
                });
        }
    }
}
