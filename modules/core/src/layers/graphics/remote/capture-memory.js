/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory the calls of a capture read (`capture.js`): it stands between a played
 * device and its memory (`in-place.js`) and writes down what the device is about to read, from
 * where the device will read it. A lend is written down as the call is given it. A range read
 * in place, or lent ahead of the call, is written down when it is read, as the device reads it:
 * a look any earlier would begin lends the call leaves for a later one.
 *
 * The program sees only time by it: a lend is begun at once, not at its first read, so a store
 * there waits where it would have been given a copy to write past.
 */

import { NumberList } from '../internal/number-list.js';
import { wholeAddress } from '../../../system/address.js';

/**
 * Where a read's fields lie in a `MEMORY` record, and the size of one. A lend made ahead has
 * no `RANGE` (0): it says what was lent, as the device asks that too.
 */
export const ITEM = Object.freeze({ CALL: 0, LEND: 4, ADDRESS: 12, LENGTH: 20, RANGE: 24,
    SIZE: 28 });

/** An `ITEM`'s lend where the range was not lent. */
export const NOT_LENT = -1;

/** The most ranges kept apart: their names are held to the end, some 100 bytes each. */
const RANGES_MOST = 4 << 20;

/** A lane's seed and multiplier each: four, so that ranges named the same are the same. */
const SEEDS = Int32Array.of(0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344);
const MULTIPLIERS = Int32Array.of(0x9e3779b1, 0x85ebca77, 0xc2b2ae3d, 0x27d4eb2f);

/**
 * A name of 128 bits for the first `length` bytes of `words`: too long for two of a capture's
 * ranges to share by chance, so equal ranges are told without the bytes of the first.
 *
 * @param {Int32Array} words  zeros past the bytes, to the end of a word
 * @param {number} length
 */
export const rangeName = (words, length)=>{
    let name = String(length);
    for (let lane = 0; lane < SEEDS.length; lane++)
    {
        const by = MULTIPLIERS[lane];
        let h = SEEDS[lane];
        for (let at = 0; at < length + 3 >>> 2; at++)
        {
            // The high bits folded down at each word: a multiplication carries up alone.
            h = Math.imul(h ^ words[at], by);
            h ^= h >>> 15;
        }
        name += ` ${h}`;
    }
    return name;
};

/**
 * The ranges a capture keeps, each once, by number from 1.
 *
 * @param {(bytes: Uint8Array) => void} put  writes a new one down
 */
export function createRanges(put){
    /** @type {Map<string, number>} */
    const numbers = new Map();
    let words = new Int32Array(1 << 14);
    let bytes = new Uint8Array(words.buffer);
    /** @param {Uint8Array} range  copied before this returns */
    return range=>{
        const { length } = range;
        if (length > bytes.length)
        {
            words = new Int32Array(Math.max(words.length * 2, length + 3 >>> 2));
            bytes = new Uint8Array(words.buffer);
        }
        bytes.set(range);
        bytes.fill(0, length, length + 3 & ~3);
        const name = rangeName(words, length);
        let number = numbers.get(name);
        if (number === undefined)
        {
            if (numbers.size >= RANGES_MOST)
            {
                throw new Error(`more than ${RANGES_MOST} ranges of memory`);
            }
            put(bytes.subarray(0, length));
            number = numbers.size + 1;
            numbers.set(name, number);
        }
        return number;
    };
}

/**
 * A played device's memory, as far as it is read.
 *
 * @typedef {Pick<ReturnType<typeof import('./in-place.js').createInPlace>, 'take' | 'ahead'
 *     | 'unlend' | 'playing' | 'readU8' | 'readU16' | 'readU32' | 'readBytes' | 'readInto'
 *     | 'window' | 'foldRuns'>} ReadMemory
 */

/**
 * What the calls of one batch of a root read, the batch being played.
 *
 * @param {ReturnType<typeof createRanges>} ranges
 * @param {(error: unknown) => void} fail  ends the capture: a read not written down
 */
