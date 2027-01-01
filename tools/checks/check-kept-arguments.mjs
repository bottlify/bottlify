/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No async function gives a parameter another value to let go of what it was handed, where V8
 * keeps that all the same. A function whose parameters are plain names has one place for each.
 * One with a default, a rest or a pattern among them, or that asks `arguments`, keeps the values
 * it was called with beside its variables, and an async one has them for as long as it waits: the
 * program's file was held all through a run by `start(options, canvas, pictures = null)`, which
 * gave `options` another value before its first wait. The cure is plain names, a default set in the
 * body, or the thing handed over in an object it can be taken out of (`lendingFile`).
 *
 *     node tools/checks/check-kept-arguments.mjs
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as espree from 'espree';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const NOT_SHIPPED = /\.(?:i?test|fixture|setup|preload)\.js$|\/testing\/|\.x(?:86|64)\.js$/;
const FUNCTION = /Function/;

/** The nodes of a function's own, those of functions in it left out but for arrows' `arguments`.
 * @param {any} node @param {(node: any, inner: boolean) => void} told @param {boolean} [inner] */
function walk(node, told, inner = false){
    for (const [key, value] of Object.entries(node))
    {
        for (const one of key === 'parent' ? [] : [value].flat())
        {
            if (typeof one?.type !== 'string' || FUNCTION.test(one.type)
                && one.type !== 'ArrowFunctionExpression')
            {
                continue;
            }
            const within = inner || FUNCTION.test(one.type);
            told(one, within);
            walk(one, told, within);
        }
    }
}

/** The names a parameter gives. @param {any} node @returns {string[]} */
const namesOf = node=>node === null ? [] : node.type === 'Identifier' ? [node.name]
    : node.type === 'AssignmentPattern' ? namesOf(node.left)
        : node.type === 'RestElement' ? namesOf(node.argument)
            : node.type === 'ArrayPattern' ? node.elements.flatMap(namesOf)
                : node.properties.flatMap((/** @type {any} */ one)=>namesOf(one.value ?? one));

/**
 * The parameters given another value ahead of a wait in functions that keep the first.
 *
 * @param {string} text @returns {{ line: number, what: string }[]}
 */
export function keptArguments(text){
    /** @type {{ line: number, what: string }[]} */
    const found = [];
    const look = (/** @type {any} */ node)=>{
        if (!FUNCTION.test(node.type) || !node.async)
        {
            return;
        }
        let why = node.params.some((/** @type {any} */ one)=>one.type !== 'Identifier')
            ? 'its parameters are not all plain names' : '';
        const names = new Set(node.params.flatMap(namesOf));
        let last = -1;
        /** @type {any[]} */
        const given = [];
        walk(node.body, (one, inner)=>{
            if (!inner && (one.type === 'AwaitExpression' || one.type === 'ForOfStatement'
                && one.await))
            {
                last = Math.max(last, one.range[1]);
            }
            if (one.type === 'AssignmentExpression' && names.has(one.left.name))
            {
                given.push(one);
            }
            if (one.type === 'Identifier' && one.name === 'arguments'
                && node.type !== 'ArrowFunctionExpression')
            {
                why ||= 'it asks `arguments`';
            }
        });
        for (const one of why === '' ? [] : given.filter(({ range })=>range[0] < last))
        {
            found.push({ line: one.loc.start.line, what: `${one.left.name}: ${why}` });
        }
    };
    /** @type {any} */
    const tree = espree.parse(text, { ecmaVersion: 'latest', sourceType: 'module', range: true,
        loc: true });
    const all = (/** @type {any} */ node)=>{
        look(node);
        for (const [key, value] of Object.entries(node))
        {
            key !== 'parent' && [value].flat().forEach(one=>
                typeof one?.type === 'string' && all(one));
        }
    };
    all(tree);
    return found;
}

if (isMain(import.meta.url))
{
    const files = execFileSync('git', ['ls-files', '--', 'modules/core/src', 'modules/cork/src',
        'modules/installer/src'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1 << 26 })
        .split('\n').filter(path=>path.endsWith('.js') && !NOT_SHIPPED.test(path));
    const wrong = files.flatMap(file=>keptArguments(readFileSync(join(REPO_ROOT, file), 'utf8'))
        .map(({ line, what })=>`${file}:${line} ${what}`));
    if (files.length === 0 || wrong.length > 0)
    {
        console.error(files.length === 0 ? 'check-kept-arguments: found no module to read'
            : 'check-kept-arguments: an async function gives a parameter another value ahead of a'
                + ' wait, and V8 keeps the first through it all the same: name the parameters'
                + ` plainly, or set the default in the body:\n  ${wrong.join('\n  ')}`);
        process.exit(1);
    }
    console.log(`check-kept-arguments: ${files.length} modules, none lets go of one in vain`);
}
