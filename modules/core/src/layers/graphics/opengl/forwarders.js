/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The entry points that only hand their arguments to the context's method of
 * the same name: a name and the kinds of its arguments, and no function of its
 * own. One that reads a string, writes an answer, waits or checks a null is a
 * function in its table.
 */

import { wholeAddress } from '../../../system/address.js';
import { bitsFloat } from '../../../system/floats.js';

/**
 * An argument's words as the context takes it: `u` an unsigned integer, an
 * enumerant or a name; `i` a signed one, a GLintptr and a GLsizeiptr among
 * them; `f` a float's bits; `a` an address or a GLsync, whole.
 *
 * @type {Readonly<Record<string, (word: number) => number>>}
 */
const KINDS = Object.freeze({
    u: word=>word >>> 0,
    i: word=>word | 0,
    f: bitsFloat,
    a: wholeAddress,
});

/**
 * One forwarder. A call of up to seven arguments is written out: an array and
 * a spread cost as much again as the call, which only a copy or an upload,
 * longer than those, does not notice.
 *
 * @param {() => any} current  the calling thread's context
 * @param {string} name @param {string} kinds
 * @returns {(args: number[]) => number}
 */
function forwarder(current, name, kinds){
    const decoders = [...kinds].map(kind=>KINDS[kind]);
    if (decoders.includes(/** @type {any} */ (undefined)))
    {
        throw new TypeError(`${name}: no such kinds of arguments, ${kinds}`);
    }
    const [a, b, c, d, e, f, g] = decoders;
    /** @type {((context: any, v: number[]) => any)[]} */
    const byCount = [
        context=>context[name](),
        (context, v)=>context[name](a(v[0])),
        (context, v)=>context[name](a(v[0]), b(v[1])),
        (context, v)=>context[name](a(v[0]), b(v[1]), c(v[2])),
        (context, v)=>context[name](a(v[0]), b(v[1]), c(v[2]), d(v[3])),
        (context, v)=>context[name](a(v[0]), b(v[1]), c(v[2]), d(v[3]), e(v[4])),
        (context, v)=>context[name](a(v[0]), b(v[1]), c(v[2]), d(v[3]), e(v[4]), f(v[5])),
        (context, v)=>context[name](a(v[0]), b(v[1]), c(v[2]), d(v[3]), e(v[4]), f(v[5]),
            g(v[6])),
    ];
    const make = byCount[kinds.length]
        ?? ((context, v)=>context[name](...decoders.map((decode, at)=>decode(v[at]))));
    return args=>{
        const context = current();
        const result = context ? make(context, args) : 0;
        return typeof result === 'number' ? result : 0;
    };
}

/**
 * A handler for each name of a table.
 *
 * @param {() => any} current
 * @param {Readonly<Record<string, string>>} table  the names, by their arguments' kinds
 * @returns {Record<string, (args: number[]) => number>}
 */
export const forwarders = (current, table)=>Object.fromEntries(Object.entries(table)
    .flatMap(([kinds, names])=>names.split(' ').map(name=>
        [name, forwarder(current, name, kinds)])));
