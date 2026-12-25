#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a COM method declared without its signature. A table's methods are handed the
 * addresses their signatures name whole (`bridge/internal/vtable.js`); one declared as a name
 * and a count - a slot `['Name', 2]`, or `{ name, argBytes }` with no `sig` - says nothing of
 * them, and a 64-bit program's pointer past 4 GiB reaches it cut to a dword, unsaid.
 *
 * What is left today is the baseline (`method-signatures-baseline.json`), a count by file. It
 * only shrinks: a file with fewer fails too, until `--write` writes the smaller count, and
 * `--write` takes no new one.
 *
 *     node tools/checks/check-method-signatures.mjs [--write] [--list]
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const LAYERS = join(ROOT, 'modules/core/src/layers');
const BASELINE = new URL('./method-signatures-baseline.json', import.meta.url);

/** Files whose pairs of a name and a number are no slots: constants, state, places in a table. */
const NO_SLOTS = new Set(['graphics/d3d10/stateblock.js', 'win32/advapi32/tokens.js',
    'win32/d3dx9/effect.js', 'win32/dwrite/system.js', 'win32/msi/machine.js',
    'win32/oleaut32/stdole.js', 'win32/quartz/registrations.js', 'win32/user32/system.js']);

/** A slot: a method's name, which is no constant's, and its arguments counted. */
const SLOT = /\[\s*'([A-Z]\w*[a-z]\w*)',\s*\d+\s*\]/g;
/** A method's object: its name first, or its count. */
const COUNTED = /\bargBytes\s*:/g;

/**
 * The object literal around `at`, what is nested in it taken out.
 *
 * @param {string} code @param {number} at
 */
function objectAround(code, at){
    let own = '';
    for (let depth = 0, from = at; from >= 0 && depth >= 0; from--)
    {
        depth += code[from] === '}' ? 1 : code[from] === '{' ? -1 : 0;
        own = depth === 0 ? code[from] + own : own;
    }
    for (let depth = 0, to = at + 1; to < code.length && depth >= 0; to++)
    {
        depth += code[to] === '{' ? 1 : code[to] === '}' ? -1 : 0;
        own += depth === 0 ? code[to] : '';
    }
    return own;
}

/**
 * The methods a file declares by a count alone, by name where it is written.
 *
 * @param {string} text @returns {string[]}
 */
export function unsigned(text){
    const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    const slots = [...code.matchAll(SLOT)].map(match=>match[1]);
    const objects = [...code.matchAll(COUNTED)].map(match=>objectAround(code, match.index))
        .filter(own=>/\binvoke\b/.test(own) && !/\bsig\b/.test(own))
        .map(own=>/\bname\s*:\s*'(\w+)'/.exec(own)?.[1] ?? '(built)');
    return [...slots, ...objects];
}

/**
 * What the counts are held to: a line for each file that has more than its baseline, and for
 * each that has fewer.
 *
 * @param {Record<string, number>} found @param {Record<string, number>} baseline
 */
export function compare(found, baseline){
    const files = [...new Set([...Object.keys(found), ...Object.keys(baseline)])].sort();
    return files.flatMap(file=>{
        const [now, was] = [found[file] ?? 0, baseline[file] ?? 0];
        return now > was ? [`${file}: ${now} methods without a signature, ${was} allowed`]
            : now < was ? [`${file}: ${now}, the baseline says ${was} - lower it (--write)`] : [];
    });
}

if (isMain(import.meta.url))
{
    /** @type {Record<string, string[]>} */
    const found = {};
    for (const entry of readdirSync(LAYERS, { recursive: true, withFileTypes: true }))
    {
        if (entry.isFile() && /\.js$/.test(entry.name)
            && !/\.(?:test|itest|fixture|x86|x64|calls)\.js$/.test(entry.name))
        {
            const path = join(entry.parentPath, entry.name);
            const methods = NO_SLOTS.has(relative(LAYERS, path).replaceAll('\\', '/')) ? []
                : unsigned(readFileSync(path, 'utf8'));
            if (methods.length > 0)
            {
                found[relative(ROOT, path).replaceAll('\\', '/')] = methods;
            }
        }
    }
    const counts = Object.fromEntries(Object.entries(found).sort(([a], [b])=>(a < b ? -1 : 1))
        .map(([file, methods])=>[file, methods.length]));
    const total = Object.values(counts).reduce((sum, count)=>sum + count, 0);
    if (process.argv.includes('--list'))
    {
        Object.entries(found).forEach(([file, methods])=>
            console.log(`${file}: ${methods.join(' ')}`));
    }
    /** @type {Record<string, number>} */
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
    if (process.argv.includes('--write'))
    {
        const lower = Object.fromEntries(Object.entries(baseline)
            .map(([file, was])=>[file, Math.min(was, counts[file] ?? 0)])
            .filter(([, count])=>count !== 0));
        writeFileSync(BASELINE, `${JSON.stringify(lower, null, 4)}\n`);
        Object.assign(baseline, lower);
        Object.keys(baseline).filter(file=>!(file in lower)).forEach(file=>delete baseline[file]);
    }
    const wrong = compare(counts, baseline);
    if (wrong.length > 0)
    {
        console.error(`check-method-signatures: a method says what it takes by its signature:\n  ${
            wrong.join('\n  ')}`);
        process.exit(1);
    }
    console.log(`check-method-signatures: ${total} methods in ${Object.keys(counts).length} files`
        + ' declared without a signature, as the baseline; none more');
}
