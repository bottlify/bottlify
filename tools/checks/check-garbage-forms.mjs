/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The forms of code that make an object for JavaScriptCore, Safari's engine, to collect, where
 * they cost. Two rules, one list of what is there already, which only shrinks:
 *
 * - in a hot folder no function pays at every call for a closure it makes only sometimes. The
 *   scope of a closure is made as the function it is written in is entered: a closure in an `if`,
 *   a `catch`, a ternary, or past an early return costs an object a call where it is never
 *   reached. ReadFile and WriteFile made 2353 of them in a thousand calls. The cure is the rare
 *   road in a function of its own. With it, `[a, b] = [b, a]`, which makes a list;
 * - a function called hundreds of times a second, by count (`hot-functions.json`, made by
 *   `run/hot-functions.mjs`), has none of the forms that make one at every call (`formOf`).
 *
 * The list, `garbage-forms-baseline.json`, is by file and function: `--write` takes off what is
 * gone; `--anew` makes it anew, for a merge of others' code or a new count; `--list` prints it,
 * what is called most first. For the first rule a function that makes others by design
 * (`FACTORY`), and an async one, are let be.
 *
 *     node tools/checks/check-garbage-forms.mjs [--write | --anew] [--list]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyze } from 'eslint-scope';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { FUNCTION, childrenOf, nameOf, treeOf } from '../lib/function-names.mjs';

const BASELINE = new URL('./garbage-forms-baseline.json', import.meta.url);
const COUNTED = new URL('./hot-functions.json', import.meta.url);
/** Where a function may be called for every call, draw, block or turn of the program's. */
const HOT = ['modules/core/src/layers/{memory,cpu,bridge,kernel,filesystem,graphics,audio}',
    'modules/core/src/layers/win32/{common,kernel32,ntdll,msvcrt,gdi32,user32}',
    // The engine's own loop, its waits and what it is fed by.
    'modules/core/src/app.js', 'modules/core/src/{process,host}',
    'modules/core/src/system', 'modules/cork/src/emit', 'modules/cork/src/runtime',
    'modules/cork/src/wasm'];
const ADVICE = 'a form that makes an object at every call: put a rare road into a function of its'
    + ' own, use a third variable, an index loop, a shared constant, or read by characters';
const NOT_SHIPPED = /\.(?:i?test|fixture|setup|preload)\.js$|\/testing\/|\.x(?:86|64)\.js$/;
/** A function called to make the functions it holds, by its name. */
const FACTORY = /^(?:create|open|make|build|install|register|place|define|start)/;
/** The children of a node that are not always reached when it is. @type {Record<string, string[]>} */
const SOMETIMES = { IfStatement: ['consequent', 'alternate'], LogicalExpression: ['right'],
    ConditionalExpression: ['consequent', 'alternate'], SwitchCase: ['consequent', 'test'],
    TryStatement: ['handler'], AssignmentPattern: ['right'] };

/**
 * A form that makes an object each time it is reached, by what WebKitGTK 2.52.6 gives it: a
 * regular expression 80 to 95 bytes a use, a map walked by its entries 98 to 206, a list or an
 * object spread 31 to 48, a closure 31, a default object 63 until the code is optimised.
 *
 * @param {any} node @param {Set<string>} tables  the names a Set or a Map of the file has
 * @returns {string | null}
 */
function formOf(node, tables){
    const { parent } = node;
    switch (node.type)
    {
        case 'Literal':
            return node.regex ? 'a regular expression' : null;
        case 'AssignmentPattern':
            return /^(?:Object|Array)Expression$/.test(node.right.type) ? 'a default made' : null;
        case 'SpreadElement':
            return 'a list or an object spread';
        case 'RestElement':
            return parent.type === 'ArrayPattern' ? null : 'the rest gathered';
        case 'ForOfStatement':
            return (node.left.declarations?.[0].id ?? node.left).type === 'ArrayPattern'
                || WALKS.has(node.right.callee?.property?.name) ? 'a table walked' : null;
        case 'ArrowFunctionExpression':
        case 'FunctionExpression':
            return parent.type === 'CallExpression' ? 'a closure given' : null;
        case 'CallExpression':
            return node.callee.property?.name === 'delete' && node.arguments.length === 1
                && tables.has(node.callee.object.name) ? 'a table whose keys come and go' : null;
        default:
            return null;
    }
}
/** What walks a table by an iterator made for it. */
const WALKS = new Set(['keys', 'values', 'entries']);

