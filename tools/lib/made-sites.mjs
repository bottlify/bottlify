/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How often each place of a module's source makes an object, a list, a closure or a string, calls
 * `new`, goes over a list by an iterator or asks the engine for a copy (`slice`, `map`): the
 * source as it is loaded has a count beside each. No engine's profile says it.
 * V8's is of bytes and by function, the numbers it boxes among them, of which Safari's engine
 * boxes none; Safari's says how many of a kind there are and not who made them.
 *
 * And the room its lists take as they grow (`room`), in elements, at each `push` past what the
 * list holds: `length = 0` gives a list's room up, so one kept and emptied so grows anew. The
 * growth is V8's, half as much again and 16; Safari's engine takes other steps at the same places.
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
const ROOM = 'room';
/** The engine's own methods that answer with something made: a list, a view, a string, an
 * iterator, a function. A module's method of the same name is counted too, and rather renamed. */
const MAKERS = new Set(['slice', 'subarray', 'map', 'filter', 'concat', 'flat', 'flatMap', 'keys',
    'values', 'entries', 'split', 'join', 'splice', 'match', 'matchAll', 'replace', 'replaceAll',
    'padStart', 'padEnd', 'repeat', 'toString', 'toFixed', 'bind', 'toSorted', 'toReversed',
    'substring']);
/** And those of its classes: `Array.from`, where `rows.from()` is a module's own. */
const CLASS_MAKERS = new Set(['from', 'of', 'assign', 'fromEntries', 'fromCharCode', 'keys',
    'values', 'entries']);
/** Where the counts are while the counted code runs, and what it calls. */
const COUNTS = '__madeSites', PUSH = '__madePush', LENGTH = '__madeLength';

/** How many elements each list has room for, where it was seen to grow. @type {WeakMap<any[], number>} */
let rooms = new WeakMap();

/** `list.push(...added)`, the room taken for it counted. @param {number} at @param {any} list
 * @param {...any} added */
function push(at, list, ...added){
    if (Array.isArray(list))
    {
        const length = list.length + added.length;
        if (length > (rooms.get(list) ?? list.length))
        {
            const room = length + (length >> 1) + 16;
            rooms.set(list, room);
            /** @type {any} */ (globalThis)[COUNTS][at] += room;
        }
    }
    return list.push(...added);
}

/** `list.length = length`: one with something in it set to none gives its store up, and the next
 * thing written makes another. @param {number} at @param {any} list @param {number} length */
function setLength(at, list, length){
    if (length === 0 && Array.isArray(list))
    {
        /** @type {any} */ (globalThis)[COUNTS][at] += list.length > 0 ? 1 : 0;
        rooms.set(list, 0);
    }
    return list.length = length;
}

/** Has what the counted code calls count into these. @param {number[]} counts */
export function countInto(counts){
    rooms = new WeakMap();
    Object.assign(globalThis, { [COUNTS]: counts, [PUSH]: push, [LENGTH]: setLength });
}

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
 * What a node makes that no expression of it says: an iterator to go over a list by, which a
 * list taken apart (`[a, b] = list`) and one spread into a call take too, and what a method of
 * the engine answers. Each with the expression it is counted at.
 * @param {any} node @returns {[any, string][]}
 */
function unseen(node){
    switch (node.type)
    {
        case 'ForOfStatement':
            return [[node.right, 'iterator']];
        case 'VariableDeclarator':
            return node.id.type === 'ArrayPattern' && node.init ? [[node.init, 'iterator']] : [];
        case 'AssignmentExpression':
            return node.left.type === 'ArrayPattern' ? [[node.right, 'iterator']] : [];
        case 'CallExpression':
        {
            const { callee } = node;
            const name = callee.type === 'MemberExpression' && !callee.computed && !node.chained
                ? callee.property.name : undefined;
            /** @type {[any, string][]} */
            const made = node.arguments.filter((/** @type {any} */ one)=>
                one.type === 'SpreadElement').map((/** @type {any} */ one)=>
                [one.argument, 'iterator']);
            const ofClass = callee.object?.type === 'Identifier'
                && /^[A-Z][a-z]/.test(callee.object.name);
            return (ofClass ? CLASS_MAKERS : MAKERS).has(name)
                ? [[node, `.${name}()`], ...made] : made;
        }
        default:
            return [];
    }
}

