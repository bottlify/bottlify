#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a running WebKit tab keeps for each of our functions its three compilers have compiled:
 * read from the tab's own pages as webkit-heaps.mjs reads them, so the engine is asked nothing.
 * The heavy part is not machine code. For every place where FTL's code may leave for slower code
 * the engine keeps where each variable of the function is, so a function weighs its exits times
 * its variables.
 *
 *     Malloc=1 node tools/run/webkit.mjs <bundle-id> --dist DIR --seconds 330 ... &
 *     node tools/run/webkit-functions.mjs --pid N --symbols FILE.debug [--dist DIR] [--top 20]
 *         [--rows FILE]
 *
 * `--dist` is the build the tab runs, made with names (BOTTLIFY_READABLE=1 npm run build): with
 * it each function's name is held to the text at its place and has its file, and the table by
 * part is told; `(name not found)` is one the text there does not declare. DFG's records are
 * weighed by the headers of the system's allocator, so they need `Malloc=1` in the tab's environment. Written
 * for WebKitGTK 2.52: another build's layout finds no function, which is said and is an error.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMain, number, option } from '../lib/common.mjs';
import { BEFORE_WORKERS, pointedAtLibraries } from '../lib/server.mjs';
import { blocksIn, classesIn, readProcess, structuresOf } from './webkit-heaps.mjs';

const PAGE = 4096;
const BLOCK = 16384;
const MB = 1048576;
/** The first atom past a block's header, and the atoms of a block. */
const [FIRST_ATOM, ATOMS] = [18, 1024];
/** Descriptors of exits lie eight to a segment. */
const [A_SEGMENT, DESCRIPTOR, VALUES_AT] = [8, 48, 24];
/** A variable's place in an exit: what it is and where. */
const A_VALUE = 9;
/** The bytes of an exit besides its descriptor and variables, by webkit-holds.mjs over 75,617. */
const EXIT_BESIDES = 107;
/** The words of an `UnlinkedFunctionExecutable`: past them lies another function's. */
const SOURCE_WORDS = 12;
/** More than an exit has variables, a function's own list bytes, and its machine code: what is
 * past that was read off a record being made or let go of, or is not one function's. */
const [VARIABLES, A_LIST, A_CODE] = [2000, 64 * 1024, 200 * 1024];
const NAMELESS = '(no name)';
/** Of a function whose place in the build declares none of its name. */
const NOT_FOUND = '(name not found)';

/**
 * @typedef {{ heap: string, tier: 'FTL' | 'DFG' | 'Baseline', name: string, at: number,
 *     used: boolean, exits: number, variables: number, bytes: number, code: number, beside: number,
 *     file?: string }} Row
 *     `at`: where the engine has it in its script; `used`: its function runs this code, not a
 *     newer; `variables`: over all exits; `bytes`: DFG's and Baseline's are 0 without `Malloc=1`,
 *     as is `beside`: what the function itself points at, its profiles and its calls' records;
 *     `code`: machine code
 */

/**
 * Words of a process by address; what is not there reads as 0.
 *
 * @param {Map<number, Uint32Array>} pages
 */
export function readerOf(pages){
    const word = (/** @type {number} */ at)=>
        pages.get(Math.floor(at / PAGE) * PAGE)?.[at % PAGE / 4] ?? 0;
    const quad = (/** @type {number} */ at)=>word(at + 4) * 2 ** 32 + word(at);
    const there = (/** @type {number} */ at)=>at > 2 ** 40 && at < 2 ** 47 && at % 8 === 0
        && pages.has(Math.floor(at / PAGE) * PAGE);
    /** A short string of the engine's own, of letters a name has. */
    const text = (/** @type {number} */ at)=>{
        const length = there(at) ? word(at + 4) : 0;
        if (length === 0 || length > 80 || word(at) === 0)
        {
            return null;
        }
        const from = quad(at + 8);
        let said = '';
        for (let i = 0; i < length; i++)
        {
            const letter = word(Math.floor((from + i) / 4) * 4) >>> (from + i) % 4 * 8 & 255;
            if (letter < 32 || letter > 126)
            {
                return null;
            }
            said += String.fromCharCode(letter);
        }
        return said;
    };
    return { word, quad, there, text };
}

/** @typedef {ReturnType<typeof readerOf>} Reader */

/**
 * The exits of one piece of FTL's code and the variables over all of them. Its descriptors are a
 * vector of segments whose own size agrees with the count beside it, which nothing else does.
 *
 * @param {Reader} read @param {number} code
 */
