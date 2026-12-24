#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a new site that makes shared or large memory in core or cork: the
 * owner's P0 rule is that the guest's memory is the application's only memory,
 * and everything the shell keeps for the program lies inside it as regions
 * (roadmap/one-machine-buffer.md). A site is
 *
 * - `new SharedArrayBuffer(...)`, `new WebAssembly.Memory(...)`;
 * - a call of `ownedBuffer` / `ownedMemory` (system/buffers.js, the named way
 *   to make either) and of Cellar's makers: `sharedBuffer`, `growableShared`,
 *   `createRingMemory`, `createLinkMemory`, `createJournalMemory`,
 *   `createTableMemory`, `createDoorbell`, `createAccountMemory`, `openKeeper`,
 *   `createArena` (an import `as` another name is followed); a maker handed a
 *   `memory` places its words in it and makes none;
 * - `new ArrayBuffer(n)` whose size is not a constant up to 1 MiB, and that is
 *   not the body of a `new DataView(...)` (a struct or a scratch word built for
 *   one call). A typed array of a dynamic length cannot be told from a view by
 *   syntax and is not counted; the inventory lists the ones that hold data.
 *
 * - a buffer that can grow (`maxByteLength`, `toResizableBuffer`), whatever its size: a
 *   GPU's queue and a file's handle refuse a view of one, and an upload was staged for it.
 *
 * Allowed for good, outside the baseline: the machine memory's own creation
 * (`cpu/internal/cork-host.js`'s guest memory), cork's own memory
 * (`cork/src/machine.js`, `wasm/features.js`'s probes), and system/buffers.js
 * itself, the primitive the owned sites call. Files under `testing/` and
 * fixtures, tests and tools are not scanned.
 *
 * What else is there today is the baseline (`machine-buffer-baseline.json`):
 * by file, a count per kind and a reason. It only shrinks: a file holding fewer
 * than its baseline fails too, until `--write` writes the smaller count, so a
 * site moved into the machine buffer cannot come back unseen. `--write` keeps
 * a reason already written and takes a new one from nobody: a site not in the
 * baseline is added by hand, with its reason, or it is a violation.
 *
 *     node tools/checks/check-machine-buffer.mjs [--write] [--list]
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const ROOTS = ['modules/core/src', 'modules/cork/src'].map(path=>join(ROOT, path));
const BASELINE = new URL('./machine-buffer-baseline.json', import.meta.url);
const MIB = 1 << 20;

/** Cellar's makers of shared memory, by the name a call has. */
const MAKERS = ['sharedBuffer', 'growableShared', 'createRingMemory', 'createLinkMemory',
    'createJournalMemory', 'createTableMemory', 'createDoorbell', 'createAccountMemory',
    'openKeeper', 'ownedBuffer', 'ownedMemory', 'createArena'];

/**
 * What is allowed for good, by file (from the repository root) and key: a
 * ceiling, not a baseline - fewer is fine.
 *
 * @type {Record<string, Record<string, number>>}
 */
export const ALLOWED = {
    'modules/core/src/system/buffers.js': { 'new WebAssembly.Memory': 1,
        'new SharedArrayBuffer': 1, 'new ArrayBuffer(n)': 1 },
    'modules/core/src/layers/cpu/internal/cork-host.js': { 'ownedMemory()': 1 },
    // Made and dropped to bring a collection on: never touched, it holds nothing.
    'modules/core/src/layers/cpu/internal/gc-nudge.js': { 'new ArrayBuffer(n)': 1 },
    // The tests' stand-in of the GPU: its textures and buffers are the GPU's memory.
    'modules/core/src/layers/graphics/webgpu/internal/fake-device.js': { 'ownedBuffer()': 2 },
    'modules/cork/src/machine.js': { 'new WebAssembly.Memory': 1 },
    'modules/cork/src/wasm/features.js': { 'new WebAssembly.Memory': 3 },
};

/**
 * The code with comments and string literals blanked, every line end kept.
 *
 * @param {string} code
 */
const blank = code=>code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g,
    match=>match.replace(/[^\n]/g, ' '));

/** @param {string} code @param {RegExp} pattern */
const countOf = (code, pattern)=>[...code.matchAll(pattern)].length;

/**
 * The text of a call's argument list, from the `(` at `open`, and where it ends.
 *
 * @param {string} code @param {number} open
 */
function argumentsAt(code, open){
    let depth = 0;
    let at = open;
    for (; at < code.length; at++)
    {
        depth += '([{'.includes(code[at]) ? 1 : ')]}'.includes(code[at]) ? -1 : 0;
        if (depth === 0)
        {
            break;
        }
    }
    return { text: code.slice(open + 1, at), end: at };
}

/**
 * The first argument of a list, to its top-level comma.
 *
 * @param {string} list
 */
function firstArgument(list){
    let depth = 0;
    for (let at = 0; at < list.length; at++)
    {
        depth += '([{'.includes(list[at]) ? 1 : ')]}'.includes(list[at]) ? -1 : 0;
        if (depth === 0 && list[at] === ',')
        {
            return list.slice(0, at).trim();
        }
    }
    return list.trim();
}

/**
 * Whether a size is a constant of digits, products, sums and shifts that does
 * not pass 1 MiB: the one kind of `new ArrayBuffer` that cannot hold a program's data.
 *
 * @param {string} size
 */
function smallConstant(size){
    if (!/^[\d\s*+<()]+$/.test(size) || size === '')
    {
        return false;
    }
    try
    {
        return Number(new Function(`return (${size});`)()) <= MIB;
    }
    catch (e){
        // Only a malformed expression is "not a constant"; anything else is a fault.
        if (!(e instanceof SyntaxError))
        {
            throw e;
        }
        return false;
    }
}

/**
 * Every site in one file's text, by its key: `new SharedArrayBuffer`,
 * `new WebAssembly.Memory`, `new ArrayBuffer(n)` or a maker's `name()`.
 *
 * @param {string} text
 * @returns {Record<string, number>}
 */
export function sites(text){
    const code = blank(text);
    /** @type {Record<string, number>} */
    const found = {};
    /** @param {string} key */
    const add = key=>{
        found[key] = (found[key] ?? 0) + 1;
    };
    for (const kind of ['SharedArrayBuffer', 'WebAssembly\\.Memory'])
    {
        const made = new RegExp(`new\\s+${kind}\\s*\\(`, 'g');
        for (let at = 0; at < countOf(code, made); at++)
        {
            add(`new ${kind.replace('\\', '')}`);
        }
    }
    for (const match of code.matchAll(/new\s+ArrayBuffer\s*\(/g))
    {
        const index = /** @type {number} */ (match.index);
        const open = index + match[0].length - 1;
        // The body of a `new DataView(` is a struct or a scratch word of one call.
        if (/new\s+DataView\s*\(\s*$/.test(code.slice(Math.max(0, index - 40), index)))
        {
            continue;
        }
        if (!smallConstant(firstArgument(argumentsAt(code, open).text)))
        {
            add('new ArrayBuffer(n)');
        }
    }
    for (let at = 0; at < countOf(code, /\bmaxByteLength\b|\.toResizableBuffer\b/g); at++)
    {
        add('growable buffer');
    }
    // Names the file calls a maker by: its own, and an import `as` another one.
    /** @type {Map<string, string>} */
    const names = new Map(MAKERS.map(name=>[name, name]));
    for (const match of code.matchAll(/(?<![\w$])([A-Za-z]+)\s+as\s+([A-Za-z_$][\w$]*)/g))
    {
        if (MAKERS.includes(match[1]))
        {
            names.set(match[2], match[1]);
        }
    }
    for (const [name, maker] of names)
    {
        const defined = new RegExp(`function\\s*\\*?\\s*${name}\\s*\\(`).test(code);
        if (defined)
        {
            // A function of the file's own that takes the name: its calls are the file's.
            continue;
        }
        // An import or a re-export has no call, so a call is a use.
        const calls = new RegExp(`(?<![\\w$.])${name}\\s*\\(`, 'g');
        for (const call of code.matchAll(calls))
        {
            const open = /** @type {number} */ (call.index) + call[0].length - 1;
            // Handed a memory to place its words in, it makes none.
            if (!/(?<![\w$.])memory\s*[:,}]/.test(argumentsAt(code, open).text))
            {
                add(`${maker}()`);
            }
        }
    }
    return found;
}

/** @param {string} dir @returns {string[]} */
const sources = dir=>readdirSync(dir).flatMap(name=>{
    const path = join(dir, name);
    if (statSync(path).isDirectory())
    {
        return name === 'testing' || name === 'node_modules' ? [] : sources(path);
    }
    return /\.m?js$/.test(name) && !/(?:\.(?:test|itest)|fixtures?|-fixtures?)\.m?js$/.test(name)
        && !/\.fixture\./.test(name) ? [path] : [];
});

/**
 * The tree's sites by file from the repository root, files with none left out.
 *
 * @param {string[]} [roots]
 * @returns {Record<string, Record<string, number>>}
 */
export function scan(roots = ROOTS){
    /** @type {Record<string, Record<string, number>>} */
    const files = {};
    for (const root of roots)
    {
        for (const path of sources(root).sort())
        {
            const found = sites(readFileSync(path, 'utf8'));
            if (Object.keys(found).length > 0)
            {
                files[relative(ROOT, path).split('\\').join('/')] = Object.fromEntries(
                    Object.entries(found).sort(([a], [b])=>(a < b ? -1 : 1)));
            }
        }
    }
    return files;
}

/**
 * What differs from the baseline and the allowed list: a count above both is
 * new, one below the baseline a baseline to shrink.
 *
 * @param {Record<string, Record<string, number>>} now
 * @param {Record<string, Record<string, { count: number, reason: string }>>} baseline
 * @param {Record<string, Record<string, number>>} [allowed]
 * @returns {{ added: string[], stale: string[] }}
 */
export function compare(now, baseline, allowed = ALLOWED){
    /** @type {string[]} */
    const added = [];
    /** @type {string[]} */
    const stale = [];
    for (const file of new Set([...Object.keys(now), ...Object.keys(baseline)]))
    {
        const here = now[file] ?? {};
        const kept = baseline[file] ?? {};
        const free = allowed[file] ?? {};
        for (const key of new Set([...Object.keys(here), ...Object.keys(kept),
            ...Object.keys(free)]))
        {
            const count = here[key] ?? 0;
            const based = kept[key]?.count ?? 0;
            const allow = free[key] ?? 0;
            if (count > based + allow)
            {
                added.push(`${file}: ${key} (${count}, the baseline ${based}`
                    + `${allow > 0 ? `, allowed ${allow}` : ''})`);
            }
            else if (based > 0 && count - allow < based)
            {
                stale.push(`${file}: ${key} (${count}, the baseline ${based})`);
            }
        }
    }
    return { added, stale };
}

/** @param {Record<string, Record<string, number>>} files */
const total = files=>Object.values(files)
    .reduce((sum, keys)=>sum + Object.values(keys).reduce((a, b)=>a + b, 0), 0);

if (isMain(import.meta.url))
{
    const now = scan();
    const kept = JSON.parse(readFileSync(BASELINE, 'utf8')).files;
    if (process.argv.includes('--write'))
    {
        /** @type {Record<string, Record<string, { count: number, reason: string }>>} */
        const files = {};
        for (const [file, keys] of Object.entries(now))
        {
            for (const [key, count] of Object.entries(keys))
            {
                const left = count - (ALLOWED[file]?.[key] ?? 0);
                const reason = kept[file]?.[key]?.reason;
                if (left > 0 && reason !== undefined)
                {
                    (files[file] ??= {})[key] = { count: Math.min(left, kept[file][key].count),
                        reason };
                }
            }
        }
        writeFileSync(BASELINE, `${JSON.stringify({ about: JSON.parse(readFileSync(BASELINE,
            'utf8')).about, files }, null, 1)}\n`);
        const written = Object.values(files).reduce((sum, keys)=>sum
            + Object.values(keys).reduce((a, b)=>a + b.count, 0), 0);
        console.log(`machine buffer: baseline written, ${written} sites`);
        process.exit(0);
    }
    if (process.argv.includes('--list'))
    {
        for (const [file, keys] of Object.entries(now))
        {
            console.log(`${file}: ${Object.entries(keys).map(([k, n])=>`${k} ${n}`).join(', ')}`);
        }
    }
    const { added, stale } = compare(now, kept);
    if (added.length > 0)
    {
        console.error('machine buffer: a site that makes memory outside the machine buffer'
            + ' (the guest\'s memory is the application\'s only memory; put it in a region of'
            + ' it, roadmap/one-machine-buffer.md):\n  ' + added.join('\n  '));
    }
    if (stale.length > 0)
    {
        console.error('machine buffer: fewer than the baseline holds; shrink it'
            + ' (node tools/checks/check-machine-buffer.mjs --write):\n  ' + stale.join('\n  '));
    }
    if (added.length + stale.length > 0)
    {
        process.exit(1);
    }
    console.log(`machine buffer: ${total(now)} sites, none past the baseline and the allowed`);
}
