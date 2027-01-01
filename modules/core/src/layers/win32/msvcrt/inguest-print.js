/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The narrow printf family over a `va_list` as code in the guest: a program
 * formats its log lines, names and paths thousands of times a second, and
 * each was a crossing into the host that read the format and the arguments
 * and wrote the text back. Compiled by the build (`scripts/guest-code/`) into
 * `inguest-print.x86.js`.
 *
 * The format is read twice. `formatInGuest` first says whether every
 * conversion in it is one this code renders with these arguments, and a
 * format with anything else - %a, a number that is none or past what
 * `realText` has bits for, a text of the other width past ASCII, a counted
 * string - goes to the host's printer whole, before a byte is written.
 * `printInto` then renders it as `format.js` does, conversion for conversion:
 * the width and precision read from the arguments ("%*1d" with 1 a width of
 * eleven), a '0' flag padding a string with zeros, a format that ends inside a
 * specification ending the text there, and the slots past the host's window of
 * VA_LIST_SLOTS read as zeros.
 *
 * A number that is more than 32 bits has its text made first, in a room of the
 * thread's own past its block (`thread-words.js`). A 64-bit process runs the
 * same source compiled to x86-64: a slot of its `va_list` is eight bytes.
 */

/** @typedef {import('./guest-code.js').Guest} Guest */
/** @typedef {import('./guest-code.js').u32} u32 */
/** @typedef {import('./guest-code.js').ptr} ptr */
/** @typedef {import('./guest-code.js').i64} i64 */
/** @typedef {import('./guest-code.js').i32} i32 */

/** The host's window of argument slots a `va_list` is read as (`functions.js`). */
const VA_LIST_SLOTS = 64;

/** Each power of ten a 32-bit unsigned value reaches. */
export const POWERS = Uint32Array.of(1, 10, 100, 1000, 10000, 100000, 1000000, 10000000,
    100000000, 1000000000);

/** What msvcrt prints for a null string. */
export const NULL_TEXT = Uint8Array.from('(null)', c=>c.charCodeAt(0));

/** The byte of a digit's value, lower case. */
const digitByte = (/** @type {number} */ d)=>(d < 10 ? (48 + d) | 0 : (87 + d) | 0);

/** From the thread's block to the errno of 2013's runtime, which sets it for a text without room
 * for its terminator. Zero in the others', which do not. */
export const ERRNO = new Uint32Array(1);
const ERANGE = 34;

/** Whether a byte is a digit. */
const isDigit = (/** @type {number} */ c)=>(c >= 48 && c <= 57 ? 1 : 0);

/** Whether a byte is an ASCII letter. */
const isLetter = (/** @type {number} */ c)=>((c | 32) >= 97 && (c | 32) <= 122 ? 1 : 0);

/** Whether a byte is one of the integer conversions, "diouxX", which alone take `I`, `z`, `t`. */
const isInteger = (/** @type {number} */ c)=>(c === 100 || c === 105 || c === 111
    || c === 117 || c === 120 || c === 88 ? 1 : 0);

/** Whether a byte is a conversion the code here renders: an integer or "csCSpn%". */
const isRendered = (/** @type {number} */ c)=>(isInteger(c) !== 0 || c === 99 || c === 115
    || c === 67 || c === 83 || c === 112 || c === 110 || c === 37 ? 1 : 0);

/** How the numbers are written: every digit a double has, not msvcrt's seventeen; an exponent of
 * two digits, not three; a tie to the even digit; and, in a handler, the host's own style, whose
 * runtime it may be another's. */
const EXACT_DIGITS = 1;
const TWO_DIGITS = 2;
const EVEN_TIES = 4;
const ASK_THE_HOST = 8;

/** From the thread's block to the room a number's text is made in. */
export const PRINT_ROOM = new Uint32Array(1);
/** Where `_set_output_format`'s word is, 0 in the handler, whose doubles are the host's. */
export const OUTPUT_FORMAT = new Uint32Array(1);

/** Ten to the nineteenth and every power below it, each the low dword and the high. */
export const WIDE_POWERS = Uint32Array.from({ length: 40 }, (_, i)=>
    Number(10n ** BigInt(19 - (i >> 1)) >> BigInt((i & 1) * 32) & 0xffffffffn));

/** Where a double's digits lie in the printer's room, after the text made of them. */
const DIGITS = 64;
/** Of every double, how many significant digits msvcrt makes before it rounds to those asked. */
const SIGNIFICANT = 17;
/** The most places a double has here: its text and its digits fit in the room. */
const MOST_PLACES = 32;
/** The powers of two a double has here: its whole part is 64 bits, its fraction 128. */
const LEAST_POWER = -76;
const MOST_POWER = 62;

/** Whether a byte is one of a double's conversions here: e, f, g, and E and G. */
const isReal = (/** @type {number} */ c)=>(c >= 101 && c <= 103 || c === 69 || c === 71 ? 1 : 0);

/**
 * 1 when `realText` writes a double in so many places (none given is -1), else 0: no number, or
 * past the bits there are for it.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32'>} guest @param {ptr} at @param {i32} places
 * @returns {u32}
 */
export function realInGuest({ u32 }, at, places){
    const high = u32(at + 4);
    const power = (((high >>> 20) & 0x7ff) - 1023) | 0;
    if (places > MOST_PLACES)
    {
        return 0;
    }
    if (((high << 1) | u32(at)) === 0)
    {
        return 1;
    }
    return power >= LEAST_POWER && power <= MOST_POWER ? 1 : 0;
}

/**
 * The digits at DIGITS rounded at `count` of them, half up, or a tie to even where `even`: 1 when
 * they carry out of the first, which is a one then and the rest zeros.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8' | 'setU8'>} guest @param {ptr} digits @param {i32} made
 * @param {i32} count
 * @param {u32} even  a tie goes to the even digit @param {u32} rest  more follows the digits made
 * @returns {u32}
 */
export function roundAt({ u8, setU8 }, digits, made, count, even, rest){
    if (count < 0 || count >= made || u8(digits + count) < 53)
    {
        return 0;
    }
    if (even !== 0 && rest === 0 && u8(digits + count) === 53
        && (count === 0 || (u8(digits + count - 1) & 1) === 0))
    {
        let past = (count + 1) | 0;
        while (past < made && u8(digits + past) === 48)
        {
            past++;
        }
        if (past === made)
        {
            return 0;
        }
    }
    let at = (count - 1) | 0;
    while (at >= 0 && u8(digits + at) === 57)
    {
        setU8(digits + at, 48);
        at--;
    }
    if (at >= 0)
    {
        setU8(digits + at, u8(digits + at) + 1);
        return 0;
    }
    // A digit more than there were, the last of them a zero too.
    setU8(digits + count, 48);
    setU8(digits, 49);
    return 1;
}

/**
 * A finite double's text without its sign, as `format.js` writes it, in the printer's room: how
 * long it is. Its digits are exact: the whole part in 64 bits, the fraction in 128.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8' | 'setU8'>} guest @param {ptr} room
 * @param {u32} low @param {u32} high  the double's @param {i32} conversion  e, f, g, E or G
 * @param {i32} given  its precision, -1 for none @param {u32} alt @param {u32} style
 * @returns {i32}
 */
