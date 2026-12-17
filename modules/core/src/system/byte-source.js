/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestFields, verifyGuestRange, writeRange } from './port.js';

/**
 * A source used synchronously by a guest API. Resource creation can
 * allocate guest storage before consuming it, so carry the address until
 * the destination is ready. Deferred calls must own the bytes they record.
 */
export class GuestSpan {
    /** @param {import('./port.js').Port} guest @param {number} address @param {number} length */
    constructor(guest, address, length){
        this.guest = guest;
        this.address = address;
        this.length = length;
    }

    /** @param {number} [from] @param {number} [end] */
    subarray(from = 0, end = this.length){
        const low = from < 0 ? Math.max(this.length + from, 0) : Math.min(from, this.length);
        const high = end < 0 ? this.length + end : Math.min(end, this.length);
        return new GuestSpan(this.guest, this.address + low, Math.max(0, high - low));
    }
}

/** @typedef {GuestSpan | Uint8Array} ByteSource */

/**
 * Validate the entire input but keep only its address across an allocation.
 * @param {import('./port.js').Port} guest @param {number} address @param {number} length
 */
export function checkedSpan(guest, address, length){
    verifyGuestRange(guest, address, length);
    return new GuestSpan(guest, address, length);
}

/**
 * Borrow a range only for synchronous use. A fragmented range stays
 * addressable by the consumer without an intermediate byte array.
 *
 * @param {import('./port.js').Port} guest
 * @param {number} address @param {number} length @returns {ByteSource}
 */
export const sourceAt = (guest, address, length)=>guest.contiguous(address, length)
    ?? new GuestSpan(guest, address, length);

/** @param {ByteSource} source @returns {import('./port.js').GuestFields} */
export function sourceFields(source){
    return source instanceof GuestSpan
        ? guestFields(source.guest, source.address, source.length)
        : new DataView(source.buffer, source.byteOffset, source.byteLength);
}

/**
 * Copy the requested part into the destination, truncating a short source
 * as a typed array's subarray would.
 *
 * @param {Uint8Array} into @param {number} at @param {ByteSource} source
 * @param {number} [from] @param {number} [length]
 */
export function putBytes(into, at, source, from = 0, length = source.length - from){
    if (source instanceof GuestSpan)
    {
        const size = Math.min(length, source.length - from);
        if (size > 0)
        {
            source.guest.snapshot(source.address + from, size,
                at === 0 && size === into.length ? into : into.subarray(at, at + size));
        }
    }
    else
    {
        writeRange(into, at, from === 0 && length >= source.length ? source
            : source.subarray(from, from + length));
    }
}

/** Read a single byte within a validated source.
 * @param {ByteSource} source @param {number} at
 */
export function byteOf(source, at){
    if (source instanceof GuestSpan)
    {
        if (at < 0 || at >= source.length)
        {
            throw new RangeError('Outside the guest span');
        }
        return source.guest.u8(source.address + at);
    }
    return source[at];
}

/**
 * Read an integral number of fixed-size pixels, blocks or indices. A complete
 * run is passed in place, the single record crossing a page is carried over.
 * `take` must consume it synchronously without entering the guest.
 *
 * @param {import('./port.js').FoldBytes} fold
 * @param {number} address @param {number} count @param {number} size
 * @param {(bytes: Uint8Array, first: number) => void} take
 * @param {Uint8Array} [scratch] One reusable record for split frames.
 */
export function visitRecords(fold, address, count, size, take, scratch){
    if (scratch && scratch.length !== size)
    {
        throw new RangeError('a split record needs exactly one record of scratch');
    }
    fold(address, count * size, (pending, offset, bytes)=>{
        let at = 0;
        const held = offset % size;
        if (held)
        {
            const carry = /** @type {Uint8Array} */ (pending);
            at = Math.min(size - held, bytes.length);
            writeRange(carry, held, bytes.subarray(0, at));
            if (held + at < size)
            {
                return carry;
            }
            take(carry, (offset - held) / size);
        }
        const end = bytes.length - (bytes.length - at) % size;
        if (end > at)
        {
            const run = at || end !== bytes.length ? bytes.subarray(at, end) : bytes;
            take(run, (offset + at) / size);
        }
        if (end < bytes.length)
        {
            pending ??= new Uint8Array(size);
            writeRange(pending, 0, bytes.subarray(end));
        }
        return pending;
    }, scratch);
}
