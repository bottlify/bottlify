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
 * conversion in it is one this code renders -- the integers of 32 bits and
 * fewer, a byte, a narrow string, a pointer, %n, %%, the %f of a value whose
 * digits every runtime writes alike (`fixedTail`) and the letters msvcrt
 * writes as themselves -- and a format with anything else, another double, a
 * 64-bit integer, a wide string or a counted one, goes to the host's printer
 * whole, before a byte is written. `printInto` then renders it as
 * `format.js` does, conversion for conversion: the same flags, the width and
 * precision read from the arguments ("%*1d" with 1 a width of eleven), the
 * same padding, a '0' flag padding a string with zeros, and a format that
 * ends inside a specification ending the text there. The arguments are the
 * slots of the `va_list` in order, those past the host's window of
 * VA_LIST_SLOTS read as zeros as the host reads them.
 *
 * The text is bytes as the format's and its strings' bytes are -- the
 * host's printer reads and writes them in the ANSI page, which is the same
 * bytes a byte at a time -- and its length is counted in bytes.
 *
 * A 64-bit process runs the same source compiled to x86-64 (`inguest-print.x64.js`):
 * a slot of its `va_list` is eight bytes (`pointerBytes`), an integer the lower half
 * of one, and a pointer (%p) or a size_t (%Iu, %zu, %tu), eight bytes there, goes to
 * the host's printer with the rest of what this code does not render.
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

/**
 * Where in the thread's block 2013's runtime, which sets errno for a text without room for its
 * terminator, is told of one written already: whose list it was, and in its lowest bit whether
 * the text was longer than the room. Zero in the others', which are not told.
 */
export const CUT_SHORT = new Uint32Array(1);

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

/** The most places after the point a %f here has, those of a 32-bit integer. */
const MOST_PLACES = 9;
/** `fixedTail`'s answer for a double the host's printer writes. */
const NOT_HERE = 0xffffffff;

/**
 * 1 when every conversion of a format is one `printInto` renders with these arguments, else 0.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8' | 'u32' | 'pointerBytes'>} guest @param {ptr} format
 * @param {ptr} list
 * @returns {u32}
 */
