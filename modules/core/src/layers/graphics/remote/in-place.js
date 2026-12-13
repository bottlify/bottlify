/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory as a played device reads it: the RAM in place, through the
 * frame table, never a copy. A read takes each byte from the newest lend told over it
 * (`lending.js`), in place or in the stash, else the RAM. The lends a call was given are
 * read by their number, where Cellar's borrower says their bytes lie (`begin`), never by
 * where their range lies now: once a claim stashed one, the program may free the frame
 * under it and be given the range elsewhere, and the frame may come to hold another
 * range, before the call is played. Lends made ahead are kept by Cellar's borrower and
 * read where their range lies (`expect`, `readInto`, `viewOf`, `over`). A call's lends are
 * done once it is played, and one nothing will read - a call's own no read reached, one
 * made ahead under a newer one - is given back (`release`); the pages stay held meanwhile
 * (`fence.js`). Its watch answers the pages lent or written (`write-stamps.js`).
 */

import { IN_PLACE } from '@bottlify/cellar';
import { wholeAddress } from '../../../system/address.js';
import { writeMade } from '../../../system/port.js';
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
    // Kept from call to call and emptied, as `over` keeps its: a call makes nothing here.
    /**
     * The lends the call being played was given, by their guest range, oldest first:
     * where each one's bytes lie once a read began it (`NOT_BEGUN` before; an offset of
     * the lending's memory, the stash, or `IN_PLACE`).
     *
     * @type {{ lend: number, address: number, length: number, where: number }[]}
     */
    const taken = [];
    /** Ranges the call being played reads in place, not lent: a start and an end each. @type {number[]} */
    const unlent = [];
    /** What reaches the range `lentWhole` looks at: a start and an end each. @type {number[]} */
    const reach = [];
    /** The guest address of the range `lentWhole` looks at, for `reachRun`. */
    let reachFrom = 0;
    /**
     * What the borrower's `over` answers, kept from call to call: three numbers a lend,
     * the lend and its place and length in the lending's memory.
     *
     * @type {number[]}
     */
    const over = [];
    /**
     * The lends over one run of `lentWhole`'s range into `reach`, by guest address: the
     * run lies together, so a place within it is its guest address.
     *
     * @param {number} place @param {number} offset @param {number} take
     */
    const reachRun = (place, offset, take)=>{
        const count = place >= 0 ? lends.over(place, take, over) : 0;
        for (let k = 0; k < count; k++)
        {
            const from = reachFrom + offset + over[3 * k + 1] - place;
            reach.push(from, from + over[3 * k + 2]);
        }
    };
    /** Whether a call is being played: what it writes, the recorded one wrote too. */
    let playing = false;

    /**
     * A lend told to the borrower, by its guest range.
     *
     * @param {number} lend @param {number} address @param {number} length
     */
    const tell = (lend, address, length)=>{
        if (!lends.expect(lend))
        {
            throw notLent(lend, address, length, 'not lent', lends.figures());
        }
        stamps.mark(address, length);
    };

    /**
     * Where a lend the call was given lies, begun at the first read that reaches it.
     *
     * @param {{ lend: number, address: number, length: number, where: number }} one
     */
    const whereOf = one=>{
        if (one.where === NOT_BEGUN)
        {
            one.where = lends.begin(one.lend);
            // Lent whole (`lending.js`): never in pieces of the stash.
            if (one.where < 0 && one.where !== IN_PLACE)
            {
                throw notLent(one.lend, one.address, one.length, one.where === -1
                    ? 'not lent when read' : 'stashed in pieces', lends.figures());
            }
        }
        return one.where;
    };

    /**
     * Guest bytes `[address, address + length)` of a lend the call was given, where they
     * lie as one run; null where it is read in place over frames apart.
     *
     * @param {{ lend: number, address: number, length: number, where: number }} one
     * @param {number} address @param {number} length
     */
    const takenView = (one, address, length)=>{
        const where = whereOf(one);
        if (where >= 0)
        {
            const at = where + address - one.address;
            return borrower.memory().subarray(at, at + length);
        }
        // Read in place, its pages held and its frames pinned: it lies where it was lent.
        const place = placed(address, length);
        return place < 0 ? null : borrower.memory().subarray(place, place + length);
    };

    /**
     * The bytes of the lends the call was given over `[address, address + length)` laid
     * over `out`, the newest last.
     *
     * @param {number} address @param {number} length @param {Uint8Array} out
     */
    const overTaken = (address, length, out)=>{
        for (const one of taken)
        {
            const from = Math.max(address, one.address);
            const to = Math.min(address + length, one.address + one.length);
            if (from >= to)
            {
                continue;
            }
            const view = takenView(one, from, to - from);
            if (view)
            {
                out.set(view, from - address);
                continue;
            }
            for (let at = from; at < to;)
            {
                const take = Math.min(FRAME - at % FRAME, to - at);
                const place = placed(at, take);
                if (place >= 0)
                {
                    out.set(borrower.memory().subarray(place, place + take), at - address);
                }
                at += take;
            }
        }
    };

    /** Whether a lend the call was given reaches `[address, address + length)`. @param {number} address @param {number} length */
    const reachesTaken = (address, length)=>{
        for (const one of taken)
        {
            if (one.address < address + length && one.address + one.length > address)
            {
                return true;
            }
        }
        return false;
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
        if (taken.length > 0)
        {
            overTaken(address, length, out);
        }
        return out;
    };

    /** @param {number} signed @param {number} length */
    const window = (signed, length)=>{
        const address = wholeAddress(signed);
        if (taken.length > 0 && reachesTaken(address, length))
        {
            // Newest of all: one given that holds the range reads it alone.
            let newest = null;
            for (const one of taken)
            {
                newest = one.address < address + length && one.address + one.length > address
                    ? one : newest;
            }
            const view = newest && newest.address <= address
                && newest.address + newest.length >= address + length
                ? takenView(newest, address, length) : null;
            return view ?? copyOf(address, length);
        }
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
            // Read by its number (`whereOf`), not told to the borrower's index of lends,
            // which finds a lend by where its range lies.
            const at = wholeAddress(address);
            taken.push({ lend, address: at, length, where: NOT_BEGUN });
            stamps.mark(at, length);
        },
        /**
         * A lend made ahead of the call that reads it, whichever that is: read where
         * the memory is read, begun by the first read that reaches it.
         *
         * @param {number} lend @param {number} address @param {number} length
         */
        ahead(lend, address, length){
            const at = wholeAddress(address);
            tell(lend, at, length);
            // An older lend wholly under this one is read by nothing from here on, as a
            // read takes each byte from the newest lend over it: given back, not left
            // holding its slot and its copy for good.
            const place = placed(at, length);
            const count = place < 0 ? 0 : lends.over(place, length, over);
            for (let k = 0; k < count; k++)
            {
                const older = over[3 * k];
                if (older !== lend && over[3 * k + 1] >= place
                    && over[3 * k + 1] + over[3 * k + 2] <= place + length)
                {
                    lends.release(older);
                }
            }
        },
        /**
         * A range the call about to be played reads in place, not lent: it was fenced.
         * Watched as a lend is: its bytes are new to what the device keeps of them.
         *
         * @param {number} address @param {number} length
         */
        inPlace(address, length){
            const at = wholeAddress(address);
            unlent.push(at, at + length);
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
            reach.length = 0;
            for (let k = 0; k < unlent.length; k += 2)
            {
                if (unlent[k] < address + length && unlent[k + 1] > address)
                {
                    reach.push(unlent[k], unlent[k + 1]);
                }
            }
            reachFrom = address;
            eachRun(address, length, reachRun);
            for (const one of taken)
            {
                if (one.address < address + length && one.address + one.length > address)
                {
                    reach.push(one.address, one.address + one.length);
                }
            }
            // Each range that holds the next byte not yet found carries it on.
            let at = address;
            for (let moved = true; moved && at < address + length;)
            {
                moved = false;
                for (let k = 0; k < reach.length; k += 2)
                {
                    if (reach[k] <= at && reach[k + 1] > at)
                    {
                        at = reach[k + 1];
                        moved = true;
                    }
                }
            }
            return at >= address + length;
        },
        /**
         * The call played: the lends its reads began done, and those it was given that
         * no read reached given back unread, so none holds its slot for nothing.
         */
        unlend(){
            lends.finish();
            for (const one of taken)
            {
                if (one.where === NOT_BEGUN)
                {
                    lends.release(one.lend);
                }
                else
                {
                    lends.done(one.lend);
                }
            }
            taken.length = 0;
            unlent.length = 0;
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

/** A lend the call was given, not read yet: where its bytes lie is asked at the first read. */
const NOT_BEGUN = -100;

/**
 * @param {number} lend @param {number} address @param {number} length @param {string} why
 * @param {Record<string, number>} figures  the lending's
 */
const notLent = (lend, address, length, why, figures)=>new Error(`remote: a lend of ${length}`
    + ` bytes at 0x${address.toString(16)} ${why} (lend ${lend}; the lending's`
    + ` ${Object.entries(figures).map(([name, count])=>`${name} ${count}`).join(', ')})`);

