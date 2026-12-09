#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a new crossing through the JS runtime in the modules' code:
 * `JSON.stringify`, `JSON.parse`, `postMessage`, `structuredClone`,
 * `new TextEncoder` and `new TextDecoder`. Each makes objects or strings per
 * call and crosses between parts of V8 (a serializer, a message queue, a
 * codec); a keeper request through JSON measured 26-27 us against 1.8-2.6 us
 * for the same request binary in shared memory. A site that runs once (at
 * startup, for a dump, a report or a file written) is fine and is written in
 * the baseline with its reason; a site that runs per call, frame or message
 * goes to a shared-memory link, channel or ring (`@bottlify/cellar`) or to a
 * numeric key.
 *
 * The baseline (`crossings-baseline.json`) holds, by file under modules/ and
 * by kind, how many sites there are, how many of them repeat (to be moved),
 * and why the rest are one-off. A count above it fails; a count below it fails
 * too, until `--write` writes the smaller count, so the baseline only shrinks.
 * `--write` never adds a file or a kind, and lowers the repeating count first:
 * the sites taken out are the ones the baseline says should go.
 *
 *     node tools/checks/check-crossings.mjs [--write] [--list]
 *
 * `--list` prints every counted site, by file, kind and line.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const MODULES = join(REPO_ROOT, 'modules');
const BASELINE = new URL('./crossings-baseline.json', import.meta.url);

/**
 * The kinds counted, each a pattern over code with comments and strings blanked.
 * A member of the same name (`a.structuredClone(`) is not a site; a spread
 * (`...structuredClone(`) is.
 */
