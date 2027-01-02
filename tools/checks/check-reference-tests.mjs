#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A test of code no package has says why it runs it. What moved to Rust left its JavaScript in the
 * tree as the reference; a test that plays a program through it is green whatever the product
 * draws. So a test, a fixture or a gate that reaches such a file says so above the import that
 * leads to it:
 *
 *     // reference: <what it is for>
 *
 * Those there before are in the baseline beside this file, by what they do with it: `product`,
 * which mean to check the product and run the reference in its place; `beside`, which hold the Rust
 * to it; `own`, the reference's own; `loads`, which a fixture hands it and which draw nothing by
 * it; `harness`, which take what only tests and tools have and the product has in no form. A list
 * only loses files: one that reaches it no more, or says why itself, is taken out.
 *
 *     node tools/checks/check-reference-tests.mjs [--list]
 *
 * It follows imports, not what ran: a test that chooses between the two by an option is listed by
 * what it can reach. Core's own sources are what is looked for; cork's emitter in JavaScript is
 * `modules/core/scripts/package-code.mjs`'s.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { packageFiles } from '../../modules/core/scripts/package-files.mjs';
import { resolver, scan } from './unused-code.mjs';

const BASELINE = new URL('./reference-tests-baseline.json', import.meta.url);
/** Said above an import, with a reason. */
const SAID = /^\s*\/\/ reference: \S.{9,}$/m;
const TEST = /\.(?:test|itest)\.m?js$/;
/** A test's by its name, or no reference: a fixture, a wasm's text, a Rust module's own caller. */
const NOT_ONE = /-rust\/|fixtures?\.m?js$|(?:^|\/)(?:fixtures?|testing|test)\/|\.bytes\.js$|contract\.js$/;

/** @typedef {Record<'product' | 'beside' | 'own' | 'loads' | 'harness', string[]>} Baseline */

/** The code files under a folder. @param {string} dir */
const codeUnder = dir=>readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(file=>/\.m?js$/.test(file) && !/(?:^|\/)(?:node_modules|dist|vendor)\//.test(file))
    .map(file=>join(dir, file));

/**
 * What tests reach outside the package: by test, the references each leads to.
 *
 * @param {string} root
 * @param {{ held: Set<string>, sources: string, from: string[] }} tree  `held`: the package's
 *     files; `sources`: the folder references are looked for in; `from`: folders of tests
 * @returns {Map<string, { references: string[], said: boolean }>}
 */
export function referencesReached(root, { held, sources, from }){
    const find = resolver(new Map(readdirSync(join(root, 'modules'))
        .map(name=>join(root, 'modules', name)).filter(dir=>existsSync(join(dir, 'package.json')))
        .map(dir=>{
            const json = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
            return [json.name, { dir, json }];
        })));
    const files = from.flatMap(codeUnder);
    /** @type {Map<string, import('./unused-code.mjs').Scan>} */
    const scans = new Map();
    /** @param {string} file */
    const scanOf = file=>{
        const one = scans.get(file) ?? scan(file, find);
        scans.set(file, one);
        return one;
    };
    /** @param {string} file */
    const isReference = file=>file.startsWith(`${sources}/`) && !held.has(file)
        && !TEST.test(file) && !NOT_ONE.test(file)
        // Guest code is in a package as the instructions built from it.
        && !existsSync(file.replace(/\.js$/, '.x86.js')) && scanOf(file).code;
    /** @type {Map<string, { references: string[], said: boolean }>} */
    const found = new Map();
    for (const test of files.filter(file=>TEST.test(file) || /-gate\.mjs$/.test(file)))
    {
        /** @type {Set<string>} */
        const references = new Set();
        const met = new Set([test]);
        const queue = [test];
        for (let file = queue.pop(); file !== undefined; file = queue.pop())
        {
            for (const { path, kind } of scanOf(file).edges)
            {
                if (kind !== 'run' || met.has(path))
                {
                    continue;
                }
                met.add(path);
                if (isReference(path))
                {
                    references.add(relative(root, path));
                }
                // What a reference or the product imports is theirs.
                else if (!held.has(path))
                {
                    queue.push(path);
                }
            }
        }
        if (references.size > 0)
        {
            found.set(relative(root, test), { references: [...references].sort(),
                said: SAID.test(readFileSync(test, 'utf8')) });
        }
    }
    return found;
}

/**
 * @param {Map<string, { references: string[], said: boolean }>} found @param {Baseline} baseline
 * @returns {string[]}
 */
export function wrongWith(found, baseline){
    const listed = Object.values(baseline).flat();
    const twice = listed.filter((file, at)=>listed.indexOf(file) !== at);
    return [
        ...[...found].filter(([file, { said }])=>!said && !listed.includes(file))
            .map(([file, { references }])=>`${file}: runs what no package has (${
                references.slice(0, 3).join(', ')}${references.length > 3 ? ', ...' : ''}): have it`
                + ' run the product\'s, or say above the import `// reference: <what it is for>`'),
        ...listed.filter(file=>!found.has(file) || found.get(file)?.said).map(file=>
            `${file}: take it from the baseline, ${found.has(file) ? 'it says why itself'
                : 'it reaches no reference, or is gone'}`),
        ...twice.map(file=>`${file}: is in the baseline twice`)];
}

/** What is so in this repository. */
export async function referencesHere(){
    const core = join(REPO_ROOT, 'modules', 'core', 'src');
    return referencesReached(REPO_ROOT, { held: await packageFiles(), sources: core,
        from: [core, join(REPO_ROOT, 'modules', 'core', 'scripts'), resolve(REPO_ROOT, 'tools')] });
}

if (isMain(import.meta.url))
{
    const found = await referencesHere();
    /** @type {Baseline} */
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
    if (process.argv.includes('--list'))
    {
        for (const [kind, files] of Object.entries(baseline))
        {
            console.log(`${kind}: ${files.length}`);
            files.forEach(file=>console.log(`  ${file}: ${
                found.get(file)?.references.map(one=>one.replace(/^.*\/layers\//, '')).join(', ')}`));
        }
    }
    const wrong = wrongWith(found, baseline);
    wrong.forEach(line=>console.error(line));
    if (found.size === 0)
    {
        console.error('check-reference-tests: no test reaches a reference: not told');
    }
    console.log(`reference-tests: ${found.size} tests reach code no package has: ${
        Object.entries(baseline).map(([kind, files])=>`${files.length} ${kind}`).join(', ')}, ${
        [...found.values()].filter(({ said })=>said).length} say why`);
    process.exitCode = wrong.length > 0 || found.size === 0 ? 1 : 0;
}
