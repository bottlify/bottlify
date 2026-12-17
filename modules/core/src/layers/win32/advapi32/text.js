/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * IsTextUnicode's tests: whether a buffer reads as UTF-16 rather than as
 * text in a code page, judged by what the documentation lists -- each test
 * one bit, passed or not, and a verdict drawn from which groups of them
 * passed.
 *
 * The tests are heuristics and documented as such: a short ANSI string can
 * look like UTF-16 and the other way round, and a caller that cares asks
 * for the individual results through lpiResult. What matters is that the
 * clear cases -- UTF-16 of ASCII text, a byte-order mark, an odd length --
 * come out the way Windows answers them.
 */

export const IS_TEXT_UNICODE_ASCII16 = 0x0001;
export const IS_TEXT_UNICODE_STATISTICS = 0x0002;
export const IS_TEXT_UNICODE_CONTROLS = 0x0004;
export const IS_TEXT_UNICODE_SIGNATURE = 0x0008;
export const IS_TEXT_UNICODE_REVERSE_ASCII16 = 0x0010;
const IS_TEXT_UNICODE_REVERSE_STATISTICS = 0x0020;
const IS_TEXT_UNICODE_REVERSE_CONTROLS = 0x0040;
export const IS_TEXT_UNICODE_REVERSE_SIGNATURE = 0x0080;
export const IS_TEXT_UNICODE_ILLEGAL_CHARS = 0x0100;
export const IS_TEXT_UNICODE_ODD_LENGTH = 0x0200;
export const IS_TEXT_UNICODE_DBCS_LEADBYTE = 0x0400;
export const IS_TEXT_UNICODE_NULL_BYTES = 0x1000;

const UNICODE_MASK = 0x000f;
const REVERSE_MASK = 0x00f0;
const NOT_UNICODE_MASK = 0x0f00;
const NOT_ASCII_MASK = 0xf000;

/** Every test there is: what a caller that passes no lpiResult asks for. */
const ALL_TESTS = UNICODE_MASK | REVERSE_MASK | NOT_UNICODE_MASK | NOT_ASCII_MASK;

/** Only the start of a buffer is looked at, as Windows looks at it: 256 characters. */
const EXAMINED_UNITS = 256;

/** The whitespace and line breaks of UTF-16 text, and the ideographic space. */
const CONTROLS = new Set([0x000d, 0x000a, 0x0009, 0x0020, 0x3000]);

/** @param {number} unit */
const swapped = unit=>((unit & 0xff) << 8 | unit >>> 8) & 0xffff;

/**
 * Runs the tests asked for over a buffer.
 *
 * @param {Uint8Array | import('../../../system/port.js').GuestFields} bytes
 * @param {number} [asked]  The tests to run: lpiResult's value, or all.
 * @returns {{ unicode: boolean, passed: number }}
 *     The verdict, and the tests that passed among those asked.
 */
export function isTextUnicode(bytes, asked = ALL_TESTS){
    const data = bytes instanceof Uint8Array
        ? new DataView(bytes.buffer, bytes.byteOffset, bytes.length) : bytes;
    if (data.byteLength < 2)
    {
        return { unicode: false, passed: 0 };
    }
    let passed = data.byteLength % 2 !== 0 ? IS_TEXT_UNICODE_ODD_LENGTH : 0;
    // The final zero bytes belong to the terminator. Only bytes still
    // inside the text count for the NULL_BYTES test.
    let length = data.byteLength;
    while (length > 0 && data.getUint8(length - 1) === 0)
    {
        length--;
    }
    const count = Math.min(Math.ceil(length / 2), EXAMINED_UNITS);
    let body = 0;
    let narrow = 0;
    let reversed = 0;
    let ascii = true;
    let reverseAscii = true;
    for (let at = 0; at < count; at++)
    {
        const low = data.getUint8(at * 2);
        const hasHigh = at * 2 + 1 < length;
        const high = hasHigh ? data.getUint8(at * 2 + 1) : 0;
        const unit = low | high << 8;
        if (!low || (hasHigh && !high))
        {
            passed |= IS_TEXT_UNICODE_NULL_BYTES;
        }
        if (at === 0 && (unit === 0xfeff || unit === 0xfffe))
        {
            passed |= unit === 0xfeff ? IS_TEXT_UNICODE_SIGNATURE
                : IS_TEXT_UNICODE_REVERSE_SIGNATURE;
            continue;
        }
        body++;
        const reverse = swapped(unit);
        ascii &&= unit < 0x80;
        reverseAscii &&= reverse < 0x80;
        narrow += Number(unit < 0x100);
        reversed += Number(reverse < 0x100);
        if (CONTROLS.has(unit))
        {
            passed |= IS_TEXT_UNICODE_CONTROLS;
        }
        if (CONTROLS.has(reverse))
        {
            passed |= IS_TEXT_UNICODE_REVERSE_CONTROLS;
        }
        if (unit === 0xfffe || unit === 0 || unit === 0x0a0d || unit === 0xffff)
        {
            passed |= IS_TEXT_UNICODE_ILLEGAL_CHARS;
        }
    }
    if (body && ascii)
    {
        passed |= IS_TEXT_UNICODE_ASCII16;
    }
    if (body && reverseAscii)
    {
        passed |= IS_TEXT_UNICODE_REVERSE_ASCII16;
    }
    if (narrow * 2 > body && narrow > reversed)
    {
        passed |= IS_TEXT_UNICODE_STATISTICS;
    }
    if (reversed * 2 > body && reversed > narrow)
    {
        passed |= IS_TEXT_UNICODE_REVERSE_STATISTICS;
    }

    const result = passed & asked;
    const unicode = (result & (REVERSE_MASK | NOT_UNICODE_MASK)) === 0
        && (result & (NOT_ASCII_MASK | UNICODE_MASK)) !== 0;
    return { unicode, passed: result };
}
