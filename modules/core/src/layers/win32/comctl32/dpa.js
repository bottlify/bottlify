/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * comctl32's data structures and memory: the dynamic pointer array (DPA_*),
 * the dynamic structure array (DSA_*), the shell's allocator (Alloc,
 * ReAlloc, Free, GetSize) and the string slots (Str_GetPtr, Str_SetPtr).
 *
 * The arrays live in guest memory in the layout the SDK's macros read
 * directly - DPA_GetPtrCount and DSA_GetItemCount take the first int,
 * DPA_FastGetPtr the pointer block after it - so a program that reads them
 * inline sees what the calls see. Every call reads the array where it is,
 * since a sort's comparator or an enumeration's callback may change it
 * through the same calls. The memory comes from kernel32, as comctl32's own
 * does on Windows: the arrays from the heap a DPA was made on (the process
 * heap unless DPA_CreateEx names one), the allocator through LocalAlloc.
 *
 * A 64-bit process's arrays are its own layout: the pointer fields and the
 * DPA's slots eight bytes wide, an int beside a pointer padded to it, as the
 * SDK's structures are for x86-64.
 */

import { stableSort } from './stable-sort.js';
import { pointerWidth, wholeAddress } from '../common/pointers.js';
import { WHOLE } from '../common/guest.js';
import { DPA as DPA_LAYOUT, DPASTREAMINFO, DPA_STREAM_HEADER as STREAM_HEAD, DSA as DSA_LAYOUT,
    fieldsIn } from './structs.js';
import { signed } from '../../../system/signature.js';

/**
 * @typedef {Object} DataHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(name: string) => ((args: number[]) => any) | undefined} [kernel32]
 *           kernel32's handlers, looked up when called.
 * @property {(entry: number, args: (number | bigint)[], thread?: unknown)
 *     => number | Promise<number>} [call]
 * @property {() => unknown} [callerThread]
 */

const DPA_APPEND = 0x7fffffff;
const DPA_ERR = -1;
const DPAS_SORTED = 0x1;
const DPAS_INSERTBEFORE = 0x2;
const DPAS_INSERTAFTER = 0x4;
const DPAM_SORTED = 0x1;
const DPAM_NORMAL = 0x2;
const DPAM_UNION = 0x4;
const DPAM_INTERSECT = 0x8;
const DPAMM_MERGE = 1;
const DPAMM_DELETE = 2;
const DPAMM_INSERT = 3;
/** DPA_LoadStream's one format, and its header's bytes. */
const STREAM_HEADER = STREAM_HEAD.sizeOf();
const STREAM_FORMAT = 1;

const HEAP_ZERO_MEMORY = 0x8;
const LMEM_MOVEABLE = 0x2;
const LMEM_ZEROINIT = 0x40;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const S_OK = 0;
const E_FAIL = 0x80004005 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;

/** IStream's methods, by their place in the vtable. */
const ISTREAM_READ = 3;
const ISTREAM_WRITE = 4;
const ISTREAM_SEEK = 5;
const STREAM_SEEK_SET = 0;
const STREAM_SEEK_CUR = 1;

/**
 * The ordinals these exports have in the 5.82 library. The allocator and the
 * string slots are exported by number alone, named here as the engine names
 * such an export.
 *
 * @type {Readonly<Record<number, string>>}
 */
export const DATA_ORDINALS = Object.freeze({
    9: 'DPA_LoadStream', 10: 'DPA_SaveStream', 11: 'DPA_Merge',
    71: '#71', 72: '#72', 73: '#73', 74: '#74',
    233: '#233', 234: '#234', 235: '#235', 236: '#236',
    320: 'DSA_Create', 321: 'DSA_Destroy', 322: 'DSA_GetItem', 323: 'DSA_GetItemPtr',
    324: 'DSA_InsertItem', 325: 'DSA_SetItem', 326: 'DSA_DeleteItem', 327: 'DSA_DeleteAllItems',
    328: 'DPA_Create', 329: 'DPA_Destroy', 330: 'DPA_Grow', 331: 'DPA_Clone', 332: 'DPA_GetPtr',
    333: 'DPA_GetPtrIndex', 334: 'DPA_InsertPtr', 335: 'DPA_SetPtr', 336: 'DPA_DeletePtr',
    337: 'DPA_DeleteAllPtrs', 338: 'DPA_Sort', 339: 'DPA_Search', 340: 'DPA_CreateEx',
    385: 'DPA_EnumCallback', 386: 'DPA_DestroyCallback', 387: 'DSA_EnumCallback',
    388: 'DSA_DestroyCallback',
});

