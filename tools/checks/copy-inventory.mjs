#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every place in @bottlify/core's source where bytes are made again instead of
 * read where they lie, found by the compiler's types (JSDoc): a guest read into
 * a new array, a write of host bytes into the guest, a typed array sliced,
 * copied into another, spread or cloned, a message posted. It reads code, not
 * runs it: a site is a place to look at, not a verdict - a write that answers
 * an out-structure is the API's job. The kinds are the copy inventory's
 * (board, M1-M65), so its items can be matched to what the tree holds now.
 *
 *     node tools/checks/copy-inventory.mjs [--write] [--summary] [--json FILE] [--under DIR]
 *
 * fails on a file holding more sites of a kind than the baseline
 * (`copy-inventory-baseline.json`), and on one holding fewer until `--write`
 * writes the smaller count: the baseline only shrinks, toward none.
 * `--summary` prints the count by kind and by area; `--json` writes every
 * site `{ file, line, fn, kind, code }`. Tests, fixtures and generated guest
 * code (`*.x86.js`) are not read.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isMain } from '../lib/common.mjs';
import { compare } from './check-guest-access.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CORE = join(ROOT, 'modules/core');
const BASELINE = new URL('./copy-inventory-baseline.json', import.meta.url);

/** A typed array or a buffer of bytes, by the type's name. */
const BLOCK = /\b(?:Uint8|Uint8Clamped|Int8|Uint16|Int16|Uint32|Int32|Float32|Float64|BigInt64|BigUint64)Array\b|\b(?:Shared)?ArrayBuffer\b/;
/** A guest read that answers a new array (unless handed one to read into). */
const GUEST_READS = new Set(['readMemory', 'readBytes', 'snapshot', 'stringBytes']);
/** A write of host bytes into guest memory. */
const GUEST_WRITES = new Set(['writeMemory', 'writeBytes', 'setBytes']);
/** A guest string read into a JS string. */
const STRING_READS = new Set(['readCString', 'readWideString', 'readString', 'readUnicodeString',
    'readStringArray', 'readStringPool', 'cstr', 'wstr', 'text', 'optionalText']);
const TYPED = new Set(['Uint8Array', 'Uint8ClampedArray', 'Int8Array', 'Uint16Array', 'Int16Array',
    'Uint32Array', 'Int32Array', 'Float32Array', 'Float64Array', 'BigInt64Array',
    'BigUint64Array']);

/** @typedef {{ file: string, line: number, fn: string, kind: string, code: string }} Site */

/**
 * The sites of one program's source files under `under`.
 *
 * @param {ts.Program} program @param {(file: string) => boolean} wanted
 * @returns {Site[]}
 */
export function inventory(program, wanted){
    const checker = program.getTypeChecker();
    /** @type {Site[]} */
    const sites = [];
    /** @param {ts.Node} node */
    const isBlock = node=>{
        const type = checker.getTypeAtLocation(node);
        if (type.flags & ts.TypeFlags.Any)
        {
            return false;
        }
        return BLOCK.test(checker.typeToString(type));
    };
    // A typed array made on a buffer is a view of it, not a copy.
    /** @param {ts.Node} node */
    const isWhole = node=>/^(?:Shared)?ArrayBuffer(?:Like)?$/
        .test(checker.typeToString(checker.getTypeAtLocation(node)));
    for (const source of program.getSourceFiles())
    {
        if (!wanted(source.fileName))
        {
            continue;
        }
        const file = relative(CORE, source.fileName).replaceAll('\\', '/');
        /** @param {ts.Node} node @param {string} kind */
        const note = (node, kind)=>{
            const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
            sites.push({ file, line: line + 1, fn: enclosing(node), kind,
                code: node.getText(source).replace(/\s+/g, ' ').slice(0, 160) });
        };
        /** @param {ts.Node} node */
        const visit = node=>{
            if (ts.isCallExpression(node))
            {
                const callee = node.expression;
                const name = ts.isPropertyAccessExpression(callee) ? callee.name.text
                    : ts.isIdentifier(callee) ? callee.text : '';
                const receiver = ts.isPropertyAccessExpression(callee) ? callee.expression : null;
                if (GUEST_READS.has(name) && !(name === 'snapshot' && node.arguments.length >= 3))
                {
                    const parent = node.parent;
                    const again = ts.isPropertyAccessExpression(parent)
                        && /^(?:slice|from)$/.test(parent.name.text);
                    note(node, again ? 'guest -> host, then copied again'
                        : 'guest -> host (readMemory)');
                }
                else if (GUEST_WRITES.has(name) && node.arguments.length >= 2)
                {
                    note(node, 'host -> guest (writeMemory)');
                }
                else if (STRING_READS.has(name) && receiver !== null)
                {
                    note(node, 'guest -> host, string');
                }
                else if (name === 'slice' && receiver && isBlock(receiver))
                {
                    note(node, 'block copied (.slice)');
                }
                else if (name === 'set' && receiver && isBlock(receiver)
                    && node.arguments.length >= 1 && isBlock(node.arguments[0]))
                {
                    note(node, 'block into block (.set)');
                }
                else if (name === 'from' && receiver && ts.isIdentifier(receiver)
                    && node.arguments.length >= 1 && isBlock(node.arguments[0]))
                {
                    note(node, receiver.text === 'Array' ? 'block into a JS array (Array.from)'
                        : 'block copied (TypedArray.from)');
                }
                else if (name === 'postMessage')
                {
                    note(node, 'cloned to another thread (postMessage)');
                }
                else if (name === 'structuredClone')
                {
                    note(node, 'cloned (structuredClone)');
                }
            }
            else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)
                && TYPED.has(node.expression.text) && node.arguments?.length === 1
                && isBlock(node.arguments[0]) && !isWhole(node.arguments[0]))
            {
                note(node, 'block copied (new TypedArray)');
            }
            else if (ts.isSpreadElement(node) && ts.isArrayLiteralExpression(node.parent)
                && isBlock(node.expression))
            {
                note(node, 'block into a JS array ([...])');
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return sites;
}

/**
 * The name of the function a node is in, as the inventory names it.
 *
 * @param {ts.Node} node
 */
function enclosing(node){
    for (let at = node.parent; at; at = at.parent)
    {
        if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name)
        {
            return at.name.getText();
        }
        if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at)))
        {
            const owner = at.parent;
            if (ts.isVariableDeclaration(owner) || ts.isPropertyAssignment(owner)
                || ts.isPropertyDeclaration(owner))
            {
                return owner.name.getText();
            }
        }
    }
    return '';
}

