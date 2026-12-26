/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Does a thread load a module it did not before? Every worker of a run parses all its
 * entry reaches by static imports, whether its program uses it or not, and one import of
 * a constant once brought the engine's own thread every layer: 6 MB of source. What each
 * reaches is held to a list; one more is an error naming the imports that lead to it.
 *
 *     node tools/checks/check-thread-loads.mjs [--write]
 *
 * `--write` writes the lists anew, where a module is there on purpose or is gone; not where a
 * translator by the Rust would load what it stands in for (`IN_JAVASCRIPT`).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { moduleAt } from './loaded-source.mjs';

const MODULES = resolve(REPO_ROOT, 'modules');
const BASELINE = fileURLToPath(new URL('./thread-loads-baseline.json', import.meta.url));

/**
 * The threads held: the module each starts from, and the folder whose modules are listed.
 * A process has the machine's layers from its start; the code of a library or a drawing API
 * comes as its program loads it (`library-code.js`, `api-code.js`), and is not listed.
 */
const THREADS = Object.freeze({
    engine: { entry: 'core/src/host/engine.worker.js', under: 'core/src/layers/' },
    process: { entry: 'core/src/host/process.worker.js', under: 'core/src/layers/' },
    graphics: { entry: 'core/src/host/graphics.worker.js', under: 'core/src/layers/' },
    executor: { entry: 'core/src/layers/cpu/internal/executor.worker.js',
        under: 'core/src/layers/' },
    // What a process's thread brings for OpenGL, whose drawing is the graphics worker's.
    opengl: { entry: 'core/src/layers/graphics/parts/opengl.js', under: 'core/src/layers/' },
    translator: { entry: 'cork/src/runtime/translator.worker.js', under: 'cork/src/' },
    // Without the emitter in JavaScript: what they are for.
    'engine-rust': { entry: 'cork/src/index-rust.js', under: 'cork/src/' },
    'translator-rust': { entry: 'cork/src/runtime/translator-rust.worker.js', under: 'cork/src/' },
    ahead: { entry: 'cork/src/runtime/ahead.worker.js', under: 'cork/src/' },
});

/** What forms, decodes, emits and encodes in JavaScript: the Rust's reference, never a part of its
 * translator. The rest of the emitter is reached through these. */
const IN_JAVASCRIPT = Object.freeze(['region.js', 'decode/decoder.js', 'emit/region.js',
    'emit/memory.js', 'emit/x87.js', 'emit/module.js', 'wasm/encoder.js', 'scan.js', 'ir.js']
    .map(path=>`cork/src/${path}`));
const BY_RUST = 'translator-rust';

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
 * @param {string} under  The folder whose modules are listed.
 */
export function compare(from, allowed, under){
    const now = [...from.keys()].filter(path=>path.startsWith(under)).sort();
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
    const write = process.argv.includes('--write');
    /** @type {Record<string, string[]>} */
    const lists = write ? {} : JSON.parse(readFileSync(BASELINE, 'utf8'));
    /** @type {string[]} */
    const said = [];
    /** @type {string[]} */
    const held = [];
    for (const [thread, { entry, under }] of Object.entries(THREADS))
    {
        const from = reached(entry, path=>moduleAt(resolve(MODULES, path)).imports
            .map(imported=>relative(MODULES, imported).replaceAll('\\', '/')));
        const { now, added, gone } = compare(from, lists[thread] ?? [], under);
        held.push(`${thread} ${now.length}`);
        const reference = thread === BY_RUST ? compare(from, [], '').added
            .filter(way=>IN_JAVASCRIPT.some(path=>way.endsWith(` > ${path}`))) : [];
        if (reference.length > 0)
        {
            said.push(`${thread}: loads the translator in JavaScript:`, ...reference);
        }
        if (write)
        {
            lists[thread] = now;
            continue;
        }
        if (added.length > 0)
        {
            said.push(`${thread}: loads what it did not - import it where a program uses it,`
                + ' or --write:', ...added);
        }
        if (gone.length > 0)
        {
            said.push(`${thread}: gone, lower the list (--write):`, ...gone);
        }
    }
    if (write)
    {
        writeFileSync(BASELINE, `${JSON.stringify(lists, null, 1)}\n`);
    }
    if (said.length > 0)
    {
        console.error(`check-thread-loads: ${said.join('\n  ')}`);
        process.exit(1);
    }
    console.log(`check-thread-loads: modules held by thread: ${held.join(', ')}${
        write ? ', written' : ''}`);
}
