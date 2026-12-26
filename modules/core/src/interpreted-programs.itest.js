/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whole programs of both widths on the wasm interpreter alone, nothing of them translated: they
 * say what they say translated, and meet no instruction it has not - there is no other
 * interpreter behind it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

/** @param {string} name @param {Record<string, unknown>} config  cork's */
async function run(name, config){
    const app = await createApp({ executable: new Uint8Array(await readFile(
        new URL(`../test/fixtures/${name}.exe`, import.meta.url))), imagePath: 'C:\\program.exe',
    // The one that reads its arguments wants two.
    commandLine: `C:\\program.exe${name === 'crt64' ? ' one two' : ''}`,
    cpu: { cores: 1 }, cork: { config: { timings: true, ...config } } });
    /** @type {string[]} */
    const said = [];
    /** @type {string[]} */
    const losses = [];
    app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>said.push(text));
    app.on('loss', (/** @type {any} */ { api, detail })=>losses.push(`${api}: ${detail}`));
    try
    {
        const code = await app.run({ timeoutMs: 60_000 });
        const { metrics } = (await app.diagnostics()).find((/** @type {any} */ layer)=>
            layer.name === 'cpu');
        return { code, said: said.join(''), losses, left: metrics.leftInstructions,
            regions: metrics.cork.regions, refused: metrics.cork.refused?.batch ?? 0 };
    }
    finally
    {
        await app.dispose();
    }
}

for (const name of ['textforms', 'textforms64', 'crtdata', 'crt64', 'fpuenv', 'float64', 'seh',
    'seh64', 'fibers', 'fibers64', 'cxxeh', 'cxxeh64', 'vcthreads', 'vcthreads64'])
{
    test(`${name} runs interpreted as it does translated`, { timeout: 120_000 }, async()=>{
        const interpreted = await run(name, { translate: false });
        const translated = await run(name, { worker: true, hotThreshold: 2 });
        assert.deepEqual([interpreted.code, interpreted.said], [translated.code, translated.said]);
        assert.ok(interpreted.said.length > 0, 'it says something');
        assert.deepEqual(interpreted.losses, []);
        assert.deepEqual([interpreted.left, translated.left], [[], []]);
        assert.deepEqual([interpreted.regions, translated.refused], [0, 0], 'no module refused');
    });
}
