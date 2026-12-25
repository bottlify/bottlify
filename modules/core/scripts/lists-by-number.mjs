/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Lists read by their numbers. `([handle, , bytes])=>`, `const [low, high] = pair`,
 * `[a, b] = [b, a]` and `for (const one of list)` go through an iterator and an answer an
 * element, which V8 makes until it has compiled the function, and over a program's load that is
 * most of its calls: 168 bytes for three arguments taken apart, 288 for a loop over five. The
 * sources keep the forms that read well; a bundle has `list[0]` and a count in their place, and
 * makes nothing for either.
 *
 * A loop over a Map or a Set is left as it is: V8 makes nothing for it once compiled, and an answer
 * an element for one that asks what it has. They are known by the types (`walked-loops.json`,
 * written by `tools/checks/check-walked-loops.mjs`). Any other asks, so that one not on the list
 * goes through a Map as it did. One thing is apart: such a loop, left early, does not close its
 * iterator. A generator that ends something in a `finally` is no
 * loop's here (the test says so of the whole tree).
 */

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { $isList, $list } from '../src/system/lists.js';

/** What rewritten code calls, by its name, on one line. */
const HELPERS = Object.fromEntries([$isList, $list].map(one=>
    [one.name, String(one).replace(/\s+/g, ' ')]));

/** The loops through what is no array, by file and by what stands after `of`. */
/** @type {Record<string, string[]>} */
const WALKED = JSON.parse(readFileSync(new URL('./walked-loops.json', import.meta.url), 'utf8'));

const CONSTANTS = new Set([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword,
    ts.SyntaxKind.NullKeyword]);

/** The functions themselves, for a file that stands alone. @param {string[]} names */
const inFull = names=>names.map(name=>HELPERS[name] ?? '').join(' ').trim();

/**
 * The walk of a Map or a Set an expression is: `entries` of `map.entries()`; null for any other,
 * and for Object's, whose answers are arrays.
 *
 * @param {ts.Expression} node
 */
export function walkOf(node){
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)
        || node.expression.expression.getText() === 'Object')
    {
        return null;
    }
    const { text } = node.expression.name;
    return text === 'values' || text === 'keys' || text === 'entries' ? text : null;
}

/** Whether an expression is an array by its form: written out, Object's or Array's own answer.
 * @param {ts.Expression} node */
const isArray = node=>ts.isArrayLiteralExpression(node) || ts.isCallExpression(node)
    && /^(?:Object\.(?:keys|values|entries)|Array\.from)$/.test(node.expression.getText());

/** Whether a function is a generator, whose list is taken apart as it is called, not as it runs.
 * @param {ts.Node} node */
const generates = node=>ts.isFunctionLike(node)
    && /** @type {ts.FunctionLikeDeclaration} */ (node).asteriskToken !== undefined;

