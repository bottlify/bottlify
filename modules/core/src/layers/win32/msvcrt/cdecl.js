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
 */
export const cdecl = (sig, handler)=>({ sig, convention: /** @type {'cdecl'} */ ('cdecl'),
    handler });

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
