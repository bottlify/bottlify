/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Text to numbers and back.
 *
 * The parsing half of this file follows one rule that `atoi` is allowed to
 * ignore and these are not: a conversion reports where it stopped. A caller
 * that passes an end pointer is going to carry on reading from there, so the
 * position matters as much as the value -- and the position after a failed
 * conversion is the *start*, not the end, which is how a tokeniser built on
 * `strtol` terminates instead of looping.
 *
 * The printing half writes into storage the caller did not allocate and does
 * not free, so that storage is kept here and reused, exactly as the C library
 * documents. Handing back a fresh allocation each time would leak.
 */

import { doubleArg, returningDouble } from './float.js';
import { EINVAL, ERANGE } from './globals.js';
import { guestEntry } from './guest-code.js';
import * as inGuest from './inguest.js';
import { COMPILED } from './inguest.calls.js';
import { cvtDigits } from './format.js';
import { wholeAddress } from '../common/pointers.js';
import { decimalToExtended, extendedDigits } from './ldouble.js';
import * as inGuestFloat from './inguest-float.js';
import { COMPILED as FLOAT_CODE } from './inguest-float.calls.js';
import * as inGuest64 from './inguest-int64.js';
import { COMPILED as INT64_CODE } from './inguest-int64.calls.js';
import { signed as signedSpec } from '../../../system/signature.js';

/** A double as the first argument, which a 64-bit caller passes in XMM0. */
const DOUBLE_FIRST = Object.freeze({ 0: /** @type {'f64'} */ ('f64') });

const MAX_STRING = 1 << 20;

/** A wide string is read no further than this many bytes: sixty-four thousand units. */
const MAX_WIDE = 1 << 17;

const LONG_MAX = 0x7fffffffn;
const LONG_MIN = -0x80000000n;
const ULONG_MAX = 0xffffffffn;
const INT64_MAX = 0x7fffffffffffffffn;
const INT64_MIN = -0x8000000000000000n;
const UINT64_MAX = 0xffffffffffffffffn;

/** `_atodbl`'s answers for a value out of range, and the least normal double. */
const OVERFLOW = 3;
const UNDERFLOW = 4;
const MIN_NORMAL = 2.2250738585072014e-308;

/** What `isspace` accepts, which is what every conversion skips first. */
const WHITESPACE = ' \t\n\v\f\r';

/** msvcrt sizes its conversion buffer for the longest double it can print. */
const CVT_BUFFER = 349;

/** JavaScript's own formatters refuse more digits than this. */
const MAX_DIGITS = 100;

/** @param {string} character */
function digitValue(character){
    if (character === undefined)
    {
        return -1;
    }
    const code = character.charCodeAt(0);
    if (code >= 0x30 && code <= 0x39)
    {
        return code - 0x30;
    }
    if (code >= 0x61 && code <= 0x7a)
    {
        return code - 0x61 + 10;
    }
    if (code >= 0x41 && code <= 0x5a)
    {
        return code - 0x41 + 10;
    }
    return -1;
}

/** Above the largest magnitude any integer conversion clamps at (2^64). */
const PAST_EVERY_LIMIT = 1n << 72n;

/**
 * The integer scanner behind strtol and strtoul, and scanf's integers.
 *
 * @param {string} text
 * @param {number} requestedBase  Zero means "let the prefix decide".
 * @param {boolean} [zeroBeforeX]  Read "0x" with no hex digit after it as a
 *        zero the x ends, as scanf here does. Without it the "0x" is a prefix
 *        with nothing after it and nothing converts, which is strtol's
 *        reading: Wine's msvcrt test_strtol has "-0x" leave the end pointer
 *        at the start.
 * @returns {{ magnitude: bigint, negative: boolean, end: number } | null}
 *          Null when nothing converted, which is not the same as a zero.
 */
export function scanInteger(text, requestedBase, zeroBeforeX = false, prefix = true){
    let at = 0;
    while (at < text.length && WHITESPACE.includes(text[at]))
    {
        at++;
    }

    let negative = false;
    if (text[at] === '+' || text[at] === '-')
    {
        negative = text[at] === '-';
        at++;
    }

    let base = requestedBase;
    const hexPrefix = text[at] === '0' && (text[at + 1] === 'x' || text[at + 1] === 'X');
    const hexDigitAfter = digitValue(text[at + 2]) >= 0 && digitValue(text[at + 2]) < 16;
    if ((base === 0 || base === 16) && prefix && hexPrefix && (hexDigitAfter || !zeroBeforeX))
    {
        base = 16;
        at += 2;
    }
    else if (base === 0)
    {
        base = text[at] === '0' ? 8 : 10;
    }

    const start = at;
    let magnitude = 0n;
    while (at < text.length)
    {
        const digit = digitValue(text[at]);
        if (digit < 0 || digit >= base)
        {
            break;
        }
        // Past every limit a caller compares with, more digits change
        // nothing it can see: the magnitude stops growing, so a long run of
        // them costs a step each rather than a multiplication of its length.
        if (magnitude < PAST_EVERY_LIMIT)
        {
            magnitude = magnitude * BigInt(base) + BigInt(digit);
        }
        at++;
    }

    return at === start ? null : { magnitude, negative, end: at };
}

/**
 * The zero of each run of ten decimal digits past ASCII that msvcrt's wide
 * conversions read as digits: the Arabic-Indic and extended Arabic-Indic,
 * Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Telugu, Kannada, Malayalam,
 * Thai, Lao, Tibetan, Myanmar, Khmer and Mongolian digits and the fullwidth
 * forms -- not Tamil's, whose zero came into Unicode after them.
 */
const WIDE_ZEROS = [0x660, 0x6f0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xc66, 0xce6, 0xd66,
    0xe50, 0xed0, 0xf20, 0x1040, 0x17e0, 0x1810, 0xff10];

/**
 * A wide character's value as a digit: a decimal digit of any of the scripts
 * above, or an ASCII letter from ten; -1 for anything else.
 *
 * @param {string | undefined} character
 */
function wideDigitValue(character){
    const ascii = digitValue(character ?? '');
    if (ascii >= 0 || character === undefined)
    {
        return ascii;
    }
    const code = character.charCodeAt(0);
    const zero = WIDE_ZEROS.find(first=>code >= first && code <= first + 9);
    return zero === undefined ? -1 : code - zero;
}

