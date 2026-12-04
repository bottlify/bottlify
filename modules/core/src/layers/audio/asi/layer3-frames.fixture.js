/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Layer III frames whose syntax is valid and whose content is random, made
 * the same from a seed every time: every version, rate, channel mode and
 * block kind, so a decoder is driven down every path the syntax has. A
 * reference decoder's answers to them are kept beside it
 * (`layer3.fixture.json.gz`, made by `tools/generators/mp3-fixtures.mjs`).
 */

import { parseFrameHeader } from './mp3.js';

/** MPEG-1, MPEG-2 and MPEG-2.5 by their header bits. */
export const VERSIONS = [3, 2, 0];
/** Stereo, joint stereo with each mode extension, and mono. */
export const MODES = [[0, 0], [1, 0], [1, 1], [1, 2], [1, 3], [3, 0]];
/** Long blocks; a stop then a start block; short blocks; mixed blocks. */
export const KINDS = ['long', 'switched', 'short', 'mixed'];

/**
 * Each combination once, but MPEG-2.5's 8 kHz mixed blocks: no reference
 * agrees on where their long part ends (MPEG-2.5 is outside the ISO
 * standards).
 */
export function frameConfigurations(){
    const all = [];
    for (const version of VERSIONS)
    {
        for (const rate of [0, 1, 2])
        {
            for (const [mode, extension] of MODES)
            {
                for (const kind of KINDS)
                {
                    if (!(version === 0 && rate === 2 && kind === 'mixed'))
                    {
                        all.push({ version, rate, mode, extension, kind });
                    }
                }
            }
        }
    }
    return all;
}

/**
 * @typedef {{ version: number, rate: number, mode: number, extension: number, kind: string }}
 *     FrameConfiguration
 */

/**
 * `count` frames of a configuration, from `seed`: the first starts its main
 * data in itself, each later one reaches back by a random amount into the
 * bytes the frames before it left unused, as an encoder's bit reservoir does.
 *
 * @param {FrameConfiguration} c @param {number} seed @param {number} count
 */
export function makeStream(c, seed, count){
    const frames = [];
    let spare = 0;
    for (let index = 0; index < count; index++)
    {
        const reach = Math.min(spare, c.version === 3 ? 511 : 255);
        const reachBack = index === 0 ? 0 : (seed * 7 + index * 13) % (reach + 1);
        const made = makeFrame(c, seed * 31 + index, reachBack, index);
        frames.push(made);
        spare = made.spare;
    }
    return frames;
}

/**
 * One frame of a configuration, from `seed`, its main data beginning
 * `mainBegin` bytes back; `index` is its place in the stream.
 *
 * @param {FrameConfiguration} c @param {number} seed @param {number} [mainBegin]
 * @param {number} [index]
 */
export function makeFrame(c, seed, mainBegin = 0, index = 0){
    let state = seed >>> 0;
    /** @param {number} n */
    const random = n=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % n;
    };
    // Tables 4 and 14 do not exist.
    const table = ()=>{
        for (;;)
        {
            const select = random(32);
            if (select !== 4 && select !== 14)
            {
                return select;
            }
        }
    };
    const lsf = c.version !== 3;
    const bytes = new Uint8Array(1500);
    let bit = 0;
    /** @param {number} value @param {number} count */
    const put = (value, count)=>{
        for (let i = count - 1; i >= 0; i--, bit++)
        {
            if ((value >>> i) & 1)
            {
                bytes[bit >>> 3] |= 0x80 >>> (bit & 7);
            }
        }
    };
    // Sync, version, layer III, no CRC, bit rate index 9, the rate, no padding.
    put(0x7ff, 11);
    put(c.version, 2);
    put(1, 2);
    put(1, 1);
    put(9, 4);
    put(c.rate, 2);
    put(0, 2);
    put(c.mode, 2);
    put(c.extension, 2);
    put(0, 4);
    const header = /** @type {import('./mp3.js').FrameHeader} */ (parseFrameHeader(bytes, 0));
    const channels = c.mode === 3 ? 1 : 2;
    const granules = lsf ? 1 : 2;
    const side = lsf ? (channels === 1 ? 9 : 17) : (channels === 1 ? 17 : 32);
    const mainLength = header.length - 4 - side;
    const share = Math.min(4095, Math.floor((mainBegin + mainLength) * 8 / (granules * channels)));
    put(mainBegin, lsf ? 8 : 9);
    put(0, lsf ? channels : channels === 1 ? 5 : 3);
    if (!lsf)
    {
        for (let ch = 0; ch < channels; ch++)
        {
            put(random(16), 4);
        }
    }
    let used = 0;
    for (let gr = 0; gr < granules; gr++)
    {
        // A stop block then a start block, the order a stream has them in.
        const type = c.kind !== 'switched' ? 2 : (lsf ? index : gr) % 2 === 0 ? 3 : 1;
        for (let ch = 0; ch < channels; ch++)
        {
            const part23 = share - random(200);
            used += part23;
            put(part23, 12);
            put(random(200), 9);
            put(120 + random(60), 8);
            put(random(lsf ? 512 : 16), lsf ? 9 : 4);
            if (c.kind === 'long')
            {
                put(0, 1);
                put(table(), 5);
                put(table(), 5);
                put(table(), 5);
                put(random(16), 4);
                put(random(8), 3);
            }
            else
            {
                put(1, 1);
                put(type, 2);
                put(c.kind === 'mixed' ? 1 : 0, 1);
                put(table(), 5);
                put(table(), 5);
                put(random(8), 3);
                put(random(8), 3);
                put(random(8), 3);
            }
            if (!lsf)
            {
                put(random(2), 1);
            }
            put(random(2), 1);
            put(random(2), 1);
        }
    }
    for (let i = 4 + side; i < header.length; i++)
    {
        bytes[i] = random(256);
    }
    return { frame: bytes.subarray(0, header.length), header,
        spare: mainBegin + mainLength - Math.ceil(used / 8) };
}
