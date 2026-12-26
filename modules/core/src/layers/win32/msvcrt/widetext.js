/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';

/**
 * The Unicode translations a descriptor can be in: `_O_WTEXT`, `_O_U16TEXT`
 * and `_O_U8TEXT`. In each, the program reads and writes UTF-16 and the file
 * keeps it as UTF-16 or as UTF-8, LF as CR LF as in text mode. A file begins
 * with a byte-order mark saying which, and the mark, when there is one,
 * decides how the file is read whichever translation it was opened in.
 */

export const O_WTEXT = 0x10000;
export const O_U16TEXT = 0x20000;
export const O_U8TEXT = 0x40000;
export const O_UNICODE = [O_WTEXT, O_U16TEXT, O_U8TEXT];

const CR = 0x0d;
const LF = 0x0a;
const REPLACEMENT = 0xfffd;

/**
 * How a file keeps the program's UTF-16: as UTF-16LE, as UTF-8, or a byte
 * to a character, which is what `_O_WTEXT` reads a file with no mark as.
 *
 * @typedef {'utf16' | 'utf8' | 'ansi'} Encoding
 */

/** @type {Record<Encoding, number[]>} */
const MARKS = { utf16: [0xff, 0xfe], utf8: [0xef, 0xbb, 0xbf], ansi: [] };

/**
 * How a translation keeps text it writes.
 *
 * @param {number} unicode One of O_UNICODE.
 * @returns {Encoding}
 */
export const encodingOf = unicode=>(unicode === O_U8TEXT ? 'utf8' : 'utf16');

/**
 * How a translation reads a file whose first bytes carry no mark.
 *
 * @param {number} unicode One of O_UNICODE.
 * @returns {Encoding}
 */
export const unmarkedEncodingOf = unicode=>(unicode === O_WTEXT ? 'ansi' : encodingOf(unicode));

/** @param {Encoding} encoding */
export const markOf = encoding=>Uint8Array.from(MARKS[encoding]);

/**
 * The encoding a file's first bytes announce, and the length of the mark.
 *
 * @param {Uint8Array} head
 * @returns {{ encoding: Encoding, length: number } | null}
 */
export function markIn(head){
    for (const encoding of /** @type {Encoding[]} */ (['utf8', 'utf16']))
    {
        const mark = MARKS[encoding];
        if (head.length >= mark.length && mark.every((byte, at)=>head[at] === byte))
        {
            return { encoding, length: mark.length };
        }
    }
    return null;
}

/** @param {number} unit */
const isHigh = unit=>unit >= 0xd800 && unit <= 0xdbff;

/** @param {number} unit */
const isLow = unit=>unit >= 0xdc00 && unit <= 0xdfff;

/**
 * One character translated to the file encoding. Two bytes of input can
 * require four bytes of output (a UTF-16 LF becomes CR LF).
 * @param {Uint8Array} out @param {number} at @param {number} code @param {Encoding} encoding
 */
function encodePoint(out, at, code, encoding){
    if (code === LF)
    {
        out[at++] = CR;
        if (encoding === 'utf16')
        {
            out[at++] = 0;
        }
    }
    if (encoding === 'utf16')
    {
        out[at++] = code;
        out[at++] = code >>> 8;
    }
    else if (encoding === 'ansi' || code < 0x80)
    {
        out[at++] = code > 0xff ? 0x3f : code;
    }
    else if (code < 0x800)
    {
        out[at++] = 0xc0 | code >>> 6;
        out[at++] = 0x80 | code & 0x3f;
    }
    else
    {
        if (code < 0x10000)
        {
            out[at++] = 0xe0 | code >>> 12;
        }
        else
        {
            out[at++] = 0xf0 | code >>> 18;
            out[at++] = 0x80 | code >>> 12 & 0x3f;
        }
        out[at++] = 0x80 | code >>> 6 & 0x3f;
        out[at++] = 0x80 | code & 0x3f;
    }
    return at;
}

/**
 * A synchronous volume write keeps at most one block of translated bytes.
 * Each end is the byte following a complete input unit in that block. A
 * UTF-8 pair shares its end so a partial write counts neither half.
 */
