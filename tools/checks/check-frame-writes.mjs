/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when product code in modules/core or modules/cork writes the frame table without
 * telling the runtime (`framesWritten`): translated code addresses guest memory flat while
 * the table is the identity, and a write the runtime is not told of leaves flat code reading
 * a frame where it no longer lies.
 *
 * A write is a call of one of Cellar's writers (`mapFrame`, `markFrameClosed`, `markSeams`)
 * or of cork's (`mapFramesThrough`, `closeFramesPastRam`), or a store into a table taken
 * from `frameTableOf` or `frameTable()`. Each must be followed, in its named function, by a
 * `framesWritten` call in its own block or one around it - not in a branch beside it; a
 * writer's own body is a writer, its callers the sites checked.
 * Tests and their fixtures are left to the gates, which fail where a test that runs code
 * forgets to tell.
 *
 *     node tools/checks/check-frame-writes.mjs
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const DIRS = ['modules/core/src', 'modules/cork/src'];
const WRITERS = new Set(['mapFrame', 'markFrameClosed', 'markSeams', 'mapFramesThrough',
    'closeFramesPastRam']);
const TABLES = new Set(['frameTableOf', 'frameTable']);
/** Writes the runtime finds without being told, by file and function, with the reason. */
const TOLD_OTHERWISE = new Map([
    ['modules/cork/src/runtime/state.js:baseState', 'the runtime scans the whole table as it'
        + ' starts, after this (`framesWritten()` in variants.js)'],
]);

/** @param {string} dir @returns {string[]} */
const sources = dir=>readdirSync(dir).flatMap(name=>{
    const path = join(dir, name);
    if (statSync(path).isDirectory())
    {
        return name === 'testing' || name === 'node_modules' ? [] : sources(path);
    }
    return /\.(m?js)$/.test(name) && !/\.(test|itest|fixture)\.m?js$/.test(name) ? [path] : [];
});

/** The name a function is known by, or null for one passed along unnamed. */
const nameOf = (/** @type {any} */ fn, /** @type {any} */ parent)=>{
    if (fn.id?.name)
    {
        return fn.id.name;
    }
    if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier')
    {
        return parent.id.name;
    }
    if ((parent?.type === 'Property' || parent?.type === 'MethodDefinition')
        && parent.key?.type === 'Identifier')
    {
        return parent.key.name;
    }
    return null;
};

/** The name a call calls: `f(...)`, `a.f(...)`, `a.f?.(...)`. @param {any} callee */
const calledName = callee=>(callee.type === 'Identifier' ? callee.name
    : callee.type === 'MemberExpression' && !callee.computed ? callee.property.name
        : callee.type === 'ChainExpression' ? calledName(callee.expression) : null);

const problems = [];
let sites = 0;
for (const file of DIRS.flatMap(dir=>sources(join(ROOT, dir))))
{
    const text = readFileSync(file, 'utf8');
    if (![...WRITERS, ...TABLES].some(name=>text.includes(name)))
    {
        continue;
    }
    const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    const where = relative(ROOT, file);
    /** By named function: its writes and tells, each with the blocks around it, innermost last.
     * @type {{ name: string, writes: { at: number, line: number, blocks: any[] }[],
     *     tells: { at: number, block: any }[], tables: Set<string> }[]} */
    const stack = [];
    /** @type {any[]} the blocks open now */
    const blocks = [];
    /** @param {any} node @param {any} parent */
    const walk = (node, parent)=>{
        if (node === null || typeof node !== 'object')
        {
            return;
        }
        if (Array.isArray(node))
        {
            node.forEach(child=>walk(child, parent));
            return;
        }
        const fn = /Function/.test(node.type) ? node : null;
        const named = fn !== null ? nameOf(fn, parent) : null;
        if (named !== null)
        {
            stack.push({ name: named, writes: [], tells: [], tables: new Set() });
        }
        const scope = stack[stack.length - 1];
        const block = node.type === 'BlockStatement' || node.type === 'Program';
        if (block)
        {
            blocks.push(node);
        }
        if (scope !== undefined)
        {
            const write = ()=>scope.writes.push({ at: node.start, line: node.loc.start.line,
                blocks: [...blocks] });
            if (node.type === 'CallExpression')
            {
                const called = calledName(node.callee);
                if (called === 'framesWritten')
                {
                    scope.tells.push({ at: node.start, block: blocks[blocks.length - 1] });
                }
                else if (called !== null && WRITERS.has(called) && !WRITERS.has(scope.name))
                {
                    write();
                }
            }
            if (node.type === 'VariableDeclarator' && node.init?.type === 'CallExpression'
                && TABLES.has(calledName(node.init.callee) ?? ''))
            {
                scope.tables.add(node.id.name);
            }
            const target = node.type === 'AssignmentExpression' ? node.left : null;
            if (target?.type === 'MemberExpression' && target.computed && !WRITERS.has(scope.name)
                && (target.object.type === 'Identifier' && scope.tables.has(target.object.name)
                    || target.object.type === 'CallExpression'
                        && TABLES.has(calledName(target.object.callee) ?? '')))
            {
                write();
            }
        }
        for (const [key, child] of Object.entries(node))
        {
            if (key !== 'loc' && key !== 'type')
            {
                walk(child, node);
            }
        }
        if (block)
        {
            blocks.pop();
        }
        if (named !== null)
        {
            const done = /** @type {NonNullable<typeof scope>} */ (stack.pop());
            sites += done.writes.length;
            if (!TOLD_OTHERWISE.has(`${where}:${done.name}`))
            {
                for (const one of done.writes)
                {
                    if (!done.tells.some(tell=>tell.at > one.at && one.blocks.includes(tell.block)))
                    {
                        problems.push(`${where}:${one.line}: ${done.name} writes the frame table`
                            + ' and tells the runtime nothing after it (framesWritten)');
                    }
                }
            }
        }
    };
    walk(ast, null);
}
if (problems.length > 0)
{
    console.error(`check-frame-writes: ${problems.length} write(s) of the frame table the`
        + ' runtime is not told of:');
    problems.forEach(problem=>console.error(`  ${problem}`));
    process.exit(1);
}
console.log(`check-frame-writes: ${sites} write(s) of the frame table, each told to the runtime`);
