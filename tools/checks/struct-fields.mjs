/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The fields of a program's structure a handler reaches by a number: `guest.u32(info + 4)` where
 * the signature types `info` as a structure. Read from the syntax, for check-struct-tables.mjs,
 * which says of which structures a number is right at both widths.
 *
 * A handler that keeps its arguments in a list, or has no signature, is not read and is counted:
 * what this cannot see it says. Nor does it follow an address into a helper, or a structure read
 * through a view of bytes copied out.
 */

import ts from 'typescript';
import { paramsOf, partsOf, wordsOf } from '../../modules/core/src/system/signature.js';
import { bare, handlersOf, sourceOf } from './handler-parameters.mjs';

/** @typedef {{ type: string, line: number, code: string, last: number }} StructField
 *     `last`: where the last value it reads or writes begins */

/** The port's calls of one value, and of several dwords in a row. */
const ONE = /(?:^|\.)(?:[ui](?:8|16|32|64)|f32|f64|i?ptr|set(?:8|16|32|64|F32|F64|I?[Pp]tr))$/;
const ROW = /(?:^|\.)(?:set32s|setWords)$/;

/** An address as the handler has it, without what makes it whole. @param {ts.Node} node */
const addressOf = node=>{
    const at = bare(node);
    return ts.isCallExpression(at) && ts.isIdentifier(at.expression)
        && at.expression.text === 'wholeAddress' ? bare(at.arguments[0]) : at;
};

/** A spec's `sig`, its pieces joined; null for none written out.
 * @param {ts.ObjectLiteralExpression} spec */
function signatureOf(spec){
    const held = spec.properties.find(one=>ts.isPropertyAssignment(one)
        && one.name.getText() === 'sig');
    /** @param {ts.Expression} node @returns {string | null} */
    const text = node=>{
        if (ts.isStringLiteralLike(node))
        {
            return node.text;
        }
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
        {
            const [left, right] = [text(node.left), text(node.right)];
            return left === null || right === null ? null : left + right;
        }
        return null;
    };
    return held && ts.isPropertyAssignment(held) ? text(held.initializer) : null;
}

/** The structure a pointer's type names, without what the headers put before it: `LPRECT`,
 * `const RECT *` and `PRECT` are RECT where `known` has it. @param {string} type
 * @param {(name: string) => boolean} known */
export function structureOf(type, known){
    const name = /\w+/.exec(type.replace(/\b(?:const|CONST|struct)\b/g, ''))?.[0] ?? '';
    return [/^/, /^P/, /^PC/, /^LP/, /^LPC/].map(before=>name.replace(before, '')).find(known)
        ?? name;
}

/**
 * @param {string} path @param {string} text
 * @returns {{ fields: StructField[], unread: number }}  `unread`: the handlers whose arguments
 *     have no name and type here
 */
export function fieldsByNumber(path, text){
    const source = sourceOf(path, text);
    /** @type {StructField[]} */
    const fields = [];
    let unread = 0;
    for (const { fn, spec } of handlersOf(source))
    {
        const sig = signatureOf(spec);
        const list = fn.parameters.find(one=>ts.isArrayBindingPattern(one.name))?.name;
        if (sig === null || !list || !ts.isArrayBindingPattern(list))
        {
            unread++;
            continue;
        }
        /** Each name's type: the handler's own, then those given one's address.
         * @type {Map<string, string>} */
        const types = new Map();
        /** @type {string[]} */
        const places = [];
        for (const param of paramsOf(partsOf(sig).params))
        {
            const at = places.length;
            places.length += wordsOf(param);
            places[at] = param;
        }
        list.elements.forEach((element, index)=>{
            if (ts.isBindingElement(element) && ts.isIdentifier(element.name) && places[index])
            {
                types.set(element.name.text, places[index]);
            }
        });
        /** @param {ts.Node} node */
        const visit = node=>{
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
            {
                const from = addressOf(node.initializer);
                const type = ts.isIdentifier(from) ? types.get(from.text) : undefined;
                if (type !== undefined)
                {
                    types.set(node.name.text, type);
                }
            }
            if (ts.isCallExpression(node) && node.arguments.length > 0)
            {
                const callee = node.expression.getText(source);
                const at = addressOf(node.arguments[0]);
                const added = ts.isBinaryExpression(at) && ts.isNumericLiteral(at.right)
                    && at.operatorToken.kind === ts.SyntaxKind.PlusToken
                    ? addressOf(at.left) : null;
                const row = node.arguments[1];
                const held = ONE.test(callee) ? added
                    : ROW.test(callee) && row && ts.isArrayLiteralExpression(row)
                        && row.elements.length > 1 ? added ?? at : null;
                const type = held && ts.isIdentifier(held) ? types.get(held.text) : undefined;
                if (type !== undefined)
                {
                    const from = added && ts.isBinaryExpression(at)
                        ? Number(/** @type {ts.NumericLiteral} */ (at.right).text) : 0;
                    const more = ROW.test(callee) && ts.isArrayLiteralExpression(row)
                        ? row.elements.length - 1 : 0;
                    fields.push({ type, code: node.getText(source).split('\n')[0].slice(0, 60),
                        last: from + more * 4, line: 1
                            + source.getLineAndCharacterOfPosition(node.getStart(source)).line });
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(/** @type {ts.Node} */ (fn.body));
    }
    return { fields, unread };
}
