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
 * code (`*.x86.js`) are not read. A typed fold may transform its seed.
 * Guest read uses count potential calls through local return values, separately
 * from the read itself. They overlap the read sites. Supplied destinations
 * are tracked separately. Neither kind measures bytes or execution frequency.
 * Plain arrays in folds are not counted. Opaque allocators and parameters
 * remain unverified even when there is no visible local allocation.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { readUses } from './returned-reads.mjs';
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
const GUEST_WRITES = new Set(['writeMemory', 'writeBytes', 'setBytes', 'setMade']);
// Account at the public call, including a writer selected at runtime. Only
// the listed forwarding edges belong to that call. An independent transfer
// inside the same function must still be observable.
const WRITES = 'host -> guest (writeMemory)';
const SET = 'block into block (.set)';
const SLICE = 'block copied (.slice)';
const wrappers = new Map([
    ['stageRecords', WRITES], ['transformGuestRecords', WRITES],
    ['writeMade', WRITES], ['writeByParts', WRITES], ['writeZeros', WRITES],
    ['writeRange', SET], ['putBytes', SET], ['putRow', SET], ['putRows', SET],
    ['ownedBytes', SLICE], ['takeBytes', SLICE],
]);
const forwarded = new Set([
    'stageRecords.setBytes', 'transformGuestRecords.setMade',
    'writeByParts.writeMade', 'writeZeros.writeMade',
    'writeRange.set', 'putBytes.snapshot', 'putBytes.writeRange',
    'putRow.writeRange', 'putRows.putBytes', 'ownedBytes.slice', 'takeBytes.ownedBytes',
]);

/**
 * Follow local writer aliases, without mistaking track.writeMade for
 * port.js's standalone writer. A conditional call is one possible copy.
 * @param {ts.TypeChecker} checker @param {ts.Expression} expr
 * @param {Set<ts.Node>} [seen]
 * @returns {string | undefined}
 */
function wrapperName(checker, expr, seen){
    if (ts.isParenthesizedExpression(expr))
    {
        return wrapperName(checker, expr.expression, seen);
    }
    if (ts.isConditionalExpression(expr))
    {
        return wrapperName(checker, expr.whenTrue, seen)
            ?? wrapperName(checker, expr.whenFalse, seen);
    }
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)
        && checker.getSymbolAtLocation(expr.expression)?.declarations?.some(ts.isNamespaceImport))
    {
        return wrappers.has(expr.name.text) ? expr.name.text : undefined;
    }
    if (!ts.isIdentifier(expr))
    {
        return undefined;
    }
    const decl = checker.getSymbolAtLocation(expr)?.declarations?.[0];
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && !seen?.has(decl))
    {
        const alias = wrapperName(checker, decl.initializer, (seen ?? new Set()).add(decl));
        if (alias)
        {
            return alias;
        }
    }
    const name = decl && ts.isImportSpecifier(decl) ? decl.propertyName?.text ?? expr.text
        : expr.text;
    return wrappers.has(name) ? name : undefined;
}

/** A guest string read into a JS string. */
const STRING_READS = new Set(['readCString', 'readWideString', 'readString', 'readUnicodeString',
    'readStringArray', 'readStringPool', 'cstr', 'wstr', 'text', 'optionalText']);
const TYPED = new Set(['Uint8Array', 'Uint8ClampedArray', 'Int8Array', 'Uint16Array', 'Int16Array',
    'Uint32Array', 'Int32Array', 'Float32Array', 'Float64Array', 'BigInt64Array',
    'BigUint64Array']);

/**
 * An unbound typed-array method still copies when called on a different
 * receiver. An explicit prototype also identifies otherwise untyped data.
 * @param {ts.Expression} method @param {ts.Expression} data
 * @param {(node: ts.Node) => boolean} isBlock
 */
function forwardedCopy(method, data, isBlock){
    if (!ts.isPropertyAccessExpression(method))
    {
        return '';
    }
    const op = method.name.text;
    if (op !== 'slice' && op !== 'set')
    {
        return '';
    }
    const owner = method.expression;
    const proto = ts.isPropertyAccessExpression(owner) && owner.name.text === 'prototype'
        && ts.isIdentifier(owner.expression) ? owner.expression.text : '';
    if (TYPED.has(proto)
        || (op === 'slice' && ['ArrayBuffer', 'SharedArrayBuffer'].includes(proto)))
    {
        return op;
    }
    return isBlock(data) && isBlock(owner) ? op : '';
}

/** @typedef {{ file: string, line: number, fn: string, kind: string, code: string }} Site */

