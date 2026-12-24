/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';
import { signed } from '../../../system/signature.js';

/**
 * Interlocked singly linked lists: a LIFO of entries the program owns, each
 * an SLIST_ENTRY whose first pointer is the next one's address, under an
 * SLIST_HEADER of three fields - the first entry, the depth as a WORD and a
 * sequence that moves with every change: eight bytes, on x86-64 sixteen.
 *
 * On Windows each operation is one `lock cmpxchg8b` on the header. Here each
 * is one host call, and the header moves by one compare-and-swap of its
 * eight bytes (`compareExchangeU64`): a thread on another executor -- one of
 * these on the same list, or a program's own compare-exchange -- changing it
 * meanwhile makes the call look again. The header is kept as Windows keeps
 * it, so a program that reads it or pushes with its own compare-exchange
 * finds the same words.
 */

/**
 * @typedef {Object} SListHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(address: number, expected: bigint, value: bigint) => bigint} [compareExchangeU64]
 *           A quadword swapped only if it holds `expected`, indivisible against
 *           the guest's threads on the process's other executors; answers what it held.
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

    /** Whether the header is x86-64's, of two quadwords. */
    const wide = guest.pointerSize === 8;

    /**
     * The header's fields, as `at` has them: at 32 bits out of its quadword read once, and at 64
     * the depth's word, 48 bits of sequence, and the first entry's address a quadword on.
     *
     * @param {number} at @param {bigint} quad  its first quadword
     */
    const fieldsOf = (at, quad)=>(wide
        ? { next: guest.ptr(at + 8), depth: Number(quad & 0xffffn), sequence: Number(quad >> 16n) }
        : { next: Number(quad & 0xffffffffn), depth: Number(quad >> 32n & 0xffffn),
            sequence: Number(quad >> 48n) });

    /** The first quadword of a header that holds this. @param {number} next */
    const quadOf = (next, /** @type {number} */ depth, /** @type {number} */ sequence)=>(wide
        ? BigInt(depth & 0xffff) | BigInt.asUintN(48, BigInt(sequence)) << 16n
        : BigInt(next >>> 0) | BigInt(depth & 0xffff) << 32n | BigInt(sequence & 0xffff) << 48n);

    /**
     * Writes that quadword in place, and the address beside it.
     *
     * @param {number} at @param {number} next @param {bigint} quad
     */
    const writeHeader = (at, next, quad)=>{
        guest.set32(at, Number(quad & 0xffffffffn));
        guest.set32(at + 4, Number(quad >> 32n));
        if (wide)
        {
            guest.setPtr(at + 8, next);
        }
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
            const was = guest.u64(header);
            const { header: next, answer } = step(fieldsOf(header, was));
            if (next === undefined)
            {
                return answer;
            }
            const [first, depth, sequence] = next;
            const value = quadOf(first, depth, sequence);
            // A program changes a 64-bit header through these calls alone, one at a time here.
            if (wide || host.compareExchangeU64 === undefined)
            {
                writeHeader(header, first, value);
                return answer;
            }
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
        return { header: [first, now.depth + count, now.sequence + 1], answer: now.next };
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
     * them. x86-64 has one convention, and there it is a trap as any other:
     *
     *     pop eax; push edx; push ecx; push eax; jmp <slist-push-list>
     */
    const pushListFast = wide ? {
        argBytes: 16,
        /** @param {number[]} args */
        handler: ([header, first, last, count])=>
            pushList(wholeAddress(header), wholeAddress(first), wholeAddress(last), count >>> 0),
    } : {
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

    return {
        InitializeSListHead: {
            sig: 'VOID InitializeSListHead(PSLIST_HEADER ListHead)',
            /** @param {number[]} args */
            handler: ([header])=>{
                guest.fill(wholeAddress(header), 0, wide ? 16 : 8);
                return 0;
            },
        },

        QueryDepthSList: {
            sig: 'USHORT QueryDepthSList(PSLIST_HEADER ListHead)',
            /** @param {number[]} args */
            handler: ([header])=>fieldsOf(wholeAddress(header),
                guest.u64(wholeAddress(header))).depth,
        },

        InterlockedPushEntrySList: {
            sig: 'PSLIST_ENTRY InterlockedPushEntrySList(PSLIST_HEADER, PSLIST_ENTRY)',
            /** @param {number[]} args */
            handler: ([header, entry])=>pushList(wholeAddress(header), wholeAddress(entry),
                wholeAddress(entry), 1),
            natives: {
                RtlInterlockedPushListSList: signed(
                    'PSLIST_ENTRY RtlInterlockedPushListSList(PSLIST_HEADER, '
                        + 'PSLIST_ENTRY List, PSLIST_ENTRY ListEnd, ULONG Count)',
                    pushListFast),
                /** The same push, as an ordinary stdcall. */
                RtlInterlockedPushListSListEx: {
                    sig: 'PSLIST_ENTRY RtlInterlockedPushListSListEx(PSLIST_HEADER, '
                        + 'PSLIST_ENTRY List, PSLIST_ENTRY ListEnd, ULONG Count)',
                    /** @param {number[]} args */
                    handler: ([header, first, last, count])=>
                        pushList(wholeAddress(header), wholeAddress(first), wholeAddress(last),
                            count >>> 0),
                },
            },
        },

        InterlockedPopEntrySList: {
            sig: 'PSLIST_ENTRY InterlockedPopEntrySList(PSLIST_HEADER)',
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
            /** @param {number[]} args */
            handler: ([header])=>change(wholeAddress(header),
                now=>(now.next === 0 ? { answer: 0 } : {
                    header: [0, 0, now.sequence + 1], answer: now.next })),
        },
    };
}
