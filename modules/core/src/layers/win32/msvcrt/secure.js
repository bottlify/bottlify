/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { editRecords, writeRecords } from '../../../system/records.js';
/**
 * The secure string and memory functions: the copies, appends and
 * conversions that are told the size of the buffer they write.
 *
 * What they have in common is what they do with a bad argument, which is the
 * contract a caller tests: a missing buffer or a size of zero is EINVAL and
 * nothing written; anything else wrong clears the first character, so the
 * buffer holds an empty string whatever it held; and a result that does not
 * fit is ERANGE. Each sets errno to what it answers. msvcrt writes a string a
 * character at a time and learns it has run out of room only when it has, so
 * the characters that fitted are still in the buffer behind the cleared first
 * one -- which is observable, and kept.
 */

import { byteAt, guestInput } from '../kernel32/byte-input.js';
import { verifyGuestRange } from '../../../system/port.js';
import { EINVAL, ERANGE } from './globals.js';
import * as inGuest from './inguest.js';
import { LOWER, UPPER } from './inguest.js';
import { guestEntry } from './guest-code.js';
import { COMPILED } from './inguest.calls.js';
import { wholeAddress } from '../common/pointers.js';
import { argBytesOf, signed as signedSpec } from '../../../system/signature.js';

/**
 * @typedef {Object} SecureHost
 * @property {import('../common/guest.js').Guest} guest  What the handlers and
 *     the routines in the guest read and write, at the process's pointer width.
 * @property {(code: number) => void} [errno]
 */

/** `_TRUNCATE`: a count that asks for as much as fits. */
const TRUNCATE = 0xffffffff;

/** What an append or copy that was cut short under `_TRUNCATE` answers. */
export const STRUNCATE = 80;

/** A string is read no further than this, since nothing in C bounds one. */
const MAX_STRING = 1 << 20;

/**
 * @param {SecureHost} host
 * @param {{ inGuest?: boolean }} [options]  `inGuest: false` answers every
 *     copy and append on the host, the path the guest's is gated against.
 */
