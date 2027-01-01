/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Characters that are not one byte wide.
 *
 * Two families live here for one reason: both exist because `char` is not the
 * unit a program means. The wide family is UTF-16, two bytes per unit, and is
 * what Win32 itself speaks. The multi-byte family is the other answer to the
 * same problem -- a variable-width encoding, chosen by the multibyte code page
 * `_setmbcp` selects (`mbcs.js`): under a single-byte page every character is
 * one byte and every `_mbs*` function is its `str*` equivalent exactly; under
 * a double-byte one a lead byte and its trail are one character.
 */

import { EILSEQ, EINVAL } from './globals.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { guestEntry } from './guest-code.js';
import * as inGuest from './inguest.js';
import {
    LOWER, UPPER, WEOF, WIDE_CTYPE, CT_UPPER, CT_LOWER, CT_DIGIT, CT_SPACE, CT_PUNCT, CT_CONTROL,
    CT_BLANK, CT_HEX, CT_LETTER, CT_ALPHA,
} from './inguest.js';
import { COMPILED } from './inguest.calls.js';
import { cdecl } from './cdecl.js';
import { byteText } from './format.js';
import { createMultiByteHandlers, createMultiBytePage } from './mbcs.js';
import { wholeAddress } from '../common/pointers.js';
import { utf16, utf16z } from '../common/utf16.js';
import {
    SHIFT_JIS, jisToShiftJis, shiftJisToJis, toHiragana, toKatakana, isKatakana, toFullWidth,
    toHalfWidth, jisLevel,
} from './kana.js';
import { partsOf, signed } from '../../../system/signature.js';
import { ownedByAll } from './thread-own.js';

const MAX_STRING = 1 << 20;

/** How far a wide string is read, in units, before it is taken as ended. */
const MAX_WIDE = 1 << 16;

/**
 * @typedef {Object} WideHost
 * @property {import('../common/guest.js').Guest} guest  What the handlers read and
 *           write, and the routines that run in the guest when they answer as
 *           handlers (`guestEntry`): in a 64-bit process the string pointer
 *           `mbsrtowcs` and `wcsrtombs` advance is a quadword.
 * @property {import('./thread-own.js').ThreadOwned} [ofThread]  each thread's own
 * @property {(code: number) => void} [errno]  Where a failure says why.
 * @property {(bytes: number) => number} [allocate]  a duplicate's heap; none, no `_wcsdup`
 */

/** WEOF, and what no class is answered for. */
const NO_CLASS = 0;

/**
 * msvcrt's class bits of a wide code unit: the table's below 0x100, and past
 * it the unit's Unicode category, as the system's GetStringTypeW answers --
 * a letter's case, a decimal digit of any script, a space separator as blank
 * too, punctuation and symbols as punctuation, the full-width hex digits.
 *
 * @param {number} unit
 */
function wideClassOf(unit){
    if (unit < WIDE_CTYPE.length)
    {
        return WIDE_CTYPE[unit];
    }
    if (unit === WEOF)
    {
        return NO_CLASS;
    }
    const character = String.fromCharCode(unit);
    /** @param {RegExp} pattern @param {number} bits */
    const when = (pattern, bits)=>(pattern.test(character) ? bits : 0);
    return when(/[\p{Lu}\p{Lt}]/u, CT_UPPER) | when(/\p{Ll}/u, CT_LOWER)
        | when(/\p{L}/u, CT_LETTER) | when(/\p{Nd}/u, CT_DIGIT)
        | when(/\p{Zs}/u, CT_SPACE | CT_BLANK) | when(/[\p{Zl}\p{Zp}]/u, CT_SPACE)
        | when(/[\p{P}\p{S}]/u, CT_PUNCT) | when(/\p{Cc}/u, CT_CONTROL)
        | when(/[\uff10-\uff19\uff21-\uff26\uff41-\uff46]/, CT_HEX);
}

/** What iswblank takes for a blank (Wine's ucrtbase misc.c, test_isblank). */
const WIDE_BLANKS = new Set([0x09, 0x20, 0x3000, 0xfeff]);
/** The classes each wide classifier asks for, in msvcrt's bits. */
const WIDE_MASKS = Object.freeze({
    iswalpha: CT_ALPHA, iswdigit: CT_DIGIT, iswalnum: CT_ALPHA | CT_DIGIT, iswspace: CT_SPACE,
    iswupper: CT_UPPER, iswlower: CT_LOWER, iswpunct: CT_PUNCT, iswxdigit: CT_HEX,
    iswcntrl: CT_CONTROL, iswprint: CT_BLANK | CT_PUNCT | CT_ALPHA | CT_DIGIT,
    iswgraph: CT_PUNCT | CT_ALPHA | CT_DIGIT,
});

