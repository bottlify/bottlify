#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a value of the pointer's width passed through a pointer as a dword. A parameter a
 * signature types as a pointer out (`void **`, `LPOLESTR *`: `outsOf` in signature.js), a
 * handle or a size (`PHANDLE`, `SIZE_T *`) holds eight bytes in a 64-bit process: one written
 * with `set32` leaves the high half as it was, and the program goes on with another address
 * or handle; one read with `u32` is cut. The way is `setPtr`, `setIptr` and `ptr`.
 *
 * The signature is the comment above the spec (`/** HRESULT Name(...) *\/`) or its text (`sig`),
 * the parameters the names its handler or method destructures, by their dword in the 32-bit
 * layout, as the bridge hands them. A helper of the same file that writes a dword through its
 * first parameter is such a write; one of another file is not followed, and its test at both
 * widths (`testAtWidths`) is what holds it.
 *
 * What is there today is the baseline (`pointer-outs-baseline.json`), by file; it only shrinks.
 *
 *     node tools/checks/check-pointer-outs.mjs [--write] [--list]
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';
import { outsOf, paramsOf, wordsOf } from '../../modules/core/src/system/signature.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const LAYERS = join(ROOT, 'modules/core/src/layers');
const BASELINE = new URL('./pointer-outs-baseline.json', import.meta.url);

