/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where a view of a room of the run's cache is kept past the call that made it by an owner
 * that is not told when the room's view is made anew. A shared memory has another buffer each
 * time it grows, an engine counts each at the memory's whole length while a view lives on it, and
 * the cache gives its rooms views on the present one (`cache/scratch.js`): a view kept elsewhere
 * - in an object, an outer binding, a list - stays on the old.
 *
 * A room is what a call by one of `HOLDERS` answers; its view, `.bytes` of it, what is cut from
 * that, and a typed view of its buffer. Kept is what goes into an object's member, an outer
 * binding or a list; a record handed to a call at once is not. The function that keeps one sets
 * the room's `renewed`, or calls one named `renews...` that does, or its file is in `ALLOWED`
 * with why. Not seen: a view handed to another function that keeps it, and a scratch by a name
 * that says nothing of it.
 *
 *     node tools/checks/check-kept-rooms.mjs [src]
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isMain } from '../lib/common.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** What a room is held by, a call's own name. */
const HOLDERS = /^(?:holds?|held(?:Bytes)|hold[A-Z]\w*|passingRoom|paletteStorage)$/;
/** A scratch by its name, whose `bytes(length)` is a view at once. */
const SCRATCHES = /(?:scratch|room|staging|building|converted|decoded)$/i;

/** Views kept that need no telling, by file: how many, and why. @type {Record<string, [number, string]>} */
const ALLOWED = {
    'layers/cpu/internal/context.js': [1, 'a program without a run\'s memory, a test\'s'],
    'layers/graphics/opengl/context-arrays.js': [1, 'OpenGL\'s owners, told by a change of theirs'],
    'layers/graphics/opengl/context-glsl.js': [4, 'the same'],
    'layers/graphics/opengl/context.js': [1, 'the same'],
    'layers/graphics/opengl/immediate.js': [2, 'the same'],
};

/** @param {ts.Node} node @returns {ts.Node} */
const bare = node=>(ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)
    ? bare(node.expression) : node);
/** The last name an expression says. @param {ts.Node} node */
const nameOf = node=>{
    const named = bare(node);
    return ts.isIdentifier(named) || ts.isPrivateIdentifier(named) ? named.text
        : ts.isPropertyAccessExpression(named) ? named.name.text : '';
};
/** @param {ts.Node} node @returns {ts.Node} */
const functionOf = node=>{
    let at = node.parent;
    while (at.parent && !ts.isFunctionLike(at))
    {
        at = at.parent;
    }
    return at;
};

/** Whether a member's record is a call's own argument. @param {ts.Node} member */
const isHandedOn = member=>ts.isCallExpression(member.parent.parent);

/**
 * The lines of `text` that keep a view of a room and tell nobody.
 *
 * @param {string} text
 * @returns {number[]}
 */
