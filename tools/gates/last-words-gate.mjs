#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A worker of the engine's that dies says why, with its stack, to the thread that made it: each
 * worker of the build opened in a real browser by its own file and made to throw - its stack run
 * out, an error by name, one after a promise that nobody waited for - and what the page is told
 * read. No program runs: a browser hands on an uncaught error's message alone, and this is the
 * browser's part, which node has not (`system/last-words.js`).
 *
 *     node tools/gates/last-words-gate.mjs [--browser chrome | webkit]
 *
 * From the engine's build (`npm run build`). Exits 1 where a worker's stack did not come, 3 where
 * the browser is not here.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { REPO_ROOT, isMain, option } from '../lib/common.mjs';
import { serveStatic } from '../lib/server.mjs';
import { openPage, wordsOf } from '../run/webkit.mjs';

const DIST = join(REPO_ROOT, 'modules/core/dist');
/** Put after a worker's own text: what it throws, asked by name. The name of a function in it is
 * what a stack that came has. */
const THROWS = `
// Its own handler is not asked: what it makes of such a message is another error.
globalThis.onmessage = null;
addEventListener('message', ({ data })=>{
    const deepInTheWorker = n=>deepInTheWorker(n + 1) + 1;
    const namedInTheWorker = ()=>{ throw new TypeError('thrown on purpose'); };
    const refusedInTheWorker = async()=>{ throw new Error('refused on purpose'); };
    if (data === 'overflow') deepInTheWorker(0);
    if (data === 'named') namedInTheWorker();
    if (data === 'refused')
    {
        refusedInTheWorker();
        setTimeout(namedInTheWorker, 50);
    }
});
`;
/** What the page has to be told of each. @type {Record<string, RegExp[]>} */
const TOLD = {
    overflow: [/in a worker: RangeError: Maximum call stack size exceeded/, /deepInTheWorker/],
    named: [/in a worker: TypeError: thrown on purpose/, /namedInTheWorker/],
    refused: [/TypeError: thrown on purpose/, /namedInTheWorker/,
        /refused before it, unheard: Error: refused on purpose/, /refusedInTheWorker/],
};

/** The page: each worker anew for each throw, and the first error it hands on.
 * @param {string[]} workers @param {string[]} throws */
async function askAll(workers, throws){
    for (const worker of workers)
    {
        for (const kind of throws)
        {
            const message = await new Promise(resolve=>{
                const made = new Worker(`/dist/${worker}`, { type: 'module' });
                made.onerror = event=>{
                    made.terminate();
                    resolve(event.message ?? 'an event with no message');
                };
                made.postMessage(kind);
                setTimeout(()=>resolve('nothing in 10 s'), 10_000);
            });
            await fetch('/said', { method: 'POST',
                body: `${JSON.stringify({ worker, kind, message })}\n` });
        }
    }
    await fetch('/said', { method: 'POST', body: '{"done":true}\n' });
}

/** What each worker said. @param {'chrome' | 'webkit'} browser */
async function lastWords(browser){
    const workers = [...readdirSync(DIST).filter(name=>name.endsWith('.worker.js')),
        'cork/translator.worker.js', 'cork/translator-rust.worker.js'];
    const home = mkdtempSync(join(tmpdir(), 'last-words-'));
    const said = join(home, 'said');
    writeFileSync(join(home, 'index.html'), `<!doctype html><script type="module">(${askAll})(${
        JSON.stringify(workers)}, ${JSON.stringify(Object.keys(TOLD))})</script>`);
    const server = await serveStatic({ sandboxDir: home, coi: true,
        srcDir: join(REPO_ROOT, 'modules/core/src'), extra: [{ prefix: '/dist/', root: DIST }],
        receive: [{ path: '/said', file: said, pieces: true }],
        script: (path, code)=>(path.endsWith('.worker.js') ? code + THROWS : code) });
    const page = await openPage(`http://127.0.0.1:${server.port}/sandbox/index.html`, home, false,
        browser);
    try
    {
        for (let left = 600; left > 0; left--)
        {
            const words = existsSync(said) ? wordsOf(said) : [];
            if (words.some(one=>one.done))
            {
                return { workers, words: words.filter(one=>one.worker) };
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
    const browser = /** @type {'chrome' | 'webkit'} */ (option(process.argv, '--browser', 'chrome'));
    const { workers, words } = await lastWords(browser).catch(e=>{
        console.error(`not measured: ${e.message}`);
        process.exit(3);
    });
    let missed = 0;
    for (const { worker, kind, message } of words)
    {
        const without = TOLD[kind].filter(one=>!one.test(message));
        missed += without.length > 0 ? 1 : 0;
        console.log(`${without.length > 0 ? 'NO ' : 'ok '} ${worker} ${kind}: ${without.length > 0
            ? `without ${without.join(', ')}: ${message}` : `${message.length} characters`}`);
    }
    const asked = workers.length * Object.keys(TOLD).length;
    console.log(`${words.length - missed} of ${asked} came with their stacks, in ${browser}`);
    process.exit(missed > 0 || words.length !== asked ? 1 : 0);
}
