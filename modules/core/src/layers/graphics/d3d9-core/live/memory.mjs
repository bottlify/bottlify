/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { WRITTEN_SPANS, pageMarksOf, writtenSpans } from '../../webgpu/internal/changed.js';

/**
 * Memory handed to the worker belongs to a call only until it returns.
 * Keep the actual bytes in Rust storage. A repeated draw may have no lend.
 */
export function storageReads({ guest, watchWrites, tookIn }){
    const storages = new Map();
    const ranges = [];
    const updated = { start: 0, end: 0 };
    let bytes;

    function add(id, address, length, first){
        const watch = watchWrites(address, length);
        if (!watch?.brought || !Number.isSafeInteger(length) || length <= 0)
        {
            throw new Error('D3D9 needs the graphics worker memory watch');
        }
        storages.set(address, { id, watch, length, complete: false,
            dirty: pageMarksOf(address, length, first) });
    }
    function release(owner, id){
        for (const address of owner.storages)
        {
            // The address can be reused before the next Present sweeps this buffer.
            if (storages.get(address)?.id === id)
            {
                storages.delete(address);
            }
        }
    }

    // Consume every range brought for a draw, or just the locked bytes on Unlock.
    // The Rust mirror retains the unchanged bytes between the ranges.
    function gather(id, address, length, offset, size, low, high, status){
        const current = storages.get(address);
        if (current?.id !== id || current.length !== length)
        {
            throw new Error('Unexpected D3D9 buffer storage ' + id);
        }
        const count = current.watch.brought(address, length, ranges);
        let start = length, end = 0, found = 0;
        for (let k = 0; k < count; k += 2)
        {
            const lo = Math.max(low, ranges[k]), hi = Math.min(high, ranges[k+1]);
            if (lo < hi)
            {
                if (lo === 0 && hi === length)
                {
                    current.complete = true;
                }
                if (!current.complete && current.dirty.size)
                {
                    writtenSpans(current, length, lo, hi);
                }
                start = Math.min(start, lo);
                end = Math.max(end, hi);
                ranges[found++] = lo;
                ranges[found++] = hi;
            }
        }
        const n = current.complete ? 0 : writtenSpans(current, length, offset, offset+size);
        for (let k = 0; k < n; k += 2)
        {
            const lo = WRITTEN_SPANS[k], hi = WRITTEN_SPANS[k+1];
            start = Math.min(start, lo);
            end = Math.max(end, hi);
            ranges[found++] = lo;
            ranges[found++] = hi;
        }
        // On the first managed lock the guest can lend just the locked prefix.
        // Once the mirror is complete, the sender supplies changes via handOver
        // and drawsFrom, including fenced writes. A new texture backing store
        // abutting this allocation can otherwise invalidate its last page.
        if (offset === 0 && size === length && current.dirty.size === 0 && found)
        {
            current.complete = true;
        }
        if (status)
        {
            // All lends overlapping this storage were gathered for this
            // synchronous run. A partial mirror can still need other pages.
            status.complete = current.complete;
        }
        updated.start = start;
        updated.end = end;
        return found;
    }
    function copy(address, dst, base, n){
        for (let k = 0; k < n; k += 2)
        {
            const lo = ranges[k], hi = ranges[k+1];
            guest.snapshot(address+lo, hi-lo, dst, base+lo);
        }
    }
    function readBuffer(id, address, offset, size, memory, base, length, status){
        const count = gather(id, address, length, offset, size, 0, length, status);
        if (!count)
        {
            return null;
        }
        if (bytes?.buffer !== memory)
        {
            bytes = new Uint8Array(memory);
        }
        copy(address, bytes, base, count);
        tookIn?.(address, length);
        return updated;
    }
    function attach(probe, owner, id){
        let offset = 0, size = 0;
        let fresh = owner.pool === 1 || owner.pool === 2;
        owner.locked = (at, count, flags)=>{
            if (!(flags & 16))
            {
                offset = fresh ? 0 : at;
                size = fresh ? owner.length : count;
                fresh = false;
            }
        };
        owner.unlocked = ()=>{
            if (!size)
            {
                return;
            }
            const address = owner.base;
            const count = gather(id, address, owner.length, offset, size, offset, offset+size);
            if (count)
            {
                const { start, end } = updated;
                const dst = probe.lock(id, start, end-start, 0, address);
                copy(address, dst, -start, count);
                probe.unlock(id, address);
            }
            size = 0;
        };
    }
    function processed(probe, owner){
        const address = owner?.base;
        const current = storages.get(address);
        if (!current) return false;
        const { id, length } = current;
        // A zero-size dirty query consumes only the ranges of this
        // ProcessVertices call. Keep the gaps of DONOTCOPYDATA untouched.
        const count = gather(id, address, length, 0, 0, 0, length);
        if (!count) return false;
        const { start, end } = updated;
        const dst = probe.lock(id, start, end-start, 0, address);
        try
        {
            copy(address, dst, -start, count);
        }
        finally
        {
            probe.unlock(id, address);
        }
        return true;
    }
    return { add, attach, release, readBuffer, processed };
}
