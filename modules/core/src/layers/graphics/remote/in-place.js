/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory as a played device reads it: the RAM in place, through the
 * frame table, never a copy. A lend (`lending.js`) is read where it says - in place,
 * or in the stash where the program claimed it first - begun when a read reaches it,
 * done once its call is played; the pages stay held meanwhile (`fence.js`). Its
 * watch answers the pages lent or written (`write-stamps.js`). A PortMemory.
 */

import { wholeAddress } from '../../../system/address.js';
import { writeMade } from '../../../system/port.js';
import { createWriteStamps } from './write-stamps.js';

/**
 * @param {Object} options
 * @param {(address: number, length: number) => Uint8Array | null} options.spanAt  a span of the
 *     RAM where it lies whole (`Borrower.at`), or null
 * @param {(address: number, bytes: Uint8Array) => void} options.forward  what the device
 *     writes outside a call: the program waits on it (pixels read back)
 * @param {(slot: number, address: number, length: number) => Uint8Array} options.begin
 *     a lend's bytes where they lie (`Borrower.begin`)
 * @param {(slot: number) => void} options.done
 */
export function createInPlace({ spanAt, forward, begin, done }){
    const stamps = createWriteStamps();
    /** Lends made ahead of the call that reads them, not begun, by the pages they reach. */
    const waiting = createPageIndex();
    /**
     * The same, by address and length: a lend made again supersedes the one before it.
     *
     * @type {Map<string, Range & { slot: number }>}
     */
    const waitingAt = new Map();
    /** The order lends were made ahead in: a later one is newer. */
    let made = 0;
    /** The lends begun for the call being played, done once it is. @type {number[]} */
    let begun = [];
    /**
     * What the call being played was lent or sent, read there rather than in the
     * RAM: a lend in place or in the stash, or bytes a batch carried. The newest
     * that reaches a range decides, found by the pages it reaches.
     *
     * @type {{ address: number, bytes: Uint8Array }[]}
     */
    let lent = [];
    const lentAt = createPageIndex();
    /** Ranges the call being played reads in place, not lent. */
    const unlent = createPageIndex();
    /** Whether a call is being played: what it writes, the recorded one wrote too. */
    let playing = false;

    /**
     * Bytes lent for this call: the lend's, and where it is in `lent`.
     *
     * @param {number} address @param {Uint8Array} bytes
     */
    const addLent = (address, bytes)=>{
        lentAt.add({ address, length: bytes.length, order: lent.length });
        lent.push({ address, bytes });
    };
    /**
     * The waiting lends `[address, address + length)` reaches, begun for this call in
     * the order they were made.
     *
     * @param {number} address @param {number} length
     */
    const beginOver = (address, length)=>{
        const reached = /** @type {(Range & { slot: number })[]} */ (waiting.overlapping(address,
            length)).sort((a, b)=>a.order - b.order);
        for (const one of reached)
        {
            waiting.remove(one);
            waitingAt.delete(`${one.address}:${one.length}`);
            addLent(one.address, begin(one.slot, one.address, one.length));
            begun.push(one.slot);
        }
    };

    /**
     * The bytes where they lie: a lend's, or the RAM's; null where they lie in
     * neither as one span.
     *
     * @param {number} address @param {number} length
     */
    const inPlace = (address, length)=>{
        if (waiting.size > 0)
        {
            beginOver(address, length);
        }
        const newest = lentAt.overlapping(address, length).reduce((most, one)=>(most && most.order
            > one.order ? most : one), /** @type {Range | null} */ (null));
        if (newest)
        {
            const one = lent[newest.order];
            return address >= one.address && address + length <= one.address
                + one.bytes.length ? one.bytes.subarray(address - one.address,
                    address - one.address + length) : null;
        }
        return spanAt(address, length);
    };

    /**
     * The bytes copied out, a page at a time: what `readBytes` is asked for, and a
     * span that lies nowhere as one - frames not one after another, or a lend the
     * program claimed over part of it, stashed. Zeros where no RAM is.
     *
     * @param {number} address @param {number} length
     */
    const copyOf = (address, length)=>{
        const out = new Uint8Array(length);
        for (let copied = 0; copied < length;)
        {
            const at = address + copied;
            const take = Math.min(PAGE - at % PAGE, length - copied);
            const whole = inPlace(at, take);
            /** @type {[Uint8Array, number][]} */
            const pieces = whole ? [[whole, 0]] : piecesOf(at, take);
            for (const [bytes, offset] of pieces)
            {
                out.set(bytes, copied + offset);
            }
            copied += take;
        }
        return out;
    };

    /**
     * Bytes within one page that lends cover only in part, as views laid in order: the
     * RAM, then each lend over it, oldest first, so the newest decides each byte.
     *
     * @param {number} address @param {number} length
     * @returns {[Uint8Array, number][]}  each view and its offset in the range
     */
    const piecesOf = (address, length)=>{
        const ram = spanAt(address, length);
        /** @type {[Uint8Array, number][]} */
        const pieces = ram ? [[ram, 0]] : [];
        for (const { order } of lentAt.overlapping(address, length).sort((a, b)=>a.order - b.order))
        {
            const one = lent[order];
            const from = Math.max(address, one.address);
            const to = Math.min(address + length, one.address + one.bytes.length);
            pieces.push([one.bytes.subarray(from - one.address, to - one.address), from - address]);
        }
        return pieces;
    };

    /** @param {number} signed @param {number} length */
    const window = (signed, length)=>{
        const address = wholeAddress(signed);
        const bytes = inPlace(address, length);
        if (bytes)
        {
            return bytes;
        }
        return copyOf(address, length);
    };

    /** @param {number} address */
    const byteAt = address=>window(address, 1)[0];

    /**
     * The device's own bytes. During a call the recorded device made the same
     * writes, and what it wrote is what the program was answered: the played
     * device's go nowhere, or a format it fills otherwise (an unused alpha) would
     * change the program's memory under it. Outside a call they are handed on,
     * for the program that waits on them (pixels read back).
     *
     * @param {number} signed @param {Uint8Array} bytes
     */
    const ownWrite = (signed, bytes)=>{
        const address = wholeAddress(signed);
        stamps.mark(address, bytes.length);
        if (!playing)
        {
            forward(address, bytes);
        }
    };
    const scalar = new Uint8Array(4);
    const scalars = [scalar, scalar.subarray(0, 1), scalar.subarray(0, 2), scalar, scalar];
    /** @param {number} address @param {number} value @param {1 | 2 | 4} length */
    const writeScalar = (address, value, length)=>{
        for (let at = 0; at < length; at++)
        {
            scalar[at] = value >>> at * 8;
        }
        ownWrite(address, scalars[length]);
    };

    return {
        /**
         * What the call about to be played reads there and not in the RAM, until
         * it is played (`unlend`): a lend, or bytes a batch carried.
         *
         * @param {number} address @param {Uint8Array} bytes
         */
        lend(address, bytes){
            const at = wholeAddress(address);
            addLent(at, bytes);
            stamps.mark(at, bytes.length);
        },
        /**
         * A lend made ahead of the call that reads it; one of the same range before it
         * is superseded, done unread.
         *
         * @param {number} slot @param {number} address @param {number} length
         */
        ahead(slot, address, length){
            const at = wholeAddress(address);
            const key = `${at}:${length}`;
            const before = waitingAt.get(key);
            if (before)
            {
                begin(before.slot, at, length);
                done(before.slot);
                waiting.remove(before);
                waitingAt.delete(key);
            }
            const one = { slot, address: at, length, order: made++ };
            waiting.add(one);
            waitingAt.set(key, one);
            stamps.mark(at, length);
        },
        /**
         * A range the call about to be played reads in place, not lent: it was fenced.
         * Watched as a lend is: its bytes are new to what the device keeps of them.
         *
         * @param {number} address @param {number} length
         */
        inPlace(address, length){
            const at = wholeAddress(address);
            unlent.add({ address: at, length, order: 0 });
            stamps.mark(at, length);
        },
        /**
         * Whether the call being played was handed all of a range: lent, in pieces or
         * whole, or read in place where it could not be.
         *
         * @param {number} signed @param {number} length
         */
        lentWhole(signed, length){
            const address = wholeAddress(signed);
            if (waiting.size > 0)
            {
                beginOver(address, length);
            }
            const end = address + length;
            let at = address;
            // The ranges that reach it, by where they start: each that holds the next
            // byte not yet found carries it on.
            const reaching = [...lentAt.overlapping(address, length),
                ...unlent.overlapping(address, length)].sort((a, b)=>a.address - b.address);
            for (const one of reaching)
            {
                if (one.address > at)
                {
                    break;
                }
                at = Math.max(at, one.address + one.length);
            }
            return at >= end;
        },
        /** The call played: what it read of the lends given back. */
        unlend(){
            lent = [];
            lentAt.clear();
            unlent.clear();
            for (const slot of begun)
            {
                done(slot);
            }
            begun = [];
        },
        /** @param {boolean} now  whether a call is being played */
        playing(now){
            playing = now;
        },
        readU8: byteAt,
        /** @param {number} address */
        readU16: address=>{
            const bytes = window(address, 2);
            return bytes[0] | bytes[1] << 8;
        },
        /** @param {number} address */
        readU32: address=>{
            const bytes = window(address, 4);
            return (bytes[0] | bytes[1] << 8 | bytes[2] << 16 | bytes[3] << 24) >>> 0;
        },
        /** @param {number} address @param {number} length */
        readBytes: (address, length)=>copyOf(wholeAddress(address), length),
        window,
        writeBytes: ownWrite,
        /** @param {number} address @param {number} value */
        writeU8: (address, value)=>writeScalar(address, value, 1),
        /** @param {number} address @param {number} value */
        writeU16: (address, value)=>writeScalar(address, value, 2),
        /** @param {number} address @param {number} value */
        writeU32: (address, value)=>writeScalar(address, value, 4),
        /** @param {number} address @param {number} value @param {number} length */
        fillBytes: (address, value, length)=>writeMade(ownWrite, wholeAddress(address), length,
            chunk=>void chunk.fill(value)),
        watch: stamps.watch,
    };
}

