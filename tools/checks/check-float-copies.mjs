#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a new place that moves a single float through a JavaScript number with nothing
 * computed on it: an element of one float array put into another, `setFloat32(getFloat32())`,
 * the port's `setF32(f32())`, `Float32Array.from` with a function that picks elements.
 *
 * JavaScriptCore keeps no bits of a NaN that became a number: 0xFFFFFFFF comes out as
 * 0x7FC00000. It does so while the code is cold and stops once the engine compiled it (after
 * some hundreds of calls), so a long test passes over it; the gate (`npm run test:jsc`) runs
 * cold code. Such a copy goes by bits: `set` from a Float32Array, `slice`, `copyWithin`, or an
 * Int32Array over the same bytes.
 *
 * Told by types, so a float that went through a variable set again, a parameter or a list
 * is not seen. Doubles are not looked at: core's are its own clocks and counts. Guest code
 * (`@guestCode`) runs translated and is not counted.
 *
 * What is there today is the baseline (`float-copies-baseline.json`), by file and kind. It only
 * shrinks: fewer than it holds fails too, until `--write`.
 *
 *     node tools/checks/check-float-copies.mjs [--write] [--list]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { compare } from './check-guest-access.mjs';

const BASELINE = new URL('./float-copies-baseline.json', import.meta.url);
const PROJECTS = ['modules/core/jsconfig.json', 'modules/cork/jsconfig.json'];
/** Not the product's: tests and what they stand on, and the compiled guest code. */
const LEFT_OUT = /\.(?:test|itest|fixture|bench)\.|\.x(?:86|64)\.js$|[\\/]testing[\\/]/;
/** Fewer reads of a single float than this, and the check does not see the tree. */
export const FLOOR = 300;

const READ = /^(?:getFloat32|f32|readF32)$/;
const WRITE = /^(?:setFloat32|setF32|writeF32)$/;

/** @param {ts.Expression} expression @returns {ts.Expression} */
const bare = expression=>(ts.isParenthesizedExpression(expression) ? bare(expression.expression)
    : expression);

/** The name a call is made by. @param {ts.Expression} callee */
const calledName = callee=>(ts.isPropertyAccessExpression(callee) ? callee.name.text
    : ts.isIdentifier(callee) ? callee.text : '');

/** @param {ts.Node} node */
const isGuestCode = node=>ts.getJSDocTags(node).some(tag=>tag.tagName.text === 'guestCode');

/**
 * The copies in a program's files.
 *
 * @param {ts.Program} program @param {(file: string) => string | null} nameOf
 *     a file's name in the answer; null for one not looked at
 * @returns {{ places: { file: string, line: number, kind: string, text: string }[],
 *     reads: number }}
 */