export function exitsOf(read, code){
    for (let at = code + 32; at < code + 720; at += 8)
    {
        const [exits, segments] = [read.quad(at), read.quad(at + 8)];
        const [room, size] = [read.word(at + 16), read.word(at + 20)];
        if (!(exits > 0 && exits < 2e5) || !read.there(segments)
            || size !== Math.ceil(exits / A_SEGMENT) || room < size
            || !read.there(read.quad(segments)))
        {
            continue;
        }
        let variables = 0;
        for (let i = 0; i < exits; i++)
        {
            const segment = read.quad(segments + Math.floor(i / A_SEGMENT) * 8);
            variables += read.word(read.quad(segment + i % A_SEGMENT * DESCRIPTOR + VALUES_AT));
        }
        // One being made or let go of points at what is another's by now.
        return variables > exits * VARIABLES ? { exits, variables: 0 } : { exits, variables };
    }
    return { exits: 0, variables: 0 };
}

/** The bytes the engine keeps for `exits` of so many `variables` in all. */
export const exitBytes = (/** @type {number} */ exits, /** @type {number} */ variables)=>
    exits === 0 ? 0 : exits * (DESCRIPTOR + EXIT_BESIDES
        + Math.ceil((variables / exits * A_VALUE + 4) / 16) * 16);

/**
 * The bytes of a record and of what it points at itself, by the allocator's headers. No step
 * further: past it lies what functions share, and a function would be told the whole of it.
 *
 * @param {Reader} read @param {number} record @param {(at: number) => boolean} isCell
 * @param {Set<number>} [seen]  what another function was told of already
 */
export function recordBytes(read, record, isCell, seen = new Set()){
    const chunk = (/** @type {number} */ at)=>{
        if (!read.there(at) || at % 16 !== 0 || isCell(at) || seen.has(at)
            || read.word(at - 4) !== 0)
        {
            return 0;
        }
        const size = read.word(at - 8) & ~7;
        return size >= 32 && size <= A_LIST && size % 16 === 0 ? size : 0;
    };
    const own = chunk(record);
    seen.add(record);
    let bytes = own;
    for (let at = record; at < record + own - 8; at += 8)
    {
        const next = read.quad(at);
        const size = chunk(next);
        if (size > 0)
        {
            seen.add(next);
            bytes += size;
        }
    }
    return bytes;
}

/**
 * The bytes of machine code of a compiler's record: its handle holds where the code begins and
 * ends, about the place it is entered at.
 *
 * @param {Reader} read @param {number} record
 */
export function codeBytes(read, record){
    let least = 0;
    // FTL's lies past its record's lists; whatever else lies about the place is wider.
    for (let at = record + 8; at < record + 720; at += 8)
    {
        const [entry, handle] = [read.quad(at), read.quad(at + 8)];
        for (let field = handle; read.there(handle) && field < handle + 72; field += 8)
        {
            const [from, end] = [read.quad(field), read.quad(field + 8)];
            if (entry > 0 && from <= entry && entry < end && end - from < A_CODE
                && (least === 0 || end - from < least))
            {
                least = end - from;
            }
        }
    }
    return least;
}

/**
 * Every compiled function of a process.
 *
 * @param {Map<number, Uint32Array>} pages @param {Map<number, string>} classes
 * @param {{ FTL: number, DFG: number, Baseline?: number }} tables  where each
 *     compiler's record has its functions
 * @returns {Row[]}
 */
