/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each worker loads from its start in as few files as there are layers, and beside them a
 * file for each thing its program may load later.
 *
 * The page's modules are the engine's worker's too, near enough, and those the program's: so the
 * first layer is what the page shares with anyone, the next what the engine's worker does with the
 * rest, and a program's worker loads three files.
 * esbuild alone cuts a chunk for every set of files that share a module, some 160 of them, each
 * a request and a module record. So it is built in passes: first what comes later, its imports
 * of the layers' modules turned to the layers' files; then those, the last layer first, each
 * exporting what the ones after it asked for.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { Parser } from 'acorn';
import { build } from 'esbuild';
import { analyze } from 'eslint-scope';
import { chunksBehind, withChunks } from './import-ahead.mjs';

/** What stands for a module of a layer, asked for from outside it. */
const SHIM = 'layer';
/** A name a layer exports: its module's number and the module's own name for it. */
const NAME = /\$m(\d+)_([\w$]+)/g;
/** How a layer's file is named before it has its name. */
const placeOf = (/** @type {string} */ layer)=>`./@${layer}@.js`;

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
 * A file without the imported names it does not read: esbuild keeps every name of another file it
 * once met, and a name asked for keeps its code there, a measurement's a production build is to be
 * without among it.
 *
 * @param {string} text
 */
export function withoutUnread(text){
    const program = /** @type {any} */ (Parser.parse(text, { ecmaVersion: 'latest',
        sourceType: 'module', ranges: true, locations: true }));
    const scope = analyze(program, { ecmaVersion: 2024, sourceType: 'module' }).scopes
        .find(one=>one.type === 'module');
    let [result, from] = ['', 0];
    for (const node of program.body.filter((/** @type {any} */ one)=>
        one.type === 'ImportDeclaration' && one.specifiers.length > 0))
    {
        const read = node.specifiers.filter((/** @type {any} */ one)=>
            (scope?.set.get(one.local.name)?.references.length ?? 1) > 0);
        if (read.length < node.specifiers.length
            && node.specifiers.every((/** @type {any} */ one)=>one.type === 'ImportSpecifier'))
        {
            const names = read.map((/** @type {any} */ one)=>text.slice(one.start, one.end)).join();
            result += `${text.slice(from, node.start)}import${
                names === '' ? '' : `{${names}}from`}${node.source.raw};`;
            from = node.end;
        }
    }
    return result + text.slice(from);
}

/**
 * The files of one family, not written: their names, each with its text.
 *
 * @param {{ name: string, layers: Record<string, string[]>,
 *     options: import('esbuild').BuildOptions }} family  `name` begins each file's but the
 *     workers' own; `layers`, the entries of the workers by the last layer each loads, the one
 *     that loads least first
 * @param {Map<string, number>} [written]  added to: the bytes of each module in the files
 * @returns {Promise<Map<string, string>>}
 */