export class TextOutput {
    /** @param {(bytes: Uint8Array) => number} write */
    constructor(write){
        this.write = write;
        this.bytes = new Uint8Array(4096);
        this.ends = new Uint16Array(this.bytes.length);
        /** @type {Encoding} */
        this.encoding = 'ansi';
        this.wide = false;
        this.used = 0;
        this.count = 0;
        this.done = 0;
        this.short = false;
        this.low = -1;
        this.high = -1;
    }

    /** @param {Encoding} encoding @param {boolean} wide */
    begin(encoding, wide){
        this.encoding = encoding;
        this.wide = wide;
        this.used = 0;
        this.count = 0;
        this.done = 0;
        this.short = false;
        this.low = -1;
        this.high = -1;
    }

    /**
     * Room for `length` bytes more taken, the block written now where it lacks it: nothing is
     * written as they are taken then. Each makes two at the most: a line's end of one or two
     * bytes, a unit of three in UTF-8; and what is held back from the bytes before, a few.
     *
     * @param {number} length  half the block at the most
     */
    ready(length){
        if (this.used + 2 * length + 16 > this.bytes.length)
        {
            this.flush();
        }
    }

    flush(){
        if (!this.used || this.short)
        {
            return;
        }
        const stored = this.write(this.bytes.subarray(0, this.used));
        this.short = stored < this.used;
        if (this.short)
        {
            while (this.count && this.ends[this.count - 1] > stored)
            {
                this.count--;
            }
        }
        this.done += this.count * (this.wide ? 2 : 1);
        this.count = 0;
        this.used = 0;
    }

    /** @param {number} code */
    point(code){
        if (this.used + 4 > this.bytes.length)
        {
            this.flush();
        }
        if (!this.short)
        {
            this.used = encodePoint(this.bytes, this.used, code, this.encoding);
            this.ends[this.count++] = this.used;
            if (code > 0xffff)
            {
                this.ends[this.count++] = this.used;
            }
        }
    }

    /** @param {number} value */
    unit(value){
        if (this.encoding !== 'utf8')
        {
            this.point(value);
            return;
        }
        if (this.high !== -1)
        {
            const high = this.high;
            this.high = -1;
            if (isLow(value))
            {
                this.point(0x10000 + (high - 0xd800 << 10) + value - 0xdc00);
                return;
            }
            this.point(REPLACEMENT);
        }
        if (isHigh(value))
        {
            this.high = value;
        }
        else
        {
            this.point(isLow(value) ? REPLACEMENT : value);
        }
    }

    /** @param {Uint8Array} bytes */
    take(bytes){
        if (!this.wide)
        {
            for (let at = 0; at < bytes.length && !this.short; at++)
            {
                this.point(bytes[at]);
            }
            return;
        }
        let at = 0;
        if (this.low !== -1 && bytes.length)
        {
            this.unit(this.low | bytes[at++] << 8);
            this.low = -1;
        }
        while (at + 1 < bytes.length && !this.short)
        {
            this.unit(bytes[at] | bytes[at + 1] << 8);
            at += 2;
        }
        if (at < bytes.length)
        {
            this.low = bytes[at];
        }
    }

    finish(){
        if (this.high !== -1)
        {
            this.point(REPLACEMENT);
        }
        this.flush();
        return this.done;
    }
}

/**
 * One well-formed UTF-8 sequence at `at`: its code point and length, or null
 * for a byte that begins none -- which is U+FFFD and takes that byte alone.
 *
 * @param {Uint8Array} bytes @param {number} at
 */
function utf8At(bytes, at){
    const lead = bytes[at];
    if (lead < 0x80)
    {
        return { code: lead, length: 1 };
    }
    const length = lead >= 0xc2 && lead <= 0xdf ? 2
        : lead >= 0xe0 && lead <= 0xef ? 3
            : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
    if (length === 0 || at + length > bytes.length)
    {
        return null;
    }
    // The second byte's range is narrower after the leads that would
    // otherwise spell an overlong form, a surrogate or a code point past
    // U+10FFFF.
    const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
    const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
    let code = lead & (0x7f >> length);
    for (let next = 1; next < length; next++)
    {
        const byte = bytes[at + next];
        if (byte < (next === 1 ? low : 0x80) || byte > (next === 1 ? high : 0xbf))
        {
            return null;
        }
        code = code << 6 | byte & 0x3f;
    }
    return { code, length };
}