export function functionsOf(pages, classes, tables){
    const read = readerOf(pages);
    const machines = [...blocksIn(pages)];
    const cells = new Set(machines.flatMap(([, blocks])=>blocks.map(one=>one.address)));
    const isCell = (/** @type {number} */ at)=>cells.has(Math.floor(at / BLOCK) * BLOCK);
    const classAt = (/** @type {number} */ at)=>
        read.there(at) ? classes.get(read.word(at)) : undefined;
    /** @param {number} from @param {number} words @param {string} name */
    const pointed = (from, words, name)=>{
        for (let at = from + 8; at < from + words * 8; at += 8)
        {
            if (classAt(read.quad(at)) === name)
            {
                return read.quad(at);
            }
        }
        return 0;
    };
    const describe = (/** @type {number} */ block)=>{
        const made = pointed(block, 40, 'FunctionExecutable');
        const source = made === 0 ? 0 : pointed(made, 30, 'UnlinkedFunctionExecutable');
        if (source === 0)
        {
            return { name: NAMELESS, used: false, at: 0 };
        }
        const wordsOf = (/** @type {number} */ from, /** @type {number} */ words)=>
            Array.from({ length: words }, (_, i)=>read.quad(from + 8 + i * 8));
        return { name: wordsOf(source, SOURCE_WORDS - 1).map(read.text)
            .findLast(text=>text !== null) ?? NAMELESS,
            used: wordsOf(made, 29).includes(block), at: read.word(source + 36) };
    };
    /** @type {Row[]} */
    const rows = [];
    const met = new Set();
    /** @type {Set<number>} */
    const weighed = new Set();
    /** @type {{ row: Row, block: number }[]} */
    const besides = [];
    for (const [machine, blocks] of machines)
    {
        for (const { words, address = 0 } of blocks)
        {
            for (let atom = FIRST_ATOM; atom < ATOMS; atom++)
            {
                if (!/^(?!Unlinked).*CodeBlock$/.test(classes.get(words[atom * 4]) ?? ''))
                {
                    continue;
                }
                const block = address + atom * 16;
                for (let at = block + 48; at < block + 272; at += 8)
                {
                    const code = read.quad(at);
                    const table = read.there(code) ? read.quad(code) : 0;
                    const tier = table === 0 ? null : table === tables.FTL ? 'FTL'
                        : table === tables.DFG ? 'DFG'
                            : table === tables.Baseline ? 'Baseline' : null;
                    if (tier === null || met.has(code))
                    {
                        continue;
                    }
                    met.add(code);
                    const { exits, variables } = tier === 'FTL' ? exitsOf(read, code)
                        : { exits: 0, variables: 0 };
                    rows.push({ heap: machine.toString(16), tier, ...describe(block), exits,
                        variables, bytes: tier === 'FTL' ? exitBytes(exits, variables)
                            : recordBytes(read, code, isCell, weighed),
                        code: codeBytes(read, code), beside: 0 });
                    besides.push({ row: rows[rows.length - 1], block });
                    break;
                }
            }
        }
    }
    // Once every compiler's record is told: a function points at its own too.
    for (const { row, block } of besides)
    {
        for (let at = block + 48; at < block + 272; at += 8)
        {
            row.beside += recordBytes(read, read.quad(at), isCell, weighed);
        }
    }
    return rows;
}

/**
 * Names a function by the build's own text, which the engine's name is held to: its place is where
 * its parameters begin, so what stands there is its declaration or the name is another's. The file
 * is the comment the bundler left above it.
 *
 * @param {string[]} texts  the build's scripts as the tab was given them (`asServed`)
 * @returns {(row: { name: string, at: number }) => { name: string, file?: string }}
 */
