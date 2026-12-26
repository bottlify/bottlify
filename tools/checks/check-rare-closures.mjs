/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No function pays at every call for a closure it makes only sometimes. JavaScriptCore, Safari's
 * engine, makes the scope of a closure as the function it is written in is entered: a closure in
 * an `if`, a `catch`, a ternary, or past an early return costs an object a call where it is never
 * reached. ReadFile and WriteFile made 2353 of them in a thousand calls. The cure is the rare road
 * in a function of its own. With it, what a call makes only to take apart: `[a, b] = [b, a]`,
 * `let [a, b] = [x, y]`, and an empty default (`options = {}`), made at each call without one.
 *
 * What is there already is in `rare-closures-baseline.json`, by file and function, and only
 * shrinks: `--write` takes off what is gone; `--anew` makes it anew, for a merge of others' code.
 * A function that makes others by design (`FACTORY`), and an async one, are let be.
 *
 *     node tools/checks/check-rare-closures.mjs [--write | --anew] [--list]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyze } from 'eslint-scope';
import * as espree from 'espree';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const BASELINE = new URL('./rare-closures-baseline.json', import.meta.url);
/** Where a function may be called for every call, draw, block or turn of the program's. */
export const HOT = ['modules/core/src/layers/{memory,cpu,bridge,kernel,filesystem,graphics,audio}',
    'modules/core/src/layers/win32/{common,kernel32,ntdll,msvcrt,gdi32,user32}',
    // The engine's own loop, its waits and what it is fed by.
    'modules/core/src/app.js', 'modules/core/src/{process,host}',
    'modules/core/src/system', 'modules/cork/src/emit', 'modules/cork/src/runtime',
    'modules/cork/src/wasm'];
const ADVICE = 'a scope made at every call for a closure made only sometimes, a list to set'
    + ' variables from, or an empty default: put the rare road into a function of its own, set the'
    + ' variables one by one, make the default once';
export const NOT_SHIPPED = /\.(?:i?test|fixture|setup|preload)\.js$|\/testing\/|\.x(?:86|64)\.js$/;
/** A function called to make the functions it holds, by its name. */
const FACTORY = /^(?:create|open|make|build|install|register|place|define|start)/;
const FUNCTION = /Function/;
const ARROW = 'ArrowFunctionExpression';
/** The children of a node that are not always reached when it is. @type {Record<string, string[]>} */
const SOMETIMES = { IfStatement: ['consequent', 'alternate'], LogicalExpression: ['right'],
    ConditionalExpression: ['consequent', 'alternate'], SwitchCase: ['consequent', 'test'],
    TryStatement: ['handler'], AssignmentPattern: ['right'] };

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

/** Whether `inner`, somewhere in `outer`, is not reached at every call of it. @param {any} inner @param {any} outer */
function sometimes(inner, outer){
    for (let at = inner; at !== outer; at = at.parent)
    {
        const { parent } = at;
        if (SOMETIMES[parent.type]?.some(key=>[parent[key]].flat().includes(at)))
        {
            return true;
        }
        if (parent.type === 'BlockStatement'
            && parent.body.slice(0, parent.body.indexOf(at)).some(returns))
        {
            return true;
        }
    }
    return false;
}

/** @param {any} node */
const isEmpty = node=>node.type === 'ObjectExpression' && node.properties.length === 0
    || node.type === 'ArrayExpression' && node.elements.length === 0;

/**
 * A list or an empty object a call makes only to take apart: what it is, null where it is none.
 * What a module makes as it loads, or a function that makes others, is made once.
 *
 * @param {any} node @returns {string | null}
 */
function madeEachCall(node){
    if (node.type === 'AssignmentExpression' && node.left.type === 'ArrayPattern'
        && node.right.type === 'ArrayExpression')
    {
        return 'a list to change over';
    }
    const list = node.type === 'VariableDeclarator' && node.id.type === 'ArrayPattern'
        && node.init?.type === 'ArrayExpression';
    const spare = node.type === 'AssignmentPattern' && isEmpty(node.right);
    if (!list && !spare)
    {
        return null;
    }
    let owner = node.parent;
    while (owner !== null && !FUNCTION.test(owner.type))
    {
        owner = owner.parent;
    }
    return owner === null || FACTORY.test(nameOf(owner)) ? null
        : list ? 'a list to set variables from' : `an empty default of ${nameOf(owner)}`;
}