export function realText({ u8, setU8 }, room, low, high, conversion, given, alt, style){
    /** @type {ptr} */
    const digits = room + DIGITS;
    const form = conversion | 32;
    const precision = given < 0 ? 6 : given;
    const power = (((high >>> 20) & 0x7ff) - 1023) | 0;
    const isZero = ((high << 1) | low) === 0 ? 1 : 0;
    /** @type {u32} */
    const top = ((high & 0xfffff) | 0x100000) >>> 0;
    // The whole part.
    /** @type {u32} */
    let wholeLow = 0;
    /** @type {u32} */
    let wholeHigh = 0;
    if (isZero === 0 && power >= 52)
    {
        const up = (power - 52) | 0;
        wholeLow = (low << up) >>> 0;
        wholeHigh = up === 0 ? top : ((top << up) | (low >>> (32 - up))) >>> 0;
    }
    else if (isZero === 0 && power > 20)
    {
        const down = (52 - power) | 0;
        wholeLow = ((top << (32 - down)) | (low >>> down)) >>> 0;
        wholeHigh = top >>> down;
    }
    else if (isZero === 0 && power >= 0)
    {
        wholeLow = top >>> (20 - power);
    }
    // The fraction, its first bit the top one of `f3`: the mantissa moved up, what passes it gone.
    /** @type {u32} */
    let f0 = 0;
    /** @type {u32} */
    let f1 = 0;
    /** @type {u32} */
    let f2 = 0;
    /** @type {u32} */
    let f3 = 0;
    if (isZero === 0 && power < 52)
    {
        const up = (power + 76) | 0;
        const words = up >>> 5;
        const bits = up & 31;
        /** @type {u32} */
        const first = (low << bits) >>> 0;
        /** @type {u32} */
        let second = top;
        /** @type {u32} */
        let third = 0;
        if (bits !== 0)
        {
            second = ((top << bits) | (low >>> (32 - bits))) >>> 0;
            third = top >>> (32 - bits);
        }
        if (words === 0)
        {
            f0 = first;
            f1 = second;
            f2 = third;
        }
        else if (words === 1)
        {
            f1 = first;
            f2 = second;
            f3 = third;
        }
        else if (words === 2)
        {
            f2 = first;
            f3 = second;
        }
        else
        {
            f3 = first;
        }
    }
    // Every digit of the whole part from its first, then the fraction's: as many as are asked for
    // and one to round by, and msvcrt's seventeen.
    let made = 0;
    for (let i = 0; i < 20 && (wholeHigh | wholeLow | made) !== 0; i++)
    {
        const powerLow = WIDE_POWERS[i * 2];
        const powerHigh = WIDE_POWERS[i * 2 + 1];
        let digit = 48;
        while (wholeHigh > powerHigh || wholeHigh === powerHigh && wholeLow >= powerLow)
        {
            const borrow = wholeLow < powerLow ? 1 : 0;
            wholeLow = (wholeLow - powerLow) >>> 0;
            wholeHigh = (wholeHigh - powerHigh - borrow) >>> 0;
            digit++;
        }
        if (made !== 0 || digit !== 48)
        {
            setU8(digits + made, digit);
            made++;
        }
    }
    let point = made;
    const exact = (style & EXACT_DIGITS) !== 0 ? 1 : 0;
    for (;;)
    {
        const least = form === 102 ? (point + precision + 1) | 0 : (precision + 2) | 0;
        if (made >= (exact === 0 || least <= SIGNIFICANT ? SIGNIFICANT + 1 : least))
        {
            break;
        }
        let digit = 48;
        if (isZero === 0)
        {
            let part = Math.imul(f0 & 0xffff, 10);
            let upper = (Math.imul(f0 >>> 16, 10) + (part >>> 16)) | 0;
            f0 = ((upper << 16) | (part & 0xffff)) >>> 0;
            part = (Math.imul(f1 & 0xffff, 10) + (upper >>> 16)) | 0;
            upper = (Math.imul(f1 >>> 16, 10) + (part >>> 16)) | 0;
            f1 = ((upper << 16) | (part & 0xffff)) >>> 0;
            part = (Math.imul(f2 & 0xffff, 10) + (upper >>> 16)) | 0;
            upper = (Math.imul(f2 >>> 16, 10) + (part >>> 16)) | 0;
            f2 = ((upper << 16) | (part & 0xffff)) >>> 0;
            part = (Math.imul(f3 & 0xffff, 10) + (upper >>> 16)) | 0;
            upper = (Math.imul(f3 >>> 16, 10) + (part >>> 16)) | 0;
            f3 = ((upper << 16) | (part & 0xffff)) >>> 0;
            digit = (48 + (upper >>> 16)) | 0;
        }
        if (made === 0 && digit === 48 && isZero === 0)
        {
            point--;
            continue;
        }
        setU8(digits + made, digit);
        made++;
    }
    /** @type {u32} */
    let rest = (f0 | f1 | f2 | f3) >>> 0;
    const even = (style & EVEN_TIES) >>> 0;
    if (exact === 0)
    {
        // msvcrt's seventeen first, half up, and those it rounds again: the rest are zeros.
        if (roundAt({ u8, setU8 }, digits, made, SIGNIFICANT, 0, rest) !== 0)
        {
            point++;
        }
        made = SIGNIFICANT;
        rest = 0;
    }
    let count = precision;
    if (form === 102)
    {
        count = (point + precision) | 0;
    }
    else if (form === 101)
    {
        count = (precision + 1) | 0;
    }
    else if (precision === 0)
    {
        count = 1;
    }
    if (roundAt({ u8, setU8 }, digits, made, count, even, rest) !== 0)
    {
        point++;
    }
    const exponent = isZero !== 0 ? 0 : (point - 1) | 0;
    let places = precision;
    let scientific = form === 101 ? 1 : 0;
    if (form === 103)
    {
        scientific = exponent < -4 || exponent >= count ? 1 : 0;
        places = scientific !== 0 ? (count - 1) | 0 : (count - 1 - exponent) | 0;
    }
    // From here on the digits are read from `first`, those not made zeros.
    const first = scientific !== 0 || isZero !== 0 ? 1 : point;
    if (form === 103 && alt === 0)
    {
        while (places > 0 && digitAt({ u8 }, digits, made, (first + places - 1) | 0) === 48)
        {
            places--;
        }
    }
    let out = 0;
    if (first <= 0)
    {
        setU8(room, 48);
        out = 1;
    }
    while (out < first)
    {
        setU8(room + out, digitAt({ u8 }, digits, made, out));
        out++;
    }
    if (places > 0 || alt !== 0)
    {
        setU8(room + out, 46);
        out++;
    }
    for (let i = 0; i < places; i++)
    {
        setU8(room + out, digitAt({ u8 }, digits, made, (first + i) | 0));
        out++;
    }
    if (scientific !== 0)
    {
        setU8(room + out, conversion < 97 ? 69 : 101);
        setU8(room + out + 1, exponent < 0 ? 45 : 43);
        out = (out + 2) | 0;
        let left = exponent < 0 ? (0 - exponent) | 0 : exponent;
        if ((style & TWO_DIGITS) === 0)
        {
            setU8(room + out, 48);
            out++;
        }
        let tens = 48;
        while (left >= 10)
        {
            left = (left - 10) | 0;
            tens++;
        }
        setU8(room + out, tens);
        setU8(room + out + 1, left + 48);
        out = (out + 2) | 0;
    }
    return out;
}

/**
 * The digit at a place of those made, a zero before them and past them.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8'>} guest @param {ptr} digits @param {i32} made @param {i32} at
 * @returns {u32}
 */
export function digitAt({ u8 }, digits, made, at){
    return at < 0 || at >= made ? 48 : u8(digits + at);
}

/**
 * A 64-bit integer's digits at the start of the printer's room: how many.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'setU8'>} guest @param {ptr} room @param {u32} low @param {u32} high
 * @param {u32} bits  a digit's: 3 octal, 4 hexadecimal, 0 decimal @param {u32} letter  past 9
 * @returns {i32}
 */
export function longText({ setU8 }, room, low, high, bits, letter){
    /** @type {u32} */
    let lower = low;
    /** @type {u32} */
    let upper = high;
    let made = 0;
    if (bits === 0)
    {
        for (let i = 0; i < 20; i++)
        {
            const powerLow = WIDE_POWERS[i * 2];
            const powerHigh = WIDE_POWERS[i * 2 + 1];
            let digit = 48;
            while (upper > powerHigh || upper === powerHigh && lower >= powerLow)
            {
                const borrow = lower < powerLow ? 1 : 0;
                lower = (lower - powerLow) >>> 0;
                upper = (upper - powerHigh - borrow) >>> 0;
                digit++;
            }
            if (made !== 0 || digit !== 48 || i === 19)
            {
                setU8(room + made, digit);
                made++;
            }
        }
        return made;
    }
    for (let at = bits === 3 ? 63 : 60; at >= 0; at = (at - bits) | 0)
    {
        /** @type {u32} */
        let shifted = lower;
        if (at >= 32)
        {
            shifted = upper >>> (at - 32);
        }
        else if (at !== 0)
        {
            shifted = ((lower >>> at) | (upper << (32 - at))) >>> 0;
        }
        const digit = (shifted & (bits === 3 ? 7 : 15)) >>> 0;
        if (made !== 0 || digit !== 0 || at === 0)
        {
            setU8(room + made, digit + (digit < 10 ? 48 : (letter - 10) >>> 0));
            made++;
        }
    }
    return made;
}

/**
 * 1 when every conversion of a format is one `printInto` renders with these arguments, else 0.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8' | 'u16' | 'u32' | 'ptr' | 'pointerBytes'>} guest @param {ptr} format
 * @param {ptr} list @param {u32} style
 * @returns {u32}
 */
