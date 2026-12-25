/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';

/**
 * @typedef {Object} OleHeap
 * @property {(bytes: number) => number} allocate  The address, or 0 if nothing fits.
 * @property {(address: number) => boolean} free
 * @property {(address: number) => { size: number } | null} block
 * @property {(address: number, bytes: number) => boolean} resize
 *           Whether the block can hold that many bytes where it already is.
 */

/** IID_IMalloc, and the private class the task allocator is registered under. */
const IID_IMALLOC = '{00000002-0000-0000-C000-000000000046}';
const CLSID_TASK_ALLOCATOR = '{7b5b0b8e-1f8c-4b36-9d1c-2a6d4e4b0001}';

/**
 * CoTaskMemRealloc's contract, which IMalloc::Realloc shares: NULL allocates,
 * a size of zero frees and answers NULL, a block that cannot grow in place
 * moves, and on failure the original block is untouched so a caller that
 * kept its pointer still owns its data.
 *
 * @param {OleHeap} heap
 * @param {import('../common/guest.js').Guest} guest
 * @param {number} pointer @param {number} size
 */
export function reallocate(heap, guest, pointer, size){
    const address = wholeAddress(pointer);
    const wanted = size >>> 0;
    if (address === 0)
    {
        return heap.allocate(wanted);
    }
    if (wanted === 0)
    {
        heap.free(address);
        return 0;
    }
    const block = heap.block(address);
    if (!block)
    {
        return 0;
    }
    if (heap.resize(address, wanted))
    {
        return address;
    }
    const moved = heap.allocate(wanted);
    if (moved === 0)
    {
        return 0;
    }
    guest.copy(moved, address, Math.min(block.size, wanted));
    heap.free(address);
    return moved;
}

/**
 * The process's task allocator, CoGetMalloc's: one object for its life, never destroyed by
 * a Release, over the heap CoTaskMemAlloc uses, so memory taken one way is freed the other.
 *
 * @param {{ heap: OleHeap, registry: import('./objects.js').ComRegistry,
 *     vtables: { publish: (object: import('./objects.js').ComObject, iid: string) => number },
 *     guest: import('../common/guest.js').Guest }} deps
 */
export function createTaskAllocator({ heap, registry, vtables, guest }){
    registry.registerClass(CLSID_TASK_ALLOCATOR, ()=>({
        interfaces: [{
            id: IID_IMALLOC,
            methods: [
                { sig: 'LPVOID Alloc(SIZE_T cb)',
                    name: 'Alloc',
                    invoke: (object, [bytes])=>heap.allocate(bytes >>> 0) },
                { sig: 'LPVOID Realloc(void *pv, SIZE_T cb)',
                    name: 'Realloc',
                    invoke: (object, [pointer, size])=>reallocate(heap, guest, pointer, size) },
                { sig: 'VOID Free(void *pv)',
                    name: 'Free', invoke: (object, [pointer])=>{
                        if (pointer !== 0)
                        {
                            heap.free(pointer);
                        }
                        return 0;
                    } },
                { sig: 'SIZE_T GetSize(void *pv)',
                    name: 'GetSize',
                    invoke: (object,
                        [pointer])=>heap.block(pointer)?.size ?? 0xffffffff },
                // 1 when the block is this allocator's, 0 when not: there is
                // one heap, so a block it knows is one it made.
                { sig: 'int DidAlloc(void *pv)',
                    name: 'DidAlloc',
                    invoke: (object, [pointer])=>(heap.block(pointer) ? 1 : 0) },
                { sig: 'VOID HeapMinimize(void)',
                    name: 'HeapMinimize', invoke: ()=>0 },
            ],
        }],
    }));
    let pointer = 0;
    /** @type {import('./objects.js').ComObject | null} */
    let allocator = null;
    return {
        /**
         * The interface pointer, made on first use; 0 when nothing can hold it.
         *
         * Every hand-out carries a reference, because every caller gives one
         * back: a program that asks twice and releases twice would otherwise
         * take the object to zero, and the next caller would be handed the
         * same address with nothing behind it.
         */
        pointer: ()=>{
            if (pointer === 0)
            {
                allocator = registry.create(CLSID_TASK_ALLOCATOR);
                if (!allocator)
                {
                    return 0;
                }
                // The process's own reference, never released: the creation
                // reference is the one the guest was handed and will give back.
                allocator.addRef();
                pointer = vtables.publish(allocator, IID_IMALLOC);
            }
            else
            {
                allocator?.addRef();
            }
            return pointer;
        },
    };
}
