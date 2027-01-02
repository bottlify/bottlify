#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The names and kinds of what a run is given, from the types that declare them: `AppOptions`
 * (core's app-options.js) into `modules/core/src/option-shapes.js`, `EngineConfig` (its cpu
 * layer's engine.js) into `modules/cork/src/runtime/setting-shapes.js`, each with the one check
 * against them. A key nobody declared, or a value of another kind, is then said and not passed
 * over in silence. The types are the one place a setting is declared in.
 *
 *     node tools/checks/check-option-shapes.mjs [--write]     fails where a file is stale, or writes it
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const CORE = 'modules/core/src';
const OPTIONS = `${CORE}/app-options.js`;
const ENGINE = `${CORE}/layers/cpu/engine.js`;

/** What is written, and of which type. */
const FILES = [
    { path: `${CORE}/option-shapes.js`, from: OPTIONS, type: 'AppOptions', name: 'optionProblems',
        what: 'createApp\'s options' },
    { path: 'modules/cork/src/runtime/setting-shapes.js', from: ENGINE, type: 'EngineConfig',
        name: 'settingProblems', what: 'the translator\'s settings' },
];

/** @typedef {string | [string, Shape]} Kinds  what a value may be, `|` between; `*` for anything;
 *     with the shape of an object declared beside its key
 * @typedef {{ [key: string]: Kinds }} Shape */

/** @param {ts.Program} program @param {string} file @param {string} name */
function typedefOf(program, file, name){
    const checker = program.getTypeChecker();
    const source = program.getSourceFile(join(REPO_ROOT, file));
    /** @type {ts.Type | undefined} */
    let found;
    /** @param {ts.Node} node */
    const walk = node=>{
        for (const tag of ts.getJSDocTags(node).concat(/** @type {any} */ (node).jsDoc?.flatMap(
            (/** @type {any} */ doc)=>[...doc.tags ?? []]) ?? []))
        {
            if (ts.isJSDocTypedefTag(tag) && tag.name && ts.isIdentifier(tag.name)
                && tag.name.text === name)
            {
                const symbol = checker.getSymbolAtLocation(tag.name);
                found = symbol && checker.getDeclaredTypeOfSymbol(symbol);
            }
        }
        ts.forEachChild(node, walk);
    };
    if (source)
    {
        walk(source);
        walk(source.endOfFileToken);
    }
    if (!found)
    {
        throw new Error(`option-shapes: ${file} declares no ${name}`);
    }
    return found;
}

/** @param {ts.TypeChecker} checker @param {ts.Type} type @param {string} file
 * @returns {Kinds} */
function kindsOf(checker, type, file){
    const { TypeFlags } = ts;
    if (type.flags & (TypeFlags.Any | TypeFlags.Unknown))
    {
        return '*';
    }
    /** @type {Set<string>} */
    const kinds = new Set();
    /** @type {Shape | null} */
    let inside = null;
    for (const one of type.isUnion() ? type.types : [type])
    {
        if (one.flags & (TypeFlags.Undefined | TypeFlags.Void))
        {
            continue;
        }
        const primitive = one.flags & TypeFlags.Null ? 'null'
            : one.flags & TypeFlags.BooleanLike ? 'boolean'
                : one.isStringLiteral() || one.isNumberLiteral() ? JSON.stringify(one.value)
                    : one.flags & TypeFlags.NumberLike ? 'number'
                        : one.flags & TypeFlags.StringLike ? 'string' : null;
        const kind = primitive ?? (one.getCallSignatures().length > 0 ? 'function'
            : checker.isArrayType(one) || checker.isTupleType(one) ? 'array' : 'object');
        kinds.add(kind);
        // One declared where its key is, not a type of its own with a name and an owner.
        const { symbol } = one;
        if (kind === 'object' && !one.aliasSymbol && symbol
            && symbol.flags & (ts.SymbolFlags.TypeLiteral | ts.SymbolFlags.ObjectLiteral)
            && checker.getIndexInfosOfType(one).length === 0
            && symbol.declarations?.every(at=>at.getSourceFile().fileName.endsWith(file)))
        {
            inside = Object.assign(inside ?? {}, shapeOf(checker, one, file));
        }
    }
    const said = [...kinds].sort().join('|');
    return inside === null ? said : [said, inside];
}

/** @param {ts.TypeChecker} checker @param {ts.Type} type @param {string} file @returns {Shape} */
const shapeOf = (checker, type, file)=>Object.fromEntries(checker.getPropertiesOfType(type)
    .map(key=>[key.name, kindsOf(checker, checker.getTypeOfSymbol(key), file)]));

/** @param {Shape} shape @param {string} pad @returns {string} */
const written = (shape, pad = '    ')=>Object.entries(shape).map(([key, kinds])=>{
    const quoted = (/** @type {string} */ text)=>`'${text}'`;
    return Array.isArray(kinds) ? `${pad}${key}: [${quoted(kinds[0])}, {\n${
        written(kinds[1], `${pad}    `)}${pad}}],\n`
        // A long choice goes on in a second string.
        : pad.length + key.length + kinds.length + 5 <= 100 ? `${pad}${key}: ${quoted(kinds)},\n`
            : `${pad}${key}: ${quoted(kinds.slice(0, kinds.lastIndexOf('|', 70)))}\n${pad}    + ${
                quoted(kinds.slice(kinds.lastIndexOf('|', 70)))},\n`;
}).join('');

/** The files as they should be, by path. @returns {Map<string, string>} */
export function shapeFiles(){
    const program = ts.createProgram({ rootNames: [OPTIONS, ENGINE].map(file=>
        join(REPO_ROOT, file)), options: { allowJs: true, checkJs: true, noEmit: true, strict: true,
        module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
        target: ts.ScriptTarget.ESNext, lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'] } });
    const licence = readFileSync(join(REPO_ROOT, OPTIONS), 'utf8').split('\n').slice(0, 5);
    return new Map(FILES.map(({ path, from, type, name, what })=>{
        const shape = shapeOf(program.getTypeChecker(), typedefOf(program, from, type), from);
        return [path, `${licence.join('\n')}

/**
 * What ${what} may be, by name (\`${type}\`), and the check of them.
 * Written by tools/checks/check-option-shapes.mjs --write from the type: change that, not this.
 *
 * cold: once a run
 */

/** @typedef {string | [string, Shape]} Kinds */
/** @typedef {{ [key: string]: Kinds }} Shape */

/** @type {Shape} */
const SHAPE = {
${written(shape)}};

/** @param {string} kind @param {unknown} value */
const isOf = (kind, value)=>(kind === 'null' ? value === null : kind === 'array'
    ? Array.isArray(value) : kind === 'object' ? typeof value === 'object' && value !== null
        && !Array.isArray(value) : kind === 'number' ? typeof value === 'number'
        && !Number.isNaN(value) : typeof value === kind || JSON.stringify(value) === kind);

/** @param {string[]} kinds @param {unknown} value */
const isOneOf = (kinds, value)=>kinds.some(kind=>isOf(kind, value));

/** @param {unknown} value */
const shown = value=>(value === null ? 'null' : Array.isArray(value) ? 'an array'
    : typeof value === 'object' ? 'an object' : JSON.stringify(value) ?? typeof value);

/**
 * What is wrong with what was given, a line each: a name nothing reads, a value of another kind.
 *
 * @param {unknown} given @param {string} [at]  where it lies, for the lines
 * @param {Shape} [shape]
 * @returns {string[]}
 */
export function ${name}(given, at = '', shape = SHAPE){
    /** @type {string[]} */
    const wrong = [];
    for (const key of Object.keys(given ?? {}))
    {
        const value = /** @type {any} */ (given)[key];
        const kinds = Object.hasOwn(shape, key) ? shape[key] : null;
        const said = Array.isArray(kinds) ? kinds[0] : kinds;
        if (value === undefined || said === '*')
        {
            continue;
        }
        if (said === null)
        {
            wrong.push(\`\${at}\${key} is no setting this engine has\`);
        }
        else if (!isOneOf(said.split('|'), value))
        {
            wrong.push(\`\${at}\${key} is \${shown(value)}, where it takes \${
                said.replaceAll('|', ' or ')}\`);
        }
        else if (Array.isArray(kinds) && isOf('object', value))
        {
            wrong.push(...${name}(value, \`\${at}\${key}.\`, kinds[1]));
        }
    }
    return wrong;
}
`];
    }));
}

if (isMain(import.meta.url))
{
    for (const [path, text] of shapeFiles())
    {
        const at = join(REPO_ROOT, path);
        if (process.argv.includes('--write'))
        {
            writeFileSync(at, text);
        }
        else if (readFileSync(at, 'utf8') !== text)
        {
            console.error(`option-shapes: ${path} is not what the types say; run`
                + ' node tools/checks/check-option-shapes.mjs --write');
            process.exitCode = 1;
        }
    }
    process.exitCode || console.log(`option-shapes: ${FILES.length} files as the types say`);
}
