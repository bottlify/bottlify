/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A table keyed by a plain value - a description of numbers, strings,
 * booleans, null, arrays and plain objects - by its content, as a key made
 * with `JSON.stringify` was, without the string: the value's 32-bit hash
 * picks a bucket of a Map keyed by number, and the bucket's keys are compared
 * field by field. A state's description was turned into a JSON string every
 * time it was asked for, a string as long as the description, made and
 * thrown away per call (check-crossings.mjs).
 *
 * Equality is JSON's, so a table keyed this way finds what the string found
 * and nothing else: an object's fields in their order, a field holding
 * `undefined` (or a function) left out, an array's `undefined` read as
 * `null`, a number that is not finite equal to `null`, and -0 equal to 0.
 */

import { FNV_OFFSET, FNV_PRIME } from './hash.js';

/** The two halves of a number's bits, read without a buffer per call. */
const FLOAT = new Float64Array(1);
const HALVES = new Uint32Array(FLOAT.buffer);

/** Tags mixed in before each part, so `[1]` and `{ 0: 1 }`, `"1"` and `1` part. */
const TAG = {
    NULL: 1, FALSE: 2, TRUE: 3, NUMBER: 4, STRING: 5, ARRAY: 6, OBJECT: 7, END: 8, NONE: 9,
};

/**
 * Whether JSON leaves the value out where an object holds it.
 *
 * @param {unknown} value
 */
const omitted = value=>value === undefined || typeof value === 'function'
    || typeof value === 'symbol';

/**
 * The hash being made, carried here rather than passed and answered: the browser's small
 * integers are 31 bits, so a 32-bit hash handed across a call was a number made on the heap
 * at every part, signed or not.
 */
const LANE = new Int32Array(1);

/** @param {number} unit */
const mix = unit=>{
    LANE[0] = Math.imul(LANE[0] ^ unit, FNV_PRIME);
};

/** @param {string} text */
const mixText = text=>{
    let h = LANE[0];
    for (let at = 0; at < text.length; at++)
    {
        h = Math.imul(h ^ text.charCodeAt(at), FNV_PRIME);
    }
    LANE[0] = h;
};

/**
 * The value's hash: equal values (`sameValue`) hash the same.
 *
 * @param {unknown} value
 * @returns {number} unsigned
 */
export function hashOf(value){
    hashInto(value);
    return LANE[0] >>> 0;
}

/**
 * `hashOf`'s low 30 bits, a small integer: the key of a bucket.
 * @param {unknown} value
 */
const bucketOf = value=>{
    hashInto(value);
    return LANE[0] & 0x3fffffff;
};

/** The value's hash, into `LANE`. @param {unknown} value */
const hashInto = value=>{
    LANE[0] = FNV_OFFSET;
    // Alone, a value JSON leaves out has no text at all, which is not "null".
    if (omitted(value))
    {
        mix(TAG.NONE);
        return;
    }
    mixPart(value);
};

/**
 * A value's part of the hash, mixed into `LANE`, where JSON writes one it leaves out as null.
 *
 * @param {unknown} value
 */
function mixPart(value){
    if (value === null || omitted(value) || (typeof value === 'number' && !Number.isFinite(value)))
    {
        mix(TAG.NULL);
        return;
    }
    switch (typeof value)
    {
        case 'boolean':
            mix(value ? TAG.TRUE : TAG.FALSE);
            return;
        case 'number':
            // 0 and -0 are one value, as JSON writes both "0".
            FLOAT[0] = value === 0 ? 0 : value;
            mix(TAG.NUMBER);
            mix(HALVES[0]);
            mix(HALVES[1]);
            return;
        case 'string':
            mix(TAG.STRING);
            mixText(value);
            return;
        case 'bigint':
            throw new TypeError('a BigInt has no JSON value to key a table by');
        default:
            break;
    }
    if (Array.isArray(value))
    {
        mix(TAG.ARRAY);
        for (let at = 0; at < value.length; at++)
        {
            mixPart(value[at]);
        }
        mix(TAG.END);
        return;
    }
    mix(TAG.OBJECT);
    const object = /** @type {Record<string, unknown>} */ (value);
    for (const name in object)
    {
        if (Object.hasOwn(object, name) && !omitted(object[name]))
        {
            mixText(name);
            mixPart(object[name]);
        }
    }
    mix(TAG.END);
}

