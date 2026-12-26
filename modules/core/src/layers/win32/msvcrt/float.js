/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a C function hands a `double` back to guest code.
 *
 * There is no register pair for this. A 32-bit function returning a double
 * leaves it in ST(0), the top of the x87 stack, and the caller's very next
 * instruction is an `fstp` that stores it somewhere. A handler that returns a
 * JavaScript number sets EAX and nothing else, so the caller stores whatever
 * happened to be on the FPU stack already -- usually one of its own operands,
 * which is why the mistake reads as "the maths is nearly right".
 *
 * Everything that returns a double therefore needs a seam into the emulated
 * FPU. The seam is optional: a runtime assembled without one simply does not
 * export these functions, and an unresolved import is a message that names the
 * function. Exporting them and returning a wrong number is the worse failure,
 * because nothing reports it.
 *
 * @typedef {Object} FloatHost
 * @property {(value: number) => void} setResult  Leaves a double in ST(0).
 * @property {(value: number) => void} [setSingleResult]  Leaves a float where
 *           the caller reads one: the same ST(0) at 32 bits, XMM0's low lane in
 *           a 64-bit process, where a float and a double are returned apart.
 * @property {(index: number) => number} get      Reads ST(index), for the `_CI*`
 *           entry points, whose arguments arrive on the FPU stack rather than
 *           on the caller's stack.
 * @property {() => void} pop                     Discards ST(0).
 * @property {(low: number, high: number) => void} [setWords]  `setResult` by a double's two
 *           words, and `setSingleResult` where `setSingleWords` is: a NaN's bits, which
 *           JavaScriptCore loses in a number.
 * @property {(low: number, high: number) => void} [setSingleWords]
 * @property {(index: number) => [number, number]} [getWords]  `get` so.
 * @property {() => number} [controlWord]         The x87 control word.
 * @property {(word: number) => void} [setControlWord]
 * @property {() => number} [statusWord]          The x87 status word, without the top.
 * @property {() => void} [clearExceptions]       The exception flags cleared, as `fnclex`.
 * @property {() => number} [mxcsr]                SSE's control and status register.
 * @property {(word: number) => void} [setMxcsr]   MXCSR loaded, as `ldmxcsr`.
 */

import { shapeOf } from '../../../system/signature.js';

/**
 * A double built from the two stack slots it occupies.
 *
 * Little-endian, low half first: the same order the guest pushed them in, and
 * the reason a variadic reader that treats a double as one slot misreads every
 * argument after it as well.
 *
 * @param {number[]} args
 * @param {number} at   Index of the low half.
 */
export function doubleArg(args, at){
    SCRATCH.setUint32(0, (args[at] ?? 0) >>> 0, true);
    SCRATCH.setUint32(4, (args[at + 1] ?? 0) >>> 0, true);
    return SCRATCH.getFloat64(0, true);
}

/** The eight bytes a double is put together in: one, not a buffer made at every call. */
const SCRATCH = new DataView(new ArrayBuffer(8));

/** The top word of a double's infinity, and a NaN's bit that says it is quiet. */
const INFINITY_HIGH = 0x7ff00000;
const QUIET = 0x80000;

/** @typedef {[low: number, high: number]} Words  A double's. */

/** @param {Words} words */
export const isNaNWords = ([low, high])=>(high & INFINITY_HIGH) === INFINITY_HIGH
    && ((high & 0xfffff) !== 0 || low !== 0);

/** The words where they are a NaN's, quiet, else null. @param {Words} words @returns {Words | null} */
export const nanOf = words=>(isNaNWords(words) ? [words[0] >>> 0, (words[1] | QUIET) >>> 0] : null);

/** A float NaN's bits as a double's words. @param {number} bits @returns {Words} */
export const widened = bits=>[bits << 29 >>> 0, (bits & 0x80000000 | INFINITY_HIGH
    | (bits & 0x7fffff) >>> 3) >>> 0];

/** A float argument's NaN, else null. @param {number} bits */
export const singleNaN = bits=>((bits & 0x7fffffff) > 0x7f800000 ? nanOf(widened(bits)) : null);

/**
 * What a function that changes only a sign (`fabs`, `copysign`) leaves of the NaN it was given
 * first: its bits, signalling or not, under the sign the function gives a number in its place.
 * The x87 makes it quiet as it takes it; SSE changes the bit alone.
 *
 * @param {FloatHost} fpu @param {Words} words @param {boolean} negative
 * @param {boolean} single
 */
