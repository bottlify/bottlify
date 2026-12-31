/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A raw deflate stream unpacked in the run's memory, from its place into its room, by Rust
 * (`inflate-rust/lib.rs`): a platform's `DecompressionStream` answers with an array for each piece,
 * so all that a program loads went through the collector once.
 */

import { INFLATE_32, INFLATE_64 } from './inflate.bytes.js';

/** What the tables take: two of 2048 short codes, 16 counts, 288 symbols and 16 next ones, and 320
 * lengths. */
export const ROOM_BYTES = 2 * (2048 * 4 + (16 + 288) * 2 + 16 * 4) + 320;

/**
 * Over a shared memory of either width. The places are bytes from the memory's start, and `room`
 * is `ROOM_BYTES` of it that nobody else has meanwhile.
 *
 * @param {WebAssembly.Memory} memory
 * @returns {(from: number, packed: number, to: number, length: number, room: number) => number}
 *     how many bytes it made, -1 where it is no deflate or makes more than `length`
 */
export function inflaterOf(memory){
    /** @param {Uint8Array} bytes @param {any} zero */
    const linked = (bytes, zero)=>/** @type {any} */ (new WebAssembly.Instance(
        new WebAssembly.Module(/** @type {BufferSource} */ (bytes)), { env: { memory,
            __memory_base: zero, __table_base: zero } })).exports.inflate;
    try
    {
        const inflate = linked(INFLATE_32, 0);
        return (from, packed, to, length, room)=>inflate(from, packed, to, length, room) | 0;
    }
    catch (e){
        if (!(e instanceof WebAssembly.LinkError))
        {
            throw e;
        }
    }
    // A memory of 64-bit addresses takes bigints: a few a block.
    const inflate = linked(INFLATE_64, 0n);
    return (from, packed, to, length, room)=>Number(BigInt.asIntN(64, inflate(BigInt(from),
        BigInt(packed), BigInt(to), BigInt(length), BigInt(room))));
}
