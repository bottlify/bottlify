/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The conversions between bytes and wide characters that carry a state --
 * `mbrtowc`, `wcrtomb`, `mbsrtowcs`, `wcsrtombs` and their kin -- and the
 * secure `mbstowcs_s` and `wcstombs_s`, under the C locale, the one this
 * runtime carries: a byte is the character of its own value, U+0000 to
 * U+00FF, and a character past that has no byte (EILSEQ). No character takes
 * more than one byte, so a conversion state is never left part-way, and each
 * function that is handed one leaves it zero. The conversions of a string that
 * take a `_locale_t` go by its page (`createLocaleConversions`).
 */

import { EILSEQ, EINVAL, ERANGE } from './globals.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { wholeAddress } from '../common/pointers.js';
import { WHOLE } from '../common/guest.js';
import { cdecl } from './cdecl.js';

const MAX_STRING = 1 << 20;

/** `_TRUNCATE`, and what a secure conversion answers when it used it. */
const TRUNCATE = 0xffffffff;
const STRUNCATE = 80;

/** WideCharToMultiByte's flag against a character that only looks alike. */
const WC_NO_BEST_FIT_CHARS = 0x400;

const EOF = -1;
const WEOF = 0xffff;

/** What a conversion answers for a character it cannot make, and for one not yet whole. */
const FAILED = 0xffffffff;
const INCOMPLETE = 0xfffffffe;

/** @typedef {NonNullable<ReturnType<ReturnType<typeof
 *     import('../kernel32/locale.js').carriedPages>>>} Page */
/** @param {string} text */
const unitsOf = text=>Array.from({ length: text.length }, (_, at)=>text.charCodeAt(at));

/**
 * @typedef {Object} RestartableHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} [errno]
 */

/** What every conversion here is made of. @param {RestartableHost} host */
function conversionsOver(host){
    const { guest } = host;

    /**
     * A count answered through a `size_t *`: a pointer wide, written whole,
     * (size_t)-1 every bit of it at either width; nothing for a null one.
     *
     * @param {number} at @param {number} value
     */
    const setCount = (at, value)=>{
        if (wholeAddress(at) === 0)
        {
            return;
        }
        if (value === FAILED)
        {
            guest.fill(at, 0xff, guest.pointerSize);
        }
        else
        {
            guest.setPtr(at, value);
        }
    };

    /** A narrow string's bytes, each a character of its own value. @param {number} at */
    const narrowUnits = at=>Array.from(encodeAnsi(guest.cstr(at, MAX_STRING)));

    /** A wide string's units. @param {number} at */
    const wideUnits = at=>Array.from(guest.wstr(at, WHOLE), unit=>unit.charCodeAt(0));

    /** @param {number} at @param {number[]} units */
    const writeUnits = (at, units)=>{
        const bytes = new Uint8Array(units.length * 2);
        const view = new DataView(bytes.buffer);
        units.forEach((unit, index)=>view.setUint16(index * 2, unit, true));
        guest.setBytes(at, bytes);
    };

    /** @param {number} code */
    const fail = code=>{
        host.errno?.(code);
        return code;
    };

    /**
     * mbstowcs_s's and wcstombs_s's shared body: the units converted, the
     * terminator counted in `*converted`.
     *
     * @param {number} converted @param {number} destination @param {number} size
     * @param {number[]} units  The source up to its terminator.
     * @param {number} count @param {(at: number, units: number[]) => void} write
     * @param {boolean} narrowing  Whether a unit past a byte has no conversion.
     * @param {(room: number) => number} [fit]  How much of so many units is whole characters.
     */
    const secure = (converted, destination, size, units, count, write, narrowing,
        fit = (/** @type {number} */ room)=>room)=>
    {
        const truncate = (count >>> 0) === TRUNCATE;
        const wanted = truncate ? units : units.slice(0, count >>> 0);
        if ((destination >>> 0) === 0)
        {
            if ((size >>> 0) !== 0)
            {
                setCount(converted, 0);
                return fail(EINVAL);
            }
            setCount(converted, wanted.length + 1);
            return 0;
        }
        if ((size >>> 0) === 0)
        {
            setCount(converted, 0);
            return fail(EINVAL);
        }
        if (narrowing && wanted.some(unit=>unit > 0xff))
        {
            write(destination, [0]);
            setCount(converted, 0);
            return fail(EILSEQ);
        }
        if (wanted.length + 1 > (size >>> 0))
        {
            if (!truncate)
            {
                write(destination, [0]);
                setCount(converted, 0);
                return fail(ERANGE);
            }
            const kept = fit((size >>> 0) - 1);
            write(destination, [...wanted.slice(0, kept), 0]);
            setCount(converted, kept + 1);
            return STRUNCATE;
        }
        write(destination, [...wanted, 0]);
        setCount(converted, wanted.length + 1);
        return 0;
    };

    return { setCount, narrowUnits, wideUnits, writeUnits, fail, secure };
}

