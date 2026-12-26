/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** fingerprint - a function told by its bytes, whole or but for those that differ from copy to copy. */

import { FNV_OFFSET, FNV_PRIME, POSITION_OFFSET } from './hash.js';

/**
 * The fingerprint of `length` bytes at `address`: the two FNV lanes a region's
 * hash takes, so a fingerprint collides no more often than a region does.
 *
 * @param {(address: number) => number} read
 * @param {number} address @param {number} length
 */
export const fingerprint = (read, address, length)=>maskedFingerprint(read, address,
    [[0, length]], []);

/**
 * How many bytes of a function's first span its quick key covers: the look a
 * call's target is turned away by before its whole fingerprint is taken.
 */
export const QUICK_BYTES = 16;

/**
 * The fingerprint of a function's code by its spans, `[offset, length]` from `address` in order,
 * the bytes at `masks` (offsets, sorted) read as zeroes: what differs between two copies of one
 * function linked at two places. A byte's position is its offset in the spans taken together.
 *
 * @param {(address: number) => number} read @param {number} address
 * @param {readonly (readonly number[])[]} spans @param {readonly number[]} masks
 */
export function maskedFingerprint(read, address, spans, masks){
    maskedHash(read, address, spans, masks);
    const high = lanes[0] * 0x10000 + lanes[1];
    const low = lanes[2] * 0x10000 + lanes[3];
    return high.toString(16).padStart(8, '0') + low.toString(16).padStart(8, '0');
}

/**
 * The two lanes (`hash.js`), each as its high and low 16 bits: the position lane, then
 * FNV-1a's. A 32-bit lane past 2^30 is no small integer where the engine compresses its
 * pointers (as a browser does), and code not yet optimised boxed it at every byte: a
 * lookup's garbage. In halves every value of a step is a small integer.
 */
export const lanes = [0, 0, 0, 0];
/** FNV's prime is 2^24 + `PRIME_LOW`. */
const PRIME_LOW = FNV_PRIME - (1 << 24);

/** Both lanes at their offsets. */
export function startLanes(){
    lanes[0] = POSITION_OFFSET >>> 16;
    lanes[1] = POSITION_OFFSET & 0xffff;
    lanes[2] = FNV_OFFSET >>> 16;
    lanes[3] = FNV_OFFSET & 0xffff;
}

/**
 * One unit (below 256) into the lane at `at`: `Math.imul(lane ^ unit, FNV_PRIME)`, the
 * prime's 2^24 the low half's low byte moved to the top byte.
 *
 * @param {number} at @param {number} unit
 */
function stepLane(at, unit){
    const low = lanes[at + 1] ^ unit;
    const product = low * PRIME_LOW;
    lanes[at] = lanes[at] * PRIME_LOW + (product >>> 16) + ((low & 0xff) << 8) & 0xffff;
    lanes[at + 1] = product & 0xffff;
}

/** A byte at its place `at` into both lanes (`fnv1aStep`, `positionStep`).
 * @param {number} byte @param {number} at */
export function stepBoth(byte, at){
    stepLane(2, byte);
    stepLane(0, byte ^ at & 0xff);
}

export const EMPTY_MASKS = Object.freeze(/** @type {number[]} */ ([]));

/** Compare the lanes directly to avoid building a string for each candidate.
 * @param {string} hash */
export function matches(hash){
    if (hash.length !== 16)
    {
        return false;
    }
    for (let i = 0; i < 16; i++)
    {
        const digit = lanes[i >>> 2] >>> (12 - (i & 3) * 4) & 15;
        if (hash.charCodeAt(i) !== (digit < 10 ? 48 : 87) + digit)
        {
            return false;
        }
    }
    return true;
}

/**
 * @param {(address: number) => number} read
 * @param {number} address
 * @param {readonly (readonly number[])[] | number} spans  a number for one span at zero
 * @param {readonly number[]} masks
 */
export function maskedHash(read, address, spans, masks){
    startLanes();
    let at = 0;
    let mask = 0;
    let next = masks.at(0);
    const count = typeof spans === 'number' ? 1 : spans.length;
    for (let i = 0; i < count; i++)
    {
        const offset = typeof spans === 'number' ? 0 : spans[i][0];
        const length = typeof spans === 'number' ? spans : spans[i][1];
        for (let k = 0; k < length; k++, at++)
        {
            const where = offset + k;
            while (next !== undefined && next < where)
            {
                mask++;
                next = masks.at(mask);
            }
            stepBoth(next === where ? 0 : read(address + where), at);
        }
    }
}
