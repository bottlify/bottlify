#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No code of core or cork asks a view over a wasm memory for its `length`: `byteLength`, or a
 * number of its own.
 *
 * V8 13.6 (Node 24, Chrome of its age) compiles a comparison with the length of a view that
 * was short once and keeps it as 32 bits. The machine's RAM grows, and its view with it: from
 * 2^31 elements on the length is negative, every place is past the end, and a read answers
 * nothing. `byteLength` is right there, and costs the same once compiled whole.
 *
 * That holds for what is asked seldom. In a hot path a length past 2^31 is a number V8 makes on
 * the heap at each ask, before its last compiler: there the end is held beside the view.
 *
 *     node tools/checks/check-view-lengths.mjs
 *
 * Read by the compiler's types: a view of bytes or of pairs made on the `buffer` of a
 * WebAssembly.Memory, or on a shared one's handed in a record, without a length, or bytes of
 * one put again into the name that held them, followed through names, parameters and what
 * functions answer. A view handed through an object of callbacks is not followed;
 * `tools/lib/view-lengths.mjs` finds those in a run.
 */

import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isMain } from '../lib/common.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
/** Wider ones reach 2^31 elements at 8 GiB, and their asks go another way, slower, there. */
const TYPED = /^(?:U?[Ii]nt(?:8|16)|Uint8Clamped)Array$/;
const LEFT_OUT = /\.(?:test|itest|fixture)\.m?js$|\/testing\/|\.x86\.js$/;

/**
 * @param {ts.Program} program
 * @param {(file: string) => boolean} reads  whether a file is one of those checked
 * @returns {{ file: string, line: number, code: string }[]}
 */
