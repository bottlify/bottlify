/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { fnv1aString } from '../../../system/hash.js';
import { signed } from '../../../system/signature.js';

/**
 * setupapi's string tables: a set of strings, each found by its id, with a
 * few bytes of data a caller keeps beside it.
 *
 * The table is what its handle points at, laid out as Windows lays it out,
 * because a program may read it in place: its data, the offset its next
 * string goes at, how much data it has room for, two words, how much extra
 * data a string carries, and its locale. The data begins with a hash
 * bucket area, 509 DWORDs; a string is an entry after it -- the offset of
 * the next entry in its bucket, the string in UTF-16 and its terminator,
 * and its extra data -- and its id is the entry's offset, so the string a
 * table hands back is in that data. The buckets and links live
 * in that same allocation. Only live handles are tracked here.
 *
 * Each call is exported under its name and again with pSetup before it,
 * the name later Windows give it.
 */

/** The table's fields: data, next offset, allocated, two words, extra size, locale. */
const TABLE = Object.freeze({ DATA: 0, NEXT: 4, ALLOCATED: 8, UNKNOWN: 12, EXTRA: 20, LCID: 24,
    SIZE: 28 });

/** The hash buckets before the first string. */
const BUCKETS = 509;

/** What a new table's data has room for at first. */
const INITIAL_SIZE = 0x1000;

/** Compare case and all. */
const ST_CASE_SENSITIVE_COMPARE = 1;

/** The locale a table is made in: the thread's, which here is US English. */
const LOCALE_EN_US = 0x409;

/**
 * @typedef {Object} StringTableHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 */

/**
 * @param {StringTableHost} host
 */
