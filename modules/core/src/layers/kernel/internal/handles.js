/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { roomDenied } from '../../../system/byte-range.js';
import { createTableMemory, openTable, tableBytes } from '@bottlify/cellar';
import { HANDLE_CHANGE } from '../../../system/handle-change.js';
import { SlotRecord, SlotRows } from '../../../system/slot-rows.js';

/**
 * The handle table: the guest's name for a kernel object.
 *
 * A handle is an opaque 32-bit value the guest passes back to us. Everything
 * about the shape below exists because the guest can be wrong -- it can close a
 * handle twice, keep using one after closing it, or invent one -- and the answer
 * to each of those has to be a defined error, not an accidental hit on whatever
 * object now occupies that slot.
 */

/** Windows returns this from APIs that fail to produce a handle. */
export const INVALID_HANDLE_VALUE = 0xffffffff;

/**
 * Handles are multiples of four. Real Windows does this too, and it means a
 * guest that treats a handle as a pointer, an index or a small integer breaks
 * loudly here rather than subtly later.
 */
const HANDLE_STRIDE = 4;

export { HANDLE_CHANGE };

/**
 * Above every value a brush argument means as a system colour plus one
 * (COLOR_* + 1, up to 31): a class background, FillRect's brush. A brush and
 * a device context are handles of this table, and where Windows' GDI handles
 * never fall in that range, one of these at 8 was read as COLOR_WINDOWFRAME's
 * black instead of the brush the program made.
 */
export const FIRST_HANDLE = 0x40;

/**
 * HANDLE_FLAG_PROTECT_FROM_CLOSE. A handle's flags are its own, as its rights
 * are: they go with its close, and a number reused starts with none.
 */
const PROTECT_FROM_CLOSE = 0x2;

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */

/**
 * Close order is FIFO. A long run of consecutive handles stays in two
 * numbers. Fragmented ranges occupy a circular Cellar table owned by the
 * process, returned when drained or at teardown.
 */
class ClosedHandles {
    /** @param {Run | undefined} run */
    constructor(run){
        this.run = run;
        this.count = 0;
        this.ranges = 0;
        this.high = 0;
        this.first = 0;
        this.last = 0;
        this.head = 0;
        this.capacity = 1;
        /** @type {ReturnType<typeof openTable> | null} */
        this.table = null;
    }

    /** @param {number} index @param {number} column */
    get(index, column){
        return this.table ? this.table.get((this.head + index) % this.capacity, column)
            : column === 0 ? this.first : this.last;
    }

    /** @param {number} index @param {number} first @param {number} last */
    write(index, first, last){
        if (this.table)
        {
            const row = (this.head + index) % this.capacity;
            this.table.set(row, 0, first);
            this.table.set(row, 1, last);
        }
        else
        {
            this.first = first;
            this.last = last;
        }
    }

    grow(){
        const shape = { local: true, rows: Math.max(16, 2 * this.capacity),
            columns: ['first', 'last'] };
        const at = this.run?.place(tableBytes(shape));
        let next;
        try
        {
            next = openTable(createTableMemory({ ...shape, memory: this.run?.memory, at }));
            for (let i = 0; i < this.ranges; i++)
            {
                next.set(i, 0, this.get(i, 0));
                next.set(i, 1, this.get(i, 1));
            }
        }
        catch (e){
            if (at !== undefined)
            {
                this.run?.give(at);
            }
            throw e;
        }
        this.dispose();
        this.table = next;
        this.capacity = shape.rows;
    }

    dispose(){
        if (this.table)
        {
            this.run?.give(this.table.memory.at ?? 0);
            this.table = null;
        }
        this.head = 0;
        this.capacity = 1;
    }

    /** @param {number} handle */
    push(handle){
        const tail = this.ranges - 1;
        if (tail >= 0)
        {
            const first = this.get(tail, 0);
            const last = this.get(tail, 1);
            if ((first <= last && handle === last + HANDLE_STRIDE)
                || (first >= last && handle === last - HANDLE_STRIDE))
            {
                this.write(tail, first, handle);
                this.count++;
                this.high = Math.max(this.high, handle);
                return;
            }
        }
        if (this.ranges === this.capacity)
        {
            this.grow();
        }
        this.write(this.ranges++, handle, handle);
        this.count++;
        this.high = Math.max(this.high, handle);
    }