export function viewLengths(program, reads){
    const checker = program.getTypeChecker();
    const files = program.getSourceFiles().filter(file=>!file.isDeclarationFile
        && reads(file.fileName));
    /** Names that hold a memory's buffer, and names that hold a view of one. */
    const buffers = new Set();
    const views = new Set();
    /** Functions that answer one. */
    const answersBuffer = new Set();
    const answersView = new Set();
    /** @param {ts.Node} node */
    const symbolOf = node=>{
        let symbol = checker.getSymbolAtLocation(node);
        if (symbol && ts.isShorthandPropertyAssignment(node.parent))
        {
            symbol = checker.getShorthandAssignmentValueSymbol(node.parent);
        }
        return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol)
            : symbol;
    };
    /** @param {ts.Node} node */
    const isMemory = node=>checker.getNonNullableType(checker.getTypeAtLocation(node))
        .getSymbol()?.name === 'Memory';
    /**
     * A memory's buffer handed in a record, as a worker is told of it: one that may be shared,
     * and not the buffer some view lies in.
     *
     * @param {ts.PropertyAccessExpression} node
     */
    const inRecord = node=>/SharedArrayBuffer|ArrayBufferLike/.test(checker.typeToString(
        checker.getNonNullableType(checker.getTypeAtLocation(node))))
        && !/(?:Array|DataView)$/.test(checker.getNonNullableType(
            checker.getTypeAtLocation(node.expression)).getSymbol()?.name ?? '');
    /**
     * @param {ts.Node | undefined} node @param {Set<any>} names @param {Set<any>} answers
     * @returns {boolean}
     */
    const holds = (node, names, answers)=>{
        if (!node)
        {
            return false;
        }
        if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
            || ts.isNonNullExpression(node))
        {
            return holds(node.expression, names, answers);
        }
        if (ts.isConditionalExpression(node))
        {
            return holds(node.whenTrue, names, answers) || holds(node.whenFalse, names, answers);
        }
        if (ts.isBinaryExpression(node))
        {
            const op = node.operatorToken.kind;
            return holds(node.right, names, answers)
                && (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.CommaToken)
                || (op === ts.SyntaxKind.QuestionQuestionToken
                    || op === ts.SyntaxKind.BarBarToken
                    || op === ts.SyntaxKind.QuestionQuestionEqualsToken)
                && (holds(node.left, names, answers) || holds(node.right, names, answers));
        }
        if (ts.isCallExpression(node))
        {
            const symbol = symbolOf(node.expression);
            return symbol !== undefined && answers.has(symbol)
                // Cellar's too, read by its declarations: a memory in, a buffer out.
                || names === buffers && node.arguments.some(isMemory)
                    && /^(?:Shared)?ArrayBuffer(?:Like)?\b/.test(checker.typeToString(
                        checker.getNonNullableType(checker.getTypeAtLocation(node))));
        }
        if (names === buffers && ts.isPropertyAccessExpression(node) && node.name.text === 'buffer'
            && (isMemory(node.expression) || inRecord(node)))
        {
            return true;
        }
        if (names === views && ts.isNewExpression(node) && ts.isIdentifier(node.expression)
            && TYPED.test(node.expression.text))
        {
            const [buffer, , length] = node.arguments ?? [];
            return holds(buffer, buffers, answersBuffer) && (!length || madeAgain(node));
        }
        if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node))
        {
            const symbol = symbolOf(node);
            return symbol !== undefined && names.has(symbol);
        }
        return false;
    };
    /**
     * Bytes put into a name that held others: a view taken again as the memory grows, not one
     * of a record or a table.
     *
     * @param {ts.NewExpression} node
     */
    const madeAgain = node=>/^(?:Uint8|Uint8Clamped|Int8)Array$/.test(node.expression.getText())
        && ts.isBinaryExpression(node.parent) && ts.isIdentifier(node.parent.left)
        && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    /** @param {ts.Node} node @returns {ts.Node | undefined} */
    const functionOf = node=>ts.findAncestor(node.parent, ts.isFunctionLike);
    /** The name a function is called by. @param {ts.Node | undefined} fn */
    const nameOf = fn=>{
        if (!fn)
        {
            return undefined;
        }
        const named = /** @type {any} */ (fn).name ?? /** @type {any} */ (fn.parent).name;
        return named ? symbolOf(named) : undefined;
    };
    let grew = true;
    /** @param {Set<any>} set @param {any} one */
    const add = (set, one)=>{
        if (one !== undefined && !set.has(one))
        {
            set.add(one);
            grew = true;
        }
    };
    /** @param {ts.Node} node */
    const follow = node=>{
        for (const [names, answers] of [[buffers, answersBuffer], [views, answersView]])
        {
            if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)
                || ts.isPropertyDeclaration(node)) && node.initializer
                && holds(node.initializer, names, answers))
            {
                add(names, symbolOf(node.name));
            }
            else if (ts.isBindingElement(node) && names === buffers && ts.isIdentifier(node.name)
                && (/** @type {any} */ (node.propertyName) ?? node.name).text === 'buffer'
                && ts.isVariableDeclaration(node.parent.parent) && node.parent.parent.initializer
                && isMemory(node.parent.parent.initializer))
            {
                add(names, symbolOf(node.name));
            }
            else if (ts.isBinaryExpression(node)
                && (node.operatorToken.kind === ts.SyntaxKind.EqualsToken
                    || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken)
                && holds(node.right, names, answers))
            {
                add(names, symbolOf(node.left));
            }
            else if (ts.isReturnStatement(node) && holds(node.expression, names, answers))
            {
                add(answers, nameOf(functionOf(node)));
            }
            else if (ts.isArrowFunction(node) && !ts.isBlock(node.body)
                && holds(node.body, names, answers))
            {
                add(answers, nameOf(node));
            }
            else if (ts.isCallExpression(node))
            {
                const declared = checker.getResolvedSignature(node)?.declaration;
                node.arguments.forEach((argument, at)=>{
                    const parameter = declared?.parameters?.[at];
                    if (parameter && ts.isParameter(parameter) && ts.isIdentifier(parameter.name)
                        && holds(argument, names, answers))
                    {
                        add(names, symbolOf(parameter.name));
                    }
                });
            }
        }
        ts.forEachChild(node, follow);
    };
    while (grew)
    {
        grew = false;
        files.forEach(follow);
    }
    /** @type {{ file: string, line: number, code: string }[]} */
    const found = [];
    for (const file of files)
    {
        /** @param {ts.Node} node */
        const look = node=>{
            const asked = ts.isPropertyAccessExpression(node) && node.name.text === 'length'
                && holds(node.expression, views, answersView);
            if (asked)
            {
                found.push({ file: file.fileName, code: node.parent.getText(file)
                    .replace(/\s+/g, ' ').slice(0, 100),
                line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
            }
            ts.forEachChild(node, look);
        };
        look(file);
    }
    return found;
}

/** @param {string} config */
function programOf(config){
    const { config: read } = ts.readConfigFile(config, ts.sys.readFile);
    const { fileNames, options } = ts.parseJsonConfigFileContent(read, ts.sys, dirname(config));
    return ts.createProgram(fileNames, { ...options, noEmit: true });
}

if (isMain(import.meta.url))
{
    let bad = 0;
    for (const name of ['core', 'cork'])
    {
        const source = join(ROOT, 'modules', name, 'src').replaceAll('\\', '/');
        for (const { file, line, code } of viewLengths(programOf(
            join(ROOT, 'modules', name, 'jsconfig.json')),
        path=>path.startsWith(source) && !LEFT_OUT.test(path)))
        {
            bad++;
            console.error(`${relative(ROOT, file)}:${line}: ${code}`);
        }
    }
    console.log(bad === 0 ? 'no view over a wasm memory is asked for its length'
        : `${bad} views over a wasm memory asked for their length: ask byteLength, right past`
            + ' 2 GiB, or hold a number of your own');
    process.exitCode = bad === 0 ? 0 : 1;
}
