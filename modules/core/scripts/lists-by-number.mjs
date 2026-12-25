/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Lists taken apart by their numbers. `([handle, , bytes])=>` and `const [low, high] = pair` go
 * by an iterator and an answer a word, and V8 makes them all until it has compiled the function,
 * which over a program's load is most of them: ReadFile 56 bytes a call, 87 000 calls. The
 * sources keep the form that reads well; a bundle has `const low = list[0]` in its place.
 *
 * What is no array - a Set, a Map's walk - is made one first. A handler's list is always one
 * (`argumentArray`), so nothing is asked of it.
 */

import { readFile } from 'node:fs/promises';
import ts from 'typescript';

/** What a list is called in the code written anew, numbered through a file. */
const LIST = '$list';

/** @param {ts.Node} node @returns {node is ts.FunctionLikeDeclaration} */
const isFunction = node=>ts.isArrowFunction(node) || ts.isFunctionExpression(node)
    || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node) || ts.isSetAccessorDeclaration(node);

/** Whether a default is the same whenever it is worked out. @param {ts.Expression} value */
const isConstant = value=>ts.isLiteralExpression(value) || value.kind === ts.SyntaxKind.TrueKeyword
    || value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword
    || ts.isArrayLiteralExpression(value) && value.elements.length === 0
    || ts.isObjectLiteralExpression(value) && value.properties.length === 0
    || ts.isIdentifier(value) && value.text === 'undefined';

/** The names `handler:` is given in a file. @param {ts.SourceFile} source */
function namedHandlers(source){
    /** @type {Set<string>} */
    const names = new Set();
    /** @param {ts.Node} node */
    const visit = node=>{
        if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'handler'
            && ts.isIdentifier(node.initializer))
        {
            names.add(node.initializer.text);
        }
        else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'handler')
        {
            names.add('handler');
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return names;
}

/**
 * Whether a function is a handler: a table's `handler`, or a constant or a function of a name
 * some `handler` in the file is given.
 *
 * @param {ts.FunctionLikeDeclaration} node @param {Set<string>} named
 */
function isHandler(node, named){
    const owner = ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) ? node
        : node.parent;
    if (ts.isMethodDeclaration(owner) || ts.isPropertyAssignment(owner))
    {
        return owner.name.getText() === 'handler';
    }
    return (ts.isFunctionDeclaration(owner) || ts.isVariableDeclaration(owner))
        && owner.name !== undefined && named.has(owner.name.getText());
}

/**
 * `code` with its lists taken apart by number; the lines stay where they were.
 *
 * @param {string} code @param {string} [name]  the file's
 */
