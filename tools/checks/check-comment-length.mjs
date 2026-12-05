#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a comment block longer than LONGEST lines in core or cork beyond
 * the baseline: a comment says why in one to three sentences (CLAUDE.md,
 * "Short and plain"), and a long one is the story of the code, which belongs
 * in the card. A block is a run of `//` lines or one `/* ... *\/`; the licence
 * header is not counted. Tests and fixtures are not scanned.
 *
 * What is there today is the baseline (`comment-length-baseline.json`), long
 * blocks by file. It only shrinks: a file with fewer than its baseline fails
 * too, until `--write` writes the smaller counts; `--write` never raises one.
 *
 *     node tools/checks/check-comment-length.mjs [--write]
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const ROOTS = ['modules/core/src', 'modules/cork/src'].map(path=>join(ROOT, path));
const BASELINE = new URL('./comment-length-baseline.json', import.meta.url);

/** Lines a comment block may take: a few sentences with their JSDoc tags. */
export const LONGEST = 10;

/**
 * The lengths, in lines, of the comment blocks of a file longer than `longest`.
 *
 * @param {string} text @param {number} [longest]
 * @returns {number[]}
 */
export function longBlocks(text, longest = LONGEST){
    const lines = text.split(/\r?\n/);
    /** @type {number[]} */
    const long = [];
    let at = 0;
    while (at < lines.length)
    {
        const line = lines[at].trim();
        let end = at;
        if (line.startsWith('/*'))
        {
            const opened = lines[at].indexOf('/*') + 2;
            while (end < lines.length && !lines[end].includes('*/', end === at ? opened : 0))
            {
                end++;
            }
            const block = lines.slice(at, end + 1).join('\n');
            if (!/Copyright ©/.test(block) && end - at + 1 > longest)
            {
                long.push(end - at + 1);
            }
        }
        else if (line.startsWith('//'))
        {
            while (end + 1 < lines.length && lines[end + 1].trim().startsWith('//'))
            {
                end++;
            }
            if (end - at + 1 > longest)
            {
                long.push(end - at + 1);
            }
        }
        at = end + 1;
    }
    return long;
}

/** @param {string} directory @returns {string[]} */
const sources = directory=>readdirSync(directory).flatMap(name=>{
    const path = join(directory, name);
    return statSync(path).isDirectory() ? sources(path)
        : /\.m?js$/.test(name) && !/\.(?:i?test|fixture)\.m?js$/.test(name) ? [path] : [];
});

/**
 * Long blocks by file, from the repository root.
 *
 * @param {string[]} [roots]
 * @returns {Record<string, number>}
 */
export function scan(roots = ROOTS){
    /** @type {Record<string, number>} */
    const counts = {};
    for (const path of roots.flatMap(sources))
    {
        const count = longBlocks(readFileSync(path, 'utf8')).length;
        if (count > 0)
        {
            counts[relative(ROOT, path).split(sep).join('/')] = count;
        }
    }
    return counts;
}

/**
 * What differs from the baseline: a file past it, and one under it.
 *
 * @param {Record<string, number>} now @param {Record<string, number>} baseline
 */
export function compare(now, baseline){
    /** @type {string[]} */
    const grown = [];
    /** @type {string[]} */
    const fell = [];
    for (const file of new Set([...Object.keys(now), ...Object.keys(baseline)]))
    {
        const count = now[file] ?? 0;
        const allowed = baseline[file] ?? 0;
        if (count > allowed)
        {
            grown.push(`${file}: ${count} blocks over ${LONGEST} lines (${allowed} allowed)`);
        }
        else if (count < allowed)
        {
            fell.push(`${file}: ${count}, the baseline says ${allowed}`);
        }
    }
    return { grown, fell };
}

if (isMain(import.meta.url))
{
    const now = scan();
    const baseline = /** @type {Record<string, number>} */ (
        JSON.parse(readFileSync(BASELINE, 'utf8')));
    const { grown, fell } = compare(now, baseline);
    const total = Object.values(now).reduce((sum, count)=>sum + count, 0);
    if (grown.length > 0)
    {
        console.error(`check-comment-length: comment blocks over ${LONGEST} lines beyond the`
            + ' baseline - say why in a few sentences, the story goes in the card:\n  '
            + grown.join('\n  '));
        process.exit(1);
    }
    if (process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify(Object.fromEntries(
            Object.entries(now).sort(([left], [right])=>left.localeCompare(right))), null, 1)}\n`);
        console.log(`check-comment-length: baseline written, ${total} blocks`);
        process.exit(0);
    }
    if (fell.length > 0)
    {
        console.error('check-comment-length: fewer long blocks than the baseline - lower it'
            + ' (node tools/checks/check-comment-length.mjs --write):\n  ' + fell.join('\n  '));
        process.exit(1);
    }
    console.log(`check-comment-length: ${total} long blocks in`
        + ` ${Object.keys(now).length} files, as the baseline; none more`);
}
