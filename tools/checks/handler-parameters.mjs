/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A handler's parameters in the source, and what its body does to each: read from the syntax
 * alone, for the check that counts the patches of width (check-signatures.mjs) and for the
 * rewrite that takes them out. And the traps that hand on to a handler without its declaration.
 *
 * A handler is the function a spec holds under `handler`, `invoke` or `long`, or one handed to a
 * call after the signature it answers (`cdecl('int f(void *out)', ([out])=>...)`); its parameters
 * are the names its list of dwords is taken apart into (`([hwnd, message])=>`), or the places
 * read of a list it keeps whole (`args[1]`). A constant made of one is it under another name
 * (`const at = out`, `const [out] = args`). A name declared again inside is another value.
 */

import ts from 'typescript';
import { parametersOf, partsOf } from '../../modules/core/src/system/signature.js';

/** The keys a spec holds its host function under; `invoke` is given its object first. */
const HANDLERS = new Map([['handler', 0], ['long', 0], ['invoke', 1]]);

/** The ways a body makes a dword or an address of a parameter once more. */
const CALLS = new Set(['wholeAddress', 'lowDword', 'pointerArg', 'forwarded']);

/**
 * @typedef {'wholeAddress' | 'lowDword' | 'pointerArg' | 'forwarded' | '>>> 0' | '| 0' | '=== -1'
 *     } Patch
 * @typedef {{ patch: Patch, place: number, node: ts.Node, value: ts.Node }} Site
 *     `place`: the parameter's dword; `node`: the whole patch; `value`: the parameter in it
 * @typedef {{ key: string, fn: ts.FunctionLikeDeclaration, spec: ts.Expression,
 *     sites: Site[] }} Handler  `spec`: the object that holds it, or the signature it follows
 */

/** The kinds the bridge hands unsigned, and those it hands by their sign. */
const UNSIGNED = new Set(['ptr', 'u32', 'handle', 'u16', 'u8']);
const SIGNED = new Set(['i32', 'i16', 'i8']);
/** A size that is a count of bytes, never `(SIZE_T)-1` or a pointer-sized integer. */
const COUNT = /^(?:const )?(?:size_t|SIZE_T)\b/;

