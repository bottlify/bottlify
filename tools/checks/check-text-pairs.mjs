/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when core writes an A function and its W twin apart. The two are one
 * implementation with the text's width its modifier, declared once by the base
 * name (`paired`, `win32/common/text.js`); a pair written twice drifts, and one
 * spelling comes to answer what the other does not.
 *
 * Counted by library, from the syntax tree of its sources:
 *   pairs      a base name whose A and W are both written as keys of a table;
 *   bodies     those of them whose two handlers each hold logic of their own
 *              (a body of two statements or more), not one call to a shared one;
 *   flags      functions that take the width as a boolean (`wide`, `unicode`);
 *   factories  a helper of the library's own that names an export `${name}A`.
 *
 * What is left is the baseline (`text-pairs-baseline.json`). A count past it
 * fails, and one under it fails until `--write` records it; `--write` refuses
 * a count that grew.
 *
 *     node tools/checks/check-text-pairs.mjs [--write] [--list [library]]
 *
 * What it cannot see: logic repeated between two helpers a pair's handlers
 * call, or a width told by a name it does not know.
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isMain } from '../lib/common.mjs';

const LAYERS = fileURLToPath(new URL('../../modules/core/src/layers', import.meta.url));
const BASELINE = new URL('./text-pairs-baseline.json', import.meta.url);
/** Where `paired` lives: the one place an export is named from its base. */
const HOME = 'win32/common/text.js';
const FLAG = /^(?:is)?(?:wide|unicode)$/i;
/** Names ending in A and W that are no pair: a keyboard event's codes, KeyA to KeyZ. */
const NO_PAIR = new Set(['Key']);

/** @typedef {{ pairs: number, bodies: number, flags: number, factories: number }} Counts */
/** @typedef {{ kind: keyof Counts, name: string, line: number }} Place */

/** Whether a function inside `node` has a body of two statements or more. @param {ts.Node} node */
const hasLogic = node=>{
    let found = false;
    /** @param {ts.Node} at */
    const visit = at=>{
        found ||= (ts.isArrowFunction(at) || ts.isFunctionExpression(at)
            || ts.isMethodDeclaration(at)) && at.body !== undefined && ts.isBlock(at.body)
            && at.body.statements.length > 1;
        if (!found)
        {
            ts.forEachChild(at, visit);
        }
    };
    visit(node);
    return found;
};

/**
 * What a library's sources hold, by place.
 *
 * @param {string[]} texts  its files' sources
 * @returns {Place[]}
 */
export function placesIn(texts){
    /** @type {Place[]} */
    const places = [];
    /** @type {Map<string, { logic: boolean, line: number }>} */
    const written = new Map();
    for (const text of texts)
    {
        const file = ts.createSourceFile('x.js', text, ts.ScriptTarget.Latest, true,
            ts.ScriptKind.JS);
        /** @param {ts.Node} node */
        const lineOf = node=>file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
        /** @param {ts.Node} node */
        const visit = node=>{
            if (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node))
            {
                const key = node.name;
                // A message's two numbers are two messages.
                const number = ts.isPropertyAssignment(node)
                    && (ts.isNumericLiteral(node.initializer)
                        || ts.isBinaryExpression(node.initializer));
                if (!number && (ts.isIdentifier(key) || ts.isStringLiteral(key))
                    && /^[A-Za-z]\w+[AW]$/.test(key.text) && !written.has(key.text))
                {
                    written.set(key.text, { logic: hasLogic(node), line: lineOf(node) });
                }
                if (ts.isComputedPropertyName(key) && ts.isTemplateExpression(key.expression)
                    && key.expression.templateSpans.at(-1)?.literal.text === 'A')
                {
                    places.push({ kind: 'factories', name: key.getText(file), line: lineOf(node) });
                }
            }
            if (ts.isFunctionLike(node) && node.parameters.some(one=>
                ts.isIdentifier(one.name) && FLAG.test(one.name.text)))
            {
                const holder = node.name ?? (ts.isVariableDeclaration(node.parent)
                    || ts.isPropertyAssignment(node.parent) ? node.parent.name : undefined);
                places.push({ kind: 'flags', name: holder?.getText(file) ?? '(unnamed)',
                    line: lineOf(node) });
            }
            ts.forEachChild(node, visit);
        };
        visit(file);
    }
    for (const [name, ansi] of written)
    {
        const wide = name.endsWith('A') ? written.get(`${name.slice(0, -1)}W`) : undefined;
        if (wide && !NO_PAIR.has(name.slice(0, -1)))
        {
            const place = { name: name.slice(0, -1), line: ansi.line };
            places.push({ kind: 'pairs', ...place });
            if (ansi.logic && wide.logic)
            {
                places.push({ kind: 'bodies', ...place });
            }
        }
    }
    return places;
}

