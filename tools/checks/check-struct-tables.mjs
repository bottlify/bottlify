/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a structure's offsets written down by hand past the baseline: a frozen table, an
 * object literal of numbers closed by `SIZE`, and a read or a write of guest memory at an
 * address and a number (`guest.u32(info + 12)`, or a constant of the file that is one). A
 * structure is declared once with `system/layout.js` - its fields in its header's order, its
 * offsets at either width derived. One kept by hand is right at one width: a 64-bit program's
 * structure read so gives a plausible number, not an error.
 *
 * What is still kept by hand is the baseline (`struct-tables-baseline.json`), by file. A file past
 * its counts fails; a file under them fails too, until `--write` records the smaller ones.
 *
 *     node tools/checks/check-struct-tables.mjs [--write] [--list [part of a path]]
 *
 * What it cannot see: an offset made by arithmetic on a width (`2 * word + 8`), one handed to a
 * function that adds it, and one another file exports.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isMain } from '../lib/common.mjs';
import { bare, sourceOf } from './handler-parameters.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SRC = join(ROOT, 'modules', 'core', 'src');
const BASELINE = new URL('./struct-tables-baseline.json', import.meta.url);

/** `{ a: 0x00, b: 4, SIZE: 8 }`: two or more numeric fields, then SIZE, nothing else. */
const NUMBER = String.raw`(?:0x[0-9a-fA-F]+|\d+)`;
const TABLE = new RegExp(String.raw`\{\s*(?:\w+:\s*${NUMBER},\s*){2,}SIZE:\s*${NUMBER},?\s*\}`,
    'g');
/** The guest's reads and writes of a field of two bytes and more; a byte is a text's or a pixel's. */
const FIELD = /^(?:set)?(?:u16|i16|u32|i32|u64|i64|f32|f64|ptr|iptr|16|32s?|64|F32|F64|Ptr|Iptr|u32s|i32s)$/;

/**
 * Where a source reads or writes guest memory at an address and a number, by line.
 *
 * @param {ts.SourceFile} source @returns {number[]}
 */
export function offsetsIn(source){
    /** The file's names for a number, and its tables of them. @type {Set<string>} */
    const numbers = new Set();
    /** @param {ts.Node} node */
    const isNumber = node=>ts.isNumericLiteral(node)
        || numbers.has(node.getText(source));
    for (const statement of source.statements)
    {
        for (const { name, initializer } of ts.isVariableStatement(statement)
            ? statement.declarationList.declarations : [])
        {
            if (!ts.isIdentifier(name) || !initializer)
            {
                continue;
            }
            const frozen = bare(initializer);
            const value = bare(ts.isCallExpression(frozen)
                && frozen.expression.getText(source) === 'Object.freeze'
                ? frozen.arguments[0] : frozen);
            if (ts.isNumericLiteral(value))
            {
                numbers.add(name.text);
            }
            else if (ts.isObjectLiteralExpression(value))
            {
                value.properties.filter(ts.isPropertyAssignment)
                    .filter(field=>ts.isNumericLiteral(field.initializer))
                    .forEach(field=>numbers.add(`${name.text}.${field.name.getText(source)}`));
            }
        }
    }
    /** @type {number[]} */
    const lines = [];
    /** @param {ts.Node} node */
    const walk = node=>{
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
            && FIELD.test(node.expression.name.text) && node.arguments.length > 0
            && /(?:^|\.)guest$/.test(node.expression.expression.getText(source)))
        {
            const at = bare(node.arguments[0]);
            if (ts.isBinaryExpression(at) && at.operatorToken.kind === ts.SyntaxKind.PlusToken
                && isNumber(bare(at.right)))
            {
                lines.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
            }
        }
        ts.forEachChild(node, walk);
    };
    walk(source);
    return lines;
}

/** How many hand-kept tables a source holds. @param {string} text */
export const tablesIn = text=>text.match(TABLE)?.length ?? 0;

/**
 * What is wrong between the counts found and the baseline's.
 *
 * @typedef {{ tables: number, offsets: number }} Counts
 * @param {Record<string, Counts>} found @param {Record<string, Counts>} baseline
 * @returns {string[]}
 */
export function compared(found, baseline){
    const none = { tables: 0, offsets: 0 };
    return [...new Set([...Object.keys(found), ...Object.keys(baseline)])].flatMap(file=>
        /** @type {const} */ (['tables', 'offsets']).flatMap(kind=>{
            const now = (found[file] ?? none)[kind];
            const was = (baseline[file] ?? none)[kind];
            return now === was ? [] : [`${file}: ${now} ${kind} by hand, the baseline ${was}; ${
                now > was ? 'declare the structure with system/layout.js'
                    : 'run with --write to keep the migration'}`];
        }));
}

/** @param {string} directory @returns {string[]} */
const sources = directory=>readdirSync(directory).flatMap(name=>{
    const path = join(directory, name);
    return statSync(path).isDirectory() ? sources(path)
        : name.endsWith('.js') && !/\.(test|itest|fixture|x86|x64)\.js$/.test(name) ? [path] : [];
});

if (isMain(import.meta.url))
{
    const listed = process.argv.indexOf('--list');
    /** @type {Record<string, Counts>} */
    const found = {};
    for (const path of sources(SRC))
    {
        const text = readFileSync(path, 'utf8');
        const file = relative(SRC, path).split(sep).join('/');
        const offsets = offsetsIn(sourceOf(path, text));
        const tables = tablesIn(text);
        if (tables + offsets.length > 0)
        {
            found[file] = { tables, offsets: offsets.length };
        }
        if (listed > 0 && file.includes(process.argv[listed + 1] ?? ''))
        {
            const lines = text.split('\n');
            offsets.forEach(line=>console.log(`${file}:${line}: ${lines[line - 1].trim()}`));
        }
    }
    const total = (/** @type {'tables' | 'offsets'} */ kind)=>
        Object.values(found).reduce((sum, counts)=>sum + counts[kind], 0);
    const counted = `${total('tables')} tables and ${total('offsets')} offsets kept by hand in ${
        Object.keys(found).length} files`;
    if (process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify(found, null, 1)}\n`);
        console.log(`check-struct-tables: baseline written, ${counted}`);
    }
    else
    {
        const problems = compared(found, JSON.parse(readFileSync(BASELINE, 'utf8')));
        problems.forEach(problem=>console.error(problem));
        console.log(`check-struct-tables: ${counted}, ${problems.length === 0
            ? 'as the baseline' : `${problems.length} not the baseline's`}`);
        process.exitCode = problems.length > 0 ? 1 : 0;
    }
}