/** The text of a literal, or a sum of them. @param {ts.Node | undefined} node @returns {string | undefined} */
const textOf = node=>{
    if (node && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    {
        const [left, right] = [textOf(node.left), textOf(node.right)];
        return left === undefined || right === undefined ? undefined : left + right;
    }
    return node && ts.isStringLiteralLike(node) ? node.text
        : node && ts.isTemplateExpression(node)
            // A result a template puts in stands for a type and its space.
            ? (node.head.text || 'X ')
                + node.templateSpans.map(span=>`X${span.literal.text}`).join('')
            : undefined;
};

/**
 * The prototype a text states, its result put in where a helper adds it; undefined of any other.
 *
 * @param {ts.Node | undefined} node
 */
const prototypeIn = node=>{
    const text = textOf(node)?.trim();
    return text && /^[\w\s*]*\w\s*\(.*\)$/s.test(text)
        ? /^\w+\s*\(/.test(text) ? `X ${text}` : text : undefined;
};

/**
 * A spec's declared parameters by the dword each starts at; undefined where its signature is
 * not written in it.
 *
 * @param {ts.Expression} spec  the object that holds the signature, or its own text
 * @returns {Map<number, { kind: string | null, written: string }> | undefined}
 */
export function declaredOf(spec){
    const sig = ts.isObjectLiteralExpression(spec) ? spec.properties.find(one=>
        ts.isPropertyAssignment(one) && ts.isIdentifier(one.name) && one.name.text === 'sig')
        : spec;
    const text = prototypeIn(sig && ts.isPropertyAssignment(sig) ? sig.initializer : sig);
    // One whose parameters a template puts in is not written here either.
    if (text === undefined)
    {
        return undefined;
    }
    let word = 0;
    return new Map(parametersOf(partsOf(text).params).map(({ kind, words, written })=>{
        word += words;
        return [word - words, { kind, written }];
    }));
}

/**
 * Whether a patch does over what the parameter's type did at the boundary, or - a comparison
 * of an unsigned one with -1 - can never be so.
 *
 * @param {Patch} patch @param {{ kind: string | null, written: string } | undefined} declared
 */
export function settled(patch, declared){
    const kind = declared?.kind ?? '';
    switch (patch)
    {
        case '| 0': return SIGNED.has(kind);
        case '=== -1': return UNSIGNED.has(kind);
        case 'pointerArg': return kind === 'ptr';
        case 'forwarded': return kind === 'ptr' || kind === 'iptr' || kind === 'size';
        default: return UNSIGNED.has(kind) || (kind === 'uptr' && patch === 'wholeAddress')
            || (kind === 'size' && COUNT.test(declared?.written ?? ''));
    }
}

/** @param {ts.Node} node @returns {ts.Node} what parentheses and casts hold */
export const bare = node=>(ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    ? bare(node.expression) : node);

/** @param {ts.Node} node @param {string} text */
const isNumber = (node, text)=>(text.startsWith('-')
    ? ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken
        && ts.isNumericLiteral(node.operand) && node.operand.text === text.slice(1)
    : ts.isNumericLiteral(node) && node.text === text);

/** Whether a function's own parameters or a block's declarations take `name`. */
const declares = (/** @type {ts.Node} */ node, /** @type {string} */ name)=>{
    let found = false;
    /** @param {ts.BindingName} binding */
    const look = binding=>{
        if (ts.isIdentifier(binding))
        {
            found ||= binding.text === name;
            return;
        }
        binding.elements.forEach(one=>ts.isBindingElement(one) && look(one.name));
    };
    if (ts.isFunctionLike(node))
    {
        node.parameters.forEach(one=>look(one.name));
    }
    if (ts.isBlock(node))
    {
        node.statements.forEach(one=>ts.isVariableStatement(one)
            && one.declarationList.declarations.forEach(each=>look(each.name)));
    }
    return found;
};

/**
 * @param {ts.Node} node
 * @returns {{ patch: Patch, value: ts.Node, place?: number } | undefined}
 */
function patchOf(node){
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && CALLS.has(node.expression.text) && node.arguments.length > 0)
    {
        const patch = /** @type {Patch} */ (node.expression.text);
        const [value, place] = node.arguments;
        return patch === 'pointerArg' || patch === 'forwarded'
            ? { patch, value: bare(value),
                place: place && ts.isNumericLiteral(place) ? Number(place.text) : -1 }
            : { patch, value: bare(value) };
    }
    if (!ts.isBinaryExpression(node))
    {
        return undefined;
    }
    const value = bare(node.left);
    switch (node.operatorToken.kind)
    {
        case ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken:
            return isNumber(node.right, '0') ? { patch: '>>> 0', value } : undefined;
        case ts.SyntaxKind.BarToken:
            return isNumber(node.right, '0') ? { patch: '| 0', value } : undefined;
        case ts.SyntaxKind.EqualsEqualsEqualsToken:
        case ts.SyntaxKind.ExclamationEqualsEqualsToken:
            return isNumber(node.right, '-1') ? { patch: '=== -1', value } : undefined;
        default:
            return undefined;
    }
}

/**
 * The names of a block's parameters, the constants it makes of them as they are among them;
 * `names` itself where it makes none.
 *
 * @param {ts.Node} node @param {Map<string, number>} names @param {string} args  the whole list
 */
function renamedIn(node, names, args){
    let known = names;
    /** @param {[string, number][]} more */
    const add = more=>{
        known = new Map([...known, ...more]);
    };
    for (const statement of ts.isBlock(node) ? node.statements : [])
    {
        if (!ts.isVariableStatement(statement)
            || (statement.declarationList.flags & ts.NodeFlags.Const) === 0)
        {
            continue;
        }
        for (const { name, initializer } of statement.declarationList.declarations)
        {
            const from = initializer && bare(initializer);
            if (ts.isIdentifier(name) && from && ts.isIdentifier(from) && known.has(from.text))
            {
                add([[name.text, /** @type {number} */ (known.get(from.text))]]);
            }
            else if (ts.isIdentifier(name) && from && ts.isElementAccessExpression(from)
                && ts.isIdentifier(from.expression) && from.expression.text === args
                && ts.isNumericLiteral(from.argumentExpression))
            {
                add([[name.text, Number(from.argumentExpression.text)]]);
            }
            else if (ts.isArrayBindingPattern(name) && from && ts.isIdentifier(from)
                && from.text === args)
            {
                add(placesOf(name));
            }
        }
    }
    return known;
}

/**
 * The names a list is taken apart into, each with its place.
 *
 * @param {ts.ArrayBindingPattern} pattern @returns {[string, number][]}
 */
const placesOf = pattern=>pattern.elements.flatMap((one, place)=>
    (ts.isBindingElement(one) && ts.isIdentifier(one.name) && !one.dotDotDotToken
        ? /** @type {[string, number][]} */ ([[one.name.text, place]]) : []));

/**
 * The patches of one handler's body, each on a parameter of it.
 *
 * @param {ts.FunctionLikeDeclaration} fn @param {number} at  where its list of dwords is taken
 * @returns {Site[]}
 */
export function sitesOf(fn, at){
    const list = fn.parameters[at];
    if (!list || !fn.body)
    {
        return [];
    }
    /** @type {Map<string, number>} */
    const names = new Map();
    let whole = '';
    if (ts.isArrayBindingPattern(list.name))
    {
        placesOf(list.name).forEach(([name, place])=>names.set(name, place));
    }
    else if (ts.isIdentifier(list.name))
    {
        whole = list.name.text;
    }
    /** @type {Site[]} */
    const sites = [];
    /** @param {ts.Node} node @param {Map<string, number>} seen @param {string} args */
    const walk = (node, seen, args)=>{
        let inside = seen;
        for (const name of seen.keys())
        {
            if (node !== fn.body && declares(node, name))
            {
                inside = inside === seen ? new Map(seen) : inside;
                inside.delete(name);
            }
        }
        const list_ = args !== '' && node !== fn.body && declares(node, args) ? '' : args;
        inside = renamedIn(node, inside, list_);
        const found = patchOf(node);
        if (found)
        {
            const { patch, value } = found;
            const place = found.place !== undefined
                ? (ts.isIdentifier(value) && value.text === list_ ? found.place : -1)
                : ts.isIdentifier(value) ? inside.get(value.text) ?? -1
                    : ts.isElementAccessExpression(value) && ts.isIdentifier(value.expression)
                        && value.expression.text === list_
                        && ts.isNumericLiteral(value.argumentExpression)
                        ? Number(value.argumentExpression.text) : -1;
            if (place >= 0)
            {
                sites.push({ patch, place, node, value });
            }
        }
        ts.forEachChild(node, child=>walk(child, inside, list_));
    };
    walk(fn.body, names, whole);
    return sites;
}

/**
 * Every handler written in a source, with the patches on its parameters.
 *
 * @param {ts.SourceFile} source @returns {Handler[]}
 */
export function handlersOf(source){
    /** @type {Handler[]} */
    const found = [];
    /** @param {ts.Node} node */
    const walk = node=>{
        if (ts.isObjectLiteralExpression(node))
        {
            for (const property of node.properties)
            {
                const key = property.name && ts.isIdentifier(property.name)
                    ? property.name.text : '';
                const at = HANDLERS.get(key);
                const fn = ts.isPropertyAssignment(property) ? bare(property.initializer)
                    : property;
                if (at !== undefined && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)
                    || ts.isMethodDeclaration(fn)))
                {
                    found.push({ key, fn, spec: node, sites: sitesOf(fn, at) });
                }
            }
        }
        if (ts.isCallExpression(node) && prototypeIn(node.arguments[0]) !== undefined)
        {
            const [spec, ...rest] = node.arguments;
            const fn = rest.map(bare).find(one=>ts.isArrowFunction(one)
                || ts.isFunctionExpression(one));
            if (fn)
            {
                found.push({ key: 'handler', spec, sites: sitesOf(
                    /** @type {ts.FunctionLikeDeclaration} */ (fn), 0),
                fn: /** @type {ts.FunctionLikeDeclaration} */ (fn) });
            }
        }
        ts.forEachChild(node, walk);
    };
    walk(source);
    return found;
}