export function formatInGuest({ u8, u16, u32, ptr, pointerBytes }, format, list, style){
    /** @type {ptr} */
    let at = format;
    // The slots before the conversion looked at, for what has to be looked at.
    /** @type {u32} */
    let taken = 0;
    for (;;)
    {
        const c = u8(at);
        if (c === 0)
        {
            return 1;
        }
        at++;
        if (c !== 37)
        {
            continue;
        }
        // The flags, the width and the precision, '*' among them.
        while (u8(at) === 45 || u8(at) === 48 || u8(at) === 43 || u8(at) === 32
            || u8(at) === 35)
        {
            at++;
        }
        if (u8(at) === 42)
        {
            taken++;
            at++;
        }
        while (isDigit(u8(at)) !== 0)
        {
            at++;
        }
        let precision = -1;
        if (u8(at) === 46)
        {
            at++;
            precision = 0;
            if (u8(at) === 42)
            {
                if (taken < VA_LIST_SLOTS)
                {
                    precision = u32(list + taken * pointerBytes) | 0;
                }
                if (precision < 0)
                {
                    precision = -1;
                }
                taken++;
                at++;
            }
            else
            {
                while (isDigit(u8(at)) !== 0)
                {
                    precision = (Math.imul(precision, 10) + u8(at) - 48) | 0;
                    at++;
                }
            }
        }
        let sawH = 0;
        let sawL = 0;
        let sawW = 0;
        let wide64 = 0;
        for (;;)
        {
            const m = u8(at);
            if (m === 104)
            {
                sawH = 1;
            }
            else if (m === 108)
            {
                if (u8(at + 1) === 108)
                {
                    wide64 = 1;
                    at++;
                }
                else
                {
                    sawL = 1;
                }
            }
            else if (m === 119)
            {
                sawW = 1;
            }
            else if (m === 76 || m === 106)
            {
                wide64 = 1;
            }
            else if (m === 78 || m === 70 && isLetter(u8(at + 1)) !== 0)
            {
                // Far and near: nothing to a flat address. An F before no
                // letter is the universal runtime's %F, the host's.
            }
            else if (m === 73 && u8(at + 1) === 54 && u8(at + 2) === 52)
            {
                wide64 = 1;
                at += 2;
            }
            else if (m === 73 && u8(at + 1) === 51 && u8(at + 2) === 50)
            {
                at += 2;
            }
            else if ((m === 73 || m === 122 || m === 116) && isInteger(u8(at + 1)) !== 0)
            {
                // size_t and ptrdiff_t: a pointer's size.
                if (pointerBytes === 8)
                {
                    wide64 = 1;
                }
            }
            else
            {
                break;
            }
            at++;
        }
        const conversion = u8(at);
        if (conversion === 0)
        {
            return 1;
        }
        at++;
        if (wide64 !== 0 && isInteger(conversion) !== 0)
        {
            if (taken > VA_LIST_SLOTS - 2)
            {
                return 0;
            }
            taken += pointerBytes === 8 ? 1 : 2;
            continue;
        }
        // A wide string or character: `w`, or `l` without `h`, or the capital form. What of it
        // is ASCII is the same in every page.
        const narrow = sawH !== 0 && sawW === 0 ? 1 : 0;
        const wide = sawW !== 0 || sawL !== 0 && sawH === 0 ? 1 : 0;
        if ((conversion === 115 || conversion === 99 || conversion === 83 || conversion === 67)
            && narrow === 0 && (wide !== 0 || conversion === 83 || conversion === 67)
            && taken < VA_LIST_SLOTS)
        {
            /** @type {ptr} */
            const from = list + taken * pointerBytes;
            if (conversion === 99 || conversion === 67)
            {
                if (u16(from) >= 0x80)
                {
                    return 0;
                }
            }
            else
            {
                /** @type {ptr} */
                let other = ptr(from);
                if (other !== 0)
                {
                    for (let left = precision; left !== 0 && u16(other) !== 0; left--)
                    {
                        if (u16(other) >= 0x80)
                        {
                            return 0;
                        }
                        other += 2;
                    }
                }
            }
        }
        if (isReal(conversion) !== 0)
        {
            // Eight bytes whatever its size letters say, in the window the host reads too.
            if (taken > VA_LIST_SLOTS - 2 || (style & ASK_THE_HOST) !== 0
                || realInGuest({ u32 }, list + taken * pointerBytes, precision) === 0)
            {
                return 0;
            }
            taken += pointerBytes === 8 ? 1 : 2;
            continue;
        }
        // %F and %a, which the runtimes read apart, and one no runtime knows, which a strict
        // printer refuses: the host's.
        if (isRendered(conversion) === 0)
        {
            return 0;
        }
        if (conversion !== 37)
        {
            taken++;
        }
    }
}

/**
 * Renders a format `formatInGuest` takes into `buffer`, at most `limit` bytes
 * of it written and no terminator, and answers how many bytes the whole text
 * is: what a printer then terminates, cuts or counts. %n stores its count
 * when `counts` is not 0; a pass that only measures, before a printer decides
 * whether the call is the host's, leaves memory as it was.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8' | 'u16' | 'u32' | 'ptr' | 'setU8' | 'setU32' | 'pointerBytes'>} guest
 * @param {ptr} buffer @param {u32} limit @param {ptr} format @param {ptr} list
 * @param {u32} counts @param {ptr} room  for a number's text @param {u32} style
 * @returns {u32}
 */
