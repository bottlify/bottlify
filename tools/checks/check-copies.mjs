#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a new copy of the kinds the copy inventory counted (M1-M65): bytes
 * the machine already holds made again on the host.
 *
 * - `read handed`: a guest block read into a new array (`readBytes`,
 *   `readMemory`, `snapshot` with no array to read into) and handed straight
 *   to another call - which, where it only reads them before the guest runs
 *   again, borrows a contiguous run or reads the frames with foldBytes.
 * - `read kept`: such a read kept in an object, a map or a field: the
 *   resource is then held twice, in guest memory and in a host buffer.
 * - `read indexed`: one value read out of such a read (`readMemory(at, 2)[0]`),
 *   which the port reads in place (`u8`, `u16`, `u32`).
 * - `read stored`: such a read put in a variable and used later.
 * - `read branched`: such a read made on one branch of a choice (`? :`).
 * - `copy posted`: a typed array duplicated (`.slice(`, `structuredClone(`,
 *   `.from(`) inside the arguments of a `postMessage`, `post`, `writeBuffer`
 *   or `writeTexture`, which copy what they are handed already.
 *
 * The read uses count tracks calls through local functions. This separate
 * metric overlaps the underlying allocation sites listed above.
 *
 * It reads code, not runs it: a site it counts may be a copy that has to be
 * (the guest writes the block before the reader is done with it). Such a
 * site stays in the baseline with that reason in a comment beside it; the
 * count is what the inventory measures, not a verdict on each site.
 *
 * What is there today is the baseline (`copies-baseline.json`), by file and
 * kind, so the check passes now and a new copy fails it. The baseline only
 * shrinks: a file holding fewer than its baseline fails too, until `--write`
 * writes the smaller count, so a copy taken out cannot come back unseen.
 *
 *     node tools/checks/check-copies.mjs [--write] [--list] [--under <dir>]
 *
 * `--list` prints every file's counts, the most first; `--under` limits the
 * list to files under a path of core's src/ (`layers/graphics`, `host`).
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';
import { fileReadUses } from './returned-reads.mjs';
import { blank, compare } from './check-guest-access.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SOURCE = join(ROOT, 'modules/core/src');
const BASELINE = new URL('./copies-baseline.json', import.meta.url);

