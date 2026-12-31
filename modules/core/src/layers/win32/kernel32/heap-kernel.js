/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The heap's Rust (`heap-rust/lib.rs`) linked to a run's memory, one instance a thread that has
 * a heap: a kilobyte, compiled where it is asked for.
 */

import { HEAP_32, HEAP_64 } from './heap-kernel.bytes.js';

/**
 * @typedef {{ refill: (kind: number, area: number, most: number) => number,
 *     drain: (area: number, directory: number, from: number, span: number, most: number)
 *         => number }} HeapKernel
 */

/** @type {WeakMap<object, HeapKernel | null>} */
const kernels = new WeakMap();

/** Over a shared memory of either width; null over any other, whose heap is the reference's.
 * @param {WebAssembly.Memory | ArrayBufferLike} memory @returns {HeapKernel | null} */
export function heapKernelOf(memory){
    const known = kernels.get(memory);
    if (known !== undefined)
    {
        return known;
    }
    let made = null;
    if (memory instanceof WebAssembly.Memory && typeof SharedArrayBuffer === 'function'
        && memory.buffer instanceof SharedArrayBuffer)
    {
        made = linked(HEAP_32, memory, 0) ?? linked(HEAP_64, memory, 0n);
    }
    kernels.set(memory, made);
    return made;
}

/** Null where the memory is of the other width: a module says which it takes.
 * @param {Uint8Array} bytes @param {WebAssembly.Memory} memory
 * @param {any} zero  where its statics and its table would be, at that width
 * @returns {HeapKernel | null} */
function linked(bytes, memory, zero){
    try
    {
        const { exports } = new WebAssembly.Instance(new WebAssembly.Module(
            /** @type {BufferSource} */ (bytes)), { env: { memory, __memory_base: zero,
            __table_base: zero } });
        return /** @type {HeapKernel} */ (/** @type {unknown} */ (exports));
    }
    catch (e){
        if (e instanceof WebAssembly.LinkError || e instanceof WebAssembly.CompileError)
        {
            return null;
        }
        throw e;
    }
}
