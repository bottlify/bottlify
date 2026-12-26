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
import { threadsProgram } from '../../../tools/fixtures/threads-program.mjs';

/** @param {Uint8Array} executable @param {true | 'alone'} emitRust */
const appOf = (executable, emitRust)=>createApp({ executable, windows: 'winxp',
    imagePath: 'C:\\program.exe', cpu: { cores: 1 },
    cork: { config: { emitRust, hotThreshold: 2, worker: true } } });

/** What the emitters of an app's translators have told, nothing where none has answered yet.
 * @param {any} app */
const toldBy = async app=>(await app.diagnostics()).find((/** @type {{ name: string }} */ layer)=>
    layer.name === 'cpu').metrics.cork.emitters;

/** @param {any} emitters */
const leftForming = emitters=>Object.keys(emitters?.why ?? {})
    .filter(why=>why.startsWith('forming'));

for (const emitRust of /** @type {const} */ ([true, 'alone']))
{
    test(`the Rust forms what a program's translators are asked for (${emitRust})`,
        { timeout: 120_000 }, async t=>{
            // It runs till it is stopped, however long its translators take to load.
            const app = await appOf(threadsProgram({ rounds: 0x7fffffff, threads: 3,
                turns: 16 * 4096 }), emitRust);
            t.after(()=>app.dispose());
            app.run({ maxTurns: Infinity }).catch(()=>{});
            let emitters;
            while (!(emitters?.formed.regions > 0))
            {
                await new Promise(resolve=>setTimeout(resolve, 20));
                emitters = await toldBy(app);
                assert.deepEqual(leftForming(emitters), [], 'left to the JavaScript');
            }
            t.diagnostic(JSON.stringify(emitters));
        });
    for (const [name, checks] of /** @type {const} */ ([['cxxeh', 1], ['textforms', 1],
        ['vcthreads', 23], ['cxxeh64', 1], ['textforms64', 1], ['vcthreads64', 23]]))
    {
        test(`${name}: does what it does with what the Rust forms (${emitRust})`,
            { timeout: 120_000 }, async t=>{
                const app = await appOf(new Uint8Array(await readFile(
                    new URL(`../test/fixtures/${name}.exe`, import.meta.url))), emitRust);
                t.after(()=>app.dispose());
                /** @type {string[]} */
                const output = [];
                app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                    output.push(text));
                assert.equal(await app.run({ timeoutMs: 100_000 }), 0, output.join(''));
                assert.ok(output.join('').split('\r\n').filter(Boolean).length >= checks);
                assert.deepEqual(leftForming(await toldBy(app)), [], 'left to the JavaScript');
            });
    }
}

for (const name of ['vcthreads', 'vcthreads64'])
{
    test(`by the Rust alone three executors run ${name} with no store between them`,
        { timeout: 120_000 }, async t=>{
            const app = await createApp({ executable: new Uint8Array(await readFile(
                new URL(`../test/fixtures/${name}.exe`, import.meta.url))), windows: 'winxp',
            cpu: { cores: 3 },
            cork: { config: { emitRust: 'alone', hotThreshold: 2, worker: true } } });
            t.after(()=>app.dispose());
            /** @type {string[]} */
            const output = [];
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                output.push(text));
            assert.equal(await app.run({ timeoutMs: 100_000 }), 0, output.join(''));
            const { metrics } = (await app.diagnostics()).find(
                (/** @type {{ name: string }} */ layer)=>layer.name === 'cpu');
            assert.ok(metrics.cork.emitters.taken.regions > 0, 'none was emitted by the Rust');
            assert.deepEqual([metrics.cork.cacheHits, metrics.cork.cacheMisses], [0, 0],
                'a store was asked');
        });
}
