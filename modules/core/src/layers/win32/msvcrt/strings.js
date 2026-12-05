/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The rest of the C string and memory surface.
 *
 * A program calls these far more often than it calls anything in Win32, and
 * mostly in code its compiler generated, so the cost of a wrong answer is paid
 * everywhere at once rather than at one call site somebody can find.
 *
 * Two rules run through the file. A function that returns a pointer returns a
 * *guest* pointer into the caller's own buffer, computed from the address it
 * was given -- never a fresh one, because callers do arithmetic on what they
 * get back. And a function whose result outlives the call keeps its storage
 * position between calls, because that is what the C library promises.
 */

import { EINVAL } from './globals.js';
import { guestEntry } from './guest-code.js';
import * as inGuest from './inguest.js';
import { COMPILED } from './inguest.x86.js';
import { pointerWidth, wholeAddress } from '../common/pointers.js';
import { signed } from '../../../system/signature.js';

/**
 * @typedef {Object} StringHost
 * @property {import('../common/guest.js').Guest} guest  What the handlers read and
 *     write, at the process's pointer width, and the routines that run in the
 *     guest read and write when they answer as handlers (`guestEntry`).
 * @property {(bytes: number) => number} allocate  Guest memory that outlives a call.
 * @property {(code: number) => void} [errno]  Where a refused parameter says why.
 */

/** A string is scanned no further than this, since nothing in C bounds one. */
const MAX_STRING = 1 << 20;

/** What a length answers for a parameter msvcrt refuses. */
const INT_MAX = 0x7fffffff;

/** What a locale comparison answers for one: `_NLSCMPERROR`. */
const NLS_COMPARE_ERROR = 0x7fffffff;

/**
 * The bits `_isctype`/`_pctype` classify a character with, at the values
 * msvcrt's own `<ctype.h>` gives them: a mask a guest builds and passes is
 * built from these, not from our own choice of numbering.
 */
const CT_UPPER = 0x0001;
const CT_LOWER = 0x0002;
const CT_DIGIT = 0x0004;
const CT_SPACE = 0x0008;
const CT_PUNCT = 0x0010;
const CT_CONTROL = 0x0020;
const CT_BLANK = 0x0040;
const CT_HEX = 0x0080;
/**
 * Set on an alpha character alongside `_UPPER`/`_LOWER`, never alone: a
 * caller asking `_isctype(c, _ALPHA)` passes `0x0100|_UPPER|_LOWER` and
 * matches on the overlap, the same as every other mask here.
 */
const CT_ALPHA_MARK = 0x0100;
/** `_LEADBYTE`: a multibyte character's first byte in the locale's code page. */
const CT_LEADBYTE = 0x8000;


/**
 * @param {StringHost} host
 */
