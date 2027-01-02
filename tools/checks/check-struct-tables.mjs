/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when a structure's offsets are written down by hand in core: an
 * object literal of numbers closed by `SIZE`, or one that gives a pointer's
 * field a number. A structure is declared once with `system/layout.js` - its
 * fields in its header's order, its offsets at either width derived - and a
 * table kept beside a header drifted from it a field at a time: a 64-bit
 * table missed, a field read one slot off, a plausible number rather than an
 * error. A pointer's field is one a declaration in core calls `ptr`, `handle`
 * or `iptr`, or one named as the headers name theirs (`lpName`, `hEvent`).
 *
 * The tables still kept by hand are the baseline (`struct-tables-baseline.json`),
 * by file and count. A file past its count fails; a file under it fails too,
 * until `--write` records the smaller count, so a migration is kept. The
 * baseline is a debt, not a pardon: `--list` names the pointers in it, each a
 * field a 64-bit program may be misread at.
 *
 *     node tools/checks/check-struct-tables.mjs [--write] [--list]
 *
 * Fails too when a handler reads or writes its own structure by a number (`guest.u32(info + 4)`,
 * struct-fields.mjs) past what is at one place at both widths: PLAIN has the structures with no
 * pointer in them, and how far the others are the same. A 64-bit program's DISPPARAMS, QITAB and
 * COSERVERINFO were misread so.
 *
 * What it cannot see: a table without a SIZE whose fields' names say nothing,
 * one made by arithmetic on a width (`2 * word + 8`), and a field read in a helper the address
 * is handed to. The handlers it cannot take apart and the bytes with no structure's name are
 * counted as not measured. Those are found by reading, not by this check.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { fieldsByNumber, structureOf } from './struct-fields.mjs';

const SRC = join(REPO_ROOT, 'modules', 'core', 'src');
const BASELINE = new URL('./struct-tables-baseline.json', import.meta.url);

