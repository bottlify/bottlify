/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The maths the Universal CRT adds to msvcrt's: C99's functions (`trunc`,
 * `round`, `expm1`, `log1p`, `exp2`, `log2`, the inverse hyperbolics, `cbrt`,
 * `fmax`, `fmin`, `copysign`, `fma`, `ilogb`) and their float forms, the
 * classifiers `<math.h>`'s macros call (`_dclass`,
 * `_dtest`, `_dsign`, the comparer `_dpcomp`, and each type's own), `_except1`, which a 32-bit
 * compiler's inline maths calls when an x87 operation raised, and the SSE2
 * entries (`__libm_sse2_sin` and the rest) a 32-bit program built for SSE2
 * calls with its argument and its answer in XMM0.
 *
 * errno is set as msvcrt's maths sets it (`math.js`): EDOM for a NaN out of
 * arguments that were none, ERANGE for an infinity out of finite ones.
 */

import { guestException } from '../common/raise.js';
import { guestEntry, guestExport, xmmEntry } from './guest-code.js';
import * as inGuestFloat from './inguest-float.js';
import * as inGuestMath from './inguest-math.js';
import { COMPILED as MATH_CODE } from './inguest-math.calls.js';
import { COMPILED as FLOAT_CODE } from './inguest-float.calls.js';
import { doubleArg, readSingle, returningDouble, returningSingle } from './float.js';
import { scanStandardDecimal } from './convert.js';
import { EDOM, ERANGE } from './globals.js';
import { wholeAddress } from '../common/pointers.js';
import { cdecl } from './cdecl.js';
import { partsOf, signed } from '../../../system/signature.js';

/**
 * @typedef {Object} UcrtMathHost
 * @property {import('./float.js').FloatHost} fpu
 * @property {(code: number) => void} errno
 * @property {import('../common/guest.js').Guest} guest  What the handlers and the
 *     routines in the guest read and write, at the process's width.
 * @property {(index: number) => Uint32Array} [readXmm]
 * @property {(index: number, words: Uint32Array) => void} [writeXmm]
 */

/** C's round: halves away from zero, which Math.round is not for negatives. */
const roundAway = (/** @type {number} */ x)=>(Number.isFinite(x) ? Math.sign(x)
    * Math.round(Math.abs(x)) || x * 0 : x);

/** fmax and fmin: a NaN argument loses to a number. */
const larger = (/** @type {number} */ a, /** @type {number} */ b)=>(Number.isNaN(a) ? b
    : Number.isNaN(b) ? a : Math.max(a, b));
const smaller = (/** @type {number} */ a, /** @type {number} */ b)=>(Number.isNaN(a) ? b
    : Number.isNaN(b) ? a : Math.min(a, b));

/** @param {number} x @param {number} y  x with y's sign, -0 and NaN's included. */
const copySign = (x, y)=>{
    const view = new DataView(new ArrayBuffer(16));
    view.setFloat64(0, x);
    view.setFloat64(8, y);
    view.setUint8(0, view.getUint8(0) & 0x7f | view.getUint8(8) & 0x80);
    return view.getFloat64(0);
};

/** The C99 functions of one double, and what each computes. */
const UNARY = {
    trunc: Math.trunc,
    round: roundAway,
    expm1: Math.expm1,
    log1p: Math.log1p,
    exp2: (/** @type {number} */ x)=>2 ** x,
    log2: Math.log2,
    acosh: Math.acosh,
    asinh: Math.asinh,
    atanh: Math.atanh,
    cbrt: Math.cbrt,
};

/** A finite double as sign, integer significand and binary exponent. @param {number} x */
function parts(x){
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, x, true);
    const high = view.getUint32(4, true);
    const biased = high >>> 20 & 0x7ff;
    const fraction = BigInt(high & 0xfffff) << 32n | BigInt(view.getUint32(0, true));
    return {
        negative: high >>> 31 === 1,
        significand: biased === 0 ? fraction : fraction | 1n << 52n,
        exponent: (biased === 0 ? 1 : biased) - 1075,
    };
}