/**
 * A port window borrows memory only when the physical frames are contiguous.
 * Count references (including method values and destructuring) at the point
 * they leave a guest port. Never count unrelated GPU views or a Map's methods.
 *
 * @param {ts.TypeChecker} checker
 */
function guestReads(checker){
    /** @param {ts.Node} node */
    const isPort = node=>{
        if ((ts.isIdentifier(node) && node.text === 'guest')
            || (ts.isPropertyAccessExpression(node) && node.name.text === 'guest'))
        {
            return true;
        }
        const type = checker.getNonNullableType(checker.getTypeAtLocation(node));
        return !!((type.getProperty('u8') && type.getProperty('u32'))
            || (type.getProperty('readU8') && type.getProperty('readBytes')));
    };
    /** @param {ts.Node} node */
    const window = node=>{
        if (ts.isPropertyAccessExpression(node))
        {
            return /^(view|window)$/.test(node.name.text) && isPort(node.expression);
        }
        if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
        {
            return /^(view|window)$/.test(node.argumentExpression.text) && isPort(node.expression);
        }
        if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent))
        {
            const name = node.propertyName ?? node.name;
            const declaration = node.parent.parent;
            return (ts.isIdentifier(name) || ts.isStringLiteralLike(name))
                && /^(view|window)$/.test(name.text) && ts.isVariableDeclaration(declaration)
                && !!declaration.initializer && isPort(declaration.initializer);
        }
        return false;
    };
    // Trace an inline decode or a local initialized by a read. Stop at calls that
    // already made a string, so wrapping a decoder does not count it twice.
    /** @type {Set<ts.Declaration>} */
    const tracked = new Set();
    /** @param {ts.Node} node @returns {boolean} */
    const fromBytes = node=>{
        if (window(node))
        {
            return true;
        }
        if (ts.isIdentifier(node))
        {
            const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
            return !!decl && tracked.has(decl);
        }
        if (ts.isCallExpression(node))
        {
            if (ts.isPropertyAccessExpression(node.expression)
                && GUEST_READS.has(node.expression.name.text) && isPort(node.expression.expression))
            {
                return true;
            }
            if (checker.getTypeAtLocation(node).flags & ts.TypeFlags.StringLike)
            {
                return false;
            }
        }
        if (ts.isFunctionLike(node) || ts.isBlock(node))
        {
            return false;
        }
        return ts.forEachChild(node, fromBytes) ?? false;
    };
    /** @param {ts.Node} node */
    const observe = node=>{
        if (ts.isVariableDeclaration(node) && node.initializer && fromBytes(node.initializer))
        {
            tracked.add(node);
        }
        // A local reader may return a port window or null on a failed read.
        if (ts.isReturnStatement(node) && node.expression && fromBytes(node.expression))
        {
            for (let at = node.parent; at; at = at.parent)
            {
                if (ts.isFunctionLike(at))
                {
                    if (ts.isVariableDeclaration(at.parent))
                    {
                        tracked.add(at.parent);
                    }
                    break;
                }
            }
        }
        const borrowed = window(node);
        if (borrowed && ts.isBindingElement(node))
        {
            tracked.add(node);
        }
        return borrowed;
    };
    /** @param {ts.CallExpression} node */
    const decoded = node=>{
        const type = checker.getNonNullableType(checker.getTypeAtLocation(node));
        const of = checker.isArrayType(type) && type.getNumberIndexType();
        return !!((type.flags & ts.TypeFlags.StringLike)
            || (of && of.flags & ts.TypeFlags.StringLike))
            && node.arguments.some(fromBytes);
    };
    /** @param {ts.Node} node @param {number} [depth] @returns {string} */
    const method = (node, depth = 0)=>{
        if (depth > 12)
        {
            return '';
        }
        if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
        {
            const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
            const name = ts.isIdentifier(key) && ts.isPropertyAccessExpression(node)
                || ts.isStringLiteralLike(key) ? key.text : '';
            return /^(snapshot|foldBytes)$/.test(name) && isPort(node.expression) ? name : '';
        }
        if (!ts.isIdentifier(node))
        {
            return '';
        }
        const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
        if (decl && ts.isVariableDeclaration(decl) && decl.initializer)
        {
            return method(decl.initializer, depth + 1);
        }
        if (decl && ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent))
        {
            const key = decl.propertyName ?? decl.name;
            const init = decl.parent.parent;
            if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key))
                && /^(snapshot|foldBytes)$/.test(key.text) && ts.isVariableDeclaration(init)
                && init.initializer && isPort(init.initializer))
            {
                return key.text;
            }
        }
        return '';
    };
    // Trace local aliases to a constructor or copy. A view over an existing
    // buffer belongs to its source. A parameter or opaque allocator makes
    // no claim about the ultimate owner, only that no local copy was seen.
    /** @param {ts.Expression} node @param {number} [depth] @returns {boolean} */
    const fresh = (node, depth = 0)=>{
        if (depth > 12)
        {
            return false;
        }
        if (ts.isIdentifier(node))
        {
            const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
            if (decl)
            {
                tracked.add(decl);
                return ts.isVariableDeclaration(decl) && !!decl.initializer
                    && fresh(decl.initializer, depth + 1);
            }
        }
        if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
        {
            return fresh(node.expression, depth + 1);
        }
        if (ts.isConditionalExpression(node))
        {
            const yes = fresh(node.whenTrue, depth + 1);
            return fresh(node.whenFalse, depth + 1) || yes;
        }
        if (ts.isBinaryExpression(node)
            && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
            || node.operatorToken.kind === ts.SyntaxKind.BarBarToken))
        {
            // Either operand may supply the destination. A fallback constructor
            // still represents an allocation path even when normally bypassed.
            const left = fresh(node.left, depth + 1);
            return fresh(node.right, depth + 1) || left;
        }
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'buffer')
        {
            return fresh(node.expression, depth + 1);
        }
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression))
        {
            if (TYPED.has(node.expression.text)
                || BLOCK.test(checker.typeToString(checker.getTypeAtLocation(node))))
            {
                const first = node.arguments?.[0];
                if (!first)
                {
                    return true;
                }
                const type = checker.getTypeAtLocation(first);
                if ((node.arguments?.length ?? 0) > 1 || /^(Shared)?ArrayBuffer(Like)?$/
                    .test(checker.typeToString(type)) || (ts.isPropertyAccessExpression(first)
                        && first.name.text === 'buffer'))
                {
                    return fresh(first, depth + 1);
                }
                return true;
            }
            return /^(Shared)?ArrayBuffer$/.test(node.expression.text);
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression))
        {
            const decl = checker.getSymbolAtLocation(node.expression)?.valueDeclaration;
            const fn = decl && ts.isVariableDeclaration(decl) ? decl.initializer : decl;
            if (fn && (ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)
                || ts.isArrowFunction(fn)) && fn.body
                && fn.getSourceFile() === node.getSourceFile())
            {
                if (!ts.isBlock(fn.body))
                {
                    return fresh(fn.body, depth + 1);
                }
                /** @param {ts.Node} part @returns {boolean} */
                const returned = part=>{
                    if (ts.isReturnStatement(part))
                    {
                        return !!part.expression && fresh(part.expression, depth + 1);
                    }
                    return !ts.isFunctionLike(part) && !!ts.forEachChild(part, returned);
                };
                return returned(fn.body);
            }
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression))
        {
            const { name, expression } = node.expression;
            if (name.text === 'subarray')
            {
                return fresh(expression, depth + 1);
            }
            return name.text === 'slice' || (ts.isIdentifier(expression)
                && TYPED.has(expression.text) && /^(from|of)$/.test(name.text));
        }
        return false;
    };
    // Only trust the actual range implementation. Structural lookalikes,
    // mutable aliases and forwarded arguments give no ownership guarantee.
    /** @param {ts.Expression} node @param {number} [depth] @returns {boolean} */
    const placed = (node, depth = 0)=>{
        if (depth > 12)
        {
            return false;
        }
        if (ts.isIdentifier(node))
        {
            const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
            return !!decl && ts.isVariableDeclaration(decl) && !!decl.initializer
                && !!(decl.parent.flags & ts.NodeFlags.Const)
                && placed(decl.initializer, depth + 1);
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
            && node.expression.name.text === 'subarray')
        {
            return placed(node.expression.expression, depth + 1);
        }
        const field = ts.isCallExpression(node) ? node.expression : node;
        if (!ts.isPropertyAccessExpression(field) || !/^(bytes|result)$/.test(field.name.text))
        {
            return false;
        }
        const owner = checker.getTypeAtLocation(field.expression).getSymbol()?.valueDeclaration;
        return !!owner && ts.isClassDeclaration(owner) && owner.name?.text === 'ByteRange'
            && resolve(owner.getSourceFile().fileName) === resolve(CORE, 'src/system/byte-range.js');
    };
    // First collect the destinations, even when a closure that consumes
    // the bytes is declared earlier in the file than the actual transfer.
    /** @type {Map<ts.CallExpression, string>} */
    const transfers = new Map();
    /** @param {ts.Node} node */
    const collect = node=>{
        if (ts.isCallExpression(node))
        {
            const name = method(node.expression);
            const into = node.arguments[name === 'foldBytes' ? 3 : 2];
            if (name === 'snapshot' && !into)
            {
                transfers.set(node, 'guest -> host (readMemory)');
            }
            if (into && (name === 'snapshot' || (name === 'foldBytes'
                && BLOCK.test(checker.typeToString(checker.getTypeAtLocation(into))))))
            {
                transfers.set(node, fresh(into) ? 'guest -> new host destination'
                    : placed(into) ? 'guest -> supplied destination'
                        : 'guest -> unverified destination');
            }
        }
        ts.forEachChild(node, collect);
    };
    return { observe, decoded, transfers, collect };
}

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
        const reads = /\b(view|window|snapshot|foldBytes|stringBytes|readBytes|readMemory)\b/.test(source.text)
            ? guestReads(checker) : null;
        if (reads && /\b(snapshot|foldBytes)\b/.test(source.text))
        {
            reads.collect(source);
        }
        const uses = /\b(readBytes|readMemory|snapshot)\b/.test(source.text)
            ? readUses(source, checker) : null;
        const file = relative(CORE, source.fileName).replaceAll('\\', '/');
        /** @param {ts.Node} node @param {string} kind */
        const note = (node, kind)=>{
            const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
            sites.push({ file, line: line + 1, fn: enclosing(node), kind,
                code: node.getText(source).replace(/\s+/g, ' ').slice(0, 160) });
        };
        /** @param {ts.Node} node */
        const visit = node=>{
            if (reads?.observe(node))
            {
                note(node, 'guest window (may join frames)');
            }
            if (ts.isCallExpression(node))
            {
                const callee = node.expression;
                const imported = ts.isIdentifier(callee)
                    ? checker.getSymbolAtLocation(callee)?.declarations?.find(ts.isImportSpecifier)
                    : undefined;
                const name = ts.isPropertyAccessExpression(callee) ? callee.name.text
                    : ts.isIdentifier(callee) ? imported?.propertyName?.text ?? callee.text : '';
                const receiver = ts.isPropertyAccessExpression(callee) ? callee.expression : null;
                const wrapper = wrapperName(checker, callee);
                const kind = wrappers.get(wrapper ?? '');
                const delegates = (kind || GUEST_WRITES.has(name) || name === 'snapshot'
                    || name === 'slice' || name === 'set')
                    && forwarded.has(enclosing(node) + '.' + (wrapper ?? name));
                const count = uses?.get(node) ?? 0;
                for (let index = 0; index < count; index++)
                {
                    note(node, 'guest read use');
                }
                const transfer = reads?.transfers.get(node);
                if (delegates)
                {
                    // Still visit arguments, which may themselves perform copies.
                }
                else if (kind)
                {
                    note(node, kind);
                }
                else if (transfer && transfer !== 'guest -> host (readMemory)')
                {
                    note(node, transfer);
                }
                else if (transfer || (GUEST_READS.has(name)
                    && !(name === 'snapshot' && node.arguments.length >= 3)))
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
                else if ((STRING_READS.has(name) && receiver !== null) || reads?.decoded(node))
                {
                    note(node, 'guest -> host, string');
                }
                else if ((name === 'call' || name === 'apply') && receiver && node.arguments[0])
                {
                    const op = forwardedCopy(receiver, node.arguments[0], isBlock);
                    if (op)
                    {
                        note(node, op === 'slice' ? 'block copied (.slice)'
                            : 'block into block (.set)');
                    }
                }
                else if (name === 'slice' && receiver && isBlock(receiver))
                {
                    note(node, 'block copied (.slice)');
                }
                else if (name === 'set' && receiver
                    && isBlock(receiver) && node.arguments.length >= 1
                    && isBlock(node.arguments[0]))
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

/**
 * The sites counted by file and by kind, each in the order of its name: the order the program's
 * files are read in changes with an import, and a baseline written in it conflicts at a merge.
 *
 * @param {Pick<Site, 'file' | 'kind'>[]} sites @returns {Record<string, Record<string, number>>}
 */
export function countByFile(sites){
    /** @type {Record<string, Record<string, number>>} */
    const files = {};
    const ordered = sites.map(site=>[site.file, site.kind])
        .sort(([a, x], [b, y])=>(a === b ? Number(x > y) - Number(x < y) : a < b ? -1 : 1));
    for (const [file, kind] of ordered)
    {
        const kinds = files[file] ??= {};
        kinds[kind] = (kinds[kind] ?? 0) + 1;
    }
    return files;
}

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
    const files = countByFile(sites);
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
