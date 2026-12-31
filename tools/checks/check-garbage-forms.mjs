/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No new code on a path a program runs is written in a form that makes garbage each time: the
 * engine is to make none, and most of what it makes comes of a few forms, each with one that
 * costs nothing (`FORMS`). The types tell a Map from a list, so a form is known by what it is of.
 * Bytes a time in JavaScriptCore and V8, the code hot, are the memory session's of 2026-12-25.
 * An await of what is settled, in a small function that loops, is by engine (2026-12-26, a
 * 4-core Linux VM, the heap's growth over 2,000 of them, five times) 22 bytes in Chrome 159, 200
 * in node 24.24.0, none in Bun 1.4.5 by its collector's log. The rule stays: one more turn it is.
 *
 * What is there already is in `garbage-forms-baseline.json`, by file, function and form, and only
 * shrinks: `--write` takes off what is gone; `--anew` makes it anew, for a merge of others' code.
 * Let be: a module's own statements, those of a function that makes the engine's parts or tells of
 * them (`COLD`), what is handed to `once` (`system/once.js`), what is thrown, a line with `cold:
 * <why>` in a comment on it or above it, and a module whose opening comment says it: one made only
 * to answer a report.
 *
 *     node tools/checks/check-garbage-forms.mjs [--write | --anew] [--list [PATH-PIECE]]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { HOT, NOT_SHIPPED } from './check-rare-closures.mjs';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const BASELINE = new URL('./garbage-forms-baseline.json', import.meta.url);

/** The forms, each with what to write in its place. */
export const FORMS = /** @type {const} */ ({
    spread: 'a list or an object spread into a new one: fill one that is kept',
    'empty default': '`= {}` or `= []` made at each call without it: a frozen one of the module\'s',
    'list answered': 'a new list returned: write into one the caller hands over, or two functions',
    'object answered': 'a new object returned: write into one the caller hands over',
    'taken apart': 'a call\'s answer taken apart by an iterator: read it by number',
    'arrow handed over': 'a closure made at each call (80 B in Safari): a loop, or a function of'
        + ' the module\'s',
    'entries walked': 'an iterator of pairs, 456 to 546 B: `map.forEach` of a kept function, or a'
        + ' counted loop',
    'set or map walked': 'an iterator, 189 B in Safari: `forEach` of a kept function, or a list'
        + ' beside it',
    'key taken off': 'a Map or a Set whose keys come and go, 531 to 625 B a key: keep the key and'
        + ' mark its value, or slots by number',
    cleared: 'a table made again after clear(), 320 to 1136 B: a generation beside the value',
    'view made': 'subarray makes a view, 64 to 104 B: the offset and the length',
    awaited: 'an await makes 255 to 488 B even of what is ready: ask first, wait only where needed',
    'shared length': 'byteLength of shared memory makes a number each time: keep it, tell a growth'
        + ' by the buffer\'s identity',
});
/** @typedef {keyof typeof FORMS} Form */

/** Functions that make a part of the engine, end it or tell of it, by name. */
const COLD = /^(?:create|install|register|define|dispose|diagnostics|report|describe|explain)(?![a-z])/;
const COLD_SAID = /\bcold: \S/;
/** The same of a whole module, a line of its opening comment. */
const COLD_MODULE = /^ \* cold: \S/m;

/** @param {ts.Node} node */
const nameOf = node=>{
    const { name, parent } = /** @type {any} */ (node);
    const own = name ?? parent?.name ?? parent?.left?.name ?? parent?.left;
    return own && own.getText && own.kind !== ts.SyntaxKind.ObjectBindingPattern
        ? own.getText().slice(0, 40) : '(anonymous)';
};
const EMPTY = (/** @type {ts.Node | undefined} */ node)=>node !== undefined
    && ((ts.isObjectLiteralExpression(node) && node.properties.length === 0)
        || (ts.isArrayLiteralExpression(node) && node.elements.length === 0));
/** @param {ts.Node} node @returns {ts.Node} */
const bare = node=>(ts.isParenthesizedExpression(node) ? bare(node.expression) : node);

/**
 * The places of a source in such a form.
 * @param {ts.SourceFile} source @param {ts.TypeChecker} types
 * @returns {{ line: number, what: string, form: Form }[]}
 */
export function garbageForms(source, types){
    /** @type {{ line: number, what: string, form: Form }[]} */
    const found = [];
    if (COLD_MODULE.test(source.text.slice(0, source.statements[0]?.getStart(source))))
    {
        return found;
    }
    const lines = source.text.split('\n');
    /** The name of what a value is made by: Map, Set, SharedArrayBuffer. @param {ts.Node} node */
    const kindOf = node=>{
        const type = types.getApparentType(types.getTypeAtLocation(node));
        return (type.isUnion() ? type.types : [type]).map(one=>one.getSymbol()?.name ?? '');
    };
    const isOf = (/** @type {ts.Node} */ node, /** @type {string[]} */ names)=>
        kindOf(node).some(name=>names.includes(name));
    /** @param {ts.Node} node @param {Form} form @param {string} owner */
    const say = (node, form, owner)=>{
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        if (!COLD_SAID.test(lines[line]) && !COLD_SAID.test(lines[line - 1] ?? ''))
        {
            found.push({ line: line + 1, what: `${owner}: ${form}`, form });
        }
    };
    /** @param {ts.Expression} given @param {string} owner */
    const answered = (given, owner)=>{
        const made = bare(given);
        if (ts.isConditionalExpression(made))
        {
            answered(made.whenTrue, owner);
            answered(made.whenFalse, owner);
        }
        else if (ts.isArrayLiteralExpression(made))
        {
            say(made, 'list answered', owner);
        }
        else if (ts.isObjectLiteralExpression(made))
        {
            say(made, 'object answered', owner);
        }
    };
    /** @param {ts.CallExpression} call @param {string} owner */
    const called = (call, owner)=>{
        for (const given of call.arguments)
        {
            if (ts.isArrowFunction(given) || ts.isFunctionExpression(given))
            {
                say(given, 'arrow handed over', owner);
            }
        }
        if (!ts.isPropertyAccessExpression(call.expression))
        {
            return;
        }
        const { name: { text }, expression: of } = call.expression;
        if (text === 'subarray')
        {
            say(call, 'view made', owner);
        }
        else if (text === 'entries' && isOf(of, ['Map', 'Set', 'Array', 'ReadonlyArray']))
        {
            say(call, 'entries walked', owner);
        }
        else if ((text === 'delete' || text === 'clear') && isOf(of, ['Map', 'Set']))
        {
            say(call, text === 'delete' ? 'key taken off' : 'cleared', owner);
        }
    };
    /**
     * @param {ts.Node} node @param {string | null} owner  the function it is in, null where what
     *     is made there is let be
     * @param {boolean} [single]  inside what `once` runs, and what that hands over as it runs
     */
    const visit = (node, owner, single = false)=>{
        if (ts.isThrowStatement(node))
        {
            return;
        }
        if (ts.isFunctionLike(node))
        {
            const name = nameOf(node);
            const handedTo = ts.isCallExpression(node.parent) && node.parent.expression !== node
                ? node.parent.expression : null;
            const runsOnce = handedTo !== null
                && (single || ts.isIdentifier(handedTo) && handedTo.text === 'once');
            const own = runsOnce || COLD.test(name) ? null : name;
            for (const parameter of node.parameters)
            {
                if (own !== null && EMPTY(parameter.initializer))
                {
                    say(parameter, 'empty default', own);
                }
            }
            const { body } = /** @type {ts.FunctionLikeDeclaration} */ (node);
            if (own !== null && body && !ts.isBlock(body))
            {
                answered(body, own);
            }
            ts.forEachChild(node, child=>visit(child, own, runsOnce));
            return;
        }
        if (owner !== null)
        {
            if (ts.isSpreadAssignment(node)
                || (ts.isSpreadElement(node) && ts.isArrayLiteralExpression(node.parent)))
            {
                say(node, 'spread', owner);
            }
            else if (ts.isReturnStatement(node) && node.expression)
            {
                answered(node.expression, owner);
            }
            else if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name)
                && node.initializer && ts.isCallExpression(bare(node.initializer)))
            {
                say(node, 'taken apart', owner);
            }
            else if (ts.isAwaitExpression(node))
            {
                say(node, 'awaited', owner);
            }
            else if (ts.isForOfStatement(node) && isOf(node.expression,
                ['Map', 'Set', 'MapIterator', 'SetIterator']))
            {
                say(node, isOf(node.expression, ['Map']) ? 'entries walked' : 'set or map walked',
                    owner);
            }
            else if (ts.isPropertyAccessExpression(node) && node.name.text === 'byteLength'
                && isOf(node.expression, ['SharedArrayBuffer']))
            {
                say(node, 'shared length', owner);
            }
            else if (ts.isCallExpression(node))
            {
                called(node, owner);
            }
        }
        ts.forEachChild(node, child=>visit(child, owner, single));
    };
    visit(source, null);
    return found.sort((a, b)=>a.line - b.line);
}

