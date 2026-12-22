/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program does with counted strings once it has them: copies, appends,
 * comparisons, case, a hash, a search, numbers read and written, GUIDs, and
 * the conversions between UTF-16 and a code page or UTF-8 over plain buffers.
 *
 * Lengths are bytes throughout, the wide ones too, and a counted string ends
 * where its length says, terminated or not. Where a function writes a
 * terminator it writes one only when the room is there: the copy is the
 * contract, the terminator a courtesy.
 */

import { STATUS } from './status.js';
import { countedStringAccess } from './strings.js';
import { verifyGuestRange, matchingGuestBytes } from '../../../system/port.js';
import { guestInput } from '../kernel32/byte-input.js';
import { textFromUtf8, utf8FromUnits } from '../kernel32/utf8.js';
import { formatMessageText } from '../kernel32/format-message.js';
import { ANSI_PAGE, OEM_PAGE, ansiUnit, decodeOem, writeSingleByte } from '../kernel32/locale.js';
import { x65599Step } from '../../../system/hash.js';
import { downcaseUnit, foldName, upcaseUnit } from '../../../system/text.js';
import { wholeAddress } from '../common/pointers.js';
import { bytesOfUnits, utf16, utf16z } from '../common/utf16.js';
import { signed } from '../../../system/signature.js';

const SOME_NOT_MAPPED = 0x00000107;
const NOT_FOUND = 0xc0000225;
const INVALID_PARAMETER_4 = 0xc00000f2;
const INVALID_PARAMETER_5 = 0xc00000f3;
/** The longest a UNICODE_STRING can say: its Length a whole character short of 64 KiB. */
const MAX_WIDE_BYTES = 0xfffc;

