/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Values as JSON would keep them - numbers, text, lists and records of them -
 * written as bytes and read back where they lie, with no text to parse: what
 * a kept function's formation proof holds. An integer is zigzag LEB128 - a 64-bit
 * program's address past 4 GiB as exactly as a block's exit code - and a list
 * of integers has one tag for all.
 */

import { decodeText } from './text.js';

/** The text encoder the run cache's records share, made once. */
const encoder = new TextEncoder();

/** The tags of the values written (`Writer.value`). */
const INT = 0;
const FLOAT = 1;
const TEXT = 2;
const LIST = 3;
const RECORD = 4;
const INTS = 5;
const NULL = 6;
const FALSE = 7;
const TRUE = 8;

const float = new Float64Array(1);
const floatBytes = new Uint8Array(float.buffer);

/** An integer zigzag stays exact under 2 ** 53. @param {unknown} value */
const isInt = value=>Number.isInteger(value) && Math.abs(/** @type {number} */ (value)) < 2 ** 52
    && !Object.is(value, -0);

/** The same walk sizes a reservation, fills it or compares a competing keep. */
export class Writer {
    /** @param {Uint8Array} [bytes] @param {number} [at] @param {boolean} [compare] */
    constructor(bytes, at = 0, compare = false){
        this.bytes = bytes;
        this.at = at;
        this.compare = compare;
        this.same = true;
    }

    /** @param {number} value */
    byte(value){
        if (this.bytes)
        {
            if (this.compare)
            {
                this.same &&= this.bytes[this.at] === value;
            }
            else
            {
                this.bytes[this.at] = value;
            }
        }
        this.at++;
    }

    /** @param {Uint8Array} part */
    raw(part){
        if (this.bytes)
        {
            if (this.compare)
            {
                for (let i = 0; this.same && i < part.length; i++)
                {
                    this.same = this.bytes[this.at + i] === part[i];
                }
            }
            else
            {
                this.bytes.set(part, this.at);
            }
        }
        this.at += part.length;
    }

    /** @param {number} value */
    uint(value){
        for (; value >= 128; value = Math.floor(value / 128))
        {
            this.byte(value % 128 | 0x80);
        }
        this.byte(value);
    }

    /** @param {number} value */
    int(value){
        this.uint(value < 0 ? -2 * value - 1 : 2 * value);
    }

    /** @param {string} text @param {boolean} [prefix] */
    text(text, prefix = true){
        let i = 0;
        while (i < text.length && text.charCodeAt(i) < 128)
        {
            i++;
        }
        if (i !== text.length)
        {
            const bytes = encoder.encode(text);
            if (prefix)
            {
                this.uint(bytes.length);
            }
            this.raw(bytes);
            return;
        }
        if (prefix)
        {
            this.uint(text.length);
        }
        for (i = 0; i < text.length; i++)
        {
            this.byte(text.charCodeAt(i));
        }
    }

    /** @param {ArrayLike<unknown>} list */
    list(list){
        let ints = list.length > 0;
        for (let i = 0; ints && i < list.length; i++)
        {
            ints = isInt(list[i]);
        }
        this.byte(ints ? INTS : LIST);
        this.int(list.length);
        for (let i = 0; i < list.length; i++)
        {
            if (ints)
            {
                this.int(/** @type {number} */ (list[i]));
            }
            else
            {
                this.value(list[i]);
            }
        }
    }

    /** @param {unknown} value */
    value(value){
        if (typeof value === 'number')
        {
            if (isInt(value))
            {
                this.byte(INT);
                this.int(value);
                return;
            }
            this.byte(FLOAT);
            float[0] = value;
            this.raw(floatBytes);
        }
        else if (typeof value === 'string')
        {
            this.byte(TEXT);
            this.text(value);
        }
        else if (typeof value === 'boolean')
        {
            this.byte(value ? TRUE : FALSE);
        }
        else if (value === null || value === undefined)
        {
            this.byte(NULL);
        }
        else if (Array.isArray(value))
        {
            this.list(value);
        }
        else if (typeof value === 'object')
        {
            // The length precedes the fields. Walk the plain record twice so
            // sizing, comparison and writing need no array of name/value pairs.
            const record = /** @type {Record<string, unknown>} */ (value);
            let count = 0;
            for (const name in record)
            {
                if (Object.hasOwn(record, name) && record[name] !== undefined)
                {
                    count++;
                }
            }
            this.byte(RECORD);
            this.int(count);
            for (const name in record)
            {
                if (Object.hasOwn(record, name) && record[name] !== undefined)
                {
                    this.text(name);
                    this.value(record[name]);
                }
            }
        }
        else
        {
            throw new TypeError(`values: a ${typeof value} has no form here`);
        }
    }
}

export class Reader {
    /** @param {Uint8Array} bytes @param {number} at @param {number} end */
    constructor(bytes, at, end){
        this.bytes = bytes;
        this.at = at;
        this.end = end;
    }

    uint(){
        let n = 0;
        for (let scale = 1; this.at < this.end && scale <= 2 ** 49; scale *= 128)
        {
            const byte = this.bytes[this.at++];
            n += scale * (byte & 127);
            if (byte < 128)
            {
                return n;
            }
        }
        throw new RangeError('values: invalid number');
    }

    length(){
        const n = this.uint();
        if (n > this.end - this.at)
        {
            throw new RangeError('values: invalid range');
        }
        return n;
    }

    int(){
        const n = this.uint();
        return n % 2 ? -(n + 1) / 2 : n / 2;
    }

    text(){
        const length = this.length();
        const at = this.at;
        this.at += length;
        return decodeText(this.bytes.subarray(at, this.at));
    }

    /** @returns {any} */
    value(){
        const tag = this.bytes[this.at++];
        switch (tag)
        {
            case INT: return this.int();
            case FLOAT: {
                if (this.at + 8 > this.end)
                {
                    throw new RangeError('values: short float');
                }
                for (let i = 0; i < 8; i++)
                {
                    floatBytes[i] = this.bytes[this.at++];
                }
                return float[0];
            }
            case TEXT: return this.text();
            case NULL: return null;
            case FALSE: return false;
            case TRUE: return true;
            case INTS: case LIST: {
                const length = this.int();
                if (length > this.end - this.at)
                {
                    throw new RangeError('values: a list longer than its bytes');
                }
                const list = new Array(length);
                for (let i = 0; i < list.length; i++)
                {
                    list[i] = tag === INTS ? this.int() : this.value();
                }
                return list;
            }
            case RECORD: {
                /** @type {Record<string, any>} */
                const record = {};
                for (let count = this.int(); count > 0; count--)
                {
                    record[this.text()] = this.value();
                }
                return record;
            }
            default: throw new Error(`values: a value has an unknown tag ${tag}`);
        }
    }
}

/** @param {Uint8Array} bytes @param {number} at */
export function valueAt(bytes, at){
    return new Reader(bytes, at, bytes.length).value();
}

/** @param {unknown} value @param {Uint8Array} [reused]  an earlier answer's, written over
 *     where the value fits its buffer */
export function valueBytes(value, reused){
    const size = new Writer();
    size.value(value);
    const bytes = reused && size.at <= reused.buffer.byteLength
        ? new Uint8Array(reused.buffer, 0, size.at) : new Uint8Array(size.at);
    new Writer(bytes).value(value);
    return bytes;
}

/** Absent lists and empty ones differ. Compare the same bytes the writer produces.
 * @param {Uint8Array} bytes @param {number} at @param {unknown} value */
export function matchNumbers(bytes, at, value){
    const check = new Writer(bytes, at, true);
    check.value(value);
    return check.same ? check.at : -1;
}