const PAGE = 4096;

/** @typedef {{ address: number, length: number, order: number }} Range */

/**
 * Ranges found by the pages they reach: what overlaps a range is looked up a page
 * at a time, never by a walk over every range held. A read costs its pages, not
 * the lends outstanding.
 */
function createPageIndex(){
    /** @type {Map<number, Set<Range>>} */
    const pages = new Map();
    let size = 0;
    /**
     * @param {number} address @param {number} length @param {(page: number) => void} visit
     */
    const each = (address, length, visit)=>{
        const last = Math.floor((address + length - 1) / PAGE);
        for (let page = Math.floor(address / PAGE); page <= last; page++)
        {
            visit(page);
        }
    };
    return {
        get size(){
            return size;
        },
        /** @param {Range} range */
        add(range){
            size++;
            each(range.address, range.length, page=>{
                const held = pages.get(page);
                if (held)
                {
                    held.add(range);
                }
                else
                {
                    pages.set(page, new Set([range]));
                }
            });
        },
        /** @param {Range} range */
        remove(range){
            size--;
            each(range.address, range.length, page=>{
                const held = pages.get(page);
                held?.delete(range);
                if (held?.size === 0)
                {
                    pages.delete(page);
                }
            });
        },
        /**
         * The ranges `[address, address + length)` overlaps, each once.
         *
         * @param {number} address @param {number} length
         * @returns {Range[]}
         */
        overlapping(address, length){
            if (size === 0)
            {
                return [];
            }
            const first = Math.floor(address / PAGE);
            if (first === Math.floor((address + length - 1) / PAGE))
            {
                // One page: each range is in its set once.
                return [...pages.get(first) ?? []].filter(range=>address < range.address
                    + range.length && address + length > range.address);
            }
            /** @type {Set<Range>} */
            const found = new Set();
            each(address, length, page=>{
                for (const range of pages.get(page) ?? [])
                {
                    if (address < range.address + range.length && address + length > range.address)
                    {
                        found.add(range);
                    }
                }
            });
            return [...found];
        },
        clear(){
            pages.clear();
            size = 0;
        },
    };
}
