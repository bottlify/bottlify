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

import { readFile } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** The modules whose lazy imports happen while a program runs or waits to. */
const IMPORTERS = Object.freeze(['layers/index.js', 'layers/win32/library-code.js',
    'layers/graphics/api-code.js', 'layers/graphics/remote/apis.js']);

/** What stands for an import's files until the chunks have their names. */
const PLACE = /["'`]@chunks-behind:([^"'`]+)@["'`]/g;

const LAZY = /import\('(\.[^']+)'\)/g;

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
 * The files behind the import of one module: what its chunk imports, all the way, and the
 * guest code it declares, less what every worker of the family has from its start.
 *
 * @param {Pick<import('esbuild').Metafile, 'outputs'>} metafile  of a family (`families.mjs`)
 * @param {string} module  from `src/`
 * @param {string[]} workers  the workers' own files among the outputs
 * @param {(output: string) => string} renamed  a file's name in the end
 * @returns {import('../src/ahead.js').ChunksBehind}
 */
export function chunksBehind({ outputs }, module, workers, renamed){
    /** Everything `start` imports at once, itself included. @param {string} start */
    const closure = start=>{
        const all = new Set([start]);
        for (const output of all)
        {
            for (const { path, kind } of outputs[output].imports)
            {
                if (kind === 'import-statement' && Object.hasOwn(outputs, path))
                {
                    all.add(path);
                }
            }
        }
        return all;
    };
    /** @param {string} output @returns {string} */
    const sourceOf = output=>slashed(outputs[output]?.entryPoint ?? '').replace(/^.*?src\//, '');
    const start = Object.keys(outputs).find(output=>sourceOf(output) === module);
    if (start === undefined)
    {
        // The family has it from the start: there is nothing to ask for.
        return { any: [], 32: [], 64: [] };
    }
    const starts = workers.map(closure);
    const here = new Set([...starts[0]].filter(one=>starts.every(all=>all.has(one))));
    const all = closure(start);
    const files = (/** @type {Iterable<string>} */ some, /** @type {Set<string>} */ ...without)=>
        [...some].filter(one=>!without.some(set=>set.has(one))).map(one=>`./${renamed(one)}`);
    const guest = (/** @type {RegExp} */ width)=>new Set([...all].flatMap(output=>
        outputs[output].imports.filter(one=>one.kind === 'dynamic-import'
            && width.test(sourceOf(one.path))).flatMap(one=>[...closure(one.path)])));
    // load() imports the entry itself. Starting it a second time can expose
    // partially initialised exports on WebKit while a top-level await is pending.
    return { any: files(all, here, new Set([start])), 32: files(guest(/\.x86\.js$/), here, all),
        64: files(guest(/\.x64\.js$/), here, all) };
}

/**
 * A file's text with the files of each of its imports in their places.
 *
 * @param {string} text @param {(module: string) => import('../src/ahead.js').ChunksBehind} behind
 */
export const withChunks = (text, behind)=>text.replace(PLACE, (_, module)=>
    JSON.stringify(behind(module)));
