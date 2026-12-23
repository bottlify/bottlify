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
 * layout, as the bridge hands them. A helper of the same file that writes a dword through that
 * parameter, or hands it on to one that does, is such a write. A handler made by a helper under
 * no signature, and one that writes through another file, is `check-out-widths.mjs`'s, which
 * calls every export as the process has it.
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
            found.push({ name: parts[1], list: parts[2], from,
                to: blockEnd(text, open, called ? '()' : '{}') });
        }
    }
    return found;
}

/** A dword's writers and readers. */
const DWORD = String.raw`(?:\.(?:set32s?|u32)|(?<![\w.$])(?:putU32s?|writeU32|setU32|readU32))`;

/** A name as a pattern. @param {string} name */
const literal = name=>name.replace(/[$]/g, '\\$&');

/** What writes a pointer whole, or picks the width by its caller's word. */
const WHOLE_WRITE = /\.set(?:Ptr|Iptr|64)\(/;

/**
 * The arguments of a call, whose parenthesis is at `open`, split at its own commas.
 *
 * @param {string} text @param {number} open
 */
function argumentsAt(text, open){
    const inside = text.slice(open + 1, blockEnd(text, open, '()') - 1);
    /** @type {string[]} */
    const parts = [''];
    let depth = 0;
    for (const c of inside)
    {
        depth += '([{'.includes(c) ? 1 : ')]}'.includes(c) ? -1 : 0;
        if (c === ',' && depth === 0)
        {
            parts.push('');
            continue;
        }
        parts[parts.length - 1] += c;
    }
    return parts.map(part=>part.trim());
}

/** An argument that is a name itself, whole or by its dword. @param {string} name */
const saidAs = name=>new RegExp(
    String.raw`^(?:(?:wholeAddress|Number|lowDword)\(\s*)?${literal(name)}\)?`
    + String.raw`(?:\s*>>>\s*0)?\)?$`);

/**
 * Where a piece of code writes a dword through one of `names`: by a dword's writer, or handing
 * it to a helper at a place that helper writes a dword through.
 *
 * @param {string} segment @param {string} name @param {Map<string, Set<number>>} helpers
 * @returns {{ index: number, write: string }[]}
 */
function dwordWrites(segment, name, helpers){
    /** @type {{ index: number, write: string }[]} */
    const found = [];
    const add = (/** @type {RegExpMatchArray} */ one, /** @type {string} */ said)=>found.push({
        index: one.index ?? 0, write: said.replace(/\s+/g, ' ').slice(0, 80) });
    const direct = new RegExp(String.raw`${DWORD}\(\s*(?:wholeAddress\(\s*)?${literal(name)}`
        + String.raw`\b(?!\s*\)?\s*\+)[^;]*`, 'g');
    for (const one of segment.matchAll(direct))
    {
        add(one, one[0]);
    }
    const as = saidAs(name);
    for (const one of segment.matchAll(/(?<![\w.$])([\w$]+)\(/g))
    {
        const places = helpers.get(one[1]);
        const open = (one.index ?? 0) + one[0].length - 1;
        const args = places ? argumentsAt(segment, open) : [];
        if (places && [...places].some(place=>as.test(args[place] ?? '')))
        {
            add(one, `${one[1]}(${args.join(', ')})`);
        }
    }
    return found;
}

/**
 * The helpers of a file that write a dword through a parameter, each with the places of those:
 * `answerOut(out, value)`, `openToken(process, out)`, and one that hands it on to such a helper.
 *
 * @param {string} text
 * @returns {Map<string, Set<number>>}
 */
export function dwordHelpers(text){
    /** @type {Map<string, Set<number>>} */
    const found = new Map();
    const helper = new RegExp(String.raw`\bconst ([\w$]+)\s*=\s*(?:async\s*)?`
        + String.raw`\(\s*([^()]*(?:\([^()]*\)[^()]*)*)\)\s*=>\s*(\{?)`, 'g');
    const defined = [...text.matchAll(helper)].map(match=>{
        const from = (match.index ?? 0) + match[0].length;
        return { name: match[1], body: text.slice(from,
            match[3] ? blockEnd(text, from - 1) : text.indexOf(';', from)),
        params: match[2].replace(/\/\*[^]*?\*\//g, '').split(',')
            .map(each=>each.trim().replace(/\s*=[\s\S]*$/, '')) };
    });
    // A read of a dword is one of a count as much as of a pointer: only a write says a helper cuts.
    for (let more = true; more;)
    {
        more = false;
        for (const { name, body, params } of defined)
        {
            const places = found.get(name) ?? new Set();
            params.forEach((param, place)=>{
                // One that has both writes chooses by its caller's word.
                const cuts = !/^[\w$]+$/.test(param) || places.has(place) || WHOLE_WRITE.test(body)
                    ? [] : dwordWrites(body, param, found);
                if (!cuts.some(one=>!/^\.u32|^readU32/.test(one.write)))
                {
                    return;
                }
                found.set(name, places.add(place));
                more = true;
            });
        }
    }
    return found;
}

/**
 * The dwords one handler or method passes a value of the pointer's width as.
 *
 * @param {string} segment  its source, the names of its arguments in it
 * @param {number[]} outs  the dwords that are a place of that width (`wideOuts`)
 * @param {Map<string, Set<number>>} helpers
 */
export function dwordsThrough(segment, outs, helpers){
    const destructured = outs.length === 0 ? null
        : ARGUMENTS.map(pattern=>pattern.exec(segment)).find(Boolean);
    const names = destructured?.[1].split(',')
        .map(each=>each.trim().replace(/\s*=[\s\S]*$/, '')) ?? [];
    return outs.filter(word=>/^[\w$]+$/.test(names[word] ?? ''))
        .flatMap(word=>dwordWrites(segment, names[word], helpers));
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
        dwordsThrough(text.slice(from, to), wideOuts(list), helpers).map(one=>({ name,
            line: text.slice(0, from + one.index).split('\n').length, write: one.write })))
        .sort((a, b)=>a.line - b.line);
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
