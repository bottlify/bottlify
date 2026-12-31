/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A pointer of the program as the module takes it, whose words are 32 bits: an offset, which the
 * module only adds to, and the origin it is counted from. Below 4 GiB the origin is zero and the
 * offset the address. Past it the offset is from 64 KiB to twice that, so it is never zero, keeps
 * its alignment, and has room for any range a call may name.
 */

/** The context's word with the origin of the pointer its call was given, in units of 64 KiB. */
export const FAR = 6028;
const UNIT = 0x10000;

/**
 * @param {Uint32Array} words  the context's
 * @param {any} address  a pointer, or what a call takes in its place
 */
export function reach(words, address){
    const origin = address >= 2 ** 32 ? Math.floor(address / UNIT) - 1 : 0;
    words[FAR] = origin;
    return origin === 0 ? address : address - origin * UNIT;
}

/** The address of an offset. @param {number} origin @param {number} offset */
export const farther = (origin, offset)=>origin * UNIT + (offset >>> 0);