/** @param {Place[]} places @returns {Counts} */
export const countsOf = places=>{
    const counts = { pairs: 0, bodies: 0, flags: 0, factories: 0 };
    places.forEach(({ kind })=>counts[kind]++);
    return counts;
};

/**
 * Where the counts and the baseline part: `grew` past it, `fell` under it.
 *
 * @param {Record<string, Counts>} found @param {Record<string, Counts>} baseline
 */
export function compare(found, baseline){
    /** @type {{ grew: string[], fell: string[] }} */
    const answer = { grew: [], fell: [] };
    const none = countsOf([]);
    for (const library of new Set([...Object.keys(found), ...Object.keys(baseline)]))
    {
        for (const kind of /** @type {(keyof Counts)[]} */ (Object.keys(none)))
        {
            const now = (found[library] ?? none)[kind];
            const was = (baseline[library] ?? none)[kind];
            if (now !== was)
            {
                answer[now > was ? 'grew' : 'fell']
                    .push(`${library}: ${now} ${kind}, ${was} known`);
            }
        }
    }
    return answer;
}

/** @param {string} directory @returns {string[]} */
const sources = directory=>readdirSync(directory).flatMap(name=>{
    const path = join(directory, name);
    return statSync(path).isDirectory() ? sources(path)
        : name.endsWith('.js') && !/\.(test|itest|fixture|x86)\.js$/.test(name) ? [path] : [];
});

/**
 * Each library's places: a directory of win32, or a layer beside it.
 *
 * @returns {Map<string, Place[]>}
 */
function scan(){
    /** @type {Map<string, string[]>} */
    const libraries = new Map();
    for (const path of sources(LAYERS))
    {
        const parts = relative(LAYERS, path).split(sep);
        if (parts.join('/') !== HOME)
        {
            const library = parts.slice(0, Math.min(2, parts.length - 1)).join('/');
            libraries.set(library, [...libraries.get(library) ?? [], readFileSync(path, 'utf8')]);
        }
    }
    return new Map([...libraries].map(([library, texts])=>
        /** @type {[string, Place[]]} */ ([library, placesIn(texts)]))
        .filter(([, places])=>places.length > 0));
}

/** @param {Record<string, Counts>} counts */
const totals = counts=>Object.values(counts).reduce((sum, one)=>({
    pairs: sum.pairs + one.pairs, bodies: sum.bodies + one.bodies,
    flags: sum.flags + one.flags, factories: sum.factories + one.factories }), countsOf([]));

if (isMain(import.meta.url))
{
    const places = scan();
    /** @type {Record<string, Counts>} */
    const found = Object.fromEntries([...places].map(([library, all])=>[library, countsOf(all)]));
    const listed = process.argv.indexOf('--list');
    if (listed !== -1)
    {
        const only = process.argv[listed + 1];
        for (const [library, all] of places)
        {
            if (!only || library === only || library === `win32/${only}`)
            {
                all.forEach(({ kind, name, line })=>
                    console.log(`${library}\t${kind}\t${name}\t${line}`));
            }
        }
    }
    const first = !existsSync(BASELINE);
    const { grew, fell } = compare(found, first ? {} : JSON.parse(readFileSync(BASELINE, 'utf8')));
    const write = process.argv.includes('--write');
    if (write && (first || grew.length === 0))
    {
        writeFileSync(BASELINE, `${JSON.stringify(found, null, 1)}\n`);
    }
    else if (grew.length > 0 || fell.length > 0)
    {
        console.error('check-text-pairs:');
        grew.forEach(line=>console.error(`  ${line} - declare it once (win32/common/text.js)`));
        fell.forEach(line=>console.error(`  ${line} - keep it with --write`));
        process.exit(1);
    }
    const { pairs, bodies, flags, factories } = totals(found);
    console.log(`check-text-pairs: ${pairs} pairs written twice, ${bodies} with two bodies,`
        + ` ${flags} functions given the width as a flag, ${factories} factories of their own`);
}
