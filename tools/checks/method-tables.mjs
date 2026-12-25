/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The COM methods the layers declare, taken as their tables are made, and each published by its
 * own checkout's vtable over a stand-in object, what it is handed written down: for
 * diff-handlers.mjs `--methods`.
 *
 * A method is written as an object with `invoke` and its `sig`. Most are made inside a library's
 * factory, so no import reaches them; a load hook hands each to `made` where it is written.
 */

import { registerHooks } from 'node:module';
import ts from 'typescript';

/** What each file made, by its address: the methods in order. @type {Map<string, any[]>} */
const made = new Map();

/** The literals of a source that declare a method, told of as they are made. @param {string} text */
export function watched(text){
    if (!/\binvoke\b/.test(text))
    {
        return text;
    }
    const source = ts.createSourceFile('layer.js', text, ts.ScriptTarget.Latest, true,
        ts.ScriptKind.JS);
    /** @type {[number, string][]} */
    const marks = [];
    /** @param {ts.Node} node */
    const walk = node=>{
        if (ts.isObjectLiteralExpression(node))
        {
            const names = new Set(node.properties.map(one=>one.name?.getText(source)));
            if (names.has('invoke') && (names.has('sig') || names.has('argBytes')))
            {
                marks.push([node.getStart(source), 'globalThis.methodMade(import.meta.url, '],
                    [node.getEnd(), ')']);
            }
        }
        ts.forEachChild(node, walk);
    };
    walk(source);
    return marks.sort((a, b)=>b[0] - a[0]).reduce((all, [at, mark])=>
        all.slice(0, at) + mark + all.slice(at), text);
}

/** Watches every layer loaded from now on, of any checkout. */
export function watchMethods(){
    Object.assign(globalThis, {
        /** @param {string} url @param {any} method */
        methodMade(url, method){
            const file = url.replace(/\?.*/, '');
            made.set(file, [...made.get(file) ?? [], method]);
            return method;
        },
    });
    registerHooks({
        load(url, context, next){
            const loaded = next(url, context);
            return /\/src\/layers\/.*\.js(?:\?|$)/.test(url) && loaded.source
                ? { ...loaded, source: watched(String(loaded.source)) } : loaded;
        },
    });
}

/** What the vtable asks its object that a stand-in must not answer with itself. */
const ASKED = new Set(['then', 'bodyBytes', 'countCell', 'guestState', 'ownerCell', 'nullInterface',
    'reachable', 'destroyed', 'lastRelease', 'toJSON']);

/** A value as it was handed on, by its low dword where a sign is all that may part two. */
const told = (/** @type {any} */ value)=>(typeof value === 'number' ? Number.isInteger(value)
    && Math.abs(value) < 2 ** 32 ? value >>> 0 : value
    : typeof value === 'bigint' ? `${value}` : typeof value);

/**
 * An object that is whatever is asked of it - itself for any property, any call's answer, seven
 * as a number - and writes down each call and each write made to it.
 *
 * @param {string[]} trace @param {string} [path] @param {Record<string, any>} [own]
 * @returns {any}
 */
export function standInObject(trace, path = '', own = {}){
    /** @type {Map<string, any>} */
    const parts = new Map();
    const part = (/** @type {string} */ name)=>{
        if (!parts.has(name))
        {
            // Deep enough for any object met; past it a walk down a chain of parents ends.
            parts.set(name, path.split('.').length > 8 ? null
                : standInObject(trace, `${path}.${name}`));
        }
        return parts.get(name);
    };
    return new Proxy(function(){}, {
        get: (_, name)=>(name === Symbol.toPrimitive ? ()=>7
            : name === Symbol.iterator ? [][Symbol.iterator] : typeof name === 'symbol' ? undefined
                : name in own ? own[name] : ASKED.has(name) ? undefined
                    : name === 'length' || name === 'size' ? 1 : part(name)),
        set(_, name, value){
            trace.push(`${path}.${String(name)} = ${told(value)}`);
            return true;
        },
        apply(_, _this, args){
            trace.push(`${path}(${args.map(told).join(', ')})`);
            return part('()');
        },
    });
}

/**
 * Every method made so far by the files of a checkout, as the export its vtable registers: by
 * file, then by name and its turn there.
 *
 * @param {string} root  the checkout's layers, a file address
 * @param {(deps: any) => any} createVtables @param {boolean} long
 * @returns {Record<string, Record<string, any>>}
 */
export function methodsOf(root, createVtables, long){
    /** @type {Record<string, Record<string, any>>} */
    const found = {};
    let next = 0x7e000000;
    const allocate = (/** @type {number} */ bytes)=>{
        next += (bytes + 15) & ~15;
        return next;
    };
    for (const [file, methods] of made)
    {
        if (!file.startsWith(root))
        {
            continue;
        }
        /** @type {Record<string, any>} */
        const named = found[file.slice(root.length)] = {};
        /** @type {Map<string, number>} */
        const turns = new Map();
        /** The bodies met: a table made for each object is one. @type {Set<string>} */
        const bodies = new Set();
        for (const method of methods)
        {
            const name = method.name ?? method.sig ?? '';
            const body = `${name} ${method.sig} ${method.invoke}`;
            if (bodies.has(body))
            {
                continue;
            }
            bodies.add(body);
            const turn = (turns.get(name) ?? 0) + 1;
            turns.set(name, turn);
            if (typeof method.invoke !== 'function')
            {
                continue;
            }
            /** @type {any} */
            let taken = null;
            const vtables = createVtables({ long: ()=>long, heap: { allocate },
                memory: { writePointer: ()=>{}, readU32: ()=>0 },
                register(/** @type {string} */ _, /** @type {any} */ fn){
                    taken = fn;
                    return 1;
                } });
            /** @type {string[]} */
            const trace = [];
            // Its host function alone: neither its guest code nor IUnknown's counts.
            const plain = { ...method, guest: undefined, inPlace: undefined, builtin: undefined,
                /** @param {any} target @param {any[]} given */
                invoke(target, given){
                    trace.push(`given (${given.map(told).join(', ')})`);
                    return method.invoke(target, given);
                } };
            const object = standInObject(trace, '',
                { interfaceFor: ()=>({ id: 'method', methods: [plain] }) });
            const pointer = vtables.publish(object, 'method');
            named[`${name}#${turn}`] = { ...taken, name, trace,
                handler(/** @type {any[]} */ args){
                    trace.length = 0;
                    args[0] = pointer;
                    return taken.handler(args);
                } };
        }
    }
    return found;
}
