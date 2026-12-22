#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a pointer out written as a dword. A parameter a signature comment
 * types as a pointer out (`void **`, `IUnknown **`, `LPOLESTR *`: `outsOf`
 * in check-wide-arguments.mjs) holds eight bytes in a 64-bit process, and a
 * handler or COM method that writes it with `set32` or `set32s` (or a local
 * `putU32`, `putU32s`, `writeU32`, `setU32`) leaves the high half as it was and the
 * pointer cut: the program then calls through, or frees, another address.
 * The write is `setPtr` (an address) or `setIptr` (a pointer-sized handle).
 *
 * The signature is the spec's `sig`, or the comment above it
 * (`/** HRESULT Name(...) *\/`), the parameters the names the handler (`handler: ([a, b])=>`) or method
 * (`invoke: (self, [a, b])=>`, `Name: (object, [a, b])=>`) destructures, there
 * or from `args` in its body, by their dword in the 32-bit layout, as the bridge hands them.
 *
 * What is there today is the baseline (`pointer-outs-baseline.json`), by
 * file, so the check passes now and a new one fails it; the baseline only
 * shrinks, as check-guest-access.mjs's does.
 *
 *     node tools/checks/check-pointer-outs.mjs [--write] [--list]
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';
import { outsOf } from '../../modules/core/src/system/signature.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const LAYERS = join(ROOT, 'modules/core/src/layers');
const BASELINE = new URL('./pointer-outs-baseline.json', import.meta.url);

/** A signature comment's start, its function's name in group 1. */
const SIGNATURE = /\/\*\*\s*(?:\r?\n\s*\*)?\s*(?:[A-Za-z_][\w]*\s+)+?\**\s*(\w+)\s*\(/g;
/** A spec's `sig`: string literals joined, in group 1. */
const SIG = /\bsig\s*:\s*('(?:[^'\\]|\\.)*'(?:\s*\+\s*'(?:[^'\\]|\\.)*')*)/g;
/** Where a handler or a method destructures its arguments, the list in group 1. */
const ARGUMENTS = [
    /\bhandler\s*:\s*(?:async\s*)?\(\s*(?:\/\*\*[^*]*\*\/\s*)?\[([^\]]*)\]/,
    /\binvoke\s*:\s*(?:async\s*)?\(\s*[\w$]+\s*,\s*(?:\/\*\*[^*]*\*\/\s*)?\[([^\]]*)\]/,
    /^\s*[\w$]+\s*:\s*(?:async\s*)?\(\s*[\w$]+\s*,\s*\[([^\]]*)\]/,
    /\bconst\s*\[([^\]]*)\]\s*=\s*args\b/,
];

/**
 * The parameter list of the signature that starts at `at`, across lines,
 * the comment's stars taken out; null where it does not close in the comment.
 *
 * @param {string} text @param {number} at @param {string} name
 */
function paramsAt(text, at, name){
    const end = text.indexOf('*/', at);
    const head = text.indexOf(`${name}(`, at);
    if (end < 0 || head < 0 || head > end)
    {
        return null;
    }
    let depth = 0;
    for (let i = head + name.length; i < end; i++)
    {
        depth += text[i] === '(' ? 1 : text[i] === ')' ? -1 : 0;
        if (depth === 0)
        {
            return text.slice(head + name.length + 1, i).replace(/\n\s*\*/g, ' ')
                .replace(/\s+/g, ' ').trim();
        }
    }
    return null;
}

/**
 * Where the block opened at `open` closes: its braces counted, a string's or
 * a comment's skipped.
 *
 * @param {string} text @param {number} open
 */
function blockEnd(text, open){
    let depth = 0;
    for (let i = open; i < text.length; i++)
    {
        const c = text[i];
        if (c === '/' && text[i + 1] === '*')
        {
            i = text.indexOf('*/', i + 2) + 1 || text.length;
        }
        else if (c === '/' && text[i + 1] === '/')
        {
            i = text.indexOf('\n', i) < 0 ? text.length : text.indexOf('\n', i);
        }
        else if (c === "'" || c === '"' || c === '`')
        {
            for (i++; i < text.length && text[i] !== c; i++)
            {
                i += text[i] === '\\' ? 1 : 0;
            }
        }
        else if (c === '{' || c === '}')
        {
            depth += c === '{' ? 1 : -1;
            if (depth === 0)
            {
                return i + 1;
            }
        }
    }
    return text.length;
}

/**
 * The writes in a spec's text that put a pointer out down as a dword.
 *
 * @param {string} name @param {string} list  its parameters
 * @param {string} text @param {number} from @param {number} to  the spec's, in the file
 */
