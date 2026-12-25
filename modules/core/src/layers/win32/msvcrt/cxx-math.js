/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What `<complex>` and `<random>` call in the C++ library: a number's class,
 * a number scaled by a power of two, and `exp`, `sinh` and `cosh` times a
 * factor, which stay finite where the product does. Neither sets errno.
 */

import { wholeAddress } from '../common/pointers.js';
import { cdecl } from './cdecl.js';
import { doubleArg, readSingle, returningDouble, returningSingle } from './float.js';

/** fpclassify's: an infinity, a NaN, a number, zero. */
const INFINITE = 1;
const NAN = 2;
const NORMAL = -1;
const ZERO = 0;
/** ln 2 in two parts, the first short enough that a whole number of it is exact. */
const LN2_HIGH = 6.93147180369123816490e-01;
const LN2_LOW = 1.90821492927058770002e-10;
/** Exponents past which `_Exp` answers an infinity, or zero, whatever the factor. */
const LARGEST = 1842;
const LARGEST_SINGLE = 229;
const LARGEST_LONG = 29490;

const classOf = (/** @type {number} */ x)=>(Number.isNaN(x) ? NAN : !Number.isFinite(x) ? INFINITE
    : x === 0 ? ZERO : NORMAL);

const BITS = new DataView(new ArrayBuffer(8));
/**
 * A finite number not zero as one from 1 to 2 and a power of two.
 *
 * @param {number} x @returns {{ mantissa: number, exponent: number }}
 */
const split = x=>{
    BITS.setFloat64(0, x);
    const biased = BITS.getUint16(0) >>> 4 & 0x7ff;
    if (biased === 0)
    {
        const { mantissa, exponent } = split(x * 2 ** 64);
        return { mantissa, exponent: exponent - 64 };
    }
    BITS.setUint16(0, BITS.getUint16(0) & 0x800f | 0x3ff0);
    return { mantissa: BITS.getFloat64(0), exponent: biased - 1023 };
};

/** x times 2 to the n, rounded once. @param {number} x @param {number} n */
export const scaled = (x, n)=>{
    if (x === 0 || !Number.isFinite(x))
    {
        return x;
    }
    const { mantissa, exponent } = split(x);
    const power = exponent + n;
    return power > 1023 ? mantissa * Infinity : power >= -1022 ? mantissa * 2 ** power
        : power < -1080 ? mantissa * 0
            // The first step is exact: only the second can round.
            : mantissa * 2 ** -100 * 2 ** (power + 100);
};

/**
 * y times e to the x times 2 to the n.
 *
 * @param {number} x @param {number} y @param {number} n @param {number} largest
 */
export const expScaled = (x, y, n, largest)=>{
    if (y === 0 || x < -largest)
    {
        return 0;
    }
    if (x > largest)
    {
        return Infinity;
    }
    const powers = Number.isNaN(x) ? 0 : Math.round(x / Math.LN2);
    return scaled(y * Math.exp(x - powers * LN2_HIGH - powers * LN2_LOW), powers + n);
};

/**
 * y times the hyperbolic sine of x, or its cosine: a factor of zero stays zero
 * however large x is, and an infinite x has the cosine answer x.
 */
const hyperbolic = (/** @type {number} */ x, /** @type {number} */ y,
    /** @type {boolean} */ sine, /** @type {number} */ largest)=>
{
    if (Number.isNaN(x) || !sine && !Number.isFinite(x))
    {
        return x;
    }
    if (y === 0)
    {
        return sine ? y * Math.sign(x) : y;
    }
    // e to the x alone is past the type before the product is.
    if (Math.abs(x) > (largest === LARGEST_SINGLE ? 80 : 700))
    {
        const half = expScaled(Math.abs(x), y, -1, largest);
        return sine && x < 0 ? -half : half;
    }
    return y * (sine ? Math.sinh(x) : Math.cosh(x));
};

/**
 * @param {Record<string, any>} crt  The C runtime under the library.
 * @param {{ guest: import('../common/guest.js').Guest,
 *     fpu: import('./float.js').FloatHost }} host
 * @returns {Record<string, any>}
 */
export function createCxxMathFunctions(crt, { guest, fpu }){
    /** A number behind a pointer changed, and its new class; one with nothing to scale stays. */
    const inPlace = (/** @type {string} */ sig, /** @type {boolean} */ single,
        /** @type {(x: number, args: number[]) => number} */ change)=>({ ...cdecl(sig, args=>{
        const at = wholeAddress(args[0]);
        const was = single ? guest.f32(at) : guest.f64(at);
        const x = change(was, args);
        const now = single ? Math.fround(x) : x;
        if (!Object.is(now, was))
        {
            single ? guest.setF32(at, now) : guest.setF64(at, now);
        }
        return classOf(now);
    }), noRoom: NAN });

    /** A long double is a double in Visual C++, but for the exponents `_LExp` takes. */
    const exp = (/** @type {number} */ largest)=>inPlace(
        'short _Exp(double *x, double y, long power)', false,
        (x, args)=>expScaled(x, doubleArg(args, 1), args[3] | 0, largest));

    /** @type {Record<string, any>} */
    const table = {
        _Dtest: crt._dtest,
        _FDtest: crt._fdtest,
        _Dscale: inPlace('short _Dscale(double *x, long power)', false,
            (x, args)=>scaled(x, args[1] | 0)),
        _FDscale: inPlace('short _FDscale(float *x, long power)', true,
            (x, args)=>scaled(x, args[1] | 0)),
        _Exp: exp(LARGEST),
        _LExp: exp(LARGEST_LONG),
        _FExp: inPlace('short _FExp(float *x, float y, long power)', true,
            (x, args)=>expScaled(x, readSingle(args, 1), args[2] | 0, LARGEST_SINGLE)),
    };
    for (const name of ['Sinh', 'Cosh'])
    {
        const sine = name === 'Sinh';
        for (const [type, largest] of /** @type {[string, number][]} */ (
            [['', LARGEST], ['L', LARGEST_LONG]]))
        {
            table[`_${type}${name}`] = { noRoom: 0, ...returningDouble(fpu,
                `double _${type}${name}(double x, double y)`, args=>
                    hyperbolic(doubleArg(args, 0), doubleArg(args, 2), sine, largest)) };
        }
        table[`_F${name}`] = { noRoom: 0, ...returningSingle(fpu,
            `float _F${name}(float x, float y)`, args=>
                hyperbolic(readSingle(args, 0), readSingle(args, 1), sine, LARGEST_SINGLE)) };
    }
    table._LDtest = table._Dtest;
    table._LDscale = table._Dscale;
    return table;
}
