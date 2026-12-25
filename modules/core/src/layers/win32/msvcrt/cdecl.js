/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A C runtime function made of its prototype: cdecl, so the bytes its signature
 * derives are what the bridge reads of the stack, and the caller pops.
 */

/**
 * @template R
 * @param {string} sig  `RET Name(params)`
 * @param {(args: number[]) => R} handler
 * @param {number} [noRoom]  Its answer for want of memory, where its type does not tell.
 */
export const cdecl = (sig, handler, noRoom)=>({ sig,
    convention: /** @type {'cdecl'} */ ('cdecl'), handler,
    ...noRoom === undefined ? {} : { noRoom } });

/**
 * Functions Windows has over `char` and over `wchar_t`, each written once: the table's key is the
 * two names, and `sig` has NAME and TCHAR where the two prototypes part.
 *
 * @template F
 * @param {{ ansi: F, utf16: F }} forms  What a handler is given of its width, before the arguments.
 * @param {Record<string, { sig: string, handler: (form: F, args: number[]) => any }>} table
 * @returns {Record<string, ReturnType<typeof cdecl>>}
 */
export const twins = ({ ansi, utf16 }, table)=>Object.fromEntries(Object.entries(table)
    .flatMap(([key, { sig, handler }])=>key.split(' ').map((name, at)=>{
        const [form, unit] = at === 0 ? [ansi, 'char'] : [utf16, 'wchar_t'];
        const own = sig.replace('NAME', name).replaceAll('TCHAR', unit);
        return [name, cdecl(own, args=>handler(form, args))];
    })));

/**
 * Answers an __int64: RAX whole in a 64-bit process, EDX:EAX in a 32-bit one.
 *
 * @param {{ guest: { pointerSize: number },
 *     setRegisters?: (values: Record<string, number>) => void }} host
 */
export const answeringQuad = ({ guest, setRegisters })=>(/** @type {bigint} */ value)=>{
    if (guest.pointerSize === 8)
    {
        return value;
    }
    setRegisters?.({ edx: Number(BigInt.asUintN(32, value >> 32n)) });
    return Number(BigInt.asUintN(32, value));
};
