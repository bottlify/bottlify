/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call that has waited does not ask whose it is. After an `await`, or in what is handed to
 * `then`, the thread on the processor is another or none, so `currentThread()`, `callerThread()`
 * and another function's `handler(...)`, which asks them, answer for the wrong one: LdrLoadDll's
 * second folder ran a library's DllMain on a stranger's stack. The thread is taken before the
 * wait and handed on, or what follows is `afterWait`'s (`win32/after-wait.js`).
 *
 * Followed through the functions of the same file that the code after the wait calls, and told by
 * the call there: a `fail` of a file used after ten waits is ten places. What is there already is
 * in `caller-after-wait-baseline.json`, by file and function, and only shrinks; an error code set
 * so is none of it, as a thread then reads another's, and stays at none.
 * What it cannot see: a call into another file, nor a function handed to one.
 *
 *     node tools/checks/check-caller-after-wait.mjs [--write] [--list]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyze } from 'eslint-scope';
import * as espree from 'espree';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const BASELINE = new URL('./caller-after-wait-baseline.json', import.meta.url);
const SHIPPED = ['modules/core/src/layers', 'modules/core/src/process'];
const NOT_SHIPPED = /\.(?:i?test|fixture|setup)\.js$|\.x(?:86|64)\.js$|\.calls\.js$/;
const FUNCTION = /Function/;
const LOOP = /^(?:For|While|DoWhile)/;
const ASKS = new Set(['currentThread', 'callerThread', 'setLastError', 'setError', 'errno', 'teb']);
/** What names the caller for the function it is handed. */
const NAMES_CALLER = 'answering';
const CONTINUES = new Set(['then', 'catch', 'finally']);
/** A place that sets a thread's error code; OpenGL's `setError` is its context's. */
const SETS_ERROR = /\/win32\/.*\b(?:setLastError|setError|errno)\b/;

/** @param {any} node @returns {any[]} */
const childrenOf = node=>Object.entries(node).filter(([key])=>key !== 'parent')
    .flatMap(([, value])=>[value].flat()).filter(child=>typeof child?.type === 'string');

/** The name a call is made by: `f()`, `a.f()`, `a?.f?.()`. @param {any} call */
const calledName = call=>call.callee.property?.name ?? call.callee.name ?? '';

/** @param {any} node */
const nameOf = node=>node.id?.name ?? node.parent?.id?.name ?? node.parent?.key?.name
    ?? node.parent?.key?.value ?? node.parent?.left?.property?.name ?? '(anonymous)';

/**
 * The places of a source that ask after a wait whose call it is.
 *
 * @param {string} text @returns {{ line: number, what: string, within: string }[]}
 */
