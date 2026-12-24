/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Lazy imports that ask for all their chunks at once (`src/ahead.js`): a plugin that
 * sends the imports of the modules named here through `importAhead`, and the files
 * each has behind it, written into them from what esbuild says it made.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/**
 * The modules whose lazy imports happen while a program runs or waits to, each with the
 * module that asks it for one: a thread that has the first alone never does.
 *
 * @type {Readonly<Record<string, string>>}
 */
const IMPORTERS = {
    'layers/index.js': 'layers/index.js',
    'layers/win32/library-code.js': 'layers/win32/library-code.js',
    'layers/graphics/api-code.js': 'layers/graphics/module.js',
    'layers/graphics/remote/apis.js': 'layers/graphics/remote/apis.js',
};

/** What stands for an import's files until the chunks have their names. */
const PLACE = /["'`]@chunks-behind:([^"'`]+)@["'`]/g;

const LAZY = /import\('(\.[^']+)'\)/g;

/** @param {string} path */
const slashed = path=>path.split(sep).join('/');

/** @returns {import('esbuild').Plugin} */
export function importsAhead(){
    const wanted = new Set(Object.keys(IMPORTERS));
    return { name: 'imports-ahead', setup(build){
        build.onLoad({ filter: /\.js$/, namespace: 'file' }, async({ path })=>{
            const importer = slashed(relative(SRC, path));
            if (!wanted.has(importer))
            {
                return undefined;
            }
            const text = await readFile(path, 'utf8');
            const ahead = slashed(relative(dirname(path), join(SRC, 'ahead.js')));
            return { contents: `import { importAhead } from '${ahead}';\n`
                + text.replace(LAZY, (whole, /** @type {string} */ specifier, at)=>(
                    // One in a comment is a type's.
                    /\* [^\n]*$/.test(text.slice(0, at)) ? whole
                        : `importAhead('@chunks-behind:${posix.join(posix.dirname(importer),
                            specifier)}@', ()=>${whole})`)) };
        });
    } };
}

/**
 * The files behind each such import, by the chunk that has it and the module imported:
 * what the module's chunk imports, all the way, less what every thread that may ask has
 * from its start, and the guest code it declares.
 *
 * @param {import('esbuild').Metafile} metafile
 * @returns {Map<string, Map<string, import('../src/ahead.js').ChunksBehind>>}
 */
export function chunksBehind({ outputs }){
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
    /** @param {Iterable<string>} some @param {Set<string>[]} without */
    const files = (some, ...without)=>[...some].filter(one=>!without.some(set=>set.has(one)))
        .map(one=>`./${posix.basename(one)}`);
    /** @type {ReturnType<typeof chunksBehind>} */
    const behind = new Map();
    /** The chunk a module is in. @param {string} module */
    const holderOf = module=>{
        const holder = written.find(output=>Object.keys(outputs[output].inputs)
            .some(input=>slashed(input).endsWith(`src/${module}`)));
        if (holder === undefined)
        {
            throw new Error(`imports ahead: no chunk has ${module}`);
        }
        return holder;
    };
    for (const [importer, asker] of Object.entries(IMPORTERS))
    {
        const [holder, asking] = [holderOf(importer), holderOf(asker)];
        const starts = written.filter(output=>outputs[output].entryPoint)
            .map(closure).filter(all=>all.has(holder) && all.has(asking));
        const here = new Set([...starts[0]].filter(one=>starts.every(all=>all.has(one))));
        const own = behind.get(holder) ?? new Map();
        behind.set(holder, own);
        for (const { path, kind } of outputs[holder].imports)
        {
            if (kind !== 'dynamic-import' || sourceOf(path) === '')
            {
                continue;
            }
            const all = closure(path);
            const guest = (/** @type {RegExp} */ width)=>new Set([...all].flatMap(output=>
                outputs[output].imports.filter(one=>one.kind === 'dynamic-import'
                    && width.test(sourceOf(one.path))).flatMap(one=>[...closure(one.path)])));
            own.set(sourceOf(path), { any: files(all, here),
                32: files(guest(/\.x86\.js$/), here, all),
                64: files(guest(/\.x64\.js$/), here, all) });
        }
    }
    return behind;
}

/**
 * A chunk's text with the files of each of its imports in their places.
 *
 * @param {string} text @param {Map<string, import('../src/ahead.js').ChunksBehind>} behind
 */
export const withChunks = (text, behind)=>text.replace(PLACE, (_, module)=>{
    const files = behind.get(module);
    if (files === undefined)
    {
        throw new Error(`imports ahead: nothing is known of ${module}`);
    }
    return JSON.stringify(files);
});

/**
 * Writes every import's files into its chunk. Its name stays good for a cache that keeps
 * files by name: it holds the names of the chunks it imports, and each of those its own.
 *
 * @param {string} dir @param {import('esbuild').Metafile} metafile
 */
export async function writeChunksBehind(dir, metafile){
    for (const [output, behind] of chunksBehind(metafile))
    {
        const path = join(dir, posix.basename(slashed(output)));
        await writeFile(path, withChunks(await readFile(path, 'utf8'), behind));
    }
}
