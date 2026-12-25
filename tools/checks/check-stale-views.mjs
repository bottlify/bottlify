/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where core takes a shared memory's buffer to make a view of it as this thread happens to
 * see it: `memory.buffer`, by the name `memory` or one that ends in `Memory`. After another
 * thread grew the memory V8 hands this one its old, shorter buffer for a while (1 to 3 of 2000
 * growths, measured in Cellar's `reaches`), so a view at a place made there throws, or is cut
 * short and says nothing: a draw read fewer bytes than it was lent.
 *
 * Cellar's `bufferReaching(memory, end)` asks the memory again where the buffer ends before
 * `end`, at the cost of a compare, and `viewReaching` keeps a view that reaches. Where the end
 * is not known, `system/buffer-now.js`, the one place that may say `memory.buffer`.
 *
 * Allowed is what makes no view: comparing the buffer, asking its length or its class. Not seen:
 * a memory by another name, and a buffer taken by destructuring under another name than
 * `buffer`. Two are no shared memories: a table's `table.memory`, Cellar's place, and a wasm
 * module's own, `wasm.memory`.
 *
 *     node tools/checks/check-stale-views.mjs [src]
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isMain } from '../lib/common.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const HOME = 'system/buffer-now.js';

/** An expression without the parentheses a cast in a comment needs. @param {ts.Node} node */
const bare = node=>{
    let inner = node;
    while (ts.isParenthesizedExpression(inner))
    {
        inner = inner.expression;
    }
    return inner;
};

/** Whether `node` names a shared memory. @param {ts.Node} node */
function isMemory(node){
    const named = bare(node);
    if (ts.isIdentifier(named))
    {
        return /^(?:memory|\w*Memory)$/.test(named.text);
    }
    return ts.isPropertyAccessExpression(named) && /^(?:memory|\w*Memory)$/.test(named.name.text)
        && !(ts.isIdentifier(bare(named.expression)) && ['table', 'wasm'].includes(
            /** @type {ts.Identifier} */ (bare(named.expression)).text));
}

const COMPARES = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.InstanceOfKeyword]);

/** Whether what is done with the buffer makes no view of it. @param {ts.Node} node */
function makesNoView(node){
    let at = node.parent;
    while (ts.isParenthesizedExpression(at))
    {
        at = at.parent;
    }
    return (ts.isBinaryExpression(at) && COMPARES.has(at.operatorToken.kind))
        || (ts.isPropertyAccessExpression(at) && at.name.text === 'byteLength');
}

/**
 * The lines of `text` that take a memory's buffer for a view.
 *
 * @param {string} text
 * @returns {number[]}
 */
export function staleViews(text){
    const source = ts.createSourceFile('module.js', text, ts.ScriptTarget.Latest, true,
        ts.ScriptKind.JS);
    /** @type {number[]} */
    const lines = [];
    const visit = (/** @type {ts.Node} */ node)=>{
        const taken = ts.isPropertyAccessExpression(node) && node.name.text === 'buffer'
            ? isMemory(node.expression) && !makesNoView(node)
            : ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)
                && node.initializer !== undefined && isMemory(node.initializer)
                && node.name.elements.some(one=>(one.propertyName ?? one.name).getText()
                    === 'buffer');
        if (taken)
        {
            lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return lines;
}

/** @param {string[]} argv */
export function main(argv){
    const src = resolve(argv[0] ?? join(ROOT, 'modules/core/src'));
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
        .map(name=>name.replaceAll('\\', '/'))
        .filter(name=>name.endsWith('.js') && name !== HOME
            && !/\.(?:test|itest|fixture)\.js$|(?:^|\/)testing\//.test(name));
    let read = 0;
    const found = files.flatMap(name=>{
        const text = readFileSync(join(src, name), 'utf8');
        if (!/[mM]emory\)*\.buffer|\bbuffer\b[^=]*\} =/.test(text))
        {
            return [];
        }
        read++;
        return staleViews(text).map(line=>`${relative(ROOT, join(src, name))}:${line}`);
    });
    if (files.length === 0)
    {
        console.error(`check-stale-views: no modules under ${src}`);
        return 1;
    }
    for (const place of found)
    {
        console.error(`${place}: a view of the memory as this thread happens to see it: take`
            + ' bufferReaching(memory, end), or bufferNow(memory) where the end is not known');
    }
    console.log(`check-stale-views: ${files.length} modules, ${read} that name a memory's buffer,`
        + ` ${found.length} views of one that may be seen short`);
    return found.length === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    process.exitCode = main(process.argv.slice(2));
}
