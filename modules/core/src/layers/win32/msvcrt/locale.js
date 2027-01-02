/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime's locale as its own C++ library reads it.
 *
 * The C++ library built against this runtime does not ask `setlocale` what
 * the locale is: it reads the runtime's variables in place -- the code page,
 * the collation page, the handle of each category -- and calls the
 * runtime's own wrappers of CompareString and LCMapString, taking the
 * runtime's locks around what it reads. So these are exports a program
 * never names and its libraries depend on.
 *
 * Only the C locale is carried (`setlocale` says so), and every answer here
 * is the C locale's: code page and handles zero, which is what tells the
 * library to compare and transform bytes as bytes, and a `localeconv` with a
 * point for the decimal and nothing else.
 */

import { compareGuestBytes, verifyGuestRange } from '../../../system/port.js';
import { LOWER, UPPER } from './inguest.js';
import { compareMapped, transformBytes } from './byte-ranges.js';
import { pointerWidth, wholeAddress } from '../common/pointers.js';

const MAX_STRING = 1 << 20;

/** CompareString's answers. */
const CSTR_LESS_THAN = 1;
const CSTR_EQUAL = 2;
const CSTR_GREATER_THAN = 3;

/** The flags these wrappers act on. */
const NORM_IGNORECASE = 0x00000001;
const LCMAP_LOWERCASE = 0x00000100;
const LCMAP_UPPERCASE = 0x00000200;
const LCMAP_SORTKEY = 0x00000400;

/** `struct lconv`: ten string pointers, then eight chars. */
const LCONV = Object.freeze({ STRINGS: 10, CHARS: 8 });

/** What a C locale's lconv says of a value it does not have. */
const CHAR_MAX = 127;

/** The categories `__lc_handle` holds a handle for: LC_ALL through LC_TIME. */
const CATEGORIES = 6;

/**
 * @typedef {Object} LocaleHost
 * @property {import('../common/guest.js').Guest} guest  The process's memory: in a
 *           64-bit one the lconv's strings are quadword pointers.
 * @property {(bytes: number) => number} allocate
 * @property {() => any} [currentThread]  Who holds a lock. Absent, one thread.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * `___lc_locale_name_func` of the runtimes of 2013 on: the names of the locale's categories,
 * LC_ALL to LC_TIME, all null pointers in the C locale, which is the only one here.
 *
 * @param {(count: number, size: number) => number} calloc @param {number} pointer
 */
export function localeNameList(calloc, pointer){
    let names = 0;
    return { // cold: as a runtime's table is made
        sig: 'wchar_t **___lc_locale_name_func(void)',
        convention: /** @type {const} */ ('cdecl'),
        noRoom: 0,
        handler: ()=>{
            names ||= wholeAddress(calloc(CATEGORIES, pointer));
            return names;
        }, // cold: as a runtime's table is made
    }; // cold: as a runtime's table is made
}

/**
 * @param {LocaleHost} host
 */
