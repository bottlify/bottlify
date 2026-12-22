/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Regions' functions read off their batch's module: what a relink puts them into another from.
 * A region's functions lie together, its copies' after its own, and name each other alone
 * (`cut-module.test.js`).
 */

import { functionReferences } from '../wasm/calls.js';
import { Bytes, CODE, EXPORTS, FUNCTION, FUNCTIONS, HINTS, IMPORTS, exportsAt, importedAt, isRegion,
    sectionsOf } from './module-bytes.js';

/**
 * A region's function and its copies', if it has them.
 * @typedef {Object} RegionFunctions
 * @property {[number, number[], number[], number][]} functions  of each its type, its locals as
 *     the module declares them, where its branch hints lie and its body's length
 * @property {number} own  which of them is the region's
 * @property {number[]} calls  triples: where one names another, how long that is, and which
 * @property {Uint8Array} body  the bodies, one after another
 */

/**
 * @param {Uint8Array} wasm  a batch's module, read while what this returns is asked
 * @returns {{ of: (name: string) => RegionFunctions | null }}  by export; `body` lies in the
 *     module for a region of one function. Null for no such region, and for one with an
 *     instruction whose length is not known
 */
export function moduleFunctions(wasm){
    const sections = sectionsOf(wasm);
    /** @param {number} id */
    const inside = id=>sections.find(one=>one.id === id)?.from;
    const [imports, functions, exported, code] = [IMPORTS, FUNCTIONS, EXPORTS, CODE].map(inside);
    if (functions === undefined || exported === undefined || code === undefined)
    {
        return { of: ()=>null };
    }
    const imported = imports === undefined ? 0 : importedAt(wasm, imports);
    const typed = new Bytes(wasm, functions);
    const types = Array.from({ length: typed.number() }, ()=>typed.number());
    /** Where each function's body starts, and past the last. @type {number[]} */
    const bodies = [];
    const written = new Bytes(wasm, code);
    for (let left = written.number(); left > 0; left--)
    {
        bodies.push(written.at);
        written.skip();
    }
    bodies.push(written.at);
    const regions = exportsAt(wasm, exported).filter(one=>one.kind === FUNCTION
        && isRegion(one.name)).sort((a, b)=>a.index - b.index);
    const places = new Map(regions.map(({ name, index }, i)=>
        [name, [index, regions[i + 1]?.index ?? imported + types.length]]));
    /** Where a function's hints are said. @type {Map<number, number>} */
    const hinted = new Map();
    for (const { id, from } of sections)
    {
        const bytes = new Bytes(wasm, from);
        if (id === 0 && bytes.text() === HINTS)
        {
            for (let left = bytes.number(); left > 0; left--)
            {
                hinted.set(bytes.number(), bytes.at);
                for (let count = bytes.number(); count > 0; count--)
                {
                    bytes.number();
                    bytes.skip();
                }
            }
        }
    }
    /** @param {number} index @param {number} before  the length of its locals' declarations,
     *     which the module counts a hint's place from @returns {number[]} */
    const hintsOf = (index, before)=>{
        const at = hinted.get(index);
        if (at === undefined)
        {
            return [];
        }
        const bytes = new Bytes(wasm, at);
        return Array.from({ length: bytes.number() }, ()=>{
            const place = bytes.number() - before;
            bytes.skip();
            return place;
        });
    };
    return {
        of(name){
            const place = places.get(name);
            if (place === undefined)
            {
                return null;
            }
            const [first, end] = place;
            /** @type {RegionFunctions['functions']} */
            const own = [];
            const parts = [];
            const calls = [];
            let length = 0;
            for (let index = first; index < end; index++)
            {
                const at = index - imported;
                const bytes = new Bytes(wasm, bodies[at]);
                const until = bytes.number() + bytes.at;
                const from = bytes.at;
                for (let runs = bytes.number(); runs > 0; runs--)
                {
                    bytes.number();
                    bytes.at++;
                }
                const body = wasm.subarray(bytes.at, until);
                /** @type {number[]} */
                const named = [];
                // A region of one function names no other of its own.
                if (end - first > 1 && !functionReferences(body, named))
                {
                    return null;
                }
                for (let k = 0; k < named.length; k += 3)
                {
                    if (named[k + 2] >= first && named[k + 2] < end)
                    {
                        calls.push(length + named[k], named[k + 1], named[k + 2] - first);
                    }
                }
                own.push([types[at], [...wasm.subarray(from, bytes.at)],
                    hintsOf(index, bytes.at - from), body.length]);
                parts.push(body);
                length += body.length;
            }
            // Its functions' bodies one after another, without what is between them.
            const body = parts.length === 1 ? parts[0] : new Uint8Array(length);
            for (let k = 0, at = 0; parts.length > 1 && k < parts.length; k++)
            {
                body.set(parts[k], at);
                at += parts[k].length;
            }
            return { own: 0, calls, functions: own, body };
        },
    };
}