    /** @param {number} handle */
    indexOf(handle){
        if (handle <= this.high)
        {
            for (let i = 0; i < this.ranges; i++)
            {
                const first = this.get(i, 0);
                const last = this.get(i, 1);
                if (Math.min(first, last) <= handle && handle <= Math.max(first, last))
                {
                    return i;
                }
            }
        }
        return -1;
    }

    /** @param {number} index @param {number} handle */
    remove(index, handle){
        const first = this.get(index, 0);
        const last = this.get(index, 1);
        const step = first <= last ? HANDLE_STRIDE : -HANDLE_STRIDE;
        if (first === last)
        {
            this.ranges--;
            if (index === 0)
            {
                this.head = (this.head + 1) % this.capacity;
            }
            else
            {
                for (let i = index; i < this.ranges; i++)
                {
                    this.write(i, this.get(i + 1, 0), this.get(i + 1, 1));
                }
            }
        }
        else if (handle === first || handle === last)
        {
            this.write(index, first === handle ? first + step : first,
                last === handle ? last - step : last);
        }
        else
        {
            // Adopting a number in the middle preserves both neighbours.
            if (this.ranges === this.capacity)
            {
                this.grow();
            }
            for (let i = this.ranges; i > index + 1; i--)
            {
                this.write(i, this.get(i - 1, 0), this.get(i - 1, 1));
            }
            this.ranges++;
            this.write(index, first, handle - step);
            this.write(index + 1, handle + step, last);
        }
        if (--this.count === 0)
        {
            this.high = 0;
            this.dispose();
        }
        else if (this.ranges === 1 && this.table)
        {
            this.first = this.get(0, 0);
            this.last = this.get(0, 1);
            this.dispose();
        }
    }
}

// Outside a DWORD, including its signed spelling.
const UNRESTRICTED = -(2 ** 32);
/** How many handles there is room for before a call asks for one (`SlotRows.ahead`). */
const HANDLES_AHEAD = 8;

/** Win32 values are chosen separately from their backing rows. A sparse
 * inherited number may be anywhere in the guest range. The JS index ties a
 * number to the actual object, with no second copy of its rights or flags. */
class Entry extends SlotRecord {
    /** @param {SlotRows} rows @param {number} kind @param {number} handle
     * @param {any} object @param {number | null} access @param {number} flags */
    constructor(rows, kind, handle, object, access, flags){
        super(rows, kind, handle);
        this.object = object;
        try
        {
            this.access = access;
            this.flags = flags;
        }
        catch (e){
            this.releaseRow();
            throw e;
        }
    }

    get access(){
        const access = this.read(2);
        return access === UNRESTRICTED ? null : access;
    }

    /** @param {number | null} value */
    set access(value){
        this.write(2, value ?? UNRESTRICTED);
    }

    get flags(){
        return this.read(3);
    }

    set flags(value){
        this.write(3, value);
    }
}

/**
 * Issue a fresh number first. Reuse closed numbers in close order only
 * after the fresh range runs out, including numbers adopted ahead of it.
 *
 * @param {Object} [options] @param {Run} [options.run]
 * @param {number} [options.limit]  Highest handle to issue before reusing closed ones.
 * @param {{ opened: (handle: number, type: string, object: any, access: number | null) => void,
 *     closed: (handle: number, type: string, object: any,
 *         access: number | null) => void }} [options.watch]  told of every open and close
 */
