/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Does the engine's own thread load a layer's module it did not before? Where a run's
 * processes stand in workers that thread runs no program, and one import of a constant
 * once brought it every layer: 6 MB of source. What it reaches by static imports under
 * `layers/` is held to a list; one more is an error naming the imports that lead to it.
 *
 *     node tools/checks/check-engine-thread.mjs [--write]
 *
 * `--write` writes the list anew, where a module is there on purpose or is gone.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { moduleAt } from './loaded-source.mjs';

const SRC = resolve(REPO_ROOT, 'modules/core/src');
const ENTRY = 'host/engine.worker.js';
const BASELINE = fileURLToPath(new URL('./engine-thread-baseline.json', import.meta.url));

/**
 * The modules an entry reaches by static imports, each with the one that led to it.
 *
 * @param {string} entry @param {(path: string) => string[]} importsOf
 * @returns {Map<string, string | null>}
 */
export function reached(entry, importsOf){
    /** @type {Map<string, string | null>} */
    const from = new Map([[entry, null]]);
    for (const path of from.keys())
    {
        for (const imported of importsOf(path))
        {
            if (!from.has(imported))
            {
                from.set(imported, path);
            }
        }
    }
    return from;
}

/**
 * What differs from the list: each new module by the way it is reached, and those gone.
 *
 * @param {Map<string, string | null>} from @param {readonly string[]} allowed
 */
export function compare(from, allowed){
    const now = [...from.keys()].filter(path=>path.startsWith('layers/')).sort();
    const known = new Set(allowed);
    const way = (/** @type {string | null} */ path)=>{
        const steps = [];
        for (let at = path; at !== null; at = from.get(at) ?? null)
        {
            steps.unshift(at);
        }
        return steps.join(' > ');
    };
    return { now, added: now.filter(path=>!known.has(path)).map(way),
        gone: allowed.filter(path=>!from.has(path)) };
}

if (isMain(import.meta.url))
{
    const from = reached(ENTRY, path=>moduleAt(resolve(SRC, path)).imports
        .map(imported=>relative(SRC, imported).replaceAll('\\', '/')));
    const write = process.argv.includes('--write');
    const { now, added, gone } = compare(from,
        write ? [] : JSON.parse(readFileSync(BASELINE, 'utf8')));
    if (write)
    {
        writeFileSync(BASELINE, `${JSON.stringify(now, null, 1)}\n`);
        console.log(`check-engine-thread: ${now.length} modules of the layers written`);
    }
    else if (added.length > 0 || gone.length > 0)
    {
        const said = [];
        if (added.length > 0)
        {
            said.push('the engine\'s own thread loads what it did not - import it where a program'
                + ' runs, or --write:', ...added);
        }
        if (gone.length > 0)
        {
            said.push('gone, lower the list (--write):', ...gone);
        }
        console.error(`check-engine-thread: ${said.join('\n  ')}`);
        process.exit(1);
    }
    else
    {
        console.log(`check-engine-thread: ${now.length} modules of the layers, as the list`);
    }
}