function writesIn(name, list, text, from, to){
    const segment = text.slice(from, to);
    const destructured = ARGUMENTS.map(pattern=>pattern.exec(segment)).find(Boolean);
    const names = (destructured?.[1] ?? '').split(',')
        .map(each=>each.trim().replace(/\s*=[\s\S]*$/, ''));
    return outsOf(list).map(word=>names[word]).filter(out=>/^[\w$]+$/.test(out ?? ''))
        .flatMap(out=>{
            const write = new RegExp(
                String.raw`(?:\.set32s?|(?<![\w.$])(?:putU32s?|writeU32|setU32))\(\s*`
                + String.raw`(?:wholeAddress\(\s*)?${out.replace(/[$]/g, '\\$&')}\b[^;]*`, 'g');
            return [...segment.matchAll(write)].map(one=>({ name,
                line: text.slice(0, from + (one.index ?? 0)).split('\n').length,
                write: one[0].replace(/\s+/g, ' ').slice(0, 80) }));
        });
}

/**
 * Each pointer out a file's handlers and methods write as a dword.
 *
 * @param {string} text
 * @returns {{ name: string, line: number, write: string }[]}
 */
export function dwordOuts(text){
    const starts = [...text.matchAll(SIGNATURE)];
    const commented = starts.flatMap((match, index)=>{
        const at = match.index ?? 0;
        const list = paramsAt(text, at, match[1]);
        // The spec or method the comment is over: its first brace's block,
        // and no further than the next signature.
        const close = text.indexOf('*/', at) + 2;
        const limit = starts[index + 1]?.index ?? text.length;
        const open = text.indexOf('{', close);
        return list === null || open < 0 || open > limit || open - close > 200 ? []
            : writesIn(match[1], list, text, close, Math.min(blockEnd(text, open), limit));
    });
    const declared = [...text.matchAll(SIG)].flatMap(match=>{
        const sig = match[1].replace(/'\s*\+\s*'/g, '').slice(1, -1);
        const parts = /(\w+)\s*\((.*)\)\s*;?$/s.exec(sig);
        const open = text.lastIndexOf('{', match.index);
        return parts === null || open < 0 ? []
            : writesIn(parts[1], parts[2], text, open, blockEnd(text, open));
    });
    return [...commented, ...declared].sort((a, b)=>a.line - b.line);
}

/** @param {string} dir @returns {string[]} */
function sources(dir){
    /** @type {string[]} */
    const out = [];
    for (const name of readdirSync(dir))
    {
        const path = join(dir, name);
        if (statSync(path).isDirectory())
        {
            out.push(...sources(path));
        }
        else if (name.endsWith('.js') && !/\.(i?test|fixture|x86|x64)\.js$/.test(name))
        {
            out.push(path);
        }
    }
    return out;
}

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    /** @type {Record<string, number>} */
    const counts = {};
    /** @type {Record<string, string[]>} */
    const listed = {};
    for (const file of sources(LAYERS))
    {
        const found = dwordOuts(readFileSync(file, 'utf8'));
        if (found.length > 0)
        {
            const where = relative(ROOT, file).replace(/\\/g, '/');
            counts[where] = found.length;
            listed[where] = found.map(one=>`${one.line} ${one.name}: ${one.write}`);
        }
    }
    const total = Object.values(counts).reduce((a, b)=>a + b, 0);
    if (args.includes('--write'))
    {
        const sorted = Object.fromEntries(Object.entries(counts)
            .sort(([a], [b])=>(a < b ? -1 : 1)));
        writeFileSync(BASELINE, `${JSON.stringify(sorted, null, 1)}\n`);
        console.log(`pointer outs: baseline written, ${total} written as a dword`);
        process.exit(0);
    }
    if (args.includes('--list'))
    {
        for (const [file, lines] of Object.entries(listed))
        {
            console.log(file);
            lines.forEach(one=>console.log(`  ${one}`));
        }
    }
    /** @type {Record<string, number>} */
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
    const failures = [];
    for (const file of new Set([...Object.keys(counts), ...Object.keys(baseline)]))
    {
        const now = counts[file] ?? 0;
        const was = baseline[file] ?? 0;
        if (now > was)
        {
            failures.push(`${file}: ${now} pointer outs written as a dword, the baseline ${was}:`
                + `\n    ${(listed[file] ?? []).join('\n    ')}`);
        }
        else if (now < was)
        {
            failures.push(`${file}: ${now}, fewer than the baseline ${was}; run with --write to`
                + ' keep the migration');
        }
    }
    if (failures.length > 0)
    {
        console.error(`check-pointer-outs:\n  ${failures.join('\n  ')}`);
        process.exit(1);
    }
    console.log(`pointer outs: ${total} written as a dword, none past the baseline`);
}
