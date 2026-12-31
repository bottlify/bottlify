/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bindDecoder } from './decode-units.js';
import { text32, text64 } from './text-kernel.bytes.js';
import { upcaseUnit } from './text.js';
import { verifyGuestRange } from './port.js';
import { x65599Step } from './hash.js';

/**
 * @typedef {object} Kernel
 * @property {(at: number, bytes: number, width: number) => number} scan
 * @property {(a: number, b: number, size: number, width: number, fold: number) => number} compare
 * @property {(at: number, bytes: number, seed: number, ignore: number) => number} hash
 */

/** @type {WeakMap<WebAssembly.Memory, Kernel>} */
const kernels = new WeakMap();
/** @type {WeakMap<Uint8Array, Kernel>} */
const views = new WeakMap();
/** @type {WebAssembly.Module | undefined} */
let small;
/** @type {WebAssembly.Module | undefined} */
let large;

/**
 * Only RAM views the CPU hands to foldRuns can use the module. Register the
 * replacement view after a grow. The instance follows the memory, not its buffer.
 * @param {WebAssembly.Memory} memory @param {Uint8Array} ram @param {boolean} memory64
 */
export function bindTextMemory(memory, ram, memory64){
    if (!(memory instanceof WebAssembly.Memory) || typeof SharedArrayBuffer !== 'function'
        || !(ram.buffer instanceof SharedArrayBuffer))
    {
        return;
    }
    let kernel = kernels.get(memory);
    if (!kernel)
    {
        const module = memory64 ? large ??= new WebAssembly.Module(text64)
            : small ??= new WebAssembly.Module(text32);
        const instance = new WebAssembly.Instance(module, { run: { memory, upper: upcaseUnit } });
        kernel = /** @type {Kernel} */ (/** @type {unknown} */ (instance.exports));
        kernels.set(memory, kernel);
    }
    views.set(ram, kernel);
    bindDecoder(memory, ram, memory64);
}

/**
 * Whole units in one already validated piece. A split low byte is carried by the caller.
 * @param {Uint8Array} bytes @param {number} from @param {number} length @param {1 | 2} width
 */
export function scanUnits(bytes, from, length, width){
    const kernel = views.get(bytes);
    if (kernel)
    {
        return kernel.scan(bytes.byteOffset + from, length, width);
    }
    for (let i = 0; i < length; i += width)
    {
        if (!bytes[from + i] && (width === 1 || !bytes[from + i + 1]))
        {
            return i;
        }
    }
    return length;
}

/** @param {number} byte */
export const upperByte = byte=>byte >= 97 && byte <= 122 ? byte - 32 : byte;

/**
 * A span in one frame has a single physical address. On fragmented memory
 * the scalar guest reader also handles a split through a UTF-16 unit.
 * @param {import('./port.js').Port} guest
 */
export function countedUnits(guest){
    // A fold lends one frame synchronously. Finish reading both while
    // inside the callbacks. Never retain a physical address between calls.
    let bytes = 0;
    let width = 2;
    let ignore = false;
    let right = 0;
    let start = 0;
    /** @type {Kernel | undefined} */
    let first;

    /** @param {number | null} _result @param {number} offset @param {Uint8Array} ram
     * @param {number} [from] @param {number} [length] */
    function secondPart(_result, offset, ram, from = 0, length = ram.byteLength){
        return !offset && length === bytes && first && first === views.get(ram)
            ? first.compare(start, ram.byteOffset + from, bytes, width, +ignore) : null;
    }

    /** @param {number | null} _result @param {number} offset @param {Uint8Array} ram
     * @param {number} [from] @param {number} [length] */
    function firstPart(_result, offset, ram, from = 0, length = ram.byteLength){
        if (offset || length !== bytes || !(first = views.get(ram)))
        {
            return null;
        }
        try
        {
            start = ram.byteOffset + from;
            return guest.foldRuns(right, bytes, secondPart, null);
        }
        finally
        {
            first = undefined;
            start = 0;
        }
    }

    /** @param {number | null} _result @param {number} offset @param {Uint8Array} ram
     * @param {number} [from] @param {number} [length] */
    function hashPart(_result, offset, ram, from = 0, length = ram.byteLength){
        const kernel = views.get(ram);
        return !offset && length === bytes && kernel
            ? kernel.hash(ram.byteOffset + from, bytes, 0, +ignore) >>> 0 : null;
    }

    /**
     * Lengths in units, including embedded NUL. Validate both full ranges even
     * when they differ at the first unit, or the prefix is shorter.
     * @param {number} left @param {number} count @param {number} second @param {number} other
     * @param {1 | 2} unit @param {boolean} insensitive @param {boolean} [prefix]
     */
    const compare = (left, count, second, other, unit, insensitive, prefix = false)=>{
        width = unit;
        ignore = insensitive;
        right = second;
        const shared = Math.min(count, other);
        const difference = (count - (prefix ? shared : other)) | 0;
        if (count)
        {
            verifyGuestRange(guest, left, count * width);
        }
        if (other)
        {
            verifyGuestRange(guest, right, other * width);
        }
        if (!shared)
        {
            return difference;
        }
        bytes = shared * width;
        const delta = bytes < 2 ** 32 ? guest.foldRuns(left, bytes, firstPart, null) : null;
        if (delta !== null)
        {
            return delta || difference;
        }
        const read = width === 2 ? guest.u16 : guest.u8;
        const upper = width === 2 ? upcaseUnit : upperByte;
        for (let i = 0; i < bytes; i += width)
        {
            const x = read(left + i);
            const y = read(right + i);
            const gap = ignore ? upper(x) - upper(y) : x - y;
            if (gap)
            {
                return gap;
            }
        }
        return difference;
    };

    /** @param {number} address @param {number} count @param {boolean} insensitive */
    const hash = (address, count, insensitive)=>{
        if (!count)
        {
            return 0;
        }
        bytes = count * 2;
        ignore = insensitive;
        const result = guest.foldRuns(address, bytes, hashPart, null);
        if (result !== null)
        {
            return result;
        }
        let value = 0;
        for (let i = 0; i < bytes; i += 2)
        {
            const unit = guest.u16(address + i);
            value = x65599Step(value, ignore ? upcaseUnit(unit) : unit);
        }
        return value;
    };
    return { compare, hash }; // cold: once a process
}
