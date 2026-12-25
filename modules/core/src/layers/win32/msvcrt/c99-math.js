/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * C99's maths that is arithmetic of its own rather than a function JavaScript has: remainders and
 * scaling, which are exact, and the error and gamma functions, which are series. The series are
 * within some twenty units of the last place; `lgamma` near its zeros at 1 and 2 is so in
 * absolute terms only.
 */

/** A finite double other than zero as its magnitude in [1, 2) and its exponent. @param {number} x */
function split(x){
    let exponent = 0;
    let magnitude = Math.abs(x);
    if (magnitude < 2 ** -1022)
    {
        magnitude *= 2 ** 64;
        exponent = -64;
    }
    BITS.setFloat64(0, magnitude);
    const biased = BITS.getUint16(0) >>> 4;
    BITS.setUint16(0, BITS.getUint16(0) & 0xf | 1023 << 4);
    return { magnitude: BITS.getFloat64(0), exponent: exponent + biased - 1023 };
}

const BITS = new DataView(new ArrayBuffer(8));

/** x times two to the `power`, rounded once, a subnormal answer too. */
export function scaled(/** @type {number} */ x, /** @type {number} */ power){
    if (x === 0 || !Number.isFinite(x))
    {
        return x;
    }
    const { magnitude, exponent } = split(x);
    const to = Math.max(-1100, Math.min(1100, exponent + power));
    const value = to > 1023 ? Infinity : to >= -1022 ? magnitude * 2 ** to
        : magnitude * 2 ** -1022 * 2 ** (to + 1022);
    return x < 0 ? -value : value;
}

/**
 * The remainder by the integer nearest the quotient, the even one of two as near, and that
 * integer's low three bits with the quotient's sign. Exact.
 *
 * @param {number} x @param {number} y
 */
export function remainderOf(x, y){
    if (Number.isNaN(x) || Number.isNaN(y) || y === 0 || !Number.isFinite(x))
    {
        return { value: NaN, quotient: 0 };
    }
    const by = Math.abs(y);
    // Past the largest double a multiple is Infinity, which leaves x as it is.
    let left = Math.abs(x) % (8 * by);
    let quotient = 0;
    for (const times of [4, 2, 1])
    {
        if (left >= times * by)
        {
            left -= times * by;
            quotient += times;
        }
    }
    const twice = 2 * left;
    if (twice > by || twice === by && quotient % 2 === 1)
    {
        left -= by;
        quotient = quotient + 1 & 7;
    }
    return { value: x < 0 || Object.is(x, -0) ? -left : left,
        quotient: x < 0 === y < 0 ? quotient : -quotient };
}

/** e to minus x squared: the square's rounding, which its size would make many units, put back. */
function gaussian(/** @type {number} */ x){
    const head = Math.fround(x);
    return Math.exp(-head * head) * Math.exp((head - x) * (head + x));
}

/** erfc of a half and up, by its continued fraction, from far enough down for the smallest of them. */
function tailOf(/** @type {number} */ x){
    let fraction = x;
    for (let term = Math.ceil(20 + 200 / (x * x)); term > 0; term--)
    {
        fraction = x + term / 2 / fraction;
    }
    return gaussian(x) / (fraction * Math.sqrt(Math.PI));
}

/** erf(x) for |x| below 2, by the series of positive terms. */
function erfSeries(/** @type {number} */ x){
    let sum = 1;
    for (let term = 1, n = 1; term > sum * 1e-17; n++)
    {
        term *= 2 * x * x / (2 * n + 1);
        sum += term;
    }
    return 2 * x * gaussian(x) / Math.sqrt(Math.PI) * sum;
}

export function erf(/** @type {number} */ x){
    if (Math.abs(x) < 2 || Number.isNaN(x))
    {
        return x === 0 || Number.isNaN(x) ? x : erfSeries(x);
    }
    const near = Math.abs(x) > 6 ? 1 : 1 - tailOf(Math.abs(x));
    return x < 0 ? -near : near;
}

