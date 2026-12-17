/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The searches and the sort that hand the comparator a context: `qsort_s`
 * and `_lfind_s`, with `_lfind` beside them.
 *
 * `qsort_s` sorts as msvcrt's own sort does, comparison for comparison: a
 * run of eight or fewer elements by moving its largest to its end, again
 * and again; a longer one split around the median of its first, middle and
 * last elements, the smaller side sorted first. A program cannot tell two
 * sorts apart by their result alone, but it can by the order its comparator
 * is called in and by where equal elements land, and Wine's test of it
 * checks both. Each comparison is a call into the program, made from here
 * and waited for; these are rare enough that the round trip is not worth
 * code in the guest.
 */

import { EINVAL } from './globals.js';
import { wholeAddress } from '../common/pointers.js';
import { signed } from '../../../system/signature.js';

/**
 * The key qsort sorted as msvcrt.dll's own sort orders is carried under in
 * the runtime's table: ntdll's qsort, whose equal elements land where
 * Windows' put them (Wine's ntdll:string checks that order).
 */
export const WINDOWS_SORT = Symbol('windows sort');

/** The longest run sorted by moving its largest element to the end. */
const SHORT_RUN = 8;

/**
 * @typedef {Object} SortHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(entry: number, args: number[], thread?: any) => Promise<number>} callGuest
 * @property {() => any} [currentThread]
 * @property {(code: number) => void} [errno]
 */

/**
 * @param {SortHost} host
 */