export function printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, buffer, limit,
    format, list, counts, room, style)
{
    /** @type {u32} */
    let out = 0;
    /** @type {u32} */
    let taken = 0;
    /** @type {ptr} */
    let at = format;
    for (;;)
    {
        const c = u8(at);
        if (c === 0)
        {
            return out;
        }
        at++;
        if (c !== 37)
        {
            if (out < limit)
            {
                setU8(buffer + out, c);
            }
            out++;
            continue;
        }
        let leftAlign = 0;
        let zeroPad = 0;
        let plus = 0;
        let space = 0;
        let alt = 0;
        for (;;)
        {
            const f = u8(at);
            if (f === 45)
            {
                leftAlign = 1;
            }
            else if (f === 48)
            {
                zeroPad = 1;
            }
            else if (f === 43)
            {
                plus = 1;
            }
            else if (f === 32)
            {
                space = 1;
            }
            else if (f === 35)
            {
                alt = 1;
            }
            else
            {
                break;
            }
            at++;
        }
        let width = 0;
        if (u8(at) === 42)
        {
            let given = 0;
            if (taken < VA_LIST_SLOTS)
            {
                given = u32(list + taken * pointerBytes) | 0;
            }
            taken++;
            if (given < 0)
            {
                leftAlign = 1;
                width = (0 - given) | 0;
            }
            else
            {
                width = given;
            }
            at++;
        }
        while (isDigit(u8(at)) !== 0)
        {
            width = (Math.imul(width, 10) + u8(at) - 48) | 0;
            at++;
        }
        let precision = -1;
        if (u8(at) === 46)
        {
            at++;
            if (u8(at) === 42)
            {
                let given = 0;
                if (taken < VA_LIST_SLOTS)
                {
                    given = u32(list + taken * pointerBytes) | 0;
                }
                taken++;
                precision = given < 0 ? -1 : given;
                at++;
            }
            else
            {
                precision = 0;
                while (isDigit(u8(at)) !== 0)
                {
                    precision = (Math.imul(precision, 10) + u8(at) - 48) | 0;
                    at++;
                }
            }
        }
        let short = 0;
        let long = 0;
        let wide64 = 0;
        for (;;)
        {
            const m = u8(at);
            if (m === 104)
            {
                short = 1;
            }
            else if (m === 108)
            {
                if (u8(at + 1) === 108)
                {
                    wide64 = 1;
                    at++;
                }
                else
                {
                    long |= 1;
                }
            }
            else if (m === 119)
            {
                long |= 2;
            }
            else if (m === 76 || m === 106)
            {
                wide64 = 1;
            }
            else if (m === 70 || m === 78)
            {
                // What `formatInGuest` let through of them says nothing here.
            }
            else if (m === 73 && u8(at + 1) === 54 && u8(at + 2) === 52)
            {
                wide64 = 1;
                at += 2;
            }
            else if (m === 73 && u8(at + 1) === 51 && u8(at + 2) === 50)
            {
                at += 2;
            }
            else if ((m === 73 || m === 122 || m === 116) && isInteger(u8(at + 1)) !== 0)
            {
                // size_t and ptrdiff_t: a pointer's size.
                if (pointerBytes === 8)
                {
                    wide64 = 1;
                }
            }
            else
            {
                break;
            }
            at++;
        }
        const conversion = u8(at);
        if (conversion === 0)
        {
            // The format ended inside a specification: nothing of it is written.
            return out;
        }
        at++;
        // What the conversion renders: a prefix of up to two bytes, then a
        // body of `zeros` zeros and `count` more, from a string or a value.
        let prefix0 = 0;
        let prefix1 = 0;
        let prefixLength = 0;
        let zeros = 0;
        let count = 0;
        let zeroable = 1;
        // 0 a byte, 1 a string, 2 decimal, 3 octal, 4 hex, 5 HEX, 6 a string of the other width
        let kind = 0;
        // `w`, `l` without `h`, or the capital form without `h`.
        const isOther = long > 1 || short === 0 && (long !== 0 || conversion === 83
            || conversion === 67) ? 1 : 0;
        /** @type {u32} */
        let value = 0;
        /** @type {ptr} */
        let text = 0;
        if (conversion === 37)
        {
            value = 37;
            count = 1;
        }
        else if (conversion === 99 || conversion === 67)
        {
            if (taken < VA_LIST_SLOTS)
            {
                value = (u32(list + taken * pointerBytes) & 0xff) >>> 0;
            }
            taken++;
            count = 1;
        }
        else if (conversion === 115 || conversion === 83)
        {
            if (taken < VA_LIST_SLOTS)
            {
                text = ptr(list + taken * pointerBytes);
            }
            taken++;
            kind = 1;
            const most = precision < 0 ? 0x7fffffff : precision;
            if (text === 0)
            {
                count = 6;
            }
            else if (isOther !== 0)
            {
                kind = 6;
                while (count < most && u16(text + count * 2) !== 0)
                {
                    count++;
                }
            }
            else
            {
                while (count < most && u8(text + count) !== 0)
                {
                    count++;
                }
            }
            if (precision >= 0 && count > precision)
            {
                count = precision;
            }
        }
        else if (wide64 !== 0 && isInteger(conversion) !== 0
            || pointerBytes === 8 && conversion === 112)
        {
            /** @type {ptr} */
            const where = list + taken * pointerBytes;
            taken += pointerBytes === 8 ? 1 : 2;
            /** @type {u32} */
            let low = u32(where);
            /** @type {u32} */
            let high = u32(where + 4);
            const isSigned = conversion === 100 || conversion === 105 ? 1 : 0;
            if (isSigned !== 0 && high >>> 31 !== 0)
            {
                high = (0 - high - (low === 0 ? 0 : 1)) >>> 0;
                low = (0 - low) >>> 0;
                prefix0 = 45;
                prefixLength = 1;
            }
            else if (isSigned !== 0 && (plus | space) !== 0)
            {
                prefix0 = plus !== 0 ? 43 : 32;
                prefixLength = 1;
            }
            const isHex = conversion === 120 || conversion === 88 || conversion === 112 ? 1 : 0;
            kind = 1;
            text = room;
            count = longText({ setU8 }, room, low, high,
                isHex !== 0 ? 4 : conversion === 111 ? 3 : 0,
                conversion === 120 ? 97 : 65);
            zeroable = precision < 0 ? 1 : 0;
            if (conversion === 112)
            {
                precision = 16;
                zeroable = 0;
            }
            else if (precision === 0 && (low | high) === 0)
            {
                count = 0;
            }
            if (precision > count)
            {
                zeros = (precision - count) | 0;
            }
            if (conversion === 111 && alt !== 0 && zeros === 0 && (count === 0 || u8(room) !== 48))
            {
                zeros = 1;
            }
            if (isHex !== 0 && alt !== 0 && ((low | high) !== 0 || conversion === 112))
            {
                prefix0 = 48;
                prefix1 = conversion === 120 ? 120 : 88;
                prefixLength = 2;
            }
        }
        else if (conversion === 100 || conversion === 105 || conversion === 117
            || conversion === 111 || conversion === 120 || conversion === 88)
        {
            let slot = 0;
            if (taken < VA_LIST_SLOTS)
            {
                slot = u32(list + taken * pointerBytes) | 0;
            }
            taken++;
            if (short !== 0)
            {
                slot = conversion === 100 || conversion === 105 ? slot << 16 >> 16
                    : slot & 0xffff;
            }
            kind = conversion === 111 ? 3 : conversion === 120 ? 4 : conversion === 88 ? 5 : 2;
            value = slot >>> 0;
            if ((conversion === 100 || conversion === 105) && slot < 0)
            {
                value = (0 - slot) >>> 0;
                prefix0 = 45;
                prefixLength = 1;
            }
            else if (conversion === 100 || conversion === 105)
            {
                if (plus !== 0)
                {
                    prefix0 = 43;
                    prefixLength = 1;
                }
                else if (space !== 0)
                {
                    prefix0 = 32;
                    prefixLength = 1;
                }
            }
            let digits = 1;
            if (kind === 2)
            {
                while (digits < 10 && value >= POWERS[digits])
                {
                    digits++;
                }
            }
            else if (kind === 3)
            {
                while (digits < 11 && (value >>> (digits * 3)) !== 0)
                {
                    digits++;
                }
            }
            else
            {
                while (digits < 8 && (value >>> (digits * 4)) !== 0)
                {
                    digits++;
                }
            }
            if (precision === 0 && value === 0)
            {
                digits = 0;
            }
            if (precision > digits)
            {
                zeros = (precision - digits) | 0;
            }
            if (kind === 3 && alt !== 0 && zeros === 0 && (digits === 0
                || (value >>> (((digits - 1) | 0) * 3)) !== 0))
            {
                // '#' on octal makes the text start with a zero, adding none
                // to one that does.
                zeros = 1;
            }
            if ((kind === 4 || kind === 5) && alt !== 0 && value !== 0)
            {
                prefix0 = 48;
                prefix1 = kind === 4 ? 120 : 88;
                prefixLength = 2;
            }
            count = digits;
            zeroable = precision < 0 ? 1 : 0;
        }
        else if (isReal(conversion) !== 0)
        {
            /** @type {ptr} */
            const where = list + taken * pointerBytes;
            taken += pointerBytes === 8 ? 1 : 2;
            if (u32(where + 4) >>> 31 !== 0)
            {
                prefix0 = 45;
                prefixLength = 1;
            }
            else if ((plus | space) !== 0)
            {
                prefix0 = plus !== 0 ? 43 : 32;
                prefixLength = 1;
            }
            kind = 1;
            text = room;
            count = realText({ u8, setU8 }, room, u32(where), u32(where + 4), conversion, precision,
                alt, style);
        }
        else if (conversion === 112)
        {
            if (taken < VA_LIST_SLOTS)
            {
                value = u32(list + taken * pointerBytes);
            }
            taken++;
            kind = 5;
            count = 8;
            zeroable = 0;
            if (alt !== 0)
            {
                prefix0 = 48;
                prefix1 = 88;
                prefixLength = 2;
            }
        }
        else if (conversion === 110)
        {
            /** @type {ptr} */
            let where = 0;
            if (taken < VA_LIST_SLOTS)
            {
                where = ptr(list + taken * pointerBytes);
            }
            taken++;
            if (where !== 0 && counts !== 0)
            {
                setU32(where, out);
            }
            zeroable = 0;
        }
        else
        {
            // A conversion msvcrt does not know is written as its own byte,
            // the '%' and all between dropped: "%w0s" is "0s".
            if (out < limit)
            {
                setU8(buffer + out, conversion);
            }
            out++;
            continue;
        }
        const missing = (width - prefixLength - zeros - count) | 0;
        let before = 0;
        let padZeros = 0;
        let after = 0;
        if (missing > 0 && leftAlign !== 0)
        {
            after = missing;
        }
        else if (missing > 0 && zeroPad !== 0 && zeroable !== 0)
        {
            padZeros = missing;
        }
        else if (missing > 0)
        {
            before = missing;
        }
        for (let i = 0; i < before; i++)
        {
            if (out < limit)
            {
                setU8(buffer + out, 32);
            }
            out++;
        }
        if (prefixLength > 0)
        {
            if (out < limit)
            {
                setU8(buffer + out, prefix0);
            }
            out++;
        }
        if (prefixLength > 1)
        {
            if (out < limit)
            {
                setU8(buffer + out, prefix1);
            }
            out++;
        }
        for (let i = 0; i < ((padZeros + zeros) | 0); i++)
        {
            if (out < limit)
            {
                setU8(buffer + out, 48);
            }
            out++;
        }
        for (let i = 0; i < count; i++)
        {
            let byte = value | 0;
            if (kind === 1)
            {
                byte = text === 0 ? NULL_TEXT[i] : u8(text + i);
            }
            else if (kind === 6)
            {
                byte = u16(text + i * 2);
            }
            else if (kind === 2)
            {
                // The digit at this place: the power of ten subtracted as often as it goes.
                /** @type {u32} */
                let power = POWERS[(count - 1 - i) | 0];
                let d = 0;
                while (value >= power)
                {
                    value = (value - power) >>> 0;
                    d++;
                }
                byte = (48 + d) | 0;
            }
            else if (kind === 3)
            {
                byte = (48 + ((value >>> (((count - 1 - i) | 0) * 3)) & 7)) | 0;
            }
            else if (kind === 4)
            {
                byte = digitByte((value >>> (((count - 1 - i) | 0) * 4)) & 15);
            }
            else if (kind === 5)
            {
                byte = digitByte((value >>> (((count - 1 - i) | 0) * 4)) & 15);
                if (byte >= 97)
                {
                    byte = (byte - 32) | 0;
                }
            }
            if (out < limit)
            {
                setU8(buffer + out, byte);
            }
            out++;
        }
        for (let i = 0; i < after; i++)
        {
            if (out < limit)
            {
                setU8(buffer + out, 32);
            }
            out++;
        }
    }
}