/**
 * @param {RestartableHost} host
 */
export function createRestartableFunctions(host){
    const { guest } = host;
    const { setCount, narrowUnits, wideUnits, writeUnits, fail, secure } = conversionsOver(host);

    /** The state a conversion was handed, left zero: no character is ever part-way. */
    const clear = (/** @type {number} */ state)=>{
        if (wholeAddress(state) !== 0)
        {
            guest.set32(state, 0);
        }
    };

    /**
     * mbsrtowcs's and wcsrtombs's shared body: up to `count` units written
     * and the terminator when it is among them, `*src` moved past them -- to
     * null once the terminator was converted -- and their count. No
     * destination counts the units and moves nothing.
     *
     * @param {number} destination @param {number} source  Where the source pointer is.
     * @param {number} count @param {number[]} units  The source up to its terminator.
     * @param {number} unitBytes  A source unit's size.
     * @param {(at: number, units: number[]) => void} write
     */
    const restartable = (destination, source, count, units, unitBytes, write)=>{
        if ((destination >>> 0) === 0)
        {
            return units.length;
        }
        const kept = units.slice(0, count >>> 0);
        const whole = units.length < (count >>> 0);
        write(destination, whole ? [...kept, 0] : kept);
        guest.setPtr(source, whole ? 0 : guest.ptr(source) + kept.length * unitBytes);
        return kept.length;
    };

    return {
        /** The byte's character, its low eight bits; WEOF for EOF. */
        btowc: cdecl('wint_t btowc(int c)', ([c])=>((c | 0) === EOF ? WEOF : c & 0xff)),

        /** The character's byte, sign-extended; EOF past U+00FF. */
        wctob: cdecl('int wctob(wint_t c)', ([c])=>((c & 0xffff) > 0xff ? EOF : (c << 24 >> 24))),

        /**
         * 0 for
         * the terminator or no string, -2 when the count holds nothing, else 1.
         */
        mbrlen: cdecl(
            'size_t mbrlen(const char *s, size_t count, mbstate_t *state)',
            ([string, count, state])=>{
                clear(state);
                if ((string >>> 0) === 0)
                {
                    return 0;
                }
                if ((count >>> 0) === 0)
                {
                    return INCOMPLETE;
                }
                return guest.u8(string) === 0 ? 0 : 1;
            }),

        /** mbrlen's answers, the character written where asked. */
        mbrtowc: cdecl(
            'size_t mbrtowc(wchar_t *dest, const char *s, size_t count, mbstate_t *state)',
            ([destination, string, count, state])=>{
                clear(state);
                if ((string >>> 0) === 0)
                {
                    return 0;
                }
                if ((count >>> 0) === 0)
                {
                    return INCOMPLETE;
                }
                const byte = guest.u8(string);
                if ((destination >>> 0) !== 0)
                {
                    writeUnits(destination, [byte]);
                }
                return byte === 0 ? 0 : 1;
            }),

        /**
         * The byte
         * and 1; -1 and EILSEQ for a character past U+00FF; no destination
         * asks the length of a reset, 1.
         */
        wcrtomb: cdecl(
            'size_t wcrtomb(char *dest, wchar_t c, mbstate_t *state)',
            ([destination, c, state])=>{
                clear(state);
                if ((destination >>> 0) === 0)
                {
                    return 1;
                }
                if ((c & 0xffff) > 0xff)
                {
                    host.errno?.(EILSEQ);
                    return FAILED;
                }
                guest.set8(destination, c & 0xff);
                return 1;
            }),

        wcrtomb_s: cdecl(
            'errno_t wcrtomb_s(size_t *length, char *dest, size_t size, wchar_t c, '
                + 'mbstate_t *state)',
            ([length, destination, size, c, state])=>{
                clear(state);
                if ((c & 0xffff) > 0xff)
                {
                    setCount(length, FAILED);
                    return fail(EILSEQ);
                }
                if ((destination >>> 0) !== 0)
                {
                    if ((size >>> 0) === 0)
                    {
                        setCount(length, FAILED);
                        return fail(EINVAL);
                    }
                    guest.set8(destination, c & 0xff);
                }
                setCount(length, 1);
                return 0;
            }),

        /**
         * mbstowcs from where `*src` points, moving it past what was
         * converted, or to null once the terminator was; no destination
         * counts and moves nothing. No source is -1 and EINVAL.
         */
        mbsrtowcs: cdecl(
            'size_t mbsrtowcs(wchar_t *dest, const char **src, size_t count, mbstate_t *state)',
            ([destination, source, count, state])=>{
                clear(state);
                if ((source >>> 0) === 0)
                {
                    host.errno?.(EINVAL);
                    return FAILED;
                }
                return restartable(destination, source, count, narrowUnits(guest.ptr(source)), 1,
                    writeUnits);
            }),

        /**
         * wcstombs from where `*src` points, as mbsrtowcs moves it; -1 and
         * EILSEQ at a character past U+00FF.
         */
        wcsrtombs: cdecl(
            'size_t wcsrtombs(char *dest, const wchar_t **src, size_t count, mbstate_t *state)',
            ([destination, source, count, state])=>{
                clear(state);
                if ((source >>> 0) === 0)
                {
                    host.errno?.(EINVAL);
                    return FAILED;
                }
                const units = wideUnits(guest.ptr(source));
                const limit = (destination >>> 0) === 0 ? units.length : count >>> 0;
                if (units.slice(0, limit).some(unit=>unit > 0xff))
                {
                    host.errno?.(EILSEQ);
                    return FAILED;
                }
                return restartable(destination, source, count, units, 2,
                    (at, bytes)=>guest.setBytes(at, Uint8Array.from(bytes)));
            }),

        /**
         * mbsrtowcs into a buffer of `size`, the terminator counted: what
         * does not fit is cut short, terminated, and the source moved past
         * what was taken.
         */
        mbsrtowcs_s: cdecl(
            'errno_t mbsrtowcs_s(size_t *converted, wchar_t *dest, size_t size, const char **src, '
                + 'size_t count, mbstate_t *state)',
            ([converted, destination, size, source, count, state])=>{
                clear(state);
                const room = size >>> 0;
                if ((source >>> 0) === 0 || ((destination >>> 0) === 0 && room !== 0)
                || ((destination >>> 0) !== 0 && room === 0))
                {
                    setCount(converted, FAILED);
                    return fail(EINVAL);
                }
                const start = guest.ptr(source);
                const units = narrowUnits(start).slice(0, count >>> 0);
                if ((destination >>> 0) === 0)
                {
                    setCount(converted, units.length + 1);
                    return 0;
                }
                if (units.length + 1 > room)
                {
                    const kept = units.slice(0, room - 1);
                    writeUnits(destination, [...kept, 0]);
                    guest.setPtr(source, start + kept.length);
                    setCount(converted, room);
                    return 0;
                }
                writeUnits(destination, [...units, 0]);
                guest.setPtr(source, 0);
                setCount(converted, units.length + 1);
                return 0;
            }),

        /**
         * The units and a terminator, both counted: no destination counts;
         * what does not fit is ERANGE and an empty buffer, or under _TRUNCATE
         * as much as fits and STRUNCATE. No source is EINVAL.
         */
        mbstowcs_s: cdecl(
            'errno_t mbstowcs_s(size_t *converted, wchar_t *dest, size_t size, const char *src, '
                + 'size_t count)',
            ([converted, destination, size, source, count])=>{
                if ((source >>> 0) === 0)
                {
                    setCount(converted, 0);
                    return fail(EINVAL);
                }
                return secure(converted, destination, size, narrowUnits(source), count,
                    writeUnits, false);
            }),

        /** mbstowcs_s's answers, and EILSEQ with an empty buffer for a character past U+00FF. */
        wcstombs_s: cdecl(
            'errno_t wcstombs_s(size_t *converted, char *dest, size_t size, const wchar_t *src, '
                + 'size_t count)',
            ([converted, destination, size, source, count])=>
                wideSecure(converted, destination, size, source, count)),
    };

    /**
     * @param {number} converted @param {number} destination @param {number} size
     * @param {number} source @param {number} count
     */
    function wideSecure(converted, destination, size, source, count){
        if ((source >>> 0) === 0)
        {
            setCount(converted, 0);
            return fail(EINVAL);
        }
        return secure(converted, destination, size, wideUnits(source), count,
            (at, bytes)=>guest.setBytes(at, Uint8Array.from(bytes)), true);
    }
}

