/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A worker's code in one file, and beside it a file for each library its program may load.
 *
 * What a worker loads from its start goes into one file, shared by the workers of its family
 * (the program's own and a child process's have the same). esbuild alone cuts it into one
 * chunk for every set of files that share a module, some 160 of them: each a request and a
 * module record. So it is built twice: first what comes later, its imports of the always
 * loaded modules turned to the family's file; then that file, exporting what those asked for.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, relative, resolve } from 'node:path';
import { Parser } from 'acorn';
import { build } from 'esbuild';
import { chunksBehind, withChunks } from './import-ahead.mjs';

/** How the later files name the family's before it has its name. */
const FAMILY = './@family@.js';
const SHIM = 'family';

/**
 * The names a module exports, those it hands on of others too.
 *
 * @param {string} path @param {(from: string, specifier: string) => string | null} resolved
 * @param {Map<string, Promise<Set<string>>>} known
 * @returns {Promise<Set<string>>}
 */
function exportsOf(path, resolved, known){
    const before = known.get(path);
    if (before)
    {
        return before;
    }
    const names = (async()=>{
        /** @type {Set<string>} */
        const own = new Set();
        const program = /** @type {any} */ (Parser.parse(await readFile(path, 'utf8'),
            { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }));
        /** @param {any} pattern */
        const bind = pattern=>{
            switch (pattern?.type)
            {
                case 'Identifier': own.add(pattern.name); break;
                case 'ObjectPattern': pattern.properties.forEach((/** @type {any} */ one)=>
                    bind(one.value ?? one.argument)); break;
                case 'ArrayPattern': pattern.elements.forEach(bind); break;
                case 'AssignmentPattern': bind(pattern.left); break;
                case 'RestElement': bind(pattern.argument); break;
                default:
            }
        };
        for (const node of program.body)
        {
            if (node.type === 'ExportDefaultDeclaration')
            {
                own.add('default');
            }
            else if (node.type === 'ExportNamedDeclaration')
            {
                node.specifiers.forEach((/** @type {any} */ one)=>own.add(one.exported.name));
                bind(node.declaration?.id);
                node.declaration?.declarations?.forEach((/** @type {any} */ one)=>bind(one.id));
            }
            else if (node.type === 'ExportAllDeclaration')
            {
                const from = resolved(path, node.source.value);
                if (node.exported)
                {
                    own.add(node.exported.name);
                }
                else if (from !== null)
                {
                    (await exportsOf(from, resolved, known)).forEach(name=>
                        name !== 'default' && own.add(name));
                }
            }
        }
        return own;
    })();
    known.set(path, names);
    return names;
}

/**
 * The files of one family, not written: their names, each with its text.
 *
 * @param {{ name: string, entries: string[], options: import('esbuild').BuildOptions }} family
 *     `name` begins each file's but the workers' own, which are the `entries`' names
 * @returns {Promise<Map<string, string>>}
 */