/**
 * The white space the wide conversions skip: the C locale's below U+0100,
 * where the no-break space is one, and Unicode's separators past it.
 *
 * @param {string | undefined} character
 */
const isWideSpace = character=>character !== undefined && (WHITESPACE.includes(character)
    || character === '\xa0' || /[\p{Zs}\p{Zl}\p{Zp}]/u.test(character) && character > '\xff');

/**
 * scanInteger over a wide string: its digits any script's above, a zero of
 * any of them the one a `0x` prefix or an octal number begins with.
 *
 * @param {string} text @param {number} requestedBase
 * @param {(character: string | undefined) => boolean} [isSpace]  The white
 *        space skipped before the number: msvcrt's, unless a runtime with its
 *        own rule asks (`WIDE_READINGS`).
 * @returns {{ magnitude: bigint, negative: boolean, end: number } | null}
 */
function scanWideInteger(text, requestedBase, isSpace = isWideSpace){
    let at = 0;
    while (isSpace(text[at]))
    {
        at++;
    }
    let negative = false;
    if (text[at] === '+' || text[at] === '-')
    {
        negative = text[at] === '-';
        at++;
    }
    let base = requestedBase;
    const zero = wideDigitValue(text[at]) === 0;
    const hexPrefix = zero && (text[at + 1] === 'x' || text[at + 1] === 'X');
    if ((base === 0 || base === 16) && hexPrefix)
    {
        base = 16;
        at += 2;
    }
    else if (base === 0)
    {
        base = zero ? 8 : 10;
    }
    const start = at;
    let magnitude = 0n;
    for (let digit = wideDigitValue(text[at]); digit >= 0 && digit < base;
        digit = wideDigitValue(text[at]))
    {
        // Past every limit a caller compares with, more digits change
        // nothing it can see: the magnitude stops growing, so a long run of
        // them costs a step each rather than a multiplication of its length.
        if (magnitude < PAST_EVERY_LIMIT)
        {
            magnitude = magnitude * BigInt(base) + BigInt(digit);
        }
        at++;
    }
    return at === start ? null : { magnitude, negative, end: at };
}

/**
 * atoi's reading of a wide string, as `_wtoi` in the guest reads it: the
 * white space `isSpace` names, a sign, ASCII digits, the value wrapping in
 * 32 bits.
 *
 * @param {string} text
 * @param {(character: string | undefined) => boolean} isSpace
 */
function wideAtoi(text, isSpace){
    let at = 0;
    while (isSpace(text[at]))
    {
        at++;
    }
    const negative = text[at] === '-';
    if (negative || text[at] === '+')
    {
        at++;
    }
    let total = 0;
    while (at < text.length && text[at] >= '0' && text[at] <= '9')
    {
        total = (Math.imul(total, 10) + text.charCodeAt(at) - 0x30) | 0;
        at++;
    }
    return negative ? (0 - total) | 0 : total;
}

/** As much of a floating-point literal as C recognises, and where it ends. */
const LEADING_FLOAT
    = /^[ \t\n\v\f\r]*[+-]?(?:[0-9]+\.?[0-9]*(?:[eE][+-]?[0-9]+)?|\.[0-9]+(?:[eE][+-]?[0-9]+)?)/;

/**
 * @param {string} text
 * @returns {{ value: number, end: number } | null}
 */
export function scanFloat(text){
    const match = LEADING_FLOAT.exec(text);
    if (!match)
    {
        return null;
    }
    // The exponent is optional in the grammar but not in the match: "1e" leaves
    // the 'e' behind rather than converting it, so trim what Number rejects.
    let literal = match[0];
    while (literal.length > 0 && !Number.isFinite(Number(literal.trim())))
    {
        literal = literal.slice(0, -1);
    }
    return literal.trim().length === 0
        ? null
        : { value: Number(literal.trim()), end: literal.length };
}

/**
 * What strtod and atof read, as msvcrt reads it: white space, a sign, digits
 * with a point among them, and an exponent after `e`, `E`, `d` or `D` where a
 * digit follows (Wine's test_strtod reads "12.1d2" as 1210 and "0.1D-4736" as
 * an underflow). No infinity or NaN is spelt: "INF" converts nothing.
 */
const DECIMAL
    = /^[ \t\n\v\f\r]*[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eEdD][+-]?[0-9]+)?/;

/**
 * The bytes `DECIMAL` is spelt with. No match reaches past a byte outside
 * them, so the text up to the first such byte matches as the whole text does.
 */
const SPELLS_DECIMAL = new Uint8Array(256);
function markDecimal(){
    for (const c of ' \t\n\v\f\r+-.0123456789eEdD')
    {
        SPELLS_DECIMAL[c.charCodeAt(0)] = 1;
    }
}
markDecimal();

/** How many bytes of a number's text strtod and atof read before reading it whole. */
const DECIMAL_WINDOW = 64;

/**
 * The double strtod reads, where it stops, and whether it is out of range:
 * an infinity from finite digits, or a zero from digits that were not all
 * zeros -- which msvcrt answers with ERANGE.
 *
 * @param {string} text
 * @returns {{ value: number, end: number, range: boolean } | null}
 */
export function scanDecimal(text){
    const match = DECIMAL.exec(text);
    if (!match)
    {
        return null;
    }
    const literal = match[0].trim().replace(/[dD]/, 'e');
    const value = Number(literal);
    return {
        value,
        end: match[0].length,
        range: !Number.isFinite(value) || value === 0 && /^[^eE]*[1-9]/.test(literal),
    };
}

/**
 * The key the universal runtime's readings of a number are carried under in
 * the runtime's table: a symbol, so it is no export a program could name.
 */
export const STANDARD_NUMBERS = Symbol('standard numbers');

/**
 * The key a factory of the wide integer readings is carried under in the
 * runtime's table, for a runtime that reads them as msvcrt does but skips
 * other white space before the number (ntdll's: the Latin-1 blanks alone).
 * Given that rule it answers `_wtoi`, `_wtol`, `_wtoi64`, `wcstol` and
 * `wcstoul`, read by the host.
 */
