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
    /** Lends made ahead of the call that reads them, not begun: a slot, an address, a length each. @type {number[]} */
    const waiting = [];
    /** The lends begun for the call being played, done once it is. @type {number[]} */
    let begun = [];
    /**
     * The waiting lends `[address, address + length)` reaches, begun for this call.
     *
     * @param {number} address @param {number} length
     */
    const beginOver = (address, length)=>{
        for (let at = 0; at < waiting.length;)
        {
            const from = waiting[at + 1];
            const bytes = waiting[at + 2];
            if (address < from + bytes && address + length > from)
            {
                const slot = waiting[at];
                waiting.splice(at, 3);
                lent.push({ address: from, bytes: begin(slot, from, bytes) });
                begun.push(slot);
                continue;
            }
            at += 3;
        }
    };
    /**
     * What the call being played was lent or sent, read there rather than in the
     * RAM: a lend in place or in the stash, or bytes a batch carried.
     *
     * @type {{ address: number, bytes: Uint8Array }[]}
     */
    let lent = [];
    /** Whether a call is being played: what it writes, the recorded one wrote too. */
    let playing = false;
    /** Ranges the call being played reads in place, not lent: an address and a length each. */
    /** @type {number[]} */
    let unlent = [];


    /**
     * The bytes where they lie: a lend's, or the RAM's; null where they lie in
     * neither as one span.
     *
     * @param {number} address @param {number} length
     */
    const inPlace = (address, length)=>{
        if (waiting.length > 0)
        {
            beginOver(address, length);
        }
        // The newest that reaches the range decides: a later lend's bytes are later.
        for (let index = lent.length - 1; index >= 0; index--)
        {
            const one = lent[index];
            if (address < one.address + one.bytes.length && address + length > one.address)
            {
                return address >= one.address && address + length <= one.address
                    + one.bytes.length ? one.bytes.subarray(address - one.address,
                        address - one.address + length) : null;
            }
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
            const take = Math.min(0x1000 - at % 0x1000, length - copied);
            const bytes = inPlace(at, take) ?? pieceOf(at, take);
            if (bytes)
            {
                out.set(bytes, copied);
            }
            copied += take;
        }
        return out;
    };

    /**
     * Bytes within one page that a lend covers only in part: byte by byte.
     *
     * @param {number} address @param {number} length
     */
    const pieceOf = (address, length)=>{
        const out = new Uint8Array(length);
        let found = false;
        for (let index = 0; index < length; index++)
        {
            const byte = inPlace(address + index, 1);
            if (byte)
            {
                out[index] = byte[0];
                found = true;
            }
        }
        if (!found)
        {
            return null;
        }
        return out;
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
            lent.push({ address: at, bytes });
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
            for (let index = 0; index < waiting.length; index += 3)
            {
                if (waiting[index + 1] === at && waiting[index + 2] === length)
                {
                    begin(waiting[index], at, length);
                    done(waiting[index]);
                    waiting.splice(index, 3);
                    break;
                }
            }
            waiting.push(slot, at, length);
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
            unlent.push(at, length);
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
            if (waiting.length > 0)
            {
                beginOver(address, length);
            }
            const end = address + length;
            // Each range that holds the next byte not yet found carries it on.
            for (let at = address, moved = true; moved;)
            {
                moved = false;
                for (const one of lent)
                {
                    const to = one.address + one.bytes.length;
                    if (one.address <= at && to > at)
                    {
                        at = to;
                        moved = true;
                    }
                }
                for (let index = 0; index < unlent.length; index += 2)
                {
                    if (unlent[index] <= at && unlent[index] + unlent[index + 1] > at)
                    {
                        at = unlent[index] + unlent[index + 1];
                        moved = true;
                    }
                }
                if (at >= end)
                {
                    return true;
                }
            }
            return false;
        },
        /** The call played: what it read of the lends given back. */
        unlend(){
            lent = [];
            unlent = [];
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
