/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Values as JSON would keep them - numbers, text, lists and records of them -
 * written as bytes and read back where they lie, with no text to parse: what
 * a kept function's entry (`kept.js`) holds beside its wasm. An integer is zigzag LEB128 - a 64-bit
 * program's address past 4 GiB as exactly as a block's exit code - and a list
 * of integers has one tag for all.
 */

import { decodeText } from './text.js';

/** The text encoder the run cache's records share, made once. */
export const encoder = new TextEncoder();

/** The tags of the values written (`writeValue`). */
const INT = 0;
const FLOAT = 1;
const TEXT = 2;
const LIST = 3;
const RECORD = 4;
const INTS = 5;
const NULL = 6;
const FALSE = 7;
const TRUE = 8;

/** Where values are written (`writeValue`), from 0 each time. */
let written = new Uint8Array(4096);
let writtenAt = 0;
const float = new Float64Array(1);
const floatBytes = new Uint8Array(float.buffer);

/** @param {number} bytes */
function room(bytes){
    if (writtenAt + bytes > written.length)
    {
        const grown = new Uint8Array(2 * (writtenAt + bytes));
        grown.set(written.subarray(0, writtenAt));
        written = grown;
    }
}

/** An integer zigzag stays exact under 2 ** 53. @param {unknown} value */
const isInt = value=>Number.isInteger(value) && Math.abs(/** @type {number} */ (value)) < 2 ** 52
    && !Object.is(value, -0);

/** @param {number} value */
function writeInt(value){
    room(8);
    let zigzag = value < 0 ? -2 * value - 1 : 2 * value;
    for (; zigzag >= 128; zigzag = Math.floor(zigzag / 128))
    {
        written[writtenAt++] = zigzag % 128 | 0x80;
    }
    written[writtenAt++] = zigzag;
}

/** @param {ArrayLike<unknown>} list */
function writeList(list){
    let ints = list.length > 0;
    for (let i = 0; ints && i < list.length; i++)
    {
        ints = isInt(list[i]);
    }
    room(1);
    written[writtenAt++] = ints ? INTS : LIST;
    writeInt(list.length);
    for (let i = 0; i < list.length; i++)
    {
        if (ints)
        {
            writeInt(/** @type {number} */ (list[i]));
        }
        else
        {
            writeValue(list[i]);
        }
    }
}

/** @param {string} text */
function writeText(text){
    const bytes = encoder.encode(text);
    writeInt(bytes.length);
    room(bytes.length);
    written.set(bytes, writtenAt);
    writtenAt += bytes.length;
}

/**
 * A value as JSON would keep it - numbers, text, lists and records of them -
 * written at `writtenAt`.
 *
 * @param {unknown} value
 */
function writeValue(value){
    room(9);
    if (typeof value === 'number')
    {
        if (isInt(value))
        {
            written[writtenAt++] = INT;
            writeInt(value);
            return;
        }
        written[writtenAt++] = FLOAT;
        float[0] = value;
        written.set(floatBytes, writtenAt);
        writtenAt += 8;
    }
    else if (typeof value === 'string')
    {
        written[writtenAt++] = TEXT;
        writeText(value);
    }
    else if (typeof value === 'boolean')
    {
        written[writtenAt++] = value ? TRUE : FALSE;
    }
    else if (value === null || value === undefined)
    {
        written[writtenAt++] = NULL;
    }
    else if (Array.isArray(value))
    {
        writeList(value);
    }
    else if (typeof value === 'object')
    {
        const fields = Object.entries(value).filter(([, field])=>field !== undefined);
        written[writtenAt++] = RECORD;
        writeInt(fields.length);
        for (const [name, field] of fields)
        {
            writeText(name);
            writeValue(field);
        }
    }
    else
    {
        throw new TypeError(`values: a ${typeof value} has no form here`);
    }
}

const EMPTY = new Uint8Array(0);
/** Where values are read from (`readValue`). @type {Uint8Array} */
let reading = EMPTY;
let readingAt = 0;

function readInt(){
    let zigzag = 0;
    for (let byte = 0x80, scale = 1; byte >= 0x80; scale *= 128)
    {
        byte = reading[readingAt++];
        zigzag += (byte & 0x7f) * scale;
    }
    // In 32 bits by integer steps: a small integer of the engine's, not a boxed double.
    return zigzag < 0x80000000 ? zigzag >>> 1 ^ -(zigzag & 1)
        : zigzag % 2 === 1 ? -(zigzag + 1) / 2 : zigzag / 2;
}

