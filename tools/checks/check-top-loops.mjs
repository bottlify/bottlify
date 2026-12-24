/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No loop runs at the top level of a module we ship: a table is made by a function called once.
 *
 * V8 compiles a function to machine code when a loop in it runs warm, and keeps the code. All
 * the modules of a bundle's file are one function at the top, so a loop over 36 there had the
 * top of a 2.8 MB file compiled, for what runs once: 1.0 MB of the 21.5 a process's worker
 * holds (Chromium, median of 5). In a function of its own, only the loop is.
 *
 * Cellar's modules are in the bundles too, but not ours to change here: said, not failed.
 *
 *   node tools/checks/check-top-loops.mjs
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Parser } from 'acorn';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const LOOP = /^(?:For|ForIn|ForOf|While|DoWhile)Statement$/;
const FUNCTION = /Function|^MethodDefinition$|^PropertyDefinition$|^StaticBlock$/;
/** What no bundle has: tests, what they stand on, and their pages. */
const NOT_SHIPPED = /\.(?:i?test|fixture|setup|preload)\.js$|\/testing\//;
const CELLAR = join(REPO_ROOT, 'node_modules/@bottlify/cellar/src');

/**
 * The lines of the loops that run with the file itself, the outermost of each: not those of a
 * function in it.
 *
 * @param {string} text @returns {number[]}
 */
export function topLoops(text){
    /** @type {number[]} */
    const lines = [];
    /** @param {any} node */
    const walk = node=>{
        if (typeof node?.type !== 'string' || FUNCTION.test(node.type))
        {
            return;
        }
        if (LOOP.test(node.type))
        {
            lines.push(node.loc.start.line);
            return;
        }
        for (const value of Object.values(node))
        {
            (Array.isArray(value) ? value : [value]).forEach(walk);
        }
    };
    walk(Parser.parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true }));
    return lines;
}

/** Where the loops are, `path:line`. @param {string[]} paths @returns {string[]} */
const placesIn = paths=>paths.flatMap(path=>topLoops(readFileSync(path, 'utf8'))
    .map(line=>`${relative(REPO_ROOT, path)}:${line}`));

if (isMain(import.meta.url))
{
    const shipped = execFileSync('git', ['ls-files', '--', 'modules/*/src/*.js'],
        { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
        .filter(path=>path !== '' && !NOT_SHIPPED.test(path)).map(path=>join(REPO_ROOT, path));
    const theirs = placesIn(readdirSync(CELLAR).filter(name=>name.endsWith('.js')
        && !NOT_SHIPPED.test(name)).map(name=>join(CELLAR, name)));
    if (theirs.length > 0)
    {
        console.log(`check-top-loops: Cellar's, for its own project: ${theirs.join(', ')}`);
    }
    const ours = placesIn(shipped);
    if (shipped.length === 0 || ours.length > 0)
    {
        console.error(shipped.length === 0 ? 'check-top-loops: found no module to read'
            : `check-top-loops: a loop at a module's top; put it into a function called once:\n  ${
                ours.join('\n  ')}`);
        process.exit(1);
    }
    console.log(`check-top-loops: ${shipped.length} modules, no loop at the top of one`);
}