/**
 * The conversions of a whole string that take a locale: by its page, or for the C one as `plain`
 * does. A character the page has not is EILSEQ, never its best fit.
 *
 * @param {RestartableHost & { pageOf: (locale: number) =>
 *     Page | null,
 *     plain: (name: string) => (args: number[]) => number }} host
 */
export function createLocaleConversions(host){
    const { guest, pageOf, plain } = host;
    const { setCount, writeUnits, fail, secure } = conversionsOver(host);
    /** @param {number} at */
    const bytesAt = at=>encodeAnsi(guest.cstr(at, MAX_STRING));
    /** (size_t)-1. */
    const refused = ()=>{
        fail(EILSEQ);
        return -1;
    };
    /**
     * A function by its name with no `_l`, and what it does by the page of the locale it is
     * given last.
     *
     * @param {string} name @param {string} sig
     * @param {(page: Page, args: number[]) => number} handler
     */
    const by = (name, sig, handler)=>[`_${name}_l`, cdecl(sig, args=>{
        const page = pageOf(wholeAddress(args[args.length - 1]));
        return page ? handler(page, args.map(wholeAddress)) : plain(name)(args.slice(0, -1));
    })];
    return Object.fromEntries([
        by('wcstombs', 'size_t _wcstombs_l(char *mbstr, const wchar_t *wcstr, size_t count, '
            + '_locale_t locale)', (page, [destination, source, count])=>{
            const { bytes, fit, usedDefault } = page.encode(guest.W.read(source),
                WC_NO_BEST_FIT_CHARS, null);
            const kept = destination === 0 ? bytes.length : fit(Math.min(count, bytes.length));
            if (usedDefault(kept))
            {
                return refused();
            }
            if (destination !== 0)
            {
                guest.setBytes(destination, bytes.subarray(0, kept));
                if (kept === bytes.length && kept < count)
                {
                    guest.set8(destination + kept, 0);
                }
            }
            return kept;
        }),
        by('mbstowcs', 'size_t _mbstowcs_l(wchar_t *wcstr, const char *mbstr, size_t count, '
            + '_locale_t locale)', (page, [destination, source, count])=>{
            const text = page.decode(bytesAt(source), true);
            if (text === null)
            {
                return refused();
            }
            if (destination === 0)
            {
                return text.length;
            }
            const units = unitsOf(text).slice(0, count);
            writeUnits(destination, units.length < count ? [...units, 0] : units);
            return units.length;
        }),
        by('wcstombs_s', 'errno_t _wcstombs_s_l(size_t *pReturnValue, char *mbstr, '
            + 'size_t sizeInBytes, const wchar_t *wcstr, size_t count, _locale_t locale)',
        (page, [converted, destination, size, source, count])=>{
            if (source === 0 || (destination === 0) !== (size === 0))
            {
                setCount(converted, 0);
                return fail(EINVAL);
            }
            const { bytes, fit, usedDefault } = page.encode(guest.W.read(source),
                WC_NO_BEST_FIT_CHARS, null);
            const wanted = fit(Math.min(count, bytes.length));
            if (usedDefault(wanted))
            {
                if (destination !== 0)
                {
                    guest.set8(destination, 0);
                }
                setCount(converted, 0);
                return fail(EILSEQ);
            }
            return secure(converted, destination, size, Array.from(bytes.subarray(0, wanted)),
                count, (at, units)=>guest.setBytes(at, Uint8Array.from(units)), false, fit);
        }),
        by('mbstowcs_s', 'errno_t _mbstowcs_s_l(size_t *pReturnValue, wchar_t *wcstr, '
            + 'size_t sizeInWords, const char *mbstr, size_t count, _locale_t locale)',
        (page, [converted, destination, size, source, count])=>{
            const text = source === 0 ? null : page.decode(bytesAt(source), true);
            if (text === null)
            {
                if (destination !== 0 && size !== 0)
                {
                    guest.set16(destination, 0);
                }
                setCount(converted, 0);
                return fail(source === 0 ? EINVAL : EILSEQ);
            }
            return secure(converted, destination, size, unitsOf(text), count, writeUnits, false);
        }),
    ]);
}