/** The names `handler:` is given in a file. @param {ts.SourceFile} source */
function namedHandlers(source){
    /** @type {Set<string>} */
    const names = new Set(['handler']);
    /** @param {ts.Node} node */
    const visit = node=>{
        if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'handler'
            && ts.isIdentifier(node.initializer))
        {
            names.add(node.initializer.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return names;
}

/** What a function is made under. @param {ts.Node} fn @param {ts.SourceFile} source */
const nameOf = (fn, source)=>(ts.isFunctionLike(fn) && fn.name ? fn.name
    : ts.isPropertyAssignment(fn.parent) || ts.isVariableDeclaration(fn.parent)
        ? fn.parent.name : undefined)?.getText(source) ?? '';

/**
 * `code` with every list it takes apart or goes through read by number; its lines stay where
 * they were, and what it calls stands on its last.
 *
 * @param {string} code @param {string} [file]
 * @param {(names: string[]) => string} [helpers]  how that is said: the functions themselves
 */
export function listsByNumber(code, file = 'a.js', helpers = inFull){
    if (!/[[]|\bof\b/.test(code))
    {
        return code;
    }
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    /** @type {Set<string>} */
    const used = new Set();
    const handlers = namedHandlers(source);
    const walked = WALKED[/(?:core|cork)\/src\/.*$/.exec(file.replaceAll('\\', '/'))?.[0] ?? '']
        ?? [];
    let made = 0;
    const fresh = (/** @type {string} */ stem)=>`$${stem}${++made}`;
    /** What needs a helper, by its call. @param {string} name @param {string} of */
    const helped = (name, of)=>{
        used.add(name);
        return `${name}(${of})`;
    };

    /**
     * A node's own text, what is in it written anew.
     *
     * @param {ts.Node} node @returns {string}
     */
    const text = node=>{
        /** @type {{ from: number, to: number, put: string }[]} */
        const edits = [];
        ts.forEachChild(node, child=>{
            const put = written(child);
            if (put !== null)
            {
                edits.push({ from: child.getStart(source), to: child.end, put });
            }
        });
        const start = node.getStart(source);
        let out = '';
        let at = start;
        for (const { from, to, put } of edits)
        {
            out += code.slice(at, from) + put;
            at = to;
        }
        return out + code.slice(at, node.end);
    };
    /** @param {ts.Node} node */
    const anew = node=>written(node) ?? text(node);

    /**
     * The declarators that give a pattern's names what a list has, each by its number.
     *
     * @param {ts.ArrayBindingPattern} pattern @param {string} list  a name that holds it
     * @returns {string[]}
     */
    const takenApart = (pattern, list)=>pattern.elements.flatMap((one, index)=>{
        if (ts.isOmittedExpression(one))
        {
            return [];
        }
        if (one.dotDotDotToken)
        {
            // Copied first, which makes a hole undefined as an iterator does.
            return [`${one.name.getText(source)} = [...${list}].slice(${index})`];
        }
        const read = `${list}[${index}]`;
        const value = one.initializer
            ? `${read} === undefined ? ${anew(one.initializer)} : ${read}` : read;
        if (!ts.isArrayBindingPattern(one.name))
        {
            return [`${anew(one.name)} = ${value}`];
        }
        const inner = fresh('l');
        return [`${inner} = ${helped('$list', value)}`, ...takenApart(one.name, inner)];
    });

    /** The line breaks a pattern had, put where it is taken apart. @param {ts.Node} node */
    const breaks = node=>'\n'.repeat(node.getText(source).split('\n').length - 1);
    /** As many line breaks after `now` as `was` had more. @param {string} was @param {string} now */
    const keepLines = (was, now)=>now + '\n'.repeat(
        Math.max(0, was.split('\n').length - now.split('\n').length));

    /** @param {ts.FunctionLikeDeclaration} fn @returns {string | null} */
    const functionOf = fn=>{
        const lists = fn.parameters.filter(one=>ts.isArrayBindingPattern(one.name));
        if (lists.length === 0 || !fn.body || generates(fn)
            // A later parameter's own value that reads the names of one before it.
            || fn.parameters.some((one, at)=>one.initializer && at > fn.parameters.indexOf(lists[0])
                && !ts.isLiteralExpression(one.initializer)
                && !CONSTANTS.has(one.initializer.kind)))
        {
            return null;
        }
        const whole = handlers.has(nameOf(fn, source));
        /** @type {string[]} */
        const names = [];
        let head = '';
        let at = fn.getStart(source);
        for (const one of fn.parameters)
        {
            const pattern = one.name;
            if (ts.isArrayBindingPattern(pattern))
            {
                const list = fresh('l');
                head += code.slice(at, pattern.getStart(source)) + list + breaks(pattern);
                // The bridge hands a handler its own array, and a list with no name needs none.
                const from = whole && one === fn.parameters[0] ? list : fresh('l');
                const taken = takenApart(pattern, from);
                names.push(...from !== list && taken.length > 0
                    ? [`${from} = ${helped('$list', list)}`] : [], ...taken);
                at = pattern.end;
            }
        }
        const parameters = fn.parameters.filter(one=>one.initializer || !lists.includes(one));
        // What stands between the patterns and the body: other parameters' own values.
        for (const one of parameters.filter(each=>each.initializer
            && each.initializer.getStart(source) >= at))
        {
            const { initializer } = /** @type {{ initializer: ts.Expression }} */ (one);
            head += code.slice(at, initializer.getStart(source)) + anew(initializer);
            at = initializer.end;
        }
        const { body } = fn;
        const start = body.getStart(source);
        head += code.slice(at, start);
        const declared = names.length > 0 ? ` let ${names.join(', ')};` : '';
        return ts.isBlock(body) ? `${head}{${declared}${text(body).slice(1)}`
            : `${head}{${declared} return (${anew(body)}); }`;
    };

    /**
     * `const [a, b] = list`, and of a pair written out no list at all.
     *
     * @param {ts.VariableDeclaration} node @returns {string | null}
     */
    const declarationOf = node=>{
        const { name, initializer } = node;
        if (!ts.isArrayBindingPattern(name) || !initializer)
        {
            return null;
        }
        /** @type {ts.Expression} */
        let from = initializer;
        while (ts.isParenthesizedExpression(from))
        {
            from = from.expression;
        }
        const was = node.getText(source);
        if (ts.isArrayLiteralExpression(from) && from.elements.length > 0
            && !from.elements.some(one=>ts.isSpreadElement(one)
                || ts.isOmittedExpression(one)) && from.elements.length >= name.elements.length
            && name.elements.every(one=>!ts.isOmittedExpression(one) && !one.dotDotDotToken
                && !one.initializer && ts.isIdentifier(one.name)))
        {
            return keepLines(was, from.elements.map((value, index)=>{
                const one = /** @type {ts.BindingElement | undefined} */ (name.elements[index]);
                return `${one ? one.name.getText(source) : fresh('l')} = ${anew(value)}`;
            }).join(', '));
        }
        const list = fresh('l');
        return keepLines(was, [`${list} = ${helped('$list', anew(initializer))}`,
            ...takenApart(name, list)].join(', '));
    };

    /**
     * `[a, b] = [b, a];` as a statement: every value first, then each to its place, whose own
     * object and key are read as it is come to.
     *
     * @param {ts.ExpressionStatement} node @returns {string | null}
     */
    const assignmentOf = node=>{
        const { expression } = node;
        if (!ts.isBinaryExpression(expression)
            || expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken
            || !ts.isArrayLiteralExpression(expression.left)
            || !expression.left.elements.every(one=>ts.isIdentifier(one)
                || ts.isPropertyAccessExpression(one) || ts.isElementAccessExpression(one)
                || ts.isOmittedExpression(one)))
        {
            return null;
        }
        const { left: { elements: places }, right } = expression;
        const items = ts.isArrayLiteralExpression(right) && right.elements.length > 0
            && right.elements.length >= places.length
            && !right.elements.some(one=>ts.isSpreadElement(one) || ts.isOmittedExpression(one))
            ? right.elements : null;
        const list = fresh('l');
        const held = items?.map(()=>fresh('l')) ?? places.map((_, index)=>`${list}[${index}]`);
        const values = items ? items.map((one, index)=>`${held[index]} = ${anew(one)}`).join(', ')
            : `${list} = ${helped('$list', anew(right))}`;
        return keepLines(node.getText(source), `{ const ${values}; ${places.map((one, index)=>(
            ts.isOmittedExpression(one) ? '' : `${anew(one)} = ${held[index]}; `)).join('')}}`);
    };

    /** @param {ts.ForOfStatement} node @returns {string | null} */
    const loopOf = node=>{
        const { initializer, statement } = node;
        if (node.awaitModifier || !ts.isVariableDeclarationList(initializer))
        {
            return null;
        }
        const kind = (initializer.flags & ts.NodeFlags.Const) !== 0 ? 'const' : 'let';
        const { name } = initializer.declarations[0];
        const was = code.slice(node.getStart(source), statement.getStart(source));
        /** The loop, its name given what `value` says first of all. */
        const looped = (/** @type {string} */ head, /** @type {string} */ value, known = false)=>{
            const one = fresh('l');
            const bound = ts.isArrayBindingPattern(name)
                ? [`${one} = ${known ? value : helped('$list', value)}`,
                    ...takenApart(name, one)].join(', ')
                : `${anew(name)} = ${value}`;
            return `${keepLines(was, head)}{ ${kind} ${bound};${ts.isBlock(statement)
                ? text(statement).slice(1) : `${anew(statement)} }`}`;
        };
        const walk = walkOf(node.expression) ?? (walked.includes(node.expression.getText(source))
            ? 'values' : null);
        if (walk !== null)
        {
            if (!ts.isArrayBindingPattern(name))
            {
                return null;
            }
            const item = fresh('l');
            return looped(`for (const ${item} of ${anew(node.expression)})`, item,
                walk === 'entries');
        }
        const [list, at] = [fresh('l'), fresh('i')];
        // In its parentheses: `in` is not read as an operator in a loop's head.
        const given = `let ${list} = (${anew(node.expression)})`;
        if (isArray(node.expression))
        {
            return looped(`for (${given}, ${at} = 0; ${at} < ${list}.length; ${at}++)`,
                `${list}[${at}]`);
        }
        const [steps, step] = [fresh('s'), fresh('r')];
        // A script on its own has what it calls at its end, a constant too late for its first loop.
        const iterator = helpers === inFull ? 'Symbol.iterator' : '$iterator';
        used.add('$isList').add(iterator);
        return looped(`for (${given}, ${steps} = $isList(${list}) ? 0 : ${list}[${iterator}](), ${
            at} = 0, ${step}; ${steps} ? !(${step} = ${steps}.next()).done : ${at} < ${
            list}.length; ${at}++)`, `${steps} ? ${step}.value : ${list}[${at}]`);
    };

    /** A node written anew, or null where it stays as `text` has it. @param {ts.Node} node */
    const written = node=>{
        const own = ts.isFunctionLike(node)
            ? functionOf(/** @type {ts.FunctionLikeDeclaration} */ (node))
            : ts.isVariableDeclaration(node) ? declarationOf(node)
                : ts.isForOfStatement(node) ? loopOf(node)
                    : ts.isExpressionStatement(node) ? assignmentOf(node) : null;
        return own ?? (ts.forEachChild(node, ()=>true) ? text(node) : null);
    };

    const before = code.slice(0, source.getStart(source));
    const out = text(source);
    return out === code.slice(source.getStart(source), source.end) ? code
        : `${before}${out}${code.slice(source.end)}${
            used.size > 0 ? helpers([...used]) : ''}`;
}

/** The module a bundle has them from, once. */
const SHARED = JSON.stringify(fileURLToPath(new URL('../src/system/lists.js', import.meta.url)));

/**
 * What reads every list of a bundle by number.
 *
 * @returns {import('esbuild').Plugin}
 */
export const listsOfBundle = ()=>({ name: 'lists-by-number', setup(build){
    build.onLoad({ filter: /\.js$/, namespace: 'file' }, async({ path })=>{
        const code = await readFile(path, 'utf8');
        const contents = listsByNumber(code, path,
            names=>`import { ${names.join(', ')} } from ${SHARED};`);
        return contents === code ? undefined : { contents };
    });
} });