/**
 * How msvcrt writes its numbers now: `_set_output_format` may have asked for two-digit exponents.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32'>} guest
 * @returns {u32}
 */
export function styleOf({ u32 }){
    if (OUTPUT_FORMAT[0] === 0)
    {
        return ASK_THE_HOST;
    }
    return u32(OUTPUT_FORMAT[0]) !== 0 ? TWO_DIGITS : 0;
}

/**
 * int vsprintf(char *buffer, const char *format, va_list args): the text and
 * its terminator, however long; its length.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {ptr} format @param {ptr} list
 * @returns {i32}
 */
export function vsprintf({ u8, u16, u32, ptr, setU8, setU32, teb, host, pointerBytes }, buffer,
    format, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = styleOf({ u32 });
    if (buffer === 0 || format === 0
        || formatInGuest({ u8, u16, u32, ptr, pointerBytes }, format, list, style) === 0)
    {
        return host();
    }
    const total = printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, buffer, 0xffffffff,
        format, list, 1, numbers, style);
    setU8(buffer + total, 0);
    return total | 0;
}

/**
 * int _vsnprintf(char *buffer, size_t count, const char *format, va_list args):
 * at most `count` bytes, the terminator only when the text is shorter, and -1
 * when it did not fit. No buffer is the host's (a length asked for, or EINVAL).
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {u32} count @param {ptr} format
 * @param {ptr} list
 * @returns {i32}
 */
export function _vsnprintf({ u8, u16, u32, ptr, setU8, setU32, teb, host, pointerBytes }, buffer,
    count, format, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = styleOf({ u32 });
    if (buffer === 0 || format === 0
        || formatInGuest({ u8, u16, u32, ptr, pointerBytes }, format, list, style) === 0)
    {
        return host();
    }
    const total = printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, buffer, count,
        format,
        list, 1, numbers, style);
    if (total < count)
    {
        setU8(buffer + total, 0);
        return total | 0;
    }
    if (ERRNO[0] !== 0)
    {
        setU32(teb() + ERRNO[0], ERANGE);
    }
    return total > count ? -1 : total | 0;
}

/**
 * int _vscprintf(const char *format, va_list args): how long the text is, its
 * terminator left out.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} format @param {ptr} list
 * @returns {i32}
 */
export function _vscprintf({ u8, u16, u32, ptr, setU8, setU32, teb, host, pointerBytes }, format,
    list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = styleOf({ u32 });
    if (format === 0 || formatInGuest({ u8, u16, u32, ptr, pointerBytes }, format, list,
        style) === 0)
    {
        return host();
    }
    return printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, 0, 0, format, list, 1,
        numbers, style) | 0;
}

/**
 * int _vsnprintf_s(char *buffer, size_t size, size_t count, const char *format,
 * va_list args): at most `count` bytes and a terminator, in a buffer of
 * `size`; cut short, -1 with what fit kept under _TRUNCATE or a count the
 * buffer holds. A count the buffer cannot hold for a text that does not fit
 * empties the buffer with ERANGE, and an invalid parameter is EINVAL: both
 * the host's, found before a byte is written.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {u32} size @param {u32} count
 * @param {ptr} format @param {ptr} list
 * @returns {i32}
 */
export function _vsnprintf_s({ u8, u16, u32, ptr, setU8, setU32, teb, host, pointerBytes },
    buffer, size, count, format, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = styleOf({ u32 });
    if (buffer === 0 || size === 0 || format === 0
        || formatInGuest({ u8, u16, u32, ptr, pointerBytes }, format, list, style) === 0)
    {
        return host();
    }
    const room = (size - 1) >>> 0;
    /** @type {u32} */
    let limit = room;
    if (count !== 0xffffffff && count < room)
    {
        limit = count;
    }
    if (count !== 0xffffffff && count > room
        && printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, 0, 0, format, list, 0,
            numbers, style)
            > room)
    {
        return host();
    }
    const total = printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, buffer, limit,
        format,
        list, 1, numbers, style);
    if (total <= limit)
    {
        setU8(buffer + total, 0);
        return total | 0;
    }
    setU8(buffer + limit, 0);
    return -1;
}

/**
 * int vsprintf_s(char *buffer, size_t size, const char *format, va_list args):
 * the text and its terminator when both fit in `size`; a text that does not
 * fit (the buffer emptied, ERANGE) and an invalid parameter (EINVAL) are the
 * host's, found before a byte is written.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {u32} size @param {ptr} format
 * @param {ptr} list
 * @returns {i32}
 */
export function vsprintf_s({ u8, u16, u32, ptr, setU8, setU32, teb, host, pointerBytes }, buffer,
    size, format, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = styleOf({ u32 });
    if (buffer === 0 || size === 0 || format === 0
        || formatInGuest({ u8, u16, u32, ptr, pointerBytes }, format, list, style) === 0
        || printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, 0, 0, format, list, 0,
            numbers, style) >= size)
    {
        return host();
    }
    const total = printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, buffer, size,
        format,
        list, 1, numbers, style);
    setU8(buffer + total, 0);
    return total | 0;
}

/*
 * The UCRT's printers take an options quadword first: an `i64`, two slots
 * before the buffer at 32 bits and one register at 64, and the pointers after
 * it whole.
 */

/**
 * int __stdio_common_vsprintf(unsigned __int64 options, char *buffer,
 * size_t count, const char *format, _locale_t locale, va_list args): every
 * narrow sprintf, snprintf and _vsnprintf of a program built since 2015. The
 * options' STANDARD_SNPRINTF_BEHAVIOR (2) is C99's snprintf -- what fits of
 * `count` and a terminator, the whole text's length; without it _vsnprintf's
 * -- `count` bytes, a terminator only when the text is shorter, -1 when it
 * did not fit -- the last byte made the terminator under
 * LEGACY_VSPRINTF_NULL_TERMINATION (1). No buffer and no count asks for the
 * length; no buffer with a count, or no format, is EINVAL, the host's.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {i64} options @param {ptr} buffer @param {u32} count
 * @param {ptr} format @param {ptr} locale @param {ptr} list
 * @returns {i32}
 */
export function __stdio_common_vsprintf({ u8, u16, u32, ptr, setU8, setU32, teb, host,
    pointerBytes, low64 }, options, buffer, count, format, locale, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = (EXACT_DIGITS | ((low64(options) & 0x10) !== 0 ? 0 : TWO_DIGITS)
        | ((low64(options) & 0x20) !== 0 ? EVEN_TIES : 0)) >>> 0;
    if (format === 0 || formatInGuest({ u8, u16, u32, ptr, pointerBytes }, format, list,
        style) === 0
        || buffer === 0 && count !== 0)
    {
        return host();
    }
    // The length alone is a text rendered all the same: %n stores its count.
    if (buffer === 0 || count === 0 && (low64(options) & 2) !== 0)
    {
        return printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, 0, 0, format, list,
            1, numbers, style) | 0;
    }
    if ((low64(options) & 2) !== 0)
    {
        const room = (count - 1) >>> 0;
        const whole = printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, buffer, room,
            format,
            list, 1, numbers, style);
        setU8(buffer + (whole < room ? whole : room), 0);
        return whole | 0;
    }
    const total = printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, buffer, count,
        format,
        list, 1, numbers, style);
    if (total < count)
    {
        setU8(buffer + total, 0);
    }
    if (total <= count)
    {
        return total | 0;
    }
    if ((low64(options) & 1) !== 0 && count !== 0)
    {
        setU8(buffer + count - 1, 0);
    }
    return -1;
}

/**
 * int __stdio_common_vsprintf_s(unsigned __int64 options, char *buffer,
 * size_t size, const char *format, _locale_t locale, va_list args):
 * vsprintf_s, the UCRT's.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {i64} options @param {ptr} buffer @param {u32} size
 * @param {ptr} format @param {ptr} locale @param {ptr} list
 * @returns {i32}
 */