/**
 * The sources a package ships of the hot folders, with their types.
 * @param {string} name @param {Set<string>} hot
 * @returns {[string, ts.SourceFile, ts.TypeChecker][]}
 */
function sourcesOf(name, hot){
    const root = join(REPO_ROOT, 'modules', name);
    const { options, fileNames } = ts.parseJsonConfigFileContent(
        ts.readConfigFile(join(root, 'jsconfig.json'), ts.sys.readFile).config, ts.sys, root);
    // By name as well: one with a `.d.ts` beside it is read as that alone.
    const program = ts.createProgram([...new Set([...fileNames, ...[...hot]
        .filter(path=>path.startsWith(`modules/${name}/`)).map(path=>join(REPO_ROOT, path))])],
    options);
    const types = program.getTypeChecker();
    return program.getSourceFiles().flatMap(source=>{
        const path = source.fileName.slice(REPO_ROOT.length).replace(/^\//, '');
        return path.startsWith(`modules/${name}/`) && hot.has(path)
            ? [([path, source, types])] : [];
    });
}

/** Places by what they are, counted: how a file's are listed. @param {{ what: string }[]} found */
export function counted(found){
    /** @type {Record<string, number>} */
    const by = {};
    for (const { what } of found)
    {
        by[what] = (by[what] ?? 0) + 1;
    }
    return by;
}

/**
 * The places a file has past its list. A function renamed, or a place moved into another, is
 * none: the file has as many of that form as it had.
 * @param {{ line: number, what: string, form: Form }[]} found
 * @param {Record<string, number>} listed
 */
export function past(found, listed){
    const now = counted(found);
    /** How many more of a form the file has. @param {Form} form */
    const more = form=>[now, listed].map(by=>Object.entries(by).reduce((sum, [what, n])=>
        sum + (what.endsWith(`: ${form}`) ? n : 0), 0)).reduce((there, was)=>there - was);
    return found.filter(({ what, form })=>now[what] > (listed[what] ?? 0) && more(form) > 0);
}

if (isMain(import.meta.url))
{
    const hot = new Set(execFileSync('git', ['ls-files', '--', ...HOT.flatMap(where=>{
        const [, before, names] = /^(.*)\{(.*)\}$/.exec(where) ?? [];
        return names ? names.split(',').map(name=>`${before}${name}`) : [where];
    })], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
        .filter(path=>path.endsWith('.js') && !NOT_SHIPPED.test(path)));
    const anew = process.argv.includes('--anew');
    const list = process.argv.indexOf('--list');
    /** @type {Record<string, Record<string, number>>} */
    const listed = anew ? {} : JSON.parse(readFileSync(BASELINE, 'utf8'));
    /** @type {Record<string, Record<string, number>>} */
    const now = {};
    /** @type {string[]} */
    const wrong = [];
    /** @type {Map<string, number>} */
    const count = new Map();
    const unread = new Set(hot);
    for (const [file, source, types] of ['core', 'cork'].flatMap(name=>sourcesOf(name, hot)))
    {
        unread.delete(file);
        const found = garbageForms(source, types);
        if (found.length > 0)
        {
            now[file] = Object.fromEntries(Object.entries(counted(found)).sort());
        }
        wrong.push(...(anew ? [] : past(found, listed[file] ?? {}))
            .map(({ line, what, form })=>`${file}:${line} ${what}\n      ${FORMS[form]}`));
        for (const { line, what, form } of found)
        {
            count.set(form, (count.get(form) ?? 0) + 1);
            if (list >= 0 && file.includes(process.argv[list + 1] ?? ''))
            {
                console.log(`${file}:${line} ${what}`);
            }
        }
    }
    if (hot.size === 0 || unread.size > 0 || wrong.length > 0)
    {
        console.error(hot.size === 0 || unread.size > 0
            ? `check-garbage-forms: not read: ${[...unread].join(', ') || 'no module found'}`
            : 'check-garbage-forms: new places that make garbage each time; write it as said, or'
                + ` put \`cold: <why>\` by it:\n  ${wrong.join('\n  ')}`);
        process.exit(1);
    }
    const sum = (/** @type {Record<string, Record<string, number>>} */ of)=>
        Object.values(of).flatMap(Object.values).reduce((all, one)=>all + one, 0);
    // Nothing is past the list, so what there is now is the list with what is gone taken off.
    if (anew || process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify(now, null, 1)}\n`);
    }
    const gone = anew ? 0 : sum(listed) - sum(now);
    console.log(`check-garbage-forms: ${hot.size} modules, ${sum(now)} places listed, none more${
        gone > 0 ? `; ${gone} gone, take them off with --write` : ''}: ${[...count]
        .sort((a, b)=>b[1] - a[1]).map(([form, one])=>`${form} ${one}`).join(', ')}`);
}