export function floatCopies(program, nameOf){
    const checker = program.getTypeChecker();
    /** @type {{ file: string, line: number, kind: string, text: string }[]} */
    const places = [];
    let reads = 0;

    /** @param {ts.Expression} expression @param {RegExp} names */
    const typed = (expression, names)=>{
        const type = checker.getTypeAtLocation(expression);
        return (type.isUnion() ? type.types : [type]).some(one=>
            names.test(one.symbol?.name ?? ''));
    };
    /** @param {ts.Expression} expression */
    const singles = expression=>typed(expression, /^Float32Array$/);
    /** A list whose elements may be floats. @param {ts.Expression} expression */
    const numbers = expression=>typed(expression, /^(?:Float32Array|Array|ReadonlyArray|ArrayLike)$/);

    /**
     * Whether an expression is a float as it was read, `from` saying what an element is of.
     *
     * @param {ts.Expression} given @param {(list: ts.Expression) => boolean} from
     * @param {number} [deep] @returns {boolean}
     */
    const asRead = (given, from, deep = 0)=>{
        const expression = bare(given);
        if (ts.isConditionalExpression(expression))
        {
            return asRead(expression.whenTrue, from, deep)
                || asRead(expression.whenFalse, from, deep);
        }
        if (ts.isBinaryExpression(expression)
            && expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
        {
            return asRead(expression.left, from, deep);
        }
        if (ts.isElementAccessExpression(expression))
        {
            return from(expression.expression);
        }
        if (ts.isCallExpression(expression))
        {
            return READ.test(calledName(expression.expression));
        }
        const declared = ts.isIdentifier(expression) && deep < 2
            ? checker.getSymbolAtLocation(expression)?.valueDeclaration : undefined;
        return declared !== undefined && ts.isVariableDeclaration(declared)
            && declared.initializer !== undefined
            && (ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const) !== 0
            && asRead(declared.initializer, from, deep + 1);
    };
    /** What an arrow answers, where it is one expression. @param {ts.Expression} fn */
    const answered = fn=>(ts.isArrowFunction(fn) && !ts.isBlock(fn.body) ? fn.body : null);

    /** @param {ts.Node} node @returns {string | null} */
    const kindOf = node=>{
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
        {
            const to = bare(node.left);
            return ts.isElementAccessExpression(to) && singles(to.expression)
                && asRead(node.right, numbers) ? 'element' : null;
        }
        if (!ts.isCallExpression(node))
        {
            return null;
        }
        const name = calledName(node.expression);
        if (WRITE.test(name))
        {
            return node.arguments.length > 1 && asRead(node.arguments[1], singles)
                ? 'write' : null;
        }
        if (name === 'from' && ts.isPropertyAccessExpression(node.expression)
            && node.expression.expression.getText() === 'Float32Array' && node.arguments.length > 1)
        {
            const made = answered(node.arguments[1]);
            return made !== null && asRead(made, numbers) ? 'from' : null;
        }
        return null;
    };

    for (const source of program.getSourceFiles())
    {
        const file = nameOf(source.fileName);
        if (file === null)
        {
            continue;
        }
        /** @param {ts.Node} node */
        const visit = node=>{
            if (ts.isFunctionLike(node) && isGuestCode(node))
            {
                return;
            }
            if (ts.isCallExpression(node) && READ.test(calledName(node.expression))
                || ts.isElementAccessExpression(node) && singles(node.expression))
            {
                reads++;
            }
            const kind = kindOf(node);
            if (kind !== null)
            {
                places.push({ file, kind, text: node.getText().replace(/\s+/g, ' '),
                    line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return { places, reads };
}

/** The tree's copies. */
export function scan(){
    /** @type {ReturnType<typeof floatCopies>} */
    const all = { places: [], reads: 0 };
    for (const project of PROJECTS)
    {
        const at = join(REPO_ROOT, project);
        const config = ts.getParsedCommandLineOfConfigFile(at, {}, { ...ts.sys,
            onUnRecoverableConfigFileDiagnostic: problem=>{
                throw new Error(ts.flattenDiagnosticMessageText(problem.messageText, '\n'));
            } });
        if (!config)
        {
            throw new Error(`${project} is not read`);
        }
        const mine = new Set(config.fileNames.filter(file=>!LEFT_OUT.test(file)));
        const found = floatCopies(ts.createProgram([...mine], config.options), file=>
            (mine.has(file) ? relative(REPO_ROOT, file).replaceAll('\\', '/') : null));
        all.places.push(...found.places);
        all.reads += found.reads;
    }
    return all;
}

/** @param {ReturnType<typeof floatCopies>['places']} places */
export function counted(places){
    /** @type {Record<string, Record<string, number>>} */
    const files = {};
    for (const { file, kind } of places)
    {
        const kinds = files[file] ??= {};
        kinds[kind] = (kinds[kind] ?? 0) + 1;
    }
    return files;
}

/**
 * What fails a scan against the baseline.
 *
 * @param {ReturnType<typeof floatCopies>} found
 * @param {Record<string, Record<string, number>>} baseline
 */
export function problems({ places, reads }, baseline){
    const { added, stale } = compare(counted(places), baseline);
    const grown = new Set(added.map(line=>line.slice(0, line.indexOf(':'))));
    return [
        ...added.length > 0 ? ['float copies: a float moved through a JavaScript number, whose'
            + ' NaN bits JavaScriptCore does not keep; copy it by bits:\n  '
            + [...added, ...places.filter(({ file })=>grown.has(file))
                .map(({ file, line, text })=>`${file}:${line}: ${text}`)].join('\n  ')] : [],
        ...stale.length > 0 ? ['float copies: fewer than the baseline holds; shrink it'
            + ` (node ${relative(REPO_ROOT, fileURLToPath(import.meta.url))} --write):\n  `
            + stale.join('\n  ')] : [],
        ...reads < FLOOR ? [`float copies: ${reads} reads of a float seen, fewer than ${FLOOR}:`
            + ' the tree is not where the check looks'] : [],
    ];
}

if (isMain(import.meta.url))
{
    const now = scan();
    if (process.argv.includes('--list'))
    {
        console.log(now.places.map(({ file, line, kind, text })=>
            `${file}:${line}: ${kind}: ${text}`).join('\n'));
    }
    if (process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify({
            about: 'Single floats moved through a JavaScript number today'
                + ' (check-float-copies.mjs). Only shrinks: copy by bits, then --write.',
            files: counted(now.places),
        }, null, 1)}\n`);
    }
    const found = problems(now, JSON.parse(readFileSync(BASELINE, 'utf8')).files);
    if (found.length > 0)
    {
        console.error(found.join('\n'));
        process.exit(1);
    }
    console.log(`float copies: ${now.places.length} places, none past the baseline,`
        + ` ${now.reads} reads of a float`);
}