export function createStringTableFunctions(host){
    /** @type {Set<number>} */
    const tables = new Set();

    const { guest } = host;

    /**
     * A new table, empty, its data of the size given.
     *
     * @param {number} extraSize @param {number} size
     */
    const create = (extraSize, size = INITIAL_SIZE)=>{
        const table = host.allocate(TABLE.SIZE);
        const data = table ? host.allocate(size) : 0;
        if (!data)
        {
            if (table)
            {
                host.free(table);
            }
            return 0;
        }
        guest.fill(data, 0, BUCKETS * 4);
        // DATA, NEXT, ALLOCATED, the two words, EXTRA and LCID, in that order.
        guest.set32s(table + TABLE.DATA, [data, BUCKETS * 4, size, 1, 1, extraSize, LOCALE_EN_US]);
        tables.add(table);
        return table;
    };

    /** @param {number} pointer */
    const inputText = pointer=>guest.wstr(pointer, 0x10000);

    /** @param {string} folded */
    const bucket = folded=>fnv1aString(folded) % BUCKETS * 4;

    /**
     * Links run from newest to oldest in a bucket. The first spelling
     * inserted wins a case-insensitive lookup, including after a duplicate.
     * @param {number} table @param {string} text @param {number} flags
     * @param {string} [folded] @param {number} [exact] Check a specific id.
     */
    const find = (table, text, flags, folded = text.toLowerCase(), exact = 0)=>{
        const sensitive = (flags & ST_CASE_SENSITIVE_COMPARE) !== 0;
        const data = guest.u32(table + TABLE.DATA);
        const extra = guest.u32(table + TABLE.EXTRA);
        let end = guest.u32(table + TABLE.NEXT);
        let found = 0;
        for (let id = guest.u32(data + bucket(folded)); id >= BUCKETS * 4
            && id + 6 + extra <= end; id = guest.u32(data + id))
        {
            if (exact)
            {
                if (id <= exact)
                {
                    return id === exact ? id : 0;
                }
            }
            else
            {
                const value = guest.wstr(data + id + 4, end - id - extra - 4);
                if (sensitive ? value === text : value.toLowerCase() === folded)
                {
                    found = id;
                }
            }
            end = id;
        }
        return found;
    };

    /** A pointer into the table is valid only at an entry named by its bucket.
     * @param {number} table @param {number} id
     */
    const entryAt = (table, id)=>{
        table >>>= 0;
        if (!tables.has(table) || id < BUCKETS * 4)
        {
            return 0;
        }
        const room = guest.u32(table + TABLE.NEXT) - guest.u32(table + TABLE.EXTRA) - id - 4;
        if (room < 2)
        {
            return 0;
        }
        const at = guest.u32(table + TABLE.DATA) + id + 4;
        const text = guest.wstr(at, room);
        return find(table, text, 0, text.toLowerCase(), id) ? at : 0;
    };

    /** @param {number} table @param {number} at */
    const extraAt = (table, at)=>{
        const end = guest.u32(table + TABLE.DATA) + guest.u32(table + TABLE.NEXT);
        return at + guest.stringByteLength(at, true, end - at) + 2;
    };

    /** @param {number} table @param {number} at @param {number} buffer @param {number} size */
    const extraOut = (table, at, buffer, size)=>{
        const length = Math.min(size >>> 0, guest.u32(table + TABLE.EXTRA));
        if (buffer !== 0 && length > 0)
        {
            guest.copy(buffer, extraAt(table, at), length);
        }
    };

    /**
     * Adds a string, its extra data with it, and answers its id; a string
     * the table has keeps its id and its data. -1 when there is no room.
     *
     * @param {number} table @param {number} pointer @param {number} flags
     * @param {number} extra @param {number} extraSize
     */
    const add = (table, pointer, flags, extra, extraSize)=>{
        table >>>= 0;
        if (!tables.has(table) || !pointer)
        {
            return 0xffffffff;
        }
        const text = inputText(pointer);
        const folded = text.toLowerCase();
        const found = find(table >>> 0, text, flags, folded);
        if (found)
        {
            return found;
        }
        const maxExtra = guest.u32(table + TABLE.EXTRA);
        const entrySize = 4 + (text.length + 1) * 2 + maxExtra;
        const original = guest.u32(table + TABLE.DATA);
        const next = guest.u32(table + TABLE.NEXT);
        const allocated = guest.u32(table + TABLE.ALLOCATED);
        const used = next + entrySize;
        if (used > 0xffffffff)
        {
            return 0xffffffff;
        }
        const grown = used > allocated ? Math.min(0xffffffff, Math.max(allocated * 2, used))
            : allocated;
        const data = grown === allocated ? original : host.allocate(grown);
        if (!data)
        {
            return 0xffffffff;
        }
        try
        {
            if (data !== original)
            {
                guest.copy(data, original, next);
            }
            // Either input can still point into the old table during growth.
            const head = data + bucket(folded);
            const out = data + next;
            const bytes = text.length * 2;
            const copied = extra ? Math.min(extraSize >>> 0, maxExtra) : 0;
            if (copied)
            {
                guest.copy(out + 6 + bytes, extra, copied);
            }
            if (copied < maxExtra)
            {
                guest.fill(out + 6 + bytes + copied, 0, maxExtra - copied);
            }
            guest.copy(out + 4, pointer, bytes);
            guest.set16(out + 4 + bytes, 0);
            guest.set32(out, guest.u32(head));
            guest.set32(head, next);
        }
        catch (e){
            if (data !== original)
            {
                host.free(data);
            }
            throw e;
        }
        if (data !== original)
        {
            guest.set32(table + TABLE.DATA, data);
            guest.set32(table + TABLE.ALLOCATED, grown);
            host.free(original);
        }
        guest.set32(table + TABLE.NEXT, used);
        return next;
    };

    /**
     * @param {number} argBytes
     * @param {(args: number[]) => number} handler
     */
    const stdcall = (argBytes, handler)=>({ argBytes, handler });

    /** @type {Record<string, { argBytes?: number,
        * sig?: string, handler: (args: number[]) => number,
        returns?: string }>} */
    const calls = {
        StringTableInitialize: signed(
            'HSTRING_TABLE StringTableInitialize(void)',
            stdcall(0, ()=>create(0))),

        StringTableInitializeEx: signed(
            'HSTRING_TABLE StringTableInitializeEx(DWORD MaxExtraDataSize, '
                + 'DWORD Reserved)',
            stdcall(8, ([extraSize])=>create(extraSize >>> 0))),

        StringTableDestroy: signed(
            'VOID StringTableDestroy(HSTRING_TABLE hStringTable)',
            stdcall(4, ([table])=>{
                if (tables.delete(table >>> 0))
                {
                    host.free(guest.u32(table + TABLE.DATA));
                    host.free(table >>> 0);
                }
                return 0;
            })),

        /** Every string, the same ids */
        StringTableDuplicate: signed(
            'HSTRING_TABLE StringTableDuplicate(HSTRING_TABLE hStringTable)',
            stdcall(4, ([table])=>{
                if (!tables.has(table >>> 0))
                {
                    return 0;
                }
                const allocated = guest.u32(table + TABLE.ALLOCATED);
                const copy = create(guest.u32(table + TABLE.EXTRA), allocated);
                if (copy)
                {
                    guest.copy(guest.u32(copy + TABLE.DATA), guest.u32(table + TABLE.DATA),
                        guest.u32(table + TABLE.NEXT));
                    guest.set32(copy + TABLE.NEXT, guest.u32(table + TABLE.NEXT));
                }
                return copy;
            })),

        StringTableAddString: signed(
            'DWORD StringTableAddString(HSTRING_TABLE, '
                + 'LPWSTR String, DWORD dwFlags)',
            stdcall(12, ([table, text, flags])=>add(table, text, flags, 0, 0))),

        StringTableAddStringEx: signed(
            'DWORD StringTableAddStringEx(HSTRING_TABLE, '
                + 'LPWSTR String, DWORD dwFlags, LPVOID lpExtraData, DWORD dwExtraDataSize)',
            stdcall(20, ([table, text, flags, extra, size])=>
                add(table, text, flags, extra, size))),

        /** -1 for none */
        StringTableLookUpString: signed(
            'DWORD StringTableLookUpString(HSTRING_TABLE, '
                + 'LPWSTR String, DWORD dwFlags)',
            stdcall(12, ([table, text, flags])=>{
                if (!tables.has(table >>> 0) || !text)
                {
                    return 0xffffffff;
                }
                return find(table >>> 0, inputText(text), flags) || 0xffffffff;
            })),

        /**
         * The id, and the extra data copied out -- as much as the size given
         * and the table's carry.
         */
        StringTableLookUpStringEx: signed(
            'DWORD StringTableLookUpStringEx(HSTRING_TABLE, '
                + 'LPWSTR String, DWORD dwFlags, LPVOID lpExtraData, DWORD dwReserved)',
            stdcall(20, ([table, text, flags, extra, size])=>{
                if (!tables.has(table >>> 0) || !text)
                {
                    return 0xffffffff;
                }
                const entry = find(table >>> 0, inputText(text), flags);
                if (!entry)
                {
                    return 0xffffffff;
                }
                extraOut(table, guest.u32(table + TABLE.DATA) + entry + 4, extra, size);
                return entry;
            })),

        /** In the table's own data */
        StringTableStringFromId: { sig: 'LPWSTR StringTableStringFromId(HSTRING_TABLE, DWORD dwId)',
            ...stdcall(8, ([table, id])=>{
                return entryAt(table, id >>> 0);
            }) },

        /** More than the table carries is a failure. */
        StringTableGetExtraData: signed(
            'BOOL StringTableGetExtraData(HSTRING_TABLE, '
                + 'DWORD dwId, LPVOID lpExtraData, DWORD dwExtraDataSize)',
            stdcall(16, ([table, id, extra, size])=>{
                const entry = entryAt(table, id >>> 0);
                if (!entry || (size >>> 0) > guest.u32(table + TABLE.EXTRA))
                {
                    return 0;
                }
                extraOut(table >>> 0, entry, extra, size);
                return 1;
            })),

        StringTableSetExtraData: signed(
            'BOOL StringTableSetExtraData(HSTRING_TABLE, '
                + 'DWORD dwId, LPVOID lpExtraData, DWORD dwExtraDataSize)',
            stdcall(16, ([table, id, extra, size])=>{
                const entry = entryAt(table, id >>> 0);
                if (!entry || (size >>> 0) > guest.u32(table + TABLE.EXTRA) || !extra)
                {
                    return 0;
                }
                guest.copy(extraAt(table >>> 0, entry), extra, size >>> 0);
                return 1;
            })),
    };

    return Object.fromEntries(Object.entries(calls).flatMap(([name, call])=>[
        [name, call], [`pSetup${name}`, call],
    ]));
}
