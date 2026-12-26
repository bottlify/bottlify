/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs as an application runs them, their code formed and emitted by the Rust on translators
 * (`emitRust`): with all that the process gives its translator, the C runtime's functions the
 * engine has routines of among it. The Rust forms every region, and says why where it does not.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

// Programs that run on when the engine is warm: a shorter one ends before a translator begins.
for (const [name, checks] of /** @type {const} */ ([['devices', 1], ['vcthreads', 23]]))
{
    for (const emitRust of /** @type {const} */ ([true, 'alone']))
    {
        test(`${name}: the Rust forms all its translators are asked for (${emitRust})`,
            { timeout: 120_000 }, async t=>{
                const app = await createApp({ executable: new Uint8Array(await readFile(
                    new URL(`../test/fixtures/${name}.exe`, import.meta.url))), windows: 'winxp',
                cpu: { cores: 1 }, cork: { config: { emitRust, hotThreshold: 2, worker: true } } });
                t.after(()=>app.dispose());
                /** @type {string[]} */
                const output = [];
                app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                    output.push(text));
                assert.equal(await app.run({ timeoutMs: 100_000 }), 0, output.join(''));
                assert.ok(output.join('').split('\r\n').filter(Boolean).length >= checks);
                const { metrics } = (await app.diagnostics()).find(
                    (/** @type {{ name: string }} */ layer)=>layer.name === 'cpu');
                const { emitters } = metrics.cork;
                t.diagnostic(String(JSON.stringify(emitters)));
                assert.ok(emitters?.formed.regions > 0, 'none was formed by the Rust');
                assert.deepEqual(Object.keys(emitters.why).filter(why=>why.startsWith('forming')),
                    [], 'left to the JavaScript');
            });
    }
}