/**
 * Texts met lately, each decoded once: a record's field names and a region's module key
 * come again record after record. The oldest gives way.
 */
const texts = /** @type {{ bytes: Uint8Array, text: string }[]} */ ([]);
const TEXTS_KEPT = 128;
let nextText = 0;

function readText(){
    const length = readInt();
    const at = readingAt;
    readingAt += length;
    for (const known of texts)
    {
        if (known.bytes.length === length && sameAt(known.bytes, at))
        {
            return known.text;
        }
    }
    const bytes = reading.slice(at, readingAt);
    const text = decodeText(bytes);
    texts[nextText] = { bytes, text };
    nextText = (nextText + 1) % TEXTS_KEPT;
    return text;
}

/** @param {Uint8Array} bytes @param {number} at */
function sameAt(bytes, at){
    for (let i = 0; i < bytes.length; i++)
    {
        if (reading[at + i] !== bytes[i])
        {
            return false;
        }
    }
    return true;
}

function readFloat(){
    for (let i = 0; i < 8; i++)
    {
        floatBytes[i] = reading[readingAt++];
    }
    return float[0];
}

/** @returns {any} */
function readValue(){
    const tag = reading[readingAt++];
    switch (tag)
    {
        case INT: return readInt();
        case FLOAT: return readFloat();
        case TEXT: return readText();
        case NULL: return null;
        case FALSE: return false;
        case TRUE: return true;
        case INTS: case LIST: {
            const length = readInt();
            // Each item takes a byte at least: bytes that are no value are refused, not read on.
            if (length > reading.length - readingAt)
            {
                throw new RangeError('values: a list longer than its bytes');
            }
            const list = new Array(length);
            for (let i = 0; i < list.length; i++)
            {
                list[i] = tag === INTS ? readInt() : readValue();
            }
            return list;
        }
        case RECORD: {
            /** @type {Record<string, any>} */
            const record = {};
            for (let count = readInt(); count > 0; count--)
            {
                const name = readText();
                record[name] = readValue();
            }
            return record;
        }
        default: throw new Error(`values: a value has an unknown tag ${tag}`);
    }
}

/**
 * The value written at `at` of `bytes`, read where it lies.
 * @param {Uint8Array} bytes @param {number} at @returns {any}
 */
export function valueAt(bytes, at){
    reading = bytes;
    readingAt = at;
    const value = readValue();
    reading = EMPTY;
    return value;
}

/**
 * A list of numbers written, good until the next value is written: to compare with
 * one written before.
 * @param {ArrayLike<number>} list
 */
export function listBytes(list){
    writtenAt = 0;
    writeList(list);
    return written.subarray(0, writtenAt);
}

/** A value written, in bytes of its own. @param {unknown} value */
export function valueBytes(value){
    writtenAt = 0;
    writeValue(value);
    return written.slice(0, writtenAt);
}

/**
 * Compare nested numeric lists where they lie. An absent list differs from an empty one.
 * @param {unknown} value
 * @returns {boolean}
 */
function sameNumbers(value){
    const tag = reading[readingAt++];
    if (value === undefined)
    {
        return tag === NULL;
    }
    if (typeof value === 'number')
    {
        return tag === INT ? readInt() === value : tag === FLOAT && readFloat() === value;
    }
    if (!Array.isArray(value) || (tag !== LIST && tag !== INTS) || readInt() !== value.length)
    {
        return false;
    }
    for (let i = 0; i < value.length; i++)
    {
        if (tag === INTS ? readInt() !== value[i] : !sameNumbers(value[i]))
        {
            return false;
        }
    }
    return true;
}

/**
 * The offset after a matching value, or -1. No decoded lists escape the loan.
 * @param {Uint8Array} bytes @param {number} at @param {unknown} value
 */
export function matchNumbers(bytes, at, value){
    reading = bytes;
    readingAt = at;
    try
    {
        return sameNumbers(value) && readingAt <= bytes.length ? readingAt : -1;
    }
    finally
    {
        reading = EMPTY;
    }
}