/**
 * x * y + z with one rounding, to `precision` bits (53 for a double, 24 for
 * a float) and no exponent below `least`: computed exactly as an integer
 * times a power of two, then rounded to nearest, ties to even. What is not
 * finite, and a zero product, take the ordinary arithmetic, whose infinities,
 * NaNs and signed zeros are the fused ones.
 *
 * @param {number} x @param {number} y @param {number} z
 * @param {number} precision @param {number} least
 */
export function fusedMultiplyAdd(x, y, z, precision, least){
    if (![x, y, z].every(Number.isFinite) || x === 0 || y === 0 || z === 0)
    {
        return x * y + z;
    }
    const [a, b, c] = [parts(x), parts(y), parts(z)];
    const productExponent = a.exponent + b.exponent;
    const bottom = Math.min(productExponent, c.exponent);
    const product = (a.significand * b.significand) << BigInt(productExponent - bottom);
    const addend = c.significand << BigInt(c.exponent - bottom);
    const sum = (a.negative !== b.negative ? -product : product)
        + (c.negative ? -addend : addend);
    if (sum === 0n)
    {
        return 0;
    }
    const negative = sum < 0n;
    const magnitude = negative ? -sum : sum;
    const ulp = Math.max(bottom + magnitude.toString(2).length - precision, least);
    let rounded = magnitude;
    if (ulp > bottom)
    {
        const shift = BigInt(ulp - bottom);
        rounded = magnitude >> shift;
        const rest = magnitude - (rounded << shift);
        const half = 1n << shift - 1n;
        if (rest > half || (rest === half && (rounded & 1n) === 1n))
        {
            rounded += 1n;
        }
    }
    const value = Number(rounded) * 2 ** Math.max(ulp, bottom);
    return negative ? -value : value;
}

/** ilogb's answers for zero and for a NaN or an infinity (FP_ILOGB0, FP_ILOGBNAN). */
const ILOGB_ZERO = -2147483648;
const ILOGB_NAN = 2147483647;

/** The unbiased exponent of x as an int, subnormals as though normalised. @param {number} x */
function exponentOf(x){
    if (x === 0)
    {
        return ILOGB_ZERO;
    }
    if (!Number.isFinite(x))
    {
        return ILOGB_NAN;
    }
    const { significand, exponent } = parts(x);
    return exponent + significand.toString(2).length - 1;
}

/** And of two. */
const BINARY = { fmax: larger, fmin: smaller, copysign: copySign };

/**
 * The SSE2 entries of a 32-bit runtime, argument and answer in XMM0 (and
 * `pow`'s and `atan2`'s second argument in XMM1), each but `atan2` with its
 * float form beside it, `_libm_sse2_*_precise` naming the same functions.
 */
const SSE2_UNARY = {
    acos: Math.acos, asin: Math.asin, atan: Math.atan, cos: Math.cos, exp: Math.exp,
    log: Math.log, log10: Math.log10, sin: Math.sin, tan: Math.tan,
};
const SSE2_BINARY = { pow: Math.pow, atan2: Math.atan2 };
const SSE2_PRECISE = ['acos', 'asin', 'atan', 'cos', 'exp', 'log10', 'log', 'pow', 'sin', 'tan'];

/** `_except1`'s exception bits, and the status each raises when it is unmasked. */
const EXCEPT1 = [
    { bit: 0x1, mask: 0x08, status: 0xc0000091, errno: ERANGE }, //  overflow
    { bit: 0x2, mask: 0x10, status: 0xc0000093, errno: 0 }, //       underflow
    { bit: 0x4, mask: 0x04, status: 0xc000008e, errno: ERANGE }, //  zero divide
    { bit: 0x8, mask: 0x01, status: 0xc0000090, errno: EDOM }, //    invalid
    { bit: 0x10, mask: 0x20, status: 0xc000008f, errno: 0 }, //      inexact
];

