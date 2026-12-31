/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A heap's small blocks over a shared memory laid out as a run's is: the program's arena and
 * the rows' room in one buffer. What `heap-kernel.itest.js` and its second thread stand on.
 */

import { createHeapAllocator } from './heap.js';
import { createGuestHeap } from './guest-heap.js';

export const BASE = 0x10000000;
export const SIZE = 0x800000;
/** Where the arena lies in the memory. */
export const ARENA_AT = 0x100000;
const PAGES = 512;

/** Where an address of the arena lies. @param {number} address */
export function placeOf(address){
    if (!(address >= BASE && address < BASE + SIZE))
    {
        throw new Error(`0x${address.toString(16)} is not in the arena`);
    }
    return address - BASE + ARENA_AT;
}

/**
 * @param {boolean} kernel  by the Rust, or the reference alone @param {number} alignment
 * @param {boolean} [wide]  a memory of 64-bit addresses
 */
export function heapWorld(kernel, alignment, wide = false){
    const memory = new WebAssembly.Memory(/** @type {any} */ (wide
        ? { address: 'i64', initial: BigInt(PAGES), maximum: BigInt(PAGES), shared: true }
        : { initial: PAGES, maximum: PAGES, shared: true }));
    const bytes = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    const words = new Int32Array(memory.buffer);
    let end = ARENA_AT + SIZE;
    /** What is placed, and what was given back, by size. @type {Map<number, number>} */
    const placed = new Map();
    /** @type {Map<number, number[]>} */
    const spare = new Map();
    const run = {
        memory,
        /** @param {number} asked */
        place(asked){
            const size = Math.ceil(asked / 8) * 8;
            const at = spare.get(size)?.pop() ?? (end += size) - size;
            if (end > bytes.length)
            {
                throw new Error('the fixture has no more room');
            }
            placed.set(at, size);
            // Never zeros a caller may count on.
            bytes.fill(0xaa, at, at + size);
            return at;
        },
        /** @param {number} at */
        give(at){
            const size = placed.get(at);
            if (size === undefined)
            {
                throw new Error('given back twice');
            }
            placed.delete(at);
            spare.has(size) ? spare.get(size)?.push(at) : spare.set(size, [at]);
        },
    };
    const guest = {
        readU16: (/** @type {number} */ at)=>view.getUint16(placeOf(at), true),
        readU32: (/** @type {number} */ at)=>view.getUint32(placeOf(at), true),
        writeU16: (/** @type {number} */ at, /** @type {number} */ value)=>
            view.setUint16(placeOf(at), value, true),
        writeU32: (/** @type {number} */ at, /** @type {number} */ value)=>
            view.setUint32(placeOf(at), value, true),
        readBytes: (/** @type {number} */ at, /** @type {number} */ length)=>
            bytes.slice(placeOf(at), placeOf(at) + length),
        writeBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ from)=>
            bytes.set(from, placeOf(at)),
        copyBytes: (/** @type {number} */ to, /** @type {number} */ from,
            /** @type {number} */ length)=>
            void bytes.copyWithin(placeOf(to), placeOf(from), placeOf(from) + length),
        fillBytes: (/** @type {number} */ at, /** @type {number} */ value,
            /** @type {number} */ length)=>
            void bytes.fill(value, placeOf(at), placeOf(at) + length),
        compareExchangeU32: (/** @type {number} */ at, /** @type {number} */ expected,
            /** @type {number} */ value)=>
            Atomics.compareExchange(words, placeOf(at) / 4, expected, value) >>> 0,
        wordToWrite: (/** @type {number} */ at)=>placeOf(at) / 4,
        adopt(){},
    };
    const allocator = createHeapAllocator({ base: BASE, size: SIZE, alignment });
    const small = createGuestHeap({ allocator, arena: { base: BASE, size: SIZE },
        memory: guest, alignment, run, kernel });
    return { memory, bytes, guest, small, heap: small.wrap(), rows: placed };
}