export function askedAfterWait(text){
    /** Its nodes are read by their fields, whatever their type. @type {any} */
    const tree = espree.parse(text, { ecmaVersion: 'latest', sourceType: 'module', range: true,
        loc: true });
    const scopes = analyze(tree, { ecmaVersion: 2022, sourceType: 'module' });
    /** Each name's use to what it is. @type {Map<any, any>} */
    const definitions = new Map();
    for (const scope of scopes.scopes)
    {
        for (const { identifier, resolved } of scope.references)
        {
            const [made] = resolved?.defs ?? [];
            // What a parameter is given is not known: its definition is the function it is of.
            definitions.set(identifier, made?.type === 'Variable' ? made.node.init
                : made?.type === 'Parameter' ? undefined : made?.node);
        }
    }
    /** @param {any} node */
    const meaning = node=>(node?.type === 'Identifier' ? definitions.get(node) : node);
    /** @type {Map<string, { line: number, what: string, within: string }>} */
    const found = new Map();
    /** What each function asks as it runs, itself or through those it calls: where, in words.
     * @type {Map<any, Set<string>>} */
    const asked = new Map();
    /** @param {any} call @returns {Set<string>} */
    const askedBy = call=>{
        const what = calledName(call);
        if (ASKS.has(what) || what === 'handler' && call.callee.type === 'MemberExpression')
        {
            return new Set([what]);
        }
        const fn = meaning(call.callee);
        if (!fn || !FUNCTION.test(fn.type))
        {
            return new Set();
        }
        const known = asked.get(fn);
        if (known !== undefined)
        {
            return known;
        }
        /** @type {Set<string>} */
        const all = new Set();
        asked.set(fn, all);
        callsIn(fn.body, one=>askedBy(one).forEach(each=>all.add(each)));
        return all;
    };
    /** Each call that runs as `node` does. @param {any} node @param {(call: any) => void} each */
    const callsIn = (node, each)=>{
        if (FUNCTION.test(node.type) || node.type === 'CallExpression'
            && calledName(node) === NAMES_CALLER)
        {
            // Made here, it runs when it is called, or handed to a call.
            return;
        }
        node.type === 'CallExpression' && each(node);
        for (const child of childrenOf(node))
        {
            callsIn(child, each);
        }
    };
    /** What runs after a wait, in the function `fn`: each call there that asks, by its place.
     * @param {any} node @param {any} fn */
    const waited = (node, fn)=>callsIn(node, call=>{
        const asks = askedBy(call);
        if (asks.size > 0)
        {
            const by = calledName(call);
            found.set(`${call.range}`, { line: call.loc.start.line, within: nameOf(fn),
                what: asks.has(by) ? by : `${by} (${[...asks].sort().join(', ')})` });
        }
    });
    /** @type {Set<any>} */
    const followed = new Set();
    /** A function that runs after a wait. @param {any} fn */
    const follow = fn=>{
        if (fn && FUNCTION.test(fn.type) && !followed.has(fn))
        {
            followed.add(fn);
            waited(fn.body, fn);
        }
    };
    /** @param {any} node @param {any} parent @param {any} fn */
    const walk = (node, parent, fn)=>{
        node.parent = parent;
        if (node.type === 'CallExpression' && CONTINUES.has(node.callee.property?.name))
        {
            node.arguments.forEach((/** @type {any} */ one)=>continued.push(meaning(one)));
        }
        if (node.type === 'ObjectExpression' && parent.type !== 'ArrowFunctionExpression')
        {
            // A library told who called and not how to go on as them drops the caller unsaid.
            const names = node.properties.map((/** @type {any} */ one)=>one.key?.name);
            if (names.includes('callerThread') && !names.includes(NAMES_CALLER))
            {
                found.set(`${node.range}`, { line: node.loc.start.line, what: 'callerThread alone',
                    within: nameOf(node) });
            }
        }
        if (node.type === 'AwaitExpression' && fn)
        {
            // A wait in a loop comes before all of its next round.
            let from = node.range[1];
            for (let at = parent; at !== fn; at = at.parent)
            {
                from = LOOP.test(at.type) ? at.body.range[0] : from;
            }
            waits.set(fn, Math.min(waits.get(fn) ?? Infinity, from));
        }
        for (const child of childrenOf(node))
        {
            walk(child, node, FUNCTION.test(node.type) ? node : fn);
        }
    };
    /** @type {any[]} */
    const continued = [];
    /** Each async function to where its first wait ends. @type {Map<any, number>} */
    const waits = new Map();
    walk(tree, null, null);
    continued.forEach(follow);
    for (const [fn, from] of waits)
    {
        /** @param {any} node */
        const past = node=>{
            if (node.range[0] >= from)
            {
                waited(node, fn);
            }
            else if (!FUNCTION.test(node.type) && node.range[1] > from)
            {
                childrenOf(node).forEach(past);
            }
        };
        childrenOf(fn.body).forEach(past);
    }
    return [...found.values()].sort((one, other)=>one.line - other.line);
}

/** @returns {Record<string, number>} */
function current(list = false){
    /** @type {Record<string, number>} */
    const places = {};
    const files = execFileSync('git', ['ls-files', '--', ...SHIPPED],
        { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n')
        .filter(file=>file.endsWith('.js') && !NOT_SHIPPED.test(file));
    for (const file of files)
    {
        for (const { line, what, within } of askedAfterWait(
            readFileSync(join(REPO_ROOT, file), 'utf8')))
        {
            const key = `${file} ${within} ${what}`;
            places[key] = (places[key] ?? 0) + 1;
            if (list)
            {
                process.stdout.write(`${file}:${line} ${within}: ${what}()\n`);
            }
        }
    }
    return places;
}

function main(){
    const places = current(process.argv.includes('--list'));
    if (process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify(places, null, 1)}\n`);
    }
    const allowed = JSON.parse(readFileSync(BASELINE, 'utf8'));
    const more = Object.keys(places).filter(key=>SETS_ERROR.test(key)
        || places[key] > (allowed[key] ?? 0));
    const fewer = Object.keys(allowed).filter(key=>(places[key] ?? 0) < allowed[key]);
    const total = Object.values(places).reduce((sum, count)=>sum + count, 0);
    process.stdout.write(more.length > 0
        ? 'check-caller-after-wait: asks after a wait whose call it is; take the thread before it,'
            + ` or go on by afterWait:\n${more.map(key=>`  ${key}\n`).join('')}`
        : fewer.length > 0 ? `check-caller-after-wait: ${fewer.length} gone, take them off with`
            + ` --write:\n${fewer.map(key=>`  ${key}\n`).join('')}`
            : `check-caller-after-wait: ${total} places listed, none more\n`);
    process.exitCode = more.length + fewer.length > 0 ? 1 : 0;
}

if (isMain(import.meta.url))
{
    main();
}
