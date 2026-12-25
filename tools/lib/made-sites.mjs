/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How often each place of a module's source makes an object, a list, a closure or a string, or
 * calls `new`: the source as it is loaded has a count beside each. No engine's profile says it.
 * V8's is of bytes and by function, the numbers it boxes among them, of which Safari's engine
 * boxes none; Safari's says how many of a kind there are and not who made them.
 */

import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as espree from 'espree';

/** @typedef {{ file: string, line: number, owner: string, kind: string }} Site */
/** @typedef {{ sites: Site[], counts: number[] }} Made */

/** @type {Record<string, string>} */
const KINDS = { ObjectExpression: 'object', ArrayExpression: 'list',
    ArrowFunctionExpression: 'closure', FunctionExpression: 'closure', NewExpression: 'new',
    TemplateLiteral: 'string' };
const OF_MODULE = '(module)';
/** Where the counts are while the counted code runs. */
const COUNTS = '__madeSites';

/** The name a node gives to what is written in it. @param {any} node @param {string} owner */
function ownerIn(node, owner){
    const named = node.type === 'FunctionDeclaration' ? node.id
        : node.type === 'MethodDefinition' || node.type === 'PropertyDefinition' ? node.key
            : node.type === 'VariableDeclarator' && /Function/.test(node.init?.type ?? '')
                ? node.id : undefined;
    return named?.name ?? owner;
}

/** Whether a node's child is written in a form of its own, which no parenthesis may go round: a
 * method's function, a tagged template's text. @param {any} node @param {string} key */
const bare = (node, key)=>(key === 'value' && (node.type === 'MethodDefinition'
        || node.type === 'Property' && (node.method || node.kind !== 'init')))
    || node.type === 'TaggedTemplateExpression' && key === 'quasi';

/**
 * A module's source with a count at each place outside its top level, whose places are made once.
 *
 * @param {string} source @param {string} file @param {Made} made
 * @returns {string}
 */
export function counted(source, file, made){
    /** @type {Map<number, string>} */
    const opens = new Map();
    /** @type {Map<number, number>} */
    const closes = new Map();
    /** @param {any} node @param {string} owner @param {boolean} left */
    const visit = (node, owner, left)=>{
        const kind = KINDS[node.type];
        if (kind !== undefined && !left && owner !== OF_MODULE)
        {
            const [from, to] = node.range;
            const at = made.sites.push({ file, line: node.loc.start.line, owner,
                kind: kind === 'new' ? `new ${node.callee.name ?? '?'}` : kind }) - 1;
            made.counts.push(0);
            opens.set(from, `${opens.get(from) ?? ''}(globalThis.${COUNTS}[${at}]++,`);
            closes.set(to, (closes.get(to) ?? 0) + 1);
        }
        const inner = ownerIn(node, owner);
        for (const key in node)
        {
            const child = node[key];
            for (const one of Array.isArray(child) ? child : [child])
            {
                typeof one?.type === 'string' && visit(one, inner, bare(node, key));
            }
        }
    };
    visit(espree.parse(source, { ecmaVersion: 'latest', sourceType: 'module', loc: true,
        range: true }), OF_MODULE, false);
    let text = '';
    let last = 0;
    for (const at of [...new Set([...opens.keys(), ...closes.keys()])].sort((a, b)=>a - b))
    {
        text += source.slice(last, at) + ')'.repeat(closes.get(at) ?? 0) + (opens.get(at) ?? '');
        last = at;
    }
    return text + source.slice(last);
}

/**
 * Has every module under `folder` that this thread loads from now on count what it makes.
 * @param {URL} folder @returns {Made}
 */
export function countMade(folder){
    /** @type {Made} */
    const made = { sites: [], counts: [] };
    /** @type {any} */ (globalThis)[COUNTS] = made.counts;
    registerHooks({ load(url, context, next){
        if (!url.startsWith(folder.href) || !url.endsWith('.js'))
        {
            return next(url, context);
        }
        return { format: 'module', shortCircuit: true,
            source: counted(readFileSync(fileURLToPath(url), 'utf8'),
                url.slice(folder.href.length), made) };
    } });
    return made;
}