/** @param {string} path @param {string} text */
export const sourceOf = (path, text)=>ts.createSourceFile(path, text, ts.ScriptTarget.Latest,
    true, ts.ScriptKind.JS);

/**
 * The signatures that leave parameters out: `...` stands last, for what a caller adds, or
 * nowhere. One in the middle reads as the end, and what follows it is not declared.
 *
 * @param {ts.SourceFile} source @returns {ts.Node[]}
 */
export function elidedOf(source){
    /** @type {ts.Node[]} */
    const found = [];
    /** @param {ts.Node} node */
    const walk = node=>{
        const said = ts.isPropertyAssignment(node) && node.name.getText(source) === 'sig'
            ? node.initializer : ts.isCallExpression(node) ? node.arguments[0] : undefined;
        if (/\.\.\.\s*,/.test(prototypeIn(said) ?? ''))
        {
            found.push(node);
        }
        ts.forEachChild(node, walk);
    };
    walk(source);
    return found;
}

/** Whether a function under `handler` is another spec's: named as one, or called as one, by
 * the bridge too. @param {ts.Node} node @returns {boolean} */
const handsOn = node=>(ts.isPropertyAccessExpression(node)
    && ['handler', 'callExport'].includes(node.name.text))
    || (ts.forEachChild(node, child=>handsOn(child) || undefined) ?? false);

/**
 * The traps registered for another spec's handler with nothing said of its arguments but their
 * bytes: `register(label, { argBytes: ..., handler: args=>table[name].handler(args) })`. The
 * bridge makes each argument by its declared type, so a DWORD of all ones comes to such a
 * handler as -1 where the export itself hands it unsigned. The spec is handed over whole
 * (`{ ...table[name], handler }`), or its `sig` with it.
 *
 * @param {ts.SourceFile} source @returns {ts.CallExpression[]}
 */
export function bareTrapsOf(source){
    /** @type {ts.CallExpression[]} */
    const found = [];
    /** @param {ts.Node} node */
    const walk = node=>{
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
            && node.expression.name.text === 'register')
        {
            for (const { properties } of node.arguments.filter(ts.isObjectLiteralExpression))
            {
                const named = new Map(properties.map(one=>[one.name?.getText(source), one]));
                const handler = named.get('handler');
                if (handler && handsOn(handler) && !named.has('sig')
                    && !/^argBytes: 0$/.test(named.get('argBytes')?.getText(source) ?? '')
                    // A field or two made by a call are no declaration, but `shapeOf`'s are.
                    && !properties.some(one=>ts.isSpreadAssignment(one)
                        && (!ts.isCallExpression(one.expression)
                            || one.expression.expression.getText(source) === 'shapeOf')))
                {
                    found.push(node);
                }
            }
        }
        ts.forEachChild(node, walk);
    };
    walk(source);
    return found;
}