/** A signature comment's start, its function's name in group 1. */
const SIGNATURE = /\/\*\*\s*(?:\r?\n\s*\*)?\s*(?:[A-Za-z_][\w]*\s+)+?\**\s*(\w+)\s*\(/g;
/** Where a handler or a method destructures its arguments, the list in group 1. */
const ARGUMENTS = [
    /\bhandler\s*:\s*(?:async\s*)?\(\s*(?:\/\*\*[^*]*\*\/\s*)?\[([^\]]*)\]/,
    /\binvoke\s*:\s*(?:async\s*)?\(\s*[\w$]+\s*,\s*(?:\/\*\*[^*]*\*\/\s*)?\[([^\]]*)\]/,
    /^\s*[\w$]+\s*:\s*(?:async\s*)?\(\s*[\w$]+\s*,\s*\[([^\]]*)\]/,
    /\bfn\(\s*\d+\s*,\s*\(\[([^\]]*)\]/,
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
 * Where the block opened at `open` closes: its braces counted, or its parentheses, a
 * string's or a comment's skipped.
 *
 * @param {string} text @param {number} open @param {string} [pair]
 */
function blockEnd(text, open, pair = '{}'){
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
        else if (c === pair[0] || c === pair[1])
        {
            depth += c === pair[0] ? 1 : -1;
            if (depth === 0)
            {
                return i + 1;
            }
        }
    }
    return text.length;
}

/**
 * A spec's signature said as its text (`sig: 'NTSTATUS Name(' + '...)'`, or the first argument
 * of `signed`), the text in group 1.
 */
const SAID = /\b(?:sig\s*:|signed\()\s*((?:'(?:[^'\\]|\\.)*'\s*\+?\s*)+)/g;

/** The types that are a pointer to a value of the pointer's width, and those values. */
const WIDE_OUTS = /^(?:P|LP)(?:HANDLE|SIZE_T|SSIZE_T|(?:DWORD|ULONG|LONG|UINT|INT)_PTR|HKEY|HMODULE)$/;
const WIDE = /^(?:HANDLE|SIZE_T|SSIZE_T|(?:DWORD|ULONG|LONG|UINT|INT)_PTR|HKEY|HMODULE|size_t)$/;

/**
 * The dwords of a signature's parameters, in the 32-bit layout, through which a value of the
 * pointer's width passes: a pointer (`outsOf`), a handle or a size (`PHANDLE`, `SIZE_T *`).
 *
 * @param {string} list
 */
function wideOuts(list){
    const outs = new Set(outsOf(list));
    paramsOf(list).reduce((word, param)=>{
        const type = param.replace(/\b(IN|OUT|OPTIONAL|const|CONST)\b|_In\w*_|_Out\w*_/g, ' ').trim();
        const named = type.split(/[\s*]+/)[0];
        const stars = (type.match(/\*/g) ?? []).length;
        if (stars === 0 && WIDE_OUTS.test(named) || stars === 1 && WIDE.test(named))
        {
            outs.add(word);
        }
        return word + wordsOf(param);
    }, 0);
    return [...outs];
}

/**
 * Where the spec is that `signed` is given by name, or by a call of the function of this file
 * that makes it: `signed('...', readText(true))`.
 *
 * @param {string} text @param {string} given  what follows the signature
 * @returns {{ from: number, to: number } | null}
 */
function makerOf(text, given){
    const name = /^\s*,\s*([\w$]+)\s*[(),]/.exec(given)?.[1].replace(/[$]/g, '\\$&');
    const made = name && new RegExp(String.raw`\bconst ${name}\s*=|\bfunction ${name}\s*\(`)
        .exec(text);
    const open = made ? text.indexOf('{', made.index) : -1;
    return made && open >= 0 ? { from: made.index, to: blockEnd(text, open) } : null;
}

/**
 * Each signature of a file with its name, its parameters, and where the spec it is of goes.
 *
 * @param {string} text
 * @returns {{ name: string, list: string, from: number, to: number }[]}
 */
function signatures(text){
    const comments = [...text.matchAll(SIGNATURE)];
    /** @type {{ name: string, list: string, from: number, to: number }[]} */
    const found = [];
    comments.forEach((match, index)=>{
        const at = match.index ?? 0;
        const list = paramsAt(text, at, match[1]);
        // The spec or method the comment is over: its first brace's block,
        // and no further than the next signature.
        const from = text.indexOf('*/', at) + 2;
        const limit = comments[index + 1]?.index ?? text.length;
        const open = text.indexOf('{', from);
        if (list !== null && open >= 0 && open <= limit && open - from <= 200)
        {
            found.push({ name: match[1], list, from, to: Math.min(blockEnd(text, open), limit) });
        }
    });
    for (const match of text.matchAll(SAID))
    {
        const said = [...match[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)].map(one=>one[1]).join('');
        const parts = /(\w+)\s*\((.*)\)/.exec(said);
        const from = match.index ?? 0;
        const called = match[0].startsWith('signed(');
        const open = called ? from + 'signed'.length : text.lastIndexOf('{', from);
        if (parts && open >= 0)
        {
            const to = blockEnd(text, open, called ? '()' : '{}');
            found.push({ name: parts[1], list: parts[2], from, to });
            const made = called ? makerOf(text, text.slice(from + match[0].length, to)) : null;
            if (made)
            {
                found.push({ name: parts[1], list: parts[2], ...made });
            }
        }
    }
    return found;
}

/** A dword's writers and readers. */
const DWORD = String.raw`(?:\.(?:set32s?|u32)|(?<![\w.$])(?:putU32s?|writeU32|setU32|readU32))`;

/**
 * The file's helpers that write a dword through their first parameter: `answerOut(out, value)`.
 *
 * @param {string} text
 */
function dwordHelpers(text){
    /** @type {string[]} */
    const found = [];
    const helper = /\bconst ([\w$]+)\s*=\s*\(\s*([\w$]+)\s*,[^()]*\)\s*=>\s*(\{?)/g;
    for (const match of text.matchAll(helper))
    {
        const from = (match.index ?? 0) + match[0].length;
        const body = text.slice(from,
            match[3] ? blockEnd(text, from - 1) : text.indexOf(';', from));
        const write = new RegExp(String.raw`(?:\.set32|(?<![\w.$])(?:putU32|writeU32|setU32))\(\s*`
            + String.raw`(?:wholeAddress\(\s*)?${match[2].replace(/[$]/g, '\\$&')}\s*\)?\s*,`);
        // One that has both writes chooses by its caller's word.
        if (body.length < 600 && write.test(body) && !/\.set(?:Ptr|Iptr|64)\(/.test(body))
        {
            found.push(match[1]);
        }
    }
    return found;
}

/**
 * Each value of the pointer's width a file's handlers and methods pass as a dword.
 *
 * @param {string} text
 * @returns {{ name: string, line: number, write: string }[]}
 */
export function dwordOuts(text){
    /** @type {{ name: string, line: number, write: string }[]} */
    const found = [];
    const helpers = dwordHelpers(text).map(name=>name.replace(/[$]/g, '\\$&'));
    const writers = helpers.length === 0 ? DWORD
        : String.raw`(?:${DWORD}|(?<![\w.$])(?:${helpers.join('|')}))`;
    for (const { name: called, list, from, to } of signatures(text))
    {
        const outs = wideOuts(list);
        const segment = text.slice(from, to);
        const destructured = outs.length === 0 ? null
            : ARGUMENTS.map(pattern=>pattern.exec(segment)).find(Boolean);
        if (!destructured)
        {
            continue;
        }
        const names = destructured[1].split(',').map(each=>each.trim().replace(/\s*=[\s\S]*$/, ''));
        for (const word of outs)
        {
            const name = names[word];
            if (!name || !/^[\w$]+$/.test(name))
            {
                continue;
            }
            const write = new RegExp(String.raw`${writers}\(\s*(?:wholeAddress\(\s*)?`
                + String.raw`${name.replace(/[$]/g, '\\$&')}\b(?!\s*\)?\s*\+)[^;]*`, 'g');
            for (const one of segment.matchAll(write))
            {
                found.push({ name: called,
                    line: text.slice(0, from + (one.index ?? 0)).split('\n').length,
                    write: one[0].replace(/\s+/g, ' ').slice(0, 80) });
            }
        }
    }
    return found.sort((a, b)=>a.line - b.line);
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