/** A guest read that answers a new array: the receiver's chain, the name, its open parenthesis. */
const READ = /(?<![\w$])((?:[\w$]+\??\.)*)(readBytes|readMemory|snapshot)\s*\(/g;
/** A call that copies what it is handed: a message, a GPU write. */
const POSTING = /(?<![\w$])(?:postMessage|post|writeBuffer|writeTexture)\s*\(/g;
/** A duplicate made of a typed array. */
const DUPLICATE = /\.slice\s*\(|(?<![\w$])structuredClone\s*\(|(?<![\w$])(?:Uint8|Uint8Clamped|Int8|Uint16|Int16|Uint32|Int32|Float32|Float64)Array\.from\s*\(/g;

/**
 * Where the call whose open parenthesis is at `open` closes, and how many
 * arguments it has at its top level.
 *
 * @param {string} code @param {number} open
 * @returns {{ close: number, args: number }}
 */
function callAt(code, open){
    let depth = 0;
    let args = 0;
    let any = false;
    for (let at = open; at < code.length; at++)
    {
        const char = code[at];
        if ('([{'.includes(char))
        {
            depth++;
        }
        else if (')]}'.includes(char))
        {
            depth--;
            if (depth === 0)
            {
                return { close: at, args: any ? args + 1 : 0 };
            }
        }
        else if (depth === 1 && char === ',')
        {
            args++;
        }
        else if (depth === 1 && !/\s/.test(char))
        {
            any = true;
        }
    }
    return { close: code.length, args };
}

/**
 * Every copy in one file's text, by kind.
 *
 * @param {string} text
 * @returns {Record<string, number>}
 */
export function occurrences(text){
    const code = blank(text);
    /** @type {Record<string, number>} */
    const found = {};
    /** @param {string} key */
    const add = key=>{
        found[key] = (found[key] ?? 0) + 1;
    };
    for (const match of code.matchAll(READ))
    {
        const start = /** @type {number} */ (match.index);
        const open = start + match[0].length - 1;
        const { close, args } = callAt(code, open);
        // A definition of the name, not a call of it.
        const before = code.slice(Math.max(0, start - 40), start);
        if (/(?:function\s*|[{,]\s*)$/.test(before) && /^\s*\{/.test(code.slice(close + 1,
            close + 20)))
        {
            continue;
        }
        // A guest snapshot is (address, length): one handed the array to read
        // into copies into what is kept, and a frame's (a surface, and who reads
        // it) is the card's.
        if (match[2] === 'snapshot' && (args !== 2 || match[1].endsWith('frame.')))
        {
            continue;
        }
        // Copied again at once: check-guest-access counts that one.
        if (/^\s*\.slice\(\s*\)/.test(code.slice(close + 1, close + 40)))
        {
            continue;
        }
        // One value read out of a copy: the port reads it in place (`u8`, `u32`).
        if (/^\s*\[/.test(code.slice(close + 1, close + 20)))
        {
            add('read indexed');
            continue;
        }
        const lead = before.replace(/\s+$/, '');
        const last = lead.at(-1) ?? '';
        if (last === '(' || last === ',')
        {
            // An argument: handed on, unless it is the first of an array literal or a spread.
            add('read handed');
        }
        else if (/(?:[\w$\]]\.[\w$]+|\])\s*=$/.test(lead) || /[{,]\s*[\w$]+\s*:$/.test(lead))
        {
            // A field, an element or an object's member (not a ternary's branch):
            // kept beside guest memory.
            add('read kept');
        }
        else if (/(?<![\w$.\]])[\w$]+\s*=$/.test(lead))
        {
            // Stored in a variable and used later: the copy is the same one.
            add('read stored');
        }
        else if (last === '?' || last === ':')
        {
            // One branch of a choice: the copy is made on that branch.
            add('read branched');
        }
    }
    for (const match of code.matchAll(POSTING))
    {
        const open = /** @type {number} */ (match.index) + match[0].length - 1;
        const { close } = callAt(code, open);
        const args = code.slice(open, close + 1);
        for (const duplicate of args.matchAll(DUPLICATE))
        {
            void duplicate;
            add('copy posted');
        }
    }
    return found;
}

/** @param {string} dir @returns {string[]} */
const sources = dir=>readdirSync(dir).flatMap(name=>{
    const path = join(dir, name);
    if (statSync(path).isDirectory())
    {
        return sources(path);
    }
    return /\.m?js$/.test(name) && !/\.(test|itest|fixture)\.m?js$/.test(name) ? [path] : [];
});

/**
 * The tree's copies, by file under core's src/, files with none left out.
 *
 * @param {string} [root]
 * @returns {Record<string, Record<string, number>>}
 */
export function scan(root = SOURCE){
    /** @type {Record<string, Record<string, number>>} */
    const files = {};
    for (const path of sources(root).sort())
    {
        const text = readFileSync(path, 'utf8');
        const found = occurrences(text);
        if (/\b(readBytes|readMemory|snapshot)\b/.test(text))
        {
            for (const count of fileReadUses(text).values())
            {
                found['read uses'] = (found['read uses'] ?? 0) + count;
            }
        }
        if (Object.keys(found).length > 0)
        {
            files[relative(root, path).split('\\').join('/')] = Object.fromEntries(
                Object.entries(found).sort(([a], [b])=>(a < b ? -1 : 1)));
        }
    }
    return files;
}

/** @param {Record<string, Record<string, number>>} files */
const totals = files=>Object.values(files).reduce((sum, kinds)=>{
    for (const [kind, count] of Object.entries(kinds))
    {
        sum[kind] = (sum[kind] ?? 0) + count;
    }
    return sum;
}, /** @type {Record<string, number>} */ ({}));

function main(){
    const now = scan();
    const argv = process.argv.slice(2);
    if (argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify({ about: 'Copies of the kinds the copy'
            + ' inventory counted, in core today (check-copies.mjs). Only shrinks: take a'
            + ' copy out (a view in place of a read, a buffer handed rather than duplicated),'
            + ' then --write.', files: now }, null, 1)}\n`);
        console.log(`check-copies: baseline written, ${JSON.stringify(totals(now))}`);
        return;
    }
    if (argv.includes('--list'))
    {
        const under = argv[argv.indexOf('--under') + 1];
        const listed = Object.entries(now)
            .filter(([file])=>!argv.includes('--under') || file.startsWith(`${under}/`))
            .map(([file, kinds])=>/** @type {[string, Record<string, number>, number]} */ (
                [file, kinds, Object.values(kinds).reduce((a, b)=>a + b, 0)]))
            .sort((a, b)=>b[2] - a[2]);
        for (const [file, kinds, count] of listed)
        {
            console.log(`${String(count).padStart(4)}  ${file}  ${JSON.stringify(kinds)}`);
        }
    }
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')).files;
    const { added, stale } = compare(now, baseline);
    for (const line of added)
    {
        console.log(`new copy: ${line}`);
    }
    for (const line of stale)
    {
        console.log(`fewer than the baseline (run --write): ${line}`);
    }
    if (added.length > 0 || stale.length > 0)
    {
        process.exitCode = 1;
        return;
    }
    console.log(`check-copies: ${JSON.stringify(totals(now))}, as the baseline`);
}

if (isMain(import.meta.url))
{
    main();
}
