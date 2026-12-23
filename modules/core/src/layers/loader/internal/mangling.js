/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Visual C++ decorated name says about the stack of the call behind it: the calling
 * convention, and how many bytes of arguments the callee takes off.
 *
 * An import nothing implements still has to return to its caller with the stack where the
 * caller expects it. The name's parse is `callOf`'s (system/undname.js); what a name does not
 * carry is answered as not known: the size of a class passed by value, whether one returned by
 * value comes back in registers, and the hidden flag a constructor may take.
 */

import { wordsOf } from '../../../system/signature.js';
import { BY_VALUE, callOf } from '../../../system/undname.js';

/** @typedef {'cdecl' | 'pascal' | 'thiscall' | 'stdcall' | 'fastcall'} Convention */

/**
 * @typedef {Object} MangledCall
 * @property {Convention} convention
 * @property {number | null} argBytes
 *   What the callee pops: every parameter, and the hidden pointer a class
 *   returned by value is written through -- null when some size is not in
 *   the name. Zero for `cdecl`, whose caller pops.
 */

/**
 * @param {string} name
 * @returns {MangledCall | null} null for a name that is not a decorated function
 */
export function mangledCall(name){
    const call = name.startsWith('?') ? callOf(name) : null;
    if (call === null)
    {
        return null;
    }
    const convention = /** @type {Convention} */ (call.convention.slice(2));
    if (convention === 'cdecl')
    {
        return { convention, argBytes: 0 };
    }
    const hidden = call.result === BY_VALUE;
    if (call.kind === 'constructor' || (hidden && !call.instance) || call.args.includes(BY_VALUE))
    {
        return { convention, argBytes: null };
    }
    // `this` is in ECX for a thiscall, and pushed first by any other member; the first two
    // dwords of a fastcall's own are in ECX and EDX.
    let registers = convention === 'fastcall' ? 2 : 0;
    let words = hidden ? 1 : 0;
    for (const size of [...call.instance && convention !== 'thiscall' ? [1] : [],
        ...call.args.map(wordsOf)])
    {
        const inRegister = size === 1 && registers > 0;
        registers -= inRegister ? 1 : 0;
        words += inRegister ? 0 : size;
    }
    return { convention, argBytes: words * 4 };
}