export function leaveSigned(fpu, [low, high], negative, single){
    const signed = (high & 0x7fffffff | (fpu.setSingleResult ? 0 : QUIET)
        | (negative ? 0x80000000 : 0)) >>> 0;
    if (single && fpu.setSingleResult)
    {
        fpu.setSingleWords?.(low, signed);
    }
    else if (fpu.setWords)
    {
        fpu.setWords(low, signed);
    }
    else
    {
        fpu.setResult(NaN);
    }
}

/**
 * The first NaN among a call's floating-point arguments, by its words and quiet, as an
 * operand's comes out of a computation; null for none. A NaN is looked for in the words, as
 * JavaScriptCore keeps no more of one that became a number than that it is one.
 *
 * @param {number[]} args @param {Record<number, 'f32' | 'f64'>} floats  By their first dword.
 * @returns {Words | null}
 */
export function argumentNaN(args, floats){
    for (const [at, type] of Object.entries(floats))
    {
        const low = args[Number(at)] ?? 0;
        const nan = type === 'f32' ? singleNaN(low) : nanOf([low, args[Number(at) + 1] ?? 0]);
        if (nan)
        {
            return nan;
        }
    }
    return null;
}

/**
 * Leaves a result: a NaN computed from an operand's is the operand's own, `nan`.
 *
 * @param {FloatHost} fpu @param {number} value @param {Words | null} nan
 * @param {boolean} [single]  A float's.
 */
export function leaveResult(fpu, value, nan, single = false){
    const by = single && fpu.setSingleResult ? 'setSingleWords' : 'setWords';
    if (nan && Number.isNaN(value) && fpu[by])
    {
        fpu[by](nan[0], nan[1]);
    }
    else if (single)
    {
        setSingle(fpu, value);
    }
    else
    {
        fpu.setResult(value);
    }
}

/**
 * Builds a cdecl entry whose result is a double. EAX is zero: a caller never looks at it.
 *
 * @param {FloatHost} fpu
 * @param {string} sig  `RET Name(params)`
 * @param {(args: number[]) => number} compute
 * @param {boolean} [single]
 */
export function returningDouble(fpu, sig, compute, single = false){
    const { floats = {} } = shapeOf({ sig });
    return {
        sig,
        convention: 'cdecl',
        // A computation, which asks for no memory.
        noRoom: 0,
        /** @param {number[]} args */
        handler: args=>{
            const value = compute(args);
            leaveResult(fpu, value, Number.isNaN(value) ? argumentNaN(args, floats) : null, single);
            return 0;
        },
    };
}

/**
 * The same for a float result.
 *
 * @param {FloatHost} fpu
 * @param {string} sig  `RET Name(params)`
 * @param {(args: number[]) => number} compute
 */
export const returningSingle = (fpu, sig, compute)=>returningDouble(fpu, sig, compute, true);

/**
 * Leaves a float result where the caller reads one: ST(0) as a double is
 * left at 32 bits, where the caller's store rounds it.
 *
 * @param {FloatHost} fpu @param {number} value
 */
export function setSingle(fpu, value){
    if (fpu.setSingleResult)
    {
        fpu.setSingleResult(value);
        return;
    }
    fpu.setResult(value);
}

/**
 * A float read from the dword it occupies.
 *
 * @param {number[]} args @param {number} at
 */
export function readSingle(args, at){
    SCRATCH.setUint32(0, (args[at] ?? 0) >>> 0, true);
    return SCRATCH.getFloat32(0, true);
}

/**
 * Where a 64-bit process's C functions answer a floating-point value: XMM0,
 * a double in its low quadword and a float in its low lane, the lanes above
 * cleared. What the x64 convention returns them in, in place of ST(0).
 *
 * @param {(index: number, words: Uint32Array) => void} writeXmm
 * @returns {Pick<FloatHost, 'setResult' | 'setSingleResult' | 'setWords' | 'setSingleWords'>}
 */
export function longFloatResults(writeXmm){
    return {
        setWords(low, high){
            writeXmm(0, Uint32Array.of(low, high, 0, 0));
        },
        setSingleWords(low, high){
            writeXmm(0, Uint32Array.of(high & 0x80000000 | 0x7f800000
                | (high & 0xfffff) << 3 | low >>> 29, 0, 0, 0));
        },
        setResult(value){
            SCRATCH.setFloat64(0, value, true);
            writeXmm(0, Uint32Array.of(SCRATCH.getUint32(0, true), SCRATCH.getUint32(4, true),
                0, 0));
        },
        setSingleResult(value){
            SCRATCH.setFloat32(0, value, true);
            writeXmm(0, Uint32Array.of(SCRATCH.getUint32(0, true), 0, 0, 0));
        },
    };
}
