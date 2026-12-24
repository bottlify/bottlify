/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * For the tests: a stand-in for guest memory given the memory layer's pointer
 * reader and writer (`readPointer`, `writePointer`), made of whatever dword or
 * byte access the stand-in already has, by the same rule the layer keeps - a
 * pointer of 4 or 8 bytes, whole, its upper dword the value's own. A seam
 * reads and writes every pointer through those two, so a test's memory needs
 * them as the product's facades have them. A stand-in that keeps no writer
 * account is given the layer's answer for a name it does not attribute (-1).
 * It is given the guest memory port over the same access too: `port(size)`
 * as the memory layer's api answers it, and `guest`, the port at
 * `pointerSize`, as the product's facades carry it; its fill and atomic
 * operations are the stand-in's own where it has them. `portOver` and
 * `portThrough` are that port over a test's bytes, or through a machine's
 * reads and writes, any of the access replaced: a read counted, a swap raced.
 */

import { createPort } from '../../system/port.js';
import { markGuest } from '../../system/buffers.js';
import { wholeAddress } from '../../system/address.js';

/** Words that are NaNs as floats, quiet of both signs, all ones and a signalling one: what a
 *  copy through a number spoils. */
export const NAN_BITS = Object.freeze([0x7fc00000, 0xffc00000, 0xffffffff, 0x7f800001]);

/**
 * @template {Record<string, any>} M
 * @param {M} memory  with readU32/writeU32, readMemory/writeMemory or readBytes/writeBytes
 * @param {4 | 8} [pointerSize]
 * @returns {M & { readPointer: (address: number, bytes: 4 | 8) => number,
 *     writePointer: (address: number, value: number, bytes: 4 | 8) => void,
 *     writer: (name: string) => number, guest: import('../../system/port.js').Port,
 *     port: (size?: 4 | 8) => import('../../system/port.js').Port }}
 */
export function withPointers(memory, pointerSize = 4){
    /** @param {number} address @param {number} length */
    const read = (address, length)=>(memory.readMemory ?? memory.readBytes)
        .call(memory, address, length);
    /** @param {number} address @param {Uint8Array} bytes */
    const write = (address, bytes)=>(memory.writeMemory ?? memory.writeBytes)
        .call(memory, address, bytes);
    /** @param {number} address */
    const readDword = address=>(typeof memory.readU32 === 'function'
        ? memory.readU32(address) >>> 0
        : new DataView(read(address, 4).slice().buffer).getUint32(0, true));
    /** @param {number} address @param {number} value */
    const writeDword = (address, value)=>{
        if (typeof memory.writeU32 === 'function')
        {
            memory.writeU32(address, value >>> 0);
            return;
        }
        const bytes = new Uint8Array(4);
        new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
        write(address, bytes);
    };
    // Looked up at each call: a test may hand the memory its window after this;
    // `memory.window` is this function itself once assigned below.
    /** @param {number} address @param {number} length */
    const window = (address, length)=>(memory.windowMemory
        ?? (memory.window === window ? undefined : memory.window) ?? read)
        .call(memory, address, length);
    /** @type {import('../../system/port.js').PortMemory} */
    const access = {
        readU8: address=>window(address, 1)[0],
        readU16: address=>{
            const bytes = window(address, 2);
            return bytes[0] | bytes[1] << 8;
        },
        readU32: readDword,
        writeU8: (address, value)=>write(address, Uint8Array.of(value)),
        writeU16: (address, value)=>write(address, Uint8Array.of(value, value >>> 8)),
        writeU32: writeDword,
        // A readBytes is a copy already; a readMemory may hand the bytes in place.
        readBytes: memory.readBytes ?? ((address, length)=>read(address, length).slice()),
        window,
        writeBytes: write,
        fillBytes: memory.fillMemory ?? memory.fillBytes
            ?? ((address, value, length)=>write(address, new Uint8Array(length).fill(value))),
        ...memory.readU32sInto ? { readU32sInto: memory.readU32sInto } : {},
        ...memory.readF32sInto ? { readF32sInto: memory.readF32sInto } : {},
        ...memory.readInto ? { readInto: memory.readInto } : {},
        ...memory.loadU32 ? { loadU32: memory.loadU32 } : {},
        ...memory.placedWords ? { placedWords: memory.placedWords } : {},
        ...memory.compareExchangeU32 ? { compareExchangeU32: memory.compareExchangeU32 } : {},
    };
    /** @type {Record<number, import('../../system/port.js').Port>} */
    const ports = {};
    /** @param {4 | 8} [size] */
    const port = (size = 4)=>(ports[size] ??= createPort(access, size));
    return Object.assign(memory, {
        guest: port(pointerSize),
        port,
        // The bytes in place, as the memory layer's own `window` answers them.
        window: memory.window ?? window,
        writer: memory.writer ?? (()=>-1),
        /** @param {number} address @param {4 | 8} bytes */
        readPointer: (address, bytes)=>(bytes === 8
            ? readDword(address) + readDword(address + 4) * 2 ** 32 : readDword(address)),
        /** @param {number} address @param {number} value @param {4 | 8} bytes */
        writePointer: (address, value, bytes)=>{
            const whole = wholeAddress(value);
            writeDword(address, whole % 2 ** 32);
            if (bytes === 8)
            {
                writeDword(address + 4, Math.floor(whole / 2 ** 32));
            }
        },
    });
}

/** @typedef {Partial<import('../../system/port.js').PortMemory>} Access */

/**
 * The port over a test's bytes, the first at address `base`.
 *
 * @param {Uint8Array} bytes @param {Access} [overrides] @param {4 | 8} [pointerSize]
 * @param {number} [base]
 */
export function portOver(bytes, overrides = {}, pointerSize = 4, base = 0){
    markGuest(bytes.buffer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return withPointers({
        readU32: (/** @type {number} */ address)=>view.getUint32(address - base, true),
        writeU32: (/** @type {number} */ address, /** @type {number} */ value)=>
            view.setUint32(address - base, value >>> 0, true),
        readBytes: (/** @type {number} */ address, /** @type {number} */ length)=>
            bytes.slice(address - base, address - base + length),
        window: (/** @type {number} */ address, /** @type {number} */ length)=>
            bytes.subarray(address - base, address - base + length),
        writeBytes: (/** @type {number} */ address, /** @type {Uint8Array} */ data)=>
            bytes.set(data, address - base),
        // As the engine's memory copies (`cork-host.js` readInto), not a page at a time;
        // a test that watches the windows read has its own.
        ...overrides.window ? {} : {
            readInto: (/** @type {number} */ address, /** @type {number} */ length,
                /** @type {Uint8Array} */ into, /** @type {number} */ at = 0)=>
            {
                into.set(bytes.subarray(address - base, address - base + length), at);
                return length;
            },
        },
        fillBytes: (/** @type {number} */ address, /** @type {number} */ value,
            /** @type {number} */ length)=>void bytes.fill(value, address - base,
            address - base + length),
        ...overrides,
    }, pointerSize).guest;
}

/**
 * The port through a machine's reads (the bytes where they lie) and writes.
 *
 * @param {(address: number, length: number) => Uint8Array} read
 * @param {(address: number, bytes: Uint8Array) => void} write
 * @param {Access} [overrides] @param {4 | 8} [pointerSize]
 */
export function portThrough(read, write, overrides = {}, pointerSize = 4){
    return withPointers({ readBytes: read, window: read, writeBytes: write, ...overrides },
        pointerSize).guest;
}