export function erfc(/** @type {number} */ x){
    if (Number.isNaN(x))
    {
        return x;
    }
    return x > 28 ? 0 : x >= 0.5 ? tailOf(x) : 1 - erf(x);
}

/** Stirling's series of a logarithm of gamma, past its leading terms. */
const STIRLING = [1 / 12, -1 / 360, 1 / 1260, -1 / 1680, 1 / 1188, -691 / 360360, 1 / 156];
const SERIES_FROM = 12;
function stirlingTail(/** @type {number} */ x){
    const square = 1 / (x * x);
    return STIRLING.reduceRight((sum, term)=>sum * square + term, 0) / x;
}

/** The sine of pi times x, x reduced first, which is exact. */
function sineOfPi(/** @type {number} */ x){
    const turn = x % 2;
    const half = Math.abs(turn) > 1 ? turn - 2 * Math.sign(turn) : turn;
    return Math.sin(Math.PI * (Math.abs(half) > 0.5 ? Math.sign(half) - half : half));
}

/** Gamma of a positive x: an integer's product, or the series from SERIES_FROM up. */
function gammaAbove(/** @type {number} */ x){
    let at = x;
    let below = 1;
    if (Number.isInteger(x) && x <= 23)
    {
        while (at > 1)
        {
            below *= --at;
        }
        return below;
    }
    for (; at < SERIES_FROM; at++)
    {
        below *= at;
    }
    // The power in two halves: whole, it is past the largest double before gamma is.
    const half = at ** ((at - 0.5) / 2);
    return half * Math.exp(-at) * half * Math.sqrt(2 * Math.PI) * Math.exp(stirlingTail(at))
        / below;
}

export function tgamma(/** @type {number} */ x){
    if (Number.isNaN(x) || x === Infinity)
    {
        return x;
    }
    if (Math.abs(x) < 2 ** -1022)
    {
        return 1 / x;
    }
    if (x < 0 && (Number.isInteger(x) || x === -Infinity))
    {
        return NaN;
    }
    if (x > 172)
    {
        return Infinity;
    }
    // Below zero by the reflection, of gamma at -x: 1 - x would round.
    return x > 0 ? gammaAbove(x) : x < -184 ? 0 * sineOfPi(x)
        : x > -170 ? -Math.PI / (x * sineOfPi(x)) / gammaAbove(-x)
            : Math.sign(sineOfPi(x)) * Math.exp(lgamma(x));
}

/**
 * The logarithm of gamma's magnitude; infinite at zero and the negative integers.
 *
 * @param {number} x @returns {number}
 */
export function lgamma(x){
    if (Number.isNaN(x) || !Number.isFinite(x) || x <= 0 && Number.isInteger(x))
    {
        return Number.isNaN(x) ? x : Infinity;
    }
    if (x < 0)
    {
        return Math.log(Math.PI / Math.abs(x * sineOfPi(x))) - lgamma(-x);
    }
    return x < SERIES_FROM ? Math.log(gammaAbove(x))
        : (x - 0.5) * (Math.log(x) - 1) + (0.5 * Math.log(2 * Math.PI) - 0.5) + stirlingTail(x);
}

/**
 * The next double, or the next float, from x toward y.
 *
 * @param {number} x @param {number} y @param {boolean} single
 */
export function nextToward(x, y, single){
    if (Number.isNaN(x) || Number.isNaN(y))
    {
        return x + y;
    }
    if (x === y)
    {
        return y;
    }
    if (x === 0)
    {
        return Math.sign(y) * (single ? 2 ** -149 : Number.MIN_VALUE);
    }
    const away = y > x === x > 0 ? 1 : -1;
    if (single)
    {
        BITS.setFloat32(0, x);
        BITS.setInt32(0, BITS.getInt32(0) + away);
        return BITS.getFloat32(0);
    }
    BITS.setFloat64(0, x);
    BITS.setBigInt64(0, BITS.getBigInt64(0) + BigInt(away));
    return BITS.getFloat64(0);
}
