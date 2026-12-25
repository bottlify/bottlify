/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct } from '../../../system/layout.js';
import { wholeAddress } from '../common/pointers.js';

/**
 * The Rtl handle tables: fixed-size records a program allocates from one
 * reservation and names by index.
 *
 * Every record starts with an RTL_HANDLE, whose Next links the free ones; the caller marks a
 * record in use
 * by setting the low bit of that first word (RtlpMakeHandleAllocated), which
 * RtlIsValidIndexHandle and RtlFreeHandle read. The records are carved from the
 * reservation in order, the first unused field counting how many have been
 * given out, and a freed one goes on the free list to be given out first.
 */

/** RTL_HANDLE_TABLE. */
const handleTable = struct([['MAX_HANDLE_COUNT', 'u32'], ['HANDLE_SIZE', 'u32'],
    ['HANDED_OUT', 'u32'], [null, 'u32'], ['NEXT_FREE', 'ptr'], ['FIRST_HANDLE', 'ptr'],
    ['RESERVED_MEMORY', 'ptr'], ['MAX_HANDLE', 'ptr']]);

/** The record's first word's low bit: in use. */
const ALLOCATED = 1;

const STATUS_SUCCESS = 0;

/**
 * @typedef {Object} HandleTableHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate  the process heap
 * @property {(address: number) => boolean} free
 */

/**
 * @param {HandleTableHost} host
 */
export function createHandleTableFunctions(host){
    const { guest } = host;
    const { MAX_HANDLE_COUNT, HANDLE_SIZE, HANDED_OUT, NEXT_FREE, FIRST_HANDLE, RESERVED_MEMORY,
        MAX_HANDLE, SIZE: TABLE_SIZE } = handleTable.at(guest.pointerSize);

    /**
     * The record at an index, where one has been given out and is in use.
     *
     * @param {number} table @param {number} index
     */
    const inUseAt = (table, index)=>{
        if (index >= guest.u32(table + HANDED_OUT))
        {
            return 0;
        }
        const record = guest.ptr(table + FIRST_HANDLE) + index * guest.u32(table + HANDLE_SIZE);
        return (guest.u32(record) & ALLOCATED) !== 0 ? record : 0;
    };

    return {
        RtlInitializeHandleTable: {
            sig: 'void RtlInitializeHandleTable(ULONG MaxHandleCount, ULONG HandleSize, '
                + 'PRTL_HANDLE_TABLE HandleTable)',
            /** @param {number[]} args */
            handler: ([count, size, handed])=>{
                const table = wholeAddress(handed);
                guest.fill(table, 0, TABLE_SIZE);
                guest.set32(table + MAX_HANDLE_COUNT, count);
                guest.set32(table + HANDLE_SIZE, size);
                return 0;
            },
        },
        /**
         * A freed record first, else the next never given out; NULL where the
         * table is full or there is no memory for it.
         */
        RtlAllocateHandle: {
            sig: 'PRTL_HANDLE RtlAllocateHandle(PRTL_HANDLE_TABLE, PULONG HandleIndex)',
            /** @param {number[]} args */
            handler: ([given, index])=>{
                const table = wholeAddress(given);
                const size = guest.u32(table + HANDLE_SIZE);
                const count = guest.u32(table + MAX_HANDLE_COUNT);
                if (guest.ptr(table + RESERVED_MEMORY) === 0)
                {
                    const reserved = size * count === 0 ? 0 : host.allocate(size * count);
                    if (reserved === 0)
                    {
                        return 0;
                    }
                    guest.setPtr(table + RESERVED_MEMORY, reserved);
                    guest.setPtr(table + FIRST_HANDLE, reserved);
                    guest.setPtr(table + MAX_HANDLE, reserved + size * count);
                }
                const first = guest.ptr(table + FIRST_HANDLE);
                let record = guest.ptr(table + NEXT_FREE);
                if (record !== 0)
                {
                    guest.setPtr(table + NEXT_FREE, guest.ptr(record));
                }
                else
                {
                    const handed = guest.u32(table + HANDED_OUT);
                    if (handed >= count)
                    {
                        return 0;
                    }
                    record = first + handed * size;
                    guest.set32(table + HANDED_OUT, handed + 1);
                }
                guest.fill(record, 0, size);
                if (wholeAddress(index) !== 0)
                {
                    guest.set32(wholeAddress(index), (record - first) / size);
                }
                return record;
            },
        },
        /** A record not in use is refused; a freed one goes first on the free list. */
        RtlFreeHandle: {
            sig: 'BOOLEAN RtlFreeHandle(PRTL_HANDLE_TABLE, PRTL_HANDLE Handle)',
            /** @param {number[]} args */
            handler: ([handed, given])=>{
                const table = wholeAddress(handed);
                const record = wholeAddress(given);
                const first = guest.ptr(table + FIRST_HANDLE);
                if (record < first || record >= guest.ptr(table + MAX_HANDLE)
                    || (guest.u32(record) & ALLOCATED) === 0)
                {
                    return 0;
                }
                guest.setPtr(record, guest.ptr(table + NEXT_FREE));
                guest.setPtr(table + NEXT_FREE, record);
                return 1;
            },
        },
        RtlIsValidHandle: {
            sig: 'BOOLEAN RtlIsValidHandle(PRTL_HANDLE_TABLE, PRTL_HANDLE Handle)',
            /** @param {number[]} args */
            handler: ([handed, given])=>{
                const table = wholeAddress(handed);
                const record = wholeAddress(given);
                const first = guest.ptr(table + FIRST_HANDLE);
                const size = guest.u32(table + HANDLE_SIZE);
                if (size === 0 || record < first || (record - first) % size !== 0)
                {
                    return 0;
                }
                return inUseAt(table, (record - first) / size) === record ? 1 : 0;
            },
        },
        RtlIsValidIndexHandle: {
            sig: 'BOOLEAN RtlIsValidIndexHandle(PRTL_HANDLE_TABLE, ULONG Index, '
                + 'PRTL_HANDLE *ValidHandle)',
            /** @param {number[]} args */
            handler: ([table, index, out])=>{
                const record = inUseAt(wholeAddress(table), index >>> 0);
                if (record === 0)
                {
                    return 0;
                }
                guest.setPtr(wholeAddress(out), record);
                return 1;
            },
        },
        RtlDestroyHandleTable: {
            sig: 'NTSTATUS RtlDestroyHandleTable(PRTL_HANDLE_TABLE)',
            /** @param {number[]} args */
            handler: ([handed])=>{
                const table = wholeAddress(handed);
                const reserved = guest.ptr(table + RESERVED_MEMORY);
                if (reserved !== 0)
                {
                    host.free(reserved);
                }
                guest.fill(table, 0, TABLE_SIZE);
                return STATUS_SUCCESS;
            },
        },
    };
}