/** The program over core's source, as its jsconfig builds it. */
export function coreProgram(){
    const config = join(CORE, 'jsconfig.json');
    const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
        ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic=>{
            throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
        },
    });
    if (!parsed)
    {
        throw new Error(`copy-inventory: ${config} was not read`);
    }
    return ts.createProgram(parsed.fileNames, parsed.options);
}

/** @param {string} file @param {string} under */
export const sourceFile = (file, under)=>{
    const name = file.replaceAll('\\', '/');
    return name.includes(`/modules/core/src/${under}`) && name.endsWith('.js')
        && !/\.(?:test|itest|fixture|x86)\.js$/.test(name) && !name.includes('/testing');
};

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    const option = (/** @type {string} */ name)=>{
        const at = args.indexOf(name);
        return at < 0 ? undefined : args[at + 1];
    };
    const under = option('--under') ?? '';
    const sites = inventory(coreProgram(), file=>sourceFile(file, under));
    const json = option('--json');
    if (json)
    {
        writeFileSync(json, JSON.stringify(sites, null, 1));
    }
    /** @type {Record<string, Record<string, number>>} */
    const files = {};
    for (const site of sites)
    {
        const kinds = files[site.file] ??= {};
        kinds[site.kind] = (kinds[site.kind] ?? 0) + 1;
    }
    if (args.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify({ about: 'Sites where core makes bytes'
            + ' again instead of reading them (copy-inventory.mjs), by file and kind. Only'
            + ' shrinks: read in place, write in place, then --write.', files }, null, 1)}
`);
        console.log(`copy inventory: baseline written, ${sites.length} sites`);
        process.exit(0);
    }
    if (under === '')
    {
        const { added, stale } = compare(files,
            JSON.parse(readFileSync(BASELINE, 'utf8')).files);
        for (const line of added)
        {
            console.log(`new site: ${line}`);
        }
        for (const line of stale)
        {
            console.log(`fewer than the baseline (run --write): ${line}`);
        }
        process.exitCode = added.length > 0 || stale.length > 0 ? 1 : 0;
    }
    if (!args.includes('--summary'))
    {
        const same = process.exitCode ? '' : ', as the baseline';
        console.log(`copy inventory: ${sites.length} sites${same}`);
        process.exit();
    }
    /** @param {(site: Site) => string} key */
    const counted = key=>[...sites.reduce((map, site)=>map.set(key(site),
        (map.get(key(site)) ?? 0) + 1), new Map())].sort((a, b)=>b[1] - a[1]);
    console.log(`copy inventory: ${sites.length} sites`);
    for (const [kind, count] of counted(site=>site.kind))
    {
        console.log(`  ${String(count).padStart(6)}  ${kind}`);
    }
    console.log('by area:');
    for (const [area, count] of counted(site=>dirname(site.file).split('/').slice(0, 4).join('/'))
        .slice(0, 30))
    {
        console.log(`  ${String(count).padStart(6)}  ${area}`);
    }
}