export function createStringFunctions(host){
    const { guest } = host;

    /**
     * strtok's saved position.
     *
     * A single stream for the whole runtime, which is what the C library
     * promises and what makes strtok unusable from two threads at once. Keeping
     * one here reproduces that rather than improving on it: a program that
     * depends on the single stream would otherwise get answers no real runtime
     * would give.
     */
    let tokenAt = 0;

    /**
     * A string's bytes before its terminator, read where they lie a byte at a
     * time: the answer sits at the terminator, and no text is made to find it.
     *
     * @param {number} at
     */
    const lengthOf = at=>{
        let length = 0;
        while (length < MAX_STRING && guest.u8(at + length) !== 0)
        {
            length++;
        }
        return length;
    };

    /**
     * @param {(text: string) => string} transform
     * @returns {{ convention: string, argBytes?: number, sig?: string, handler: Function }}
     */
    const inPlace = transform=>({
        convention: 'cdecl',
        argBytes: 4,
        /** @param {number[]} args */
        handler: ([string])=>{
            // In the ANSI page the string was read in.
            guest.writeAnsi(string, transform(guest.cstr(string, MAX_STRING)));
            return string;
        },
    });

    /** @type {Record<string, any>} */
    const table = {
        /** In the guest */
        strrchr: {
            sig: 'char * strrchr(const char *str, int ch)',
            ...guestEntry(inGuest.strrchr, COMPILED.strrchr, host),
        },

        /** In the guest */
        strpbrk: {
            sig: 'char * strpbrk(const char *str, const char *accept)',
            ...guestEntry(inGuest.strpbrk, COMPILED.strpbrk, host),
        },

        /** In the guest */
        strspn: {
            sig: 'size_t strspn(const char *str, const char *accept)',
            ...guestEntry(inGuest.strspn, COMPILED.strspn, host),
        },

        /** In the guest */
        strcspn: {
            sig: 'size_t strcspn(const char *str, const char *reject)',
            ...guestEntry(inGuest.strcspn, COMPILED.strcspn, host),
        },

        /** In the guest */
        strncat: {
            sig: 'char * strncat(char *dest, const char *src, size_t count)',
            ...guestEntry(inGuest.strncat, COMPILED.strncat, host),
        },

        /** In the guest */
        _strnicmp: signed(
            'int _strnicmp(const char *l, const char *r, size_t count)',
            guestEntry(inGuest._strnicmp, COMPILED._strnicmp, host)),

        /** In the guest */
        _strupr: {
            sig: 'char * _strupr(char *str)',
            ...guestEntry(inGuest._strupr, COMPILED._strupr, host),
        },

        /** In the guest */
        _strlwr: {
            sig: 'char * _strlwr(char *str)',
            ...guestEntry(inGuest._strlwr, COMPILED._strlwr, host),
        },

        _strrev: {
            sig: 'char * _strrev(char *str)',
            ...inPlace(text=>[...text].reverse().join('')),
        },

        /**
         * It edits the string it is given, writing a terminator over each
         * delimiter it stops at, and remembers where it left off. A caller
         * passes null on every call after the first to mean "carry on".
         */
        strtok: {
            sig: 'char *strtok(char *str, const char *delimiters)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([string, delimiters])=>{
                if (wholeAddress(string) !== 0)
                {
                    tokenAt = wholeAddress(string);
                }
                if (tokenAt === 0)
                {
                    return 0;
                }

                const separators = new Set(guest.cstr(delimiters, MAX_STRING));
                const rest = guest.cstr(tokenAt, MAX_STRING);
                let start = 0;
                while (start < rest.length && separators.has(rest[start]))
                {
                    start++;
                }
                if (start === rest.length)
                {
                    // Nothing left but delimiters. The saved position is cleared
                    // so a further call answers null rather than rescanning.
                    tokenAt = 0;
                    return 0;
                }

                let end = start;
                while (end < rest.length && !separators.has(rest[end]))
                {
                    end++;
                }

                const token = tokenAt + start;
                if (end < rest.length)
                {
                    guest.set8(tokenAt + end, 0);
                    tokenAt = tokenAt + end + 1;
                }
                else
                {
                    tokenAt = 0;
                }
                return token;
            },
        },

        /**
         * The caller frees this, so it comes from the same allocator everything
         * else does rather than from storage this file keeps. A null string
         * duplicates to null, errno untouched, as msvcrt checks for it.
         */
        _strdup: {
            sig: 'char *_strdup(const char *str)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([string])=>{
                if (wholeAddress(string) === 0)
                {
                    return 0;
                }
                const text = guest.cstr(string, MAX_STRING);
                const address = host.allocate(text.length + 1);
                if (address === 0)
                {
                    return 0;
                }
                guest.writeAnsi(address, text);
                return address;
            },
        },

        /**
         * Each pair of bytes swapped, `count` bytes, an odd last byte left
         * where it is -- in the destination as it was, not copied. The
         * source is read whole first, so a swap in place is one.
         */
        _swab: {
            sig: 'void _swab(char *source, char *destination, int count)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([source, destination, count])=>{
                const length = (count | 0) & ~1;
                if (length <= 0)
                {
                    return 0;
                }
                // Each chunk read in place before it is written: swapping in place works too.
                guest.setMade(destination, length, (chunk, offset)=>{
                    const from = guest.view(source + offset, chunk.length);
                    for (let at = 0; at < chunk.length; at += 2)
                    {
                        chunk[at] = from[at + 1];
                        chunk[at + 1] = from[at];
                    }
                });
                return 0;
            },
        },

        /**
         * Under the C locale the collation is the bytes' order, so this is
         * strcmp: the bytes compared as unsigned chars, answered -1, 0 or 1 as
         * msvcrt's strcmp answers. No string is _NLSCMPERROR and EINVAL.
         */
        strcoll: {
            sig: 'int strcoll(const char *left, const char *right)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([left, right])=>{
                if (wholeAddress(left) === 0 || wholeAddress(right) === 0)
                {
                    host.errno?.(EINVAL);
                    return NLS_COMPARE_ERROR;
                }
                const a = wholeAddress(left);
                const b = wholeAddress(right);
                for (let at = 0; at < MAX_STRING; at++)
                {
                    const x = guest.u8(a + at);
                    const y = guest.u8(b + at);
                    if (x !== y)
                    {
                        return x < y ? -1 >>> 0 : 1;
                    }
                    if (x === 0)
                    {
                        return 0;
                    }
                }
                return 0;
            },
        },

        /**
         * Under the C locale a string is its own collation key: as much of
         * the source and its terminator as `count` holds, and the source's
         * length whatever fits. No source, or no destination for a count, is
         * INT_MAX and EINVAL.
         */
        strxfrm: {
            sig: 'size_t strxfrm(char *destination, const char *source, size_t count)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, source, count])=>{
                const room = count >>> 0;
                if (wholeAddress(source) === 0 || (wholeAddress(destination) === 0 && room !== 0))
                {
                    host.errno?.(EINVAL);
                    return INT_MAX;
                }
                const length = lengthOf(wholeAddress(source));
                if (room !== 0)
                {
                    guest.copy(destination, source, Math.min(room, length + 1));
                }
                return length;
            },
        },

        /**
         * memcmp with the ASCII letters folded to lower case, the answer the
         * difference of the first two bytes that differ -- in the guest; no
         * buffer for a count is this handler's, _NLSCMPERROR and EINVAL.
         */
        _memicmp: signed(
            'int _memicmp(const void *left, const void *right, size_t count)',
            guestEntry(inGuest._memicmp, COMPILED._memicmp, host, {
                argBytes: 12,
                /** @param {number[]} args */
                handler: ([left, right, count])=>{
                    const length = count >>> 0;
                    if (length === 0)
                    {
                        return 0;
                    }
                    if (wholeAddress(left) === 0 || wholeAddress(right) === 0)
                    {
                        host.errno?.(EINVAL);
                        return NLS_COMPARE_ERROR;
                    }
                    const a = guest.view(left, length);
                    const b = guest.view(right, length);
                    for (let at = 0; at < length; at++)
                    {
                        const difference = inGuest.LOWER[a[at]] - inGuest.LOWER[b[at]];
                        if (difference !== 0)
                        {
                            return difference;
                        }
                    }
                    return 0;
                },
            })),

        /** In the guest */
        memchr: {
            sig: 'void * memchr(const void *buffer, int value, size_t count)',
            ...guestEntry(inGuest.memchr, COMPILED.memchr, host),
        },

        // The classifiers, under the C locale, in the guest (`inguest.js`):
        // 1 for a byte of the class, 0 for anything else, EOF included.
        ...Object.fromEntries(['isalpha', 'isdigit', 'isalnum', 'isspace', 'isupper', 'islower',
            'ispunct', 'isxdigit', 'isprint', 'isgraph', 'iscntrl'].map(name=>[name, guestEntry(
            /** @type {Function} */ (inGuest[/** @type {'isalpha'} */ (name)]),
            COMPILED[/** @type {'isalpha'} */ (name)], host)])),

        /**
         * The case moved by the distance from 'A' to 'a' whatever `c` is:
         * unlike tolower they do not ask whether it is a letter - the caller
         * is meant to know - so `_tolower(0)` is 0x20.
         */
        _tolower: { sig: 'int _tolower/_toupper(int c)',
            convention: 'cdecl', handler: (/** @type {number[]} */ [code])=>((code | 0) + 0x20) | 0 },
        _toupper: { sig: 'int _tolower/_toupper(int c)',
            convention: 'cdecl', handler: (/** @type {number[]} */ [code])=>((code | 0) - 0x20) | 0 },
    };

    // The table `_pctype` points at and `_isctype` reads: one mask per byte,
    // built from the same classifiers above so the two families cannot
    // disagree about a character. `_BLANK` answers for space and tab alone --
    // narrower than `isspace`, and no classifier above already answers it.
    // Slot 0 answers for EOF, exactly as `_pctype[-1]` does on real msvcrt: a
    // loop that classifies whatever `getc` handed it, EOF included, reads
    // nothing there rather than one byte before an allocation that has none.
    /** @type {Uint16Array} */
    const ctypeTable = new Uint16Array(257);
    for (let code = 0; code < 256; code++)
    {
        let mask = 0;
        if (table.isupper.handler([code]) !== 0)
            mask |= CT_UPPER;
        if (table.islower.handler([code]) !== 0)
            mask |= CT_LOWER;
        if (table.isdigit.handler([code]) !== 0)
            mask |= CT_DIGIT;
        if (table.isspace.handler([code]) !== 0)
            mask |= CT_SPACE;
        if (table.ispunct.handler([code]) !== 0)
            mask |= CT_PUNCT;
        if (table.iscntrl.handler([code]) !== 0)
            mask |= CT_CONTROL;
        if (table.isxdigit.handler([code]) !== 0)
            mask |= CT_HEX;
        if (code === 0x20 || code === 0x09)
            mask |= CT_BLANK;
        if ((mask & (CT_UPPER | CT_LOWER)) !== 0)
            mask |= CT_ALPHA_MARK;
        ctypeTable[code + 1] = mask;
    }

    /**
     * int _isctype(int c, int type)
     *
     * Nonzero when `c` (an unsigned char, or EOF) has any of the classes
     * `type` names; outside that range it has none, the same as every other
     * classifier here.
     */
    table._isctype = {
        convention: 'cdecl',
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([code, type])=>{
            const value = code | 0;
            if (value < -1 || value > 0xff)
            {
                return 0;
            }
            return (ctypeTable[value + 1] & type) !== 0 ? 1 : 0;
        },
    };

    /**
     * int isleadbyte(int c)
     *
     * `_isctype(c, _LEADBYTE)`: the table is the "C" locale's, which has no
     * lead bytes, so never.
     */
    table.isleadbyte = {
        convention: 'cdecl',
        argBytes: 4,
        /** @param {number[]} args */
        handler: ([code])=>table._isctype.handler([code, CT_LEADBYTE]),
    };

    /**
     * const unsigned short *_pctype
     *
     * A variable, not a function: the runtime's classification table, indexed
     * by an unsigned char (and by EOF, at index -1). Published once, in guest
     * memory the process heap owns, since nothing here has a static data
     * segment of its own to hold it; the exported address is the table's
     * second element, so `_pctype[-1]` reads the EOF slot before it.
     */
    /**
     * const unsigned short _ctype[257]
     *
     * The same table as a variable of its own: msvcrt exports the array
     * itself, EOF's slot first, and `_pctype` points one element into it.
     * Placed in the runtime's own data, where a program that imported it by
     * address reads it.
     */
    table._ctype = {
        data: ()=>new Uint8Array(ctypeTable.buffer.slice(ctypeTable.byteOffset,
            ctypeTable.byteOffset + ctypeTable.byteLength)),
    };

    /** Where the published table's second element is, 0 until it is published. */
    let published = 0;
    const publishedTable = ()=>{
        if (published === 0)
        {
            const address = host.allocate(ctypeTable.byteLength);
            if (address !== 0)
            {
                guest.setBytes(address, new Uint8Array(ctypeTable.buffer, ctypeTable.byteOffset,
                    ctypeTable.byteLength));
                published = address + 2;
            }
        }
        return published;
    };
    table._pctype = {
        // A pointer of the process's width, whole: a table placed past 4 GiB
        // is pointed at there.
        data: ()=>pointerWidth(guest.pointerSize).bytes(publishedTable()),
    };

    /** const unsigned short *__pctype_func(void): `_pctype`'s value, through a call. */
    table.__pctype_func = { convention: 'cdecl', returns: 'pointer', argBytes: 0,
        handler: publishedTable };

    return table;
}
