#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No list that is kept is emptied by `fill(undefined)`: V8 of Chrome 159 answers it by a new
 * array of the whole length, 500 bytes for forty places, where a loop, `fill(null)` or a fill of
 * a range makes none. Emptying a region's lists so was 46 of the 207 MB two translators made in
 * a load of Doom 3. A list just made is another matter: `new Array(n).fill(undefined)` is let be.
 *
 *   node tools/checks/check-undefined-fill.mjs
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Parser } from 'acorn';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

/** What no bundle has: tests, what they stand on, and their pages. */
const NOT_SHIPPED = /\.(?:i?test|fixture|setup|preload)\.js$|\/testing\//;

/** The lines a kept list is filled with `undefined` whole. @param {string} text */
export function undefinedFills(text){
    /** @type {number[]} */
    const lines = [];
    /** @param {any} node */
    const walk = node=>{
        if (typeof node?.type !== 'string')
        {
            return;
        }
        const { type, callee, arguments: given } = node;
        if (type === 'CallExpression' && callee.type === 'MemberExpression' && !callee.computed
            && callee.property.name === 'fill' && callee.object.type !== 'NewExpression'
            && (given.length === 0 || given.length === 1 && given[0].name === 'undefined'))
        {
            lines.push(node.loc.start.line);
        }
        for (const value of Object.values(node))
        {
            (Array.isArray(value) ? value : [value]).forEach(walk);
        }
    };
    walk(Parser.parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true }));
    return lines;
}

if (isMain(import.meta.url))
{
    const shipped = execFileSync('git', ['ls-files', '--', 'modules/*/src/*.js'],
        { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
        .filter(path=>path !== '' && !NOT_SHIPPED.test(path));
    const found = shipped.flatMap(path=>{
        const text = readFileSync(join(REPO_ROOT, path), 'utf8');
        return text.includes('.fill(') ? undefinedFills(text).map(line=>`${path}:${line}`) : [];
    });
    if (shipped.length === 0 || found.length > 0)
    {
        console.error(shipped.length === 0 ? 'check-undefined-fill: found no module to read'
            : 'check-undefined-fill: a kept list filled with undefined, a new array each time in'
                + ` Chrome; empty it in a loop:\n  ${found.join('\n  ')}`);
        process.exit(1);
    }
    console.log(`check-undefined-fill: ${shipped.length} modules, no kept list filled so`);
}