export function placerOf(texts){
    const files = texts.map(text=>({ text, marks: [...text.matchAll(
        /^\s*\/\/ ([\w@.-]*\/[\w@./:-]*\.js)(?:#\d+)?$/gm)] }));
    return ({ name, at })=>{
        if (name === NAMELESS)
        {
            return { name };
        }
        const met = new Set();
        for (const { text, marks } of files)
        {
            const before = text[at] === '(' ? text.slice(Math.max(0, at - 200), at) : '';
            const declared = /([\w$#]+)(?:\s*[=:]\s*|\s*)(?:async\s*)?(?:function\s*\*?\s*)?$/
                .exec(before)?.[1];
            if (declared === name)
            {
                met.add(marks.findLast(mark=>mark.index < at)?.[1]);
            }
        }
        // Two scripts may declare it at one place: a worker's copy of a page's file.
        const [file] = met;
        return met.size === 0 ? { name: NOT_FOUND } : { name, file: met.size === 1 ? file
            : undefined };
    };
}

/**
 * A build's script as tabs are given it: as it is, and as this tree's server hands it out, with the
 * libraries' names replaced by their paths (in comments too) and a worker's first import before it.
 *
 * @param {string} name @param {string} text
 */
export function asServed(name, text){
    const pointed = pointedAtLibraries(text);
    return [...new Set([text, pointed, ...name.endsWith('worker.js')
        ? [`${BEFORE_WORKERS}${pointed}`] : []])];
}

/** The part of the project a file is of: a layer's own folder, else the first two. */
export const partOf = (/** @type {string | undefined} */ file)=>file === undefined ? '(no file)'
    : (/^(?:\.\.\/)*(?:src\/layers\/[^/]+\/[^/]+|[^/]+\/[^/]+)/.exec(file)?.[0] ?? file);

/** All a function weighs. @param {Row} row */
const weightOf = row=>row.bytes + row.beside + row.code;

/**
 * Rows summed by a key, the heaviest first.
 *
 * @param {Row[]} rows @param {(row: Row) => string} key
 */
export function summed(rows, key){
    /** @type {Map<string, { bytes: number, count: number, exits: number, variables: number }>} */
    const sums = new Map();
    for (const row of rows)
    {
        const sum = sums.get(key(row)) ?? { bytes: 0, count: 0, exits: 0, variables: 0 };
        sums.set(key(row), { bytes: sum.bytes + weightOf(row), count: sum.count + 1,
            exits: sum.exits + row.exits, variables: sum.variables + row.variables });
    }
    return [...sums].sort((a, b)=>b[1].bytes - a[1].bytes);
}

/** @param {Row[]} rows @param {number} top @param {boolean} placed */
export function report(rows, top, placed){
    const mb = (/** @type {number} */ bytes)=>(bytes / MB).toFixed(2).padStart(7);
    const total = (/** @type {Row[]} */ some)=>some.reduce((all, row)=>all + weightOf(row), 0);
    const lines = [];
    for (const tier of /** @type {const} */ (['FTL', 'DFG', 'Baseline']))
    {
        const own = rows.filter(row=>row.tier === tier);
        const weighed = own.some(row=>row.bytes > 0);
        lines.push(`${tier}: ${own.length} functions, ` + (weighed
            ? `${mb(total(own)).trim()} MB, of it machine code ${
                mb(own.reduce((all, row)=>all + row.code, 0)).trim()} and beside the functions ${
                mb(own.reduce((all, row)=>all + row.beside, 0)).trim()}; of replaced code ${
                mb(total(own.filter(row=>!row.used))).trim()} in ${
                own.filter(row=>!row.used).length}`
            : 'bytes not measured (Malloc=1)')
            + (tier === 'FTL' ? `; ${own.reduce((all, row)=>all + row.exits, 0)} exits` : ''));
        const tables = /** @type {[string, (row: Row) => string][]} */ ([
            ['by heap', row=>row.heap],
            ...placed ? [['by part', (/** @type {Row} */ row)=>
                `${row.heap.slice(0, 5)} ${partOf(row.file)}`]] : [],
            ['by function', row=>`${row.heap.slice(0, 5)} ${row.name} ${row.file ?? ''}`]]);
        for (const [title, key] of weighed ? tables : [])
        {
            lines.push(` ${title}`, ...summed(own, key).slice(0, top).map(([name, sum])=>
                `${mb(sum.bytes)} MB ${String(sum.count).padStart(5)}  ${name.trim()}`
                + (sum.exits === 0 ? '' : `  ${sum.exits} exits x ${
                    Math.round(sum.variables / sum.exits)} variables`)));
        }
    }
    return lines.join('\n');
}

function main(){
    const args = process.argv.slice(2);
    const [pid, symbols, dist] = [number(args, '--pid', 0), option(args, '--symbols'),
        option(args, '--dist')];
    if (!pid || symbols === undefined || process.platform !== 'linux')
    {
        throw new Error('--pid of a WebKit tab on this Linux machine and --symbols are needed');
    }
    const { pages, library } = readProcess(pid);
    const names = execFileSync('nm', ['-C', symbols], { encoding: 'utf8', maxBuffer: 1 << 28 });
    const table = (/** @type {string} */ tier)=>{
        const at = new RegExp(`^([0-9a-f]+) \\w vtable for JSC::${tier}$`, 'm')
            .exec(names);
        // Past the offset to the top and the type's own record.
        return at === null ? 0 : library + parseInt(at[1], 16) + 16;
    };
    const rows = functionsOf(pages, structuresOf(pages, classesIn(names, library)),
        { FTL: table('FTL::JITCode'), DFG: table('DFG::JITCode'),
            Baseline: table('BaselineJITCode') });
    if (rows.length === 0)
    {
        throw new Error(`process ${pid} has no optimised function this reads by ${symbols}`);
    }
    if (dist !== undefined)
    {
        const placed = placerOf(readdirSync(dist, { recursive: true, encoding: 'utf8' })
            .filter(name=>name.endsWith('.js'))
            .flatMap(name=>asServed(name, readFileSync(join(dist, name), 'utf8'))));
        rows.forEach(row=>Object.assign(row, placed(row)));
    }
    const file = option(args, '--rows');
    if (file !== undefined)
    {
        writeFileSync(file, JSON.stringify(rows));
    }
    console.log(report(rows, number(args, '--top', 20), dist !== undefined));
}

if (isMain(import.meta.url))
{
    try
    {
        main();
    }
    catch (e){
        console.error(`not measured: ${/** @type {Error} */ (e).message}`);
        process.exitCode = 1;
    }
}