export function createSecureFunctions(host, { inGuest: guestCode = true } = {}){
    const { guest } = host;
    /** @param {number} code */
    const fail = code=>{
        host.errno?.(code);
        return code;
    };

    /** @param {number} pointer @param {number} unit @param {number} limit */
    const lengthOf = (pointer, unit, limit)=>{
        const start = wholeAddress(pointer);
        const read = unit === 2 ? guest.u16 : guest.u8;
        let length = 0;
        while (length < limit && read(start + length * unit) !== 0)
        {
            length++;
        }
        return length;
    };

    /** The first character cleared. @param {number} pointer @param {number} unit */
    const clear = (pointer, unit)=>guest.fill(wholeAddress(pointer), 0, unit);

    /**
     * Copies a string a character at a time, at most `limit` characters and
     * the terminator among them if it comes. Each character is read after
     * the ones before it were written, as msvcrt's loop reads them, so a
     * destination that overlaps the source ahead of it reads back what it
     * wrote -- the source repeats until the room runs out.
     *
     * @param {number} destination @param {number} source @param {number} unit
     * @param {number} limit
     * @returns {boolean}  Whether the terminator was copied.
     */
    const copyUnits = (destination, source, unit, limit)=>{
        const most = Math.min(limit, MAX_STRING);
        const from = wholeAddress(source);
        const to = wholeAddress(destination);
        const gap = to - from;
        if (gap <= 0 || gap >= most * unit)
        {
            const length = lengthOf(source, unit, most);
            const terminated = length < most;
            const size = (length + Number(terminated)) * unit;
            if (size)
            {
                guest.copy(to, from, size, true);
            }
            return terminated;
        }
        verifyGuestRange(guest, from, gap + most * unit);
        const span = guestInput(guest, from, gap);
        let size = most * unit;
        let terminated = false;
        // A wide character can straddle the prefix boundary at an odd gap.
        // After at most gap characters the same byte pairs repeat.
        for (let at = 0; at < Math.min(size, gap * unit); at += unit)
        {
            if (byteAt(span, at % gap) === 0
                && (unit === 1 || byteAt(span, (at + 1) % gap) === 0))
            {
                size = at + unit;
                terminated = true;
                break;
            }
        }
        // Each step reads only bytes already present, never its own output.
        guest.assertRange?.(to, size, 'write');
        guest.copy(to, from, Math.min(gap, size));
        for (let done = gap; done < size; done *= 2)
        {
            guest.copy(to + done, to, Math.min(done, size - done));
        }
        return terminated;
    };

    /**
     * errno_t strcpy_s(char *dst, size_t size, const char *src), and wcscpy_s.
     *
     * @param {number} unit
     */
    const copy = unit=>({
        convention: /** @type {'cdecl'} */ ('cdecl'),
        argBytes: 12,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [destination, size, source])=>{
            const room = size >>> 0;
            if (wholeAddress(destination) === 0 || room === 0)
            {
                return fail(EINVAL);
            }
            if (wholeAddress(source) === 0)
            {
                clear(destination, unit);
                return fail(EINVAL);
            }
            if (copyUnits(destination, source, unit, room))
            {
                return 0;
            }
            clear(destination, unit);
            return fail(ERANGE);
        },
    });

    /**
     * The end of a string within its size, or null -- and the string cleared
     * -- when it has no terminator there.
     *
     * @param {number} pointer @param {number} unit @param {number} room
     */
    const endWithin = (pointer, unit, room)=>{
        const limit = Math.min(room, MAX_STRING);
        const length = lengthOf(pointer, unit, limit);
        if (length === limit)
        {
            clear(pointer, unit);
            return null;
        }
        return length;
    };

    /**
     * errno_t strcat_s(char *dst, size_t size, const char *src), and
     * wcscat_s: a destination with no terminator within its size is EINVAL.
     *
     * @param {number} unit
     */
    const append = unit=>({
        convention: /** @type {'cdecl'} */ ('cdecl'),
        argBytes: 12,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [destination, size, source])=>{
            const room = size >>> 0;
            if (wholeAddress(destination) === 0 || room === 0)
            {
                return fail(EINVAL);
            }
            if (wholeAddress(source) === 0)
            {
                clear(destination, unit);
                return fail(EINVAL);
            }
            const end = endWithin(destination, unit, room);
            if (end === null)
            {
                return fail(EINVAL);
            }
            if (copyUnits(destination + end * unit, source, unit, room - end))
            {
                return 0;
            }
            clear(destination, unit);
            return fail(ERANGE);
        },
    });

    /**
     * What the counted copy and append do once `count` characters are copied
     * or the room is full: a terminator after `count` characters that left
     * room for one; under `_TRUNCATE` the last character of the room given
     * over to it, STRUNCATE; otherwise the string cleared, ERANGE.
     *
     * @param {number} start  Where the copy began.
     * @param {number} unit @param {number} room  Units from `start` to the end.
     * @param {number} wanted  The count asked for.
     * @param {number} whole  The destination, cleared on ERANGE.
     */
    const finishCounted = (start, unit, room, wanted, whole)=>{
        if (wanted < room)
        {
            clear(start + wanted * unit, unit);
            return 0;
        }
        if (wanted === TRUNCATE)
        {
            clear(start + (room - 1) * unit, unit);
            return STRUNCATE;
        }
        clear(whole, unit);
        return fail(ERANGE);
    };

    /**
     * errno_t strncpy_s(char *dst, size_t size, const char *src, size_t count),
     * and wcsncpy_s: at most `count` characters and a terminator; a count
     * of zero writes the terminator alone, with or without a source, and
     * `_TRUNCATE` copies what fits, answering STRUNCATE when that is not all.
     *
     * @param {number} unit
     */
    const copyCounted = unit=>({
        convention: /** @type {'cdecl'} */ ('cdecl'),
        argBytes: 16,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [destination, size, source, count])=>{
            const room = size >>> 0;
            const wanted = count >>> 0;
            if (wanted === 0 && wholeAddress(destination) === 0 && room === 0)
            {
                return 0;
            }
            if (wholeAddress(destination) === 0 || room === 0)
            {
                return fail(EINVAL);
            }
            if (wholeAddress(source) === 0)
            {
                clear(destination, unit);
                return wanted === 0 ? 0 : fail(EINVAL);
            }
            if (copyUnits(destination, source, unit, Math.min(wanted, room)))
            {
                return 0;
            }
            return finishCounted(destination, unit, room, wanted, destination);
        },
    });

    /**
     * errno_t strncat_s(char *dst, size_t size, const char *src, size_t count),
     * and wcsncat_s: at most `count` characters appended; no source is
     * refused only when there is something to append.
     *
     * @param {number} unit
     */
    const appendCounted = unit=>({
        convention: /** @type {'cdecl'} */ ('cdecl'),
        argBytes: 16,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [destination, size, source, count])=>{
            const room = size >>> 0;
            const wanted = count >>> 0;
            if (wholeAddress(destination) === 0 || room === 0)
            {
                return fail(EINVAL);
            }
            if (wholeAddress(source) === 0)
            {
                if (wanted === 0)
                {
                    return 0;
                }
                clear(destination, unit);
                return fail(EINVAL);
            }
            const end = endWithin(destination, unit, room);
            if (end === null)
            {
                return fail(EINVAL);
            }
            const start = destination + end * unit;
            if (copyUnits(start, source, unit, Math.min(wanted, room - end)))
            {
                return 0;
            }
            return finishCounted(start, unit, room - end, wanted, destination);
        },
    });

    /**
     * _strlwr_s, _strupr_s, _wcslwr_s and _wcsupr_s: the C locale's ASCII
     * folded in place. The string is measured before it is changed, so one
     * with no terminator within its size is only cleared, EINVAL -- and so
     * is one given a size of zero.
     *
     * @param {number} unit @param {Uint8Array} table
     */
    const fold = (unit, table)=>({
        convention: /** @type {'cdecl'} */ ('cdecl'),
        argBytes: 8,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [string, size])=>{
            if (wholeAddress(string) === 0)
            {
                return fail(EINVAL);
            }
            const limit = Math.min(size >>> 0, MAX_STRING);
            const length = lengthOf(string, unit, limit);
            if (length === limit)
            {
                clear(string, unit);
                return fail(EINVAL);
            }
            if (length)
            {
                const address = wholeAddress(string);
                const bytes = length * unit;
                /** @param {Uint8Array} output */
                const apply = output=>{
                    for (let at = 0; at < output.length; at += unit)
                    {
                        if (output[at] < 0x80 && (unit === 1 || output[at + 1] === 0))
                        {
                            output[at] = table[output[at]];
                        }
                    }
                };
                editRecords(guest, address, bytes, apply, unit);
            }
            return 0;
        },
    });

    /**
     * _strnset_s, _wcsnset_s, _strset_s and _wcsset_s: characters set to one
     * as the walk to the terminator passes them, short of the last place the
     * size leaves, so a string with no terminator within its size has all
     * but that set before it is cleared, EINVAL. A size of zero is EINVAL
     * with nothing written -- and nothing at all asked of no string is none.
     *
     * @param {number} unit @param {boolean} counted
     */
    const set = (unit, counted)=>({
        convention: /** @type {'cdecl'} */ ('cdecl'),
        argBytes: counted ? 16 : 12,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [string, size, character, count])=>{
            const room = size >>> 0;
            const most = counted ? count >>> 0 : TRUNCATE;
            if (wholeAddress(string) === 0 && room === 0 && counted && most === 0)
            {
                return 0;
            }
            if (wholeAddress(string) === 0 || room === 0)
            {
                return fail(EINVAL);
            }
            const limit = Math.min(room, MAX_STRING);
            const found = lengthOf(string, unit, limit);
            const length = Math.min(found, room - 1, most);
            if (length > 0 && unit === 1)
            {
                guest.fill(wholeAddress(string), character & 0xff, length);
            }
            else if (length > 0)
            {
                const bytes = length * 2;
                writeRecords(guest, wholeAddress(string), bytes, output=>{
                    for (let at = 0; at < output.length; at += 2)
                    {
                        output[at] = character;
                        output[at + 1] = character >>> 8;
                    }
                }, unit);
            }
            if (found === limit)
            {
                clear(string, unit);
                return fail(EINVAL);
            }
            return 0;
        },
    });

    /**
     * The `_*toa_s` family: `_itoa`'s text -- signed in base ten alone -- in
     * a buffer of a size. msvcrt writes a sign and then the digits from the
     * last, so a text that does not fit leaves the buffer holding them in
     * that order behind the cleared first character.
     *
     * @param {number} valueSlots @param {boolean} signed
     */
    const toText = (valueSlots, signed)=>({
        convention: /** @type {'cdecl'} */ ('cdecl'),
        argBytes: (valueSlots + 3) * 4,
        // An __int64 value is one argument to an x86-64 caller.
        ...valueSlots === 2 ? { quadwords: [0] } : {},
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ args)=>{
            const buffer = args[valueSlots];
            const room = args[valueSlots + 1] >>> 0;
            const radix = args[valueSlots + 2] | 0;
            if (wholeAddress(buffer) === 0 || room === 0)
            {
                return fail(EINVAL);
            }
            if (radix < 2 || radix > 36)
            {
                clear(buffer, 1);
                return fail(EINVAL);
            }
            let pattern = 0n;
            for (let slot = valueSlots - 1; slot >= 0; slot--)
            {
                pattern = (pattern << 32n) | BigInt(args[slot] >>> 0);
            }
            const value = signed && radix === 10 ? BigInt.asIntN(valueSlots * 32, pattern)
                : pattern;
            const text = value.toString(radix);
            const fits = text.length < room;
            const size = fits ? text.length + 1 : room;
            writeRecords(guest, wholeAddress(buffer), size, output=>{
                if (fits)
                {
                    for (let i = 0; i < text.length; i++)
                    {
                        output[i] = text.charCodeAt(i);
                    }
                    output[text.length] = 0;
                    return;
                }
                let at = 0;
                if (value < 0n)
                {
                    output[at++] = 0x2d;
                }
                for (let i = text.length - 1; at < room; i--)
                {
                    output[at++] = text.charCodeAt(i);
                }
            }, size);
            if (fits)
            {
                return 0;
            }
            clear(buffer, 1);
            return fail(ERANGE);
        },
    });

    /**
     * A secure copy in the guest (`inguest.js`): the copy that fits there,
     * every refusal the handler's, as the call came.
     *
     * @param {keyof typeof COMPILED & keyof typeof inGuest} name
     * @param {{ argBytes?: number, sig?: string, handler: (args: number[]) => number }} fallback
     */
    const inGuestWith = (name, fallback)=>(guestCode
        ? guestEntry(/** @type {Function} */ (inGuest[name]), COMPILED[name], host,
            { argBytes: argBytesOf(fallback), handler: fallback.handler })
        : { convention: 'cdecl', ...fallback });

    return {
        strcpy_s: signedSpec(
            'errno_t strcpy_s(char *dst, size_t size, const char *src)',
            inGuestWith('strcpy_s', copy(1))),
        wcscpy_s: signedSpec(
            'errno_t wcscpy_s(wchar_t *destination, size_t size, '
                + 'const wchar_t *source)',
            inGuestWith('wcscpy_s', copy(2))),
        strcat_s: signedSpec(
            'errno_t strcat_s(char *dst, size_t size, const char *src)',
            inGuestWith('strcat_s', append(1))),
        wcscat_s: signedSpec(
            'errno_t wcscat_s(wchar_t *destination, size_t size, '
                + 'const wchar_t *source)',
            inGuestWith('wcscat_s', append(2))),
        strncpy_s: signedSpec(
            'errno_t strncpy_s(char *dst, size_t size, const char *src, '
                + 'size_t count)',
            inGuestWith('strncpy_s', copyCounted(1))),
        wcsncpy_s: signedSpec(
            'errno_t wcsncpy_s(wchar_t *destination, size_t size, '
                + 'const wchar_t *source, size_t count)',
            inGuestWith('wcsncpy_s', copyCounted(2))),
        strncat_s: signedSpec(
            'errno_t strncat_s(char *dst, size_t size, const char *src, '
                + 'size_t count)',
            inGuestWith('strncat_s', appendCounted(1))),
        wcsncat_s: signedSpec(
            'errno_t wcsncat_s(wchar_t *destination, size_t size, '
                + 'const wchar_t *source, size_t count)',
            inGuestWith('wcsncat_s', appendCounted(2))),
        /** size_t strnlen(const char *str, size_t max) and wcsnlen -- in the guest */
        strnlen: {
            sig: 'size_t strnlen(const char *str, size_t max)',
            ...guestEntry(inGuest.strnlen, COMPILED.strnlen, host),
        },
        wcsnlen: signedSpec(
            'size_t wcsnlen(const wchar_t *text, size_t most)',
            guestEntry(inGuest.wcsnlen, COMPILED.wcsnlen, host)),

        /**
         * Nothing to copy is no error, whatever the pointers; no source, or
         * more than the destination holds, zeroes the whole destination.
         */
        memcpy_s: signedSpec(
            'errno_t memcpy_s(void *dst, size_t size, const void *src, '
                + 'size_t count)',
            inGuestWith('memcpy_s', {
                argBytes: 16,
                /** @param {number[]} args */
                handler: ([destination, size, source, count])=>{
                    const room = size >>> 0;
                    const length = count >>> 0;
                    if (length === 0)
                    {
                        return 0;
                    }
                    if (wholeAddress(destination) === 0)
                    {
                        return fail(EINVAL);
                    }
                    if (wholeAddress(source) === 0 || length > room)
                    {
                    // The room is the program's: zeroed a chunk at a time, no
                    // buffer of it made on the host.
                        guest.fill(wholeAddress(destination), 0, room);
                        return fail(wholeAddress(source) === 0 ? EINVAL : ERANGE);
                    }
                    guest.copy(wholeAddress(destination), wholeAddress(source), length);
                    return 0;
                },
            })),

        /** memcpy_s's refusals, the destination left as it was. */
        memmove_s: signedSpec(
            'errno_t memmove_s(void *dst, size_t size, const void *src, '
                + 'size_t count)',
            inGuestWith('memmove_s', {
                argBytes: 16,
                /** @param {number[]} args */
                handler: ([destination, size, source, count])=>{
                    const length = count >>> 0;
                    if (length === 0)
                    {
                        return 0;
                    }
                    if (wholeAddress(destination) === 0 || wholeAddress(source) === 0)
                    {
                        return fail(EINVAL);
                    }
                    if (length > (size >>> 0))
                    {
                        return fail(ERANGE);
                    }
                    guest.copy(wholeAddress(destination), wholeAddress(source), length);
                    return 0;
                },
            })),

        _strlwr_s: signedSpec('errno_t _strlwr_s(char *str, size_t size)', fold(1, LOWER)),
        _strupr_s: signedSpec('errno_t _strupr_s(char *str, size_t size)', fold(1, UPPER)),
        _wcslwr_s: signedSpec('errno_t _wcslwr_s(wchar_t *str, size_t size)', fold(2, LOWER)),
        _wcsupr_s: signedSpec('errno_t _wcsupr_s(wchar_t *str, size_t size)', fold(2, UPPER)),

        _strnset_s: signedSpec(
            'errno_t _strnset_s(char *str, size_t size, int c, size_t count)',
            set(1, true)),
        _wcsnset_s: signedSpec(
            'errno_t _wcsnset_s(wchar_t *str, size_t size, wchar_t c, '
                + 'size_t count)',
            set(2, true)),
        _strset_s: signedSpec('errno_t _strset_s(char *str, size_t size, int c)', set(1, false)),
        _wcsset_s: signedSpec('errno_t _wcsset_s(wchar_t *str, size_t size, wchar_t c)', set(2,
            false)),

        _itoa_s: signedSpec(
            'errno_t _itoa_s(int value, char *buffer, size_t size, int radix)',
            toText(1, true)),
        _ltoa_s: signedSpec(
            'errno_t _ltoa_s(long value, char *buffer, size_t size, int radix)',
            toText(1, true)),
        _ultoa_s: signedSpec(
            'errno_t _ultoa_s(unsigned long value, char *buffer, size_t size, '
                + 'int radix)',
            toText(1, false)),
        _i64toa_s: signedSpec(
            'errno_t _i64toa_s(__int64 value, char *buffer, size_t size, '
                + 'int radix)',
            toText(2, true)),
        _ui64toa_s: signedSpec(
            'errno_t _ui64toa_s(unsigned __int64 value, char *buffer, '
                + 'size_t size, int radix)',
            toText(2, false)),
    };
}
