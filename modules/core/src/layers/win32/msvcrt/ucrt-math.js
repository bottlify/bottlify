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
import { modffEntry } from './math.js';
import { scanStandardDecimal } from './convert.js';
import { EDOM, ERANGE } from './globals.js';
import { wholeAddress } from '../common/pointers.js';
import { answeringQuad, cdecl } from './cdecl.js';
import { erf, erfc, lgamma, nextToward, remainderOf, scaled, tgamma } from './c99-math.js';
import { createEnvironmentFunctions } from './fenv.js';
import { partsOf, signed } from '../../../system/signature.js';

/**
 * @typedef {Object} UcrtMathHost
 * @property {import('./float.js').FloatHost} fpu
 * @property {(code: number) => void} errno
 * @property {import('../common/guest.js').Guest} guest
 * @property {typeof import('./fenv.js').PLAIN_ENVIRONMENT} [environment]  How its `fenv_t` lies.
 * @property {(values: Record<string, number>) => void} [setRegisters]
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
    erf, erfc, lgamma, tgamma,
    logb: (/** @type {number} */ x)=>(x === 0 ? -Infinity : Number.isFinite(x) ? exponentOf(x)
        : Math.abs(x)),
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
    const a = parts(x);
    const b = parts(y);
    const c = parts(z);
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

