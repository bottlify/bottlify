#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No module makes a table as it loads that few programs ask for. Every process loads some 800
 * modules, and what each builds at its top is held by each, asked for or not: locales, time zones
 * and an MP3 decoder's tables were 2 MB of the engine's thread in WebKit. `once`
 * (`system/once.js`) makes such a thing when it is first asked for.
 *
 * Told by reading: a loop, a call for its effect, a sort, a literal of over 100 values and a
 * buffer of over 1,000 elements, outside any function. What is there already is in
 * `load-work-baseline.json`, by file and name, and only shrinks: `--write` takes off what is
 * gone; `--anew` makes it anew, for a merge of others' code. What it cannot see is what a call
 * at the top builds inside the function called.
 *
 *     node tools/checks/check-load-work.mjs [--write | --anew] [--list]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as espree from 'espree';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { against } from './check-rare-closures.mjs';

const BASELINE = new URL('./load-work-baseline.json', import.meta.url);
const NOT_SHIPPED = /\.(?:i?test|fixture|setup|preload)\.js$|\/testing\/|\.x(?:86|64)\.js$/;
const MOST_VALUES = 100;
const MOST_ELEMENTS = 1000;
const BUFFER = /^(?:Array|(?:Big)?(?:Ui|I)nt\d+(?:Clamped)?Array|Float\d+Array|ArrayBuffer)$/;

/**
 * The number a size is written as, products of numbers too; 0 where it is not one.
 *
 * @param {any} node @returns {number}
 */
const sizeOf = node=>(typeof node?.value === 'number' ? node.value
    : node?.type === 'BinaryExpression' && node.operator === '*'
        ? sizeOf(node.left) * sizeOf(node.right) : 0);

/** How many elements a `new Uint8Array(n)` or `Float64Array.from({ length: n })` makes. @param {any} node */
const elementsOf = node=>{
    const [first] = node.arguments;
    if (node.type === 'NewExpression')
    {
        return BUFFER.test(node.callee.name) ? sizeOf(first) : 0;
    }
    const { object, property } = node.callee;
    return property?.name === 'from' && BUFFER.test(object?.name) ? sizeOf(first?.properties?.find(
        (/** @type {any} */ one)=>one.key?.name === 'length')?.value) : 0;
};

/**
 * What a module does at its top, outside every function.
 *
 * @param {string} text @returns {{ line: number, what: string }[]}
 */
export function loadWork(text){
    /** Its nodes are read by their fields, whatever their type. @type {any} */
    const tree = espree.parse(text, { ecmaVersion: 'latest', sourceType: 'module', loc: true });
    /** @type {{ line: number, what: string }[]} */
    const found = [];
    for (const statement of tree.body)
    {
        const own = statement.declaration ?? statement;
        const name = own.declarations?.[0].id.name ?? own.expression?.callee?.name ?? 'the module';
        const add = (/** @type {string} */ what)=>found.push({ line: own.loc.start.line,
            what: `${what}: ${name}` });
        if (own.type === 'ExpressionStatement' && own.expression.type === 'CallExpression')
        {
            add('a call for its effect');
        }
        let values = 0;
        /** @param {any} node */
        const walk = node=>{
            if (/Function|^Class|^Import/.test(node.type))
            {
                return;
            }
            if (/^(?:For|While|DoWhile)/.test(node.type))
            {
                add('a loop');
            }
            if (node.type === 'CallExpression' && node.callee.property?.name === 'sort')
            {
                add('a sort');
            }
            if ((node.type === 'CallExpression' || node.type === 'NewExpression')
                && elementsOf(node) > MOST_ELEMENTS)
            {
                add('a buffer');
            }
            values += node.elements?.length ?? node.properties?.length ?? 0;
            for (const value of Object.values(node))
            {
                for (const child of [value].flat())
                {
                    if (typeof child?.type === 'string' && child.loc)
                    {
                        walk(child);
                    }
                }
            }
        };
        walk(own);
        if (values > MOST_VALUES)
        {
            add('a large literal');
        }
    }
    return found;
}

if (isMain(import.meta.url))
{
    const files = execFileSync('git', ['ls-files', '--', 'modules/core/src', 'modules/cork/src'],
        { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
        .filter(path=>path.endsWith('.js') && !NOT_SHIPPED.test(path));
    const anew = process.argv.includes('--anew');
    /** @type {Record<string, string[]>} */
    const listed = anew ? {} : JSON.parse(readFileSync(BASELINE, 'utf8'));
    /** @type {Record<string, string[]>} */
    const kept = {};
    /** @type {string[]} */
    const wrong = [];
    let [all, gone] = [0, 0];
    for (const file of files)
    {
        const found = loadWork(readFileSync(join(REPO_ROOT, file), 'utf8'));
        const now = found.map(one=>one.what);
        const compared = against(now, anew ? now : listed[file]);
        for (const { line, what } of found)
        {
            if (process.argv.includes('--list') || compared.over.includes(what))
            {
                (compared.over.includes(what) ? wrong : { push: console.log })
                    .push(`${file}:${line} ${what}`);
            }
        }
        all += found.length;
        gone += compared.gone.length;
        const still = against(now, compared.over).over;
        if (still.length > 0)
        {
            kept[file] = still.sort();
        }
    }
    if (files.length === 0 || wrong.length > 0)
    {
        console.error(files.length === 0 ? 'check-load-work: found no module to read'
            : 'check-load-work: made as the module loads, asked for or not; make it by `once`:\n  '
                + wrong.join('\n  '));
        process.exit(1);
    }
    if (anew || process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify(kept, null, 1)}\n`);
    }
    console.log(`check-load-work: ${files.length} modules, ${all} places listed, none more${
        gone > 0 ? `; ${gone} gone, take them off with --write` : ''}`);
}
