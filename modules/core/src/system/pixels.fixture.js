/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Where the first surface lies: past every address a test's guest has. */
const BASE = 0x10000000;
const PAGE = 0x10000;

/**
 * The memory a test's screen keeps its surfaces in: one, as a run's is, which
 * hands out another buffer each time it grows.
 */
export function pixelMemory(){
    const memory = new WebAssembly.Memory({ initial: 0, maximum: 0x4000, shared: true });
    let next = 0;
    return {
        /** @param {number} bytes */
        allocate(bytes){
            const at = next;
            next += (bytes + 15) & ~15;
            memory.grow(Math.max(0, Math.ceil(next / PAGE) - memory.buffer.byteLength / PAGE));
            return BASE + at;
        },
        memory: {
            /**
             * @param {number} at @param {number} length
             * @returns {Uint8Array | null}
             */
            contiguous: (at, length)=>new Uint8Array(memory.buffer, at - BASE, length),
            /**
             * @param {number} at @param {number} length
             * @param {Uint8Array} into @param {number} [from]
             */
            readInto: (at, length, into, from = 0)=>
                into.set(new Uint8Array(memory.buffer, at - BASE, length), from),
            /** @type {import('./port.js').WriteFrom} */
            writeFrom: (at, bytes, from, length)=>
                new Uint8Array(memory.buffer, at - BASE, length).set(
                    bytes.subarray(from, from + length)),
        },
    };
}