/**
 * @param {WideHost} host
 */
export function createWideFunctions(host){
    const { guest } = host;
    /**
     * A narrow string as the C locale widens it, each byte to the unit of its
     * own value as mbtowc widens one: the memory layer reads the string in the
     * ANSI page, whose characters above 0x7f are not those units.
     *
     * @param {number} pointer
     */
    const narrowUnits = pointer=>byteText(encodeAnsi(guest.cstr(pointer, MAX_STRING)));

    /**
     * Units written where they go, terminated or not: an n-bounded call
     * leaves a full buffer unterminated.
     *
     * @param {number} pointer @param {string} text @param {boolean} terminate
     */
    const putUnits = (pointer, text, terminate)=>
        guest.setBytes(pointer, terminate ? utf16z(text) : utf16(text));

    /**
     * The C locale's bytes of units to U+00FF, each its low byte.
     *
     * @param {number} pointer @param {string} text @param {boolean} terminate
     */
    const putNarrowed = (pointer, text, terminate)=>{
        const bytes = new Uint8Array(text.length + (terminate ? 1 : 0));
        for (let at = 0; at < text.length; at++)
        {
            bytes[at] = text.charCodeAt(at) & 0xff;
        }
        guest.setBytes(pointer, bytes);
    };

    /** Where the calling thread's last wcstok left off, apart from strtok's; 0 for nowhere. */
    // cold: once a thread.
    const token = (host.ofThread ?? ownedByAll)(()=>({ at: 0 }));

    /**
     * A unit through a byte table of the C locale's, which folds ASCII alone:
     * the table `_strlwr` and `_wcslwr_s` fold by.
     *
     * @param {Uint8Array} table @param {number} unit
     */
    const folded = (table, unit)=>(unit < 0x80 ? table[unit] : unit);

    /**
     * `_wcslwr` and `_wcsupr`: the string folded in place and handed back.
     *
     * @param {string} sig @param {Uint8Array} table
     */
    const foldInPlace = (sig, table)=>({
        sig,
        convention: 'cdecl',
        /** @param {number[]} args */
        handler: ([string])=>{
            if (wholeAddress(string) === 0)
            {
                host.errno?.(EINVAL);
                return 0;
            }
            const text = guest.wstr(string, MAX_WIDE * 2);
            putUnits(string, String.fromCharCode(
                ...Array.from(text, unit=>folded(table, unit.charCodeAt(0)))), false);
            return string;
        },
    });

    const wide = {
        /** In the guest */
        wcslen: {
            sig: 'size_t wcslen(const wchar_t *)',
            ...guestEntry(inGuest.wcslen, COMPILED.wcslen, host),
        },

        /** In the guest */
        wcscpy: {
            sig: 'wchar_t *wcscpy(wchar_t *dest, const wchar_t *src)',
            ...guestEntry(inGuest.wcscpy, COMPILED.wcscpy, host),
        },

        wcsncpy: {
            sig: 'wchar_t *wcsncpy(wchar_t *dest, const wchar_t *src, size_t count)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, source, count])=>{
                const length = count >>> 0;
                const text = guest.wstr(source, Math.min(length, MAX_WIDE) * 2);
                // Padded to the full count and unterminated when it truncates,
                // exactly as the narrow strncpy does.
                putUnits(destination, text.padEnd(length, '\0'), false);
                return destination;
            },
        },

        /**
         * strxfrm over wide strings: under the C locale a string is its own
         * key, as much of it and its terminator as `count` characters hold,
         * its length whatever fits. No source, or no destination for a count,
         * is INT_MAX and EINVAL.
         */
        wcsxfrm: {
            sig: 'size_t wcsxfrm(wchar_t *destination, const wchar_t *source, size_t count)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, source, count])=>{
                const room = count >>> 0;
                if (wholeAddress(source) === 0 || (wholeAddress(destination) === 0 && room !== 0))
                {
                    host.errno?.(EINVAL);
                    return 0x7fffffff;
                }
                const text = guest.wstr(source, MAX_WIDE * 2);
                if (room !== 0)
                {
                    putUnits(destination, `${text}\0`.slice(0, room), false);
                }
                return text.length;
            },
        },

        ...host.allocate ? {
            /**
             * On the heap the caller frees it from; no string duplicates to
             * null, errno untouched.
             */
            _wcsdup: {
                sig: 'wchar_t *_wcsdup(const wchar_t *text)',
                convention: 'cdecl',
                /** @param {number[]} args */
                handler: ([text])=>{
                    if (wholeAddress(text) === 0)
                    {
                        return 0;
                    }
                    const units = guest.wstr(text, MAX_WIDE * 2);
                    const copy = /** @type {(bytes: number) => number} */ (host.allocate)(
                        (units.length + 1) * 2);
                    if (copy !== 0)
                    {
                        putUnits(copy, units, true);
                    }
                    return copy;
                },
            },
        } : {},

        /** In the guest */
        wcscat: {
            sig: 'wchar_t *wcscat(wchar_t *dest, const wchar_t *src)',
            ...guestEntry(inGuest.wcscat, COMPILED.wcscat, host),
        },

        /** In the guest */
        wcsncat: {
            sig: 'wchar_t *wcsncat(wchar_t *dest, const wchar_t *src, size_t count)',
            ...guestEntry(inGuest.wcsncat, COMPILED.wcsncat, host),
        },

        /** In the guest */
        wcscmp: signed(
            'int wcscmp(const wchar_t *, const wchar_t *)',
            guestEntry(inGuest.wcscmp, COMPILED.wcscmp, host)),

        /** In the guest */
        wcsncmp: signed(
            'int wcsncmp(const wchar_t *, const wchar_t *, size_t)',
            guestEntry(inGuest.wcsncmp, COMPILED.wcsncmp, host)),

        /** In the guest, ASCII folded */
        _wcsicmp: signed(
            'int _wcsicmp(const wchar_t *, const wchar_t *)',
            guestEntry(inGuest._wcsicmp, COMPILED._wcsicmp, host)),

        /** In the guest */
        wcschr: {
            sig: 'wchar_t *wcschr(const wchar_t *, wchar_t)',
            ...guestEntry(inGuest.wcschr, COMPILED.wcschr, host),
        },

        /** In the guest */
        wcsrchr: {
            sig: 'wchar_t *wcsrchr(const wchar_t *, wchar_t)',
            ...guestEntry(inGuest.wcsrchr, COMPILED.wcsrchr, host),
        },

        /** In the guest, ASCII folded */
        _wcsnicmp: signed(
            'int _wcsnicmp(const wchar_t *left, const wchar_t *right, size_t count)',
            guestEntry(inGuest._wcsnicmp, COMPILED._wcsnicmp, host)),

        /** ASCII lowered in place, as the C locale has it */
        _wcslwr: foldInPlace('wchar_t *_wcslwr(wchar_t *text)', LOWER),

        /** ASCII raised in place */
        _wcsupr: foldInPlace('wchar_t *_wcsupr(wchar_t *text)', UPPER),

        /** The units reversed in place, as `_strrev` reverses bytes */
        _wcsrev: {
            sig: 'wchar_t *_wcsrev(wchar_t *text)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([string])=>{
                putUnits(string, guest.wstr(string, MAX_WIDE * 2).split('').reverse().join(''),
                    false);
                return string;
            },
        },

        /**
         * strtok over units: a terminator written over the delimiter that
         * ends each token, and null for the text carries on from there.
         */
        wcstok: {
            sig: 'wchar_t *wcstok(wchar_t *text, const wchar_t *delimiters)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([string, delimiters])=>{
                const left = token();
                if (wholeAddress(string) !== 0)
                {
                    left.at = wholeAddress(string);
                }
                if (left.at === 0)
                {
                    return 0;
                }
                const separators = new Set(guest.wstr(delimiters, MAX_WIDE * 2));
                const rest = guest.wstr(left.at, MAX_WIDE * 2);
                let start = 0;
                while (start < rest.length && separators.has(rest[start]))
                {
                    start++;
                }
                if (start === rest.length)
                {
                    left.at = 0;
                    return 0;
                }
                let end = start;
                while (end < rest.length && !separators.has(rest[end]))
                {
                    end++;
                }
                const found = left.at + start * 2;
                if (end < rest.length)
                {
                    guest.set16(left.at + end * 2, 0);
                    left.at += (end + 1) * 2;
                }
                else
                {
                    left.at = 0;
                }
                return found;
            },
        },

        /** In the guest */
        wcsspn: {
            sig: 'size_t wcsspn(const wchar_t *text, const wchar_t *accept)',
            ...guestEntry(inGuest.wcsspn, COMPILED.wcsspn, host),
        },

        /** In the guest */
        wcscspn: {
            sig: 'size_t wcscspn(const wchar_t *text, const wchar_t *reject)',
            ...guestEntry(inGuest.wcscspn, COMPILED.wcscspn, host),
        },

        /** In the guest */
        wcspbrk: {
            sig: 'wchar_t *wcspbrk(const wchar_t *text, const wchar_t *accept)',
            ...guestEntry(inGuest.wcspbrk, COMPILED.wcspbrk, host),
        },

        /** In the guest */
        wcsstr: {
            sig: 'wchar_t *wcsstr(const wchar_t *, const wchar_t *)',
            ...guestEntry(inGuest.wcsstr, COMPILED.wcsstr, host),
        },

        /**
         * A null destination means "how many units would this need", which is
         * how a caller sizes the buffer before the call that fills it; no
         * source is -1 and EINVAL.
         */
        mbstowcs: {
            sig: 'size_t mbstowcs(wchar_t *dest, const char *src, size_t count)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, source, count])=>{
                if (wholeAddress(source) === 0)
                {
                    host.errno?.(EINVAL);
                    return -1;
                }
                const text = narrowUnits(source);
                if (wholeAddress(destination) === 0)
                {
                    return text.length;
                }
                const written = text.slice(0, count >>> 0);
                // The terminator is written only when it fits within the count,
                // which is the trap in this function: a full buffer comes back
                // unterminated and the caller must terminate it itself.
                putUnits(destination, written, written.length < (count >>> 0));
                return written.length;
            },
        },

        /**
         * A byte for each character it converts -- all of them with no
         * destination, which asks how many bytes that is -- and -1 with
         * EILSEQ, nothing written, when one of those has no byte in the C
         * locale, as wctomb refuses it.
         */
        wcstombs: {
            sig: 'size_t wcstombs(char *dest, const wchar_t *src, size_t count)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, source, count])=>{
                const text = guest.wstr(source, MAX_WIDE * 2);
                const converted = wholeAddress(destination) === 0 ? text : text.slice(0,
                    count >>> 0);
                if (/[^\0-\xff]/.test(converted))
                {
                    host.errno?.(EILSEQ);
                    return -1;
                }
                if (wholeAddress(destination) === 0)
                {
                    return text.length;
                }
                // Terminated, as mbstowcs is, only when the text ends within
                // the count: a buffer the text fills is left unterminated.
                putNarrowed(destination, converted, converted.length < (count >>> 0));
                return converted.length;
            },
        },

        /**
         * One byte for a character to U+00FF; the C locale has none for a
         * character past it, which is -1 and EILSEQ with nothing written.
         */
        wctomb: {
            sig: 'int wctomb(char *dest, wchar_t unit)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, unit])=>{
                if (wholeAddress(destination) === 0)
                {
                    // Asking whether the encoding is stateful. It is not.
                    return 0;
                }
                if ((unit & 0xffff) > 0xff)
                {
                    host.errno?.(EILSEQ);
                    return -1;
                }
                guest.set8(destination, unit & 0xff);
                return 1;
            },
        },

        /**
         * mbtowc with a state, which the C locale never needs, a byte being a
         * character: 1 for a character, 0 for the terminator, (size_t)-2 when
         * the count holds no byte at all. No string is the call that resets
         * the state, and answers 0.
         */
        mbrtowc: {
            sig: 'size_t mbrtowc(wchar_t *dest, const char *src, size_t count, mbstate_t *state)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, source, count])=>{
                if (wholeAddress(source) === 0)
                {
                    return 0;
                }
                if ((count >>> 0) === 0)
                {
                    return -2;
                }
                const byte = guest.u8(source);
                if (wholeAddress(destination) !== 0)
                {
                    guest.set16(destination, byte);
                }
                return byte === 0 ? 0 : 1;
            },
        },

        mbrlen: {
            sig: 'size_t mbrlen(const char *src, size_t count, mbstate_t *state)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([source, count])=>{
                if (wholeAddress(source) === 0)
                {
                    return 0;
                }
                if ((count >>> 0) === 0)
                {
                    return -2;
                }
                return guest.u8(source) === 0 ? 0 : 1;
            },
        },

        /**
         * wctomb with a state: one byte for a character to U+00FF, (size_t)-1
         * and EILSEQ for one past it. No destination is the reset, which is
         * the terminator's one byte.
         */
        wcrtomb: {
            sig: 'size_t wcrtomb(char *dest, wchar_t unit, mbstate_t *state)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, unit])=>{
                if (wholeAddress(destination) === 0)
                {
                    return 1;
                }
                if ((unit & 0xffff) > 0xff)
                {
                    host.errno?.(EILSEQ);
                    return -1;
                }
                guest.set8(destination, unit & 0xff);
                return 1;
            },
        },

        /**
         * mbstowcs through the caller's pointer, which it moves: past the last
         * character converted when the count ran out, to null when the
         * terminator was reached -- and converted, into a destination there.
         * No destination counts the whole string and moves nothing.
         */
        mbsrtowcs: {
            sig: 'size_t mbsrtowcs(wchar_t *dest, const char **src, size_t count, '
                + 'mbstate_t *state)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, from, count])=>{
                const source = guest.ptr(from);
                const text = narrowUnits(source);
                if (wholeAddress(destination) === 0)
                {
                    return text.length;
                }
                const room = count >>> 0;
                const converted = text.slice(0, room);
                const ended = converted.length < room;
                putUnits(destination, converted, ended);
                guest.setPtr(from, ended ? 0 : source + converted.length);
                return converted.length;
            },
        },

        /**
         * wcstombs through the caller's pointer, moved as mbsrtowcs moves it;
         * a character with no byte is (size_t)-1 and EILSEQ, the pointer left
         * at it.
         */
        wcsrtombs: {
            sig: 'size_t wcsrtombs(char *dest, const wchar_t **src, size_t count, '
                + 'mbstate_t *state)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, from, count])=>{
                const source = guest.ptr(from);
                const text = guest.wstr(source, MAX_WIDE * 2);
                const room = wholeAddress(destination) === 0 ? text.length + 1 : count >>> 0;
                const converted = text.slice(0, room);
                const refused = converted.search(/[^\0-\xff]/);
                if (refused >= 0)
                {
                    if (wholeAddress(destination) !== 0)
                    {
                        putNarrowed(destination, converted.slice(0, refused), false);
                        guest.setPtr(from, source + refused * 2);
                    }
                    host.errno?.(EILSEQ);
                    return -1;
                }
                if (wholeAddress(destination) === 0)
                {
                    return text.length;
                }
                const ended = converted.length < room;
                putNarrowed(destination, converted, ended);
                guest.setPtr(from, ended ? 0 : source + converted.length * 2);
                return converted.length;
            },
        },

        mbtowc: {
            sig: 'int mbtowc(wchar_t *dest, const char *src, size_t count)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, source, count])=>{
                if (wholeAddress(source) === 0 || (count >>> 0) === 0)
                {
                    return 0;
                }
                const byte = guest.u8(source);
                if (wholeAddress(destination) !== 0)
                {
                    guest.set16(destination, byte);
                }
                return byte === 0 ? 0 : 1;
            },
        },
    };

    return {
        /** The class of a name, as iswctype takes it; 0 for none. */
        wctype: {
            sig: 'wctype_t wctype(const char *property)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([name])=>/** @type {Record<string, number>} */ (WIDE_MASKS)[`isw${
                guest.cstr(name, MAX_STRING)}`] ?? 0,
        },

        ...wide,
        // The collating forms: under the C locale the order is the units'
        // own, and each is its comparison.
        wcscoll: wide.wcscmp,
        _wcsicoll: wide._wcsicmp,
        _wcsncoll: wide.wcsncmp,
        _wcsnicoll: wide._wcsnicmp,
    };
}

/**
 * The wide classifiers, from the same classes as the byte ones so the two
 * cannot drift: a program may ask either family about the same character and
 * is entitled to the same answer for every code unit below 0x80 -- but for
 * the tab, which msvcrt's wide table calls blank and so printable. Above it
 * the C locale is not empty (`WIDE_CLASSES` in `inguest.js` says how), and
 * the classifiers and the case functions run in the guest.
 */
export function createWideClassificationFunctions(){
    /** @param {string} name @param {import('./guest-code.js').HostFallback} [fallback] */
    const inGuestEntry = (name, fallback)=>signed(`int ${name}(wint_t c)`, guestEntry(
        /** @type {Function} */ (inGuest[/** @type {'iswalpha'} */ (name)]),
        COMPILED[/** @type {'iswalpha'} */ (name)], {}, fallback));

    return {
        /**
         * The classifiers, under the C locale: msvcrt's bits of the class asked for,
         * in the guest below 0x100 and on the host past it.
         */
        ...Object.fromEntries(Object.entries(WIDE_MASKS).map(([name, mask])=>[name,
            inGuestEntry(name, { handler: ([code])=>wideClassOf(code & 0xffff) & mask })])),
        iswascii: inGuestEntry('iswascii'),
        towupper: signed('wint_t towupper(wint_t c)', inGuestEntry('towupper')),
        towlower: signed('wint_t towlower(wint_t c)', inGuestEntry('towlower')),

        /**
         * The bits of `type` that `c` has: what each classifier above asks
         * with its own mask.
         */
        iswctype: {
            sig: 'int iswctype(wint_t c, wctype_t type)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([code, type])=>wideClassOf(code & 0xffff) & type & 0xffff,
        },
        is_wctype: {
            sig: 'int is_wctype(wint_t c, wctype_t type)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([code, type])=>wideClassOf(code & 0xffff) & type & 0xffff,
        },
        /** C99's blanks, a tab among them, which the _BLANK bit leaves out. */
        iswblank: {
            sig: 'int iswblank(wint_t c)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([code])=>(WIDE_BLANKS.has(code & 0xffff) ? CT_BLANK : 0),
        },
    };
}

/**
 * @typedef {Object} MultiByteFunctionsHost
 * @property {import('./thread-own.js').ThreadOwned} [ofThread]  each thread's own
 * @property {import('../common/guest.js').Guest} guest  the handlers', and the routines' that run
 *     in the guest when they answer as handlers (`guestEntry`)
 * @property {(code: number) => void} [errno]
 * @property {(name: string) => number} [addressOf]
 *     Where the runtime's own export of that name lies, zero before it does: `_mbctype` is
 *     rewritten there when the page changes, and else stays as it was placed.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {import('./mbcs.js').MultiBytePage} [page]
 *     The code page, where the rest of the runtime reads by it too.
 */

/**
 * The multi-byte family, under the code page `_setmbcp` selects (`mbcs.js`).
 *
 * A name whose answer is its byte twin's under every page -- a copy, a
 * concatenation, a duplicate -- is bound to the narrow function itself, taken
 * from the table the caller already built: two implementations of `strcpy`
 * that must agree is one more than is needed. The rest read a string by the
 * page: in the guest while it is ASCII, on the host past that.
 *
 * @param {Record<string, any>} narrow  The byte-string table.
 * @param {MultiByteFunctionsHost} host
 */
export function createMultiByteFunctions(narrow, host){
    const page = host.page ?? createMultiBytePage();
    const handlers = createMultiByteHandlers(host, page);

    /** @type {Record<string, any>} */
    const table = {};
    for (const [multiByte, byte] of Object.entries({
        _mbscpy: 'strcpy',
        _mbscat: 'strcat',
        _mbsdup: '_strdup',
        // Under the C locale a collation is the bytes' order.
        _stricoll: '_stricmp',
        _strncoll: 'strncmp',
        _strnicoll: '_strnicmp',
        // A classifier, not a string function: one character code in, one
        // flag out, and a space or a digit is a byte in every page.
        _ismbcspace: 'isspace',
        _ismbcdigit: 'isdigit',
    }))
    {
        if (narrow[byte])
        {
            table[multiByte] = narrow[byte];
        }
    }

    /** The function its signature names, always on the host. @param {string} sig */
    const onHost = sig=>cdecl(sig, /** @type {Record<string, (args: number[]) => number>} */ (
        handlers)[partsOf(sig).name]);

    /**
     * Code in the guest that hands a string past ASCII to the handler of the
     * export it is bound as.
     *
     * @param {string} sig
     * @param {string} [source]  The guest function, when another export's.
     */
    const guestCoded = (sig, source = partsOf(sig).name)=>guestEntry(
        /** @type {Function} */ (inGuest[/** @type {'_mbslen'} */ (source)]),
        COMPILED[/** @type {'_mbslen'} */ (source)], host, onHost(sig));

    /**
     * A handler that reads by the page under a double-byte one, and answers
     * as its byte twin under a single-byte one, where the twin is already
     * the faster walk.
     *
     * @param {string} sig @param {string} byte
     */
    const byPage = (sig, byte)=>{
        const twin = narrow[byte];
        const { handler } = onHost(sig);
        return cdecl(sig, args=>(page.doubleByte() || !twin ? handler(args)
            : twin.handler(args)));
    };

    /**
     * A function of one character code that holds under page 932 alone:
     * elsewhere it answers `otherwise`, or the code itself.
     *
     * @param {string} sig @param {(code: number) => number} convert @param {number} [otherwise]
     */
    const underShiftJis = (sig, convert, otherwise)=>({
        sig,
        convention: 'cdecl',
        /** @param {number[]} args */
        handler: ([code])=>(page.page() === SHIFT_JIS ? convert(code >>> 0)
            : otherwise ?? code >>> 0),
    });

    /** Rewrites the table a program reads, where the runtime's export of it was placed. */
    const publishTable = ()=>{
        const at = host.addressOf?.('_mbctype') ?? 0;
        if (at !== 0)
        {
            host.guest.setBytes(at, page.table());
        }
    };

    return {
        ...table,
        ...Object.fromEntries([
            'size_t _mbslen(const unsigned char *str)',
            'size_t _mbclen(const unsigned char *c)',
            'unsigned char *_mbsinc(const unsigned char *current)',
            'unsigned char *_mbsdec(const unsigned char *start, const unsigned char *current)',
            'int _ismbblead(unsigned int c)',
            'unsigned char *_mbschr(const unsigned char *str, unsigned int c)',
            'unsigned char *_mbsrchr(const unsigned char *str, unsigned int c)',
            'unsigned char *_mbsstr(const unsigned char *str, const unsigned char *strSearch)',
            'int _mbscmp(const unsigned char *string1, const unsigned char *string2)',
            'int _mbsicmp(const unsigned char *string1, const unsigned char *string2)',
            'int _mbsncmp(const unsigned char *string1, const unsigned char *string2, '
                + 'size_t count)',
            'int _mbsnicmp(const unsigned char *string1, const unsigned char *string2, '
                + 'size_t count)',
            'unsigned char *_mbsncpy(unsigned char *strDest, const unsigned char *strSource, '
                + 'size_t count)',
            'unsigned char *_mbslwr(unsigned char *str)',
            'unsigned char *_mbsupr(unsigned char *str)',
        ].map(sig=>[partsOf(sig).name, guestCoded(sig)])),
        // The byte-counted forms: in ASCII a byte is a character, and the
        // guest code is the character-counted form's.
        _mbsnbcmp: guestCoded(
            'int _mbsnbcmp(const unsigned char *string1, const unsigned char *string2, '
                + 'size_t count)',
            '_mbsncmp'),
        _mbsnbicmp: guestCoded(
            'int _mbsnbicmp(const unsigned char *string1, const unsigned char *string2, '
                + 'size_t count)',
            '_mbsnicmp'),
        _mbsnbcpy: guestCoded(
            'unsigned char *_mbsnbcpy(unsigned char *strDest, const unsigned char *strSource, '
                + 'size_t count)',
            '_mbsncpy'),

        _mbspbrk: byPage(
            'unsigned char *_mbspbrk(const unsigned char *string, const unsigned char *set)',
            'strpbrk'),
        _mbsspn: byPage(
            'size_t _mbsspn(const unsigned char *string, const unsigned char *set)',
            'strspn'),
        _mbscspn: byPage(
            'size_t _mbscspn(const unsigned char *string, const unsigned char *set)',
            'strcspn'),
        _mbsncat: byPage(
            'unsigned char *_mbsncat(unsigned char *dest, const unsigned char *src, size_t count)',
            'strncat'),
        _mbsnbcat: byPage(
            'unsigned char *_mbsnbcat(unsigned char *dest, const unsigned char *src, size_t count)',
            'strncat'),
        _mbsrev: byPage('unsigned char *_mbsrev(unsigned char *string)', '_strrev'),

        _mbsspnp: onHost(
            'unsigned char *_mbsspnp(const unsigned char *string, const unsigned char *set)'),
        _mbstok: onHost(
            'unsigned char *_mbstok(unsigned char *string, const unsigned char *delimiters)'),
        _mbsninc: onHost('unsigned char *_mbsninc(const unsigned char *string, size_t count)'),
        _mbsnextc: onHost('unsigned int _mbsnextc(const unsigned char *string)'),
        _mbccpy: onHost('void _mbccpy(unsigned char *dest, const unsigned char *src)'),
        _ismbbtrail: onHost('int _ismbbtrail(unsigned int c)'),
        _ismbslead: onHost('int _ismbslead(const unsigned char *start, const unsigned char *at)'),
        _ismbstrail: onHost('int _ismbstrail(const unsigned char *start, const unsigned char *at)'),
        _mbbtype: onHost('int _mbbtype(unsigned char c, int type)'),
        _mbsbtype: onHost('int _mbsbtype(const unsigned char *string, size_t index)'),
        _ismbclegal: onHost('int _ismbclegal(unsigned int c)'),
        _mbsnlen: onHost('size_t _mbsnlen(const unsigned char *string, size_t max)'),
        _mbccpy_s: onHost(
            'errno_t _mbccpy_s(unsigned char *dest, size_t size, int *copied, '
                + 'const unsigned char *src)'),
        _mbscpy_s: onHost(
            'errno_t _mbscpy_s(unsigned char *dest, size_t size, const unsigned char *src)'),
        _mbscat_s: onHost(
            'errno_t _mbscat_s(unsigned char *dest, size_t size, const unsigned char *src)'),
        _mbsnbcpy_s: onHost(
            'errno_t _mbsnbcpy_s(unsigned char *dest, size_t size, const unsigned char *src, '
                + 'size_t count)'),
        _mbsnbcat_s: onHost(
            'errno_t _mbsnbcat_s(unsigned char *dest, size_t size, const unsigned char *src, '
                + 'size_t count)'),
        _mbsupr_s: onHost('errno_t _mbsupr_s(unsigned char *string, size_t size)'),
        _mbslwr_s: onHost('errno_t _mbslwr_s(unsigned char *string, size_t size)'),

        /**
         * The Japanese conversions and tests (kana.js): under any page but
         * 932 a conversion is its argument and a test is false.
         */
        _mbcjistojms: underShiftJis('unsigned int _mbcjistojms(unsigned int c)', jisToShiftJis),
        _mbcjmstojis: underShiftJis('unsigned int _mbcjmstojis(unsigned int c)', shiftJisToJis),
        _mbctohira: underShiftJis('unsigned int _mbctohira(unsigned int c)', toHiragana),
        _mbctokata: underShiftJis('unsigned int _mbctokata(unsigned int c)', toKatakana),
        _mbbtombc: underShiftJis('unsigned int _mbbtombc(unsigned int c)', toFullWidth),
        _mbctombb: underShiftJis('unsigned int _mbctombb(unsigned int c)', toHalfWidth),
        _ismbckata: underShiftJis('int _ismbckata(unsigned int c)', c=>(isKatakana(c) ? 1 : 0), 0),
        _ismbchira: underShiftJis(
            'int _ismbchira(unsigned int c)',
            c=>(c >= 0x829f && c <= 0x82f1 ? 1 : 0), 0),
        _ismbcl0: underShiftJis('int _ismbcl0(unsigned int c)', c=>(jisLevel(c) === 0 ? 1 : 0), 0),
        _ismbcl1: underShiftJis('int _ismbcl1(unsigned int c)', c=>(jisLevel(c) === 1 ? 1 : 0), 0),
        _ismbcl2: underShiftJis('int _ismbcl2(unsigned int c)', c=>(jisLevel(c) === 2 ? 1 : 0), 0),

        /**
         * By the locale rather than the multibyte code page, and the C locale
         * is a byte a character: one byte for a character, none for the
         * terminator or no string, -1 when the count holds nothing.
         */
        mblen: {
            sig: 'int mblen(const char *text, size_t count)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([text, count])=>{
                if (wholeAddress(text) === 0)
                {
                    return 0;
                }
                if ((count >>> 0) === 0)
                {
                    return -1;
                }
                return host.guest.u8(text) === 0 ? 0 : 1;
            },
        },
        ...narrow.strlen
            ? { _mbstrlen: signed('size_t _mbstrlen(const char *str)', narrow.strlen) } : {},

        /**
         * Zero once the page is selected -- by number, or as `_MB_CP_ANSI`,
         * `_MB_CP_OEM`, `_MB_CP_LOCALE` (the C locale's is the ANSI page) or
         * `_MB_CP_SBCS`; a page Windows does not have is -1 and EINVAL, and
         * the page before it stays. `__mb_cur_max` is the locale's and does
         * not move.
         */
        _setmbcp: {
            sig: 'int _setmbcp(int codepage)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([codepage])=>{
                if (!page.select(codepage))
                {
                    host.errno?.(EINVAL);
                    return -1;
                }
                publishTable();
                return 0;
            },
        },

        /** 0 for the single-byte page a program starts in. */
        _getmbcp: {
            sig: 'int _getmbcp(void)',
            convention: 'cdecl',
            handler: ()=>page.page(),
        },

        /**
         * unsigned char _mbctype[257]
         *
         * The flags of each byte under the page, the first entry for EOF: the
         * ASCII letters' case in every page, and a double-byte page's lead and
         * trail bytes besides.
         */
        _mbctype: { data: ()=>page.table().slice() },
    };
}
