/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loops at the top of a module, each put into a function of its own as the bundle is made.
 *
 * V8 compiles a function to machine code when a loop in it runs warm, and keeps the code. A
 * file's whole top is one function: a loop that fills a table of 36 there had a bundle's 2.8 MB
 * file compiled, 1.1 MB of code for what runs once. In a function of its own only the loop is.
 */

import { readFile } from 'node:fs/promises';
import { Parser } from 'acorn';

/** @typedef {{ type: string, start: number, end: number, loc: { start: { line: number } } }} Node */

const LOOP = /^(?:For|ForIn|ForOf|While|DoWhile)Statement$/;
const FUNCTION = /Function|^MethodDefinition$|^PropertyDefinition$|^StaticBlock$/;
/** A line a statement with a loop at a module's top can begin with. */
const MAY_LOOP = /^(?:for|while|do|if|else|switch|try|\{|\w+:)/m;

/** What runs with the file itself, under `node`: not what its functions hold. @param {any} node @returns {Generator<any>} */
function *atOnce(node){
    if (typeof node?.type !== 'string' || FUNCTION.test(node.type))
    {
        return;
    }
    yield node;
    for (const value of Object.values(node))
    {
        for (const each of Array.isArray(value) ? value : [value])
        {
            yield* atOnce(each);
        }
    }
}

/** The statements at a file's top that loop. @param {string} text @returns {Node[]} */
const looping = text=>/** @type {any} */ (Parser.parse(text,
    { ecmaVersion: 'latest', sourceType: 'module', locations: true })).body
    .filter((/** @type {any} */ statement)=>[...atOnce(statement)].some(one=>LOOP.test(one.type)));

/** The same, as text. @param {string} text @returns {string[]} */
export const topLoops = text=>looping(text).map(({ start, end })=>text.slice(start, end));

/**
 * A module's text with each of those statements in a function called at once.
 *
 * @param {string} text @param {string} file  for an error
 * @returns {string}
 */
export function withLoopsApart(text, file){
    let apart = text;
    for (const statement of looping(text).reverse())
    {
        // Seen past the function, or not allowed in it.
        const refused = [...atOnce(statement)].map(one=>(one.type === 'VariableDeclaration'
            && one.kind === 'var' ? 'var' : one.type === 'AwaitExpression' || one.await === true
                ? 'await' : null)).find(Boolean);
        if (refused)
        {
            throw new Error(`${file}:${statement.loc.start.line}: a loop at a module's top has`
                + ` ${refused}, and cannot be put into a function: write one`);
        }
        const { start, end } = statement;
        apart = `${apart.slice(0, start)};(()=>{${apart.slice(start, end)}})();${apart.slice(end)}`;
    }
    return apart;
}

/** The step of a build that does it to every module. @returns {import('esbuild').Plugin} */
export const loopsApart = ()=>({
    name: 'loops-apart',
    setup(build){
        build.onLoad({ filter: /\.js$/ }, async({ path })=>{
            const text = await readFile(path, 'utf8');
            const contents = MAY_LOOP.test(text) ? withLoopsApart(text, path) : text;
            return contents === text ? undefined : { contents, loader: 'js' };
        });
    },
});
