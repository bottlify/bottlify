/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A C runtime function made of its prototype: cdecl, so the bytes its signature
 * derives are what the bridge reads of the stack, and the caller pops.
 */

import { argBytesOf } from '../../../system/signature.js';
import { slotWordsOf, wideSlots } from './format.js';
import { wholeAddress } from '../common/pointers.js';

/**
 * How many stack slots a variadic function reads past its fixed arguments.
 *
 * The bridge reads exactly `argBytes` off the stack, and a format string is
 * what decides how many of those a call actually uses. Under cdecl the caller
 * pops, so declaring more than were pushed costs nothing: the slots nobody
 * asked for are never looked at. Declaring only the fixed part hands every
 * conversion a zero.
 */
export const VARIADIC_SLOTS = 32;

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
 * What a call passed for a signature's `...`: `slots()` as they lie in a `va_list`, what a
 * printer reads; `pointer(index)` one of them as an address, whole, or a dword by its low half.
 *
 * @typedef {{ slots: () => number[], pointer: (index: number) => number }} Rest
 */
/** Marks an entry made here (`tools/checks/check-signatures.mjs`). */
export const VARIADIC = Symbol('variadic');

/**
 * A function whose arguments end in `...`, `slots` of them read past the fixed. Its handler has
 * the fixed ones, and the rest apart: a 64-bit caller's have an upper half beside them in what
 * the bridge hands over, so none is sliced off by hand.
 *
 * @template R
 * @param {string} sig  `RET Name(params, ...)` @param {number} [slots]
 * @param {(args: number[], rest: Rest, ...more: any[]) => R} handler
 */
export const variadic = (sig, handler, slots = VARIADIC_SLOTS)=>{
    const fixed = argBytesOf({ sig }) / 4;
    /** @param {number[] & { high?: number[] }} args @param {any[]} more */
    const split = (args, ...more)=>{
        // Copied: the bridge's own array is the next call's.
        const passed = args.slice(fixed);
        const high = args.high?.slice(fixed);
        return handler(args.slice(0, fixed), {
            slots: ()=>(high ? wideSlots(passed.flatMap((low, at)=>[low, high[at]])) : passed),
            // The bridge's low half has a sign, which is no part of an address; a caller of ours
            // gives the address whole.
            pointer: index=>wholeAddress(passed[index] ?? 0) + (high?.[index] ?? 0) * 2 ** 32,
        }, ...more);
    };
    return { ...cdecl(sig, split), argBytes: argBytesOf({ sig }) + slots * 4, [VARIADIC]: true };
};

/**
 * A variadic function's handler called from here: its fixed arguments, then the rest as a call
 * of the program's passed them.
 *
 * @template R
 * @param {{ handler: (args: number[]) => R }} entry @param {number[]} fixed @param {Rest} rest
 */
export const passOn = (entry, fixed, rest)=>{
    const slots = rest.slots();
    if (slotWordsOf(slots) === 1)
    {
        return entry.handler([...fixed, ...slots]);
    }
    const half = (/** @type {number} */ which)=>slots.filter((_, at)=>at % 2 === which);
    return entry.handler(Object.assign([...fixed, ...half(0)],
        { high: [...fixed.map(()=>0), ...half(1)] }));
};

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
