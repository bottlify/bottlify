/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * region-hash - the two lanes a region's bytes and words are hashed in, one region at a time: the
 * one who forms it, a summary of it and a record read again all come to the same number.
 */

import { FNV_OFFSET, POSITION_OFFSET } from './hash.js';

/** @param {(address: number) => number} read @param {number} start @param {number} end */
export function mixBytes(read, start, end){
    for (let address = start; address < end; address++)
    {
        mixLanes(read(address));
    }
}

/** @param {number} word */
export function mixWord(word){
    for (let shift = 0; shift < 32; shift += 8)
    {
        mixLanes(word >>> shift & 0xff);
    }
}

/**
 * `hashOfPlan`'s two lanes, FNV-1a's (0, 1) and the positioned one's (2, 3), each as
 * its high and low 16 bits, and the bytes mixed (4): a 32-bit lane held whole passes
 * a small integer's 31 bits, and every step of it was a number made anew where the
 * hashing is not optimised (a Chrome or Electron tab).
 */
const LANES = new Int32Array(5);

export function startLanes(){
    LANES[0] = FNV_OFFSET >>> 16;
    LANES[1] = FNV_OFFSET & 0xffff;
    LANES[2] = POSITION_OFFSET >>> 16;
    LANES[3] = POSITION_OFFSET & 0xffff;
    LANES[4] = 0;
}

/**
 * `fnv1aStep` on lane `at`, in halves: times FNV_PRIME, 2^24 + 0x193, each part
 * under 2^26.
 * @param {number} at @param {number} unit  a byte
 */
function stepLane(at, unit){
    const high = LANES[at];
    const low = LANES[at + 1] ^ unit;
    const lowTimes = low * 0x193;
    LANES[at + 1] = lowTimes & 0xffff;
    LANES[at] = ((lowTimes >>> 16) + high * 0x193 + ((low & 0xff) << 8)) & 0xffff;
}

/** @param {number} byte */
export function mixLanes(byte){
    stepLane(0, byte);
    // `positionStep`: the byte with its place's low byte.
    stepLane(2, byte ^ LANES[4] & 0xff);
    LANES[4] = LANES[4] + 1 & 0x3fffffff;
}

/** @param {number} at @returns {string} */
export function laneText(at){
    return LANES[at].toString(16).padStart(4, '0') + LANES[at + 1].toString(16).padStart(4, '0');
}

/** Whether the lanes are those of a hash's text (`laneText` of the second, then the first): one
 * compared for every region met is made no text for. @param {string} hash @returns {boolean} */
export function lanesAre(hash){
    for (let k = 0; k < 16; k++)
    {
        const digit = LANES[(k >> 2) + 2 & 3] >>> 12 - 4 * (k & 3) & 15;
        if (hash.charCodeAt(k) !== (digit < 10 ? 48 : 87) + digit)
        {
            return false;
        }
    }
    return hash.length === 16;
}

/** The lanes as one number, 52 bits of their 64: what a look is told from a later one by. */
export const lanesNumber = ()=>((LANES[2] << 4 | LANES[0] >>> 12) * 2 ** 32)
    + ((LANES[3] << 16 | LANES[1]) >>> 0);
