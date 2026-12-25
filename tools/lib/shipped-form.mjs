/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine's sources in node in the form a player has them (`shipped-script.mjs`): loaded ahead
 * of a run (`node --import ./tools/lib/shipped-form.mjs`), on every thread of it. The names of
 * functions and files stay, and the lines, so that what a run made is told by its place in the
 * sources: letters for names and one file for many allocate nothing.
 *
 * They are written by a process apart (`shipped-form-make.mjs`), once for each text: the parser
 * that reads them holds a hundred megabytes, which a measured thread is not to have.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** What the build takes in: the engine's own, no test's and no fixture's. */
const SHIPPED = new RegExp('/(?:modules/(?:core|cork)|cellar[^/]*)/src/'
    + '(?!.*\\.(?:test|itest|fixture)\\.js$).*\\.js$');
/** Changed with what `shipped-script.mjs` does to a text. */
const FORM = 4;
/** Forms made before, by what they were made of. */
export const KEPT = join(tmpdir(), 'bottlify-shipped-form');

/** Where a text's form is kept. @param {string} code @param {string} path */
export const keptAt = (code, path)=>join(KEPT, `${createHash('sha256')
    .update(`${FORM}\0${path}\0${code}`).digest('hex')}.js`);

/** @param {string} url  whether a script is loaded in its shipped form */
export const isShipped = url=>url.startsWith('file:') && SHIPPED.test(url);

/** A module's text as shipped. @param {string} url */
function formOf(url){
    const path = fileURLToPath(url);
    const file = keptAt(readFileSync(path, 'utf8'), path);
    if (!existsSync(file))
    {
        const { status, stderr } = spawnSync(process.execPath,
            [fileURLToPath(new URL('./shipped-form-make.mjs', import.meta.url)), path],
            { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
        if (status !== 0)
        {
            throw new Error(`shipped-form: ${path}: ${stderr}`);
        }
    }
    return readFileSync(file, 'utf8');
}

process.execArgv.some(arg=>arg.includes('shipped-form.mjs')) && registerHooks({
    load: (url, context, next)=>(isShipped(url)
        ? { format: 'module', shortCircuit: true, source: formOf(url) } : next(url, context)) });
