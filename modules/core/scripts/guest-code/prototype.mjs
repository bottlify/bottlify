/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C prototype a `@guestCode` function's comment opens with, for the export that is made of
 * its code to declare its call by, and held to the types the code was compiled for: a FLOAT
 * compiled as an integer is read of a general register where an x86-64 caller filled an XMM
 * one, an address compiled as a dword is cut.
 */

import { parametersOf, partsOf, resultKindOf } from '../../src/system/signature.js';

/** How a value crosses, by its kind or its `@param` type: what the two have to agree on. */
const CROSSING = new Map([
    ...['i32', 'u32', 'u8', 'i8', 'u16', 'i16', 'handle', 'size', 'iptr']
        .map(kind=>/** @type {[string, string]} */ ([kind, 'an integer'])),
    ['ptr', 'an address'], ['f32', 'a float'], ['f32bits', 'a float'], ['f64', 'a double'],
    ['i64', 'eight bytes'], ['u64', 'eight bytes'], ['void', 'nothing'],
]);

/**
 * @param {string} doc  The comment, its stars in place.
 * @param {{ name: string, params: readonly string[], returns: string }} fn
 * @returns {string | undefined} `RET Name(params)` on one line; none where the comment opens
 *     with no prototype of this name, or with one of other arguments (a method's, written
 *     without its object; one kept in the x87)
 */
export function prototypeOf(doc, { name, params, returns }){
    const text = doc.replace(/^\s*\/?\*+/gm, ' ').trim();
    const opens = new RegExp(String.raw`^[A-Za-z_][\w\s]*[\s*]\s*${name}\(`).test(text);
    if (!opens || params.includes('x87'))
    {
        return undefined;
    }
    const parts = partsOf(text);
    const list = parts.params.replace(/\s+/g, ' ').trim();
    const declared = parametersOf(list);
    if (/^this\b/.test(list) || declared.length !== params.length)
    {
        return undefined;
    }
    /** @param {string | null} kind @param {string} type @param {string} what */
    const agree = (kind, type, what)=>{
        const [said, compiled] = [CROSSING.get(kind ?? ''), CROSSING.get(type)];
        if (said !== compiled)
        {
            throw new Error(`${name}: ${what} is ${said ?? 'of no known type'} in its prototype`
                + ` and ${compiled} in its code (${type})`);
        }
    };
    // A structure of two dwords by value, a POINT, crosses as a quadword does.
    declared.forEach(({ written, kind, words }, i)=>agree(
        kind === 'struct' && words === 2 ? 'i64' : kind, params[i], written));
    agree(resultKindOf(parts.result), returns, 'the result');
    return `${parts.result.replace(/\s+/g, ' ').replace(/ \*/g, ' *')} ${name}(${list})`
        .replace(/\* (?=\w+\()/, '*');
}