export function formatInGuest({ u8, u32, pointerBytes }, format, list){
    /** @type {ptr} */
    let at = format;
    // The slots before the conversion looked at, for the double of a %f.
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
        let precision = 6;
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
                    precision = 6;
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
        // A pointer of eight bytes is sixteen digits, past what printInto renders.
        if (pointerBytes === 8)
        {
            if (conversion === 112)
            {
                return 0;
            }
        }
        at++;
        if (wide64 !== 0 && isInteger(conversion) !== 0)
        {
            return 0;
        }
        // A wide string or character: `w`, or `l` without `h`, or the capital form.
        const narrow = sawH !== 0 && sawW === 0 ? 1 : 0;
        const wide = sawW !== 0 || sawL !== 0 && sawH === 0 ? 1 : 0;
        if ((conversion === 115 || conversion === 99 || conversion === 83 || conversion === 67)
            && narrow === 0 && (wide !== 0 || conversion === 83 || conversion === 67))
        {
            return 0;
        }
        if (conversion === 102)
        {
            // Eight bytes whatever its size letters say, in the window the host reads too.
            if (taken > VA_LIST_SLOTS - 2
                || fixedTail({ u32 }, list + taken * pointerBytes, precision >>> 0) === NOT_HERE)
            {
                return 0;
            }
            taken += pointerBytes === 8 ? 1 : 2;
            continue;
        }
        // Another double, %F and %a, which the runtimes read apart, and one no runtime knows,
        // which a strict printer refuses: the host's.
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
 * @param {Pick<Guest, 'u8' | 'u32' | 'ptr' | 'setU8' | 'setU32' | 'pointerBytes'>} guest
 * @param {ptr} buffer @param {u32} limit @param {ptr} format @param {ptr} list
 * @param {u32} counts
 * @returns {u32}
 */
export function printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, buffer, limit, format,
    list, counts)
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
                    at++;
                }
            }
            else if (m === 119 || m === 76 || m === 106 || m === 70 || m === 78)
            {
                // What `formatInGuest` let through of them says nothing here.
            }
            else if (m === 73 && u8(at + 1) === 54 && u8(at + 2) === 52)
            {
                at += 2;
            }
            else if (m === 73 && u8(at + 1) === 51 && u8(at + 2) === 50)
            {
                at += 2;
            }
            else if ((m === 73 || m === 122 || m === 116) && isInteger(u8(at + 1)) !== 0)
            {
                // size_t and ptrdiff_t: four bytes here.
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
        // 0 a byte, 1 a string, 2 decimal, 3 octal, 4 hex, 5 HEX, 6 a double's digits
        let kind = 0;
        // Of a double: the digits before its point, those after it, and how many each are.
        /** @type {u32} */
        let tail = 0;
        let ahead = 0;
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
        else if (conversion === 102)
        {
            const places = precision < 0 ? 6 : precision;
            /** @type {ptr} */
            const where = list + taken * pointerBytes;
            taken += pointerBytes === 8 ? 1 : 2;
            value = wholePart({ u32 }, where);
            tail = fixedTail({ u32 }, where, places >>> 0);
            if (tail === POWERS[places])
            {
                tail = 0;
                value = (value + 1) >>> 0;
            }
            if (u32(where + 4) >>> 31 !== 0)
            {
                prefix0 = 45;
                prefixLength = 1;
            }
            else if (plus !== 0)
            {
                prefix0 = 43;
                prefixLength = 1;
            }
            else if (space !== 0)
            {
                prefix0 = 32;
                prefixLength = 1;
            }
            ahead = 1;
            while (ahead < 10 && value >= POWERS[ahead])
            {
                ahead++;
            }
            kind = 6;
            count = (ahead + places + (places !== 0 || alt !== 0 ? 1 : 0)) | 0;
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
            else if (kind === 6 && i === ahead)
            {
                byte = 46;
                // From here on the digits are those after the point.
                value = tail;
            }
            else if (kind === 2 || kind === 6)
            {
                // The digit at this place: the power of ten subtracted as often as it goes.
                /** @type {u32} */
                let power = POWERS[((kind === 6 && i < ahead ? ahead : count) - 1 - i) | 0];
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
 * int vsprintf(char *buffer, const char *format, va_list args): the text and
 * its terminator, however long; its length.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {ptr} format @param {ptr} list
 * @returns {i32}
 */
export function vsprintf({ u8, u32, ptr, setU8, setU32, host, pointerBytes }, buffer, format, list){
    if (buffer === 0 || format === 0
        || formatInGuest({ u8, u32, pointerBytes }, format, list) === 0)
    {
        return host();
    }
    const total = printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, buffer, 0xffffffff,
        format, list, 1);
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
export function _vsnprintf({ u8, u32, ptr, setU8, setU32, teb, host, pointerBytes }, buffer,
    count, format, list)
{
    if (buffer === 0 || format === 0
        || formatInGuest({ u8, u32, pointerBytes }, format, list) === 0)
    {
        return host();
    }
    const total = printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, buffer, count, format,
        list, 1);
    if (total < count)
    {
        setU8(buffer + total, 0);
        return total | 0;
    }
    if (CUT_SHORT[0] === 0)
    {
        return total > count ? -1 : total | 0;
    }
    setU32(teb() + CUT_SHORT[0], (list | (total > count ? 1 : 0)) >>> 0);
    return host();
}

/**
 * int _vscprintf(const char *format, va_list args): how long the text is, its
 * terminator left out.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} format @param {ptr} list
 * @returns {i32}
 */
export function _vscprintf({ u8, u32, ptr, setU8, setU32, host, pointerBytes }, format, list){
    if (format === 0 || formatInGuest({ u8, u32, pointerBytes }, format, list) === 0)
    {
        return host();
    }
    return printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, 0, 0, format, list, 1) | 0;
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
export function _vsnprintf_s({ u8, u32, ptr, setU8, setU32, host, pointerBytes }, buffer, size,
    count, format, list)
{
    if (buffer === 0 || size === 0 || format === 0
        || formatInGuest({ u8, u32, pointerBytes }, format, list) === 0)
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
        && printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, 0, 0, format, list, 0)
            > room)
    {
        return host();
    }
    const total = printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, buffer, limit, format,
        list, 1);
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
export function vsprintf_s({ u8, u32, ptr, setU8, setU32, host, pointerBytes }, buffer, size,
    format, list)
{
    if (buffer === 0 || size === 0 || format === 0
        || formatInGuest({ u8, u32, pointerBytes }, format, list) === 0
        || printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, 0, 0, format, list, 0) >= size)
    {
        return host();
    }
    const total = printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, buffer, size, format,
        list, 1);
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
export function __stdio_common_vsprintf({ u8, u32, ptr, setU8, setU32, host, pointerBytes,
    low64 }, options, buffer, count, format, locale, list)
{
    if (format === 0 || formatInGuest({ u8, u32, pointerBytes }, format, list) === 0
        || buffer === 0 && count !== 0)
    {
        return host();
    }
    // The length alone is a text rendered all the same: %n stores its count.
    if (buffer === 0 || count === 0 && (low64(options) & 2) !== 0)
    {
        return printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, 0, 0, format, list, 1) | 0;
    }
    if ((low64(options) & 2) !== 0)
    {
        const room = (count - 1) >>> 0;
        const whole = printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, buffer, room, format,
            list, 1);
        setU8(buffer + (whole < room ? whole : room), 0);
        return whole | 0;
    }
    const total = printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, buffer, count, format,
        list, 1);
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
export function __stdio_common_vsprintf_s({ u8, u32, ptr, setU8, setU32, host, pointerBytes },
    options, buffer, size, format, locale, list)
{
    if (buffer === 0 || size === 0 || format === 0
        || formatInGuest({ u8, u32, pointerBytes }, format, list) === 0
        || printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, 0, 0, format, list, 0) >= size)
    {
        return host();
    }
    const total = printInto({ u8, u32, ptr, setU8, setU32, pointerBytes }, buffer, size, format,
        list, 1);
    setU8(buffer + total, 0);
    return total | 0;
}

