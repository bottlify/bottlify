#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bottle past 4 GiB runs in a real browser as one below it does: the built package made to run a
 * 32-bit and a 64-bit program in each, to its end, by translated code. The run's memory is then a
 * memory64, which every thread of it takes by a message - the journal's, the graphics', a
 * translator's - and one that took it for a memory32 stopped the run before it began. Node's
 * tests start no such threads.
 *
 *     node tools/gates/large-bottle-gate.mjs [--browser chrome | webkit]
 *
 * From the engine's build (`npm run build`). Exits 1 where a program did not run so, 3 where the
 * browser is not here.
 */

import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { REPO_ROOT, isMain, option } from '../lib/common.mjs';
import { serveStatic } from '../lib/server.mjs';
import { openPage, wordsOf } from '../run/webkit.mjs';

const PROGRAMS = ['textforms', 'textforms64'];
/** The bottles, in GiB: the first says that the programs run here at all. */
const BOTTLES = [1, 6];

/** @typedef {{ program: string, gib: number, code?: number, regions?: number, refused?: string[],
 *     error?: string }} Ran */

/** The page: each program in each bottle, one after another.
 * @param {string[]} programs @param {number[]} bottles */
async function runAll(programs, bottles){
    const tell = (/** @type {object} */ word)=>fetch('/said',
        { method: 'POST', body: `${JSON.stringify(word)}\n` });
    // By a variable: the page's own, and nothing a check of this file's imports can follow.
    const entry = '/dist/core.js';
    const { createApp } = await import(entry);
    for (const gib of bottles)
    {
        for (const program of programs)
        {
            let app;
            try
            {
                const bytes = await (await fetch(`/sandbox/${program}.exe`)).arrayBuffer();
                app = await createApp({ executable: new Uint8Array(bytes), windows: 'win7',
                    memorySize: gib * 2 ** 30, cpu: { cores: 1 },
                    cork: { config: { hotThreshold: 2 } } });
                const code = await app.run({ timeoutMs: 60_000 });
                const { metrics } = (await app.diagnostics()).find(
                    (/** @type {{ name: string }} */ layer)=>layer.name === 'cpu');
                await tell({ program, gib, code, regions: metrics.cork.regions,
                    refused: Object.keys(metrics.cork.refused) });
            }
            catch (e){
                await tell({ program, gib, error: String(e) });
            }
            await app?.dispose();
        }
    }
    await tell({ done: true });
}

/** What is wrong with a run, or null. @param {Ran} ran */
export const wrongWith = ({ code, regions = 0, refused = [], error })=>error
    ?? (code !== 0 ? `ended with ${code}` : regions === 0 ? 'ran with nothing translated'
        : refused.length > 0 ? `refused: ${refused.join('; ')}` : null);

/** @param {'chrome' | 'webkit'} browser @returns {Promise<Ran[]>} */
async function ranIn(browser){
    const home = mkdtempSync(join(tmpdir(), 'large-bottle-'));
    const said = join(home, 'said');
    PROGRAMS.forEach(name=>copyFileSync(join(REPO_ROOT, 'modules/core/test/fixtures',
        `${name}.exe`), join(home, `${name}.exe`)));
    writeFileSync(join(home, 'index.html'), `<!doctype html><script type="module">(${runAll})(${
        JSON.stringify(PROGRAMS)}, ${JSON.stringify(BOTTLES)})</script>`);
    const server = await serveStatic({ sandboxDir: home, coi: true,
        srcDir: join(REPO_ROOT, 'modules/core/src'),
        extra: [{ prefix: '/dist/', root: join(REPO_ROOT, 'modules/core/dist') }],
        receive: [{ path: '/said', file: said, pieces: true }] });
    const page = await openPage(`http://127.0.0.1:${server.port}/sandbox/index.html`, home, false,
        browser);
    try
    {
        for (let left = 1200; left > 0; left--)
        {
            const words = existsSync(said) ? wordsOf(said) : [];
            if (words.some(one=>one.done))
            {
                return words.filter(one=>one.program);
            }
            await sleep(250);
        }
        throw new Error(`the page did not end: ${page.log.slice(-3).join(' | ')}`);
    }
    finally
    {
        await page.close();
        await server.close();
        rmSync(home, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const browser = /** @type {'chrome' | 'webkit'} */ (
        option(process.argv, '--browser', 'chrome'));
    const runs = await ranIn(browser).catch(e=>{
        console.error(`not measured: ${e.message}`);
        process.exit(3);
    });
    const wrong = runs.map(wrongWith);
    for (const [k, { program, gib, regions }] of runs.entries())
    {
        console.log(`${wrong[k] === null ? 'ok ' : 'NO '} ${program}, ${gib} GiB: ${
            wrong[k] ?? `to its end, ${regions} regions`}`);
    }
    const asked = PROGRAMS.length * BOTTLES.length;
    process.exit(runs.length === asked && wrong.every(one=>one === null) ? 0 : 1);
}