export const WIDE_READINGS = Symbol('wide readings');

/**
 * A hexadecimal significand's digits and the power of two they are scaled
 * by, as the nearest double: ties to even, the digits past the kept ones
 * counted in `sticky`, a subnormal rounded at its own last bit.
 *
 * @param {bigint} significand @param {number} scale @param {boolean} sticky
 */
function scaledBinary(significand, scale, sticky){
    if (significand === 0n)
    {
        return 0;
    }
    const top = significand.toString(2).length - 1 + scale;
    if (top > 1100)
    {
        return Infinity;
    }
    if (top < -1200)
    {
        return 0;
    }
    // The power of two the double's last bit stands for: 52 below the top
    // bit, or the subnormals' fixed one.
    const last = Math.max(top - 52, -1074);
    const drop = last - scale;
    let kept = significand;
    if (drop > 0)
    {
        const shift = BigInt(drop);
        kept = significand >> shift;
        const rest = significand & (1n << shift) - 1n;
        const half = 1n << shift - 1n;
        if (rest > half || rest === half && (sticky || (kept & 1n) === 1n))
        {
            kept += 1n;
        }
    }
    else if (drop < 0)
    {
        kept = significand << BigInt(-drop);
    }
    return Number(kept) * 2 ** last;
}

/**
 * What the universal runtime's strtod reads (C99): white space and a sign,
 * then `inf` or `infinity`, `nan` with an optional `(chars)`, a hexadecimal
 * number after `0x` with its exponent after `p`, or decimal digits with a
 * point among them and an exponent after `e`, no other letter; null where
 * none is there. Out of range is an infinity from finite digits or a zero
 * from digits that were not all zero; a subnormal is in range.
 *
 * @param {string} text
 * @returns {{ value: number, end: number, range: boolean } | null}
 */