export async function buildFamily({ name, entries, options }){
    const cwd = process.cwd();
    const absolute = (/** @type {string} */ path)=>resolve(cwd, path);
    const { metafile: { inputs } } = await build({ ...options, entryPoints: entries, outdir: 'out',
        splitting: true, metafile: true, write: false, minify: false, logLevel: 'error' });
    /** @type {Map<string, any[]>} */
    const importsOf = new Map(Object.entries(inputs).map(([path, one])=>
        [absolute(path), one.imports.filter(each=>!each.external)]));
    /** What a module runs of by static imports, itself last: in the order they run. */
    const runOf = (/** @type {string} */ start)=>{
        /** @type {Set<string>} */
        const met = new Set();
        /** @type {string[]} */
        const order = [];
        const visit = (/** @type {string} */ path)=>{
            if (met.has(path))
            {
                return;
            }
            met.add(path);
            (importsOf.get(path) ?? []).filter(({ kind })=>kind !== 'dynamic-import')
                .forEach(one=>visit(absolute(one.path)));
            order.push(path);
        };
        visit(start);
        return order;
    };
    const runs = entries.map(path=>runOf(absolute(path)).slice(0, -1));
    // What one of the workers alone runs stays in its own file: the others do not start it.
    const ordered = runs[0].filter(path=>runs.every(run=>run.includes(path)));
    const always = new Set(ordered);
    const numbers = new Map([...always].sort().map((path, i)=>[path, i]));
    /** @type {Set<string>} */
    const later = new Set();
    for (const path of runs.flat().concat(entries.map(absolute)))
    {
        (importsOf.get(path) ?? []).filter(one=>one.kind === 'dynamic-import'
            && !always.has(absolute(one.path))).forEach(one=>later.add(absolute(one.path)));
    }
    /** @type {Map<string, Promise<Set<string>>>} */
    const known = new Map();
    const resolved = (/** @type {string} */ from, /** @type {string} */ specifier)=>{
        const found = importsOf.get(from)?.find(one=>one.original === specifier);
        return found ? absolute(found.path) : null;
    };
    /** Where a specifier leads, by esbuild itself. */
    const lead = (/** @type {import('esbuild').PluginBuild} */ setup,
        /** @type {import('esbuild').OnResolveArgs} */ { path, importer, resolveDir, kind,
            namespace })=>setup.resolve(path, { importer, resolveDir, kind, namespace,
        pluginData: SHIM });
    /** A later file's name: its module's, with its folder's, as many are called `functions`. */
    const called = (/** @type {string} */ path)=>`${name}-${basename(dirname(path))}-${
        basename(path, '.js')}`;
    const second = await build({ ...options, outdir: 'out', entryNames: '[name]',
        entryPoints: [...entries.map(path=>({ in: path, out: basename(path, '.js') })),
            ...[...later].map(path=>({ in: path, out: called(path) }))],
        splitting: true, metafile: true, write: false, chunkNames: `${name}-[name]-[hash]`,
        logLevel: 'error', plugins: [{ name: SHIM, setup(setup){
            setup.onResolve({ filter: /.*/ }, async args=>{
                if (args.pluginData === SHIM || args.kind === 'entry-point')
                {
                    return undefined;
                }
                if (args.path === FAMILY)
                {
                    return { path: FAMILY, external: true };
                }
                const to = await lead(setup, args);
                return to.external || !always.has(to.path) ? to
                    : { path: to.path, namespace: SHIM };
            });
            setup.onLoad({ filter: /.*/, namespace: SHIM }, async({ path })=>({
                contents: `export { ${[...await exportsOf(path, resolved, known)].map(one=>
                    `m${numbers.get(path)}_${one} as ${one}`).join(', ')} } from '${FAMILY}';`,
                resolveDir: dirname(path) }));
        } }, ...options.plugins ?? []] });
    const { outputs } = second.metafile;
    /** What they asked of the family's file: each a module's number and a name. */
    const wanted = new Set(second.outputFiles.flatMap(({ text })=>
        [...text.matchAll(/\bm(\d+)_([\w$]+)/g)].map(([one])=>one)));
    const paths = [...numbers.keys()];
    const first = await build({ ...options, outdir: 'out', splitting: false, write: false,
        logLevel: 'error', stdin: { resolveDir: cwd, contents: ordered.map(path=>
            `import ${JSON.stringify(path)};\n`).join('') + [...wanted].map(one=>{
            const [, number, what] = /** @type {RegExpExecArray} */ (/^m(\d+)_(.*)$/.exec(one));
            return `export { ${what} as ${one} } from ${JSON.stringify(paths[Number(number)])};`;
        }).join('\n') },
        plugins: [{ name: SHIM, setup(setup){
            setup.onResolve({ filter: /.*/ }, async args=>{
                if (args.pluginData === SHIM || args.kind !== 'dynamic-import')
                {
                    return undefined;
                }
                const to = await lead(setup, args);
                if (to.external || always.has(to.path))
                {
                    return to;
                }
                const output = Object.keys(outputs).find(one=>outputs[one].entryPoint
                    && absolute(/** @type {string} */ (outputs[one].entryPoint)) === to.path);
                if (output === undefined)
                {
                    throw new Error(`${name}: no file has ${relative(cwd, to.path)}`);
                }
                return { path: `./${basename(output)}`, external: true };
            });
        } }, ...options.plugins ?? []] });
    // A file's name tells its contents for a cache by name: one stamp for the family, as each
    // file names others of it.
    const stamp = createHash('sha256').update(first.outputFiles[0].text)
        .update(second.outputFiles.map(({ text })=>text).join('')).digest('hex').slice(0, 8)
        .toUpperCase();
    const own = new Set(entries.map(path=>basename(path)));
    const workers = Object.keys(outputs).filter(output=>own.has(basename(output)));
    const files = second.outputFiles.map(({ path, text })=>({ from: basename(path), text }));
    const file = `${name}-${stamp}.js`;
    /** @type {Map<string, string>} */
    const names = new Map(files.map(({ from })=>[from, own.has(from) ? from
        : `${from.replace(/-[A-Z0-9]{8}\.js$|\.js$/, one=>one.slice(0, -3).toLowerCase())}-${
            stamp}.js`]));
    const renamed = (/** @type {string} */ output)=>names.get(basename(output)) ?? output;
    const rewritten = (/** @type {string} */ text)=>text.replaceAll(FAMILY, `./${file}`)
        .replace(/(["'])\.\/([\w.$@-]+\.js)\1/g, (whole, quote, one)=>(names.has(one)
            ? `${quote}./${names.get(one)}${quote}` : whole));
    const all = new Map([[file, first.outputFiles[0].text],
        ...files.map(({ from, text })=>/** @type {[string, string]} */ ([
            /** @type {string} */ (names.get(from)), text]))]);
    const built = new Map([...all].map(([to, text])=>[to, rewritten(withChunks(text,
        module=>chunksBehind(second.metafile, module, workers, renamed)))]));
    // A file whose one import esbuild left out as dead is nobody's.
    const reached = new Set(own);
    for (const to of reached)
    {
        for (const [, named] of built.get(to)?.matchAll(/["']\.\/([\w.$-]+\.js)["']/g) ?? [])
        {
            reached.add(named);
        }
    }
    return new Map([...built].filter(([to])=>reached.has(to)));
}
