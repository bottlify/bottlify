/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where JavaScriptCore, Safari's engine, makes objects in a source, and the source with a counter
 * at every function, block and expression that makes one: how often a place ran is how many it
 * made (`tools/run/jsc-objects.mjs`). The rules are Bun's own counts of small functions: a function
 * whose closure catches a variable is given a scope at each call, reached or not, and one more
 * where it catches parameters and body constants both; a loop's caught variable is one a turn.
 */

import { analyze } from 'eslint-scope';
import * as espree from 'espree';

/** What an array's method answers a new list by; a string has some of them too (`list`). */
const LISTS = new Set(['map', 'filter', 'slice', 'concat', 'splice', 'flatMap', 'from']);
const NAMED = new Set(['Property', 'MethodDefinition', 'PropertyDefinition']);
/** Where a function takes no name from what it is given to, so brackets change nothing of it. */
const UNNAMED = new Set(['CallExpression', 'NewExpression', 'ConditionalExpression',
    'LogicalExpression', 'ReturnStatement', 'ArrayExpression']);
const NO_SCOPE = new Set(['module', 'global', 'class']);

/**
 * A place that makes an object of `kind` each time counter `counter` moves. A method a string has
 * too is counted by what it answered: the counters have a `list(number, answer)` that hands the
 * answer back and counts it where it is one (`countLists`). A call in an optional
 * chain is counted as its block is, as if always reached: brackets there would end the chain.
 *
 * @typedef {{ kind: string, line: number, name: string, counter: number }} Place
 */

/** @param {any} node @param {any} parent @returns {string} */
const nameOf = (node, parent)=>node.id?.name
    ?? (parent?.type === 'VariableDeclarator' ? parent.id.name
        : NAMED.has(parent?.type) ? parent.key.name ?? parent.key.value
            : parent?.type === 'AssignmentExpression'
                ? parent.left.property?.name ?? parent.left.name : null) ?? '(anonymous)';

/** The function a scope is in, itself one. @param {any} scope */
const functionOf = scope=>{
    let at = scope;
    while (at && at.type !== 'function')
    {
        at = at.upper;
    }
    return at;
};

/** The kind of a place that goes over a list by an iterator: an array taken apart, `for...of`.
 * WebKitGTK 2.52 makes one where the optimiser has not compiled the function yet, and none once
 * it has; Bun 1.4.5 none in either, so its count bears none of them out. */
export const ITERATOR = 'iterator before the optimiser';
/** @param {any} node @param {any} parent */
const walks = (node, parent)=>node.type === 'ForOfStatement' || (node.type === 'ArrayPattern'
    && !(parent.type === 'AssignmentExpression' && parent.right.type === 'ArrayExpression'));
const ARITHMETIC = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>']);
/** Whether an expression says itself that it is a bigint. @param {any} node @returns {boolean} */
const isBig = node=>node.type === 'Literal' ? typeof node.bigint === 'string'
    : node.type === 'CallExpression' ? node.callee.name === 'BigInt'
        || (node.callee.object?.name === 'BigInt' && /^as(?:Ui|I)ntN$/.test(node.callee.property.name))
        : node.type === 'BinaryExpression' && ARITHMETIC.has(node.operator)
            && (isBig(node.left) || isBig(node.right));

/** The object an expression makes, by JavaScriptCore's name, or null. @param {any} node @param {any} parent */
function madeBy(node, parent){
    switch (node.type)
    {
        case 'ArrayExpression':
            return 'Array';
        case 'RestElement':
            return parent.type === 'ObjectPattern' ? null : 'Array';
        case 'ObjectExpression':
            return 'Object';
        case 'TemplateLiteral':
            return node.expressions.length > 0 ? 'string' : null;
        case 'Literal':
            return node.regex ? 'RegExp' : null;
        case 'BinaryExpression':
            // By its text alone: of two names, whether they are bigints is not known.
            return ARITHMETIC.has(node.operator) && [node.left, node.right].some(isBig)
                ? 'BigInt' : null;
        case 'NewExpression':
            return node.callee.name ?? null;
        case 'CallExpression': {
            const name = node.callee.property?.name;
            if (isBig(node))
            {
                return 'BigInt';
            }
            return name === 'subarray' ? 'Uint8Array' : LISTS.has(name) ? 'Array' : null;
        }
        default:
            return null;
    }
}

/** Gives counters their `list`. @template {Float64Array} T @param {T} counters */
export const countLists = counters=>Object.assign(counters, {
    /** @template A @param {number} number @param {A} answer @returns {A} */
    list(number, answer){
        counters[number] += Array.isArray(answer) ? 1 : 0;
        return answer;
    } });

/**
 * @param {string} text  a module's source
 * @param {{ counters: string, next: () => number }} count  the name its counters go by there, and
 *     the next one's number
 * @returns {{ code: string, places: Place[] }}
 */
