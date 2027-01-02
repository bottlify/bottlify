/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What files of the sources a package has anything of: what its entries import, less the branches
 * its defines take out. Told without building it, for the checks that ask whether a file is the
 * product's (`tools/checks/check-reference-tests.mjs`).
 */

import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const CORK_SRC = dirname(fileURLToPath(import.meta.resolve('@bottlify/cork')));

/** The renderer of Direct3D 7 to 9 in JavaScript is the gates' reference, in no package
 * (`layers/graphics/remote/apis.js`). */
export const NO_SCRIPT = { 'import.meta.BOTTLIFY_D3D_SCRIPT': 'false' };

/** Core's entries by family (`families.mjs`), each its layers'. */
export const CORE_FAMILIES = {
    core: {
        page: ['index.js'],
        // A process's thread, the run's first or a child's: a machine's layers and libraries.
        engine: ['host/engine.worker.js', 'host/process.worker.js'],
    },
    'core-graphics': { worker: ['host/graphics.worker.js'] },
    'core-executor': { worker: ['layers/cpu/internal/executor.worker.js'] },
    'core-log': { worker: ['host/log.worker.js'] },
    'core-unpacker': { worker: ['process/unpacker.worker.js'] },
};

/** The translator's, in every package. */
export const CORK_FAMILIES = {
    'cork-engine-rust': { page: ['index-rust.js'] },
    'cork-translator-rust': { worker: ['runtime/translator-rust.worker.js'] },
    'cork-ahead': { worker: ['runtime/ahead.worker.js'] },
};

/** What is published as it is written, by the package's own list. @returns {string[]} */
const published = ()=>JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    .files.filter((/** @type {string} */ file)=>/^src\/.*\.js$/.test(file))
    .map((/** @type {string} */ file)=>join(SRC, '..', file));

/** @param {Record<string, Record<string, string[]>>} families @param {string} from */
const entriesOf = (families, from)=>Object.values(families)
    .flatMap(layers=>Object.values(layers).flat()).map(file=>join(from, file));

/** The sources' files a package is made of, by their paths. @returns {Promise<Set<string>>} */
export async function packageFiles(){
    const { metafile: { inputs } } = await build({
        entryPoints: [...entriesOf(CORE_FAMILIES, SRC), ...entriesOf(CORK_FAMILIES, CORK_SRC),
            join(SRC, 'layers', 'audio', 'output', 'worklet.js'), ...published()],
        bundle: true, splitting: true, metafile: true, write: false, outdir: 'out',
        format: 'esm', platform: 'browser', target: ['es2022'], minifySyntax: true,
        logLevel: 'error', external: ['node:*'],
        define: { ...NO_SCRIPT, 'import.meta.BOTTLIFY_DIAGNOSTICS': 'false',
            'import.meta.env.BOTTLIFY_RUST_ONLY': 'true', 'import.meta.env.BOTTLIFY_CORK': '"./"' },
    });
    // Every one it read: one whose constants alone are taken, or that only hands others' names on,
    // leaves no byte of its own. What a define took out was not read.
    const files = new Set(Object.keys(inputs).map(path=>resolve(path)));
    if (files.size === 0)
    {
        throw new Error('not told: the build read no file');
    }
    return files;
}