export function __stdio_common_vsprintf_s({ u8, u16, u32, ptr, setU8, setU32, teb, host,
    pointerBytes, low64 }, options, buffer, size, format, locale, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = (EXACT_DIGITS | ((low64(options) & 0x10) !== 0 ? 0 : TWO_DIGITS)
        | ((low64(options) & 0x20) !== 0 ? EVEN_TIES : 0)) >>> 0;
    if (buffer === 0 || size === 0 || format === 0
        || formatInGuest({ u8, u16, u32, ptr, pointerBytes }, format, list, style) === 0
        || printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, 0, 0, format, list, 0,
            numbers, style) >= size)
    {
        return host();
    }
    const total = printInto({ u8, u16, u32, ptr, setU8, setU32, pointerBytes }, buffer, size,
        format,
        list, 1, numbers, style);
    setU8(buffer + total, 0);
    return total | 0;
}

/**
 * `formatInGuest` over units: a narrow string or character is read by its bytes.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8' | 'u16' | 'u32' | 'ptr' | 'pointerBytes'>} guest @param {ptr} format
 * @param {ptr} list @param {u32} style
 * @returns {u32}
 */
export function formatInGuestWide({ u8, u16, u32, ptr, pointerBytes }, format, list, style){
    /** @type {ptr} */
    let at = format;
    // The slots before the conversion looked at, for what has to be looked at.
    /** @type {u32} */
    let taken = 0;
    for (;;)
    {
        const c = u16(at);
        if (c === 0)
        {
            return 1;
        }
        at += 2;
        if (c !== 37)
        {
            continue;
        }
        // The flags, the width and the precision, '*' among them.
        while (u16(at) === 45 || u16(at) === 48 || u16(at) === 43 || u16(at) === 32
            || u16(at) === 35)
        {
            at += 2;
        }
        if (u16(at) === 42)
        {
            taken++;
            at += 2;
        }
        while (isDigit(u16(at)) !== 0)
        {
            at += 2;
        }
        let precision = -1;
        if (u16(at) === 46)
        {
            at += 2;
            precision = 0;
            if (u16(at) === 42)
            {
                if (taken < VA_LIST_SLOTS)
                {
                    precision = u32(list + taken * pointerBytes) | 0;
                }
                if (precision < 0)
                {
                    precision = -1;
                }
                taken++;
                at += 2;
            }
            else
            {
                while (isDigit(u16(at)) !== 0)
                {
                    precision = (Math.imul(precision, 10) + u16(at) - 48) | 0;
                    at += 2;
                }
            }
        }
        let sawH = 0;
        let sawL = 0;
        let sawW = 0;
        let wide64 = 0;
        for (;;)
        {
            const m = u16(at);
            if (m === 104)
            {
                sawH = 1;
            }
            else if (m === 108)
            {
                if (u16(at + 2) === 108)
                {
                    wide64 = 1;
                    at += 2;
                }
                else
                {
                    sawL = 1;
                }
            }
            else if (m === 119)
            {
                sawW = 1;
            }
            else if (m === 76 || m === 106)
            {
                wide64 = 1;
            }
            else if (m === 78 || m === 70 && isLetter(u16(at + 2)) !== 0)
            {
                // Far and near: nothing to a flat address. An F before no
                // letter is the universal runtime's %F, the host's.
            }
            else if (m === 73 && u16(at + 2) === 54 && u16(at + 4) === 52)
            {
                wide64 = 1;
                at += 4;
            }
            else if (m === 73 && u16(at + 2) === 51 && u16(at + 4) === 50)
            {
                at += 4;
            }
            else if ((m === 73 || m === 122 || m === 116) && isInteger(u16(at + 2)) !== 0)
            {
                // size_t and ptrdiff_t: a pointer's size.
                if (pointerBytes === 8)
                {
                    wide64 = 1;
                }
            }
            else
            {
                break;
            }
            at += 2;
        }
        const conversion = u16(at);
        if (conversion === 0)
        {
            return 1;
        }
        at += 2;
        if (wide64 !== 0 && isInteger(conversion) !== 0)
        {
            if (taken > VA_LIST_SLOTS - 2)
            {
                return 0;
            }
            taken += pointerBytes === 8 ? 1 : 2;
            continue;
        }
        // A narrow string or character: `h` without `w`, or the capital form without `l` or `w`.
        // What of it is ASCII is the same in every page.
        const narrow = sawH !== 0 && sawW === 0 ? 1 : 0;
        const wide = sawW !== 0 || sawL !== 0 && sawH === 0 ? 1 : 0;
        if ((conversion === 115 || conversion === 99 || conversion === 83 || conversion === 67)
            && wide === 0 && (narrow !== 0 || conversion === 83 || conversion === 67)
            && taken < VA_LIST_SLOTS)
        {
            /** @type {ptr} */
            const from = list + taken * pointerBytes;
            if (conversion === 99 || conversion === 67)
            {
                if (u8(from) >= 0x80)
                {
                    return 0;
                }
            }
            else
            {
                /** @type {ptr} */
                let other = ptr(from);
                if (other !== 0)
                {
                    for (let left = precision; left !== 0 && u8(other) !== 0; left--)
                    {
                        if (u8(other) >= 0x80)
                        {
                            return 0;
                        }
                        other++;
                    }
                }
            }
        }
        if (isReal(conversion) !== 0)
        {
            // Eight bytes whatever its size letters say, in the window the host reads too.
            if (taken > VA_LIST_SLOTS - 2 || (style & ASK_THE_HOST) !== 0
                || realInGuest({ u32 }, list + taken * pointerBytes, precision) === 0)
            {
                return 0;
            }
            taken += pointerBytes === 8 ? 1 : 2;
            continue;
        }
        // %F and %a, which the runtimes read apart, and one no runtime knows, which a strict
        // printer refuses: the host's.
        if (isRendered(conversion) === 0)
        {
            return 0;
        }
        if (conversion !== 37)
        {
            taken++;
        }
    }
}

/**
 * `printInto` over units: a wide format rendered into a wide buffer, at most
 * `limit` units written and no terminator, the whole text's length in units
 * answered; %s and %c wide, %n the count of units.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8' | 'u16' | 'u32' | 'ptr' | 'setU8' | 'setU16' | 'setU32'
 *     | 'pointerBytes'>} guest
 * @param {ptr} buffer @param {u32} limit @param {ptr} format @param {ptr} list
 * @param {u32} counts @param {ptr} room  for a number's text @param {u32} style
 * @returns {u32}
 */