/** Whether a node pushes onto something, a chain that may stop short (`?.`) left alone.
 * @param {any} node */
const pushes = node=>node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
    && !node.callee.computed && !node.callee.optional && node.callee.property.name === 'push'
    && node.callee.object.type !== 'Super' && !node.chained;

/** Whether a node sets something's length. @param {any} node */
const setsLength = node=>node.type === 'AssignmentExpression' && node.operator === '='
    && node.left.type === 'MemberExpression' && node.left.property.name === 'length'
    && node.left.object.type !== 'Super';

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
    /** By where it begins, a stretch of the text left out and what is in its place.
     * @type {Map<number, { to: number, text: string }>} */
    const instead = new Map();
    /** @param {any} node @param {string} owner @param {string} kind */
    const siteOf = (node, owner, kind)=>{
        made.counts.push(0);
        return made.sites.push({ file, line: node.loc.start.line, owner, kind }) - 1;
    };
    /** @param {any} node @param {string} owner @param {boolean} left */
    const visit = (node, owner, left)=>{
        const kind = KINDS[node.type];
        if (kind !== undefined && !left && owner !== OF_MODULE)
        {
            const [from, to] = node.range;
            const at = siteOf(node, owner,
                kind === 'new' ? `new ${node.callee.name ?? '?'}` : kind);
            opens.set(from, `${opens.get(from) ?? ''}(globalThis.${COUNTS}[${at}]++,`);
            closes.set(to, (closes.get(to) ?? 0) + 1);
        }
        if (pushes(node) && owner !== OF_MODULE)
        {
            const { property } = node.callee;
            opens.set(node.range[0], `${opens.get(node.range[0]) ?? ''}globalThis.${PUSH}(${
                siteOf(node, owner, ROOM)},`);
            instead.set(source.lastIndexOf('.', property.range[0]), { text: ',',
                to: source.indexOf('(', property.range[1]) + 1 });
        }
        else if (setsLength(node) && owner !== OF_MODULE)
        {
            const [from, to] = node.range;
            const { property } = node.left;
            opens.set(from, `${opens.get(from) ?? ''}globalThis.${LENGTH}(${
                siteOf(node, owner, 'emptied')},`);
            instead.set(source.lastIndexOf('.', property.range[0]), { text: ',',
                to: source.indexOf('=', property.range[1]) + 1 });
            closes.set(to, (closes.get(to) ?? 0) + 1);
        }
        for (const [expression, what] of owner === OF_MODULE ? [] : unseen(node))
        {
            const [from, to] = expression.range;
            opens.set(from, `${opens.get(from) ?? ''}(globalThis.${COUNTS}[${
                siteOf(expression, owner, what)}]++,`);
            closes.set(to, (closes.get(to) ?? 0) + 1);
        }
        const rest = node.params?.at(-1);
        if (rest?.type === 'RestElement' && node.body.type === 'BlockStatement')
        {
            instead.set(node.body.range[0], { to: node.body.range[0] + 1,
                text: `{globalThis.${COUNTS}[${siteOf(rest, ownerIn(node, owner), 'rest')}]++;` });
        }
        const inner = ownerIn(node, owner);
        for (const key in node)
        {
            const child = node[key];
            for (const one of Array.isArray(child) ? child : [child])
            {
                if (typeof one?.type === 'string')
                {
                    one.chained = node.type === 'ChainExpression' || node.chained === true;
                    visit(one, inner, bare(node, key));
                }
            }
        }
    };
    visit(espree.parse(source, { ecmaVersion: 'latest', sourceType: 'module', loc: true,
        range: true }), OF_MODULE, false);
    let text = '';
    let last = 0;
    for (const at of [...new Set([...opens.keys(), ...closes.keys(), ...instead.keys()])]
        .sort((a, b)=>a - b))
    {
        const other = instead.get(at);
        text += source.slice(last, at) + ')'.repeat(closes.get(at) ?? 0) + (opens.get(at) ?? '')
            + (other?.text ?? '');
        last = other?.to ?? at;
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
    countInto(made.counts);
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