/**
 * 1 when every conversion of a wide format is one `printIntoWide` renders,
 * else 0: `formatInGuest` over units, a narrow string or character -- which
 * the ANSI page widens -- the host's.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u16' | 'pointerBytes'>} guest @param {ptr} format
 * @returns {u32}
 */
export function formatInGuestWide({ u16, pointerBytes }, format){
    /** @type {ptr} */
    let at = format;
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
            at += 2;
        }
        while (isDigit(u16(at)) !== 0)
        {
            at += 2;
        }
        if (u16(at) === 46)
        {
            at += 2;
            if (u16(at) === 42)
            {
                at += 2;
            }
            else
            {
                while (isDigit(u16(at)) !== 0)
                {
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
        // A pointer of eight bytes is sixteen digits, past what printInto renders.
        if (pointerBytes === 8)
        {
            if (conversion === 112)
            {
                return 0;
            }
        }
        at += 2;
        if (wide64 !== 0 && isInteger(conversion) !== 0)
        {
            return 0;
        }
        // A narrow string or character, which the ANSI page widens: `h` without `w`, or
        // the capital form without `l` or `w` -- in a wide printer the small one is wide.
        const narrow = sawH !== 0 && sawW === 0 ? 1 : 0;
        const wide = sawW !== 0 || sawL !== 0 && sawH === 0 ? 1 : 0;
        if ((conversion === 115 || conversion === 99 || conversion === 83 || conversion === 67)
            && wide === 0 && (narrow !== 0 || conversion === 83 || conversion === 67))
        {
            return 0;
        }
        // A double, %F and %a, which the runtimes read apart, and one no runtime knows,
        // which a strict printer refuses: the host's.
        if (isRendered(conversion) === 0)
        {
            return 0;
        }
    }
}

/**
 * `printInto` over units: a wide format rendered into a wide buffer, at most
 * `limit` units written and no terminator, the whole text's length in units
 * answered; %s and %c wide, %n the count of units.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u16' | 'u32' | 'ptr' | 'setU16' | 'setU32' | 'pointerBytes'>} guest
 * @param {ptr} buffer @param {u32} limit @param {ptr} format @param {ptr} list
 * @param {u32} counts
 * @returns {u32}
 */
export function printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, buffer, limit,
    format, list, counts)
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
                    at += 2;
                }
            }
            else if (m === 119 || m === 76 || m === 106 || m === 70 || m === 78)
            {
                // What `formatInGuest` let through of them says nothing here.
            }
            else if (m === 73 && u16(at + 2) === 54 && u16(at + 4) === 52)
            {
                at += 4;
            }
            else if (m === 73 && u16(at + 2) === 51 && u16(at + 4) === 50)
            {
                at += 4;
            }
            else if ((m === 73 || m === 122 || m === 116) && isInteger(u16(at + 2)) !== 0)
            {
                // size_t and ptrdiff_t: four bytes here.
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
        // 0 a byte, 1 a string, 2 decimal, 3 octal, 4 hex, 5 HEX
        let kind = 0;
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
                value = (u32(list + taken * pointerBytes) & 0xffff) >>> 0;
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
export function _vsnwprintf({ u16, u32, ptr, setU16, setU32, teb, host, pointerBytes }, buffer,
    count, format, list)
{
    if (format === 0 || formatInGuestWide({ u16, pointerBytes }, format) === 0
        || buffer === 0 && count !== 0)
    {
        return host();
    }
    if (buffer === 0)
    {
        return printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, 0, 0, format, list,
            1) | 0;
    }
    const total = printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, buffer, count,
        format, list, 1);
    if (total < count)
    {
        setU16(buffer + total * 2, 0);
        return total | 0;
    }
    if (CUT_SHORT[0] === 0)
    {
        return total > count ? -1 : total | 0;
    }
    setU32(teb() + CUT_SHORT[0], (list | (total > count ? 1 : 0)) >>> 0);
    return host();
}