export function printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes }, buffer,
    limit, format, list, counts, room, style)
{
    /** @type {u32} */
    let out = 0;
    /** @type {u32} */
    let taken = 0;
    /** @type {ptr} */
    let at = format;
    for (;;)
    {
        const c = u16(at);
        if (c === 0)
        {
            return out;
        }
        at += 2;
        if (c !== 37)
        {
            if (out < limit)
            {
                setU16(buffer + out * 2, c);
            }
            out++;
            continue;
        }
        let leftAlign = 0;
        let zeroPad = 0;
        let plus = 0;
        let space = 0;
        let alt = 0;
        for (;;)
        {
            const f = u16(at);
            if (f === 45)
            {
                leftAlign = 1;
            }
            else if (f === 48)
            {
                zeroPad = 1;
            }
            else if (f === 43)
            {
                plus = 1;
            }
            else if (f === 32)
            {
                space = 1;
            }
            else if (f === 35)
            {
                alt = 1;
            }
            else
            {
                break;
            }
            at += 2;
        }
        let width = 0;
        if (u16(at) === 42)
        {
            let given = 0;
            if (taken < VA_LIST_SLOTS)
            {
                given = u32(list + taken * pointerBytes) | 0;
            }
            taken++;
            if (given < 0)
            {
                leftAlign = 1;
                width = (0 - given) | 0;
            }
            else
            {
                width = given;
            }
            at += 2;
        }
        while (isDigit(u16(at)) !== 0)
        {
            width = (Math.imul(width, 10) + u16(at) - 48) | 0;
            at += 2;
        }
        let precision = -1;
        if (u16(at) === 46)
        {
            at += 2;
            if (u16(at) === 42)
            {
                let given = 0;
                if (taken < VA_LIST_SLOTS)
                {
                    given = u32(list + taken * pointerBytes) | 0;
                }
                taken++;
                precision = given < 0 ? -1 : given;
                at += 2;
            }
            else
            {
                precision = 0;
                while (isDigit(u16(at)) !== 0)
                {
                    precision = (Math.imul(precision, 10) + u16(at) - 48) | 0;
                    at += 2;
                }
            }
        }
        let short = 0;
        let long = 0;
        let wide64 = 0;
        for (;;)
        {
            const m = u16(at);
            if (m === 104)
            {
                short = 1;
            }
            else if (m === 108)
            {
                if (u16(at + 2) === 108)
                {
                    wide64 = 1;
                    at += 2;
                }
                else
                {
                    long |= 1;
                }
            }
            else if (m === 119)
            {
                long |= 2;
            }
            else if (m === 76 || m === 106)
            {
                wide64 = 1;
            }
            else if (m === 70 || m === 78)
            {
                // What `formatInGuest` let through of them says nothing here.
            }
            else if (m === 73 && u16(at + 2) === 54 && u16(at + 4) === 52)
            {
                wide64 = 1;
                at += 4;
            }
            else if (m === 73 && u16(at + 2) === 51 && u16(at + 4) === 50)
            {
                at += 4;
            }
            else if ((m === 73 || m === 122 || m === 116) && isInteger(u16(at + 2)) !== 0)
            {
                // size_t and ptrdiff_t: a pointer's size.
                if (pointerBytes === 8)
                {
                    wide64 = 1;
                }
            }
            else
            {
                break;
            }
            at += 2;
        }
        const conversion = u16(at);
        if (conversion === 0)
        {
            // The format ended inside a specification: nothing of it is written.
            return out;
        }
        at += 2;
        // What the conversion renders: a prefix of up to two bytes, then a
        // body of `zeros` zeros and `count` more, from a string or a value.
        let prefix0 = 0;
        let prefix1 = 0;
        let prefixLength = 0;
        let zeros = 0;
        let count = 0;
        let zeroable = 1;
        // 0 a byte, 1 a string, 2 decimal, 3 octal, 4 hex, 5 HEX, 6 a string of the other width
        let kind = 0;
        // `h` without `w`, or the capital form without `l` or `w`.
        const isOther = long < 2 && (short !== 0 || long === 0 && (conversion === 83
            || conversion === 67)) ? 1 : 0;
        /** @type {u32} */
        let value = 0;
        /** @type {ptr} */
        let text = 0;
        if (conversion === 37)
        {
            value = 37;
            count = 1;
        }
        else if (conversion === 99 || conversion === 67)
        {
            if (taken < VA_LIST_SLOTS)
            {
                value = (u32(list + taken * pointerBytes) & (isOther !== 0 ? 0xff : 0xffff)) >>> 0;
            }
            taken++;
            count = 1;
        }
        else if (conversion === 115 || conversion === 83)
        {
            if (taken < VA_LIST_SLOTS)
            {
                text = ptr(list + taken * pointerBytes);
            }
            taken++;
            kind = 1;
            const most = precision < 0 ? 0x7fffffff : precision;
            if (text === 0)
            {
                count = 6;
            }
            else if (isOther !== 0)
            {
                kind = 6;
                while (count < most && u8(text + count) !== 0)
                {
                    count++;
                }
            }
            else
            {
                while (count < most && u16(text + count * 2) !== 0)
                {
                    count++;
                }
            }
            if (precision >= 0 && count > precision)
            {
                count = precision;
            }
        }
        else if (wide64 !== 0 && isInteger(conversion) !== 0
            || pointerBytes === 8 && conversion === 112)
        {
            /** @type {ptr} */
            const where = list + taken * pointerBytes;
            taken += pointerBytes === 8 ? 1 : 2;
            /** @type {u32} */
            let low = u32(where);
            /** @type {u32} */
            let high = u32(where + 4);
            const isSigned = conversion === 100 || conversion === 105 ? 1 : 0;
            if (isSigned !== 0 && high >>> 31 !== 0)
            {
                high = (0 - high - (low === 0 ? 0 : 1)) >>> 0;
                low = (0 - low) >>> 0;
                prefix0 = 45;
                prefixLength = 1;
            }
            else if (isSigned !== 0 && (plus | space) !== 0)
            {
                prefix0 = plus !== 0 ? 43 : 32;
                prefixLength = 1;
            }
            const isHex = conversion === 120 || conversion === 88 || conversion === 112 ? 1 : 0;
            kind = 6;
            text = room;
            count = longText({ setU8 }, room, low, high,
                isHex !== 0 ? 4 : conversion === 111 ? 3 : 0,
                conversion === 120 ? 97 : 65);
            zeroable = precision < 0 ? 1 : 0;
            if (conversion === 112)
            {
                precision = 16;
                zeroable = 0;
            }
            else if (precision === 0 && (low | high) === 0)
            {
                count = 0;
            }
            if (precision > count)
            {
                zeros = (precision - count) | 0;
            }
            if (conversion === 111 && alt !== 0 && zeros === 0 && (count === 0 || u8(room) !== 48))
            {
                zeros = 1;
            }
            if (isHex !== 0 && alt !== 0 && ((low | high) !== 0 || conversion === 112))
            {
                prefix0 = 48;
                prefix1 = conversion === 120 ? 120 : 88;
                prefixLength = 2;
            }
        }
        else if (conversion === 100 || conversion === 105 || conversion === 117
            || conversion === 111 || conversion === 120 || conversion === 88)
        {
            let slot = 0;
            if (taken < VA_LIST_SLOTS)
            {
                slot = u32(list + taken * pointerBytes) | 0;
            }
            taken++;
            if (short !== 0)
            {
                slot = conversion === 100 || conversion === 105 ? slot << 16 >> 16
                    : slot & 0xffff;
            }
            kind = conversion === 111 ? 3 : conversion === 120 ? 4 : conversion === 88 ? 5 : 2;
            value = slot >>> 0;
            if ((conversion === 100 || conversion === 105) && slot < 0)
            {
                value = (0 - slot) >>> 0;
                prefix0 = 45;
                prefixLength = 1;
            }
            else if (conversion === 100 || conversion === 105)
            {
                if (plus !== 0)
                {
                    prefix0 = 43;
                    prefixLength = 1;
                }
                else if (space !== 0)
                {
                    prefix0 = 32;
                    prefixLength = 1;
                }
            }
            let digits = 1;
            if (kind === 2)
            {
                while (digits < 10 && value >= POWERS[digits])
                {
                    digits++;
                }
            }
            else if (kind === 3)
            {
                while (digits < 11 && (value >>> (digits * 3)) !== 0)
                {
                    digits++;
                }
            }
            else
            {
                while (digits < 8 && (value >>> (digits * 4)) !== 0)
                {
                    digits++;
                }
            }
            if (precision === 0 && value === 0)
            {
                digits = 0;
            }
            if (precision > digits)
            {
                zeros = (precision - digits) | 0;
            }
            if (kind === 3 && alt !== 0 && zeros === 0 && (digits === 0
                || (value >>> (((digits - 1) | 0) * 3)) !== 0))
            {
                // '#' on octal makes the text start with a zero, adding none
                // to one that does.
                zeros = 1;
            }
            if ((kind === 4 || kind === 5) && alt !== 0 && value !== 0)
            {
                prefix0 = 48;
                prefix1 = kind === 4 ? 120 : 88;
                prefixLength = 2;
            }
            count = digits;
            zeroable = precision < 0 ? 1 : 0;
        }
        else if (isReal(conversion) !== 0)
        {
            /** @type {ptr} */
            const where = list + taken * pointerBytes;
            taken += pointerBytes === 8 ? 1 : 2;
            if (u32(where + 4) >>> 31 !== 0)
            {
                prefix0 = 45;
                prefixLength = 1;
            }
            else if ((plus | space) !== 0)
            {
                prefix0 = plus !== 0 ? 43 : 32;
                prefixLength = 1;
            }
            kind = 6;
            text = room;
            count = realText({ u8, setU8 }, room, u32(where), u32(where + 4), conversion, precision,
                alt, style);
        }
        else if (conversion === 112)
        {
            if (taken < VA_LIST_SLOTS)
            {
                value = u32(list + taken * pointerBytes);
            }
            taken++;
            kind = 5;
            count = 8;
            zeroable = 0;
            if (alt !== 0)
            {
                prefix0 = 48;
                prefix1 = 88;
                prefixLength = 2;
            }
        }
        else if (conversion === 110)
        {
            /** @type {ptr} */
            let where = 0;
            if (taken < VA_LIST_SLOTS)
            {
                where = ptr(list + taken * pointerBytes);
            }
            taken++;
            if (where !== 0 && counts !== 0)
            {
                setU32(where, out);
            }
            zeroable = 0;
        }
        else
        {
            // A conversion msvcrt does not know is written as its own byte,
            // the '%' and all between dropped: "%w0s" is "0s".
            if (out < limit)
            {
                setU16(buffer + out * 2, conversion);
            }
            out++;
            continue;
        }
        const missing = (width - prefixLength - zeros - count) | 0;
        let before = 0;
        let padZeros = 0;
        let after = 0;
        if (missing > 0 && leftAlign !== 0)
        {
            after = missing;
        }
        else if (missing > 0 && zeroPad !== 0 && zeroable !== 0)
        {
            padZeros = missing;
        }
        else if (missing > 0)
        {
            before = missing;
        }
        for (let i = 0; i < before; i++)
        {
            if (out < limit)
            {
                setU16(buffer + out * 2, 32);
            }
            out++;
        }
        if (prefixLength > 0)
        {
            if (out < limit)
            {
                setU16(buffer + out * 2, prefix0);
            }
            out++;
        }
        if (prefixLength > 1)
        {
            if (out < limit)
            {
                setU16(buffer + out * 2, prefix1);
            }
            out++;
        }
        for (let i = 0; i < ((padZeros + zeros) | 0); i++)
        {
            if (out < limit)
            {
                setU16(buffer + out * 2, 48);
            }
            out++;
        }
        for (let i = 0; i < count; i++)
        {
            let byte = value | 0;
            if (kind === 1)
            {
                byte = text === 0 ? NULL_TEXT[i] : u16(text + i * 2);
            }
            else if (kind === 6)
            {
                byte = u8(text + i);
            }
            else if (kind === 2)
            {
                // The digit at this place: the power of ten subtracted as often as it goes.
                /** @type {u32} */
                let power = POWERS[(count - 1 - i) | 0];
                let d = 0;
                while (value >= power)
                {
                    value = (value - power) >>> 0;
                    d++;
                }
                byte = (48 + d) | 0;
            }
            else if (kind === 3)
            {
                byte = (48 + ((value >>> (((count - 1 - i) | 0) * 3)) & 7)) | 0;
            }
            else if (kind === 4)
            {
                byte = digitByte((value >>> (((count - 1 - i) | 0) * 4)) & 15);
            }
            else if (kind === 5)
            {
                byte = digitByte((value >>> (((count - 1 - i) | 0) * 4)) & 15);
                if (byte >= 97)
                {
                    byte = (byte - 32) | 0;
                }
            }
            if (out < limit)
            {
                setU16(buffer + out * 2, byte);
            }
            out++;
        }
        for (let i = 0; i < after; i++)
        {
            if (out < limit)
            {
                setU16(buffer + out * 2, 32);
            }
            out++;
        }
    }
}

