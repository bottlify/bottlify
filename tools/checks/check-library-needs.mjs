#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every library a library's functions call at once is one it declares.
 *
 * A library's code is brought when a process first loads it, together with
 * what it `needs` (win32's `library-code.js`); a function of another library
 * reached in the middle of a call cannot be waited for, and one not brought is
 * an error only on the run that gets there. So each `libraries['X.dll']` in the
 * win32 module is followed from the library whose maker reaches it, through
 * the module's own variables, and must be in that library's needs, or theirs.
 * One reached from what every process has can be in nobody's needs, and one
 * reached by a name in a variable can be told by nobody: both are refused.
 * Where the caller names it (`reached('A.dll', ...)`), the names its own files
 * ask for are read there and must be among those listed.
 *
 *   node tools/checks/check-library-needs.mjs [--list]
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Parser } from 'acorn';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { LIBRARY_CODE } from '../../modules/core/src/layers/win32/library-code.js';

const LAYER = join(REPO_ROOT, 'modules/core/src/layers/win32');
/** The module's helper for a library named by its caller: the names it may be are listed. */
const BY_NAME = 'reached';

/** @param {any} node @returns {[any, string][]} */
const childrenOf = node=>Object.entries(node).flatMap(([key, value])=>
    (Array.isArray(value) ? value : [value]).filter(each=>typeof each?.type === 'string')
        .map(each=>/** @type {[any, string]} */ ([each, key])));

/** @param {string} text */
const parse = text=>/** @type {any} */ (Parser.parse(text,
    { ecmaVersion: 'latest', sourceType: 'module', locations: true }));

/**
 * What of the libraries a module's makers and the rest of it reach.
 *
 * @param {string} text
 * @returns {{ from: string, reached: string | null, line: number, listed?: boolean }[]}
 *     `from` a library's name, '' for what every process has; `reached` null for a name in a
 *     variable; `listed` one named to `reached()`
 */
export function references(text){
    /** The variables of the module's outer functions, by name. @type {Map<string, any>} */
    const variables = new Map();
    /** @type {{ from: string, node: any }[]} */
    const makers = [];
    /** @type {Set<any>} */
    const made = new Set();
    /** @param {any} node @param {number} depth  Of functions. */
    const survey = (node, depth)=>{
        const inner = /Function/.test(node.type) ? depth + 1 : depth;
        if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init
            && depth <= 2 && node.id.name !== BY_NAME)
        {
            variables.set(node.id.name, node.init);
        }
        if (node.type === 'CallExpression')
        {
            const callee = text.slice(node.callee.start, node.callee.end);
            if ((callee === 'lazyLibraries.define' || callee === 'lazyLibraries.serve')
                && node.arguments[0].type === 'Literal')
            {
                makers.push({ from: node.arguments[0].value, node: node.arguments[1] });
            }
            if (callee === 'lazyLibraries.patch')
            {
                makers.push({ from: node.arguments[0].value, node: node.arguments[1] });
            }
            if (callee === 'defineAll' && node.arguments[0].type === 'ObjectExpression')
            {
                for (const each of node.arguments[0].properties)
                {
                    if (each.type === 'Property')
                    {
                        makers.push({ from: each.key.value, node: each.value });
                    }
                }
            }
        }
        for (const [child] of childrenOf(node))
        {
            survey(child, inner);
        }
    };
    const program = parse(text);
    survey(program, 0);
    makers.forEach(({ node })=>made.add(node));

    /** @type {Map<string, { reached: string | null, line: number, listed?: boolean }[]>} */
    const found = new Map();
    /** @param {any} top @param {Set<string>} seen  Variables followed already. */
    const reachedFrom = (top, seen)=>{
        /** @type {Map<string, { reached: string | null, line: number, listed?: boolean }>} */
        const reached = new Map();
        /** @param {any} node @param {string} key @param {any} parent */
        const walk = (node, key, parent)=>{
            if (node !== top && made.has(node))
            {
                return;
            }
            // A variable's value is followed from who names it, not from where it stands.
            if (node.type === 'VariableDeclarator' && (node.id.name === BY_NAME
                || (node.init && variables.get(node.id.name) === node.init)))
            {
                return;
            }
            // `delete libraries['X.dll']` reads nothing.
            if (node.type === 'UnaryExpression' && node.operator === 'delete')
            {
                return;
            }
            if (node.type === 'CallExpression' && node.callee.name === BY_NAME)
            {
                for (const each of node.arguments)
                {
                    reached.set(`${each.value} listed`,
                        { reached: each.value, line: node.loc.start.line, listed: true });
                }
            }
            if (node.type === 'MemberExpression' && node.object.name === 'libraries'
                && node.computed)
            {
                const name = node.property.type === 'Literal' ? node.property.value : null;
                const line = node.loc.start.line;
                reached.set(`${name}`, { reached: name, line });
            }
            if (node.type === 'Identifier' && variables.has(node.name) && !seen.has(node.name)
                && !(parent?.type === 'MemberExpression' && key === 'property' && !parent.computed)
                && !(parent?.type === 'Property' && key === 'key' && !parent.shorthand)
                && variables.get(node.name) !== top)
            {
                seen.add(node.name);
                for (const each of reachedFrom(variables.get(node.name), seen))
                {
                    reached.set(`${each.reached}${each.listed ? ' listed' : ''}`, each);
                }
            }
            for (const [child, at] of childrenOf(node))
            {
                walk(child, at, node);
            }
        };
        walk(top, '', null);
        return [...reached.values()];
    };
    for (const { from, node } of makers)
    {
        found.set(from, [...found.get(from) ?? [], ...reachedFrom(node, new Set())]);
    }
    found.set('', reachedFrom(program, new Set([BY_NAME])));
    return [...found].flatMap(([from, all])=>all.map(each=>({ from, ...each })));
}