/** @param {DataHost} host */
export function createDataStructureFunctions(host){
    const { guest } = host;
    /** A pointer's bytes: a DPA's slot, a pointer field. */
    const P = guest.pointerSize;
    const { get, put, getPointers, putPointers } = fieldsIn(guest);
    const [DPA, DSA, INFO, HEAD] = [DPA_LAYOUT, DSA_LAYOUT, DPASTREAMINFO, STREAM_HEAD]
        .map(each=>each.at(P));
    /** @param {string} name @param {number[]} args */
    const kernel = (name, args)=>{
        const handler = host.kernel32?.(name);
        if (!handler)
        {
            throw new Error(`comctl32: kernel32!${name} is not there to take memory from`);
        }
        return handler(args);
    };
    const processHeap = ()=>wholeAddress(kernel('GetProcessHeap', []));
    /** @param {unknown} thread @param {number} entry @param {(number | bigint)[]} args */
    const call = (thread, entry, args)=>
        /** @type {NonNullable<DataHost['call']>} */ (host.call)(wholeAddress(entry), args, thread);

    // The DPA in guest memory, read and written a field at a time.
    const count = (/** @type {number} */ dpa)=>get(dpa, DPA, 'COUNT');
    const ptrs = (/** @type {number} */ dpa)=>get(dpa, DPA, 'PTRS');
    const item = (/** @type {number} */ dpa, /** @type {number} */ index)=>
        guest.ptr(ptrs(dpa) + index * P);
    const setItem = (/** @type {number} */ dpa, /** @type {number} */ index,
        /** @type {number} */ value)=>
        guest.setPtr(ptrs(dpa) + index * P, value);
    /** @param {number} dpa */
    const items = dpa=>getPointers(ptrs(dpa), count(dpa));
    /** @param {number} dpa @param {number[]} values */
    const writeItems = (dpa, values)=>putPointers(values.length > 0 ? ptrs(dpa) : 0, values);

    /**
     * Room for at least `slots` pointers, in whole steps of the array's growth,
     * from its own heap. False, with ERROR_NOT_ENOUGH_MEMORY, when the heap has
     * no more.
     *
     * @param {number} dpa @param {number} slots
     */
    const reserve = (dpa, slots)=>{
        const capacity = get(dpa, DPA, 'CAPACITY');
        if (slots <= capacity)
        {
            return true;
        }
        const grow = Math.max(1, get(dpa, DPA, 'GROW'));
        const wanted = Math.ceil(slots / grow) * grow;
        const heap = get(dpa, DPA, 'HEAP');
        const old = ptrs(dpa);
        const block = wholeAddress(old === 0
            ? kernel('HeapAlloc', [heap, HEAP_ZERO_MEMORY, wanted * P])
            : kernel('HeapReAlloc', [heap, HEAP_ZERO_MEMORY, old, wanted * P]));
        if (block === 0)
        {
            kernel('SetLastError', [ERROR_NOT_ENOUGH_MEMORY]);
            return false;
        }
        put(dpa, DPA, 'PTRS', block);
        put(dpa, DPA, 'CAPACITY', wanted);
        return true;
    };

    /** @param {number} grow @param {number} heap */
    const createDpa = (grow, heap)=>{
        const on = wholeAddress(heap) || processHeap();
        const dpa = wholeAddress(kernel('HeapAlloc', [on, HEAP_ZERO_MEMORY, DPA.SIZE]));
        if (dpa === 0)
        {
            return 0;
        }
        put(dpa, DPA, 'HEAP', on);
        // A growth of nothing would never grow; the library's own default is eight.
        put(dpa, DPA, 'GROW', (grow | 0) > 0 ? grow | 0 : 8);
        return dpa;
    };

    /** @param {number} dpa */
    const destroyDpa = dpa=>{
        if (dpa === 0)
        {
            return 0;
        }
        const heap = get(dpa, DPA, 'HEAP');
        const block = ptrs(dpa);
        if (block !== 0)
        {
            kernel('HeapFree', [heap, 0, block]);
        }
        return kernel('HeapFree', [heap, 0, dpa]) ? 1 : 0;
    };

    /** @param {number} dpa @param {number} index @param {number} value */
    const insert = (dpa, index, value)=>{
        if (dpa === 0 || (index | 0) < 0)
        {
            return DPA_ERR;
        }
        const n = count(dpa);
        const at = Math.min(index | 0, n);
        if (!reserve(dpa, n + 1))
        {
            return DPA_ERR;
        }
        const values = items(dpa);
        values.splice(at, 0, wholeAddress(value));
        writeItems(dpa, values);
        put(dpa, DPA, 'COUNT', n + 1);
        return at;
    };

    /** @param {number} dpa @param {number} index */
    const remove = (dpa, index)=>{
        const n = count(dpa);
        if (dpa === 0 || (index | 0) < 0 || (index | 0) >= n)
        {
            return 0;
        }
        const values = items(dpa);
        const [removed] = values.splice(index | 0, 1);
        writeItems(dpa, values);
        put(dpa, DPA, 'COUNT', n - 1);
        return removed;
    };

    /**
     * The array sorted by the program's comparator, called with two items
     * and the program's word; equal items keep their order.
     *
     * @param {number} dpa @param {number} compare @param {number} lParam @param {unknown} [thread]
     */
    const sort = async(dpa, compare, lParam, thread = host.callerThread?.())=>{
        if (dpa === 0 || compare === 0)
        {
            return 0;
        }
        writeItems(dpa, await stableSort(items(dpa),
            (a, b)=>call(thread, compare, [a, b, lParam])));
        return 1;
    };

    // DSA, the same way.
    const dsaCount = (/** @type {number} */ dsa)=>get(dsa, DSA, 'COUNT');
    const dsaSize = (/** @type {number} */ dsa)=>get(dsa, DSA, 'ITEM_SIZE');
    const dsaItem = (/** @type {number} */ dsa, /** @type {number} */ index)=>
        get(dsa, DSA, 'ITEMS') + index * dsaSize(dsa);
    /** @param {number} dsa @param {number} slots */
    const dsaReserve = (dsa, slots)=>{
        const capacity = get(dsa, DSA, 'CAPACITY');
        if (slots <= capacity)
        {
            return true;
        }
        const grow = Math.max(1, get(dsa, DSA, 'GROW'));
        const wanted = Math.ceil(slots / grow) * grow;
        const old = get(dsa, DSA, 'ITEMS');
        const heap = processHeap();
        const bytes = wanted * dsaSize(dsa);
        const block = wholeAddress(old === 0
            ? kernel('HeapAlloc', [heap, HEAP_ZERO_MEMORY, bytes])
            : kernel('HeapReAlloc', [heap, HEAP_ZERO_MEMORY, old, bytes]));
        if (block === 0)
        {
            kernel('SetLastError', [ERROR_NOT_ENOUGH_MEMORY]);
            return false;
        }
        put(dsa, DSA, 'ITEMS', block);
        put(dsa, DSA, 'CAPACITY', wanted);
        return true;
    };
    /** @param {number} dsa */
    const destroyDsa = dsa=>{
        if (dsa === 0)
        {
            return 0;
        }
        const heap = processHeap();
        const block = get(dsa, DSA, 'ITEMS');
        if (block !== 0)
        {
            kernel('HeapFree', [heap, 0, block]);
        }
        return kernel('HeapFree', [heap, 0, dsa]) ? 1 : 0;
    };
    /**
     * Calls the program's callback with each item until it answers zero; the
     * count is read again each time, as the callback may change the array.
     *
     * @param {(index: number) => number} at @param {() => number} size
     * @param {number} callback @param {number} data
     */
    const enumerate = async(at, size, callback, data)=>{
        const thread = host.callerThread?.();
        if (callback === 0)
        {
            return;
        }
        for (let index = 0; index < size(); index++)
        {
            if (((await call(thread, callback, [at(index), data])) | 0) === 0)
            {
                return;
            }
        }
    };

    /** @param {number} address @param {boolean} wide */
    const stringLength = (address, wide)=>guest.stringByteLength(address, wide, WHOLE)
        / (wide ? 2 : 1);
    /**
     * Str_GetPtrA/W: the string's length with its terminator, or what fitted, terminator counted.
     */
    const strGetPtr = (/** @type {boolean} */ wide)=>({
        /** @param {number[]} args */
        handler: ([source, dest, size])=>{
            const unit = wide ? 2 : 1;
            const cch = size | 0;
            if (wholeAddress(source) === 0)
            {
                if (wholeAddress(dest) !== 0 && cch > 0)
                {
                    guest.fill(dest, 0, unit);
                }
                return 0;
            }
            const length = stringLength(source, wide);
            if (wholeAddress(dest) === 0 || cch <= 0)
            {
                return length + 1;
            }
            const copied = Math.min(length, cch - 1);
            guest.copy(dest, source, copied * unit);
            guest.fill(dest + copied * unit, 0, unit);
            return copied + 1;
        },
    });
    /** Str_SetPtrA/W: the slot holds its own copy of the string, or nothing for NULL. */
    const strSetPtr = (/** @type {boolean} */ wide)=>({
        /** @param {number[]} args */
        handler: ([slot, source])=>{
            const unit = wide ? 2 : 1;
            const old = guest.ptr(slot);
            if (wholeAddress(source) === 0)
            {
                if (old !== 0)
                {
                    kernel('LocalFree', [old]);
                }
                guest.setPtr(slot, 0);
                return 1;
            }
            const bytes = (stringLength(source, wide) + 1) * unit;
            const block = old === 0
                ? wholeAddress(kernel('LocalAlloc', [LMEM_ZEROINIT, bytes]))
                : wholeAddress(kernel('LocalReAlloc', [old, bytes, LMEM_ZEROINIT | LMEM_MOVEABLE]));
            if (block === 0)
            {
                return 0;
            }
            guest.copy(block, source, bytes);
            guest.setPtr(slot, block);
            return 1;
        },
    });

    /** IStream::Read, Write or Seek on the program's stream. @param {unknown} thread */
    const streamOf = thread=>({
        /** @param {number} stm @param {number} method @param {(number | bigint)[]} rest */
        async invoke(stm, method, rest){
            return (await call(thread, guest.method(stm, method), [stm, ...rest])) | 0;
        },
        /** @param {number} stm @param {number} origin @param {number} offset */
        seek(stm, offset, origin, scratch = 0){
            return this.invoke(stm, ISTREAM_SEEK,
                [...pointerWidth(P).quadword(offset), origin, scratch]);
        },
    });
    /** A guest block the stream calls write into, from the process heap. */
    const scratch = (/** @type {number} */ bytes)=>wholeAddress(kernel('HeapAlloc', [processHeap(),
        HEAP_ZERO_MEMORY, bytes]));
    const release = (/** @type {number} */ block)=>kernel('HeapFree', [processHeap(), 0, block]);

    return {
        DPA_Create: { sig: 'HDPA DPA_Create(int cpGrow)',
            handler: (/** @type {number[]} */ [grow])=>createDpa(grow, 0) },

        DPA_CreateEx: { sig: 'HDPA DPA_CreateEx(int cpGrow, HANDLE hheap)',
            handler: (/** @type {number[]} */ [grow, heap])=>
                createDpa(grow, heap) },

        DPA_Destroy: { sig: 'BOOL DPA_Destroy(HDPA hdpa)',
            handler: (/** @type {number[]} */ [dpa])=>
                destroyDpa(wholeAddress(dpa)) },

        /** Room for that many pointers. */
        DPA_Grow: {
            sig: 'BOOL DPA_Grow(HDPA hdpa, int cp)',
            handler: (/** @type {number[]} */ [dpa, slots])=>
                wholeAddress(dpa) !== 0 && reserve(wholeAddress(dpa), slots | 0) ? 1 : 0,
        },

        /** Into hdpaNew, or a new one. */
        DPA_Clone: {
            sig: 'HDPA DPA_Clone(const HDPA hdpaSource, HDPA hdpaNew)',
            handler: (/** @type {number[]} */ [source, into])=>{
                if (wholeAddress(source) === 0)
                {
                    return 0;
                }
                const target = wholeAddress(into)
                    || createDpa(get(source, DPA, 'GROW'),
                        get(source, DPA, 'HEAP'));
                if (target === 0)
                {
                    return 0;
                }
                const values = items(wholeAddress(source));
                if (!reserve(target, values.length))
                {
                    if (wholeAddress(into) === 0)
                    {
                        destroyDpa(target);
                    }
                    return 0;
                }
                writeItems(target, values);
                put(target, DPA, 'COUNT', values.length);
                return target;
            },
        },

        /** NULL past either end. */
        DPA_GetPtr: {
            sig: 'void *DPA_GetPtr(HDPA hdpa, INT_PTR i)',
            handler: (/** @type {number[]} */ [handle, index])=>{
                const dpa = wholeAddress(handle);
                return dpa !== 0 && index >= 0 && index < count(dpa) ? item(dpa, index) : 0;
            },
        },

        DPA_GetPtrIndex: {
            sig: 'int DPA_GetPtrIndex(HDPA hdpa, const void *p)',
            handler: (/** @type {number[]} */ [dpa, pointer])=>
                wholeAddress(dpa) === 0 ? DPA_ERR
                    : items(wholeAddress(dpa)).indexOf(wholeAddress(pointer)),
        },

        /** int DPA_InsertPtr(HDPA hdpa, int i, void *p) - past the end (or DPA_APPEND) appends. */
        DPA_InsertPtr: {
            sig: 'int DPA_InsertPtr(HDPA hdpa, int i, void *p)',
            handler: (/** @type {number[]} */ [dpa, index, pointer])=>
                insert(wholeAddress(dpa), (index | 0) === DPA_APPEND ? 0x7fffffff : index, pointer),
        },

        /** Past the end, the gap is filled with NULL. */
        DPA_SetPtr: {
            sig: 'BOOL DPA_SetPtr(HDPA hdpa, int i, void *p)',
            handler: (/** @type {number[]} */ [handle, index, pointer])=>{
                const dpa = wholeAddress(handle);
                if (dpa === 0 || (index | 0) < 0)
                {
                    return 0;
                }
                if ((index | 0) >= count(dpa))
                {
                    if (!reserve(dpa, (index | 0) + 1))
                    {
                        return 0;
                    }
                    const values = items(dpa);
                    while (values.length <= (index | 0))
                    {
                        values.push(0);
                    }
                    put(dpa, DPA, 'COUNT', values.length);
                    writeItems(dpa, values);
                }
                setItem(dpa, index | 0, wholeAddress(pointer));
                return 1;
            },
        },

        /** The pointer removed, NULL past either end. */
        DPA_DeletePtr: {
            sig: 'void *DPA_DeletePtr(HDPA hdpa, int i)',
            handler: (/** @type {number[]} */ [dpa, index])=>remove(wholeAddress(dpa), index),
        },

        /** Empty, its slots given back. */
        DPA_DeleteAllPtrs: {
            sig: 'BOOL DPA_DeleteAllPtrs(HDPA hdpa)',
            handler: (/** @type {number[]} */ [handle])=>{
                const dpa = wholeAddress(handle);
                if (dpa === 0)
                {
                    return 0;
                }
                const block = ptrs(dpa);
                if (block !== 0)
                {
                    kernel('HeapFree', [get(dpa, DPA, 'HEAP'), 0, block]);
                }
                put(dpa, DPA, 'PTRS', 0);
                put(dpa, DPA, 'CAPACITY', 0);
                put(dpa, DPA, 'COUNT', 0);
                return 1;
            },
        },

        DPA_Sort: {
            sig: 'BOOL DPA_Sort(HDPA hdpa, PFNDPACOMPARE pfnCompare, LPARAM lParam)',
            handler: (/** @type {number[]} */ [dpa, compare, lParam])=>sort(wholeAddress(dpa),
                wholeAddress(compare), lParam),
        },

        /**
         * A linear search from iStart; a sorted array's is binary and from the
         * start, and with DPAS_INSERTBEFORE or DPAS_INSERTAFTER answers where
         * the item would go when it is not there.
         */
        DPA_Search: {
            sig: 'int DPA_Search(HDPA hdpa, void *pFind, int iStart, PFNDPACOMPARE pfnCompare, '
                + 'LPARAM lParam, UINT options)',
            handler: async(/** @type {number[]} */ [handle, find, start, compare, lParam,
                options])=>{
                const thread = host.callerThread?.();
                const dpa = wholeAddress(handle);
                if (dpa === 0 || wholeAddress(compare) === 0)
                {
                    return DPA_ERR;
                }
                const values = items(dpa);
                if (options & DPAS_SORTED)
                {
                    let low = 0;
                    let high = values.length - 1;
                    while (low <= high)
                    {
                        const middle = (low + high) >> 1;
                        const order = (await call(thread, compare,
                            [find, values[middle], lParam])) | 0;
                        if (order === 0)
                        {
                            return middle;
                        }
                        if (order < 0)
                        {
                            high = middle - 1;
                        }
                        else
                        {
                            low = middle + 1;
                        }
                    }
                    return options & (DPAS_INSERTBEFORE | DPAS_INSERTAFTER) ? low : DPA_ERR;
                }
                for (let index = Math.max(0, start | 0); index < values.length; index++)
                {
                    if (((await call(thread, compare, [find, values[index], lParam])) | 0) === 0)
                    {
                        return index;
                    }
                }
                return DPA_ERR;
            },
        },

        /**
         * Both arrays sorted (unless DPAM_SORTED says they are), then walked
         * together from their ends: an item in both is merged (DPAMM_MERGE, its
         * answer replacing the destination's); one only in the destination is
         * deleted under DPAM_INTERSECT or DPAM_NORMAL (DPAMM_DELETE told after);
         * one only in the source is inserted under DPAM_UNION or DPAM_NORMAL
         * (DPAMM_INSERT answering what goes in). A merge or an insertion that
         * answers NULL stops the merge, FALSE.
         */
        DPA_Merge: {
            sig: 'BOOL DPA_Merge(HDPA hdpaDest, HDPA hdpaSrc, DWORD dwFlags, '
                + 'PFNDPACOMPARE pfnCompare, PFNDPAMERGE pfnMerge, LPARAM lParam)',
            handler: async(/** @type {number[]} */ [destHandle, sourceHandle, flags, compare,
                merge, lParam])=>{
                const thread = host.callerThread?.();
                const dest = wholeAddress(destHandle);
                const source = wholeAddress(sourceHandle);
                if (dest === 0 || source === 0 || wholeAddress(compare) === 0
                    || wholeAddress(merge) === 0)
                {
                    return 0;
                }
                if (!(flags & DPAM_SORTED))
                {
                    await sort(dest, wholeAddress(compare), lParam, thread);
                    await sort(source, wholeAddress(compare), lParam, thread);
                }
                const deleting = (flags & (DPAM_INTERSECT | DPAM_NORMAL)) !== 0;
                const inserting = (flags & (DPAM_UNION | DPAM_NORMAL)) !== 0;
                const from = items(source);
                let d = count(dest) - 1;
                let s = from.length - 1;
                while (d >= 0 || s >= 0)
                {
                    const order = d < 0 ? -1 : s < 0 ? 1
                        : (await call(thread, wholeAddress(compare),
                            [item(dest, d), from[s], lParam])) | 0;
                    if (order === 0)
                    {
                        const merged = wholeAddress(await call(thread, wholeAddress(merge),
                            [DPAMM_MERGE, item(dest, d), from[s], lParam]));
                        if (merged === 0)
                        {
                            return 0;
                        }
                        setItem(dest, d, merged);
                        d--;
                        s--;
                    }
                    else if (order > 0)
                    {
                        // Only in the destination.
                        if (deleting)
                        {
                            const removed = remove(dest, d);
                            await call(thread, wholeAddress(merge),
                                [DPAMM_DELETE, removed, 0, lParam]);
                        }
                        d--;
                    }
                    else
                    {
                        // Only in the source: it goes after the destination's item at d.
                        if (inserting)
                        {
                            const added = wholeAddress(await call(thread, wholeAddress(merge),
                                [DPAMM_INSERT, from[s], 0, lParam]));
                            if (added === 0)
                            {
                                return 0;
                            }
                            if (insert(dest, d + 1, added) === DPA_ERR)
                            {
                                return 0;
                            }
                        }
                        s--;
                    }
                }
                return 1;
            },
        },

        DPA_EnumCallback: {
            sig: 'void DPA_EnumCallback(HDPA hdpa, PFNDAENUMCALLBACK pfnCB, void *pData)',
            handler: async(/** @type {number[]} */ [dpa, callback, data])=>{
                if (wholeAddress(dpa) !== 0)
                {
                    await enumerate(index=>item(wholeAddress(dpa), index),
                        ()=>count(wholeAddress(dpa)),
                        wholeAddress(callback), data);
                }
                return 0;
            },
        },

        DPA_DestroyCallback: {
            sig: 'void DPA_DestroyCallback(HDPA hdpa, PFNDAENUMCALLBACK pfnCB, void *pData)',
            handler: async(/** @type {number[]} */ [dpa, callback, data])=>{
                if (wholeAddress(dpa) !== 0)
                {
                    await enumerate(index=>item(wholeAddress(dpa), index),
                        ()=>count(wholeAddress(dpa)),
                        wholeAddress(callback), data);
                    destroyDpa(wholeAddress(dpa));
                }
                return 0;
            },
        },

        /**
         * A header (its size, format 1, the number of items) and then whatever
         * the callback writes for each item, told the item and its place; the
         * header is written again at the end with what was written.
         */
        DPA_SaveStream: {
            sig: 'HRESULT DPA_SaveStream(HDPA hdpa, PFNDPASTREAM pfn, IStream *pstm, '
                + 'void *pvInstData)',
            handler: async(/** @type {number[]} */ [handle, pfn, stm, data])=>{
                const thread = host.callerThread?.();
                const stream = streamOf(thread);
                const dpa = wholeAddress(handle);
                if (dpa === 0 || wholeAddress(pfn) === 0 || wholeAddress(stm) === 0)
                {
                    return E_INVALIDARG;
                }
                const block = scratch(8 + INFO.SIZE + STREAM_HEADER);
                if (block === 0)
                {
                    return E_OUTOFMEMORY;
                }
                const position = block;
                const info = block + 8;
                const header = info + INFO.SIZE;
                try
                {
                    let result = await stream.seek(wholeAddress(stm), 0, STREAM_SEEK_CUR, position);
                    if (result < 0)
                    {
                        return result;
                    }
                    const start = Number(guest.u64(position));
                    result = await stream.invoke(wholeAddress(stm), ISTREAM_WRITE, [header,
                        STREAM_HEADER, 0]);
                    if (result < 0)
                    {
                        return result;
                    }
                    let saved = 0;
                    for (; saved < count(dpa); saved++)
                    {
                        put(info, INFO, 'iPos', saved);
                        put(info, INFO, 'pvItem', item(dpa, saved));
                        result = (await call(thread, wholeAddress(pfn), [info, stm, data])) | 0;
                        if (result < 0)
                        {
                            break;
                        }
                    }
                    await stream.seek(wholeAddress(stm), 0, STREAM_SEEK_CUR, position);
                    const end = Number(guest.u64(position));
                    put(header, HEAD, 'size', end - start);
                    put(header, HEAD, 'format', STREAM_FORMAT);
                    put(header, HEAD, 'count', saved);
                    await stream.seek(wholeAddress(stm), start, STREAM_SEEK_SET);
                    await stream.invoke(wholeAddress(stm), ISTREAM_WRITE, [header, STREAM_HEADER,
                        0]);
                    await stream.seek(wholeAddress(stm), end, STREAM_SEEK_SET);
                    return result < 0 ? result : S_OK;
                }
                finally
                {
                    release(block);
                }
            },
        },

        /**
         * The header DPA_SaveStream writes, and the callback told each place to
         * read an item for. A short header puts the stream back where it was;
         * one of another format is refused, both E_FAIL.
         */
        DPA_LoadStream: {
            sig: 'HRESULT DPA_LoadStream(HDPA *phdpa, PFNDPASTREAM pfn, IStream *pstm, '
                + 'void *pvInstData)',
            handler: async(/** @type {number[]} */ [out, pfn, stm, data])=>{
                const thread = host.callerThread?.();
                const stream = streamOf(thread);
                if (wholeAddress(out) === 0 || wholeAddress(pfn) === 0 || wholeAddress(stm) === 0)
                {
                    return E_INVALIDARG;
                }
                const block = scratch(8 + INFO.SIZE + STREAM_HEADER + 4);
                if (block === 0)
                {
                    return E_OUTOFMEMORY;
                }
                const position = block;
                const info = block + 8;
                const header = info + INFO.SIZE;
                const got = header + STREAM_HEADER;
                try
                {
                    await stream.seek(wholeAddress(stm), 0, STREAM_SEEK_CUR, position);
                    const start = Number(guest.u64(position));
                    let result = await stream.invoke(wholeAddress(stm), ISTREAM_READ, [header,
                        STREAM_HEADER, got]);
                    if (result < 0 || guest.u32(got) < STREAM_HEADER)
                    {
                        await stream.seek(wholeAddress(stm), start, STREAM_SEEK_SET);
                        return result < 0 ? result : E_FAIL;
                    }
                    if (get(header, HEAD, 'format') !== STREAM_FORMAT)
                    {
                        return E_FAIL;
                    }
                    const total = get(header, HEAD, 'count');
                    const dpa = createDpa(Math.max(total, 1), 0);
                    if (dpa === 0 || !reserve(dpa, total))
                    {
                        return E_OUTOFMEMORY;
                    }
                    result = S_OK;
                    let loaded = 0;
                    for (; loaded < total; loaded++)
                    {
                        put(info, INFO, 'iPos', loaded);
                        put(info, INFO, 'pvItem', 0);
                        result = (await call(thread, wholeAddress(pfn), [info, stm, data])) | 0;
                        if (result < 0)
                        {
                            break;
                        }
                        setItem(dpa, loaded, get(info, INFO, 'pvItem'));
                    }
                    put(dpa, DPA, 'COUNT', loaded);
                    guest.setPtr(out, dpa);
                    return result < 0 ? result : S_OK;
                }
                finally
                {
                    release(block);
                }
            },
        },

        DSA_Create: {
            sig: 'HDSA DSA_Create(int cbItem, int cItemGrow)',
            handler: (/** @type {number[]} */ [size, grow])=>{
                if ((size | 0) <= 0)
                {
                    return 0;
                }
                const dsa = wholeAddress(kernel('HeapAlloc', [processHeap(), HEAP_ZERO_MEMORY,
                    DSA.SIZE]));
                if (dsa !== 0)
                {
                    put(dsa, DSA, 'ITEM_SIZE', size | 0);
                    put(dsa, DSA, 'GROW', (grow | 0) > 0 ? grow | 0 : 8);
                }
                return dsa;
            },
        },

        DSA_Destroy: { sig: 'BOOL DSA_Destroy(HDSA hdsa)',
            handler: (/** @type {number[]} */ [dsa])=>
                destroyDsa(wholeAddress(dsa)) },

        /** Copied out. */
        DSA_GetItem: {
            sig: 'BOOL DSA_GetItem(HDSA hdsa, int i, void *pitem)',
            handler: (/** @type {number[]} */ [handle, index, dest])=>{
                const dsa = wholeAddress(handle);
                if (dsa === 0 || wholeAddress(dest) === 0 || (index | 0) < 0
                    || (index | 0) >= dsaCount(dsa))
                {
                    return 0;
                }
                guest.copy(dest, dsaItem(dsa, index | 0), dsaSize(dsa));
                return 1;
            },
        },

        DSA_GetItemPtr: {
            sig: 'void *DSA_GetItemPtr(HDSA hdsa, int i)',
            handler: (/** @type {number[]} */ [handle, index])=>{
                const dsa = wholeAddress(handle);
                return dsa !== 0 && (index | 0) >= 0 && (index | 0) < dsaCount(dsa)
                    ? dsaItem(dsa, index | 0) : 0;
            },
        },

        /** A copy, past the end appended. */
        DSA_InsertItem: {
            sig: 'int DSA_InsertItem(HDSA hdsa, int i, const void *pitem)',
            handler: (/** @type {number[]} */ [handle, index, source])=>{
                const dsa = wholeAddress(handle);
                if (dsa === 0 || (index | 0) < 0 || wholeAddress(source) === 0)
                {
                    return DPA_ERR;
                }
                const n = dsaCount(dsa);
                const at = Math.min(index | 0, n);
                if (!dsaReserve(dsa, n + 1))
                {
                    return DPA_ERR;
                }
                const size = dsaSize(dsa);
                if (at < n)
                {
                    guest.copy(dsaItem(dsa, at + 1), dsaItem(dsa, at), (n - at) * size);
                }
                guest.copy(dsaItem(dsa, at), source, size);
                put(dsa, DSA, 'COUNT', n + 1);
                return at;
            },
        },

        /**
         * Past the end, the array grows to
         * it.
         */
        DSA_SetItem: {
            sig: 'BOOL DSA_SetItem(HDSA hdsa, int i, const void *pitem)',
            handler: (/** @type {number[]} */ [handle, index, source])=>{
                const dsa = wholeAddress(handle);
                if (dsa === 0 || (index | 0) < 0 || wholeAddress(source) === 0)
                {
                    return 0;
                }
                if ((index | 0) >= dsaCount(dsa))
                {
                    if (!dsaReserve(dsa, (index | 0) + 1))
                    {
                        return 0;
                    }
                    put(dsa, DSA, 'COUNT', (index | 0) + 1);
                }
                guest.copy(dsaItem(dsa, index | 0), source, dsaSize(dsa));
                return 1;
            },
        },

        DSA_DeleteItem: {
            sig: 'BOOL DSA_DeleteItem(HDSA hdsa, int i)',
            handler: (/** @type {number[]} */ [handle, index])=>{
                const dsa = wholeAddress(handle);
                const n = dsa === 0 ? 0 : dsaCount(dsa);
                if (dsa === 0 || (index | 0) < 0 || (index | 0) >= n)
                {
                    return 0;
                }
                const size = dsaSize(dsa);
                if ((index | 0) < n - 1)
                {
                    guest.copy(dsaItem(dsa, index | 0), dsaItem(dsa, (index | 0) + 1),
                        (n - 1 - (index | 0)) * size);
                }
                put(dsa, DSA, 'COUNT', n - 1);
                return 1;
            },
        },

        DSA_DeleteAllItems: {
            sig: 'BOOL DSA_DeleteAllItems(HDSA hdsa)',
            handler: (/** @type {number[]} */ [handle])=>{
                const dsa = wholeAddress(handle);
                if (dsa === 0)
                {
                    return 0;
                }
                const block = get(dsa, DSA, 'ITEMS');
                if (block !== 0)
                {
                    kernel('HeapFree', [processHeap(), 0, block]);
                }
                put(dsa, DSA, 'ITEMS', 0);
                put(dsa, DSA, 'CAPACITY', 0);
                put(dsa, DSA, 'COUNT', 0);
                return 1;
            },
        },

        /**
         * Each item's
         * address.
         */
        DSA_EnumCallback: {
            sig: 'void DSA_EnumCallback(HDSA hdsa, PFNDAENUMCALLBACK pfnCB, void *pData)',
            handler: async(/** @type {number[]} */ [dsa, callback, data])=>{
                if (wholeAddress(dsa) !== 0)
                {
                    await enumerate(index=>dsaItem(wholeAddress(dsa), index),
                        ()=>dsaCount(wholeAddress(dsa)),
                        wholeAddress(callback), data);
                }
                return 0;
            },
        },

        DSA_DestroyCallback: {
            sig: 'void DSA_DestroyCallback(HDSA hdsa, PFNDAENUMCALLBACK pfnCB, void *pData)',
            handler: async(/** @type {number[]} */ [dsa, callback, data])=>{
                if (wholeAddress(dsa) !== 0)
                {
                    await enumerate(index=>dsaItem(wholeAddress(dsa), index),
                        ()=>dsaCount(wholeAddress(dsa)),
                        wholeAddress(callback), data);
                    destroyDsa(wholeAddress(dsa));
                }
                return 0;
            },
        },

        /** #71: zeroed, from LocalAlloc as the library's own memory is. */
        '#71': {
            sig: 'LPVOID Alloc(DWORD cb)',
            handler: (/** @type {number[]} */ [bytes])=>wholeAddress(kernel('LocalAlloc', [LMEM_ZEROINIT,
                bytes >>> 0])),
        },

        /** #72: NULL is a new block; the growth zeroed. */
        '#72': {
            sig: 'LPVOID ReAlloc(LPVOID lpSrc, DWORD cb)',
            handler: (/** @type {number[]} */ [block, bytes])=>wholeAddress(wholeAddress(block) === 0
                ? kernel('LocalAlloc', [LMEM_ZEROINIT, bytes >>> 0])
                : kernel('LocalReAlloc', [wholeAddress(block), bytes >>> 0,
                    LMEM_ZEROINIT | LMEM_MOVEABLE])),
        },

        /** #73: NULL is nothing to free, TRUE. */
        '#73': {
            sig: 'BOOL Free(LPVOID lpMem)',
            handler: (/** @type {number[]} */ [block])=>
                wholeAddress(block) === 0
                    || wholeAddress(kernel('LocalFree', [wholeAddress(block)])) === 0 ? 1 : 0,
        },

        /** #74: what the block was asked for. */
        '#74': {
            sig: 'DWORD GetSize(LPVOID lpMem)',
            handler: (/** @type {number[]} */ [block])=>kernel('LocalSize', [wholeAddress(block)]) >>> 0,
        },

        /** #233 */
        '#233': signed('INT Str_GetPtrA(LPCSTR, LPSTR, INT)', strGetPtr(false)),
        /** #234 */
        '#234': signed('BOOL Str_SetPtrA(LPSTR *, LPCSTR)', strSetPtr(false)),
        /** #235 */
        '#235': signed('INT Str_GetPtrW(LPCWSTR, LPWSTR, INT)', strGetPtr(true)),
        /** #236 */
        '#236': signed('BOOL Str_SetPtrW(LPWSTR *, LPCWSTR)', strSetPtr(true)),
    };
}
