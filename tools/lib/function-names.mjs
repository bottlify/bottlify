/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The name a function goes by in a list of ours, one its place in the file does not change. */

import * as espree from 'espree';

export const FUNCTION = /Function/;

/** @param {any} node  a function, its `parent`s set by `treeOf` @returns {string} */
export function nameOf(node){
    const { parent } = node;
    const own = node.id?.name ?? parent?.id?.name ?? parent?.key?.name ?? parent?.key?.value
        ?? parent?.left?.property?.name ?? parent?.left?.name;
    if (own !== undefined)
    {
        return String(own);
    }
    for (let at = parent; at; at = at.parent)
    {
        if (FUNCTION.test(at.type))
        {
            return `(anonymous) in ${nameOf(at).replace(/^\(anonymous\) in /, '')}`;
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