/**
 * int vswprintf(wchar_t *buffer, const wchar_t *format, va_list args),
 * msvcrt's own with no count: the text and its terminator, however long.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} buffer @param {ptr} format @param {ptr} list
 * @returns {i32}
 */
export function vswprintf({ u16, u32, ptr, setU16, setU32, host, pointerBytes }, buffer, format,
    list)
{
    if (buffer === 0 || format === 0 || formatInGuestWide({ u16, pointerBytes }, format) === 0)
    {
        return host();
    }
    const total = printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, buffer, 0xffffffff,
        format, list, 1);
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
export function _vscwprintf({ u16, u32, ptr, setU16, setU32, host, pointerBytes }, format, list){
    if (format === 0 || formatInGuestWide({ u16, pointerBytes }, format) === 0)
    {
        return host();
    }
    return printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, 0, 0, format, list,
        1) | 0;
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
export function vswprintf_s({ u16, u32, ptr, setU16, setU32, host, pointerBytes }, buffer, size,
    format, list)
{
    if (buffer === 0 || size === 0 || format === 0
        || formatInGuestWide({ u16, pointerBytes }, format) === 0
        || printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, 0, 0, format, list, 0)
            >= size)
    {
        return host();
    }
    const total = printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, buffer, size,
        format, list, 1);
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
export function __stdio_common_vswprintf({ u16, u32, ptr, setU16, setU32, host, pointerBytes,
    low64 }, options, buffer, count, format, locale, list)
{
    if (format === 0 || formatInGuestWide({ u16, pointerBytes }, format) === 0
        || buffer === 0 && count !== 0)
    {
        return host();
    }
    // The length alone is a text rendered all the same: %n stores its count.
    if (buffer === 0 || count === 0 && (low64(options) & 2) !== 0)
    {
        return printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, 0, 0, format, list, 1)
            | 0;
    }
    if ((low64(options) & 2) !== 0)
    {
        const room = (count - 1) >>> 0;
        const whole = printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, buffer, room,
            format, list, 1);
        setU16(buffer + (whole < room ? whole : room) * 2, 0);
        return whole | 0;
    }
    const total = printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, buffer, count,
        format, list, 1);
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
export function __stdio_common_vswprintf_s({ u16, u32, ptr, setU16, setU32, host, pointerBytes },
    options, buffer, size, format, locale, list)
{
    if (buffer === 0 || size === 0 || format === 0
        || formatInGuestWide({ u16, pointerBytes }, format) === 0
        || printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, 0, 0, format, list, 0)
            >= size)
    {
        return host();
    }
    const total = printIntoWide({ u16, u32, ptr, setU16, setU32, pointerBytes }, buffer, size,
        format, list, 1);
    setU16(buffer + total * 2, 0);
    return total | 0;
}