/**
 * int _vsnwprintf(wchar_t *buffer, size_t count, const wchar_t *format,
 * va_list args): _vsnprintf in units, %s a wide string -- at most `count`
 * units, the terminator only when the text is shorter, -1 when it did not
 * fit; no buffer and no count the length. No format, or no buffer for a
 * count, is EINVAL, the host's.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {u32} count @param {ptr} format
 * @param {ptr} list
 * @returns {i32}
 */
export function _vsnwprintf({ u8, u16, u32, ptr, setU8, setU16, setU32, teb, host, pointerBytes },
    buffer, count, format, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = styleOf({ u32 });
    if (format === 0 || formatInGuestWide({ u8, u16, u32, ptr, pointerBytes }, format, list,
        style) === 0
        || buffer === 0 && count !== 0)
    {
        return host();
    }
    if (buffer === 0)
    {
        return printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes }, 0, 0,
            format, list,
            1, numbers, style) | 0;
    }
    const total = printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes },
        buffer, count,
        format, list, 1, numbers, style);
    if (total < count)
    {
        setU16(buffer + total * 2, 0);
        return total | 0;
    }
    if (ERRNO[0] !== 0)
    {
        setU32(teb() + ERRNO[0], ERANGE);
    }
    return total > count ? -1 : total | 0;
}

/**
 * int vswprintf(wchar_t *buffer, const wchar_t *format, va_list args),
 * msvcrt's own with no count: the text and its terminator, however long.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {ptr} format @param {ptr} list
 * @returns {i32}
 */
export function vswprintf({ u8, u16, u32, ptr, setU8, setU16, setU32, teb, host, pointerBytes },
    buffer, format, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = styleOf({ u32 });
    if (buffer === 0 || format === 0 || formatInGuestWide({ u8, u16, u32, ptr, pointerBytes },
        format, list, style) === 0)
    {
        return host();
    }
    const total = printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes },
        buffer, 0xffffffff,
        format, list, 1, numbers, style);
    setU16(buffer + total * 2, 0);
    return total | 0;
}

/**
 * int _vscwprintf(const wchar_t *format, va_list args): how many units the
 * text is, its terminator left out.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} format @param {ptr} list
 * @returns {i32}
 */
export function _vscwprintf({ u8, u16, u32, ptr, setU8, setU16, setU32, teb, host, pointerBytes },
    format, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = styleOf({ u32 });
    if (format === 0 || formatInGuestWide({ u8, u16, u32, ptr, pointerBytes }, format, list,
        style) === 0)
    {
        return host();
    }
    return printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes }, 0, 0, format,
        list,
        1, numbers, style) | 0;
}

/**
 * int vswprintf_s(wchar_t *buffer, size_t size, const wchar_t *format,
 * va_list args): the text and its terminator when both fit in `size` units;
 * one that does not (the buffer emptied, ERANGE) and an invalid parameter
 * (EINVAL) the host's, found before a unit is written.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {u32} size @param {ptr} format
 * @param {ptr} list
 * @returns {i32}
 */
export function vswprintf_s({ u8, u16, u32, ptr, setU8, setU16, setU32, teb, host, pointerBytes },
    buffer, size, format, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = styleOf({ u32 });
    if (buffer === 0 || size === 0 || format === 0
        || formatInGuestWide({ u8, u16, u32, ptr, pointerBytes }, format, list, style) === 0
        || printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes }, 0, 0, format,
            list, 0, numbers, style)
            >= size)
    {
        return host();
    }
    const total = printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes },
        buffer, size,
        format, list, 1, numbers, style);
    setU16(buffer + total * 2, 0);
    return total | 0;
}

/**
 * int __stdio_common_vswprintf(unsigned __int64 options, wchar_t *buffer,
 * size_t count, const wchar_t *format, _locale_t locale, va_list args):
 * `__stdio_common_vsprintf` in units -- every swprintf, _snwprintf and
 * _vsnwprintf of a program built since 2015.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {i64} options @param {ptr} buffer @param {u32} count
 * @param {ptr} format @param {ptr} locale @param {ptr} list
 * @returns {i32}
 */
export function __stdio_common_vswprintf({ u8, u16, u32, ptr, setU8, setU16, setU32, teb, host,
    pointerBytes, low64 }, options, buffer, count, format, locale, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = (EXACT_DIGITS | ((low64(options) & 0x10) !== 0 ? 0 : TWO_DIGITS)
        | ((low64(options) & 0x20) !== 0 ? EVEN_TIES : 0)) >>> 0;
    if (format === 0 || formatInGuestWide({ u8, u16, u32, ptr, pointerBytes }, format, list,
        style) === 0
        || buffer === 0 && count !== 0)
    {
        return host();
    }
    // The length alone is a text rendered all the same: %n stores its count.
    if (buffer === 0 || count === 0 && (low64(options) & 2) !== 0)
    {
        return printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes }, 0, 0,
            format, list, 1, numbers, style)
            | 0;
    }
    if ((low64(options) & 2) !== 0)
    {
        const room = (count - 1) >>> 0;
        const whole = printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes },
            buffer, room,
            format, list, 1, numbers, style);
        setU16(buffer + (whole < room ? whole : room) * 2, 0);
        return whole | 0;
    }
    const total = printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes },
        buffer, count,
        format, list, 1, numbers, style);
    if (total < count)
    {
        setU16(buffer + total * 2, 0);
    }
    if (total <= count)
    {
        return total | 0;
    }
    if ((low64(options) & 1) !== 0 && count !== 0)
    {
        setU16(buffer + count * 2 - 2, 0);
    }
    return -1;
}

/**
 * int __stdio_common_vswprintf_s(unsigned __int64 options, wchar_t *buffer,
 * size_t size, const wchar_t *format, _locale_t locale, va_list args):
 * vswprintf_s, the UCRT's.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {i64} options @param {ptr} buffer @param {u32} size
 * @param {ptr} format @param {ptr} locale @param {ptr} list
 * @returns {i32}
 */
export function __stdio_common_vswprintf_s({ u8, u16, u32, ptr, setU8, setU16, setU32, teb, host,
    pointerBytes, low64 }, options, buffer, size, format, locale, list)
{
    /** @type {ptr} */
    const numbers = teb() + PRINT_ROOM[0];
    const style = (EXACT_DIGITS | ((low64(options) & 0x10) !== 0 ? 0 : TWO_DIGITS)
        | ((low64(options) & 0x20) !== 0 ? EVEN_TIES : 0)) >>> 0;
    if (buffer === 0 || size === 0 || format === 0
        || formatInGuestWide({ u8, u16, u32, ptr, pointerBytes }, format, list, style) === 0
        || printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes }, 0, 0, format,
            list, 0, numbers, style)
            >= size)
    {
        return host();
    }
    const total = printIntoWide({ u8, u16, u32, ptr, setU8, setU16, setU32, pointerBytes },
        buffer, size,
        format, list, 1, numbers, style);
    setU16(buffer + total * 2, 0);
    return total | 0;
}