export function keptRooms(text){
    const source = ts.createSourceFile('module.js', text, ts.ScriptTarget.Latest, true,
        ts.ScriptKind.JS);
    /** Where a name was given a room, and where a view of one: by function. @type {Map<ts.Node, Set<string>>} */
    const rooms = new Map();
    /** @type {typeof rooms} */
    const views = new Map();
    /** @param {typeof rooms} of @param {ts.Node} node @param {string} name */
    const has = (of, node, name)=>{
        for (let at = functionOf(node); ; at = functionOf(at))
        {
            if (of.get(at)?.has(name))
            {
                return true;
            }
            if (!at.parent)
            {
                return false;
            }
        }
    };
    /** @param {typeof rooms} of @param {ts.Node} node @param {string} name */
    const add = (of, node, name)=>{
        const at = functionOf(node);
        of.set(at, (of.get(at) ?? new Set()).add(name));
    };
    /** @param {ts.Node} node @returns {boolean} */
    const isRoom = node=>{
        const what = bare(node);
        return (ts.isCallExpression(what) && HOLDERS.test(nameOf(what.expression)))
            || (ts.isIdentifier(what) && has(rooms, what, what.text))
            || (ts.isBinaryExpression(what) && (isRoom(what.right) || isRoom(what.left)));
    };
    /** @param {ts.Node} node @returns {boolean} */
    const isView = node=>{
        const what = bare(node);
        if (ts.isPropertyAccessExpression(what))
        {
            return what.name.text === 'bytes' && isRoom(what.expression);
        }
        if (ts.isCallExpression(what) && ts.isPropertyAccessExpression(what.expression))
        {
            const { name, expression } = what.expression;
            return (name.text === 'bytes' && what.arguments.length > 0
                    && SCRATCHES.test(nameOf(expression)))
                || (name.text === 'subarray' && isView(expression));
        }
        if (ts.isNewExpression(what))
        {
            const first = what.arguments?.[0];
            return first !== undefined && ts.isPropertyAccessExpression(bare(first))
                && nameOf(first) === 'buffer'
                && isView(/** @type {ts.PropertyAccessExpression} */ (bare(first)).expression);
        }
        return ts.isIdentifier(what) && has(views, what, what.text);
    };
    /** @type {{ line: number, at: ts.Node }[]} */
    const kept = [];
    /** The functions that say who is told. @type {Set<ts.Node>} */
    const telling = new Set();
    /** Whether `name` is bound in the function `node` lies in. @param {ts.Node} node @param {string} name */
    const own = (node, name)=>{
        const inside = functionOf(node);
        let found = false;
        const look = (/** @type {ts.Node} */ at)=>{
            found ||= (ts.isVariableDeclaration(at) || ts.isParameter(at))
                && ts.isIdentifier(at.name) && at.name.text === name;
            found || ts.forEachChild(at, look);
        };
        look(inside);
        return found && inside.parent !== undefined;
    };
    /** @param {ts.Node} node */
    const visit = node=>{
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
        {
            isRoom(node.initializer) && add(rooms, node, node.name.text);
            isView(node.initializer) && add(views, node, node.name.text);
        }
        const keeps = (/** @type {ts.Node} */ value)=>{
            isView(value) && kept.push({ at: functionOf(node),
                line: source.getLineAndCharacterOfPosition(value.getStart()).line + 1 });
        };
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
        {
            const into = bare(node.left);
            if (nameOf(into) === 'renewed')
            {
                telling.add(functionOf(node));
            }
            else if (ts.isIdentifier(into) && own(node, into.text))
            {
                isRoom(node.right) && add(rooms, node, into.text);
                isView(node.right) && add(views, node, into.text);
            }
            else
            {
                keeps(node.right);
                ts.isIdentifier(into) && isRoom(node.right) && add(rooms, node, into.text);
            }
        }
        else if (ts.isPropertyAssignment(node))
        {
            isHandedOn(node) || keeps(node.initializer);
        }
        else if (ts.isShorthandPropertyAssignment(node))
        {
            isHandedOn(node) || keeps(node.name);
        }
        else if (ts.isCallExpression(node))
        {
            ['push', 'add'].includes(nameOf(node.expression)) && node.arguments.forEach(keeps);
            nameOf(node.expression).startsWith('renews') && telling.add(functionOf(node));
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return kept.filter(({ at })=>!telling.has(at)).map(({ line })=>line);
}

/** @param {string[]} argv */
export function main(argv){
    const src = resolve(argv[0] ?? join(ROOT, 'modules/core/src'));
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
        .map(name=>name.replaceAll('\\', '/'))
        .filter(name=>name.endsWith('.js')
            && !/\.(?:test|itest|fixture)\.js$|(?:^|\/)testing\//.test(name));
    if (files.length === 0)
    {
        console.error(`check-kept-rooms: no modules under ${src}`);
        return 1;
    }
    let wrong = 0;
    let listed = 0;
    for (const name of files)
    {
        const lines = keptRooms(readFileSync(join(src, name), 'utf8'));
        const [allowed] = ALLOWED[name] ?? [0];
        listed += allowed;
        if (lines.length !== allowed)
        {
            wrong++;
            console.error(`${name}: ${lines.length} views of a room kept and not told of a new one,`
                + ` ${allowed} listed: lines ${lines.join(', ') || 'none'}`);
        }
    }
    console.log(`check-kept-rooms: ${files.length} modules, ${listed} views kept as listed`);
    return wrong === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    process.exitCode = main(process.argv.slice(2));
}