/**
 * The whole part of a double below 2^31, its sign aside.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32'>} guest @param {ptr} at
 * @returns {u32}
 */
export function wholePart({ u32 }, at){
    /** @type {u32} */
    const low = u32(at);
    /** @type {u32} */
    const high = u32(at + 4);
    const power = (((high >>> 20) & 0x7ff) - 1023) | 0;
    /** @type {u32} */
    const top = ((high & 0xfffff) | 0x100000) >>> 0;
    if (power < 0)
    {
        return 0;
    }
    if (power <= 20)
    {
        return top >>> (20 - power);
    }
    return ((top << (power - 20)) | (low >>> (52 - power))) >>> 0;
}

/**
 * The digits after a double's point as one integer, `places` of them, rounded: 10^places where
 * they carry. NOT_HERE for the host's: over MOST_PLACES, past 2^31 or no number, over thirteen
 * digits in all, or within 1/4096 of a tie, which the runtimes round apart: msvcrt from
 * seventeen digits it made before, the universal one from the value.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32'>} guest @param {ptr} at @param {u32} places
 * @returns {u32}
 */
export function fixedTail({ u32 }, at, places){
    /** @type {u32} */
    const low = u32(at);
    /** @type {u32} */
    const high = u32(at + 4);
    const power = (((high >>> 20) & 0x7ff) - 1023) | 0;
    if (power >= 31 || places > MOST_PLACES)
    {
        return NOT_HERE;
    }
    if (power < -32)
    {
        // Zero, or less than half of the last place there may be.
        return 0;
    }
    if (places > 3 && wholePart({ u32 }, at) >= POWERS[(13 - places) | 0])
    {
        return NOT_HERE;
    }
    /** @type {u32} */
    const top = ((high & 0xfffff) | 0x100000) >>> 0;
    // The fraction in 64 bits: the mantissa, 52 of them below its first, moved by `shift`.
    const shift = (power + 12) | 0;
    /** @type {u32} */
    let upper = top;
    /** @type {u32} */
    let lower = low;
    if (shift >= 32)
    {
        upper = (low << (shift - 32)) >>> 0;
        lower = 0;
    }
    else if (shift > 0)
    {
        upper = ((top << shift) | (low >>> (32 - shift))) >>> 0;
        lower = (low << shift) >>> 0;
    }
    else if (shift < 0)
    {
        const down = (0 - shift) | 0;
        upper = top >>> down;
        lower = ((low >>> down) | (top << (32 - down))) >>> 0;
    }
    // By ten in four halves of 16 bits, what passes the top a digit each time.
    let a = (upper >>> 16) | 0;
    let b = upper & 0xffff;
    let c = (lower >>> 16) | 0;
    let d = lower & 0xffff;
    /** @type {u32} */
    let tail = 0;
    for (let i = 0; i < (places | 0); i++)
    {
        d = Math.imul(d, 10);
        c = (Math.imul(c, 10) + (d >>> 16)) | 0;
        b = (Math.imul(b, 10) + (c >>> 16)) | 0;
        a = (Math.imul(a, 10) + (b >>> 16)) | 0;
        tail = (Math.imul(tail, 10) + (a >>> 16)) >>> 0;
        d = d & 0xffff;
        c = c & 0xffff;
        b = b & 0xffff;
        a = a & 0xffff;
    }
    /** @type {u32} */
    const rest = ((a << 16) | b) >>> 0;
    if (((rest - 0x7ff00000) >>> 0) < 0x200000)
    {
        return NOT_HERE;
    }
    return rest >= 0x80000000 ? (tail + 1) >>> 0 : tail;
}
