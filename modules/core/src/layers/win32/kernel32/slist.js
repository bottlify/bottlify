/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { SLIST_I386 } from './slist-i386.js';
import { SLIST_LONG } from './slist-long.js';
import { guestException } from '../common/raise.js';
import { STATUS } from '../ntdll/status.js';
import { wholeAddress } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';
import { signed } from '../../../system/signature.js';

/**
 * Interlocked singly linked lists: a LIFO of entries the program owns, each
 * starting with the next one's address, under an SLIST_HEADER whose sequence
 * moves with every change. The header is Windows' own and changes by one
 * compare-and-swap, so another executor's change, or a program's own, makes the
 * call look again. The calls are guest code (`slist-i386.js`, `slist-long.js`),
 * as no swap of the host's spans every address a header may have; these
 * handlers are the reference, for one thread.
 */

/** SLIST_HEADER on a 32-bit system. */
const HEADER = struct([['NEXT', 'u32'], ['DEPTH', 'u16'], ['SEQUENCE', 'u16']]).at(4);
/** SLIST_HEADER (x64): COUNTS the depth in 16 bits and the sequence in 48, NEXT over 4 spare. */
const HEADER_64 = struct([['COUNTS', 'u64'], ['NEXT', 'u64']]).at(8);

/**
 * @typedef {Object} SListHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {number} [pointerSize]  8 in a 64-bit process; absent, 4.
 */

/**
 * @param {SListHost} host
 */
export function createSListFunctions(host){
    const { guest } = host;
    const long = host.pointerSize === 8;

    /** A name's code at either width. @param {keyof typeof SLIST_LONG} name */
    const inGuest = name=>({ code: ()=>SLIST_I386[name], long: ()=>SLIST_LONG[name] });

    /** The header's fields, out of its quadword read once. @param {bigint} quad */
    const fieldsOf = quad=>({
        next: Number(quad >> BigInt(HEADER.NEXT * 8) & 0xffffffffn),
        depth: Number(quad >> BigInt(HEADER.DEPTH * 8) & 0xffffn),
        sequence: Number(quad >> BigInt(HEADER.SEQUENCE * 8) & 0xffffn),
    });

    /** @param {number} header */
    const readHeader = header=>{
        if (!long)
        {
            return fieldsOf(guest.u64(header));
        }
        const counts = guest.u64(header + HEADER_64.COUNTS);
        return { next: Number(guest.u64(header + HEADER_64.NEXT) & ~15n),
            depth: Number(counts & 0xffffn), sequence: Number(counts >> 16n) };
    };

    /**
     * @param {number} header @param {number} next @param {number} depth
     * @param {number} sequence
     */
    const writeHeader = (header, next, depth, sequence)=>{
        if (long)
        {
            guest.set64(header + HEADER_64.COUNTS, BigInt.asUintN(64,
                (BigInt(sequence) << 16n) + BigInt(depth)));
            guest.set64(header + HEADER_64.NEXT, BigInt(next));
            return;
        }
        const bytes = new Uint8Array(HEADER.SIZE);
        const view = new DataView(bytes.buffer);
        view.setUint32(HEADER.NEXT, next >>> 0, true);
        view.setUint16(HEADER.DEPTH, depth & 0xffff, true);
        view.setUint16(HEADER.SEQUENCE, sequence & 0xffff, true);
        guest.setBytes(header, bytes);
    };

    /**
     * The header moved from what it holds to what `step` makes of it.
     *
     * @template T
     * @param {number} header
     * @param {(now: { next: number, depth: number, sequence: number }) =>
     *     { header?: [number, number, number], answer: T }} step  no header: left as it is
     * @returns {T}
     */
    const change = (header, step)=>{
        const { header: next, answer } = step(readHeader(header));
        if (next !== undefined)
        {
            writeHeader(header, ...next);
        }
        return answer;
    };

    /**
     * Puts the chain `first`..`last` of `count` entries on the front of the
     * list, answering the entry that was first before.
     *
     * @param {number} header @param {number} first @param {number} last @param {number} count
     */
    const pushList = (header, first, last, count)=>change(header, now=>{
        guest.setPtr(last, now.next);
        return { header: [first, now.depth + (count & 0xffff), now.sequence + 1],
            answer: now.next };
    });

    const pushListPlain = {
        ...inGuest('RtlInterlockedPushListSListEx'),
        /** @param {number[]} args */
        handler: ([header, first, last, count])=>pushList(wholeAddress(header),
            wholeAddress(first), wholeAddress(last), count >>> 0),
    };

    return {
        InitializeSListHead: {
            sig: 'VOID InitializeSListHead(PSLIST_HEADER ListHead)',
            /** @param {number[]} args */
            handler: ([header])=>{
                if (long && (wholeAddress(header) & 15) !== 0)
                {
                    throw guestException(STATUS.DATATYPE_MISALIGNMENT);
                }
                guest.fill(wholeAddress(header), 0, long ? HEADER_64.SIZE : HEADER.SIZE);
                return 0;
            },
        },

        QueryDepthSList: {
            sig: 'USHORT QueryDepthSList(PSLIST_HEADER ListHead)',
            ...inGuest('QueryDepthSList'),
            /** @param {number[]} args */
            handler: ([header])=>readHeader(wholeAddress(header)).depth,
        },

        InterlockedPushEntrySList: {
            sig: 'PSLIST_ENTRY InterlockedPushEntrySList(PSLIST_HEADER, PSLIST_ENTRY)',
            ...inGuest('InterlockedPushEntrySList'),
            /** @param {number[]} args */
            handler: ([header, entry])=>pushList(wholeAddress(header), wholeAddress(entry),
                wholeAddress(entry), 1),
            natives: {
                // __fastcall at 32 bits, which its code answers for; x86-64 has the one convention.
                RtlInterlockedPushListSList: signed(
                    'PSLIST_ENTRY RtlInterlockedPushListSList(PSLIST_HEADER, '
                        + 'PSLIST_ENTRY List, PSLIST_ENTRY ListEnd, ULONG Count)',
                    { ...pushListPlain, code: ()=>SLIST_I386.RtlInterlockedPushListSList }),
                /** The same push, as an ordinary stdcall. */
                RtlInterlockedPushListSListEx: signed(
                    'PSLIST_ENTRY RtlInterlockedPushListSListEx(PSLIST_HEADER, '
                        + 'PSLIST_ENTRY List, PSLIST_ENTRY ListEnd, ULONG Count)',
                    pushListPlain),
            },
        },

        InterlockedPopEntrySList: {
            sig: 'PSLIST_ENTRY InterlockedPopEntrySList(PSLIST_HEADER)',
            ...inGuest('InterlockedPopEntrySList'),
            /** @param {number[]} args */
            handler: ([header])=>change(wholeAddress(header), now=>(now.next === 0
                ? { answer: 0 }
                : { header: [guest.ptr(now.next), now.depth - 1, now.sequence + 1],
                    answer: now.next })),
        },

        /**
         * The whole chain, taken off at once and handed back still linked. A
         * list already empty is left as it is, its depth with it -- the
         * answer kernel32's sync tests accept from Windows before 8.
         */
        InterlockedFlushSList: {
            sig: 'PSLIST_ENTRY InterlockedFlushSList(PSLIST_HEADER)',
            ...inGuest('InterlockedFlushSList'),
            /** @param {number[]} args */
            handler: ([header])=>change(wholeAddress(header),
                now=>(now.next === 0 ? { answer: 0 } : {
                    header: [0, 0, now.sequence + 1], answer: now.next })),
        },
    };
}
