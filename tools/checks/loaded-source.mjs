/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How much source a thread loads: the modules its entries reach by static
 * imports, as the browser fetches and parses them unbundled (the test page),
 * their bytes, and what V8 and Blink hold of their text - one byte a character,
 * two for a file with any character above U+00FF. A dynamic `import()` is not
 * followed: it is listed with what it would add, and a thread's entry may name
 * the module it imports by a computed URL (cork, for the engine and executors).
 *
 *   node tools/checks/loaded-source.mjs [--files] [--lazy] [entry[+entry...] ...]
 *
 * With no entries it measures the engine's threads (`THREADS`). `--files`
 * lists each thread's modules by size, `--lazy` the dynamic imports.
 */

import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Parser } from 'acorn';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { wideCharacter } from './check-source-characters.mjs';

/** The threads of a run on the test page, each by the modules it starts from. */
export const THREADS = {
    'page (worker mode)': ['modules/core/test/page/game/game.js'],
    'page worker': ['modules/core/test/page/game/worker.js', 'modules/cork/src/index.js'],
    'engine worker': ['modules/core/src/host/engine.worker.js', 'modules/cork/src/index.js'],
    'process worker': ['modules/core/src/host/process.worker.js', 'modules/cork/src/index.js'],
    executor: ['modules/core/src/layers/cpu/internal/executor.worker.js',
        'modules/cork/src/index.js'],
    translator: ['modules/cork/src/runtime/translator.worker.js'],
    'translator, the Rust alone': ['modules/cork/src/runtime/translator-rust.worker.js'],
    graphics: ['modules/core/src/host/graphics.worker.js'],
    log: ['modules/core/src/host/log.worker.js'],
    unpacker: ['modules/core/src/process/unpacker.worker.js'],
};

/**
 * @typedef {Object} Module
 * @property {string} path      absolute
 * @property {number} bytes     on disk, UTF-8
 * @property {number} chars     UTF-16 code units, as a JS string holds them
 * @property {boolean} wide     a character above U+00FF: held two bytes a character
 * @property {string[]} imports static, resolved
 * @property {string[]} lazy    dynamic with a literal specifier, resolved
 * @property {string[]} builtins  node's own modules it imports, which no browser has
 */

/** @type {Map<string, Module>} */
const parsed = new Map();

/**
 * A specifier as the browser (or the test page's server, for a package by
 * name) resolves it; null for a node builtin.
 *
 * @param {string} specifier @param {string} from absolute path
 */
function resolveFrom(specifier, from){
    if (specifier.startsWith('node:'))
    {
        return null;
    }
    // Where the pages of the gates are served core's sources.
    if (specifier.startsWith('/src/'))
    {
        return resolve(REPO_ROOT, 'modules/core', specifier.slice(1));
    }
    if (specifier.startsWith('.') || specifier.startsWith('/'))
    {
        return resolve(dirname(from), specifier);
    }
    return fileURLToPath(import.meta.resolve(specifier, pathToFileURL(from).href));
}

/** @param {string} path absolute @returns {Module} */
export function moduleAt(path){
    const known = parsed.get(path);
    if (known)
    {
        return known;
    }
    const text = readFileSync(path, 'utf8');
    /** @type {string[]} */
    const imports = [];
    /** @type {string[]} */
    const lazy = [];
    /** @type {string[]} */
    const builtins = [];
    /** @type {any} */
    let tree;
    try
    {
        // A JSON module (`with { type: 'json' }`) imports nothing.
        tree = path.endsWith('.json') ? null
            : Parser.parse(text, { ecmaVersion: 'latest', sourceType: 'module' });
    }
    catch (e){
        throw new Error(`${path}: ${/** @type {Error} */ (e).message}`, { cause: e });
    }
    /** @param {any} node */
    const walk = node=>{
        if (!node || typeof node.type !== 'string')
        {
            return;
        }
        if ((node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration'
            || node.type === 'ExportNamedDeclaration') && node.source)
        {
            const at = resolveFrom(node.source.value, path);
            (at ? imports : builtins).push(at ?? node.source.value);
        }
        if (node.type === 'ImportExpression' && node.source.type === 'Literal')
        {
            const at = resolveFrom(node.source.value, path);
            if (at)
            {
                lazy.push(at);
            }
        }
        for (const value of Object.values(node))
        {
            if (Array.isArray(value))
            {
                value.forEach(walk);
            }
            else if (value && typeof value === 'object')
            {
                walk(value);
            }
        }
    };
    walk(tree);
    const module = { path, bytes: Buffer.byteLength(text), chars: text.length,
        wide: wideCharacter(text) !== null, imports, lazy, builtins };
    parsed.set(path, module);
    return module;
}

/**
 * The static closure of `entries` (absolute paths), in load order.
 *
 * @param {string[]} entries
 * @returns {Module[]}
 */
export function closure(entries){
    /** @type {Map<string, Module>} */
    const seen = new Map();
    const todo = [...entries];
    while (todo.length > 0)
    {
        const path = /** @type {string} */ (todo.shift());
        if (!seen.has(path))
        {
            const module = moduleAt(path);
            seen.set(path, module);
            todo.push(...module.imports);
        }
    }
    return [...seen.values()];
}

/**
 * The totals a thread holds of what it loads.
 *
 * @param {Module[]} modules
 */
export function weigh(modules){
    const sum = (/** @type {(one: Module) => number} */ of)=>
        modules.reduce((total, one)=>total + of(one), 0);
    return { modules: modules.length, bytes: sum(one=>one.bytes),
        held: sum(one=>one.chars * (one.wide ? 2 : 1)),
        wide: modules.filter(one=>one.wide).length,
        wideHeld: sum(one=>(one.wide ? one.chars * 2 : 0)) };
}

/** @param {number} bytes */
const mb = bytes=>`${(bytes / 1048576).toFixed(2)} MB`;

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    const given = args.filter(arg=>!arg.startsWith('--'));
    const threads = given.length > 0
        ? Object.fromEntries(given.map(arg=>[arg, arg.split('+')]))
        : THREADS;
    for (const [name, entries] of Object.entries(threads))
    {
        const modules = closure(entries.map(entry=>resolve(REPO_ROOT, entry)));
        const total = weigh(modules);
        console.log(`${name}: ${total.modules} modules, ${mb(total.bytes)} on disk, `
            + `${mb(total.held)} held as strings (${total.wide} two-byte files, `
            + `${mb(total.wideHeld)})`);
        if (args.includes('--files'))
        {
            for (const one of [...modules].sort((a, b)=>b.bytes - a.bytes))
            {
                console.log(`  ${String(one.bytes).padStart(9)}${one.wide ? ' wide' : '     '}  `
                    + relative(REPO_ROOT, one.path));
            }
        }
        if (args.includes('--lazy'))
        {
            const have = new Set(modules.map(one=>one.path));
            const targets = new Set(modules.flatMap(one=>one.lazy).filter(path=>!have.has(path)));
            for (const target of targets)
            {
                const extra = closure([target]).filter(one=>!have.has(one.path));
                console.log(`  lazy ${relative(REPO_ROOT, target)}: +${extra.length} modules, `
                    + `+${mb(weigh(extra).bytes)}`);
            }
        }
    }
}
