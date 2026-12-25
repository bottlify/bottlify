/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where a module awaits a compiled or instantiated wasm module without Cellar's `turning`.
 * The engine settles such a promise from another thread, and a WebKit worker whose event loop
 * stands still may lose the answer: the module never comes. `turning` turns the loop meanwhile,
 * and elsewhere is the promise itself.
 *
 *     node tools/checks/check-engine-promises.mjs [src...]
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ASKED = /\bWebAssembly\s*\.\s*(?:compile|instantiate)(?:Streaming)?\s*\(/g;

/**
 * The calls of a source that make such a promise, by line, and whether each is turned.
 *
 * @param {string} source
 * @returns {{ line: number, turned: boolean }[]}
 */
export const enginePromises = source=>[...source.matchAll(ASKED)].map(({ index })=>{
    const before = source.slice(0, index);
    return { line: before.split('\n').length, turned: /\bturning\(\s*$/.test(before) };
});

/** @param {string[]} argv */
export function main(argv){
    const roots = argv.length > 0 ? argv.map(one=>resolve(one))
        : ['modules/core/src', 'modules/cork/src'].map(one=>join(ROOT, one));
    const files = roots.flatMap(root=>readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter(name=>name.endsWith('.js') && !/\.(?:test|itest|fixture)\.js$/.test(name)
            && !name.startsWith('testing/'))
        .map(name=>join(root, name)));
    const found = files.flatMap(file=>enginePromises(readFileSync(file, 'utf8'))
        .map(one=>({ file, ...one })));
    if (found.length === 0)
    {
        console.error(`check-engine-promises: no wasm compiled in ${files.length} modules`);
        return 1;
    }
    const lost = found.filter(({ turned })=>!turned);
    for (const { file, line } of lost)
    {
        console.error(`${relative(ROOT, file)}:${line}: a WebKit worker may lose this promise's`
            + ' answer: turning(...) of @bottlify/cellar/advanced');
    }
    console.log(`check-engine-promises: ${files.length} modules, ${found.length} promises of a`
        + ` wasm module, ${lost.length} not turned`);
    return lost.length === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    process.exitCode = main(process.argv.slice(2));
}