export function listsByNumber(code, name = 'a.js'){
    if (!/\[[^[\]]*\]\s*(?:=|,|\)|of\b)/.test(code))
    {
        return code;
    }
    const source = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
    const handlers = namedHandlers(source);
    let lists = 0;

    /**
     * What a pattern declares, as `name = value` each: its list's name, read by number.
     *
     * @param {ts.ArrayBindingPattern} pattern @param {string} list
     * @returns {string[]}
     */
    const declared = (pattern, list)=>pattern.elements.flatMap((one, index)=>{
        if (ts.isOmittedExpression(one))
        {
            return [];
        }
        const read = `${list}[${index}]`;
        // A hole is undefined in what is left, as an iterator answers it.
        const value = one.dotDotDotToken ? `[...${list}.slice(${index})]`
            : one.initializer ? `${read} === undefined ? ${written(one.initializer)} : ${read}`
                : read;
        return ts.isArrayBindingPattern(one.name) ? takenApart(one.name, value, false)
            : [`${written(one.name)} = ${value}`];
    });

    /**
     * The declarations a pattern is, of the list `value` answers.
     *
     * @param {ts.ArrayBindingPattern} pattern @param {string} value @param {boolean} known
     */
    const takenApart = (pattern, value, known)=>{
        const list = `${LIST}${++lists}`;
        if (known)
        {
            return [`${list} = ${value}`, ...declared(pattern, list)];
        }
        const given = `${LIST}${++lists}`;
        return [`${given} = ${value}`, `${list} = ${asArray(given)}`, ...declared(pattern, list)];
    };
    /** @param {string} given */
    const asArray = given=>`Array.isArray(${given}) ? ${given} : [...${given}]`;

    /**
     * The items of a list written out, each for one name of the pattern beside it: null where
     * they do not stand so.
     *
     * @param {ts.Expression} value @param {number} count
     */
    const itemsOf = (value, count)=>(ts.isArrayLiteralExpression(value)
        && count > 0 && value.elements.length === count && !value.elements.some(item=>
        ts.isSpreadElement(item) || ts.isOmittedExpression(item)) ? value.elements : null);

    /** @param {ts.VariableDeclaration} node */
    const declaration = node=>{
        const pattern = /** @type {ts.ArrayBindingPattern} */ (node.name);
        const value = /** @type {ts.Expression} */ (node.initializer);
        const items = pattern.elements.every(one=>ts.isBindingElement(one) && !one.initializer
            && !one.dotDotDotToken && ts.isIdentifier(one.name))
            ? itemsOf(value, pattern.elements.length) : null;
        const names = items ? pattern.elements.map((one, index)=>
            `${written(/** @type {ts.BindingElement} */ (one).name)} = ${written(items[index])}`)
            : takenApart(pattern, written(value), false);
        return names.join(', ');
    };

    /** `[a, b] = [b, a];` as a statement. @param {ts.BinaryExpression} node @returns {string | null} */
    const assignment = node=>{
        const targets = /** @type {ts.ArrayLiteralExpression} */ (node.left).elements;
        if (targets.some(one=>!(ts.isIdentifier(one) || ts.isPropertyAccessExpression(one)
            || ts.isElementAccessExpression(one) || ts.isOmittedExpression(one))))
        {
            return null;
        }
        const items = itemsOf(node.right, targets.length);
        /** @type {string[]} */
        const values = [];
        /** @type {string[]} */
        const reads = [];
        if (items)
        {
            for (const item of items)
            {
                const kept = `${LIST}${++lists}`;
                values.push(`${kept} = ${written(item)}`);
                reads.push(kept);
            }
        }
        else
        {
            const [given, list] = [`${LIST}${++lists}`, `${LIST}${++lists}`];
            values.push(`${given} = ${written(node.right)}`, `${list} = ${asArray(given)}`);
            reads.push(...targets.map((_, index)=>`${list}[${index}]`));
        }
        return `{ const ${values.join(', ')}; ${targets.map((one, index)=>(
            ts.isOmittedExpression(one) ? '' : `${written(one)} = ${reads[index]}; `)).join('')}}`;
    };

    /**
     * A statement or an expression with `names` declared ahead of it.
     *
     * @param {ts.Node} body @param {string} names
     */
    const after = (body, names)=>{
        const text = written(body);
        return ts.isBlock(body) ? `{ ${names}${text.slice(1)}`
            : ts.isStatement(body) ? `{ ${names}${text} }` : `{ ${names}return (${text}); }`;
    };

    /**
     * A function's lists among its parameters; null for one that has none, for a generator,
     * whose body begins once its caller has moved on, and where a default after the list is
     * worked out, which may be of it.
     *
     * @param {ts.FunctionLikeDeclaration} node
     */
    const parameters = node=>{
        const { parameters: all } = node;
        const taken = all.filter(one=>ts.isArrayBindingPattern(one.name));
        if (taken.length === 0 || !node.body || node.asteriskToken
            || all.slice(all.indexOf(taken[0]) + 1).some(({ initializer })=>
                initializer && !isConstant(initializer)))
        {
            return null;
        }
        /** @type {Map<ts.Node, string>} */
        const instead = new Map();
        const names = taken.map((one, index)=>{
            const pattern = /** @type {ts.ArrayBindingPattern} */ (one.name);
            const list = `${LIST}${++lists}`;
            instead.set(pattern, list);
            const known = index === 0 && one === node.parameters[0] && isHandler(node, handlers);
            const whole = declared(pattern, list);
            const asked = `if (!Array.isArray(${list})) ${list} = [...${list}]; `;
            return whole.length === 0 ? '' : `${known ? '' : asked}let ${whole.join(', ')}; `;
        }).join('');
        instead.set(node.body, after(node.body, names));
        return pieces(node, instead);
    };

    /**
     * A node as it is written, with other text for some of what it is made of. No line is lost.
     *
     * @param {ts.Node} node @param {Map<ts.Node, string>} [instead]
     * @returns {string}
     */
    const pieces = (node, instead)=>{
        let text = '';
        let at = node.getStart(source);
        /** @param {ts.Node} child @returns {void} */
        const visit = child=>{
            const from = child.getStart(source);
            const own = instead?.get(child);
            if (own === undefined && instead && [...instead.keys()].some(one=>
                one !== child && one.pos >= child.pos && one.end <= child.end))
            {
                ts.forEachChild(child, visit);
                return;
            }
            text += code.slice(at, from) + (own === undefined ? written(child)
                : onItsLines(own, code.slice(from, child.end)));
            at = child.end;
        };
        ts.forEachChild(node, visit);
        return text + code.slice(at, node.end);
    };

    /** @param {string} text */
    const linesIn = text=>text.split('\n').length - 1;
    /** `text` with the lines `was` had and it has not. @param {string} text @param {string} was */
    const onItsLines = (text, was)=>text + '\n'.repeat(Math.max(0, linesIn(was) - linesIn(text)));

    /** @param {ts.Node} node @returns {string} */
    const written = node=>{
        const was = code.slice(node.getStart(source), node.end);
        if (!was.includes('['))
        {
            return was;
        }
        let text = null;
        if (isFunction(node))
        {
            text = parameters(node);
        }
        else if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name)
            && node.initializer)
        {
            text = declaration(node);
        }
        else if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)
            && ts.isArrayBindingPattern(node.initializer.declarations[0].name))
        {
            const pattern = node.initializer.declarations[0].name;
            const kind = node.initializer.getText(source).startsWith('let') ? 'let' : 'const';
            const list = `${LIST}${++lists}`;
            const names = takenApart(pattern, list, false);
            text = pieces(node, new Map(/** @type {[ts.Node, string][]} */ ([[pattern, list],
                [node.statement, after(node.statement, `${kind} ${names.join(', ')}; `)]])));
        }
        else if (ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression)
            && node.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
            && ts.isArrayLiteralExpression(node.expression.left))
        {
            text = assignment(node.expression);
        }
        return text === null ? pieces(node) : onItsLines(text, was);
    };
    const start = source.getStart(source);
    return code.slice(0, start) + written(source) + code.slice(source.end);
}

/**
 * What writes every list of a bundle anew.
 *
 * @returns {import('esbuild').Plugin}
 */
export const listsOfBundle = ()=>({ name: 'lists-by-number', setup(build){
    build.onLoad({ filter: /\.js$/, namespace: 'file' }, async({ path })=>{
        const code = await readFile(path, 'utf8');
        const contents = listsByNumber(code, path);
        return contents === code ? undefined : { contents };
    });
} });
