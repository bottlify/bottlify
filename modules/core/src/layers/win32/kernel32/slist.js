/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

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
 * compare-and-swap (`compareExchangeU64`), so another executor's change, or a
 * program's own `lock cmpxchg8b`, makes the call look again. A 64-bit process's
 * calls are guest code (`slist-long.js`), and these handlers the reference.
 */

/** SLIST_HEADER on a 32-bit system. */
const HEADER = struct([['NEXT', 'u32'], ['DEPTH', 'u16'], ['SEQUENCE', 'u16']]).at(4);
/** SLIST_HEADER (x64): COUNTS the depth in 16 bits and the sequence in 48, NEXT over 4 spare. */
const HEADER_64 = struct([['COUNTS', 'u64'], ['NEXT', 'u64']]).at(8);

/**
 * @typedef {Object} SListHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(address: number, expected: bigint, value: bigint) => bigint} [compareExchangeU64]
 *           A quadword swapped only if it holds `expected`, indivisible against
 *           the guest's threads on the process's other executors; answers what it held.
 * @property {number} [pointerSize]  8 in a 64-bit process; absent, 4.
 * @property {(bytes: number) => number} allocate
 * @property {(bytes: number) => number} [allocateCode]
 *           Guest memory the processor executes, for the fastcall push.
 */

/**
 * What the export binding hands a guest-code entry: the means to register the
 * trap it jumps to, answering the trap's address.
 *
 * @typedef {{ register: (name: string,
 *     fn: { argBytes?: number, sig?: string, handler: Function }) => number }} TrapBuilder
 */

/** The fastcall push's code: four one-byte instructions and a `jmp rel32`. */
const FAST_PUSH_LENGTH = 9;

/**
 * @param {SListHost} host
 */
export function createSListFunctions(host){
    const { guest } = host;
    const long = host.pointerSize === 8;

    /** A name's x86-64, for a 64-bit process. @param {keyof typeof SLIST_LONG} name */
    const inGuest = name=>({ long: ()=>SLIST_LONG[name] });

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
     * The header moved from what it holds to what `step` makes of it, as one
     * `lock cmpxchg8b`: changed by another thread meanwhile, `step` looks again.
     *
     * @template T
     * @param {number} header
     * @param {(now: { next: number, depth: number, sequence: number }) =>
     *     { header?: [number, number, number], answer: T }} step  no header: left as it is
     * @returns {T}
     */
    const change = (header, step)=>{
        for (;;)
        {
            const was = long ? 0n : guest.u64(header);
            /** @type {{ header?: [number, number, number], answer: T }} */
            let made;
            try
            {
                made = step(long ? readHeader(header) : fieldsOf(was));
            }
            catch (e){
                // An entry taken off and its memory let go since the header was read.
                if (long || guest.u64(header) === was)
                {
                    throw e;
                }
                continue;
            }
            const { header: next, answer } = made;
            if (next === undefined)
            {
                return answer;
            }
            const [first, depth, sequence] = next;
            if (long || host.compareExchangeU64 === undefined)
            {
                writeHeader(header, first, depth, sequence);
                return answer;
            }
            const value = BigInt(first >>> 0) | BigInt(depth & 0xffff) << 32n
                | BigInt(sequence & 0xffff) << 48n;
            if (host.compareExchangeU64(header, was, value) === was)
            {
                return answer;
            }
        }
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

    /** Where the fastcall push's code was placed, once. */
    let fastPush = 0;

    /**
     * __fastcall, the header in ECX and the list in EDX: kernel32's sync tests
     * call it through a thunk that loads them so. The count is added to the
     * depth as given, whatever the chain holds. A trap cannot be bound
     * fastcall, so the export is four instructions that put the two
     * registers on the stack under the return address and go on to a stdcall
     * trap of all four arguments, which pops the two the caller pushed with
     * them:
     *
     *     pop eax; push edx; push ecx; push eax; jmp <slist-push-list>
     */
    const pushListFast = {
        argBytes: 16,
        /** @param {TrapBuilder} builder */
        guest: builder=>{
            if (fastPush === 0)
            {
                const trap = builder.register('<slist-push-list>', {
                    argBytes: 16,
                    /** @param {number[]} args */
                    handler: ([header, first, last, count])=>
                        pushList(wholeAddress(header), wholeAddress(first), wholeAddress(last),
                            count >>> 0),
                });
                fastPush = (host.allocateCode ?? host.allocate)(FAST_PUSH_LENGTH);
                const relative = (trap - (fastPush + FAST_PUSH_LENGTH)) | 0;
                guest.setBytes(fastPush, new Uint8Array([
                    0x58, 0x52, 0x51, 0x50, 0xe9,
                    relative & 0xff, relative >>> 8 & 0xff,
                    relative >>> 16 & 0xff, relative >>> 24 & 0xff,
                ]));
            }
            return fastPush;
        },
    };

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
                // x86-64 has the one convention: there it is the other's own code.
                RtlInterlockedPushListSList: signed(
                    'PSLIST_ENTRY RtlInterlockedPushListSList(PSLIST_HEADER, '
                        + 'PSLIST_ENTRY List, PSLIST_ENTRY ListEnd, ULONG Count)',
                    long ? pushListPlain : pushListFast),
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