export function createHandleTable({ limit = 0x40000000, watch, run } = {}){
    const rows = new SlotRows(run, ['access', 'flags'], 128);
    /** @type {string[]} */
    const kinds = [];
    /** @param {string} type */
    const kindOf = type=>{
        const found = kinds.indexOf(type);
        return found >= 0 ? found : kinds.push(type) - 1;
    };
    /** @param {Entry} entry */
    const typeOf = entry=>kinds[entry.read(0)];
    /** @type {Map<number, Entry>} */
    const entries = new Map();
    const free = new ClosedHandles(run);
    let next = FIRST_HANDLE;
    let opened = 0;
    let closed = 0;

    return {
        /**
         * @param {string} type    Kind of object, for diagnostics and type checks.
         * @param {any} object
         * @param {number | null} [access]  The rights the handle was granted, where
         *        it was opened with fewer than all of them; null for every right.
         * @param {number} [flags]  HANDLE_FLAG_*: inheritable, protected from close.
         * @returns {number} the handle
         */
        open(type, object, access = null, flags = 0){
            // Past the numbers a handle was adopted at.
            while (next <= limit && (entries.has(next) || free.indexOf(next) >= 0))
            {
                next += HANDLE_STRIDE;
            }
            const fresh = next <= limit;
            if (!fresh && free.count === 0)
            {
                throw new Error('Handle table exhausted');
            }
            const handle = fresh ? next : free.get(0, 0);
            const entry = new Entry(rows, kindOf(type), handle, object, access, flags);
            if (fresh)
            {
                next += HANDLE_STRIDE;
            }
            else
            {
                free.remove(0, handle);
            }
            entries.set(handle, entry);
            opened++;
            object?.[HANDLE_CHANGE]?.(object, 1);
            watch?.opened(handle, type, object, access);
            rows.ahead(HANDLES_AHEAD);
            return handle;
        },

        /**
         * Room for one more handle, or the refusal: asked by a call that changes what it
         * could not put back - a file emptied - before it opens its handle.
         */
        room(){
            rows.room();
        },

        /**
         * Files an object under a handle number chosen elsewhere: a handle a
         * child inherits has its parent's number, which the parent told it on
         * its command line, and the rights and flags its parent's handle had.
         * Refused for a number taken or not a handle's.
         *
         * @param {number} handle @param {string} type @param {any} object
         * @param {number | null} [access]  null for all of them
         * @param {number} [flags]  HANDLE_FLAG_*
         * @returns {boolean}
         */
        adopt(handle, type, object, access = null, flags = 0){
            if (entries.has(handle) || handle < FIRST_HANDLE || handle % HANDLE_STRIDE !== 0
                || handle > limit)
            {
                return false;
            }
            const entry = new Entry(rows, kindOf(type), handle, object, access, flags);
            try
            {
                // Splitting a closed range may itself need room.
                const freed = free.indexOf(handle);
                if (freed >= 0)
                {
                    free.remove(freed, handle);
                }
            }
            catch (e){
                entry.releaseRow();
                throw e;
            }
            entries.set(handle, entry);
            opened++;
            object?.[HANDLE_CHANGE]?.(object, 1);
            watch?.opened(handle, type, object, access);
            return true;
        },

        /**
         * A duplicate replacing its source never loses its reference. Only
         * its rights, flags and therefore its guest mirror can change.
         * @param {number} handle @param {number | null} access @param {number} flags
         */
        replace(handle, access, flags){
            const entry = entries.get(handle);
            if (!entry || (entry.flags & PROTECT_FROM_CLOSE) !== 0)
            {
                return false;
            }
            watch?.closed(handle, typeOf(entry), entry.object, entry.access);
            entry.access = access;
            entry.flags = flags;
            closed++;
            opened++;
            watch?.opened(handle, typeOf(entry), entry.object, access);
            return true;
        },

        /**
         * Resolves a handle, optionally asserting what kind of object it names.
         *
         * @param {number} handle
         * @param {string} [type]
         * @returns {any}
         */
        resolve(handle, type){
            const entry = entries.get(handle);
            if (!entry)
            {
                throw new Error(`Invalid handle 0x${(handle >>> 0).toString(16)}`);
            }
            if (type && typeOf(entry) !== type)
            {
                throw new Error(
                    `Handle 0x${(handle >>> 0).toString(16)} is a ${typeOf(entry)}, not a ${type}`);
            }
            return entry.object;
        },

        /**
         * Whether anything still holds a handle to this object.
         *
         * A scan, because handles are looked up by number and this asks the
         * question the other way round. Affordable: the only caller is the
         * name registry, which asks once per named create, and a program makes
         * a handful of those in its whole life.
         *
         * @param {any} object @returns {boolean}
         */
        holds(object){
            for (const entry of entries.values())
            {
                if (entry.object === object)
                {
                    return true;
                }
            }
            return false;
        },

        /** @param {number} handle @returns {string | null} */
        typeOf(handle){
            const entry = entries.get(handle);
            return entry ? typeOf(entry) : null;
        },

        /**
         * The rights a handle was granted: null for every right, as every
         * handle but one opened by name with fewer has.
         *
         * @param {number} handle @returns {number | null}
         */
        access(handle){
            return entries.get(handle)?.access ?? null;
        },

        /** A handle's HANDLE_FLAG_* flags, null for no handle. @param {number} handle */
        flags(handle){
            return entries.get(handle)?.flags ?? null;
        },

        /**
         * SetHandleInformation's: the flags `mask` names set to `flags`'.
         * False for no handle. @param {number} handle @param {number} mask @param {number} flags
         */
        setFlags(handle, mask, flags){
            const entry = entries.get(handle);
            if (!entry)
            {
                return false;
            }
            entry.flags = (entry.flags & ~mask) | (flags & mask);
            return true;
        },

        /**
         * Closes a handle. Closing one that is not open, or one protected from
         * close, is an error the caller turns into a failure code, not
         * something to ignore: a guest that closes twice is usually a guest
         * whose bookkeeping has already gone wrong. The process's end closes
         * every handle, protected or not (`ending`), as Windows' does.
         *
         * @param {number} handle @param {boolean} [ending]
         * @returns {any} the object the handle named
         */
        close(handle, ending = false){
            const entry = entries.get(handle);
            if (!entry)
            {
                throw new Error(`Cannot close invalid handle 0x${(handle >>> 0).toString(16)}`);
            }
            if ((entry.flags & PROTECT_FROM_CLOSE) !== 0 && !ending)
            {
                throw new Error(`Handle 0x${(handle >>> 0).toString(16)} is protected from close`);
            }
            // No later open will consume numbers closed at process exit.
            if (!ending)
            {
                try
                {
                    free.push(handle);
                }
                catch (e){
                    // A close does not fail for want of memory: the number is not used again.
                    if (!roomDenied(e))
                    {
                        throw e;
                    }
                }
            }
            const type = typeOf(entry);
            const access = entry.access;
            entries.delete(handle);
            entry.releaseRow();
            closed++;
            watch?.closed(handle, type, entry.object, access);
            entry.object?.[HANDLE_CHANGE]?.(entry.object, -1);
            return entry.object;
        },

        /**
         * A synchronous walk of the live table. The guest mirror can be
         * moved or switched off without copying all the open handles.
         *
         * @param {(handle: number, type: string, object: any,
         *     access: number | null, flags: number) => void} visit
         */
        visit(visit){
            entries.forEach((entry, handle)=>
                visit(handle, typeOf(entry), entry.object, entry.access, entry.flags));
        },

        size: ()=>entries.size,

        list(){
            return Array.from(entries, ([handle, entry])=>({ handle, type: typeOf(entry),
                object: entry.object, access: entry.access, flags: entry.flags }));
        },

        dispose(){
            for (const entry of entries.values())
            {
                entry.object?.[HANDLE_CHANGE]?.(entry.object, -1);
                entry.releaseRow();
            }
            entries.clear();
            rows.dispose();
            free.dispose();
        },

        diagnostics(){
            /** @type {Record<string, number>} */
            const byType = {};
            for (const entry of entries.values())
            {
                const type = typeOf(entry);
                byType[type] = (byType[type] ?? 0) + 1;
            }
            return { open: entries.size, opened, closed, pendingReuse: free.count,
                reuseRanges: free.ranges, byType };
        },
    };
}