/** @param {any} node */
const nameOf = node=>node.id?.name ?? node.parent?.id?.name ?? node.parent?.key?.name
    ?? node.parent?.left?.property?.name ?? node.parent?.left?.name ?? '(anonymous)';

/**
 * The functions of a source that are given a scope for closures they make only sometimes, and
 * what their calls make to take apart (`madeEachCall`).
 *
 * @param {string} text @returns {{ line: number, what: string }[]}
 */
export function rareClosures(text){
    /** Its nodes are read by their fields, whatever their type. @type {any} */
    const tree = espree.parse(text, { ecmaVersion: 'latest', sourceType: 'module', range: true,
        loc: true });
    /** @type {{ line: number, what: string }[]} */
    const found = [];
    /** The outermost arrows in a function that read its `this`. @type {Map<any, Set<any>>} */
    const caughtThis = new Map();
    /** @param {any} node */
    const noteThis = node=>{
        let arrow = null;
        let owner = node.parent;
        while (owner !== null && (!FUNCTION.test(owner.type) || owner.type === ARROW))
        {
            arrow = owner.type === ARROW ? owner : arrow;
            owner = owner.parent;
        }
        if (owner !== null && arrow !== null)
        {
            caughtThis.set(owner, (caughtThis.get(owner) ?? new Set()).add(arrow));
        }
    };
    /** @param {any} node @param {any} parent */
    const link = (node, parent)=>{
        node.parent = parent;
        node.type === 'ThisExpression' && noteThis(node);
        const what = madeEachCall(node);
        if (what !== null)
        {
            found.push({ line: node.loc.start.line, what });
        }
        for (const [key, value] of Object.entries(node))
        {
            for (const child of key === 'parent' ? [] : [value].flat())
            {
                if (typeof child?.type === 'string' && child.loc)
                {
                    link(child, node);
                }
            }
        }
    };
    link(tree, null);
    for (const scope of analyze(tree, { ecmaVersion: 2024, sourceType: 'module' }).scopes)
    {
        const block = /** @type {any} */ (scope.block);
        if (scope.type !== 'function' || block.async || block.generator
            || FACTORY.test(nameOf(block)))
        {
            continue;
        }
        /** The closures written in this function that catch a variable of it, or its `this`.
         * @type {Set<any>} */
        const closures = new Set(caughtThis.get(block));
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
    const files = execFileSync('git', ['ls-files', '--', ...HOT.flatMap(where=>{
        const [, before, names] = /^(.*)\{(.*)\}$/.exec(where) ?? [];
        return names ? names.split(',').map(name=>`${before}${name}`) : [where];
    })], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
        .filter(path=>path.endsWith('.js') && !NOT_SHIPPED.test(path));
    /** @type {Record<string, string[]>} */
    const listed = JSON.parse(readFileSync(BASELINE, 'utf8'));
    /** @type {Record<string, string[]>} */
    const kept = {};
    /** @type {string[]} */
    const wrong = [];
    const anew = process.argv.includes('--anew');
    let [all, gone] = [0, 0];
    for (const file of files)
    {
        const found = rareClosures(readFileSync(join(REPO_ROOT, file), 'utf8'));
        const compared = against(found.map(one=>one.what),
            anew ? found.map(one=>one.what) : listed[file]);
        const names = [...compared.over];
        for (const { line, what } of found)
        {
            if (process.argv.includes('--list'))
            {
                console.log(`${file}:${line} ${what}`);
            }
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
    if (files.length === 0 || wrong.length > 0)
    {
        console.error(files.length === 0 ? 'check-rare-closures: found no module to read'
            : `check-rare-closures: ${ADVICE}:\n  ${wrong.join('\n  ')}`);
        process.exit(1);
    }
    if (anew || process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify(kept, null, 1)}\n`);
    }
    console.log(`check-rare-closures: ${files.length} modules, ${all} places listed, none more${
        gone > 0 ? `; ${gone} gone, take them off with --write` : ''}`);
}
