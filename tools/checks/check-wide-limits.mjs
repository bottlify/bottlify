/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when a UTF-16 string is read with a limit that is not plainly in bytes.
 *
 * The readers of `common/guest.js` a caller names the width to (`wstr`, `text`, `optionalText`,
 * `stringByteLength`) take their limit in bytes. One written in characters, `MAX_PATH` where
 * `MAX_PATH * 2` was meant, reads half of it, and a cut path or resource names another: a
 * FindResourceW of a name past 130 characters found nothing. A limit passes when it says bytes: a
 * product with 2, a choice by the width, a name ending in BYTES, a number or a constant of the
 * file's of 0x1000 or more (a bound, not a size), or a parameter handed on as it came. Text
 * read through `guest.W` or `text.read` counts characters at either width, and is not looked at.
 *
 *     node tools/checks/check-wide-limits.mjs [src]
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SRC = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, 'modules', 'core', 'src');

/** The readers, and the place of the limit among each one's arguments. */
export const READERS = new Map([['wstr', 1], ['text', 2], ['optionalText', 2],
    ['stringByteLength', 2]]);

/**
 * Limits in bytes that do not say so, by file and limit, and why each is: the list only shrinks.
 *
 * @type {Map<string, string>}
 */
export const KNOWN = new Map([
    ['modules/core/src/layers/win32/dwrite/functions.js length - 8 - (length & 1)',
        'the rest of a key whose length is in bytes'],
    ['modules/core/src/layers/win32/setupapi/stringtable.js end - id - extra - 4',
        'the rest of a table, its offsets in bytes'],
    ['modules/core/src/layers/win32/setupapi/stringtable.js end - at',
        'the rest of a table, its offsets in bytes'],
    ['modules/core/src/layers/win32/setupapi/stringtable.js room',
        'the rest of a table, its offsets in bytes'],
    ['modules/core/src/layers/win32/kernel32/spawn.js end - at',
        'the rest of an environment block, both ends addresses'],
    ['modules/core/src/layers/win32/ole32/propset.js size', 'a property\'s size in bytes'],
    ['modules/core/src/layers/win32/user32/controls.js block.size', 'a block\'s size in bytes'],
    ['modules/core/src/layers/win32/module.js Math.max(0, guest.u16(entry) - 4)',
        'a message table entry\'s length in bytes'],
]);

/** Parameters a reader hands on unchanged: the unit is its caller's. */
const PASSED_ON = new Set(['limit', 'maxLength', 'max', 'maxBytes']);
/** The least literal read as a bound rather than a size. */
const BOUND = 0x1000;

/**
 * The arguments of the call whose `(` is at `open`, split at top-level
 * commas; null when the call does not close.
 *
 * @param {string} code @param {number} open
 * @returns {string[] | null}
 */
export function argumentsAt(code, open){
    /** @type {string[]} */
    const args = [];
    let depth = 0;
    let start = open + 1;
    for (let at = open; at < code.length; at++)
    {
        const ch = code[at];
        if (ch === '(' || ch === '[' || ch === '{')
        {
            depth++;
        }
        else if (ch === ')' || ch === ']' || ch === '}')
        {
            depth--;
            if (depth === 0)
            {
                const last = code.slice(start, at).trim();
                if (last !== '' || args.length > 0)
                {
                    args.push(last);
                }
                return args;
            }
        }
        else if (ch === ',' && depth === 1)
        {
            args.push(code.slice(start, at).trim());
            start = at + 1;
        }
    }
    return null;
}

/**
 * Whether a limit says it is in bytes.
 *
 * @param {string} limit @param {string} [code]  the file's, for the constants it names
 */
export function inBytes(limit, code = ''){
    const text = limit.replace(/\s+/g, ' ');
    if (/\*\s*2\b|\b2\s*\*/.test(text) || /BYTES\b|^WHOLE$/.test(text) || PASSED_ON.has(text)
        || /\b(?:wide\w*|isWide|unicode|unit|width|size)\b/.test(text) && /[*?]/.test(text))
    {
        return true;
    }
    const named = /^[A-Z][A-Z0-9_]*$/.test(text)
        ? new RegExp(`\\bconst ${text} = ([^;]+);`).exec(code)?.[1] ?? '' : text;
    const [, value, shift] = /^(0x[0-9a-f]+|\d+)(?: << (\d+))?$/i.exec(named) ?? [];
    return value !== undefined && Number(value) * 2 ** Number(shift ?? 0) >= BOUND;
}

/**
 * Every read of a UTF-16 string in a file whose limit does not say bytes, with its line.
 *
 * @param {string} code
 * @returns {{ found: { line: number, limit: string }[], reads: number }}
 */
export function findCharacterLimits(code){
    /** @type {{ line: number, limit: string }[]} */
    const found = [];
    let reads = 0;
    const names = [...READERS.keys()].join('|');
    const call = new RegExp(`\\b(?:guest|memory|port)\\.(${names})\\(`, 'g');
    for (let match; (match = call.exec(code));)
    {
        const args = argumentsAt(code, match.index + match[0].length - 1) ?? [];
        const place = READERS.get(match[1]) ?? 0;
        const limit = args[place];
        // `counted`, after the limit, is a count its caller was given: in bytes, as it says.
        if (limit === undefined || (place === 2 && args[1] === 'false') || args[3] === 'true')
        {
            continue;
        }
        reads++;
        if (!inBytes(limit, code))
        {
            found.push({ line: code.slice(0, match.index).split('\n').length,
                limit: limit.replace(/\s+/g, ' ') });
        }
    }
    return { found, reads };
}

/** @param {string} dir @returns {string[]} */
function sources(dir){
    return readdirSync(dir).flatMap(name=>{
        const path = join(dir, name);
        if (statSync(path).isDirectory())
        {
            return sources(path);
        }
        return /\.js$/.test(name) && !/\.(test|itest|fixture)\.js$/.test(name) ? [path] : [];
    });
}

function main(){
    let reads = 0;
    let files = 0;
    /** @type {string[]} */
    const wrong = [];
    /** @type {Set<string>} */
    const seen = new Set();
    for (const path of sources(SRC))
    {
        const code = readFileSync(path, 'utf8');
        const name = relative(ROOT, path).split('\\').join('/');
        const { found, reads: here } = findCharacterLimits(code);
        files += here > 0 ? 1 : 0;
        reads += here;
        for (const { line, limit } of found)
        {
            const key = `${name} ${limit}`;
            if (KNOWN.has(key))
            {
                seen.add(key);
                continue;
            }
            wrong.push(`${name}:${line}: the limit "${limit}" is `
                + 'not in bytes: a count of characters cuts the string at half of it');
        }
    }
    for (const key of KNOWN.keys())
    {
        if (!seen.has(key))
        {
            wrong.push(`${key} is read no more: take it off KNOWN`
                + ' in tools/checks/check-wide-limits.mjs');
        }
    }
    for (const line of wrong)
    {
        console.error(line);
    }
    console.log(`wide limits: ${reads} reads in ${files} files, ${wrong.length} not in bytes,`
        + ` ${seen.size} known`);
    process.exitCode = wrong.length > 0 ? 1 : 0;
}

if (isMain(import.meta.url))
{
    main();
}
