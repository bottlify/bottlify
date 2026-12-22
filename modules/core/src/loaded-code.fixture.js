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
 *   node loaded-code.fixture.js <exe>
 */

import { registerHooks } from 'node:module';
import { readFile } from 'node:fs/promises';

/** @type {string[]} */
const loaded = [];
registerHooks({ load(url, context, next){
    loaded.push(url);
    return next(url, context);
} });

const { createApp } = await import('./app.js');
const app = await createApp({ executable: new Uint8Array(await readFile(process.argv[2])) });
/** @type {string[]} */
const output = [];
app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>output.push(text));
const code = await app.run({ timeoutMs: 100000 });
await app.dispose();
process.stdout.write(JSON.stringify({ code, output: output.join(''), loaded }));