/**
 * Whether two values are the same value to JSON: `JSON.stringify(a) ===
 * JSON.stringify(b)` for the plain values a key is made of.
 *
 * @param {unknown} a @param {unknown} b
 * @returns {boolean}
 */
export function sameValue(a, b){
    // Alone, a value JSON leaves out has no text at all, which is not "null".
    return omitted(a) || omitted(b) ? omitted(a) && omitted(b) : samePart(a, b);
}

/**
 * Whether two values inside others are the same to JSON.
 *
 * @param {unknown} a @param {unknown} b
 * @returns {boolean}
 */
function samePart(a, b){
    const aNull = a === null || omitted(a) || (typeof a === 'number' && !Number.isFinite(a));
    const bNull = b === null || omitted(b) || (typeof b === 'number' && !Number.isFinite(b));
    if (aNull || bNull)
    {
        return aNull === bNull;
    }
    if (typeof a !== 'object' || typeof b !== 'object')
    {
        // -0 === 0, as JSON has it.
        return a === b;
    }
    if (Array.isArray(a) !== Array.isArray(b))
    {
        return false;
    }
    if (Array.isArray(a) && Array.isArray(b))
    {
        if (a.length !== b.length)
        {
            return false;
        }
        for (let at = 0; at < a.length; at++)
        {
            if (!samePart(a[at], b[at]))
            {
                return false;
            }
        }
        return true;
    }
    const left = /** @type {Record<string, unknown>} */ (a);
    const right = /** @type {Record<string, unknown>} */ (b);
    // The same fields in the same order, each the same: walked side by side
    // without listing either object's names into an array.
    let rightCount = 0;
    for (const name in right)
    {
        if (Object.hasOwn(right, name) && !omitted(right[name]))
        {
            rightCount++;
        }
    }
    let at = 0;
    for (const name in left)
    {
        if (!Object.hasOwn(left, name) || omitted(left[name]))
        {
            continue;
        }
        if (nthField(right, at) !== name || !samePart(left[name], right[name]))
        {
            return false;
        }
        at++;
    }
    return at === rightCount;
}

/**
 * The name of an object's `index`th field JSON writes.
 *
 * @param {Record<string, unknown>} object @param {number} index
 */
function nthField(object, index){
    let at = 0;
    for (const name in object)
    {
        if (Object.hasOwn(object, name) && !omitted(object[name]))
        {
            if (at === index)
            {
                return name;
            }
            at++;
        }
    }
    return undefined;
}

/**
 * A Map from plain values, by content (`sameValue`), to anything. A key is
 * held as it was given, so it must not change while it is in the table.
 *
 * @template V
 */
export class ValueMap {
    /** By hash, the keys and their values one after another. @type {Map<number, unknown[]>} */
    #buckets = new Map();
    #size = 0;

    get size(){
        return this.#size;
    }

    /** @param {unknown} key @returns {V | undefined} */
    get(key){
        const bucket = this.#buckets.get(bucketOf(key));
        if (bucket)
        {
            for (let at = 0; at < bucket.length; at += 2)
            {
                if (sameValue(bucket[at], key))
                {
                    return /** @type {V} */ (bucket[at + 1]);
                }
            }
        }
        return undefined;
    }

    /** @param {unknown} key @param {V} value */
    set(key, value){
        const hash = bucketOf(key);
        const bucket = this.#buckets.get(hash);
        if (!bucket)
        {
            this.#buckets.set(hash, [key, value]);
            this.#size++;
            return this;
        }
        for (let at = 0; at < bucket.length; at += 2)
        {
            if (sameValue(bucket[at], key))
            {
                bucket[at + 1] = value;
                return this;
            }
        }
        bucket.push(key, value);
        this.#size++;
        return this;
    }

    /** @param {unknown} key @returns {boolean} whether it was there */
    delete(key){
        const hash = bucketOf(key);
        const bucket = this.#buckets.get(hash);
        if (!bucket)
        {
            return false;
        }
        for (let at = 0; at < bucket.length; at += 2)
        {
            if (sameValue(bucket[at], key))
            {
                bucket.splice(at, 2);
                if (bucket.length === 0)
                {
                    this.#buckets.delete(hash);
                }
                this.#size--;
                return true;
            }
        }
        return false;
    }
}