export const KINDS = {
    'JSON.stringify': /(?<![\w$])(?<!(?:^|[^.])\.)JSON\s*\.\s*stringify\s*\(/g,
    'JSON.parse': /(?<![\w$])(?<!(?:^|[^.])\.)JSON\s*\.\s*parse\s*\(/g,
    // A call, never a method of that name being defined (`postMessage(m){`).
    postMessage: /(?<![\w$])postMessage\s*\(/g,
    structuredClone: /(?<![\w$])(?<!(?:^|[^.])\.)structuredClone\s*\(/g,
    'new TextEncoder': /(?<![\w$])new\s+TextEncoder\s*\(/g,
    'new TextDecoder': /(?<![\w$])new\s+TextDecoder\s*\(/g,
};

/** A character after which a `/` opens a regular expression, not a division. */
const BEFORE_REGEX = /[(,=:[!&|?{};+\-*%<>~^]/;
/** A keyword after which a `/` opens a regular expression. */
const KEYWORD = /(?<![\w$])(?:return|typeof|case|do|else|in|of|void|yield|await|throw)\s*$/;

/**
 * The code with comments, strings, regular expressions and template text
 * blanked, every line end kept: a name in a comment or a message is not a
 * site. A template's `${...}` parts stay code, nested to any depth, since a
 * site in one runs as any other.
 *
 * @param {string} code
 */
export function blank(code){
    const out = code.split('');
    /** Per open `${`, the brace depth inside it; a template resumes when it closes. */
    const holes = [];
    let depth = 0;
    /** The last character of code that is not space, to tell a regex from a division. */
    let last = '';
    /** @param {number} from @param {number} to */
    const clear = (from, to)=>{
        for (let i = from; i < to; i++)
        {
            if (out[i] !== '\n')
            {
                out[i] = ' ';
            }
        }
    };
    /**
     * The template's text from `at` (its backtick, or the `}` closing a hole) to
     * its end or its next `${`; answers where code resumes.
     *
     * @param {number} at
     */
    const template = at=>{
        let i = at + 1;
        while (i < code.length && code[i] !== '`' && !(code[i] === '$' && code[i + 1] === '{'))
        {
            i += code[i] === '\\' ? 2 : 1;
        }
        if (code[i] === '`')
        {
            clear(at, i + 1);
            return i + 1;
        }
        clear(at, i);
        holes.push(depth);
        depth++;
        return i + 2;
    };
    let i = 0;
    while (i < code.length)
    {
        const char = code[i];
        const next = code[i + 1];
        if (char === '/' && next === '/')
        {
            const end = code.indexOf('\n', i);
            clear(i, end < 0 ? code.length : end);
            i = end < 0 ? code.length : end;
        }
        else if (char === '/' && next === '*')
        {
            const end = code.indexOf('*/', i + 2);
            const stop = end < 0 ? code.length : end + 2;
            clear(i, stop);
            i = stop;
        }
        else if (char === '\'' || char === '"')
        {
            let j = i + 1;
            while (j < code.length && code[j] !== char && code[j] !== '\n')
            {
                j += code[j] === '\\' ? 2 : 1;
            }
            clear(i, j + 1);
            i = j + 1;
            last = 'a';
        }
        else if (char === '/' && (last === '' || BEFORE_REGEX.test(last)
            || (last === 'a' && KEYWORD.test(code.slice(Math.max(0, i - 12), i)))))
        {
            let j = i + 1;
            let inClass = false;
            while (j < code.length && code[j] !== '\n' && (inClass || code[j] !== '/'))
            {
                inClass = code[j] === '[' ? true : code[j] === ']' ? false : inClass;
                j += code[j] === '\\' ? 2 : 1;
            }
            clear(i, j + 1);
            i = j + 1;
            last = 'a';
        }
        else if (char === '`')
        {
            i = template(i);
            last = 'a';
        }
        else
        {
            if (char === '{')
            {
                depth++;
            }
            else if (char === '}')
            {
                depth--;
                if (holes.length > 0 && holes[holes.length - 1] === depth)
                {
                    holes.pop();
                    i = template(i);
                    last = 'a';
                    continue;
                }
            }
            if (!/\s/.test(char))
            {
                last = /[\w$)\]]/.test(char) ? 'a' : char;
            }
            i++;
        }
    }
    return out.join('');
}

/**
 * Whether the call whose `(` is at `open` is a method definition: its closing
 * parenthesis followed by a block.
 *
 * @param {string} code @param {number} open
 */
function defines(code, open){
    let depth = 0;
    let at = open;
    for (; at < code.length; at++)
    {
        depth += code[at] === '(' ? 1 : code[at] === ')' ? -1 : 0;
        if (depth === 0)
        {
            break;
        }
    }
    return /^\s*\{/.test(code.slice(at + 1, at + 20));
}

/**
 * Every site in one file's text, by kind, with its line.
 *
 * @param {string} text
 * @returns {Record<string, number[]>}
 */
export function sites(text){
    const code = blank(text);
    // A function of the file's own named postMessage (user32's post into the
    // guest's queue): a bare call is that function, only a method call crosses.
    const local = /(?:function\s+postMessage|(?:const|let|var)\s+postMessage\s*=)(?![\w$])/.test(code);
    /** @type {Record<string, number[]>} */
    const found = {};
    for (const [kind, pattern] of Object.entries(KINDS))
    {
        for (const match of code.matchAll(pattern))
        {
            const at = /** @type {number} */ (match.index);
            if (kind === 'postMessage' && (defines(code, at + match[0].length - 1)
                || (local && !/\.\s*$/.test(code.slice(Math.max(0, at - 8), at)))))
            {
                continue;
            }
            (found[kind] ??= []).push(code.slice(0, at).split('\n').length);
        }
    }
    return found;
}

/** @param {string} dir @returns {string[]} */
const sources = dir=>readdirSync(dir).flatMap(name=>{
    const path = join(dir, name);
    if (statSync(path).isDirectory())
    {
        return name === 'node_modules' ? [] : sources(path);
    }
    return /\.m?js$/.test(name) && !/\.(test|itest|fixture)\.m?js$/.test(name) ? [path] : [];
});

/**
 * The tree's sites, by file under modules/ (each module's `src/`), files with
 * none left out.
 *
 * @param {string} [root]
 * @returns {Record<string, Record<string, number[]>>}
 */
export function scan(root = MODULES){
    /** @type {Record<string, Record<string, number[]>>} */
    const files = {};
    const paths = readdirSync(root)
        .map(name=>join(root, name, 'src'))
        .filter(src=>statSync(src, { throwIfNoEntry: false })?.isDirectory())
        .flatMap(sources)
        .sort();
    for (const path of paths)
    {
        const found = sites(readFileSync(path, 'utf8'));
        if (Object.keys(found).length > 0)
        {
            files[relative(root, path).split('\\').join('/')] = found;
        }
    }
    return files;
}

/**
 * @typedef {object} Entry One file's sites of one kind in the baseline.
 * @property {number} count how many there are
 * @property {number} repeating how many of them run per call, frame or message
 * @property {string} reason why the others run once, or what moves the repeating ones
 */

/**
 * What differs from the baseline: a count above it (or a kind it does not
 * hold) is new, one below it a baseline to shrink; an entry without a reason,
 * or more repeating than it counts, is wrong.
 *
 * @param {Record<string, Record<string, number[]>>} now
 * @param {Record<string, Record<string, Entry>>} baseline
 * @returns {{ added: string[], stale: string[], invalid: string[] }}
 */
export function compare(now, baseline){
    /** @type {string[]} */
    const added = [];
    /** @type {string[]} */
    const stale = [];
    /** @type {string[]} */
    const invalid = [];
    for (const file of new Set([...Object.keys(now), ...Object.keys(baseline)]))
    {
        const here = now[file] ?? {};
        const kept = baseline[file] ?? {};
        for (const kind of new Set([...Object.keys(here), ...Object.keys(kept)]))
        {
            const count = here[kind]?.length ?? 0;
            const entry = kept[kind];
            const allowed = entry?.count ?? 0;
            if (entry && (typeof entry.reason !== 'string' || entry.reason.trim() === ''
                || !(entry.repeating >= 0 && entry.repeating <= entry.count)))
            {
                invalid.push(`${file}: ${kind} (a reason, and repeating within 0..count)`);
            }
            if (count > allowed)
            {
                added.push(`${file}: ${kind} at line ${(here[kind] ?? []).join(', ')}`
                    + ` (${count}, the baseline ${allowed})`);
            }
            else if (count < allowed)
            {
                stale.push(`${file}: ${kind} (${count}, the baseline ${allowed})`);
            }
        }
    }
    return { added, stale, invalid };
}

/**
 * The baseline lowered to what is there now: counts only fall, the repeating
 * ones first, and an entry with none left goes. Nothing is added.
 *
 * @param {Record<string, Record<string, number[]>>} now
 * @param {Record<string, Record<string, Entry>>} baseline
 * @returns {Record<string, Record<string, Entry>>}
 */
export function shrink(now, baseline){
    /** @type {Record<string, Record<string, Entry>>} */
    const files = {};
    for (const [file, kinds] of Object.entries(baseline))
    {
        for (const [kind, entry] of Object.entries(kinds))
        {
            const count = Math.min(entry.count, now[file]?.[kind]?.length ?? 0);
            if (count > 0)
            {
                const repeating = Math.max(0, entry.repeating - (entry.count - count));
                (files[file] ??= {})[kind] = { ...entry, count, repeating };
            }
        }
    }
    return files;
}

/** @param {Record<string, Record<string, Entry>>} files @param {'count'|'repeating'} field */
const total = (files, field)=>Object.values(files)
    .reduce((sum, kinds)=>sum + Object.values(kinds).reduce((a, entry)=>a + entry[field], 0), 0);

if (isMain(import.meta.url))
{
    const now = scan();
    const document = JSON.parse(readFileSync(BASELINE, 'utf8'));
    if (process.argv.includes('--list'))
    {
        for (const [file, kinds] of Object.entries(now))
        {
            for (const [kind, lines] of Object.entries(kinds))
            {
                const entry = document.files[file]?.[kind];
                console.log(`${file}: ${kind} at ${lines.join(', ')}`
                    + (entry ? ` - ${entry.repeating} repeating; ${entry.reason}`
                        : ' - not in the baseline'));
            }
        }
    }
    if (process.argv.includes('--write'))
    {
        document.files = shrink(now, document.files);
        writeFileSync(BASELINE, `${JSON.stringify(document, null, 1)}\n`);
        console.log(`crossings: baseline written, ${total(document.files, 'count')} sites,`
            + ` ${total(document.files, 'repeating')} repeating`);
    }
    const { added, stale, invalid } = compare(now, document.files);
    if (added.length > 0)
    {
        console.error('crossings: a JSON, postMessage, structuredClone or new TextEncoder/Decoder'
            + ' the baseline does not hold; use a numeric key, a binary encoding in shared memory'
            + ' (@bottlify/cellar) or a codec made once:\n  ' + added.join('\n  '));
    }
    if (stale.length > 0)
    {
        console.error('crossings: fewer than the baseline holds; shrink it'
            + ' (node tools/checks/check-crossings.mjs --write):\n  ' + stale.join('\n  '));
    }
    if (invalid.length > 0)
    {
        console.error('crossings: a baseline entry is malformed:\n  ' + invalid.join('\n  '));
    }
    if (added.length + stale.length + invalid.length > 0)
    {
        process.exit(1);
    }
    console.log(`crossings: ${total(document.files, 'count')} sites, `
        + `${total(document.files, 'repeating')} of them repeating, none past the baseline`);
}