/** A GUID as text: `{` 8-4-4-4-12 hexadecimal digits `}`. */
const GUID_TEXT = /^\{([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\}$/i;

/**
 * @typedef {Object} StringOpsHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate
 */

/** @param {string} text */
const textUnits = text=>Array.from({ length: text.length }, (_, at)=>text.charCodeAt(at));

/**
 * A number in a base, as RtlCharToInteger reads one: blanks first (anything up
 * to a space), a sign, then with base 0 a prefix `0x`, `0o` or `0b` choosing
 * it (else ten), then the digits that are digits of the base. No digit at all
 * is zero.
 *
 * @param {string} text  @param {number} base
 * @returns {number | null}  the value as a 32-bit word, null for a base not 0, 2, 8, 10 or 16
 */
export function parseInteger(text, base){
    if (![0, 2, 8, 10, 16].includes(base))
    {
        return null;
    }
    let at = 0;
    while (at < text.length && text.charCodeAt(at) <= 0x20 && text.charCodeAt(at) !== 0)
    {
        at++;
    }
    let negative = false;
    if (text[at] === '+' || text[at] === '-')
    {
        negative = text[at] === '-';
        at++;
    }
    let radix = base;
    if (base === 0)
    {
        radix = 10;
        if (text[at] === '0')
        {
            const prefix = text[at + 1];
            const chosen = prefix === 'x' ? 16 : prefix === 'o' ? 8 : prefix === 'b' ? 2 : 0;
            if (chosen !== 0)
            {
                radix = chosen;
                at += 2;
            }
        }
    }
    let value = 0;
    for (; at < text.length; at++)
    {
        const digit = parseInt(text[at], 36);
        if (Number.isNaN(digit) || digit >= radix)
        {
            break;
        }
        value = (Math.imul(value, radix) + digit) >>> 0;
    }
    return (negative ? -value : value) >>> 0;
}

/**
 * @param {StringOpsHost} host
 */
export function createStringOperations(host){
    const { readDescriptor, writeDescriptor, countedText } = countedStringAccess(host);
    const { guest } = host;

    /**
     * A counted string's characters where they lie: where they start and their
     * length in bytes.
     *
     * @param {number} at
     */
    const span = at=>{
        const { length, buffer } = readDescriptor(wholeAddress(at));
        return { from: buffer, length: buffer === 0 ? 0 : length };
    };

    /** The units of a wide counted string. @param {number} at */
    const wideUnits = at=>textUnits(countedText(readDescriptor(wholeAddress(at)), true));

    /** `count` UTF-16 units at `at`, read as they lie. @param {number} at @param {number} count */
    const unitsAt = (at, count)=>Array.from({ length: count },
        (_, index)=>guest.u16(at + index * 2));

    /** @param {number} flag  A BOOLEAN in its slot. */
    const asked = flag=>(flag & 0xff) !== 0;

    /**
     * Two sequences compared as Windows' string comparisons do: the first
     * difference, else the difference in length.
     *
     * @param {ArrayLike<number>} first @param {ArrayLike<number>} second
     * @param {(unit: number) => number} fold
     */
    const compare = (first, second, fold)=>{
        const shared = Math.min(first.length, second.length);
        for (let at = 0; at < shared; at++)
        {
            const difference = fold(first[at]) - fold(second[at]);
            if (difference !== 0)
            {
                return difference | 0;
            }
        }
        return first.length - second.length | 0;
    };

    /** @param {number} byte  ASCII letters only, as RtlUpperChar. */
    const upperByte = byte=>(byte >= 0x61 && byte <= 0x7a ? byte - 0x20 : byte);
    /** @param {number} unit */
    const same = unit=>unit;

    /**
     * RtlCompareString returns the actual difference of the mismatching bytes.
     * @param {number} first @param {number} second @param {number} insensitive
     * @param {boolean} [prefix]
     */
    const compareNarrow = (first, second, insensitive, prefix = false)=>{
        const left = span(first);
        const right = span(second);
        if (left.length)
        {
            verifyGuestRange(guest, left.from, left.length);
        }
        if (right.length)
        {
            verifyGuestRange(guest, right.from, right.length);
        }
        const shared = Math.min(left.length, right.length);
        const fold = asked(insensitive) ? upperByte : same;
        const start = asked(insensitive) ? 0
            : matchingGuestBytes(guest.foldBytes, left.from, right.from, shared);
        for (let at = start; at < shared; at++)
        {
            const delta = fold(guest.u8(left.from + at)) - fold(guest.u8(right.from + at));
            if (delta)
            {
                return delta;
            }
        }
        return left.length - (prefix ? shared : right.length);
    };

    /**
     * Copies characters into a counted string's buffer as far as its room
     * allows, terminating when there is room left, and sets its length.
     *
     * @param {number} destination @param {number} from @param {number} count  bytes
     * @param {number} unit 1 or 2 @param {boolean} terminate
     */
    const copyInto = (destination, from, count, unit, terminate)=>{
        const to = readDescriptor(wholeAddress(destination));
        const length = Math.min(count, to.maximumLength) & (unit === 2 ? ~1 : ~0);
        if (length > 0)
        {
            guest.copy(to.buffer, from, length);
        }
        if (terminate && length + unit <= to.maximumLength)
        {
            guest.fill(to.buffer + length, 0, unit);
        }
        writeDescriptor(destination >>> 0, { ...to, length });
    };

    /**
     * Appends to a counted string, or refuses with STATUS_BUFFER_TOO_SMALL
     * when the whole of it does not fit; a wide one is terminated when there
     * is room.
     *
     * @param {number} destination @param {number} from @param {number} count  bytes
     * @param {number} unit
     */
    const append = (destination, from, count, unit)=>{
        // Nothing to append fits anywhere, even where the length is already
        // past the room.
        if (count === 0)
        {
            return STATUS.SUCCESS;
        }
        const to = readDescriptor(wholeAddress(destination));
        const length = to.length + count;
        if (length > to.maximumLength)
        {
            return STATUS.BUFFER_TOO_SMALL;
        }
        guest.copy(to.buffer + to.length, from, count);
        if (unit === 2 && length + 2 <= to.maximumLength)
        {
            guest.set16(to.buffer + length, 0);
        }
        writeDescriptor(destination >>> 0, { ...to, length });
        return STATUS.SUCCESS;
    };

    /**
     * A wide counted string upper- or lower-cased, into the caller's buffer or
     * one allocated for it.
     *
     * @param {(unit: number) => number} fold
     */
    const recase = fold=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([destination, source, allocate])=>{
            const units = wideUnits(source).map(fold);
            const length = units.length * 2;
            const to = readDescriptor(wholeAddress(destination));
            let { buffer, maximumLength } = to;
            if (asked(allocate))
            {
                buffer = host.allocate(Math.max(length, 2));
                if (buffer === 0)
                {
                    return STATUS.NO_MEMORY;
                }
                maximumLength = length;
            }
            else if (length > to.maximumLength)
            {
                return STATUS.BUFFER_OVERFLOW;
            }
            guest.setBytes(buffer, bytesOfUnits(units));
            writeDescriptor(wholeAddress(destination), { length, maximumLength, buffer });
            return STATUS.SUCCESS;
        },
    });

    /**
     * Conversion over plain buffers, counted in bytes on both sides: as many
     * whole characters as the destination holds, and how many bytes were
     * written. They are SBCS code pages here, a byte a character.
     *
     * @param {number} page @param {boolean} wideOut @param {boolean} [upcase]
     */
    const plain = (page, wideOut, upcase = false)=>({
        argBytes: 20,
        /** @param {number[]} args */
        handler: ([destination, maximum, written, source, length])=>{
            const unitIn = wideOut ? 1 : 2;
            const unitOut = wideOut ? 2 : 1;
            const count = Math.floor((length >>> 0) / unitIn);
            const kept = Math.min(count, Math.floor((maximum >>> 0) / unitOut));
            if (kept < count)
            {
                verifyGuestRange(guest, wholeAddress(source), count * unitIn);
            }
            if (kept)
            {
                // Finish reading before the first write, including for overlapping buffers.
                const input = wholeAddress(source);
                const text = wideOut && page === OEM_PAGE
                    ? guest.foldBytes(input, kept, (value, offset, part)=>
                        value + decodeOem(part), '')
                    : guest.text(input, !wideOut, kept * unitIn, true);
                if (wideOut)
                {
                    guest.setText(wholeAddress(destination), text, true, kept, false);
                }
                else
                {
                    writeSingleByte(guest, wholeAddress(destination),
                        upcase ? foldName(text) : text, kept, page);
                }
            }
            if (written !== 0)
            {
                guest.set32(wholeAddress(written), kept * unitOut);
            }
            return STATUS.SUCCESS;
        },
    });

    /**
     * What RtlFormatMessage leaves in a buffer its text outgrew: the
     * message's own characters as far as they fit, unterminated; an escape
     * that does not fit not at all; an insert cut to leave room for its
     * terminator, as its printf cuts it - where any of it fits.
     *
     * @param {string} text  the text as far as it was made
     * @param {{ start: number, kind: string }} piece  the piece that outgrew it
     * @param {number} total  the buffer's characters
     */
    const overflowed = (text, piece, total)=>{
        if (piece.kind === 'insert' && total - 1 > piece.start)
        {
            return utf16z(text.slice(0, total - 1));
        }
        return utf16(text.slice(0, piece.kind === 'character' ? total
            : Math.min(piece.start, total)));
    };

    /** @param {number} address */
    const guidText = address=>guest.guid(wholeAddress(address));

    return {
        RtlInitUnicodeStringEx: {
            sig: 'NTSTATUS RtlInitUnicodeStringEx(PUNICODE_STRING Destination, PCWSTR Source)',
            /** @param {number[]} args */
            handler: ([destination, source])=>{
                if (source === 0)
                {
                    writeDescriptor(wholeAddress(destination), { length: 0, maximumLength: 0,
                        buffer: 0 });
                    return STATUS.SUCCESS;
                }
                const text = guest.wstr(wholeAddress(source), MAX_WIDE_BYTES + 2 * 2);
                if (text.length * 2 > MAX_WIDE_BYTES)
                {
                    return STATUS.NAME_TOO_LONG;
                }
                writeDescriptor(wholeAddress(destination), { length: text.length * 2,
                    maximumLength: text.length * 2 + 2, buffer: wholeAddress(source) });
                return STATUS.SUCCESS;
            },
        },

        RtlCopyString: {
            sig: 'VOID RtlCopyString(PSTRING Destination, const STRING *Source)',
            /** @param {number[]} args */
            handler: ([destination, source])=>{
                if (source === 0)
                {
                    const to = readDescriptor(wholeAddress(destination));
                    writeDescriptor(wholeAddress(destination), { ...to, length: 0 });
                    return 0;
                }
                const { from, length } = span(source);
                copyInto(destination, from, length, 1, false);
                return 0;
            },
        },

        RtlCopyUnicodeString: {
            sig: 'VOID RtlCopyUnicodeString(PUNICODE_STRING Destination, PCUNICODE_STRING Source)',
            /** @param {number[]} args */
            handler: ([destination, source])=>{
                const { from, length } = source === 0 ? { from: 0, length: 0 } : span(source);
                copyInto(destination, from, length, 2, true);
                return 0;
            },
        },

        RtlAppendStringToString: {
            sig: 'NTSTATUS RtlAppendStringToString(PSTRING Destination, const STRING *Source)',
            /** @param {number[]} args */
            handler: ([destination, source])=>{
                const { from, length } = span(source);
                return append(destination, from, length, 1);
            },
        },

        RtlAppendAsciizToString: {
            sig: 'NTSTATUS RtlAppendAsciizToString(PSTRING Destination, PCSZ Source)',
            /** @param {number[]} args */
            handler: ([destination, source])=>{
                if (source === 0)
                {
                    return STATUS.SUCCESS;
                }
                return append(destination, wholeAddress(source),
                    guest.stringByteLength(wholeAddress(source), false, 0x10000), 1);
            },
        },

        RtlAppendUnicodeToString: {
            sig: 'NTSTATUS RtlAppendUnicodeToString(PUNICODE_STRING Destination, PCWSTR Source)',
            /** @param {number[]} args */
            handler: ([destination, source])=>{
                if (source === 0)
                {
                    return STATUS.SUCCESS;
                }
                return append(destination, wholeAddress(source),
                    guest.stringByteLength(wholeAddress(source), true, 0x20000), 2);
            },
        },

        RtlAppendUnicodeStringToString: {
            sig: 'NTSTATUS RtlAppendUnicodeStringToString(PUNICODE_STRING Destination, '
                + 'PCUNICODE_STRING Source)',
            /** @param {number[]} args */
            handler: ([destination, source])=>{
                const { from, length } = span(source);
                return append(destination, from, length & ~1, 2);
            },
        },

        /** ASCII letters only. */
        RtlUpperChar: {
            sig: 'CHAR RtlUpperChar(CHAR Character)',
            /** @param {number[]} args */
            handler: ([character])=>upperByte(character & 0xff),
        },

        /**
         * The ANSI character the pointer points at, as a WCHAR, and the
         * pointer moved past it: one byte, the ANSI page being single-byte.
         */
        RtlAnsiCharToUnicodeChar: {
            sig: 'WCHAR RtlAnsiCharToUnicodeChar(PUCHAR *SourceCharacter)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                const at = guest.ptr(wholeAddress(pointer));
                const unit = ansiUnit(guest.u8(at));
                guest.setPtr(wholeAddress(pointer), at + 1);
                return unit;
            },
        },

        RtlUpperString: {
            sig: 'VOID RtlUpperString(PSTRING Destination, const STRING *Source)',
            /** @param {number[]} args */
            handler: ([destination, source])=>{
                const { from, length } = span(source);
                copyInto(destination, from, length, 1, false);
                const { buffer, length: copied } = readDescriptor(wholeAddress(destination));
                for (let at = buffer; at < buffer + copied; at++)
                {
                    guest.set8(at, upperByte(guest.u8(at)));
                }
                return 0;
            },
        },

        RtlUpcaseUnicodeString: signed(
            'NTSTATUS RtlUpcaseUnicodeString(PUNICODE_STRING, '
                + 'PCUNICODE_STRING, BOOLEAN)',
            recase(upcaseUnit)),

        RtlDowncaseUnicodeString: signed(
            'NTSTATUS RtlDowncaseUnicodeString(PUNICODE_STRING, '
                + 'PCUNICODE_STRING, BOOLEAN)',
            recase(downcaseUnit)),

        RtlCompareString: {
            sig: 'LONG RtlCompareString(const STRING *, const STRING *, BOOLEAN CaseInSensitive)',
            /** @param {number[]} args */
            handler: ([first, second, insensitive])=>compareNarrow(first, second, insensitive),
        },

        RtlEqualString: {
            sig: 'BOOLEAN RtlEqualString(const STRING *, const STRING *, BOOLEAN CaseInSensitive)',
            /** @param {number[]} args */
            handler: ([first, second, insensitive])=>
                (compareNarrow(first, second, insensitive) === 0 ? 1 : 0),
        },

        RtlPrefixString: {
            sig: 'BOOLEAN RtlPrefixString(const STRING *Prefix, const STRING *String, BOOLEAN)',
            /** @param {number[]} args */
            handler: ([prefix, string, insensitive])=>
                (compareNarrow(prefix, string, insensitive, true) === 0 ? 1 : 0),
        },

        RtlCompareUnicodeString: {
            sig: 'LONG RtlCompareUnicodeString(PCUNICODE_STRING, PCUNICODE_STRING, '
                + 'BOOLEAN CaseInSensitive)',
            /** @param {number[]} args */
            handler: ([first, second, insensitive])=>compare(wideUnits(first), wideUnits(second),
                asked(insensitive) ? upcaseUnit : same),
        },

        /** The lengths are in characters. */
        RtlCompareUnicodeStrings: {
            sig: 'LONG RtlCompareUnicodeStrings(const WCHAR *, SIZE_T Length1, const WCHAR *, '
                + 'SIZE_T Length2, BOOLEAN CaseInSensitive)',
            /** @param {number[]} args */
            handler: ([first, firstLength, second, secondLength, insensitive])=>compare(
                unitsAt(wholeAddress(first), firstLength >>> 0),
                unitsAt(wholeAddress(second), secondLength >>> 0),
                asked(insensitive) ? upcaseUnit : same),
        },

        RtlEqualUnicodeString: {
            sig: 'BOOLEAN RtlEqualUnicodeString(PCUNICODE_STRING, PCUNICODE_STRING, BOOLEAN)',
            /** @param {number[]} args */
            handler: ([first, second, insensitive])=>(compare(wideUnits(first), wideUnits(second),
                asked(insensitive) ? upcaseUnit : same) === 0 ? 1 : 0),
        },

        RtlPrefixUnicodeString: {
            sig: 'BOOLEAN RtlPrefixUnicodeString(PCUNICODE_STRING Prefix, PCUNICODE_STRING, '
                + 'BOOLEAN)',
            /** @param {number[]} args */
            handler: ([prefix, string, insensitive])=>{
                const head = wideUnits(prefix);
                const whole = wideUnits(string);
                return head.length <= whole.length && compare(head, whole.slice(0, head.length),
                    asked(insensitive) ? upcaseUnit : same) === 0 ? 1 : 0;
            },
        },

        /**
         * Flags: 1 terminate the copy, 2 allocate a string even for an empty
         * one, which only goes with 1. An empty source with no 2 is an empty
         * string with no buffer.
         */
        RtlDuplicateUnicodeString: {
            sig: 'NTSTATUS RtlDuplicateUnicodeString(ULONG Flags, PCUNICODE_STRING Source, '
                + 'PUNICODE_STRING Destination)',
            /** @param {number[]} args */
            handler: ([flags, source, destination])=>{
                const terminate = (flags & 1) !== 0;
                const always = (flags & 2) !== 0;
                if ((flags >>> 0) > 3 || (always && !terminate) || source === 0
                    || destination === 0)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const from = readDescriptor(wholeAddress(source));
                if (from.length > from.maximumLength || (from.length & 1) !== 0
                    || (from.buffer === 0 && from.maximumLength !== 0))
                {
                    return STATUS.INVALID_PARAMETER;
                }
                if (from.length === 0 && !always)
                {
                    writeDescriptor(wholeAddress(destination), { length: 0, maximumLength: 0,
                        buffer: 0 });
                    return STATUS.SUCCESS;
                }
                const size = from.length + (terminate ? 2 : 0);
                const buffer = host.allocate(size);
                if (buffer === 0)
                {
                    return STATUS.NO_MEMORY;
                }
                if (from.length > 0)
                {
                    guest.copy(buffer, from.buffer, from.length);
                }
                if (terminate)
                {
                    guest.set16(buffer + from.length, 0);
                }
                writeDescriptor(wholeAddress(destination),
                    { length: from.length, maximumLength: size, buffer });
                return STATUS.SUCCESS;
            },
        },

        RtlEraseUnicodeString: {
            sig: 'VOID RtlEraseUnicodeString(PUNICODE_STRING String)',
            /** @param {number[]} args */
            handler: ([string])=>{
                const to = readDescriptor(wholeAddress(string));
                if (to.buffer !== 0 && to.maximumLength > 0)
                {
                    guest.fill(to.buffer, 0, to.maximumLength);
                }
                writeDescriptor(wholeAddress(string), { ...to, length: 0 });
                return 0;
            },
        },

        /**
         * The one algorithm Windows has, X65599 (0 is the default, the same):
         * each unit added to the hash times 65599, upper-cased first when
         * asked.
         */
        RtlHashUnicodeString: {
            sig: 'NTSTATUS RtlHashUnicodeString(PCUNICODE_STRING String, '
                + 'BOOLEAN CaseInSensitive, ULONG HashAlgorithm, PULONG HashValue)',
            /** @param {number[]} args */
            handler: ([string, insensitive, algorithm, out])=>{
                if (string === 0 || out === 0 || (algorithm >>> 0) > 1)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                let hash = 0;
                for (const unit of wideUnits(string))
                {
                    const folded = asked(insensitive) ? upcaseUnit(unit) : unit;
                    hash = x65599Step(hash, folded);
                }
                guest.set32(wholeAddress(out), hash);
                return STATUS.SUCCESS;
            },
        },

        /**
         * Flags: 1 from the end, 2 a character not in the set. The position is
         * in bytes: past the character found from the start, at it from the
         * end; zero, with STATUS_NOT_FOUND, when none is.
         */
        RtlFindCharInUnicodeString: {
            sig: 'NTSTATUS RtlFindCharInUnicodeString(ULONG Flags, PCUNICODE_STRING Search, '
                + 'PCUNICODE_STRING MatchSet, USHORT *Position)',
            /** @param {number[]} args */
            handler: ([flags, search, matchSet, position])=>{
                if ((flags >>> 0) > 3)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const units = wideUnits(search);
                const set = new Set(wideUnits(matchSet));
                const complement = (flags & 2) !== 0;
                /** @param {number} at */
                const hit = at=>set.has(units[at]) !== complement;
                let found = 0;
                let status = NOT_FOUND;
                if ((flags & 1) === 0)
                {
                    const at = units.findIndex((_, index)=>hit(index));
                    if (at >= 0)
                    {
                        found = (at + 1) * 2;
                        status = STATUS.SUCCESS;
                    }
                }
                else
                {
                    for (let at = units.length - 1; at >= 0; at--)
                    {
                        if (hit(at))
                        {
                            found = at * 2;
                            status = STATUS.SUCCESS;
                            break;
                        }
                    }
                }
                guest.set16(wholeAddress(position), found);
                return status;
            },
        },

        RtlCharToInteger: {
            sig: 'NTSTATUS RtlCharToInteger(PCSZ String, ULONG Base, PULONG Value)',
            /** @param {number[]} args */
            handler: ([string, base, out])=>{
                const value = parseInteger(guest.cstr(wholeAddress(string), 0x10000),
                    base >>> 0);
                if (value === null)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                if (out === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                guest.set32(wholeAddress(out), value);
                return STATUS.SUCCESS;
            },
        },

        RtlUnicodeStringToInteger: {
            sig: 'NTSTATUS RtlUnicodeStringToInteger(PCUNICODE_STRING String, ULONG Base, '
                + 'PULONG Value)',
            /** @param {number[]} args */
            handler: ([string, base, out])=>{
                const value = parseInteger(countedText(readDescriptor(wholeAddress(string)), true),
                    base >>> 0);
                if (value === null)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                if (out === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                guest.set32(wholeAddress(out), value);
                return STATUS.SUCCESS;
            },
        },

        /**
         * Upper-case digits, base 0 as ten. A number exactly as long as the
         * buffer is written without its terminator; a longer one is
         * STATUS_BUFFER_OVERFLOW.
         */
        RtlIntegerToChar: {
            sig: 'NTSTATUS RtlIntegerToChar(ULONG Value, ULONG Base, ULONG Length, PCHAR String)',
            /** @param {number[]} args */
            handler: ([value, base, length, out])=>{
                const radix = (base >>> 0) === 0 ? 10 : base >>> 0;
                if (![2, 8, 10, 16].includes(radix))
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const text = (value >>> 0).toString(radix).toUpperCase();
                const room = length | 0;
                if (text.length > room)
                {
                    return STATUS.BUFFER_OVERFLOW;
                }
                if (out === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                guest.setText(wholeAddress(out), text, false, Infinity, text.length < room);
                return STATUS.SUCCESS;
            },
        },

        /** Into the string's buffer with its terminator, which must fit too. */
        RtlIntegerToUnicodeString: {
            sig: 'NTSTATUS RtlIntegerToUnicodeString(ULONG Value, ULONG Base, '
                + 'PUNICODE_STRING String)',
            /** @param {number[]} args */
            handler: ([value, base, string])=>{
                const radix = (base >>> 0) === 0 ? 10 : base >>> 0;
                if (![2, 8, 10, 16].includes(radix))
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const text = (value >>> 0).toString(radix).toUpperCase();
                const to = readDescriptor(wholeAddress(string));
                if (text.length * 2 >= to.maximumLength)
                {
                    return STATUS.BUFFER_OVERFLOW;
                }
                guest.writeWide(to.buffer, text);
                writeDescriptor(wholeAddress(string), { ...to, length: text.length * 2 });
                return STATUS.SUCCESS;
            },
        },

        RtlGUIDFromString: {
            sig: 'NTSTATUS RtlGUIDFromString(PCUNICODE_STRING GuidString, GUID *Guid)',
            /** @param {number[]} args */
            handler: ([string, guid])=>{
                const text = countedText(readDescriptor(wholeAddress(string)), true);
                const match = GUID_TEXT.exec(text);
                if (!match)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const bytes = new Uint8Array(16);
                const view = new DataView(bytes.buffer);
                view.setUint32(0, parseInt(match[1], 16), true);
                view.setUint16(4, parseInt(match[2], 16), true);
                view.setUint16(6, parseInt(match[3], 16), true);
                const tail = match[4] + match[5];
                for (let at = 0; at < 8; at++)
                {
                    bytes[8 + at] = parseInt(tail.slice(at * 2, at * 2 + 2), 16);
                }
                guest.setBytes(wholeAddress(guid), bytes);
                return STATUS.SUCCESS;
            },
        },

        /**
         * `{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}`, upper case, in a buffer
         * allocated for it, for RtlFreeUnicodeString.
         */
        RtlStringFromGUID: {
            sig: 'NTSTATUS RtlStringFromGUID(REFGUID Guid, PUNICODE_STRING GuidString)',
            /** @param {number[]} args */
            handler: ([guid, string])=>{
                const text = guidText(guid);
                const buffer = host.allocate((text.length + 1) * 2);
                if (buffer === 0)
                {
                    return STATUS.NO_MEMORY;
                }
                guest.writeWide(buffer, text);
                writeDescriptor(wholeAddress(string),
                    { length: text.length * 2, maximumLength: (text.length + 1) * 2, buffer });
                return STATUS.SUCCESS;
            },
        },

        /**
         * With no destination, the bytes the whole would take. A half pair
         * alone is U+FFFD and STATUS_SOME_NOT_MAPPED; whole characters only
         * go where they fit, and the rest is STATUS_BUFFER_TOO_SMALL.
         */
        RtlUnicodeToUTF8N: {
            sig: 'NTSTATUS RtlUnicodeToUTF8N(PCHAR Destination, ULONG Maximum, PULONG Written, '
                + 'PCWCH Source, ULONG SourceBytes)',
            /** @param {number[]} args */
            handler: ([destination, maximum, written, source, length])=>{
                if (source === 0)
                {
                    return INVALID_PARAMETER_4;
                }
                if (written === 0)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                if (destination !== 0 && ((length & 1) !== 0))
                {
                    return INVALID_PARAMETER_5;
                }
                const count = Math.floor((length >>> 0) / 2);
                const units = count === 0 ? [] : unitsAt(wholeAddress(source), count);
                const { bytes, unmapped } = utf8FromUnits(units);
                return emit(destination, maximum, written, bytes, 1, unmapped);
            },
        },

        RtlUTF8ToUnicodeN: {
            sig: 'NTSTATUS RtlUTF8ToUnicodeN(PWSTR Destination, ULONG Maximum, PULONG Written, '
                + 'PCCH Source, ULONG SourceBytes)',
            /** @param {number[]} args */
            handler: ([destination, maximum, written, source, length])=>{
                if (source === 0)
                {
                    return INVALID_PARAMETER_4;
                }
                if (written === 0)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const count = length >>> 0;
                const { text, unmapped } = count === 0 ? { text: '', unmapped: false }
                    : textFromUtf8(guestInput(guest, wholeAddress(source), count));
                // A unit at a time: a pair is cut where the buffer ends.
                const kept = destination === 0 ? text.length
                    : Math.min(text.length, Math.floor((maximum >>> 0) / 2));
                if (destination !== 0 && kept)
                {
                    guest.setText(wholeAddress(destination), text, true, kept, false);
                }
                guest.set32(wholeAddress(written), kept * 2);
                return kept < text.length ? STATUS.BUFFER_TOO_SMALL
                    : unmapped ? SOME_NOT_MAPPED : STATUS.SUCCESS;
            },
        },

        /**
         * FormatMessageW's formatter over a wide message, into a buffer counted
         * in bytes: the text and its terminator, their bytes in ReturnLength;
         * STATUS_BUFFER_OVERFLOW, with ReturnLength left alone, when they do
         * not fit.
         */
        RtlFormatMessage: {
            sig: 'NTSTATUS RtlFormatMessage(PWSTR Message, ULONG MaxWidth, '
                + 'BOOLEAN IgnoreInserts, BOOLEAN ArgumentsAreAnsi, BOOLEAN ArgumentsAreAnArray, '
                + 'va_list *Arguments, PWSTR Buffer, ULONG BufferSize, PULONG ReturnLength)',
            /** @param {number[]} args */
            handler: ([message, width, ignoreInserts, ansi, isArray, list, buffer, size,
                returned])=>{
                const format = message === 0 ? '' : guest.wstr(wholeAddress(message),
                    0x20000);
                // A va_list is a pointer to the first argument, passed by
                // address; an array is passed as itself.
                const slots = list === 0 ? 0 : asked(isArray) ? wholeAddress(list)
                    : guest.ptr(wholeAddress(list));
                const total = Math.floor((size >>> 0) / 2);
                const room = total - 1;
                const { text, error, reads, piece } = formatMessageText(format, {
                    wide: !asked(ansi),
                    ignoreInserts: asked(ignoreInserts),
                    width: width >>> 0,
                    args: list === 0 ? null
                        : { array: asked(isArray),
                            read: slot=>guest.ptr(slots + slot * guest.pointerSize) },
                    readString: (address, wide)=>(address === 0 ? '(null)' : wide
                        ? guest.wstr(wholeAddress(address), 0x20000)
                        : guest.cstr(wholeAddress(address), 0x10000)),
                    room,
                });
                // A va_list is used up as far as it was read, as va_arg leaves it.
                if (list !== 0 && !asked(isArray) && reads > 0)
                {
                    guest.setPtr(wholeAddress(list), slots + reads * guest.pointerSize);
                }
                if (error === 87)
                {
                    // What was written before the fault stays, unterminated.
                    guest.setText(wholeAddress(buffer), text, true, total, false);
                    return STATUS.INVALID_PARAMETER;
                }
                if (error !== 0 || text.length > room)
                {
                    guest.setBytes(wholeAddress(buffer), overflowed(text, piece, total));
                    return STATUS.BUFFER_OVERFLOW;
                }
                guest.writeWide(wholeAddress(buffer), text);
                if (returned !== 0)
                {
                    guest.set32(wholeAddress(returned), (text.length + 1) * 2);
                }
                return STATUS.SUCCESS;
            },
        },

        RtlMultiByteToUnicodeN: signed(
            'NTSTATUS RtlMultiByteToUnicodeN(PWCH, ULONG, '
                + 'PULONG, const CHAR *, ULONG)',
            plain(ANSI_PAGE, true)),
        RtlOemToUnicodeN: signed(
            'NTSTATUS RtlOemToUnicodeN(PWCH, ULONG, PULONG, PCCH, ULONG)',
            plain(OEM_PAGE, true)),
        RtlUnicodeToMultiByteN: signed(
            'NTSTATUS RtlUnicodeToMultiByteN(PCHAR, ULONG, '
                + 'PULONG, PCWCH, ULONG)',
            plain(ANSI_PAGE, false)),
        RtlUnicodeToOemN: signed(
            'NTSTATUS RtlUnicodeToOemN(PCHAR, ULONG, PULONG, PCWCH, '
                + 'ULONG)',
            plain(OEM_PAGE, false)),
        RtlUpcaseUnicodeToMultiByteN: signed(
            'NTSTATUS RtlUpcaseUnicodeToMultiByteN(PCHAR, '
                + 'ULONG, PULONG, PCWCH, ULONG)',
            plain(ANSI_PAGE, false, true)),
        RtlUpcaseUnicodeToOemN: signed(
            'NTSTATUS RtlUpcaseUnicodeToOemN(PCHAR, ULONG, '
                + 'PULONG, PCWCH, ULONG)',
            plain(OEM_PAGE, false, true)),

        RtlMultiByteToUnicodeSize: {
            sig: 'NTSTATUS RtlMultiByteToUnicodeSize(PULONG Bytes, const CHAR *Source, '
                + 'ULONG Length)',
            /** @param {number[]} args */
            handler: ([out, , length])=>{
                guest.set32(wholeAddress(out), wholeAddress(length) * 2);
                return STATUS.SUCCESS;
            },
        },

        RtlUnicodeToMultiByteSize: {
            sig: 'NTSTATUS RtlUnicodeToMultiByteSize(PULONG Bytes, PCWCH Source, ULONG Length)',
            /** @param {number[]} args */
            handler: ([out, , length])=>{
                guest.set32(wholeAddress(out), wholeAddress(length) >>> 1);
                return STATUS.SUCCESS;
            },
        },

        /** Widened, with its terminator. */
        RtlAnsiStringToUnicodeSize: {
            sig: 'ULONG RtlAnsiStringToUnicodeSize(PCANSI_STRING)',
            /** @param {number[]} args */
            handler: ([string])=>(readDescriptor(wholeAddress(string)).length + 1) * 2,
        },

        RtlOemStringToUnicodeSize: {
            sig: 'ULONG RtlOemStringToUnicodeSize(PCOEM_STRING)',
            /** @param {number[]} args */
            handler: ([string])=>(readDescriptor(wholeAddress(string)).length + 1) * 2,
        },

        /** Narrowed, with its terminator. */
        RtlUnicodeStringToAnsiSize: {
            sig: 'ULONG RtlUnicodeStringToAnsiSize(PCUNICODE_STRING)',
            /** @param {number[]} args */
            handler: ([string])=>(readDescriptor(wholeAddress(string)).length >>> 1) + 1,
        },

        RtlUnicodeStringToOemSize: {
            sig: 'ULONG RtlUnicodeStringToOemSize(PCUNICODE_STRING)',
            /** @param {number[]} args */
            handler: ([string])=>(readDescriptor(wholeAddress(string)).length >>> 1) + 1,
        },
    };

    /**
     * Writes converted characters where they fit, whole, and says how many
     * bytes that was; with no destination, how many the whole would take.
     *
     * @param {number} destination @param {number} maximum @param {number} written
     * @param {number[][]} characters @param {number} unit @param {boolean} unmapped
     */
    function emit(destination, maximum, written, characters, unit, unmapped){
        const all = characters.reduce((total, character)=>total + character.length, 0);
        if (destination === 0)
        {
            guest.set32(wholeAddress(written), all);
            return unmapped ? SOME_NOT_MAPPED : STATUS.SUCCESS;
        }
        const room = Math.floor((maximum >>> 0) / unit) * unit;
        /** @type {number[]} */
        const out = [];
        for (const character of characters)
        {
            if (out.length + character.length > room)
            {
                break;
            }
            out.push(...character);
        }
        if (out.length > 0)
        {
            guest.setBytes(wholeAddress(destination), Uint8Array.from(out));
        }
        guest.set32(wholeAddress(written), out.length);
        if (out.length < all)
        {
            return STATUS.BUFFER_TOO_SMALL;
        }
        return unmapped ? SOME_NOT_MAPPED : STATUS.SUCCESS;
    }
}