/**
 * File bytes as the UTF-16 units they keep, each with the offset just past
 * the bytes it came from; the two units of one character end at the same
 * offset. An odd byte at the end of UTF-16 is not a unit yet.
 *
 * @param {Uint8Array} bytes @param {Encoding} encoding
 */
export function decodeUnits(bytes, encoding){
    /** @type {number[]} */
    const units = [];
    /** @type {number[]} */
    const ends = [];
    if (encoding === 'utf16')
    {
        for (let at = 0; at + 1 < bytes.length; at += 2)
        {
            units.push(bytes[at] | bytes[at + 1] << 8);
            ends.push(at + 2);
        }
        return { units, ends };
    }
    for (let at = 0; at < bytes.length;)
    {
        const found = encoding === 'ansi'
            ? { code: bytes[at], length: 1 }
            : utf8At(bytes, at) ?? { code: REPLACEMENT, length: 1 };
        at += found.length;
        if (found.code > 0xffff)
        {
            const above = found.code - 0x10000;
            units.push(0xd800 + (above >>> 10), 0xdc00 + (above & 0x3ff));
            ends.push(at, at);
        }
        else
        {
            units.push(found.code);
            ends.push(at);
        }
    }
    return { units, ends };
}

/**
 * The program's UTF-16 in guest bytes, as units.
 *
 * @param {Uint8Array} bytes
 */
export function unitsOf(bytes){
    /** @type {number[]} */
    const units = [];
    for (let at = 0; at + 1 < bytes.length; at += 2)
    {
        units.push(bytes[at] | bytes[at + 1] << 8);
    }
    return units;
}

/** How far a wide string is read, in units, before it is taken as ended. */
export const MAX_WIDE = 1 << 16;

/**
 * The units of a string in guest memory, one or two bytes each, up to its
 * terminator or `limit` of them, whichever comes first -- never a byte past
 * either, each read where it lies: a string that ends just short of where
 * its region does is not read past it, and a count that ends inside an
 * unterminated one is not read past either, as the n-bounded C functions
 * stop there. The address is whole, past 4 GiB in a 64-bit process.
 *
 * @param {import('../common/guest.js').Guest} guest
 * @param {number} pointer @param {1 | 2} unit @param {number} limit
 * @returns {Generator<number>}
 */
export function* unitsAt(guest, pointer, unit, limit){
    const start = wholeAddress(pointer);
    for (let index = 0; index < limit; index++)
    {
        const value = unit === 2 ? guest.u16(start + index * 2) : guest.u8(start + index);
        if (value === 0)
        {
            return;
        }
        yield value;
    }
}

/**
 * A string's UTF-16 units.
 *
 * @param {string} text
 */
export const unitsOfText = text=>Array.from({ length: text.length }, (_, at)=>text.charCodeAt(at));

/**
 * Units as the string they spell, for the console.
 *
 * @param {number[]} units
 */
export function textOfUnits(units){
    let text = '';
    for (let at = 0; at < units.length; at += 0x2000)
    {
        text += String.fromCharCode(...units.slice(at, at + 0x2000));
    }
    return text;
}

/**
 * Up to `limit` units of what `decodeUnits` found, CR LF folded to LF --
 * stopping after the first LF when `line` says so -- and the offset just past
 * what they took. A character's two units go together or not at all.
 *
 * @param {{ units: number[], ends: number[] }} decoded @param {number} limit
 * @param {boolean} [line]
 */
export function foldUnits({ units, ends }, limit, line = false){
    /** @type {number[]} */
    const out = [];
    let consumed = 0;
    for (let at = 0; at < units.length && out.length < limit;)
    {
        if (units[at] === CR && units[at + 1] === LF)
        {
            out.push(LF);
            consumed = ends[at + 1];
            at += 2;
        }
        else
        {
            const whole = at + 1 < units.length && ends[at] === ends[at + 1] ? 2 : 1;
            if (out.length + whole > limit)
            {
                break;
            }
            out.push(...units.slice(at, at + whole));
            consumed = ends[at + whole - 1];
            at += whole;
        }
        if (line && out[out.length - 1] === LF)
        {
            break;
        }
    }
    return { units: out, consumed };
}
