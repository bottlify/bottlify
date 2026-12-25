/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A handler's arguments read by their numbers. `handler: ([handle, , bytes])=>` takes the list
 * apart by an iterator and an answer a word, and V8 makes them all until it has compiled the
 * handler, which over a program's load is most of them: ReadFile 56 bytes a call, 87 000 calls.
 * The sources keep the form that reads well; a bundle has `const handle = list[0]` in its place.
 *
 * The bridge hands every handler a real array (`argumentArray`), of which both say the same. A
 * form this does not know is refused, never left as it was.
 */

import { readFile } from 'node:fs/promises';
import ts from 'typescript';

/** What the list is called in a handler written anew. */
const LIST = '$arguments';

/**
 * @param {ts.ParameterDeclaration} parameter @param {ts.SourceFile} source
 * @returns {string}  the names of the pattern, each declared by its number
 */
function namesOf(parameter, source){
    const pattern = /** @type {ts.ArrayBindingPattern} */ (parameter.name);
    const refuse = (/** @type {ts.Node} */ at, /** @type {string} */ what)=>{
        const { line } = source.getLineAndCharacterOfPosition(at.getStart(source));
        throw new Error(`${source.fileName}:${line + 1}: a handler's arguments with ${what}`);
    };
    return pattern.elements.map((one, index)=>{
        if (ts.isOmittedExpression(one))
        {
            return '';
        }
        if (!ts.isIdentifier(one.name))
        {
            refuse(one, 'a pattern in the pattern');
        }
        const name = one.name.getText(source);
        if (one.dotDotDotToken)
        {
            return `let ${name} = ${LIST}.slice(${index}); `;
        }
        const read = `${LIST}[${index}]`;
        return one.initializer ? `let ${name} = ${read} === undefined ? ${
            one.initializer.getText(source)} : ${read}; ` : `let ${name} = ${read}; `;
    }).join('');
}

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
 * The function that is a handler where one is made: a table's `handler`, or a constant or a
 * function of a name some `handler` in the file is given.
 *
 * @param {ts.Node} node @param {Set<string>} named @param {ts.SourceFile} source
 * @returns {ts.FunctionLikeDeclaration | null}
 */
function handlerAt(node, named, source){
    if (ts.isMethodDeclaration(node))
    {
        return node.name.getText(source) === 'handler' ? node : null;
    }
    if (ts.isFunctionDeclaration(node))
    {
        return node.name && named.has(node.name.text) ? node : null;
    }
    if (!ts.isPropertyAssignment(node) && !ts.isVariableDeclaration(node))
    {
        return null;
    }
    const name = node.name.getText(source);
    const made = (ts.isPropertyAssignment(node) ? name === 'handler' : named.has(name))
        ? node.initializer : null;
    return made && (ts.isArrowFunction(made) || ts.isFunctionExpression(made)) ? made : null;
}

/**
 * `code` with every `handler:` that takes its list apart in its parameters reading it by number;
 * the lines stay where they were.
 *
 * @param {string} code @param {string} [name]  the file's, for a refusal
 */
export function handlersByNumber(code, name = 'a.js'){
    if (!/\bhandler\b/.test(code))
    {
        return code;
    }
    const source = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
    /** @type {{ from: number, to: number, text: string }[]} */
    const edits = [];
    // A handler written apart and named in its table: `const begin = ([period])=>`.
    const named = namedHandlers(source);
    /** @param {ts.Node} node */
    const visit = node=>{
        const own = handlerAt(node, named, source);
        const list = own?.parameters[0];
        if (own?.body && list && ts.isArrayBindingPattern(list.name))
        {
            const names = namesOf(list, source);
            // A list of its own for a call with none stays the parameter's.
            edits.push({ from: list.name.getStart(source), to: list.name.end, text: LIST });
            const { body } = own;
            if (ts.isBlock(body))
            {
                const at = body.getStart(source) + 1;
                edits.push({ from: at, to: at, text: ` ${names}` });
            }
            else
            {
                const at = body.getStart(source);
                edits.push({ from: at, to: at, text: `{ ${names}return (` },
                    { from: body.end, to: body.end, text: '); }' });
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    // From the end, so that no edit moves the place of one before it.
    edits.sort((a, b)=>b.from - a.from || b.to - a.to);
    return edits.reduce((text, { from, to, text: put })=>
        text.slice(0, from) + put + text.slice(to), code);
}

/**
 * What writes every handler of a bundle anew.
 *
 * @returns {import('esbuild').Plugin}
 */
export const handlersOfBundle = ()=>({ name: 'handler-arguments', setup(build){
    build.onLoad({ filter: /\.js$/, namespace: 'file' }, async({ path })=>{
        const code = await readFile(path, 'utf8');
        const contents = handlersByNumber(code, path);
        return contents === code ? undefined : { contents };
    });
} });
