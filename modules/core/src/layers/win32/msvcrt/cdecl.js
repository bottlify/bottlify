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
 */
export const cdecl = (sig, handler)=>({ sig, convention: /** @type {'cdecl'} */ ('cdecl'),
    handler });

/**
 * A function whose arguments end in `...`, `slots` of them read past the fixed.
 *
 * @template R
 * @param {string} sig  `RET Name(params, ...)`
 * @param {(args: number[]) => R} handler @param {number} [slots]
 */
export const variadic = (sig, handler, slots = VARIADIC_SLOTS)=>({ ...cdecl(sig, handler),
    argBytes: argBytesOf({ sig }) + slots * 4 });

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