/**
 * The references no library's needs cover.
 *
 * @param {ReturnType<typeof references>} all
 * @param {Readonly<Record<string, { needs?: readonly string[] }>>} code
 * @returns {string[]}
 */
export function undeclared(all, code){
    /** @param {string} name */
    const brought = name=>{
        const with_ = new Set([name]);
        for (const each of with_)
        {
            (code[each]?.needs ?? []).forEach(need=>with_.add(need));
        }
        return with_;
    };
    return all.filter(({ from, reached })=>reached === null
        || (Object.hasOwn(code, reached) && !brought(from).has(reached)))
        .map(({ from, reached, line })=>`${line}: ${from || 'what every process has'} reaches `
            + `${reached ?? 'a library by a name in a variable'}`);
}

/** How a library's own files ask for another at once: `host.library('X.dll')` and its kin. */
const ASKED = /\b(?:library|system|call|exports)(?:\?\.)?\(\s*'([\w.]+\.(?:dll|drv))'/gi;

/**
 * The libraries each library's own files ask for by name and its maker does
 * not reach.
 *
 * @param {ReturnType<typeof references>} all
 * @param {{ library: string, file: string, text: string }[]} files
 * @returns {string[]}
 */
export function unlisted(all, files){
    // Of a maker that lists what its files may name, the list is what counts.
    const lists = new Set(all.filter(({ listed })=>listed).map(({ from })=>from));
    const reached = new Set(all.filter(({ from, listed })=>listed || !lists.has(from))
        .map(({ from, reached: name })=>`${from}:${name}`));
    return files.flatMap(({ library, file, text })=>[...new Set([...text.matchAll(ASKED)]
        .map(([, name])=>name))].filter(name=>!reached.has(`${library}:${name}`))
        .map(name=>`${file}: ${library} asks for ${name}, which its maker does not reach`));
}

/** The files of the folders each library's code is in. */
function ownFiles(){
    const code = readFileSync(join(LAYER, 'library-code.js'), 'utf8');
    return [...code.matchAll(/^ {4}'([^']+)': \{([\s\S]*?)^ {4}\},$/gm)].flatMap(([, library, body])=>
        [...new Set([...body.matchAll(/import\('\.\/(\w+)\//g)].map(([, folder])=>folder))]
            // Written for every library that asks COM or the sockets for something.
            .filter(folder=>folder.toLowerCase() === library.toLowerCase().replace(/\.\w+$/, ''))
            .flatMap(folder=>readdirSync(join(LAYER, folder))
                .filter(file=>file.endsWith('.js') && !/\.(test|itest|fixture)\.js$/.test(file))
                .map(file=>({ library, file: `${folder}/${file}`,
                    text: readFileSync(join(LAYER, folder, file), 'utf8') }))));
}

if (isMain(import.meta.url))
{
    const all = references(readFileSync(join(LAYER, 'module.js'), 'utf8'));
    const faults = [...undeclared(all, LIBRARY_CODE), ...unlisted(all, ownFiles())];
    if (process.argv.includes('--list'))
    {
        console.log(JSON.stringify(all));
    }
    if (faults.length > 0)
    {
        console.error('check-library-needs: a library reached at once that nothing brings'
            + ` (needs, in library-code.js):\n  ${faults.join('\n  ')}`);
        process.exit(1);
    }
    console.log(`check-library-needs: ${all.length} references declared`);
}