/**
 * The forms that make an object at each call of a hot function, or each past its first return: a
 * branch is let be, as the count says nothing of it.
 *
 * @param {string} text @param {Set<string>} hot  its hot functions, by name
 * @returns {{ line: number, what: string }[]}
 */
export function hotForms(text, hot){
    /** @type {{ line: number, what: string }[]} */
    const found = [];
    /** @type {Set<string>} */
    const tables = new Set();
    const visit = (/** @type {any} */ node, /** @type {any} */ within)=>{
        const form = within && formOf(node, tables);
        if (form && hot.has(nameOf(within)) && !branched(node, within))
        {
            found.push({ line: node.loc.start.line, what: `${nameOf(within)}: ${form}` });
        }
        const inner = FUNCTION.test(node.type) ? node : within;
        childrenOf(node).forEach(child=>visit(child, inner));
    };
    const tree = treeOf(text);
    const note = (/** @type {any} */ node)=>{
        if (node.type === 'VariableDeclarator' && node.init?.type === 'NewExpression'
            && ['Set', 'Map'].includes(node.init.callee.name))
        {
            tables.add(node.id.name);
        }
        childrenOf(node).forEach(note);
    };
    note(tree);
    visit(tree, null);
    return found;
}

/**
 * Whether a function's own statements in `node` return, those of one in it left out.
 * @param {any} node @returns {boolean} */
const returns = node=>{
    if (node === null || typeof node !== 'object' || FUNCTION.test(node.type ?? ''))
    {
        return false;
    }
    return node.type === 'ReturnStatement' || Object.entries(node).some(([key, value])=>
        key !== 'parent' && (Array.isArray(value) ? value.some(returns)
            : typeof value?.type === 'string' && returns(value)));
};

/** Whether `inner`, somewhere in `outer`, is on a branch of it. @param {any} inner @param {any} outer */
const branched = (inner, outer)=>{
    for (let at = inner; at !== outer; at = at.parent)
    {
        if (SOMETIMES[at.parent.type]?.some(key=>[at.parent[key]].flat().includes(at)))
        {
            return true;
        }
    }
    return false;
};

/** Whether `inner`, somewhere in `outer`, is not reached at every call of it. @param {any} inner @param {any} outer */
function sometimes(inner, outer){
    if (branched(inner, outer))
    {
        return true;
    }
    for (let at = inner; at !== outer; at = at.parent)
    {
        const { parent } = at;
        if (parent.type === 'BlockStatement'
            && parent.body.slice(0, parent.body.indexOf(at)).some(returns))
        {
            return true;
        }
    }
    return false;
}

/**
 * The functions of a source that are given a scope for closures they make only sometimes, and the
 * places two variables change over by a list.
 *
 * @param {string} text @returns {{ line: number, what: string }[]}
 */
export function rareClosures(text){
    const tree = treeOf(text);
    /** @type {{ line: number, what: string }[]} */
    const found = [];
    const visit = (/** @type {any} */ node)=>{
        if (node.type === 'AssignmentExpression' && node.left.type === 'ArrayPattern'
            && node.right.type === 'ArrayExpression')
        {
            found.push({ line: node.loc.start.line, what: 'a list to change over' });
        }
        childrenOf(node).forEach(visit);
    };
    visit(tree);
    for (const scope of analyze(tree, { ecmaVersion: 2024, sourceType: 'module' }).scopes)
    {
        const block = /** @type {any} */ (scope.block);
        if (scope.type !== 'function' || block.async || block.generator
            || FACTORY.test(nameOf(block).split('.').at(-1) ?? ''))
        {
            continue;
        }
        /** The closures written in this function that catch a variable of it. @type {Set<any>} */
        const closures = new Set();
        for (const { defs, references } of scope.variables)
        {
            for (const { identifier } of defs.length > 0 ? references : [])
            {
                let closure = null;
                for (let at = /** @type {any} */ (identifier).parent; at !== block; at = at.parent)
                {
                    closure = FUNCTION.test(at.type) ? at : closure;
                }
                closures.add(closure);
            }
        }
        closures.delete(null);
        if (closures.size > 0 && [...closures].every(one=>sometimes(one, block)))
        {
            found.push({ line: block.loc.start.line, what: nameOf(block) });
        }
    }
    return found.sort((a, b)=>a.line - b.line);
}

