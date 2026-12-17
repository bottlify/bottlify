/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { verifyGuestRange } from '../../../system/port.js';
import { pointerArg } from '../common/pointers.js';
import { signed } from '../../../system/signature.js';

/**
 * The RTL_BITMAP routines: a bitmap is { ULONG SizeOfBitMap; PULONG Buffer; },
 * Buffer pointer-wide and aligned to it (at 8 in a 64-bit process, after four
 * bytes of padding nobody writes), bit n the (n % 8)th of byte n / 8 of the
 * buffer. A program's allocator of slots (WPF's renderer keeps its handles in
 * one) sets, clears and finds runs through these.
 *
 * The contract is Wine's rtlbitmap test (what Windows answers): setting or
 * clearing all bits takes the size up to whole ULONGs and no further; a
 * search for bits starts at the hint and goes round to the start; the runs a
 * search reports are the first ones, or with `LocateLongestRuns` the longest
 * ones; bits past the size are not looked at.
 */

/** RtlFind*Bits' answer when nothing is found. */
const NOT_FOUND = 0xffffffff;

/**
 * @param {{ guest: import('../common/guest.js').Guest }} host
 */
export function createBitmapFunctions({ guest }){
    /** @param {number} header */
    const bufferOf = header=>guest.ptr(header + guest.pointerSize);

    /**
     * A bitmap's bits as bytes, and how to write the ones changed back.
     *
     * @param {number} header
     */
    const open = header=>{
        const size = guest.u32(header);
        const buffer = bufferOf(header);
        const length = Math.ceil(size / 8);
        const bytes = guest.contiguous(buffer, length);
        if (!bytes)
        {
            verifyGuestRange(guest, buffer, length);
        }
        // Searches finish before changing the bitmap. On scattered frames
        // read each byte once, even when testing all eight bits.
        let previous = -1;
        let current = 0;
        return {
            size,
            /** @param {number} n */
            get(n){
                const index = n >>> 3;
                if (bytes)
                {
                    return (bytes[index] & (1 << (n & 7))) !== 0;
                }
                if (previous !== index)
                {
                    current = guest.u8(buffer + index);
                    previous = index;
                }
                return (current & (1 << (n & 7))) !== 0;
            },
            /** @param {number} start @param {number} count @param {boolean} on */
            fill: (start, count, on)=>{
                const end = start + count;
                /** @param {number} byte @param {number} mask */
                const change = (byte, mask)=>{
                    const was = guest.u8(buffer + byte);
                    guest.set8(buffer + byte, on ? was | mask : was & ~mask);
                };
                const first = start >> 3;
                const last = (end - 1) >> 3;
                if (first === last)
                {
                    change(first, (1 << (end - (first << 3))) - (1 << (start & 7)));
                    return;
                }
                // The partial bytes at either end, and the whole ones between filled at once.
                change(first, 0x100 - (1 << (start & 7)));
                change(last, (1 << (end - (last << 3))) - 1);
                guest.fill(buffer + first + 1, on ? 0xff : 0, last - first - 1);
            },
            buffer,
        };
    };

    /** @param {boolean} on */
    const all = on=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: args=>{
            const header = pointerArg(args, 0);
            // Whole ULONGs, as the buffer is laid out in them, filled where
            // they lie: a size the buffer does not have faults where it ends.
            const bytes = Math.ceil(guest.u32(header) / 32) * 4;
            guest.fill(bufferOf(header), on ? 0xff : 0, bytes);
            return 0;
        },
    });

    /** @param {boolean} on */
    const range = on=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: args=>{
            const [, start, count] = args;
            const header = pointerArg(args, 0);
            if ((count >>> 0) !== 0)
            {
                open(header).fill(start >>> 0, count >>> 0, on);
            }
            return 0;
        },
    });

    /** @param {boolean} on */
    const are = on=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: args=>{
            const [, start, count] = args;
            const header = pointerArg(args, 0);
            const map = open(header);
            const [from, n] = [start >>> 0, count >>> 0];
            if (from + n > map.size)
            {
                return 0;
            }
            for (let i = from; i < from + n; i++)
            {
                if (map.get(i) !== on)
                {
                    return 0;
                }
            }
            return 1;
        },
    });

    /** @param {boolean} on */
    const number = on=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: args=>{
            const header = pointerArg(args, 0);
            const map = open(header);
            let count = 0;
            for (let n = 0; n < map.size; n++)
            {
                count += map.get(n) === on ? 1 : 0;
            }
            return count;
        },
    });

    /**
     * The first run of `count` bits of a value from the hint on, round to the
     * start: its index, or NOT_FOUND.
     *
     * @param {ReturnType<typeof open>} map @param {number} count @param {number} hint
     * @param {boolean} on
     */
    const find = (map, count, hint, on)=>{
        if (count === 0)
        {
            return hint < map.size ? hint : 0;
        }
        const from = hint < map.size ? hint : 0;
        for (const [begin, end] of [[from, map.size], [0, from + count - 1]])
        {
            let run = 0;
            for (let n = begin; n < Math.min(end, map.size); n++)
            {
                run = map.get(n) === on ? run + 1 : 0;
                if (run === count)
                {
                    return n - count + 1;
                }
            }
        }
        return NOT_FOUND;
    };

    /** @param {boolean} on @param {boolean} flip  set (or clear) what was found */
    const finder = (on, flip)=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: args=>{
            const [, count, hint] = args;
            const header = pointerArg(args, 0);
            const map = open(header);
            const at = find(map, count >>> 0, hint >>> 0, on);
            if (flip && at !== NOT_FOUND && (count >>> 0) !== 0)
            {
                map.fill(at, count >>> 0, !on);
            }
            return at;
        },
    });

    /**
     * Every run of bits of a value, in order: [start, length].
     *
     * @param {ReturnType<typeof open>} map @param {boolean} on @param {number} [from]
     */
    const runsOf = (map, on, from = 0)=>{
        /** @type {[number, number][]} */
        const runs = [];
        let start = -1;
        for (let n = from; n <= map.size; n++)
        {
            const inRun = n < map.size && map.get(n) === on;
            if (inRun && start < 0)
            {
                start = n;
            }
            else if (!inRun && start >= 0)
            {
                runs.push([start, n - start]);
                start = -1;
            }
        }
        return runs;
    };

    /** @param {boolean} on */
    const findRuns = on=>({
        argBytes: 16,
        /** @param {number[]} args */
        handler: args=>{
            const [, , most, longest] = args;
            const out = pointerArg(args, 1);
            const header = pointerArg(args, 0);
            let runs = runsOf(open(header), on);
            if (longest & 0xff)
            {
                runs = [...runs].sort((a, b)=>b[1] - a[1]);
            }
            runs = runs.slice(0, most >>> 0);
            guest.set32s(out, runs.flat());
            return runs.length;
        },
    });

    /** @param {boolean} on */
    const nextRun = on=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: args=>{
            const from = args[1];
            const startOut = pointerArg(args, 2);
            const header = pointerArg(args, 0);
            const [run] = runsOf(open(header), on, from >>> 0);
            guest.set32(startOut, run ? run[0] : 0);
            return run ? run[1] : 0;
        },
    });

    /** @param {boolean} on */
    const longestRun = on=>({
        argBytes: 8,
        /** @param {number[]} args */
        handler: args=>{
            const startOut = pointerArg(args, 1);
            const header = pointerArg(args, 0);
            const runs = runsOf(open(header), on);
            const best = runs.reduce((a, b)=>(b[1] > a[1] ? b : a), [0, 0]);
            if (runs.length > 0)
            {
                guest.set32(startOut, best[0]);
            }
            return best[1];
        },
    });

    /** @param {boolean} most */
    const significant = most=>({
        argBytes: 8,
        quadwords: [0],
        /** @param {number[]} args */
        handler: ([low, high])=>{
            const value = BigInt(high >>> 0) << 32n | BigInt(low >>> 0);
            if (value === 0n)
            {
                return 0xff;
            }
            if (most)
            {
                return value.toString(2).length - 1;
            }
            let n = 0;
            while (((value >> BigInt(n)) & 1n) === 0n)
            {
                n++;
            }
            return n;
        },
    });

    return {
        RtlInitializeBitMap: {
            sig: 'VOID RtlInitializeBitMap(PRTL_BITMAP, PULONG Buffer, ULONG SizeOfBitMap)',
            /** @param {number[]} args */
            handler: args=>{
                guest.set32(pointerArg(args, 0), args[2]);
                guest.setPtr(pointerArg(args, 0) + guest.pointerSize, pointerArg(args, 1));
                return 0;
            },
        },
        RtlSetAllBits: all(true),
        RtlClearAllBits: all(false),
        RtlSetBits: signed(
            'VOID RtlSetBits(PRTL_BITMAP, ULONG StartingIndex, '
                + 'ULONG NumberToSet)',
            range(true)),
        RtlClearBits: range(false),
        RtlAreBitsSet: signed(
            'BOOLEAN RtlAreBitsSet(PRTL_BITMAP, ULONG StartingIndex, '
                + 'ULONG Length)',
            are(true)),
        RtlAreBitsClear: are(false),
        RtlCheckBit: {
            sig: 'BOOLEAN RtlCheckBit(PRTL_BITMAP, ULONG BitPosition)',
            /** @param {number[]} args */
            handler: args=>(open(pointerArg(args, 0)).get(args[1] >>> 0) ? 1 : 0),
        },
        RtlNumberOfSetBits: number(true),
        RtlNumberOfClearBits: number(false),
        RtlFindSetBits: signed(
            'ULONG RtlFindSetBits(PRTL_BITMAP, ULONG NumberToFind, '
                + 'ULONG HintIndex)',
            finder(true, false)),
        RtlFindClearBits: finder(false, false),
        RtlFindSetBitsAndClear: finder(true, true),
        RtlFindClearBitsAndSet: finder(false, true),
        RtlFindSetRuns: signed(
            'ULONG RtlFindSetRuns(PRTL_BITMAP, PRTL_BITMAP_RUN RunArray, '
                + 'ULONG SizeOfRunArray, BOOLEAN LocateLongestRuns)',
            findRuns(true)),
        RtlFindClearRuns: findRuns(false),
        RtlFindNextForwardRunSet: signed(
            'ULONG RtlFindNextForwardRunSet(PRTL_BITMAP, '
                + 'ULONG FromIndex, PULONG StartingRunIndex)',
            nextRun(true)),
        RtlFindNextForwardRunClear: nextRun(false),
        RtlFindLongestRunSet: signed(
            'ULONG RtlFindLongestRunSet(PRTL_BITMAP, '
                + 'PULONG StartingIndex)',
            longestRun(true)),
        RtlFindLongestRunClear: longestRun(false),
        /** CCHAR RtlFindMostSignificantBit(ULONGLONG), and the least: -1 for none. */
        RtlFindMostSignificantBit: signed(
            'CCHAR RtlFindMostSignificantBit(ULONGLONG)',
            significant(true)),
        RtlFindLeastSignificantBit: significant(false),
    };
}
