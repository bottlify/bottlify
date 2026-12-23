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
 * layout, as the bridge hands them. A helper of the same file that writes a dword through the
 * parameter it is passed as is such a write; one of another file is not followed, nor one that
 * passes it on, and its test at both widths (`testAtWidths`) is what holds it.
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
    // `handler: onKey((key, [, name, , result])=>...)`: the list beside what a wrapper found.
    /\(\(\s*[\w$]+\s*,\s*\[([^\]]*)\]\s*\)\s*=>/,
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

/**
 * The names of a value of the pointer's width that is no address: a size, a pointer-sized
 * integer, and the handles, whose typedefs no rule of spelling tells from `HRESULT` or `HOSTENT`.
 */
const WIDE_NAMES = `(?:${[
    'S?SIZE_T', '(?:DWORD|ULONG|LONG|UINT|INT)_PTR', '(?:\\w+_)?HANDLE',
    'H(?:US)?KEY', 'HMODULE', 'HINSTANCE', 'HGLOBAL', 'HLOCAL', 'HRSRC', 'HKL', 'HDPA', 'HDSA',
    'HWND', 'HICON', 'HCURSOR', 'HBITMAP', 'HRGN', 'HDC', 'HMENU', 'HBRUSH', 'HFONT', 'HPALETTE',
    'HIMAGELIST', 'HDWP', 'HMONITOR', 'HDESK', 'HWINSTA', 'HTHEME', 'HDROP', 'HDEVINFO',
    'HINTERNET', 'HCERTSTORE', 'HCERTCHAINENGINE', 'HCRYPT\\w+', 'HCATADMIN', 'HCATINFO',
    'SQLH(?:ENV|DBC|STMT|DESC|ANDLE)', 'PDH_H(?:QUERY|COUNTER|LOG)', 'HWAVE(?:IN|OUT)?',
    'HMIDI(?:IN|OUT|STRM)?', 'HMIXER(?:OBJ)?', 'HACM(?:DRIVER|DRIVERID|STREAM|OBJ)',
].join('|')})`;
/** The types that are a pointer to one, and those that are one. */
const WIDE_OUTS = new RegExp(`^(?:P|LP)${WIDE_NAMES}$`);
const WIDE = new RegExp(`^(?:${WIDE_NAMES}|size_t|uintptr_t|intptr_t)$`);
/** What such a name says and is not: a table of ntdll's, of its own layout. */
const NOT_WIDE = /^P?RTL_HANDLE$/;

/**
 * The dwords of a signature's parameters, in the 32-bit layout, through which a value of the
 * pointer's width passes: a pointer (`outsOf`), a handle or a size (`PHANDLE`, `SIZE_T *`).
 *
 * @param {string} list
 */
