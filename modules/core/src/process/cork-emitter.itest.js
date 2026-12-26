/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The settings of cork's held against the Rust: each that is no host's, with a value not its
 * default's, is one the Rust forms and emits by, or one a run that names it has the emitter in
 * JavaScript for. One the Rust left to nobody would be interpreted, and said by nothing but time.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../app.js';
import { threadsProgram } from '../../../../tools/fixtures/threads-program.mjs';
import { SETTINGS } from '../../../cork/src/runtime/settings.js';
import { emitByRustHere, withEmitter } from './cork-emitter.js';

/** What decides who emits, or whether anyone does; what takes an address or a routine; and what
 * no run is made with. */
const NOT_ASKED = new Set(['emitRust', 'worker', 'workerUrl', 'translators', 'translate',
    'translateFirst', 'watchWrites', 'helpersAlso', 'callReturn']);
/** Those that are neither on nor off. @type {Record<string, any>} */
const VALUES = { leaveOut: ['x87'], formDepth: 2, coldReach: 1, leafBytes: 64,
    maxRegionBlocks: 256, interpretRange: [0x401000, 0x402000] };

test('a setting the Rust does not answer to is one that brings the emitter in JavaScript',
    { timeout: 170_000 }, async()=>{
        const program = threadsProgram({ rounds: 0x7fffffff, threads: 2, turns: 1 << 16 });
        let tried = 0;
        for (const [name, { kind, value }] of Object.entries(SETTINGS))
        {
            const other = name in VALUES ? VALUES[name]
                : typeof value === 'boolean' ? !value : undefined;
            if (kind === 'host' || NOT_ASKED.has(name) || other === undefined)
            {
                continue;
            }
            tried++;
            const config = { worker: true, hotThreshold: 2, [name]: other };
            const byRust = withEmitter({ config }).config?.emitRust === 'alone';
            const app = await createApp({ executable: program.slice(), windows: 'winxp',
                imagePath: 'C:\\program.exe', cpu: { cores: 1 },
                cork: { config: { ...config, emitRust: 'alone' } } }).catch(e=>{
                // Told as the run is made, rather than a run with nothing translated.
                assert.match(String(e), new RegExp(`${name}: .*emitRust: 'alone'`));
                assert.equal(byRust, false, `${name} is refused`);
                return null;
            });
            if (app === null)
            {
                continue;
            }
            try
            {
                app.run({ maxTurns: Infinity }).catch(()=>{});
                let cork;
                /** @param {any} told */
                const answered = told=>told?.emitters?.taken.regions > 0
                    || Object.keys(told?.emitters?.why ?? {}).length > 0
                    || Object.keys(told?.refused ?? {}).length > 0;
                const until = performance.now() + 20_000;
                while (!answered(cork))
                {
                    assert.ok(performance.now() < until, `${name}: nothing is said in 20 s`);
                    await new Promise(resolve=>setTimeout(resolve, 10));
                    cork = (await app.diagnostics()).find((/** @type {{ name: string }} */ layer)=>
                        layer.name === 'cpu').metrics.cork;
                }
                assert.equal(cork.emitters.taken.regions > 0, byRust, `${name}: ${
                    JSON.stringify(other)}: ${JSON.stringify([cork.emitters, cork.refused])}`);
            }
            finally
            {
                await app.dispose();
            }
        }
        assert.ok(tried > 30, `${tried} settings tried`);
    });

test('the emitter chosen stays chosen where a starter hands the settings back with its own',
    { timeout: 60_000 }, async()=>{
        emitByRustHere();
        let app;
        try
        {
            app = await createApp({ executable: threadsProgram({ rounds: 0x7fffffff, threads: 2,
                turns: 1 << 16 }), windows: 'winxp', imagePath: 'C:\\program.exe',
            cpu: { cores: 1 }, onRunMemory: ()=>({ cork: { config: { hotThreshold: 2 } } }) });
            app.run({ maxTurns: Infinity }).catch(()=>{});
            const until = performance.now() + 20_000;
            let taken = 0;
            while (taken === 0)
            {
                assert.ok(performance.now() < until, 'the Rust emits in 20 s');
                await new Promise(resolve=>setTimeout(resolve, 10));
                taken = (await app.diagnostics()).find((/** @type {any} */ layer)=>
                    layer.name === 'cpu').metrics.cork.emitters?.taken.regions ?? 0;
            }
        }
        finally
        {
            emitByRustHere(false);
            await app?.dispose();
        }
    });