/**
 * What a file has over its list, and what of the list is gone.
 *
 * @param {string[]} now @param {string[]} [listed]
 */
export function against(now, listed = []){
    const left = [...listed];
    const over = now.filter(one=>{
        const at = left.indexOf(one);
        return at < 0 || left.splice(at, 1).length === 0;
    });
    return { over, gone: left };
}

if (isMain(import.meta.url))
{
    const shipped = (/** @type {string[]} */ where)=>execFileSync('git', ['ls-files', '--',
        ...where], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
        .filter(path=>path.endsWith('.js') && !NOT_SHIPPED.test(path));
    const inHotFolder = new Set(shipped(HOT.flatMap(where=>{
        const [, before, names] = /^(.*)\{(.*)\}$/.exec(where) ?? [];
        return names ? names.split(',').map(name=>`${before}${name}`) : [where];
    })));
    /** @type {Record<string, string[]>} */
    const listed = JSON.parse(readFileSync(BASELINE, 'utf8'));
    /** The calls a second of each hot function. @type {Record<string, Record<string, number>>} */
    const counted = JSON.parse(readFileSync(COUNTED, 'utf8'));
    const files = [...inHotFolder].concat(shipped(Object.keys(counted))
        .filter(file=>!inHotFolder.has(file)));
    const moved = Object.keys(counted).filter(file=>!files.includes(file));
    if (moved.length > 0)
    {
        console.error(`check-garbage-forms: the count names files that are gone, make it anew (${
            'node tools/run/hot-functions.mjs --write'}):\n  ${moved.join('\n  ')}`);
        process.exit(1);
    }
    /** @type {Record<string, string[]>} */
    const kept = {};
    /** @type {string[]} */
    const wrong = [];
    const anew = process.argv.includes('--anew');
    /** @type {{ often: number, text: string }[]} */
    const weighed = [];
    let [all, gone] = [0, 0];
    for (const file of files)
    {
        const text = readFileSync(join(REPO_ROOT, file), 'utf8');
        const found = (inHotFolder.has(file) ? rareClosures(text) : [])
            .concat(hotForms(text, new Set(Object.keys(counted[file] ?? {}))));
        const compared = against(found.map(one=>one.what),
            anew ? found.map(one=>one.what) : listed[file]);
        const names = [...compared.over];
        for (const { line, what } of found)
        {
            // A scope's place is the function's own name, a form's is before the colon.
            weighed.push({ often: counted[file]?.[what.split(': ')[0]] ?? 0,
                text: `${file}:${line} ${what}` });
            if (names.includes(what))
            {
                wrong.push(`${file}:${line} ${what}`);
            }
        }
        all += found.length;
        gone += compared.gone.length;
        const still = (anew ? found.map(one=>one.what) : listed[file] ?? []).filter(one=>{
            const at = compared.gone.indexOf(one);
            return at < 0 || compared.gone.splice(at, 1).length === 0;
        });
        if (still.length > 0)
        {
            kept[file] = still.sort();
        }
    }
    if (process.argv.includes('--list'))
    {
        for (const { often, text } of weighed.sort((a, b)=>b.often - a.often))
        {
            console.log(`${String(often).padStart(8)} ${text}`);
        }
    }
    if (files.length === 0 || wrong.length > 0)
    {
        console.error(files.length === 0 ? 'check-garbage-forms: found no module to read'
            : `check-garbage-forms: ${ADVICE}:\n  ${wrong.join('\n  ')}`);
        process.exit(1);
    }
    if (anew || process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify(kept, null, 1)}\n`);
    }
    console.log(`check-garbage-forms: ${files.length} modules, ${all} places listed, none more${
        gone > 0 ? `; ${gone} gone, take them off with --write` : ''}`);
}