/** Of two too, errno told: the positive difference, and the remainder by the nearest quotient. */
const ANSWERED_BINARY = {
    fdim: (/** @type {number} */ x, /** @type {number} */ y)=>(x <= y ? 0 : x - y),
    remainder: (/** @type {number} */ x, /** @type {number} */ y)=>remainderOf(x, y).value,
};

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
            return answer([x], Math.fround(compute(x)));
        });
    }
    for (const [name, compute] of Object.entries(ANSWERED_BINARY))
    {
        table[name] = returningDouble(fpu, `double ${name}(double x, double y)`, args=>{
            const x = doubleArg(args, 0);
            const y = doubleArg(args, 2);
            return answer([x, y], compute(x, y));
        });
        table[`${name}f`] = returningSingle(fpu, `float ${name}f(float x, float y)`, args=>{
            const x = readSingle(args, 0);
            const y = readSingle(args, 1);
            return answer([x, y], Math.fround(compute(x, y)));
        });
    }
    for (const [name, compute] of Object.entries(BINARY))
    {
        table[name] = returningDouble(fpu, `double ${name}(double x, double y)`, args=>
            compute(doubleArg(args, 0), doubleArg(args, 2)));
        table[`${name}f`] = returningSingle(fpu, `float ${name}f(float x, float y)`, args=>
            compute(readSingle(args, 0), readSingle(args, 1)));
    }

    table.modff = modffEntry({ fpu, guest: host.guest });

    /** @param {number} x @param {number} y @param {number} out */
    const remainderInto = (x, y, out)=>{
        const { value, quotient } = remainderOf(x, y);
        host.guest.set32(out, quotient);
        return answer([x, y], value);
    };
    table.remquo = returningDouble(fpu, 'double remquo(double x, double y, int *quo)',
        args=>remainderInto(doubleArg(args, 0), doubleArg(args, 2), args[4]));
    table.remquof = returningSingle(fpu, 'float remquof(float x, float y, int *quo)',
        args=>remainderInto(readSingle(args, 0), readSingle(args, 1), args[2]));

    for (const name of ['scalbn', 'scalbln'])
    {
        const type = name === 'scalbn' ? 'int' : 'long';
        table[name] = returningDouble(fpu, `double ${name}(double x, ${type} exp)`, args=>{
            const x = doubleArg(args, 0);
            return answer([x], scaled(x, args[2] | 0));
        });
        table[`${name}f`] = returningSingle(fpu, `float ${name}f(float x, ${type} exp)`, args=>{
            const x = readSingle(args, 0);
            return answer([x], Math.fround(scaled(x, args[1] | 0)));
        });
    }

    /**
     * nextafter's and nexttoward's step, ERANGE where it lands on zero, a subnormal or, from a
     * finite number, an infinity (Wine's msvcr120 test_nexttoward).
     *
     * @param {number} x @param {number} y @param {boolean} single
     */
    const step = (x, y, single)=>{
        const next = nextToward(x, y, single);
        const least = single ? 2 ** -126 : 2 ** -1022;
        if (Number.isFinite(x) && !Number.isNaN(next)
            && (Math.abs(next) < least || !Number.isFinite(next)))
        {
            host.errno(ERANGE);
        }
        return next;
    };
    for (const name of ['nextafter', 'nexttoward'])
    {
        table[name] = returningDouble(fpu, `double ${name}(double x, double y)`,
            args=>step(doubleArg(args, 0), doubleArg(args, 2), false));
    }
    table.nextafterf = returningSingle(fpu, 'float nextafterf(float x, float y)',
        args=>step(readSingle(args, 0), readSingle(args, 1), true));
    // The direction is a long double, which keeps what a float would round to x.
    table.nexttowardf = returningSingle(fpu, 'float nexttowardf(float x, double y)',
        args=>step(readSingle(args, 0), doubleArg(args, 1), true));
    table.nan = returningDouble(fpu, 'double nan(const char *input)', ()=>NaN);
    table.nanf = returningSingle(fpu, 'float nanf(const char *input)', ()=>NaN);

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

    const answerQuad = answeringQuad(host);
    /** @param {string} sig @param {(args: number[]) => any} handler */
    const whole = (sig, handler)=>cdecl(sig, handler, 0);
    /** A rounded value as a 64-bit integer; 0 with EDOM for one it does not hold. */
    const toQuad = (/** @type {number} */ rounded)=>{
        if (!(rounded >= -(2 ** 63) && rounded < 2 ** 63))
        {
            host.errno(EDOM);
            return answerQuad(0n);
        }
        return answerQuad(BigInt(rounded));
    };
    const toLong = (/** @type {number} */ rounded)=>{
        if (!(rounded >= -(2 ** 31) && rounded < 2 ** 31))
        {
            host.errno(EDOM);
            return 0;
        }
        return rounded | 0;
    };
    table.lround = whole('long lround(double x)', args=>toLong(roundAway(doubleArg(args, 0))));
    table.lroundf = whole('long lroundf(float x)', args=>toLong(roundAway(readSingle(args, 0))));
    table.lrint = whole('long lrint(double x)', args=>toLong(roundAsSet(doubleArg(args, 0))));
    table.lrintf = whole('long lrintf(float x)', args=>toLong(roundAsSet(readSingle(args, 0))));
    table.llrint = whole('long long llrint(double x)',
        args=>toQuad(roundAsSet(doubleArg(args, 0))));
    table.llrintf = whole('long long llrintf(float x)',
        args=>toQuad(roundAsSet(readSingle(args, 0))));
    table.llround = whole('long long llround(double x)',
        args=>toQuad(roundAway(doubleArg(args, 0))));
    table.llroundf = whole('long long llroundf(float x)',
        args=>toQuad(roundAway(readSingle(args, 0))));
    Object.assign(table, createEnvironmentFunctions(host));

    /**
     * strtod's reading, rounded to a float, ERANGE for one past a float's range.
     *
     * @param {(at: number, limit: number) => string} read @param {1 | 2} unit
     */
    const singleRead = (read, unit)=>(/** @type {number[]} */ [text, end])=>{
        const scanned = wholeAddress(text) === 0 ? null
            : scanStandardDecimal(read(text, 1024));
        if (wholeAddress(end) !== 0)
        {
            host.guest.setPtr(end, scanned ? text + scanned.end * unit : text);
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
    };
    table.strtof = returningSingle(fpu, 'float strtof(const char *str, char **end)',
        singleRead(host.guest.cstr, 1));
    table.wcstof = returningSingle(fpu, 'float wcstof(const wchar_t *str, wchar_t **end)',
        singleRead(host.guest.wstr, 2));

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
        table[name] = guestEntry(inGuestMath[name], MATH_CODE[name],
            { fpu, signs: name.startsWith('copysign') }, table[name]);
    }

    const memory = { guest: host.guest };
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