export function createLocaleFunctions(host){
    const { guest } = host;
    const width = pointerWidth(guest.pointerSize);
    // The pointers first, so the chars after them move with their width:
    // 48 bytes in a 32-bit process, 88 in a 64-bit one.
    const lconvSize = LCONV.STRINGS * width.size + LCONV.CHARS;
    /**
     * A string's bytes as these wrappers count them: a count of -1 is to the
     * terminator -- which a mapping writes too and a comparison does not
     * compare; any other count stops at a terminator inside it, as the
     * runtime trims before it calls the system.
     *
     * @param {number} pointer @param {number} count
     */
    const lengthOf = (pointer, count)=>{
        const limit = count | 0;
        if (limit > 0)
        {
            verifyGuestRange(guest, pointer, limit);
        }
        return limit === 0 ? 0
            : guest.stringByteLength(pointer, false, limit < 0 ? MAX_STRING : limit);
    };

    /** The lconv, built once: its strings are the runtime's to keep. */
    let conventions = 0;
    const localeConventions = ()=>{
        if (conventions !== 0)
        {
            return conventions;
        }
        const block = host.allocate(lconvSize + 3);
        if (block === 0)
        {
            return 0;
        }
        const point = block + lconvSize;
        const empty = point + 2;
        const bytes = new Uint8Array(lconvSize + 3);
        const view = new DataView(bytes.buffer);
        for (let at = 0; at < LCONV.STRINGS; at++)
        {
            width.set(view, at * width.size, at === 0 ? point : empty);
        }
        bytes.fill(CHAR_MAX, LCONV.STRINGS * width.size, lconvSize);
        bytes.set([0x2e, 0, 0], lconvSize);
        guest.setBytes(block, bytes);
        conventions = block;
        return block;
    };

    /**
     * The runtime's locks by number, and each stream's by its FILE's address
     * (`file 0x...`): recursive, as the critical sections behind them are,
     * and handed to the first waiter when released.
     *
     * @type {Map<number | string, { owner: any, depth: number,
     *                      waiters: { thread: any, resume: (value: number) => void }[] }>}
     */
    const locks = new Map();
    const ONE_THREAD = {};
    const caller = ()=>host.currentThread?.() ?? ONE_THREAD;

    /**
     * Takes a lock for the calling thread: again by its owner, it counts;
     * held by another, the caller waits for it.
     *
     * @param {number | string} key
     * @returns {number | Promise<number>}
     */
    const take = key=>{
        const thread = caller();
        const lock = locks.get(key);
        if (!lock || lock.owner === null)
        {
            locks.set(key, { owner: thread, depth: 1, waiters: lock?.waiters ?? [] });
            return 0;
        }
        if (lock.owner === thread)
        {
            lock.depth++;
            return 0;
        }
        return new Promise(resume=>lock.waiters.push({ thread, resume }));
    };

    /**
     * Released when its owner has unlocked it as often as it locked it,
     * straight to the first thread waiting. A release by a thread that does
     * not hold it changes nothing.
     *
     * @param {number | string} key
     */
    const release = key=>{
        const lock = locks.get(key);
        if (!lock || lock.owner !== caller() || --lock.depth > 0)
        {
            return 0;
        }
        const next = lock.waiters.shift();
        lock.owner = next ? next.thread : null;
        lock.depth = next ? 1 : 0;
        next?.resume(0);
        return 0;
    };
    /** @param {number} file */
    const fileLock = file=>`file 0x${wholeAddress(file).toString(16)}`;

    return {
        /**
         * The C locale's: "." for the decimal point, every other string
         * empty, every number CHAR_MAX -- the same structure each call.
         */
        localeconv: {
            sig: 'struct lconv *localeconv(void)',
            convention: 'cdecl',
            handler: ()=>localeConventions(),
        },

        /**
         * CompareString's answer -- 1 less, 2 equal, 3 greater -- in the C
         * locale's collation, which is the bytes' order; NORM_IGNORECASE
         * folds ASCII first. A shorter string that is the other's start is
         * the less.
         */
        __crtCompareStringA: {
            sig: 'int __crtCompareStringA(LCID locale, DWORD flags, LPCSTR left, int leftCount, '
                + 'LPCSTR right, int rightCount, int codePage)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([, flags, left, leftCount, right, rightCount])=>{
                const a = lengthOf(left, leftCount);
                const b = lengthOf(right, rightCount);
                const length = Math.min(a, b);
                const difference = length === 0 ? 0 : (flags & NORM_IGNORECASE) !== 0
                    ? compareMapped(guest, left, right, length, LOWER)
                    : compareGuestBytes(guest.foldBytes, left, right, length);
                const order = difference || a - b;
                return order === 0 ? CSTR_EQUAL : order < 0 ? CSTR_LESS_THAN : CSTR_GREATER_THAN;
            },
        },

        /**
         * LCMapString's answer: the bytes written, or with no room asked for
         * the bytes needed, and zero when the room given is short. Upper and
         * lower case are ASCII's; a sort key, under the C locale's collation,
         * is the bytes themselves and a terminator, so two keys compare as
         * their strings do. Any other mapping is reported and left a copy.
         */
        __crtLCMapStringA: {
            sig: 'int __crtLCMapStringA(LCID locale, DWORD flags, LPCSTR source, int sourceCount, '
                + 'LPSTR destination, int destinationCount, int codePage, BOOL error)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([, flags, source, sourceCount, destination, destinationCount])=>{
                const asked = flags >>> 0;
                const length = lengthOf(source, sourceCount);
                const key = (asked & LCMAP_SORTKEY) !== 0;
                const map = key ? null : (asked & LCMAP_LOWERCASE) !== 0 ? LOWER
                    : (asked & LCMAP_UPPERCASE) !== 0 ? UPPER : null;
                if (!map && !key && asked !== 0)
                {
                    host.divergence?.('__crtLCMapStringA',
                        `mapping 0x${asked.toString(16)} is not carried; the text is copied`);
                }
                const room = destinationCount | 0;
                const count = length + Number(key || (sourceCount | 0) < 0);
                if (room === 0)
                {
                    return count;
                }
                if (count > room)
                {
                    return 0;
                }
                if (count)
                {
                    verifyGuestRange(guest, destination, count, 'write');
                }
                if (map)
                {
                    transformBytes(guest, wholeAddress(destination), wholeAddress(source),
                        length, map);
                }
                else if (length)
                {
                    guest.copy(destination, source, length, true);
                }
                if (count > length)
                {
                    guest.set8(wholeAddress(destination) + length, 0);
                }
                return count;
            },
        },

        /**
         * UINT __lc_codepage, UINT __lc_collate_cp, LCID __lc_handle[6]
         *
         * The C locale's: zero for each, which the library reads as "no
         * locale -- bytes are bytes".
         */
        __lc_codepage: { data: ()=>new Uint8Array(4) },
        __lc_collate_cp: { data: ()=>new Uint8Array(4) },
        __lc_handle: { data: ()=>new Uint8Array(CATEGORIES * 4) },

        /**
         * int __setlc_active, int __unguarded_readlc_active
         *
         * How many threads are changing the locale and how many reading it
         * unguarded. Nothing here changes the locale, so both stay zero,
         * which tells a reader it need not take the locale lock.
         */
        __setlc_active: { data: ()=>new Uint8Array(4) },
        __unguarded_readlc_active: { data: ()=>new Uint8Array(4) },

        /**
         * One of the runtime's own locks, taken for the calling thread: again
         * by its owner, it counts; held by another, the caller waits for it.
         */
        _lock: {
            sig: 'void _lock(int lockNumber)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([number])=>take(number | 0),
        },

        /**
         * Released when its owner has unlocked it as often as it locked it,
         * straight to the first thread waiting. A release by a thread that
         * does not hold it changes nothing.
         */
        _unlock: {
            sig: 'void _unlock(int lockNumber)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([number])=>release(number | 0),
        },

        /**
         * The stream's own lock, which a program takes around several calls
         * on one stream so that another thread's do not come between them:
         * recursive, and waited for when another thread holds it, as `_lock`.
         */
        _lock_file: {
            sig: 'void _lock_file(FILE *stream)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([file])=>take(fileLock(file)),
        },
        _unlock_file: {
            sig: 'void _unlock_file(FILE *stream)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([file])=>release(fileLock(file)),
        },

        /**
         * The locale's code page, `__lc_codepage` read through a call: the C
         * locale's zero. MinGW's own multibyte conversions ask it, and convert
         * byte for byte when it answers zero.
         */
        ___lc_codepage_func: {
            sig: 'UINT ___lc_codepage_func(void)',
            convention: 'cdecl',
            handler: ()=>0,
        },

        /** `__lc_collate_cp`, the C locale's zero. */
        ___lc_collate_cp_func: {
            sig: 'UINT ___lc_collate_cp_func(void)',
            convention: 'cdecl',
            handler: ()=>0,
        },

        /**
         * The longest multibyte character, `__mb_cur_max` read through a call:
         * one, in the C locale.
         */
        ___mb_cur_max_func: {
            sig: 'int ___mb_cur_max_func(void)',
            convention: 'cdecl',
            handler: ()=>1,
        },

        /**
         * Called by a start-up to set up `localeconv`'s structure, which is
         * made here when it is first asked for: nothing to do, and zero.
         */
        __lconv_init: { sig: 'int __lconv_init(void)', convention: 'cdecl', handler: ()=>0 },
    };
}
