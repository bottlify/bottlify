/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * @typedef {Object} BlockHeap
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [free]
 * @property {(address: number) => void} [release]  window and control hosts
 */

/**
 * Transfer from an address in the same process, or from the owner's storage.
 * Never reopen an address as a borrowed buffer before the destination write.
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 * @param {number | Uint8Array} source @param {number} length @param {number} [offset]
 */
export function putBlock(guest, at, source, length, offset = 0){
    if (typeof source === 'number')
    {
        guest.copy(at, source + offset, length);
    }
    else
    {
        guest.setBytes(at, offset === 0 && length === source.length
            ? source : source.subarray(offset, offset + length));
    }
}

/**
 * Until the transfer succeeds, the block belongs to this function. Do not
 * acquire it from a host that cannot take it back.
 * @param {import('./guest.js').Guest} guest @param {BlockHeap} heap
 * @param {number | Uint8Array} source @param {number} length
 */
function keep(guest, heap, source, length){
    const free = heap.free ?? heap.release;
    if (!heap.allocate || !free)
    {
        return 0;
    }
    const at = heap.allocate(Math.max(length, 1));
    if (at === 0 || length === 0)
    {
        return at;
    }
    try
    {
        putBlock(guest, at, source, length);
        return at;
    }
    catch (e){
        free.call(heap, at);
        throw e;
    }
}

/**
 * A block a library keeps past the call that handed it lives in the process's
 * heap, as Windows keeps a DLL's state: copied there once, guest to guest, and
 * read by address each time it is used, so no host buffer holds
 * the program's bytes a second time. Its owner frees it when it goes.
 *
 * @param {import('./guest.js').Guest} guest
 * @param {BlockHeap} heap
 * @param {number} from @param {number} length
 * @returns {number} the block, 0 where the heap had no room
 */
export function keepBlock(guest, heap, from, length){
    return keep(guest, heap, from, length);
}

/**
 * Bytes a library made itself (a parsed file, a list it builds) put where its
 * kept blocks live, so a library keeps one kind of block whatever made it.
 *
 * @param {import('./guest.js').Guest} guest
 * @param {BlockHeap} heap
 * @param {Uint8Array} bytes
 * @returns {number} the block, 0 where the heap had no room
 */
export function keepBytes(guest, heap, bytes){
    return keep(guest, heap, bytes, bytes.length);
}

/**
 * An already allocated guest block is borrowed until the callback settles.
 * Keep synchronous calls synchronous. A zero address means there is no loan.
 * @param {{ release?: (address: number) => void }} host @param {number} address
 * @template T
 * @param {() => T | PromiseLike<T>} use
 * @returns {T | Promise<T>}
 */
export function withGuestBlock(host, address, use){
    let result;
    try
    {
        result = use();
        if (typeof (/** @type {any} */ (result))?.then === 'function')
        {
            const done = Promise.resolve(result);
            return address ? done.finally(()=>host.release?.(address)) : done;
        }
    }
    catch (e){
        if (address)
        {
            host.release?.(address);
        }
        throw e;
    }
    if (address)
    {
        host.release?.(address);
    }
    return /** @type {T} */ (result);
}