/**
 * @param {UcrtMathHost} host
 * @returns {Record<string, any>}
 */
export function createUcrtMathFunctions(host){
    const { fpu } = host;
    const scratch = new DataView(new ArrayBuffer(8));

    /**
     * The answer, and errno as msvcrt's maths sets it for the arguments.
     *
     * @param {number[]} args @param {number} result
     */
    const answer = (args, result)=>{
        if (Number.isNaN(result) && !args.some(Number.isNaN))
        {
            host.errno(EDOM);
        }
        else if (!Number.isFinite(result) && args.every(Number.isFinite))
        {
            host.errno(ERANGE);
        }
        return result;
    };


    /** @type {Record<string, any>} */
    const table = {};

    for (const [name, compute] of Object.entries(UNARY))
    {
        table[name] = returningDouble(fpu, `double ${name}(double x)`, args=>{
            const x = doubleArg(args, 0);
            return answer([x], compute(x));
        });
        table[`${name}f`] = returningSingle(fpu, `float ${name}f(float x)`, args=>{
            const x = readSingle(args, 0);
            return answer([x], compute(x));
        });
    }
    for (const [name, compute] of Object.entries(BINARY))
    {
        table[name] = returningDouble(fpu, `double ${name}(double x, double y)`, args=>
            compute(doubleArg(args, 0), doubleArg(args, 2)));
        table[`${name}f`] = returningSingle(fpu, `float ${name}f(float x, float y)`, args=>
            compute(readSingle(args, 0), readSingle(args, 1)));
    }

    /** The fraction, the whole part stored. */
    table.modff = returningSingle(fpu, 'float modff(float x, float *whole)', ([bits, out])=>{
        const x = readSingle([bits], 0);
        const whole = Number.isFinite(x) ? Math.trunc(x) : x;
        host.guest.setF32(wholeAddress(out), whole);
        return Number.isNaN(x) ? x : Number.isFinite(x) ? x - whole : copySign(0, x);
    });

    /**
     * lround's and lroundf's: rounded half away from zero into a long; a NaN
     * or a value no long holds answers 0 with EDOM.
     *
     * @param {number} x
     */
    const roundToLong = x=>{
        const rounded = roundAway(x);
        if (!(rounded >= -2147483648 && rounded <= 2147483647))
        {
            host.errno(EDOM);
            return 0;
        }
        return rounded | 0;
    };
    table.lround = cdecl('long lround(double x)', args=>roundToLong(doubleArg(args, 0)));
    table.lroundf = cdecl('long lroundf(float x)', args=>roundToLong(readSingle(args, 0)));

    /**
     * rint and nearbyint: to an integer as the control word rounds - SSE's in a
     * 64-bit process - and to the even one of two as near when it says nothing.
     *
     * @param {number} x
     */
    const roundAsSet = x=>{
        const mode = host.guest.pointerSize === 8 ? (fpu.mxcsr?.() ?? 0) >>> 13 & 3
            : (fpu.controlWord?.() ?? 0) >>> 10 & 3;
        const down = Math.floor(x);
        const near = x - down === 0.5 ? 2 * Math.round(x / 2) : Math.round(x);
        const whole = [near, down, Math.ceil(x), Math.trunc(x)][mode];
        return Number.isFinite(x) ? copySign(whole, x) : x;
    };
    for (const name of ['rint', 'nearbyint'])
    {
        table[name] = returningDouble(fpu, `double ${name}(double x)`,
            args=>roundAsSet(doubleArg(args, 0)));
        table[`${name}f`] = returningSingle(fpu, `float ${name}f(float x)`,
            args=>roundAsSet(readSingle(args, 0)));
    }

    /** strtod's reading, rounded to a float, ERANGE for one past a float's range. */
    table.strtof = returningSingle(fpu, 'float strtof(const char *str, char **end)',
        ([text, end])=>{
            const scanned = wholeAddress(text) === 0 ? null
                : scanStandardDecimal(host.guest.cstr(text, 1024));
            if (wholeAddress(end) !== 0)
            {
                host.guest.setPtr(end, scanned ? text + scanned.end : text);
            }
            const value = Math.fround(scanned?.value ?? 0);
            // Past a float's range from a finite double; an infinity or a NaN
            // read as such is none.
            if (scanned && (scanned.range
                || Number.isFinite(scanned.value) && !Number.isFinite(value)
                || value === 0 && scanned.value !== 0))
            {
                host.errno(ERANGE);
            }
            return value;
        });

    /** One rounding, of the float's precision for the float form. */
    table.fma = returningDouble(fpu, 'double fma(double x, double y, double z)', args=>
        fusedMultiplyAdd(doubleArg(args, 0), doubleArg(args, 2), doubleArg(args, 4), 53, -1074));
    table.fmaf = returningSingle(fpu, 'float fmaf(float x, float y, float z)', args=>
        fusedMultiplyAdd(readSingle(args, 0), readSingle(args, 1), readSingle(args, 2), 24, -149));

    table.ilogb = cdecl('int ilogb(double x)', args=>exponentOf(doubleArg(args, 0)) >>> 0);
    table.ilogbf = cdecl('int ilogbf(float x)', args=>exponentOf(readSingle(args, 0)) >>> 0);

    /**
     * In the guest (`inguest-math.js`): C99's rounding and comparing, made of
     * operations exact at any x87 precision; its base-two and near-one
     * logarithms and exponentials, the inverse hyperbolics and the exponent.
     * What one hands over - a domain or range error, an infinity, a NaN, a
     * value no long holds - is the handler's above, errno and all.
     */
    for (const name of /** @type {const} */ (['round', 'roundf', 'trunc', 'truncf', 'copysign',
        'copysignf', 'fmax', 'fmin', 'fmaxf', 'fminf', 'lround', 'lroundf', 'log2', 'log2f',
        'exp2', 'exp2f', 'log1p', 'log1pf',
        'expm1', 'expm1f', 'asinh', 'asinhf', 'acosh', 'acoshf', 'atanh', 'atanhf', 'ilogb',
        'ilogbf']))
    {
        table[name] = guestEntry(inGuestMath[name], MATH_CODE[name], { fpu }, table[name]);
    }

    const memory = { guest: host.guest };
    table.modff = guestEntry(inGuestMath.modff, MATH_CODE.modff, { fpu, ...memory }, table.modff);
    // The class and the sign from the bits, in the guest (`inguest-float.js`).
    for (const sig of ['short _dclass(double x)', 'short _fdclass(float x)',
        'short _dtest(double *px)', 'short _fdtest(float *px)', 'int _dsign(double x)',
        'int _fdsign(float x)', 'int _dpcomp(double x, double y)',
        'int _fdpcomp(float x, float y)'])
    {
        const name = /** @type {'_dclass'} */ (partsOf(sig).name);
        table[name] = signed(sig, guestEntry(inGuestFloat[name], FLOAT_CODE[name], memory));
    }
    // A long double is a double in Visual C++.
    for (const name of ['class', 'test', 'sign', 'pcomp'])
    {
        table[`_ld${name}`] = table[`_d${name}`];
    }

    /**
     * What an x87 operation the program's own code ran raised: the first
     * exception of `fpe` the control word masks is answered -- errno set,
     * an overflow's result an infinity of its sign -- and the control word
     * the caller had restored; one it leaves unmasked is raised. At 64 bits
     * the word is MXCSR's, its masks at bits 7 to 12.
     */
    table._except1 = returningDouble(
        fpu,
        'double _except1(DWORD fpe, _FP_OPERATION_CODE op, double arg, '
            + 'double result, DWORD cw, void *unknown)',
        args=>{
            const fpe = args[0] >>> 0;
            let result = doubleArg(args, 4);
            const word = args[6] >>> 0;
            const masks = host.guest.pointerSize === 8 ? word >>> 7 & 0x3f : word;
            const first = EXCEPT1.find(({ bit })=>(fpe & bit) !== 0);
            if (first && (masks & first.mask) === 0)
            {
                throw guestException(first.status);
            }
            if (first?.errno)
            {
                host.errno(first.errno);
            }
            if (first?.bit === 0x1)
            {
                result = copySign(Infinity, result);
            }
            if (host.guest.pointerSize !== 8)
            {
                fpu.setControlWord?.(word & 0xffff);
            }
            return result;
        });

    if (host.guest.pointerSize === 4 && host.readXmm && host.writeXmm)
    {
        const { readXmm, writeXmm } = host;
        /** @param {number} index */
        const xmmDouble = index=>{
            const words = readXmm(index);
            scratch.setUint32(0, words[0], true);
            scratch.setUint32(4, words[1], true);
            return scratch.getFloat64(0, true);
        };
        /** @param {number} index */
        const xmmSingle = index=>{
            scratch.setUint32(0, readXmm(index)[0], true);
            return scratch.getFloat32(0, true);
        };
        /** @param {number} value */
        const answerDouble = value=>{
            scratch.setFloat64(0, value, true);
            writeXmm(0, Uint32Array.of(scratch.getUint32(0, true), scratch.getUint32(4, true),
                0, 0));
            return 0;
        };
        /** @param {number} value */
        const answerSingle = value=>{
            scratch.setFloat32(0, value, true);
            writeXmm(0, Uint32Array.of(scratch.getUint32(0, true), 0, 0, 0));
            return 0;
        };
        /** @param {() => number} compute */
        const entry = compute=>({ convention: 'cdecl', argBytes: 0, handler: compute });
        for (const [name, compute] of Object.entries(SSE2_UNARY))
        {
            table[`__libm_sse2_${name}`] = entry(()=>{
                const x = xmmDouble(0);
                return answerDouble(answer([x], compute(x)));
            });
            table[`__libm_sse2_${name}f`] = entry(()=>{
                const x = xmmSingle(0);
                return answerSingle(answer([x], compute(x)));
            });
        }
        for (const [name, compute] of Object.entries(SSE2_BINARY))
        {
            table[`__libm_sse2_${name}`] = entry(()=>{
                const x = xmmDouble(0);
                const y = xmmDouble(1);
                return answerDouble(answer([x, y], compute(x, y)));
            });
        }
        table.__libm_sse2_powf = entry(()=>{
            const x = xmmSingle(0);
            const y = xmmSingle(1);
            return answerSingle(answer([x, y], Math.pow(x, y)));
        });
        table.__libm_sse2_sqrt_precise = entry(()=>{
            const x = xmmDouble(0);
            return answerDouble(answer([x], Math.sqrt(x)));
        });
        // sin and cos in the guest: the x87 form's code behind a head that
        // takes XMM0 to it and its answer back (`xmmEntry`); a call it hands
        // over is answered as the cdecl function answers it, errno and all.
        for (const name of /** @type {const} */ (['sin', 'cos']))
        {
            const compute = SSE2_UNARY[name];
            const x87 = returningDouble(fpu, `double ${name}(double x)`, args=>{
                const x = doubleArg(args, 0);
                return answer([x], compute(x));
            });
            table[`__libm_sse2_${name}`] = xmmEntry(guestExport(MATH_CODE[name], x87),
                table[`__libm_sse2_${name}`]);
        }
        for (const name of SSE2_PRECISE)
        {
            table[`_libm_sse2_${name}_precise`] = table[`__libm_sse2_${name}`];
        }
        table._libm_sse2_sqrt_precise = table.__libm_sse2_sqrt_precise;
    }
    return table;
}