export function wideOuts(list){
    const outs = new Set(outsOf(list));
    paramsOf(list).reduce((word, param)=>{
        const type = param.replace(/\b(IN|OUT|OPTIONAL|const|CONST)\b|_In\w*_|_Out\w*_/g, ' ').trim();
        const named = type.split(/[\s*]+/)[0];
        const stars = (type.match(/\*/g) ?? []).length;
        if (!NOT_WIDE.test(named)
            && (stars === 0 && WIDE_OUTS.test(named) || stars === 1 && WIDE.test(named)))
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
 * What stands between a call's or a function's parentheses, by its commas.
 *
 * @param {string} text @param {number} open  where the parenthesis is
 */
function partsAt(text, open){
    const end = blockEnd(text, open, '()') - 1;
    /** @type {string[]} */
    const parts = [];
    let [depth, from] = [0, open + 1];
    for (let i = from; i < end; i++)
    {
        depth += '([{'.includes(text[i]) ? 1 : ')]}'.includes(text[i]) ? -1 : 0;
        if (text[i] === ',' && depth === 0)
        {
            parts.push(text.slice(from, i).trim());
            from = i + 1;
        }
    }
    return { parts: [...parts, text.slice(from, end).trim()], end: end + 1 };
}

/** A parameter written through as a dword: `set32(name, ...)`. @param {string} name */
const writtenBy = name=>String.raw`\(\s*(?:wholeAddress\(\s*)?${name.replace(/[$]/g, '\\$&')}\s*\)?\s*,`;

/**
 * The file's helpers that write a dword through a parameter, and which one it is:
 * `answerOut(out, value)`, `createKey(key, name, result)`.
 *
 * @param {string} text
 */
export function dwordHelpers(text){
    /** @type {Map<string, number[]>} */
    const found = new Map();
    for (const match of text.matchAll(/\bconst ([\w$]+)\s*=\s*(?:async\s*)?(?=\()/g))
    {
        const { parts, end } = partsAt(text, (match.index ?? 0) + match[0].length);
        const arrow = /^\s*=>\s*(\{?)/.exec(text.slice(end, end + 40));
        if (!arrow)
        {
            continue;
        }
        const from = end + arrow[0].length;
        const body = text.slice(from,
            arrow[1] ? blockEnd(text, from - 1) : text.indexOf(';', from));
        // A long body is a layer's own, whose names are others' too.
        const places = body.length > 2500 ? [] : parts.flatMap((part, at)=>{
            const name = /^[\w$]+(?=\s*(?:=|$))/.exec(part)?.[0];
            return name && new RegExp(String.raw`(?:\.set32|(?<![\w.$])(?:putU32|writeU32|setU32))`
                + writtenBy(name)).test(body)
                // One that has both writes chooses by its caller's word.
                && !new RegExp(String.raw`\.set(?:Ptr|Iptr|64)${writtenBy(name)}`).test(body)
                ? [at] : [];
        });
        if (places.length > 0)
        {
            found.set(match[1], places);
        }
    }
    return found;
}


/**
 * A dword's writes in one handler through the arguments at the places `outs`, by itself or
 * through a helper it hands one to.
 *
 * @param {string} segment  the handler's text @param {number[]} outs
 * @param {Map<string, number[]>} helpers  `dwordHelpers`
 * @returns {{ index: number, write: string }[]}
 */
export function dwordsThrough(segment, outs, helpers){
    const destructured = outs.length === 0 ? null
        : ARGUMENTS.map(pattern=>pattern.exec(segment)).find(Boolean);
    const names = (destructured?.[1] ?? '').split(',')
        .map(each=>each.trim().replace(/\s*=[\s\S]*$/, ''));
    const calls = helpers.size === 0 ? null : new RegExp(String.raw`(?<![\w.$])(?:${
        [...helpers.keys()].map(name=>name.replace(/[$]/g, '\\$&')).join('|')})(?=\()`, 'g');
    return outs.map(word=>names[word]).filter(name=>/^[\w$]+$/.test(name ?? '')).flatMap(name=>{
        const write = new RegExp(String.raw`${DWORD}\(\s*(?:wholeAddress\(\s*)?`
            + String.raw`${name.replace(/[$]/g, '\\$&')}\b(?!\s*\)?\s*\+)[^;]*`, 'g');
        const passed = calls === null ? [] : [...segment.matchAll(calls)].filter(call=>{
            const { parts } = partsAt(segment, (call.index ?? 0) + call[0].length);
            return helpers.get(call[0])?.some(at=>
                parts[at]?.replace(/^wholeAddress\(\s*([\w$]+)\s*\)$/, '$1') === name);
        }).map(call=>({ index: call.index, 0: `${call[0]}(${name})` }));
        return [...segment.matchAll(write), ...passed].map(one=>({ index: one.index ?? 0,
            write: one[0].replace(/\s+/g, ' ').slice(0, 80) }));
    });
}

/**
 * Each value of the pointer's width a file's handlers and methods pass as a dword.
 *
 * @param {string} text
 * @returns {{ name: string, line: number, write: string }[]}
 */
export function dwordOuts(text){
    const helpers = dwordHelpers(text);
    return signatures(text).flatMap(({ name, list, from, to })=>
        dwordsThrough(text.slice(from, to), wideOuts(list), helpers).map(({ index, write })=>
            ({ name, line: text.slice(0, from + index).split('\n').length, write })))
        .sort((x, y)=>x.line - y.line);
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
