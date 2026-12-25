/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Run as a process of its own by `loaded-code.itest.js`: starts the program
 * named on the command line and prints, as JSON, its exit code, what it wrote
 * and every module its threads loaded. A process of its own because a module
 * another test loaded would count as this program's.
 *
 * With a concurrency, how many processes run at once, and programs to put beside the
 * first in C:\App: what the run's own thread loaded, which processes started where, and how
 * many threads were made.
 *
 *   node loaded-code.fixture.js <exe> [concurrency] [exe...]
 */

import { registerHooks } from 'node:module';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

/** @type {string[]} */
const loaded = [];
registerHooks({ load(url, context, next){
    loaded.push(url);
    return next(url, context);
} });

let threads = 0;
process.on('worker', ()=>{
    threads++;
});
const { createApp } = await import('./app.js');
const [, , exe, concurrency = '1', ...beside] = process.argv;
const files = await Promise.all(beside.map(async path=>({ path: `C:\\App\\${basename(path)}`,
    bytes: new Uint8Array(await readFile(path)) })));
const app = await createApp({ executable: new Uint8Array(await readFile(exe)),
    imagePath: `C:\\App\\${basename(exe)}`,
    concurrency: /** @type {1 | 2 | 4} */ (Number(concurrency)),
    ...files.length > 0 ? { storage: { load: async()=>({ files }) } } : {} });
/** @type {[string, boolean][]} */
const started = [];
app.on('process-started', (/** @type {any} */ event)=>
    started.push([event.image, event.worker === true]));
/** @type {string[]} */
const output = [];
app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>output.push(text));
const code = await app.run({ timeoutMs: 100000 });
await app.dispose();
process.stdout.write(JSON.stringify({ code, output: output.join(''), loaded, started, threads }));
