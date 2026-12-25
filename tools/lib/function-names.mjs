/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The name a function goes by in a list of ours, one its place in the file does not change. */

import * as espree from 'espree';

export const FUNCTION = /Function/;

/** What a node is called by what it is kept in, if by anything. @param {any} node @returns {string | undefined} */
function keptAs(node){
    const { parent } = node;
    const name = parent?.id?.name ?? parent?.key?.name ?? parent?.key?.value
        ?? parent?.left?.property?.name ?? parent?.left?.name;
    // A table's: the `handler` of what the table is of, as a file has many.
    const table = parent?.type === 'Property' ? keptAs(parent.parent) : undefined;
    return name === undefined ? undefined : table === undefined ? String(name)
        : `${table.split('.').at(-1)}.${name}`;
}

/** @param {any} node  a function, its `parent`s set by `treeOf` @returns {string} */
export function nameOf(node){
    const own = node.id?.name ?? keptAs(node);
    if (own !== undefined)
    {
        return own;
    }
    for (let at = node.parent; at; at = at.parent)
    {
        const name = (FUNCTION.test(at.type) ? at.id?.name : undefined) ?? keptAs(at);
        if (name !== undefined)
        {
            return `(anonymous) in ${name}`;
        }
    }
    return '(anonymous)';
}

/** The children of a node, by its fields. @param {any} node @returns {any[]} */
export const childrenOf = node=>Object.entries(node).flatMap(([key, value])=>
    (key === 'parent' ? [] : [value].flat().filter(child=>
        typeof child?.type === 'string' && child.loc)));

/** A source's tree, each node with its `parent`. @param {string} text @returns {any} */
export function treeOf(text){
    const tree = /** @type {any} */ (espree.parse(text, { ecmaVersion: 'latest',
        sourceType: 'module', range: true, loc: true }));
    const link = (/** @type {any} */ node)=>{
        for (const child of childrenOf(node))
        {
            child.parent = node;
            link(child);
        }
    };
    link(tree);
    return tree;
}

/**
 * A source's functions by where V8 says each begins: a method, at what is before its name but
 * `static`.
 *
 * @param {string} text @returns {Map<number, string>}
 */
export function functionsOf(text){
    /** @type {Map<number, string>} */
    const found = new Map();
    const visit = (/** @type {any} */ node)=>{
        if (FUNCTION.test(node.type))
        {
            const method = node.parent?.method || node.parent?.type === 'MethodDefinition'
                || ['get', 'set'].includes(node.parent?.kind);
            const [from] = (method ? node.parent : node).range;
            const past = method && node.parent.static ? /^static\s+/.exec(text.slice(from)) : null;
            found.set(from + (past?.[0].length ?? 0), nameOf(node));
        }
        childrenOf(node).forEach(visit);
    };
    visit(treeOf(text));
    return found;
}