export function scanStandardDecimal(text){
    const lead = /^[ \t\n\v\f\r]*([+-]?)/.exec(text) ?? ['', ''];
    const sign = lead[1] === '-' ? -1 : 1;
    const rest = text.slice(lead[0].length);
    const special = /^(?:(infinity|inf)|(nan)(?:\([0-9A-Za-z_]*\))?)/i.exec(rest);
    if (special)
    {
        return { value: special[1] ? sign * Infinity : NaN,
            end: lead[0].length + special[0].length, range: false };
    }
    const hex = /^0[xX]([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?/.exec(rest);
    if (hex && (hex[1] !== '' || (hex[2] ?? '') !== ''))
    {
        const exponent = /^[pP]([+-]?[0-9]+)/.exec(rest.slice(hex[0].length));
        const whole = hex[1];
        const fraction = hex[2] ?? '';
        // Forty digits are more than a double holds; the rest only say
        // whether anything follows the last of them.
        const all = (whole + fraction).replace(/^0+/, '');
        const kept = all.slice(0, 40);
        const scale = 4 * (all.length - kept.length - fraction.length)
            + Number(exponent?.[1] ?? 0);
        const value = sign * scaledBinary(kept === '' ? 0n : BigInt(`0x${kept}`), scale,
            /[1-9a-fA-F]/.test(all.slice(40)));
        return { value, end: lead[0].length + hex[0].length + (exponent?.[0].length ?? 0),
            range: kept !== '' && (value === 0 || !Number.isFinite(value)) };
    }
    const match = /^(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/.exec(rest);
    if (!match)
    {
        return null;
    }
    const value = sign * Number(match[0]);
    return {
        value,
        end: lead[0].length + match[0].length,
        range: !Number.isFinite(value) || value === 0 && /^[^eE]*[1-9]/.test(match[0]),
    };
}

/**
 * @typedef {Object} ConversionHost
 * @property {import('../common/guest.js').Guest} guest  What the handlers read and
 *           write, and the code in the guest as a handler: in a 64-bit
 *           process the end pointer a conversion writes back is a quadword.
 * @property {(bytes: number) => number} allocate
 * @property {import('./float.js').FloatHost} [fpu]  Absent means the functions
 *           that return a double are not exported at all.
 * @property {(code: number) => void} [errno]  Where an out-of-range value says so.
 * @property {(values: Record<string, number>) => void} [setRegisters]
 *           Where an __int64 answer puts its high half, EDX.
 */

/**
 * @param {ConversionHost} host
 * @param {{ inGuest?: boolean }} [options]  `inGuest: false` answers every
 *     conversion on the host, the path the guest's is gated against: strtol
 *     and its kin are then handlers, and the wide readings are not exported.
 */
export function createConversionFunctions(host, { inGuest: guestCode = true } = {}){
    const { guest } = host;

    /**
     * An int answered through the caller's pointer; nothing for a null one.
     *
     * @param {number} pointer @param {number} value
     */
    const intThrough = (pointer, value)=>{
        if (wholeAddress(pointer) !== 0)
        {
            guest.set32(pointer, value);
        }
    };

    /**
     * Where a conversion stopped, through the caller's `char **`: a pointer,
     * all of it, at the process's width.
     *
     * @param {number} pointer @param {number} value
     */
    const writeEnd = (pointer, value)=>{
        if (wholeAddress(pointer) !== 0)
        {
            guest.setPtr(pointer, value);
        }
    };

    /**
     * The buffer _ecvt and _fcvt return, allocated once and written over.
     *
     * Both documents say the result is overwritten by the next call, and code
     * that copies it out immediately -- which is all correct code -- cannot
     * tell the difference. Code that does not was already broken on Windows.
     */
    let conversionBuffer = 0;
    const cvtBuffer = ()=>{
        if (conversionBuffer === 0)
        {
            conversionBuffer = host.allocate(CVT_BUFFER);
        }
        return conversionBuffer;
    };

    /**
     * @param {number} argBytes
     * @param {(magnitude: bigint, negative: boolean) => bigint | null} convert
     *        The value, or null when it is out of range and `limit` answers.
     * @param {(negative: boolean) => bigint} limit
     * @param {boolean} [wide]  A wide string, two bytes a character.
     * @param {boolean} [quadword]  An __int64 answer, its high half in EDX.
     * @param {(character: string | undefined) => boolean} [isSpace]  The
     *        white space a wide reading skips first.
     */
    const strtoInteger = (argBytes, convert, limit, wide = false, quadword = false,
        isSpace = isWideSpace)=>({
        convention: 'cdecl',
        argBytes,
        /** @param {number[]} args */
        handler: ([string, end, base])=>{
            const scanned = wide
                ? scanWideInteger(guest.wstr(string, MAX_WIDE), base | 0, isSpace)
                : scanInteger(guest.cstr(string, MAX_STRING), base | 0);
            // Nothing converted: the end pointer goes back to the start, so a
            // caller comparing it against the input sees no progress.
            writeEnd(end, scanned ? string + scanned.end * (wide ? 2 : 1) : string);
            if (scanned === null)
            {
                if (quadword)
                {
                    host.setRegisters?.({ edx: 0 });
                }
                return 0;
            }
            // errno is set only when the value does not fit: a caller clears it
            // first and tests it after, to tell a clamped limit from the limit.
            let value = convert(scanned.magnitude, scanned.negative);
            if (value === null)
            {
                host.errno?.(ERANGE);
                value = limit(scanned.negative);
            }
            if (quadword)
            {
                const bits = BigInt.asUintN(64, value);
                host.setRegisters?.({ edx: Number(bits >> 32n) });
                return Number(bits & 0xffffffffn);
            }
            return Number(BigInt.asIntN(32, value));
        },
    });

    /** @param {bigint} magnitude @param {boolean} negative */
    const toInt64 = (magnitude, negative)=>{
        const value = negative ? -magnitude : magnitude;
        return value > INT64_MAX || value < INT64_MIN ? null : value;
    };
    /** @param {boolean} negative */
    const int64Limit = negative=>(negative ? INT64_MIN : INT64_MAX);
    /**
     * The unsigned reading as strtoul's: a magnitude past the type clamped,
     * then negated within it -- "-99999999999999999999" is 1 (Wine's
     * msvcrt test__strtoi64).
     *
     * @param {bigint} magnitude @param {boolean} negative
     */
    const toUint64 = (magnitude, negative)=>{
        if (magnitude > UINT64_MAX)
        {
            return null;
        }
        return negative ? BigInt.asUintN(64, -magnitude) : magnitude;
    };
    /** @param {boolean} negative */
    const uint64Limit = negative=>(negative ? BigInt.asUintN(64, -UINT64_MAX) : UINT64_MAX);

    /** `_wcstoi64`, which `_wtoi64` reads with. */
    const wideInt64 = strtoInteger(12, toInt64, int64Limit, true, true);

    /**
     * The `_*toa` family: same shape, differing only in how the value is read.
     *
     * Base ten is the only radix that can carry a sign; every other prints the
     * bit pattern, so `_ltoa(-1, b, 16)` is "ffffffff" while `_ltoa(-1, b, 10)`
     * is "-1". Whether ten is signed comes from the function, not the radix,
     * which is the entire difference between `_ltoa` and `_ultoa`.
     *
     * @param {number} valueSlots
     * @param {boolean} signed
     * @param {boolean} [wide]  The text in UTF-16, for the `_*tow` family.
     */
    const toText = (valueSlots, signed, wide = false)=>({
        convention: 'cdecl',
        argBytes: (valueSlots + 2) * 4,
        // An __int64 value is one argument to an x86-64 caller.
        ...valueSlots === 2 ? { quadwords: [0] } : {},
        /** @param {number[]} args */
        handler: args=>{
            const buffer = args[valueSlots];
            const radix = args[valueSlots + 1] | 0;
            if (radix < 2 || radix > 36)
            {
                return 0;
            }
            const bits = valueSlots * 32;
            let pattern = 0n;
            for (let slot = valueSlots - 1; slot >= 0; slot--)
            {
                pattern = (pattern << 32n) | BigInt(args[slot] >>> 0);
            }
            (wide ? guest.writeWide : guest.writeAnsi)(buffer, signed && radix === 10
                ? BigInt.asIntN(bits, pattern).toString(10)
                : pattern.toString(radix));
            return buffer;
        },
    });

    /** @param {bigint} magnitude @param {boolean} negative */
    const toLong = (magnitude, negative)=>{
        const value = negative ? -magnitude : magnitude;
        return value > LONG_MAX || value < LONG_MIN ? null : value;
    };
    /** @param {boolean} negative */
    const longLimit = negative=>(negative ? LONG_MIN : LONG_MAX);
    const strtol = strtoInteger(12, toLong, longLimit);

    /**
     * A minus sign is accepted and the magnitude is negated within 32 bits,
     * which C requires: strtoul("-1") is ULONG_MAX, not a failure. A
     * magnitude out of range is clamped before the sign is applied, so a
     * negative one comes back as ULONG_MAX negated, 1 (Wine's msvcrt
     * test_strtol).
     */
    /** @param {bigint} magnitude @param {boolean} negative */
    const toUnsignedLong = (magnitude, negative)=>{
        if (magnitude > ULONG_MAX)
        {
            return null;
        }
        return negative ? BigInt.asUintN(32, -magnitude) : magnitude;
    };
    /** @param {boolean} negative */
    const unsignedLongLimit = negative=>(negative ? BigInt.asUintN(32, -ULONG_MAX) : ULONG_MAX);
    const strtoul = strtoInteger(12, toUnsignedLong, unsignedLongLimit);

    /**
     * _ecvt and _fcvt: the digits in the buffer they share, the point and the
     * sign through the pointers.
     *
     * @param {boolean} fixed
     */
    const cvt = fixed=>({
        convention: 'cdecl',
        argBytes: 20,
        floats: DOUBLE_FIRST,
        /** @param {number[]} args */
        handler: args=>{
            const { digits, point, negative } = cvtDigits(
                { value: doubleArg(args, 0), low: args[0] >>> 0, high: args[1] >>> 0 },
                args[2] | 0, fixed);
            const buffer = cvtBuffer();
            intThrough(args[3], point);
            intThrough(args[4], negative ? 1 : 0);
            guest.writeAnsi(buffer, digits.slice(0, CVT_BUFFER - 1));
            return buffer;
        },
    });

    /**
     * _atodbl's body.
     *
     * @param {number} value @param {number} text
     */
    const toDouble = (value, text)=>{
        const scanned = wholeAddress(text) === 0 ? null
            : scanDecimal(guest.cstr(text, MAX_STRING));
        const number = scanned ? scanned.value : 0;
        guest.setF64(value, number);
        if (!scanned)
        {
            return 0;
        }
        if (!Number.isFinite(number))
        {
            return OVERFLOW;
        }
        return number !== 0 && Math.abs(number) < MIN_NORMAL || scanned.range ? UNDERFLOW : 0;
    };

    /**
     * _gcvt's text of the double in the first two slots: `digits` significant
     * digits, the trailing zeros of the fraction dropped and the point kept
     * -- "-314150." -- or, for an exponent below -4 or not below `digits`,
     * one digit, the fraction, and an exponent of three digits ("1.2e+005").
     *
     * @param {number[]} slots @param {number} digits
     */
    const gcvtText = (slots, digits)=>{
        const value = doubleArg(slots, 0);
        if (!Number.isFinite(value))
        {
            return String(value);
        }
        const count = Math.max(1, Math.min(digits, MAX_DIGITS));
        const { digits: text, point, negative } = cvtDigits({ value, low: slots[0] >>> 0,
            high: slots[1] >>> 0 }, count, false);
        const sign = negative && value !== 0 ? '-' : '';
        if (value === 0)
        {
            return `${sign}0.`;
        }
        const exponent = point - 1;
        if (exponent < -4 || exponent >= count)
        {
            return `${sign}${text[0]}.${text.slice(1).replace(/0+$/, '')}e${
                exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(3, '0')}`;
        }
        if (point > 0)
        {
            return `${sign}${text.slice(0, point)}.${text.slice(point).replace(/0+$/, '')}`;
        }
        return `${sign}0.${'0'.repeat(-point)}${text.replace(/0+$/, '')}`;
    };

    /** @param {boolean} fixed */
    const secureCvt = fixed=>({
        convention: 'cdecl',
        argBytes: 28,
        // The double after the buffer and its size.
        floats: { 2: /** @type {'f64'} */ ('f64') },
        addresses: [0, 5, 6],
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [buffer, size, low, high, count, point, sign])=>{
            if (wholeAddress(buffer) === 0 || (size >>> 0) === 0 || wholeAddress(point) === 0
                || wholeAddress(sign) === 0)
            {
                host.errno?.(EINVAL);
                return EINVAL;
            }
            const answer = cvtDigits({ value: doubleArg([low, high], 0), low: low >>> 0,
                high: high >>> 0 }, count | 0, fixed);
            intThrough(point, answer.point);
            intThrough(sign, answer.negative ? 1 : 0);
            if (answer.digits.length + 1 > (size >>> 0))
            {
                guest.writeAnsi(buffer, '');
                host.errno?.(ERANGE);
                return ERANGE;
            }
            guest.writeAnsi(buffer, answer.digits);
            return 0;
        },
    });

    const entryHost = { guest,
        ...host.setRegisters ? { setRegisters: host.setRegisters } : {} };
    const table = {
        /**
         * int $I10_OUTPUT(_LDOUBLE value, int precision, int flags, I10_OUTPUT_data *out)
         *
         * The digits of an extended (ldouble.js `extendedDigits`), passed by
         * value in three stack slots, into `{ short pos; char sign; BYTE len;
         * char str[100]; }`: the sign ' ' or '-', the digits terminated after
         * `len`. Bit 0 of `flags` counts the precision after the point.
         */
        '$I10_OUTPUT': {
            convention: 'cdecl',
            argBytes: 24,
            // The ten-byte extended by value: a pointer to a copy to a 64-bit caller.
            structs: { 0: 3 },
            addresses: [5],
            /** @param {number[]} args */
            handler: ([low, high, top, precision, flags, out])=>{
                const value = new Uint8Array(10);
                const view = new DataView(value.buffer);
                view.setUint32(0, low >>> 0, true);
                view.setUint32(4, high >>> 0, true);
                view.setUint16(8, top & 0xffff, true);
                const answer = extendedDigits(value, precision | 0, (flags & 1) !== 0);
                const bytes = new Uint8Array(4 + answer.buffer.length + 1);
                const record = new DataView(bytes.buffer);
                record.setInt16(0, answer.pos, true);
                bytes[2] = answer.negative ? 0x2d : 0x20;
                bytes[3] = answer.len;
                for (let at = 0; at < answer.buffer.length; at++)
                {
                    bytes[4 + at] = answer.buffer.charCodeAt(at);
                }
                bytes[4 + answer.len] = 0;
                guest.setBytes(out, bytes.subarray(0, Math.max(4 + answer.len + 1,
                    4 + answer.buffer.length)));
                return answer.ok;
            },
        },

        /**
         * strtod's reading of `text` into the x87's ten-byte extended, rounded
         * once (ldouble.js): 0, 1 for an underflow, 2 for an overflow (the
         * value an infinity), 4 when there is no number -- the value zero and
         * `*end` the text itself. errno is not touched; `flags` asks for
         * nothing msvcrt is known to read.
         */
        __STRINGTOLD: {
            sig: 'int __STRINGTOLD(_LDOUBLE *value, char **end, const char *text, int flags)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([value, end, text])=>{
                const { bytes, end: read, status } = decimalToExtended(
                    guest.cstr(text, MAX_STRING));
                guest.setBytes(value, bytes);
                writeEnd(end, wholeAddress(text) + read);
                return status;
            },
        },

        // Code in the guest (`inguest.js`), which hands the host a value out
        // of range -- errno is the calling thread's, and only the host
        // reaches it -- and a base it does not take; the handlers above
        // answer those, through a trap the code jumps to.
        /**
         * __int64 _strtoi64(const char *str, char **end, int base) and
         * unsigned __int64 _strtoui64: strtol and strtoul in 64 bits, the
         * high half in EDX; out of range clamped with ERANGE.
         */
        // An i64 answered in the JavaScript sets EDX through `setRegisters`.
        _strtoi64: signedSpec(
            '__int64 _strtoi64(const char *str, char **end, int base)',
            guestCode && host.setRegisters
                ? guestEntry(inGuest64._strtoi64, INT64_CODE._strtoi64, entryHost,
                    strtoInteger(12, toInt64, int64Limit, false, true))
                : strtoInteger(12, toInt64, int64Limit, false, true)),
        _strtoui64: guestCode && host.setRegisters
            ? guestEntry(inGuest64._strtoui64, INT64_CODE._strtoui64, entryHost,
                strtoInteger(12, toUint64, uint64Limit, false, true))
            : strtoInteger(12, toUint64, uint64Limit, false, true),

        strtol: signedSpec(
            'long strtol(const char *str, char **end, int base)',
            guestCode
                ? guestEntry(inGuest.strtol, COMPILED.strtol, entryHost, strtol)
                : strtol),
        strtoul: signedSpec(
            'unsigned long strtoul(const char *str, char **end, int base)',
            guestCode
                ? guestEntry(inGuest.strtoul, COMPILED.strtoul, entryHost, strtoul)
                : strtoul),

        ...guestCode ? {
            /**
             * long wcstol(const wchar_t *str, wchar_t **end, int base) and
             * unsigned long wcstoul: strtol and strtoul over a wide string,
             * reading the decimal digits of the scripts msvcrt reads and the
             * separators Unicode has as white space -- in the guest, which
             * hands this handler a unit past ASCII where its reading stops.
             */
            wcstol: signedSpec(
                'long wcstol(const wchar_t *str, wchar_t **end, int base)',
                guestEntry(inGuest.wcstol, COMPILED.wcstol, entryHost,
                    strtoInteger(12, toLong, longLimit, true))),
            wcstoul: signedSpec(
                'unsigned long wcstoul(const wchar_t *text, wchar_t **end, '
                    + 'int base)',
                guestEntry(inGuest.wcstoul, COMPILED.wcstoul, entryHost,
                    strtoInteger(12, toUnsignedLong, unsignedLongLimit, true))),

            /**
             * and unsigned __int64 _wcstoui64: the wide readings in 64 bits,
             * the high half in EDX.
             */
            _wcstoi64: signedSpec(
                '__int64 _wcstoi64(const wchar_t *str, wchar_t **end, int base)',
                wideInt64),
            _wcstoui64: strtoInteger(12, toUint64, uint64Limit, true, true),

            /** `_wcstoi64` in base ten, no end. */
            _wtoi64: {
                sig: '__int64 _wtoi64(const wchar_t *str)',
                convention: 'cdecl',
                /** @param {number[]} args */
                handler: ([string])=>wideInt64.handler([string, 0, 10]),
            },

            _wtoi: signedSpec(
                'int _wtoi(const wchar_t *text)',
                guestEntry(inGuest._wtoi, COMPILED._wtoi, entryHost)),
            _wtol: signedSpec(
                'long _wtol(const wchar_t *text)',
                guestEntry(inGuest._wtoi, COMPILED._wtoi, entryHost)),

            /**
             * The same readings with another runtime's white space, read by
             * the host: `_wtoi` and `_wtol` wrap in 32 bits as atoi does,
             * `_wtoi64` clamps as `_wcstoi64` does.
             *
             * @param {(character: string | undefined) => boolean} isSpace
             */
            [WIDE_READINGS]: (/** @type {(character: string | undefined) => boolean} */
                isSpace)=>{
                const int64 = strtoInteger(12, toInt64, int64Limit, true, true, isSpace);
                const atoi = { convention: 'cdecl', argBytes: 4,
                    handler: (/** @type {number[]} */ [string])=>wideAtoi(
                        guest.wstr(string, MAX_WIDE), isSpace) };
                return {
                    _wtoi: signedSpec('int _wtoi(const wchar_t *text)', atoi),
                    _wtol: signedSpec('long _wtol(const wchar_t *text)', atoi),
                    _wtoi64: { sig: '__int64 _wtoi64(const wchar_t *str)',
                        convention: 'cdecl', handler: (/** @type {number[]} */ [string])=>
                            int64.handler([string, 0, 10]) },
                    wcstol: signedSpec(
                        'long wcstol(const wchar_t *text, wchar_t **end, int base)',
                        strtoInteger(12, toLong, longLimit, true, false, isSpace)),
                    wcstoul: signedSpec(
                        'unsigned long wcstoul(const wchar_t *text, '
                            + 'wchar_t **end, int base)',
                        strtoInteger(12, toUnsignedLong, unsignedLongLimit, true, false,
                            isSpace)),
                };
            },
        } : {},

        /** _ltoa's text, wide */
        _itow: signedSpec(
            'wchar_t * _itow(int value, wchar_t *buffer, int radix)',
            guestCode ? guestEntry(inGuest._itow, COMPILED._itow, entryHost,
                toText(1, true, true)) : toText(1, true, true)),

        _ltow: signedSpec(
            'wchar_t * _ltow(long value, wchar_t *buffer, int radix)',
            guestCode ? guestEntry(inGuest._itow, COMPILED._itow, entryHost,
                toText(1, true, true)) : toText(1, true, true)),

        _ultow: signedSpec(
            'wchar_t * _ultow(unsigned long value, wchar_t *buffer, int radix)',
            guestCode ? guestEntry(inGuest._ultow, COMPILED._ultow, entryHost,
                toText(1, false, true)) : toText(1, false, true)),

        _ltoa: signedSpec(
            'char * _ltoa(long value, char *buffer, int radix)',
            guestCode ? guestEntry(inGuest._itoa, COMPILED._itoa, entryHost,
                toText(1, true)) : toText(1, true)),

        /** The name without the underscore */
        ltoa: { sig: 'char * ltoa(long, char *, int)', ...toText(1, true) },

        _ultoa: signedSpec(
            'char * _ultoa(unsigned long value, char *buffer, int radix)',
            guestCode ? guestEntry(inGuest._ultoa, COMPILED._ultoa, entryHost,
                toText(1, false)) : toText(1, false)),

        _ui64toa: signedSpec(
            'char * _ui64toa(unsigned __int64 value, char *buffer, int radix)',
            guestCode ? guestEntry(inGuest64._ui64toa, INT64_CODE._ui64toa, entryHost,
                toText(2, false)) : toText(2, false)),

        _i64toa: signedSpec(
            'char * _i64toa(__int64 value, char *buffer, int radix)',
            guestCode ? guestEntry(inGuest64._i64toa, INT64_CODE._i64toa, entryHost,
                toText(2, true)) : toText(2, true)),

        _ui64tow: signedSpec(
            'wchar_t * _ui64tow(unsigned __int64 value, wchar_t *buffer, '
                + 'int radix)',
            guestCode ? guestEntry(inGuest64._ui64tow, INT64_CODE._ui64tow, entryHost,
                toText(2, false, true)) : toText(2, false, true)),

        _i64tow: signedSpec(
            'wchar_t * _i64tow(__int64 value, wchar_t *buffer, int radix)',
            guestCode ? guestEntry(inGuest64._i64tow, INT64_CODE._i64tow, entryHost,
                toText(2, true, true)) : toText(2, true, true)),

        /** In the guest */
        abs: signedSpec('int abs(int value)', guestEntry(inGuest.abs, COMPILED.abs, {})),

        /** The same function on a 32-bit target */
        labs: signedSpec('long labs(long value)', guestEntry(inGuest.abs, COMPILED.abs, {})),

        /**
         * Digits only: no sign, no point. Where the point belongs and whether
         * the value was negative come back through the two pointers, and a
         * caller that ignores them prints the magnitude of the wrong number by
         * a power of ten. `count` significant digits, of the seventeen msvcrt
         * converts a double to (`cvtDigits`).
         */
        _ecvt: { sig: 'char * _ecvt(double value, int count, int *dec, int *sign)', ...cvt(false) },

        /**
         * The count is digits after the point here, not significant digits, and
         * a value below one loses its leading zeros to a negative *dec.
         */
        _fcvt: { sig: 'char * _fcvt(double value, int count, int *dec, int *sign)', ...cvt(true) },

        /**
         * strtod's reading into the caller's double: 0, or _UNDERFLOW (4) or
         * _OVERFLOW (3) for a value out of range -- the value written as
         * strtod has it, a denormal kept -- and errno untouched.
         */
        _atodbl: { sig: 'int _atodbl(_CRT_DOUBLE *value, char *str)',
            convention: 'cdecl', handler: (/** @type {number[]} */ args)=>
                toDouble(args[0], args[1]) },

        /**
         * _atodbl in the locale given, which is the C locale's: the only one
         * carried.
         */
        _atodbl_l: { sig: 'int _atodbl_l(_CRT_DOUBLE *value, char *str, _locale_t locale)',
            convention: 'cdecl', handler: (/** @type {number[]} */ args)=>
                toDouble(args[0], args[1]) },

        /**
         * errno_t _ecvt_s(char *buffer, size_t size, double value, int count,
         *                 int *dec, int *sign) and _fcvt_s
         *
         * _ecvt's and _fcvt's digits into the caller's buffer: EINVAL for no
         * buffer, no room or no pointer for the point or the sign, ERANGE
         * and an empty buffer when the digits do not fit with a terminator.
         */
        _ecvt_s: signedSpec(
            'errno_t _ecvt_s(char *buffer, size_t size, double value, '
                + 'int count, int *dec, int *sign)',
            secureCvt(false)),
        _fcvt_s: secureCvt(true),

        /**
         * This one writes into the caller's buffer and prints a complete
         * number, point and sign included (`gcvtText`). No buffer is null
         * and EINVAL, a negative count null and ERANGE.
         */
        _gcvt: {
            sig: 'char *_gcvt(double value, int digits, char *buffer)',
            convention: 'cdecl',
            floats: DOUBLE_FIRST,
            /** @param {number[]} args */
            handler: args=>{
                const buffer = args[3];
                if ((args[2] | 0) < 0)
                {
                    host.errno?.(ERANGE);
                    return 0;
                }
                if (wholeAddress(buffer) === 0)
                {
                    host.errno?.(EINVAL);
                    return 0;
                }
                guest.writeAnsi(buffer, gcvtText(args, args[2] | 0));
                return buffer;
            },
        },

        /**
         * _gcvt into a buffer of `size`: EINVAL for none, ERANGE and an empty
         * buffer when it cannot hold `digits` or the text.
         */
        _gcvt_s: {
            sig: 'errno_t _gcvt_s(char *buffer, size_t size, double value, int digits)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([buffer, size, low, high, digits])=>{
                if (wholeAddress(buffer) === 0 || (size >>> 0) === 0 || (digits | 0) < 0)
                {
                    host.errno?.(EINVAL);
                    return EINVAL;
                }
                const text = gcvtText([low, high], digits | 0);
                if ((digits | 0) >= (size >>> 0) || text.length + 1 > (size >>> 0))
                {
                    guest.writeAnsi(buffer, '');
                    host.errno?.(ERANGE);
                    return ERANGE;
                }
                guest.writeAnsi(buffer, text);
                return 0;
            },
        },
    };

    if (!host.fpu)
    {
        return table;
    }

    /**
     * The value, and errno set where it is out of range.
     *
     * @param {ReturnType<typeof scanDecimal>} scanned
     */
    const decimal = scanned=>{
        if (scanned?.range)
        {
            host.errno?.(ERANGE);
        }
        return scanned ? scanned.value : 0;
    };

    /**
     * The text of the number at `pointer`, as far as `DECIMAL` could read it:
     * a window's text up to the first character that spells no number, or the
     * whole string where the window holds none. The window stops at the
     * string's NUL and at its region's end, as the memory layer scans one, so
     * a string near the end of what is mapped is read in it too. A call here
     * is one the guest's code handed over - a sixteenth digit, a larger scale -
     * and the whole string's read and decode cost it more than the rest of the call.
     *
     * @param {number} pointer
     */
    const decimalText = pointer=>{
        const head = guest.cstr(pointer, DECIMAL_WINDOW);
        for (let at = 0; at < head.length; at++)
        {
            // A byte past ASCII decodes to no character a number is spelt with.
            const code = head.charCodeAt(at);
            if (code > 0xff || SPELLS_DECIMAL[code] === 0)
            {
                return head.slice(0, at);
            }
        }
        return head.length < DECIMAL_WINDOW ? head : guest.cstr(pointer, MAX_STRING);
    };

    /**
     * strtod's handler: no text is zero and EINVAL, the end null.
     *
     * @param {number[]} args
     */
    const strtod = args=>{
        if (wholeAddress(args[0]) === 0)
        {
            host.errno?.(EINVAL);
            writeEnd(args[1], 0);
            return 0;
        }
        const scanned = scanDecimal(decimalText(args[0]));
        writeEnd(args[1], scanned ? args[0] + scanned.end : args[0]);
        return decimal(scanned);
    };

    /**
     * double wcstod(const wchar_t *str, wchar_t **end): strtod's reading of
     * a wide string, the end two bytes a character.
     *
     * @param {number[]} args
     */
    const wcstod = args=>{
        if (wholeAddress(args[0]) === 0)
        {
            host.errno?.(EINVAL);
            writeEnd(args[1], 0);
            return 0;
        }
        const text = guest.wstr(args[0], MAX_WIDE);
        const scanned = scanDecimal(text);
        writeEnd(args[1], scanned ? args[0] + scanned.end * 2 : args[0]);
        return decimal(scanned);
    };

    /**
     * strtod's and wcstod's handlers as the universal runtime reads: the
     * whole string, by `scanStandardDecimal`.
     *
     * @param {(pointer: number) => string} textAt @param {number} unit  bytes a character
     */
    const standardReading = (textAt, unit)=>(/** @type {number[]} */ args)=>{
        if (wholeAddress(args[0]) === 0)
        {
            host.errno?.(EINVAL);
            writeEnd(args[1], 0);
            return 0;
        }
        const scanned = scanStandardDecimal(textAt(args[0]));
        writeEnd(args[1], scanned ? args[0] + scanned.end * unit : args[0]);
        return decimal(scanned);
    };

    /** @param {any} floatHost */
    const standardNumbers = floatHost=>{
        const fpu = /** @type {import('./float.js').FloatHost} */ (host.fpu);
        const narrow = standardReading(pointer=>guest.cstr(pointer, MAX_STRING), 1);
        const entries = {
            strtod: signedSpec(
                'double strtod(const char *str, char **end)',
                returningDouble(fpu, 8, narrow)),
            atof: signedSpec(
                'double atof(const char *str)',
                returningDouble(fpu, 4, args=>narrow([args[0], 0]))),
            _strtod_l: signedSpec(
                'double _strtod_l(const char *str, char **end, '
                    + '_locale_t locale)',
                returningDouble(fpu, 12, narrow)),
            _atof_l: signedSpec(
                'double _atof_l(const char *str, _locale_t locale)',
                returningDouble(fpu, 8, args=>narrow([args[0], 0]))),
        };
        if (!guestCode)
        {
            return entries;
        }
        const wide = standardReading(pointer=>guest.wstr(pointer, MAX_WIDE), 2);
        return {
            ...entries,
            strtod: signedSpec(
                'double strtod(const char *str, char **end)',
                guestEntry(inGuestFloat.strtod, FLOAT_CODE.strtod, floatHost,
                    entries.strtod)),
            atof: signedSpec(
                'double atof(const char *str)',
                guestEntry(inGuestFloat.atof, FLOAT_CODE.atof, floatHost, entries.atof)),
            wcstod: signedSpec(
                'double wcstod(const wchar_t *str, wchar_t **end)',
                guestEntry(inGuestFloat.wcstod, FLOAT_CODE.wcstod, floatHost,
                    returningDouble(fpu, 8, wide))),
            _wtof: signedSpec(
                'double _wtof(const wchar_t *str)',
                guestEntry(inGuestFloat._wtof, FLOAT_CODE._wtof, floatHost,
                    returningDouble(fpu, 4, args=>wide([args[0], 0])))),
            _wcstod_l: returningDouble(fpu, 12, wide),
            _wtof_l: returningDouble(fpu, 8, args=>wide([args[0], 0])),
        };
    };

    const handlers = {
        /** double atof(const char *str) */
        atof: signedSpec(
            'double atof(const char *str)',
            returningDouble(host.fpu, 4, args=>strtod([args[0], 0]))),

        /** double strtod(const char *str, char **end) */
        strtod: signedSpec(
            'double strtod(const char *str, char **end)',
            returningDouble(host.fpu, 8, strtod)),
    };

    // Code in the guest (`inguest-float.js`), which reads the number and
    // computes the values Clinger's fast path makes exact; the handlers above
    // answer the rest, and set errno for an overflow or an underflow.
    const floatHost = { guest, fpu: host.fpu };
    return {
        ...table,
        ...guestCode ? {
            wcstod: signedSpec(
                'double wcstod(const wchar_t *str, wchar_t **end)',
                guestEntry(inGuestFloat.wcstod, FLOAT_CODE.wcstod, floatHost,
                    returningDouble(host.fpu, 8, wcstod))),
            /** double _wtof(const wchar_t *str): `wcstod`, no end. */
            _wtof: signedSpec(
                'double _wtof(const wchar_t *str)',
                guestEntry(inGuestFloat._wtof, FLOAT_CODE._wtof, floatHost,
                    returningDouble(host.fpu, 4, args=>wcstod([args[0], 0])))),
        } : {},
        atof: guestCode
            ? guestEntry(inGuestFloat.atof, FLOAT_CODE.atof, floatHost, handlers.atof)
            : handlers.atof,
        strtod: guestCode
            ? guestEntry(inGuestFloat.strtod, FLOAT_CODE.strtod, floatHost, handlers.strtod)
            : handlers.strtod,

        // The `_l` forms' locale is the C one, the only one carried.
        /** double _atof_l(const char *str, _locale_t locale) */
        _atof_l: signedSpec(
            'double _atof_l(const char *str, _locale_t locale)',
            returningDouble(host.fpu, 8, args=>strtod([args[0], 0]))),
        /** double _strtod_l(const char *str, char **end, _locale_t locale) */
        _strtod_l: signedSpec(
            'double _strtod_l(const char *str, char **end, _locale_t locale)',
            returningDouble(host.fpu, 12, strtod)),

        // The universal runtime's, which read C99's infinities, NaNs and
        // hexadecimal numbers too; the code in the guest is the same, and
        // hands those to these.
        [STANDARD_NUMBERS]: standardNumbers(floatHost),
    };
}
