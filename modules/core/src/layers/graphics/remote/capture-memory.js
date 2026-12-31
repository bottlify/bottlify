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
 * The numbers a read is in a `MEMORY` record: the calls of its batch played before it, its
 * lend, its address and length, and its range's number. A lend made ahead has no range (0): it
 * says what was lent, as the device asks that too.
 */
export const READ_NUMBERS = 5;

/** A read's lend where the range was not lent. */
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
 * @typedef {Pick<ReturnType<typeof import('./in-place.js').createInPlace>, 'take' | 'lastTaken'
 *     | 'ahead' | 'unlend' | 'playing' | 'readU8' | 'readU16' | 'readU32' | 'readBytes'
 *     | 'readInto'
 *     | 'window' | 'foldRuns'>} ReadMemory
 */

/**
 * Whether ranges, a start and an end each in the first `count` numbers, hold all of
 * `[address, address + length)` between them.
 *
 * @param {number[]} ranges @param {number} count @param {number} address
 * @param {number} length
 */
export const coveredBy = (ranges, count, address, length)=>{
    // Each range that holds the next byte not yet found carries it on.
    let at = address;
    for (let moved = true; moved && at < address + length;)
    {
        moved = false;
        for (let k = 0; k < count; k += 2)
        {
            if (ranges[k] <= at && ranges[k + 1] > at)
            {
                at = ranges[k + 1];
                moved = true;
            }
        }
    }
    return at >= address + length;
};

/**
 * What the calls of one batch of a root read, the batch being played.
 *
 * @param {ReturnType<typeof createRanges>} ranges
 * @param {(error: unknown) => void} fail  ends the capture: a read not written down
 */
export function createReads(ranges, fail){
    /** `READ_NUMBERS` each. */
    const items = new NumberList();
    let played = 0;
    /** What is written down since the last call: a start and an end each. @type {number[]} */
    const held = [];
    let heldCount = 0;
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
            // A lend given to the call is looked at alone: a read of its range is the device's to
            // make, and ends those made ahead under it.
            add(lend, address, length, ranges(lend === NOT_LENT ? memory.window(address, length)
                : memory.lastTaken()));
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
            if (!coveredBy(held, heldCount, wholeAddress(signed), length))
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
            const numbers = new Float64Array(1 + items.length);
            numbers[0] = played;
            for (let k = 0; k < items.length; k++)
            {
                numbers[1 + k] = items.at(k);
            }
            return [new Uint8Array(numbers.buffer)];
        },
    };
}

/**
 * `memory` with what is read of it written down first.
 *
 * @template {ReadMemory} M
 * @param {M} memory
 * @param {() => Pick<ReturnType<typeof createReads>, 'keep' | 'ahead' | 'reads' | 'forget'
 *     | 'callPlayed'> | null} readsOf  where, now; null, nowhere
 * @returns {M}
 */
export function readsKept(memory, readsOf){
    /**
     * A reader of `memory`, a range of it or a number of `size` bytes.
     *
     * @template {'readU8' | 'readU16' | 'readU32' | 'readBytes' | 'readInto'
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
        playing(now, name){
            readsOf()?.forget();
            memory.playing(now, name);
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
        // A pitched texture view may span gaps that were never lent or
        // captured. Only the visible bytes are inputs. Validate and read
        // every row, keeping padding zero in the instrumented copy.
        /** @type {ReadMemory['window']} */
        window(address, length, pitch = 0, row = 0, scratch){
            const reads = readsOf();
            if (reads && Number.isSafeInteger(pitch) && Number.isSafeInteger(row)
                && pitch > row && row > 0 && length > row && (length - row) % pitch === 0)
            {
                const result = new Uint8Array(length);
                for (let offset = 0; offset < length; offset += pitch)
                {
                    reads.reads(memory, address + offset, row);
                    memory.readInto(address + offset, row, result, offset);
                }
                return result;
            }
            reads?.reads(memory, address, length);
            return memory.window(address, length, pitch, row, scratch);
        },
        foldRuns: kept('foldRuns'),
    };
}