export function createReads(ranges, fail){
    /** A read's fields in `ITEM`'s order, five numbers each. */
    const items = new NumberList();
    let played = 0;
    /** What is written down since the last call: a start and an end each. @type {number[]} */
    const held = [];
    let heldCount = 0;
    /** @param {number} address @param {number} length */
    const holds = (address, length)=>{
        // Each range that holds the next byte not yet found carries it on.
        let at = address;
        for (let moved = true; moved && at < address + length;)
        {
            moved = false;
            for (let k = 0; k < heldCount; k += 2)
            {
                if (held[k] <= at && held[k + 1] > at)
                {
                    at = held[k + 1];
                    moved = true;
                }
            }
        }
        return at >= address + length;
    };
    /**
     * @param {number} lend @param {number} address @param {number} length
     * @param {number} range
     */
    const add = (lend, address, length, range)=>{
        for (const field of [played, lend, address, length, range])
        {
            items.push(field);
        }
    };
    /**
     * @param {ReadMemory} memory @param {number} lend @param {number} signed
     * @param {number} length
     */
    const keep = (memory, lend, signed, length)=>{
        if (length <= 0)
        {
            return;
        }
        const address = wholeAddress(signed);
        try
        {
            // As the device's own reads look: a lend given to the call is read alone, where a
            // copy (`readInto`) would begin those made ahead under it, for a later call.
            add(lend, address, length, ranges(memory.window(address, length)));
        }
        catch (e){
            fail(e);
        }
        held[heldCount++] = address;
        held[heldCount++] = address + length;
    };
    return {
        keep,
        /**
         * A lend told, made ahead.
         *
         * @param {number} lend @param {number} address @param {number} length
         */
        ahead: (lend, address, length)=>add(lend, wholeAddress(address), length, 0),
        /**
         * A read about to be made: written down where the call's are not.
         *
         * @param {ReadMemory} memory @param {number} signed @param {number} length
         */
        reads(memory, signed, length){
            if (!holds(wholeAddress(signed), length))
            {
                keep(memory, NOT_LENT, signed, length);
            }
        },
        /** What a call was given is its own: the memory may be written after it. */
        forget(){
            heldCount = 0;
        },
        callPlayed(){
            played++;
        },
        /** How many of the batch's calls were played. */
        played: ()=>played,
        /** Another batch begins. */
        begin(){
            items.clear();
            played = 0;
            heldCount = 0;
        },
        /** The `MEMORY` record's bytes. */
        record(){
            const view = new DataView(new ArrayBuffer(4 + items.length / 5 * ITEM.SIZE));
            view.setUint32(0, played, true);
            for (let k = 0, at = 4; k < items.length; k += 5, at += ITEM.SIZE)
            {
                view.setUint32(at + ITEM.CALL, items.at(k), true);
                view.setFloat64(at + ITEM.LEND, items.at(k + 1), true);
                view.setFloat64(at + ITEM.ADDRESS, items.at(k + 2), true);
                view.setUint32(at + ITEM.LENGTH, items.at(k + 3), true);
                view.setUint32(at + ITEM.RANGE, items.at(k + 4), true);
            }
            return [new Uint8Array(view.buffer)];
        },
    };
}

/**
 * `memory` with what is read of it written down first.
 *
 * @template {ReadMemory} M
 * @param {M} memory
 * @param {() => ReturnType<typeof createReads> | null} readsOf  where, now; null, nowhere
 * @returns {M}
 */
export function readsKept(memory, readsOf){
    /**
     * A reader of `memory`, a range of it or a number of `size` bytes.
     *
     * @template {'readU8' | 'readU16' | 'readU32' | 'readBytes' | 'readInto' | 'window'
     *     | 'foldRuns'} K
     * @param {K} name @param {number} [size] @returns {M[K]}
     */
    const kept = (name, size)=>{
        const read = /** @type {(...args: any[]) => any} */ (memory[name]);
        return /** @type {any} */ ((/** @type {any[]} */ ...args)=>{
            readsOf()?.reads(memory, args[0], size ?? args[1]);
            return read(...args);
        });
    };
    return {
        ...memory,
        take(lend, address, length){
            memory.take(lend, address, length);
            // The newest of all: read here, its own bytes alone.
            readsOf()?.keep(memory, lend, address, length);
        },
        ahead(lend, address, length){
            memory.ahead(lend, address, length);
            readsOf()?.ahead(lend, address, length);
        },
        playing(now){
            readsOf()?.forget();
            memory.playing(now);
        },
        unlend(){
            memory.unlend();
            readsOf()?.callPlayed();
        },
        readU8: kept('readU8', 1),
        readU16: kept('readU16', 2),
        readU32: kept('readU32', 4),
        readBytes: kept('readBytes'),
        readInto: kept('readInto'),
        window: kept('window'),
        foldRuns: kept('foldRuns'),
    };
}
