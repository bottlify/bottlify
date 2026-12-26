/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Floats as their bits: a single's 32, a half's 16 (IEEE 754 binary32 and
 * binary16), the forms a render state, a shader constant, a texel or a
 * compiled shader keeps them in.
 *
 * Every answer here is the same on every machine. ECMAScript lets a NaN
 * stored into a float32 take any NaN pattern, and x86 and ARM engines differ
 * in its sign, so a NaN is written as the one quiet NaN, positive, at either
 * width - what a compiled shader hashed by a program must be. Powers of two
 * come from a table made by doubling rather than from `**`, which ECMAScript
 * leaves implementation-approximated.
 */

const scratch = new DataView(new ArrayBuffer(4));

/** The single's quiet NaN, positive. */
const NAN32 = 0x7fc00000;

/** The half's quiet NaN, positive. */
const NAN16 = 0x7e00;

/**
 * The bits of the single nearest `value`, rounded to nearest even.
 *
 * @param {number} value
 * @returns {number} a uint32
 */
export function floatBits(value){
    if (Number.isNaN(value))
    {
        return NAN32;
    }
    scratch.setFloat32(0, value, true);
    return scratch.getUint32(0, true);
}

/**
 * The single these bits are.
 *
 * @param {number} bits
 * @returns {number}
 */
export function bitsFloat(bits){
    scratch.setUint32(0, bits >>> 0, true);
    return scratch.getFloat32(0, true);
}

/**
 * The bits of the half nearest `value`, by way of the single nearest it (as a
 * GPU and D3DX convert a float), rounded to nearest even; a magnitude past the
 * largest half is an infinity, one under the smallest subnormal's half a zero
 * of its sign.
 *
 * @param {number} value
 * @returns {number} a uint16
 */
export function toHalf(value){
    if (Number.isNaN(value))
    {
        return NAN16;
    }
    const bits = floatBits(value);
    const sign = bits >>> 16 & 0x8000;
    const exponent = (bits >>> 23 & 0xff) - 127 + 15;
    if (exponent >= 0x1f)
    {
        return sign | 0x7c00;
    }
    // The half's significand with its hidden bit, and how far it moves down:
    // thirteen bits for a normal half, more for a subnormal one.
    const shift = exponent <= 0 ? 14 - exponent : 13;
    if (shift > 24)
    {
        return sign;
    }
    const full = bits & 0x7fffff | 0x800000;
    const kept = full >>> shift;
    const rest = full & (1 << shift) - 1;
    const middle = 1 << shift - 1;
    const rounded = kept + (rest > middle || rest === middle && (kept & 1) !== 0 ? 1 : 0);
    // A normal half adds its exponent over the hidden bit; a rounding that
    // carries out of the significand moves into the exponent, the largest
    // half into an infinity.
    return sign | (exponent <= 0 ? rounded : (exponent - 1 << 10) + rounded);
}

/** 2 ** (k - 24) for k of 0 to 30, by doubling: exact everywhere. */
const SCALE = Array.from({ length: 31 }, (unused, k)=>k).map(k=>{
    let scale = 1 / 16777216;
    for (let step = 0; step < k; step++)
    {
        scale *= 2;
    }
    return scale;
});

/**
 * The value of a half's bits (the low sixteen of `bits`).
 *
 * @param {number} bits
 * @returns {number}
 */
export function fromHalf(bits){
    const sign = bits & 0x8000 ? -1 : 1;
    const exponent = bits >>> 10 & 0x1f;
    const mantissa = bits & 0x3ff;
    if (exponent === 0x1f)
    {
        return mantissa ? NaN : sign * Infinity;
    }
    return exponent === 0 ? sign * mantissa * SCALE[0]
        : sign * (1024 + mantissa) * SCALE[exponent - 1];
}

/** Each array of floats seen here, as words over the same bytes. @type {WeakMap<Float32Array, Int32Array>} */
const words = new WeakMap();

/**
 * The words of an array of floats, over its own bytes, made once for it: for a copy or a compare
 * of a few that is to keep their bits.
 *
 * @param {Float32Array} floats @returns {Int32Array}
 */
export function wordsOf(floats){
    let over = words.get(floats);
    if (over === undefined)
    {
        over = new Int32Array(floats.buffer, floats.byteOffset, floats.length);
        words.set(floats, over);
    }
    return over;
}

/**
 * Floats copied and not computed with: by their bits, which no number is made of on the way.
 * A program keeps integers and colours in floats, and a NaN's bits do not outlive a JavaScript
 * number: Safari's engine makes them all 0x7fc00000, V8 sets the quiet one. From plain numbers,
 * each as the float nearest it.
 *
 * @param {Float32Array} to @param {number} at
 * @param {ArrayLike<number>} from @param {number} [start] @param {number} [count]
 */
export function copyFloats(to, at, from, start = 0, count = from.length - start){
    if (start === 0 && count === from.length)
    {
        to.set(from, at);
        return;
    }
    const exact = from instanceof Float32Array;
    const into = exact ? wordsOf(to) : to;
    const given = exact ? wordsOf(from) : from;
    for (let k = 0; k < count; k++)
    {
        into[at + k] = given[start + k];
    }
}

/**
 * The same, answering whether it wrote another value than was there, a NaN counted as another: a
 * program sets much of what it draws with to what it was.
 *
 * @param {Float32Array} to @param {number} at
 * @param {ArrayLike<number>} from @param {number} count
 */
export function putFloats(to, at, from, count){
    let k = 0;
    // As numbers, a zero by its sign too: a look at the words costs a search for them.
    while (k < count && to[at + k] === from[k]
        && (from[k] !== 0 || Object.is(to[at + k], from[k])))
    {
        k++;
    }
    if (k === count)
    {
        return false;
    }
    copyFloats(to, at, from, 0, count);
    return true;
}

/** Whether two arrays of floats hold the same bits. @param {Float32Array} a @param {Float32Array} b */
export function sameFloats(a, b){
    const one = wordsOf(a);
    const other = wordsOf(b);
    if (one.length !== other.length)
    {
        return false;
    }
    for (let k = 0; k < one.length; k++)
    {
        if (one[k] !== other[k])
        {
            return false;
        }
    }
    return true;
}
