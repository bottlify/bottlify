/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { drawReads } from '../../remote/draw-reads.js';
import { WRITTEN_SPANS, unsentOf, writtenSpans } from '../../webgpu/internal/changed.js';

/**
 * Memory handed to the worker belongs to a call only until it returns.
 * Keep the actual bytes in Rust storage. A repeated draw may have no lend.
 */
export function storageReads(/** @type {any} */ { guest, watchWrites, tookIn, whereLies }){
    const storages = new Map();
    /** @type {any[]} */
    const ranges = [];
    const updated = { start: 0, end: 0 };
    /** @type {any} */
    let bytes;

    /** The core's memory whole, one view while it does not grow. @param {ArrayBufferLike} memory */
    function wholeOf(memory){
        return bytes?.buffer === memory ? bytes : bytes = new Uint8Array(memory);
    }
    /** @param {number} id @param {number} address @param {number} length @param {boolean} first
     * @param {boolean} [dynamic]  the program may write it while it is drawn from */
    function add(id, address, length, first, dynamic = false){
        const watch = watchWrites(address, length);
        if (!watch?.brought || !Number.isSafeInteger(length) || length <= 0)
        {
            throw new Error('D3D9 needs the graphics worker memory watch');
        }
        storages.set(address, { id, watch, length, dynamic, complete: false,
            dirty: unsentOf(watch, address, length, first) });
    }
    /** @param {any} owner @param {number} id */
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

    /**
     * Consume every range brought for a draw, or just the locked bytes on Unlock.
     * The Rust mirror retains the unchanged bytes between the ranges.
     *
     * @param {number} id @param {number} address @param {number} length @param {number} offset
     * @param {number} size @param {number} low @param {number} high @param {any} [status]
     */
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
                    writtenSpans(current, lo, hi);
                }
                start = Math.min(start, lo);
                end = Math.max(end, hi);
                ranges[found++] = lo;
                ranges[found++] = hi;
            }
        }
        const n = current.complete ? 0 : writtenSpans(current, offset, offset+size);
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
    /**
     * One range brought into its mirror. A reader that lends its room (`readStatus` in
     * adapter.mjs) is told by `updated` of what differs alone.
     *
     * @param {number} from @param {number} count @param {any} dst @param {number} base
     * @param {number} lo @param {any} reader
     */
    function put(from, count, dst, base, lo, reader){
        if (!reader?.merge)
        {
            guest.snapshot(from, count, dst, base + lo);
            return;
        }
        for (let at = 0; at < count; at += reader.room)
        {
            const n = Math.min(reader.room, count - at);
            guest.snapshot(from + at, n, dst, reader.at);
            const first = reader.merge(base + lo + at, reader.at, n);
            if (first >= 0)
            {
                updated.start = Math.min(updated.start, lo + at + first);
                updated.end = Math.max(updated.end, lo + at + reader.end());
            }
        }
    }
    /** @param {number} address @param {any} dst @param {number} base @param {number} n
     * @param {any} [reader] */
    function copy(address, dst, base, n, reader){
        if (reader?.merge)
        {
            updated.start = Infinity;
            updated.end = 0;
        }
        // The borrower resolves each byte to its newest lend. Overlapping spans can be
        // read together, but a gap might already belong to a later call.
        let lo = ranges[0], hi = ranges[1];
        for (let k = 2; k < n; k += 2)
        {
            const from = ranges[k], to = ranges[k + 1];
            if (from < hi && to > lo)
            {
                lo = Math.min(lo, from);
                hi = Math.max(hi, to);
            }
            else
            {
                put(address + lo, hi - lo, dst, base, lo, reader);
                lo = from;
                hi = to;
            }
        }
        put(address + lo, hi - lo, dst, base, lo, reader);
    }
    /**
     * @param {number} id @param {number} address @param {number} offset @param {any} size
     * @param {any} memory @param {any} base @param {number} length @param {any} [status]
     */
    function readBuffer(id, address, offset, size, memory, base, length, status){
        const count = gather(id, address, length, offset, size, 0, length, status);
        if (count)
        {
            copy(address, wholeOf(memory), base, count, status);
            tookIn?.(address, length);
        }
        if (drawReads.on && whereLies && storages.get(address).dynamic)
        {
            drawReads.compare(whereLies(address + offset, size), wholeOf(memory), base + offset,
                size, offset, length);
            // Each draw asks for its own bytes then.
            status.complete = false;
        }
        return count === 0 || updated.end === 0 ? null : updated;
    }
    /** What was gathered, into a buffer's mirror.
     * @param {any} probe @param {number} id @param {number} address @param {number} count */
    function bring(probe, id, address, count){
        const { start, end } = updated;
        const at = probe.lockedAt(id, start, end - start, address);
        try
        {
            copy(address, wholeOf(probe.memory), at - start, count);
        }
        finally
        {
            probe.unlock(id, address);
        }
    }
    /** @param {any} probe @param {any} owner @param {number} id */
    function attach(probe, owner, id){
        let offset = 0, size = 0;
        let fresh = owner.pool === 1 || owner.pool === 2;
        owner.locked = (/** @type {number} */ at, /** @type {number} */ count, /** @type {number} */ flags)=>{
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
                bring(probe, id, address, count);
            }
            size = 0;
        };
    }
    /** @param {any} probe @param {any} owner */
    function processed(probe, owner){
        const address = owner?.base;
        const current = storages.get(address);
        if (!current)
        {
            return false;
        }
        const { id, length } = current;
        // A zero-size dirty query consumes only the ranges of this
        // ProcessVertices call. Keep the gaps of DONOTCOPYDATA untouched.
        const count = gather(id, address, length, 0, 0, 0, length);
        if (!count)
        {
            return false;
        }
        bring(probe, id, address, count);
        return true;
    }
    return { add, attach, release, readBuffer, processed };
}