export async function buildFamily({ name, layers, options }, written = new Map()){
    const cwd = process.cwd();
    const absolute = (/** @type {string} */ path)=>resolve(cwd, path.replace(`${SHIM}:`, ''));
    const entries = Object.values(layers).flat();
    const quiet = { ...options, outdir: 'out', write: /** @type {const} */ (false),
        logLevel: /** @type {const} */ ('error') };
    const { metafile: { inputs } } = await build({ ...quiet, entryPoints: entries,
        splitting: true, metafile: true, minify: false });
    /** @type {Map<string, any[]>} */
    const importsOf = new Map(Object.entries(inputs).map(([path, one])=>
        [absolute(path), one.imports.filter(each=>!each.external)]));
    const isLazy = (/** @type {any} */ { kind })=>kind === 'dynamic-import';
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
            (importsOf.get(path) ?? []).filter(one=>!isLazy(one))
                .forEach(one=>visit(absolute(one.path)));
            order.push(path);
        };
        visit(start);
        return order.slice(0, -1);
    };
    const runs = new Map(entries.map(path=>[path, runOf(absolute(path))]));
    const kinds = Object.values(layers);
    /**
     * The layer of each module two workers have, the first of theirs: what it imports is had by
     * all who have it. What one alone has stays its own.
     *
     * @type {Map<string, number>}
     */
    const layerOf = new Map();
    for (const path of new Set([...runs.values()].flat()))
    {
        const has = (/** @type {string} */ entry)=>runs.get(entry)?.includes(path);
        const k = kinds.findIndex(some=>some.some(has));
        if (kinds[k].every(has) && (entries.length === 1 || entries.filter(has).length > 1)
            || kinds.slice(k + 1).flat().some(has))
        {
            layerOf.set(path, k);
        }
    }
    /** Each layer's modules, in the order they run. */
    const held = kinds.map((_, k)=>[...layerOf.keys()].filter(path=>layerOf.get(path) === k));
    const paths = [...layerOf.keys()].sort();
    const numbers = new Map(paths.map((path, i)=>[path, i]));
    const places = Object.keys(layers).map(placeOf);
    // What a worker's own module alone runs is no layer's: another does not start it.
    /** @type {Set<string>} */
    const later = new Set();
    for (const from of new Set([...runs.values()].flat().concat(entries.map(absolute))))
    {
        for (const one of (importsOf.get(from) ?? []).filter(isLazy))
        {
            const to = absolute(one.path);
            if (!layerOf.has(to) || (layerOf.get(from) ?? Infinity) < Number(layerOf.get(to)))
            {
                later.add(to);
            }
        }
    }
    /** @type {Map<string, Promise<Set<string>>>} */
    const known = new Map();
    const resolved = (/** @type {string} */ from, /** @type {string} */ specifier)=>{
        const found = importsOf.get(from)?.find(one=>one.original === specifier);
        return found ? absolute(found.path) : null;
    };
    /** A later file's name: its module's, with its folder's, as many are called `functions`. */
    const called = (/** @type {string} */ path)=>`${name}-${basename(dirname(path))}-${
        basename(path, '.js')}`;
    /**
     * One pass: `lead` says where an import of a layer's module, or a lazy one, goes; by
     * default the layer's file stands for the module.
     *
     * @param {(to: string, lazy: boolean) => 'itself' | string | null} lead  null for the shim
     * @returns {import('esbuild').Plugin}
     */
    const turned = lead=>({ name: SHIM, setup(setup){
        setup.onResolve({ filter: /.*/ }, async args=>{
            if (args.pluginData === SHIM)
            {
                return undefined;
            }
            if (places.includes(args.path))
            {
                return { path: args.path, external: true };
            }
            const { path, importer, resolveDir, kind, namespace } = args;
            const to = await setup.resolve(path, { importer, resolveDir, kind, namespace,
                pluginData: SHIM });
            const goes = to.external ? 'itself' : lead(to.path, kind === 'dynamic-import');
            return goes === 'itself' ? to : goes !== null ? { path: goes, external: true }
                : { path: to.path, namespace: SHIM };
        });
        setup.onLoad({ filter: /.*/, namespace: SHIM }, async({ path })=>({
            contents: `export { ${[...await exportsOf(path, resolved, known)].map(one=>
                `$m${numbers.get(path)}_${one} as ${one}`).join(', ')} } from '${
                places[Number(layerOf.get(path))]}';`,
            resolveDir: dirname(path) }));
    } });
    const second = await build({ ...quiet, entryNames: '[name]', splitting: true, metafile: true,
        entryPoints: [...entries.map(path=>({ in: path, out: basename(path, '.js') })),
            ...[...later].map(path=>({ in: path, out: called(path) }))],
        chunkNames: `${name}-[name]-[hash]`,
        plugins: [turned(to=>(layerOf.has(to) ? null : 'itself')), ...options.plugins ?? []] });
    const { outputs } = second.metafile;
    /** @param {import('esbuild').Metafile} told */
    const count = told=>Object.values(told.outputs).flatMap(one=>Object.entries(one.inputs))
        // A shim is another file's names, not its code.
        .filter(([path])=>!path.startsWith(`${SHIM}:`)).forEach(([path, { bytesInOutput }])=>
            written.set(absolute(path), (written.get(absolute(path)) ?? 0) + bytesInOutput));
    count(second.metafile);
    const files = second.outputFiles.map(({ path, text })=>({ from: basename(path),
        text: withoutUnread(text) }));
    /** @param {string} to */
    const outputOf = to=>{
        const output = Object.keys(outputs).find(one=>outputs[one].entryPoint
            && absolute(/** @type {string} */ (outputs[one].entryPoint)) === to);
        if (output === undefined)
        {
            throw new Error(`${name}: no file has ${relative(cwd, to)}`);
        }
        return output;
    };
    /** What is asked of the layers, by all built so far. */
    const wanted = new Set(files.flatMap(({ text })=>[...text.matchAll(NAME)].map(([one])=>one)));
    for (let k = places.length - 1; k >= 0; k--)
    {
        const own = [...wanted].flatMap(one=>{
            const [[, number, what]] = one.matchAll(NAME);
            const path = paths[Number(number)];
            return layerOf.get(path) === k
                ? `export { ${what} as ${one} } from ${JSON.stringify(path)};\n` : [];
        });
        const { outputFiles: [output], metafile } = await build({ ...quiet, metafile: true,
            stdin: { resolveDir: cwd,
                contents: held[k].map(path=>
                    `import ${JSON.stringify(path)};\n`).concat(own).join('') },
            plugins: [turned((to, lazy)=>{
                const at = layerOf.get(to) ?? Infinity;
                return at < k ? null
                    : at > k && lazy ? `./${basename(outputOf(to))}` : 'itself';
            }), ...options.plugins ?? []] });
        count(metafile);
        const text = withoutUnread(output.text);
        files.push({ from: basename(places[k]), text });
        [...text.matchAll(NAME)].forEach(([one])=>wanted.add(one));
    }
    // A file's name tells its contents for a cache by name: one stamp for the family, as each
    // file names others of it.
    const stamp = createHash('sha256').update(files.map(({ text })=>text).join(''))
        .digest('hex').slice(0, 8).toUpperCase();
    const workers = new Set(entries.map(path=>basename(path)));
    /** @type {Map<string, string>} */
    const names = new Map(files.map(({ from })=>[from, workers.has(from) ? from
        : `${from.replace(/^@(.*)@\.js$/, `${name}-$1`).replace(/-[A-Z0-9]{8}\.js$|\.js$/,
            one=>one.slice(0, -3).toLowerCase())}-${stamp}.js`]));
    /** What a layer's modules ask for later, by its number. @param {number} k */
    const laterOf = k=>[...later].filter(to=>held[k].some(path=>
        importsOf.get(path)?.some(one=>isLazy(one) && absolute(one.path) === to)));
    /**
     * The files behind a lazy import, the layers' among them, each importing those before it.
     * Only a module of a layer brings one the asker may lack, and then its guest code too.
     *
     * @param {string} module
     */
    const behind = module=>{
        const brings = paths.some(path=>path.split(sep).join('/').endsWith(`src/${module}`));
        const layered = places.map((place, k)=>[place, { bytes: 0, inputs: {}, exports: [],
            imports: [...places.slice(0, k).map(path=>({ path, kind: 'import-statement' })),
                ...(brings ? laterOf(k) : []).map(to=>
                    ({ path: outputOf(to), kind: 'dynamic-import' }))] }]);
        return chunksBehind({ outputs: { ...outputs, ...Object.fromEntries(layered) } }, module,
            Object.keys(outputs).filter(output=>workers.has(basename(output))),
            output=>names.get(basename(output)) ?? output);
    };
    const built = new Map(files.map(({ from, text })=>[(names.get(from)),
        withChunks(text, behind).replace(/(["'])\.\/([\w.$@-]+\.js)\1/g, (whole, quote, one)=>
            (names.has(one) ? `${quote}./${names.get(one)}${quote}` : whole))]));
    // A file whose one import esbuild left out as dead is nobody's.
    const reached = new Set(workers);
    for (const to of reached)
    {
        for (const [, named] of built.get(to)?.matchAll(/["']\.\/([\w.$-]+\.js)["']/g) ?? [])
        {
            reached.add(named);
        }
    }
    return new Map([...built].filter(([to])=>reached.has(to)));
}
