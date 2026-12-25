#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The loops that go through a Map, a Set or anything else that is no array, as the types say:
 * `modules/core/scripts/walked-loops.json`, by file and by what stands after `of`. The build
 * leaves these as they are written (`lists-by-number.mjs`), as V8 makes nothing for them once
 * compiled; any other loop it has ask, and one that asked of a Set made 400 bytes for eight
 * elements. A list that is stale costs garbage and is never wrong. What the types do not know
 * (`any`) is not on it.
 *
 *     node tools/checks/check-walked-loops.mjs [--write]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { walkOf } from '../../modules/core/scripts/lists-by-number.mjs';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const LIST = join(REPO_ROOT, 'modules/core/scripts/walked-loops.json');

/**
 * Whether a type is, or may be, something a loop walks and does not count.
 *
 * @param {ts.TypeChecker} checker @param {ts.Type} type
 */
function isWalked(checker, type){
    return (type.isUnion() ? type.types : [type]).some(one=>(one.flags & ts.TypeFlags.Any) === 0
        && !checker.isArrayType(one) && !checker.isTupleType(one)
        && !/^(?:(?:Uint|Int|Float|BigInt|BigUint)\d+(?:Clamped)?Array|ReadonlyArray|ArrayLike)$/
            .test(checker.getApparentType(one).symbol?.name ?? ''));
}

/**
 * The walked loops of a program's sources.
 *
 * @param {ts.Program} program @param {(path: string) => string | null} nameOf  null: not asked
 * @returns {Record<string, string[]>}
 */
export function walkedLoops(program, nameOf){
    const checker = program.getTypeChecker();
    /** @type {Record<string, string[]>} */
    const found = {};
    for (const source of program.getSourceFiles())
    {
        const name = nameOf(source.fileName);
        /** @type {Set<string>} */
        const walked = new Set();
        /** @param {ts.Node} node */
        const visit = node=>{
            if (ts.isForOfStatement(node) && !node.awaitModifier
                && walkOf(node.expression) === null
                && isWalked(checker, checker.getTypeAtLocation(node.expression)))
            {
                walked.add(node.expression.getText(source));
            }
            ts.forEachChild(node, visit);
        };
        if (name !== null)
        {
            visit(source);
        }
        if (name !== null && walked.size > 0)
        {
            found[name] = [...walked].sort();
        }
    }
    return Object.fromEntries(Object.entries(found).sort(([a], [b])=>(a < b ? -1 : 1)));
}

if (isMain(import.meta.url))
{
    /** @type {Record<string, string[]>} */
    const found = {};
    for (const module of ['core', 'cork'])
    {
        const folder = join(REPO_ROOT, 'modules', module);
        const { fileNames, options } = ts.parseJsonConfigFileContent(ts.readConfigFile(
            join(folder, 'jsconfig.json'), ts.sys.readFile).config, ts.sys, folder);
        Object.assign(found, walkedLoops(ts.createProgram(fileNames, options), path=>{
            const name = relative(join(REPO_ROOT, 'modules'), path).replaceAll('\\', '/');
            return name.startsWith(`${module}/src/`) && !/\.(?:test|itest|fixture)\.js$/.test(name)
                ? name : null;
        }));
    }
    const text = `${JSON.stringify(found, null, 1)}\n`;
    const count = Object.values(found).reduce((sum, loops)=>sum + loops.length, 0);
    if (process.argv.includes('--write'))
    {
        writeFileSync(LIST, text);
    }
    if (count < 100)
    {
        console.error(`check-walked-loops: not measured: ${count} loops found in all`);
        process.exit(1);
    }
    if (readFileSync(LIST, 'utf8') !== text)
    {
        console.error('check-walked-loops: walked-loops.json is not what the types say; the build'
            + ' has loops over a Map or a Set make garbage: --write');
        process.exit(1);
    }
    console.log(`check-walked-loops: ${count} loops through what is no array, as listed`);
}
