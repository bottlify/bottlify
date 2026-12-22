/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Lazy imports that ask for all their chunks at once (`src/ahead.js`): a
 * plugin that sends the imports of the modules named here through `importAhead`,
 * and the lists it reads, made from what esbuild says it wrote.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** The modules whose lazy imports happen while a program runs. */
const IMPORTERS = ['layers/win32/library-code.js'];

/** What stands for the lists until the chunks have their names. */
export const PLACEHOLDER = '@bottlify-chunks-ahead@';

const LAZY = /import\('(\.[^']+)'\)/g;

/**
 * The chunk that has a module of ours. @param {import('esbuild').Metafile['outputs']} outputs
 * @param {string} module
 */
function chunkWith(outputs, module){
    const found = Object.keys(outputs).find(output=>Object.keys(outputs[output].inputs)
        .some(input=>slashed(input).endsWith(`src/${module}`)));
    if (found === undefined)
    {
        throw new Error(`imports ahead: no chunk has ${module}`);
    }
    return found;
}

/** @param {string} path */
const slashed = path=>path.split(sep).join('/');

/** @returns {import('esbuild').Plugin} */
export function importsAhead(){
    const wanted = new Set(IMPORTERS);
    return { name: 'imports-ahead', setup(build){
        build.onLoad({ filter: /\.js$/, namespace: 'file' }, async({ path })=>{
            const importer = slashed(relative(SRC, path));
            if (!wanted.has(importer))
            {
                return undefined;
            }
            const text = await readFile(path, 'utf8');
            const module = (/** @type {string} */ specifier)=>
                posix.join(posix.dirname(importer), specifier);
            const ahead = slashed(relative(dirname(path), join(SRC, 'ahead.js')));
            return { contents: `import { importAhead } from '${ahead}';\n`
                + text.replace(LAZY, (whole, specifier)=>
                    `importAhead('${module(specifier)}', ()=>${whole})`) };
        });
    } };
}

/**
 * The lists of `importAhead`, by the module imported: what its chunk imports, all the way,
 * less what every thread that may ask has from its start, and the guest code it declares.
 *
 * @param {import('esbuild').Metafile} metafile
 * @returns {import('../src/ahead.js').AheadLists}
 */
export function chunksAhead({ outputs }){
    /** Everything `start` imports at once, itself included. @param {string} start */
    const closure = start=>{
        const all = new Set([start]);
        for (const output of all)
        {
            for (const { path, kind, external } of outputs[output].imports)
            {
                if (kind === 'import-statement' && !external)
                {
                    all.add(path);
                }
            }
        }
        return all;
    };
    const written = Object.keys(outputs);
    /** @param {string} output @returns {string} */
    const sourceOf = output=>slashed(outputs[output]?.entryPoint ?? '').replace(/^.*?src\//, '');
    /** @type {string[]} */
    const files = [];
    /** @param {Iterable<string>} some @param {Set<string>[]} without */
    const numbers = (some, ...without)=>[...some].filter(one=>!without.some(set=>set.has(one)))
        .map(one=>{
            const name = `./${posix.basename(one)}`;
            return files.includes(name) ? files.indexOf(name) : files.push(name) - 1;
        });
    /** @type {Record<string, Record<'any' | 32 | 64, number[]>>} */
    const modules = {};
    for (const importer of IMPORTERS)
    {
        const holder = chunkWith(outputs, importer);
        const starts = written.filter(output=>outputs[output].entryPoint)
            .map(closure).filter(all=>all.has(holder));
        const here = new Set([...closure(holder)].concat([...starts[0]]
            .filter(one=>starts.every(all=>all.has(one)))));
        for (const { path, kind } of outputs[holder].imports)
        {
            const module = sourceOf(path);
            if (kind !== 'dynamic-import' || !module.startsWith(posix.dirname(importer)))
            {
                continue;
            }
            const all = closure(path);
            const guest = (/** @type {RegExp} */ width)=>new Set([...all].flatMap(output=>
                outputs[output].imports.filter(one=>one.kind === 'dynamic-import'
                    && width.test(sourceOf(one.path))).flatMap(one=>[...closure(one.path)])));
            modules[module] = { any: numbers(all, here),
                32: numbers(guest(/\.x86\.js$/), here, all),
                64: numbers(guest(/\.x64\.js$/), here, all) };
        }
    }
    return { files, modules };
}

/**
 * Writes the lists into the chunk that reads them. Its name stays good for a cache that
 * keeps files by name: it is the importers' own chunk, named by the chunks it imports, and
 * each of those by its own.
 *
 * @param {string} dir @param {import('esbuild').Metafile} metafile
 */
export async function writeChunksAhead(dir, metafile){
    const reader = chunkWith(metafile.outputs, 'ahead.js');
    const apart = IMPORTERS.filter(one=>chunkWith(metafile.outputs, one) !== reader);
    if (apart.length > 0)
    {
        throw new Error(`imports ahead: ${apart.join(', ')} not in the chunk with the lists`);
    }
    const path = join(dir, posix.basename(slashed(reader)));
    const parts = (await readFile(path, 'utf8')).split(new RegExp(`["'\`]${PLACEHOLDER}["'\`]`));
    if (parts.length !== 2)
    {
        throw new Error(`imports ahead: ${parts.length - 1} places for the lists, not one`);
    }
    await writeFile(path, parts.join(JSON.stringify(chunksAhead(metafile))));
}