export function createSortFunctions(host){
    /**
     * @param {number} argBytes
     * @param {(args: number[]) => number | Promise<number>} handler
     */
    const cdecl = (argBytes, handler)=>({ convention: 'cdecl', argBytes, handler });

    const { guest } = host;

    /**
     * qsort_s's body.
     *
     * @param {number} base @param {number} num @param {number} width
     * @param {(left: number, right: number) => Promise<number>} compare
     */
    const sort = async(base, num, width, compare)=>{
        if (num < 2 || width === 0)
        {
            return;
        }
        /** @param {number} a @param {number} b */
        const swap = (a, b)=>{
            if (a === b)
            {
                return;
            }
            // Validate both records before moving even the first word.
            guest.assertRange?.(a, width, 'read');
            guest.assertRange?.(b, width, 'read');
            guest.assertRange?.(a, width, 'write');
            guest.assertRange?.(b, width, 'write');
            let at = 0;
            for (; at + 4 <= width; at += 4)
            {
                const saved = guest.u32(a + at);
                guest.set32(a + at, guest.u32(b + at));
                guest.set32(b + at, saved);
            }
            for (; at < width; at++)
            {
                const saved = guest.u8(a + at);
                guest.set8(a + at, guest.u8(b + at));
                guest.set8(b + at, saved);
            }
        };
        /** @type {[number, number][]} */
        const pending = [[base, base + (num - 1) * width]];
        while (pending.length > 0)
        {
            let [lo, hi] = /** @type {[number, number]} */ (pending.pop());
            for (;;)
            {
                const size = (hi - lo) / width + 1;
                if (size <= SHORT_RUN)
                {
                    // The largest of lo..hi to hi, then of lo..hi-1, and on.
                    for (let end = hi; end > lo; end -= width)
                    {
                        let max = lo;
                        for (let p = lo + width; p <= end; p += width)
                        {
                            if (await compare(p, max) > 0)
                            {
                                max = p;
                            }
                        }
                        swap(max, end);
                    }
                    break;
                }
                let mid = lo + Math.floor(size / 2) * width;
                if (await compare(lo, mid) > 0)
                {
                    swap(lo, mid);
                }
                if (await compare(lo, hi) > 0)
                {
                    swap(lo, hi);
                }
                if (await compare(mid, hi) > 0)
                {
                    swap(mid, hi);
                }
                let low = lo;
                let high = hi;
                for (;;)
                {
                    if (mid > low)
                    {
                        do {
                            low += width;
                        } while (low < mid && await compare(low, mid) <= 0);
                    }
                    if (mid <= low)
                    {
                        do {
                            low += width;
                        } while (low <= hi && await compare(low, mid) <= 0);
                    }
                    do {
                        high -= width;
                    } while (high > mid && await compare(high, mid) > 0);
                    if (high < low)
                    {
                        break;
                    }
                    swap(low, high);
                    if (mid === high)
                    {
                        mid = low;
                    }
                }
                // Past the elements equal to the partition's, which are in place.
                high += width;
                if (mid < high)
                {
                    do {
                        high -= width;
                    } while (high > mid && await compare(high, mid) === 0);
                }
                if (mid >= high)
                {
                    do {
                        high -= width;
                    } while (high > lo && await compare(high, mid) === 0);
                }
                // The smaller side now, the larger one kept for later.
                if (high - lo >= hi - low)
                {
                    if (lo < high)
                    {
                        pending.push([lo, high]);
                    }
                    if (low < hi)
                    {
                        lo = low;
                        continue;
                    }
                }
                else
                {
                    if (low < hi)
                    {
                        pending.push([low, hi]);
                    }
                    if (lo < high)
                    {
                        hi = high;
                        continue;
                    }
                }
                break;
            }
        }
    };

    /**
     * The comparator's answer, the signed int it returns.
     *
     * @param {number} compare @param {number[]} args @param {any} thread
     */
    const ask = async(compare, args, thread)=>(await host.callGuest(compare, args, thread)) | 0;

    /**
     * _lfind's and _lfind_s's body: the first element the comparator calls
     * equal to the key, or null.
     *
     * @param {number} key @param {number} base @param {number} count @param {number} width
     * @param {(element: number) => Promise<number>} compare
     */
    const find = async(key, base, count, width, compare)=>{
        for (let i = 0; i < count; i++)
        {
            const element = wholeAddress(base + i * width);
            if (await compare(element) === 0)
            {
                return element;
            }
        }
        return 0;
    };

    return {
        /**
         * void qsort(void *base, size_t num, size_t width,
         *            int (*compare)(const void *, const void *))
         *
         * As qsort_s sorts, the comparator handed two elements; nothing
         * sorted for no array, a width of zero or no comparator.
         */
        [WINDOWS_SORT]: cdecl(16, ([base, num, width, compare])=>{
            if (wholeAddress(base) === 0 || (width >>> 0) === 0 || wholeAddress(compare) === 0)
            {
                return 0;
            }
            const thread = host.currentThread?.();
            return sort(wholeAddress(base), num >>> 0, width >>> 0,
                (a, b)=>ask(compare, [a, b], thread)).then(()=>0);
        }),

        /**
         * No array for a count, a width of zero or no comparator is EINVAL,
         * nothing sorted.
         */
        qsort_s: signed(
            'void qsort_s(void *base, size_t num, size_t width, '
                + 'int (*compare)(void *context, const void *, const void *), void *context)',
            cdecl(20, ([base, num, width, compare, context])=>{
                if ((wholeAddress(base) === 0 && (num >>> 0) !== 0) || (width >>> 0) === 0
                || wholeAddress(compare) === 0)
                {
                    host.errno?.(EINVAL);
                    return 0;
                }
                const thread = host.currentThread?.();
                return sort(wholeAddress(base), num >>> 0, width >>> 0,
                    (a, b)=>ask(compare, [context, a, b], thread))
                    .then(()=>0);
            })),

        /**
         * A linear search, the key the comparator's first element: null with
         * EINVAL for no key, array, count, width or comparator.
         */
        _lfind_s: { sig: 'void *_lfind_s(const void *key, const void *base, unsigned int *num, '
                        + 'size_t width, int (*compare)(void *context, const void *, '
                        + 'const void *), void *context)',
        ...cdecl(24, ([key, base, num, width, compare, context])=>{
            if (wholeAddress(key) === 0 || wholeAddress(base) === 0 || wholeAddress(num) === 0
                || (width >>> 0) === 0 || wholeAddress(compare) === 0)
            {
                host.errno?.(EINVAL);
                return 0;
            }
            const thread = host.currentThread?.();
            return find(key, wholeAddress(base), guest.u32(num), width >>> 0,
                element=>ask(compare, [context, wholeAddress(key), element], thread));
        }) },

        _lfind: { sig: 'void *_lfind(const void *key, const void *base, unsigned int *num, '
                      + 'unsigned int width, int (*compare)(const void *, const void *))',
        ...cdecl(20, ([key, base, num, width, compare])=>{
            if (wholeAddress(num) === 0 || wholeAddress(compare) === 0)
            {
                host.errno?.(EINVAL);
                return 0;
            }
            const thread = host.currentThread?.();
            return find(key, wholeAddress(base), guest.u32(num), width >>> 0,
                element=>ask(compare, [wholeAddress(key), element], thread));
        }) },

        /** _lfind, and a key not found appended to the array, the count raised. */
        _lsearch: { sig: 'void *_lsearch(const void *key, void *base, unsigned int *num, '
                        + 'unsigned int width, int (*compare)(const void *, const void *))',
        ...cdecl(20, ([key, base, num, width, compare])=>{
            if (wholeAddress(num) === 0 || wholeAddress(compare) === 0)
            {
                host.errno?.(EINVAL);
                return 0;
            }
            const thread = host.currentThread?.();
            const count = guest.u32(num);
            return find(key, wholeAddress(base), count, width >>> 0,
                element=>ask(compare, [wholeAddress(key), element], thread)).then(found=>{
                if (found !== 0)
                {
                    return found;
                }
                const end = wholeAddress(base + count * width);
                guest.copy(end, key, width >>> 0);
                guest.set32(num, count + 1);
                return end;
            });
        }) },
    };
}