const NUMBER = String.raw`(?:0x[0-9a-fA-F]+|\d+)`;
/** `{ a: 0x00, b: 4 }`: two or more numeric fields and nothing else but comments. */
const GAP = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*\n)*`;
const TABLE = new RegExp(String.raw`\{${GAP}(?:\w+:\s*${NUMBER},${GAP})+\w+:\s*${NUMBER},?${GAP}\}`,
    'g');
const FIELD = new RegExp(String.raw`(\w+):\s*(${NUMBER})`, 'g');
const DECLARED = /\['(\w+)',\s*'(ptr|handle|iptr|[a-z]+\d*)'/g;
/** The headers' prefixes of a pointer or a handle. */
const NAMED = /^(?:lp|p|psz|lpsz|lpcsz|pfn|lpfn|h|hwnd|hbr)[A-Z]/;
/** A name long enough to be one structure's own: `InternalHigh`, `ai_next`, not `data`. */
const OWN = /[a-z][A-Z]|[a-z]_[a-z]/;

/**
 * The structures whose fields may be reached by a number: Infinity for one with no pointer, handle
 * or size in it, else where the last field begins that is at one place at both widths.
 *
 * @type {Readonly<Record<string, number>>}
 */
export const PLAIN = Object.freeze({
    CERT_CHAIN_POLICY_PARA: 8, CERT_CHAIN_POLICY_STATUS: 12, CHANGEFILTERSTRUCT: Infinity,
    CREATEFILE2_EXTENDED_PARAMETERS: 12, D3DXCONSTANTTABLE_DESC: Infinity, // pointerWords' own
    D3DXRTE_DESC: Infinity, D3DXRTS_DESC: Infinity, DATABLOCK_HEADER: Infinity,
    DXDIAG_INIT_PARAMS: 4,
    FILEMUIINFO: Infinity, FILETIME: Infinity, GLYPHSET: Infinity, GUID: Infinity, HEAP_SUMMARY: 4,
    IO_STATUS_BLOCK: 12, // both halves of each, under the width
    LARGE_INTEGER: Infinity, LDT_ENTRY: Infinity, LUID: Infinity, METAFILEPICT: 8, MMTIME: Infinity,
    OFSTRUCT: Infinity, ACL: Infinity, PERFORMANCE_INFORMATION: Infinity, // its tail by its width
    PERF_COUNTERSET_INFO: Infinity, POINT: Infinity, PRIVILEGE_SET: Infinity,
    PROCESSOR_NUMBER: Infinity, PROCESS_MEMORY_COUNTERS: 8, RECT: Infinity, REGHANDLE: Infinity,
    RGNDATA: Infinity, SAFEARRAY: 8, SCROLLBARINFO: Infinity, SID: Infinity, SIZE: Infinity,
    SIZEL: Infinity, STATPROPSETSTG: Infinity, STGOPTIONS: 4, SYSTEM_POWER_STATUS: Infinity,
    TIMECAPS: Infinity, TIME_FIELDS: Infinity, TRACEHANDLE: Infinity, UINT64: Infinity,
    ULARGE_INTEGER: Infinity, UNICODE_STRING: 2, VARIANT: 8,
    jmp_buf: Infinity, // i386's, whose unwinder this is
});
/** Bytes a signature gives no structure: what they hold is not measured. */
const UNTYPED = /^(?:LP|P)?(?:BYTE|UCHAR|VOID|FORMAT_STRING)$|^(?:void|char|unsigned)$/i;

/**
 * What is wrong in a source's fields by number, and how much of it is not measured.
 *
 * @param {string} file @param {string} text
 * @returns {{ wrong: string[], unread: number, untyped: number }}
 */
export function strayFields(file, text){
    const { fields, unread } = fieldsByNumber(file, text);
    const named = fields.map(field=>({ ...field,
        structure: structureOf(field.type, name=>Object.hasOwn(PLAIN, name)) }));
    const typed = named.filter(({ structure })=>!UNTYPED.test(structure));
    return { unread, untyped: named.length - typed.length,
        wrong: typed.filter(({ structure, last })=>last > (PLAIN[structure] ?? -1))
            .map(({ line, code, structure })=>`${file}:${line}: ${code}: ${structure} by a number;`
                + ' declare it with system/layout.js, or add it to PLAIN if it has no pointer') };
}

/** The fields declarations call pointers and nothing calls anything else.
 * @param {string[]} sources @returns {Set<string>} */
export function pointerFields(sources){
    /** @type {Set<string>} */
    const pointers = new Set();
    /** @type {Set<string>} */
    const others = new Set();
    for (const source of sources)
    {
        for (const [, name, kind] of source.matchAll(DECLARED))
        {
            (/^(?:ptr|handle|iptr)$/.test(kind) ? pointers : others).add(name);
        }
    }
    return new Set([...pointers].filter(name=>!others.has(name) && OWN.test(name)));
}

/**
 * The tables kept by hand in a source, each by its line and its pointers' fields.
 *
 * @param {string} source @param {Set<string>} pointers
 * @returns {{ line: number, pointers: string[] }[]}
 */
export function handTables(source, pointers){
    return [...source.matchAll(TABLE)].flatMap(match=>{
        const fields = [...match[0].matchAll(FIELD)].map(([, name, at])=>({ name, at: +at }));
        const last = /** @type {{ name: string, at: number }} */ (fields.at(-1));
        // Numbers that do not climb are no offsets: flags, counts, a record's zeros.
        const climbs = fields.every(({ at }, index)=>index === 0 || at > fields[index - 1].at);
        const held = climbs ? fields.filter(({ name, at })=>at % 4 === 0
            && (NAMED.test(name) || pointers.has(name))).map(field=>field.name) : [];
        const sized = last.name === 'SIZE' && fields.length > 2;
        return sized || held.length > 0
            ? [{ line: source.slice(0, match.index).split('\n').length, pointers: held }] : [];
    });
}

/** @param {string} directory @returns {string[]} */
const sources = directory=>readdirSync(directory).flatMap(name=>{
    const path = join(directory, name);
    return statSync(path).isDirectory() ? sources(path)
        : name.endsWith('.js') && !/\.(test|itest|fixture)\.js$/.test(name) ? [path] : [];
});

if (isMain(import.meta.url))
{
    const texts = new Map(sources(SRC).map(path=>
        [relative(SRC, path).split(sep).join('/'), readFileSync(path, 'utf8')]));
    const pointers = pointerFields([...texts.values()]);
    /** @type {Record<string, number>} */
    const found = {};
    /** @type {string[]} */
    const stray = [];
    let [unread, untyped] = [0, 0];
    for (const [file, text] of texts)
    {
        if (file.startsWith('layers/') && !/\.(?:x86|x64|calls)\.js$/.test(file))
        {
            const read = strayFields(file, text);
            stray.push(...read.wrong);
            unread += read.unread;
            untyped += read.untyped;
        }
        const tables = handTables(text, pointers);
        if (tables.length > 0)
        {
            found[file] = tables.length;
        }
        if (process.argv.includes('--list'))
        {
            tables.forEach(({ line, pointers: held })=>
                console.log(`${file}:${line}${held.length > 0 ? ` ${held.join(' ')}` : ''}`));
        }
    }
    if (process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify(found, null, 2)}\n`);
        console.log(`check-struct-tables: ${Object.keys(found).length} files written to the`
            + ' baseline');
        process.exit(0);
    }
    /** @type {Record<string, number>} */
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
    const problems = stray;
    for (const file of new Set([...Object.keys(found), ...Object.keys(baseline)]))
    {
        const [count, allowed] = [found[file] ?? 0, baseline[file] ?? 0];
        if (count > allowed)
        {
            problems.push(`${file}: ${count} offset tables by hand (the baseline ${allowed});`
                + ' declare the structure with system/layout.js');
        }
        else if (count < allowed)
        {
            problems.push(`${file}: ${count} offset tables by hand, fewer than the`
                + ` baseline ${allowed}; run with --write to keep the migration`);
        }
    }
    if (problems.length > 0)
    {
        console.error('check-struct-tables:');
        problems.forEach(problem=>console.error(`  ${problem}`));
        process.exit(1);
    }
    const total = Object.values(found).reduce((sum, count)=>sum + count, 0);
    console.log(`check-struct-tables: ${total} offset tables kept by hand in`
        + ` ${Object.keys(found).length} files, none past the baseline; no structure's pointer by a`
        + ` number, not measured ${unread} handlers and ${untyped} reads of bytes with no type`);
}