export function countedPlaces(text, { counters, next }){
    const options = /** @type {const} */ ({ ecmaVersion: 'latest', sourceType: 'module' });
    /** Its nodes are read by their fields, whatever their type. @type {any} */
    const tree = espree.parse(text, { ...options, range: true, loc: true });
    /** @type {Place[]} */
    const places = [];
    /** What is put in, and where. @type {[number, string][]} */
    const put = [];
    /** Each function's and block's counter. @type {Map<any, number>} */
    const counted = new Map();
    /** @type {Map<any, string>} */
    const names = new Map();
    /** The counter of a loop's body, given before it is come to. @param {any} loop */
    const turnOf = ({ body })=>{
        if (!counted.has(body))
        {
            counted.set(body, next());
            put.push([body.range[0] + 1, `${counters}[${counted.get(body)}]++;`]);
        }
        return /** @type {number} */ (counted.get(body));
    };
    /** A counter that moves as the expression is reached. @param {any} node */
    const around = node=>{
        const own = next();
        put.push([node.range[0], `(${counters}[${own}]++,`], [node.range[1], ')']);
        return own;
    };
    /** @param {any} node @param {any} parent @param {string} within @param {number} counter
     * @param {boolean} chained */
    const visit = (node, parent, within, counter, chained)=>{
        const { line } = node.loc.start;
        const made = madeBy(node, parent);
        const isFunction = /Function/.test(node.type);
        chained = (chained && !isFunction) || node.type === 'ChainExpression';
        if (counter >= 0 && ((made !== null && node.type !== 'RestElement'
            && parent.type !== 'TaggedTemplateExpression'
            && !(chained && node.type === 'CallExpression'))
            || (isFunction && UNNAMED.has(parent.type) && parent.callee !== node)))
        {
            counter = around(node);
        }
        else if (counter >= 0 && parent.type === 'BlockStatement'
            && /^(?:VariableDeclaration|ForOfStatement|ExpressionStatement)$/.test(node.type))
        {
            counter = next();
            put.push([node.range[0], `${counters}[${counter}]++;`]);
        }
        if (made !== null && counter >= 0)
        {
            let own = counter;
            if (made === 'Array' && node.type === 'CallExpression' && !chained)
            {
                own = next();
                put.push([node.range[0], `${counters}.list(${own},`], [node.range[1], ')']);
            }
            places.push({ kind: made, line, name: within, counter: own });
        }
        if (isFunction || (node.type === 'BlockStatement' && !counted.has(node)))
        {
            const own = next();
            counted.set(node, own);
            if (isFunction)
            {
                const name = nameOf(node, parent);
                names.set(node, name);
                if (counter >= 0)
                {
                    places.push({ kind: 'Function', line, name: `${name} in ${within}`, counter });
                }
                within = name;
                counted.set(node.body, own);
            }
            const body = isFunction ? node.body : node;
            if (body.type === 'BlockStatement')
            {
                put.push([body.range[0] + 1, `${counters}[${own}]++;`]);
            }
            else
            {
                put.push([body.range[0], `(${counters}[${own}]++,`], [body.range[1], ')']);
            }
            counter = own;
        }
        if (counter >= 0 && walks(node, parent))
        {
            places.push({ kind: ITERATOR, line, name: within, counter });
        }
        for (const key of Object.keys(node))
        {
            // What a loop takes each one apart into runs at each turn, as its body does.
            const turns = node.type === 'ForOfStatement' && key !== 'right'
                && node.body.type === 'BlockStatement' && counter >= 0 ? turnOf(node) : counter;
            for (const child of [node[key]].flat())
            {
                if (typeof child?.type === 'string' && child.loc)
                {
                    visit(child, node, within, turns, chained);
                }
            }
        }
    };
    visit(tree, null, 'the module', -1, false);
    for (const scope of analyze(tree, { ecmaVersion: 2024, sourceType: 'module' }).scopes)
    {
        const block = /** @type {any} */ (scope.block);
        const own = functionOf(scope);
        const counter = counted.get(scope.type === 'for' ? block.body : block);
        const caught = NO_SCOPE.has(scope.type) || counter === undefined ? []
            : scope.variables.filter((/** @type {any} */ one)=>one.defs.length > 0
                && one.references.some((/** @type {any} */ by)=>functionOf(by.from) !== own));
        const name = `${names.get(own?.block) ?? ''}${scope.type === 'function' ? '' : ' block'}`;
        const early = (/** @type {any} */ one)=>one.defs.every((/** @type {any} */ of)=>
            of.type === 'Parameter' || of.type === 'FunctionName' && scope.type === 'function'
            || of.type === 'Variable' && of.parent?.kind === 'var');
        for (const list of [caught.filter(early),
            caught.filter((/** @type {any} */ one)=>!early(one))])
        {
            if (list.length > 0)
            {
                places.push({ kind: 'JSLexicalEnvironment', line: block.loc.start.line,
                    name: `${name} {${list.map((/** @type {any} */ one)=>one.name).join(', ')}}`,
                    counter: /** @type {number} */ (counter) });
            }
        }
    }
    // Where two meet, an expression's end comes before what begins there.
    put.sort((a, b)=>a[0] - b[0] || Number(b[1] === ')') - Number(a[1] === ')'));
    let [code, last] = ['', 0];
    for (const [at, what] of put)
    {
        code += text.slice(last, at) + what;
        last = at;
    }
    return { code: code + text.slice(last), places };
}
