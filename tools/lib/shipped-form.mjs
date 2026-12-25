/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine's sources in the form a player has them, file by file: loaded ahead of a run
 * (`node --import ./tools/lib/shipped-form.mjs`), this gives each of core's, cork's and Cellar's
 * modules as the build writes it - the diagnostics folded away (`BOTTLIFY_DIAGNOSTICS`), every
 * list read by number, the syntax minified - on every thread. The names of
 * functions and files stay, so that what a run made is told by its place in the sources: letters
 * for names and one file for many allocate nothing.
 *
 * They are written by a process apart (`shipped-form-make.mjs`), once for each text: esbuild
 * keeps a thread of its own, which a measured process is not to have.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { SourceMap, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** What the build takes in: the engine's own, no test's and no fixture's. */
const SHIPPED = new RegExp('/(?:modules/(?:core|cork)|cellar[^/]*)/src/'
    + '(?!.*\\.(?:test|itest|fixture)\\.js$).*\\.js$');
/** Changed with what `shipped-form-make.mjs` does to a text. */
const FORM = 9;
/** The loops the build leaves as they are, which a form is made by too. */
const WALKED = readFileSync(new URL('../../modules/core/scripts/walked-loops.json',
    import.meta.url), 'utf8');
/** Forms made before, by what they were made of. */
export const KEPT = join(tmpdir(), 'bottlify-shipped-form');

/** Where a text's form is kept. @param {string} code @param {string} path */
export const keptAt = (code, path)=>join(KEPT, `${createHash('sha256')
    .update(`${FORM}\0${WALKED}\0${path}\0${code}`).digest('hex')}.json`);

/** @param {string} url  whether a script is loaded in its shipped form */
export const isShipped = url=>url.startsWith('file:') && SHIPPED.test(url);

/** A module's text as shipped and the map of its lines.
 * @param {string} url @returns {{ code: string, map: string }} */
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
    return JSON.parse(readFileSync(file, 'utf8'));
}

/** @type {Map<string, SourceMap>} */
const maps = new Map();
/**
 * The line of the sources a place in a script loaded so is of, both from 0.
 * @param {string} url @param {number} line @param {number} column
 */
export function sourceLine(url, line, column){
    let map = maps.get(url);
    if (map === undefined)
    {
        map = new SourceMap(JSON.parse(formOf(url).map));
        maps.set(url, map);
    }
    return /** @type {any} */ (map.findEntry(line, column)).originalLine ?? line;
}

/** Whether the scripts of this process are loaded so. */
export const SHIPPED_HERE = process.execArgv.some(arg=>arg.includes('shipped-form.mjs'));
SHIPPED_HERE && registerHooks({ load: (url, context, next)=>(isShipped(url)
    ? { format: 'module', shortCircuit: true, source: formOf(url).code } : next(url, context)) });
