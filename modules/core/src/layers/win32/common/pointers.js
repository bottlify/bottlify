/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A guest pointer's width: 4 bytes in a 32-bit process, 8 in a 64-bit one,
 * and with it every pointer-sized field a handler lays out -- `char **`
 * arrays, a FILE's `_ptr`, a `SIZE_T`, a `DWORD_PTR` mask.
 *
 * A pointer is a number either way, whole up to 2^53: an 8-byte write puts its
 * upper dword in (zero for an address below 4 GiB), an 8-byte read takes it
 * back. This is the codec for a block put together in a buffer before it is
 * written; a single pointer written into guest memory in place goes through
 * the memory layer's `writePointer`, whose rule is the same.
 */

import { lowDword, wholeAddress } from '../../../system/address.js';
import { highOf } from '../../../system/layout.js';

/**
 * @typedef {Object} PointerWidth
 * @property {4 | 8} size
 * @property {(view: DataView, offset: number, value: number) => void} set
 * @property {(view: DataView, offset: number) => number} get
 * @property {(value: number) => Uint8Array} bytes  one pointer, as memory holds it
 * @property {(values: number[]) => Uint8Array} array  the pointers and a null after them
 * @property {(value: number | bigint) => (number | bigint)[]} quadword
 *     A 64-bit integer passed by value -- a LARGE_INTEGER, a REFERENCE_TIME -- as
 *     the arguments of a call the host makes into the guest: two dwords, low
 *     first, in a 32-bit process; one slot, a bigint the bridge writes whole,
 *     in a 64-bit one. Given as two dwords there, it moved every argument after
 *     it one slot on: an IStream::Seek took its origin for the position's out-
 *     pointer and wrote through address 2.
 */

/** @type {Map<number, PointerWidth>} */
const widths = new Map();

/**
 * @param {number} [size]  4 or 8; 4 by default, which is every 32-bit host's
 * @returns {PointerWidth}
 */
export function pointerWidth(size = 4){
    const known = widths.get(size);
    if (known)
    {
        return known;
    }
    if (size !== 4 && size !== 8)
    {
        throw new RangeError(`a pointer is 4 or 8 bytes, not ${size}`);
    }
    /** @type {(view: DataView, offset: number, value: number) => void} */
    const set = size === 8
        ? (view, offset, value)=>{
            view.setUint32(offset, value < 0 ? value >>> 0 : value % 2 ** 32, true);
            view.setUint32(offset + 4, highOf(value, 'ptr'), true);
        }
        : (view, offset, value)=>view.setUint32(offset, value >>> 0, true);
    /** @type {(view: DataView, offset: number) => number} */
    const get = size === 8
        ? (view, offset)=>view.getUint32(offset, true) + view.getUint32(offset + 4, true) * 2 ** 32
        : (view, offset)=>view.getUint32(offset, true);
    /** @type {PointerWidth} */
    const width = {
        size,
        set,
        get,
        bytes: value=>{
            const bytes = new Uint8Array(size);
            set(new DataView(bytes.buffer), 0, value);
            return bytes;
        },
        array: values=>{
            const bytes = new Uint8Array((values.length + 1) * size);
            const view = new DataView(bytes.buffer);
            values.forEach((value, index)=>set(view, index * size, value));
            return bytes;
        },
        quadword: value=>{
            const whole = BigInt.asUintN(64,
                typeof value === 'bigint' ? value : BigInt(Math.trunc(value)));
            return size === 8 ? [whole]
                : [Number(whole & 0xffffffffn), Number(whole >> 32n)];
        },
    };
    widths.set(size, width);
    return width;
}

/** The highest address a program may hold on 32-bit Windows, or one not large-address aware. */
const LOW_USER_TOP = 0x7ffeffff;

/**
 * The highest address a process's program may hold, as GetSystemInfo's
 * lpMaximumApplicationAddress and SystemBasicInformation's
 * MaximumUserModeAddress say it: the last byte below the 64 KiB Windows keeps
 * off the top of the user space, its top here being where the process's arena
 * ends - 0xFFFEFFFF for a 4 GiB process, as a large-address-aware program gets
 * on 64-bit Windows - and never below the 32-bit 0x7FFEFFFF.
 *
 * @param {number} top  where the process's memory ends
 */
export const highestUserAddress = top=>Math.max(LOW_USER_TOP, top - 0x10001);

export { lowDword, wholeAddress };

/** Whether a pointer-sized integer handed whole is more than a dword says. @param {any} value */
const pastDword = value=>typeof value === 'bigint' || Math.abs(value) >= 2 ** 32;

/**
 * A count the bridge hands whole (a UINT_PTR of bytes), unsigned: one past a dword is the largest
 * there is, which nothing here has, never its low half.
 *
 * @param {number | bigint} value
 */
export const countOf = value=>(pastDword(value) ? 0xffffffff : lowDword(value));

/**
 * A size the bridge hands whole (`wholeSizes`), as a number: unsigned, one past 2^53 near enough.
 *
 * @param {number | bigint} value
 */
export const sizeOf = value=>wholeAddress(Number(value));

/**
 * A pointer-sized integer of the program's own at `at`, unsigned and whole.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 */
export const numberAt = (guest, at)=>(guest.pointerSize === 8 ? guest.u64(at) : guest.u32(at));

/** A pointer-sized integer's two dwords, the low one first. @param {number | bigint} value */
export const halvesOf = value=>[lowDword(value),
    Number(BigInt.asUintN(64, BigInt(value)) >> 32n)];

/**
 * A LONG_PTR a program gave, as an export answers it to that program: a dword is widened by its
 * sign on the way out, so a number its dword does not say goes as a bigint.
 *
 * @param {number | bigint} value
 */
export const wholeNumber = value=>(value === (lowDword(value) | 0) ? value : BigInt(value));
