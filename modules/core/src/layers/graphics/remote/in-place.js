/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory as a played device reads it: the RAM in place, through the
 * frame table, never a copy. What a call reads of a lend (`lending.js`) is the
 * lend's - in place, or in the stash where the program claimed it first - the
 * newest lend told over each byte deciding, else the RAM: Cellar's borrower keeps
 * the lends told and finds them by range (`expect`, `readInto`, `viewOf`), and the
 * lends a call began are done once it is played; the pages stay held meanwhile
 * (`fence.js`). Its watch answers the pages lent or written (`write-stamps.js`). A
 * PortMemory.
 */

import { wholeAddress } from '../../../system/address.js';
import { writeMade } from '../../../system/port.js';
import { LEND_SLOTS } from './lending.js';
import { createWriteStamps } from './write-stamps.js';

/**
 * @param {Object} options
 * @param {import('./lending.js').Borrower} options.borrower  the lending's reading side
 * @param {(address: number, bytes: Uint8Array) => void} options.forward  what the device
 *     writes outside a call: the program waits on it (pixels read back)
 */
export function createInPlace({ borrower, forward }){
    const { lends, placed } = borrower;
    const stamps = createWriteStamps();
    /**
     * Each slot's lend told, by guest address: what `lentWhole` measures a range by,
     * as the borrower answers lends (`over`) and not their ranges.
     *
     * @type {({ lend: number, address: number, length: number } | null)[]}
     */
    const told = new Array(LEND_SLOTS).fill(null);
    /** The lends the call being played was given, done after it where no read began them. */
    let taken = /** @type {{ lend: number, place: number, length: number }[]} */ ([]);
    /** Ranges the call being played reads in place, not lent. @type {{ address: number, length: number }[]} */
    let unlent = [];
    /** What the borrower's `over` answers: three numbers a lend (lend, address, length). @type {number[]} */
    const over = [];
    /** Whether `lend` is among the borrower's lends over the range. @param {number} place @param {number} length @param {number} lend */
    const overHolds = (place, length, lend)=>{
        const count = lends.over(place, length, over);
        for (let i = 0; i < count; i++)
        {
            if (over[3 * i] === lend)
            {
                return true;
            }
        }
        return false;
    };
    /** Whether a call is being played: what it writes, the recorded one wrote too. */
    let playing = false;

    /**
     * A lend told to the borrower, by its guest range.
     *
     * @param {number} lend @param {number} address @param {number} length
     */
    const tell = (lend, address, length)=>{
        // Cellar gap: `expect` answers false where the lender's claim stashed the lend
        // between its two loads of the state word (LENT, then STASHED, one number), as
        // for a slot lent again; once stashed it stays so, so a second look enters it.
        // Goes once `expect` compares the lend's number alone.
        if (!lends.expect(lend) && !lends.expect(lend))
        {
            const before = told[lend % LEND_SLOTS];
            throw new Error(`remote: a lend of ${length} bytes at 0x${address.toString(16)}`
                + ` not lent (lend ${lend}${before?.lend === lend ? ', told before' : ''};`
                + ` the lending's ${Object.entries(lends.figures()).map(([name, count])=>
                    `${name} ${count}`).join(', ')})`);
        }
        told[lend % LEND_SLOTS] = { lend, address, length };
        stamps.mark(address, length);
    };

    /**
     * Each run of `[address, address + length)` that lies together in the memory, by
     * the 64 KiB frames it spans: its place, or -1 where no RAM is.
     *
     * @param {number} address @param {number} length
     * @param {(place: number, offset: number, length: number) => void} each
     */
    const eachRun = (address, length, each)=>{
        const whole = placed(address, length);
        if (whole >= 0)
        {
            each(whole, 0, length);
            return;
        }
        for (let done = 0; done < length;)
        {
            const at = address + done;
            const take = Math.min(FRAME - at % FRAME, length - done);
            each(placed(at, take), done, take);
            done += take;
        }
    };

    /**
     * The bytes copied out: what `readBytes` is asked for, and a span that lies
     * nowhere as one - frames not one after another, or lends over parts of it.
     * Zeros where no RAM is.
     *
     * @param {number} address @param {number} length
     */
    const copyOf = (address, length)=>{
        const out = new Uint8Array(length);
        eachRun(address, length, (place, offset, take)=>{
            if (place >= 0)
            {
                lends.readInto(place, take, out, offset);
            }
        });
        return out;
    };

    /** @param {number} signed @param {number} length */
    const window = (signed, length)=>{
        const address = wholeAddress(signed);
        const place = placed(address, length);
        return (place >= 0 ? lends.viewOf(place, length) : null) ?? copyOf(address, length);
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
         * A lend the call about to be played was given: read through, newest of all,
         * and done once it is played (`unlend`).
         *
         * @param {number} lend @param {number} address @param {number} length
         */
        take(lend, address, length){
            const at = wholeAddress(address);
            tell(lend, at, length);
            taken.push({ lend, place: placed(at, length), length });
        },
        /**
         * A lend made ahead of the call that reads it, whichever that is: read where
         * the memory is read, begun by the first read that reaches it.
         *
         * @param {number} lend @param {number} address @param {number} length
         */
        ahead(lend, address, length){
            tell(lend, wholeAddress(address), length);
        },
        /**
         * A range the call about to be played reads in place, not lent: it was fenced.
         * Watched as a lend is: its bytes are new to what the device keeps of them.
         *
         * @param {number} address @param {number} length
         */
        inPlace(address, length){
            const at = wholeAddress(address);
            unlent.push({ address: at, length });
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
            /** @type {{ address: number, length: number }[]} */
            const reaching = unlent.filter(one=>one.address < address + length
                && one.address + one.length > address);
            eachRun(address, length, (place, _, take)=>{
                const count = place >= 0 ? lends.over(place, take, over) : 0;
                for (let i = 0; i < count; i++)
                {
                    const lend = over[3 * i];
                    const one = told[lend % LEND_SLOTS];
                    if (one?.lend === lend)
                    {
                        reaching.push(one);
                    }
                }
            });
            // The ranges that reach it, by where they start: each that holds the next
            // byte not yet found carries it on.
            reaching.sort((a, b)=>a.address - b.address);
            let at = address;
            for (const one of reaching)
            {
                if (one.address > at)
                {
                    break;
                }
                at = Math.max(at, one.address + one.length);
            }
            return at >= address + length;
        },
        /**
         * The call played: the lends its reads began done, and those it was given that
         * no read reached begun and done, so none holds its slot for nothing.
         */
        unlend(){
            lends.finish();
            for (const { lend, place, length } of taken)
            {
                if (place >= 0 && overHolds(place, length, lend)
                    && lends.begin(lend) !== -1)
                {
                    lends.done(lend);
                }
            }
            taken = [];
            unlent = [];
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

/** A frame of the memory: a span lies together in it within one. */
const FRAME = 0x10000;

