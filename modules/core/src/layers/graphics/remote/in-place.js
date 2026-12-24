/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory as a played device reads it: the RAM in place, never a copy, each
 * byte from the newest lend over it (`lending.js`), else the RAM. A call's own lends are
 * read by their number where Cellar's borrower says they lie (`begin`), not where their
 * range lies now: once a claim stashed one, the program may free its frame and get the
 * range back elsewhere before the call is played. Lends made ahead are read by place
 * (`expect`, `readInto`, `viewOf`). A call's lends are done once the device has its own
 * copy of them (`tookIn`) or the call is played, or given back unread (`release`); the
 * pages stay held meanwhile (`fence.js`).
 */

import { IN_PLACE } from '@bottlify/cellar';
import { wholeAddress } from '../../../system/address.js';
import { putBytes } from '../../../system/byte-source.js';
import { writeMade } from '../../../system/port.js';

/**
 * @param {Object} options
 * @param {import('./lending.js').Borrower} options.borrower  the lending's reading side
 * @param {(address: number, bytes: Uint8Array) => void} options.forward  what the device
 *     writes outside a call: the program waits on it (pixels read back)
 * @param {boolean} [options.takesIn]  the device takes in what a call brings its buffers as it
 *     plays it (`brought`): the watch then says only what a call brought and it did not take
 */
export function createInPlace({ borrower, forward, takesIn = false }){
    const { lends, placed, stamps } = borrower;
    // Kept from call to call and emptied, as `over` keeps its: a call makes nothing here.
    /**
     * The lends the call being played was given, by their guest range, oldest first:
     * where each one's bytes lie once a read began it (`NOT_BEGUN` before; an offset of
     * the lending's memory, the stash, or `IN_PLACE`).
     *
     * Records kept from call to call, the first `takenCount` the call's; `in`, whether
     * the device took its bytes in (`brought`).
     *
     * @type {{ lend: number, address: number, length: number, where: number, in: boolean }[]}
     */
    const taken = [];
    let takenCount = 0;
    // The two lists below are written over with a count: an array emptied by its length
    // gives its storage back, and grew a new one at the next call.
    /** Ranges the call being played reads in place, not lent: a start and an end each. @type {number[]} */
    const unlent = [];
    let unlentCount = 0;
    /** Which of them the device took in, by the place of their start. @type {boolean[]} */
    const unlentIn = [];
    /** What reaches the range `lentWhole` looks at: a start and an end each. @type {number[]} */
    const reach = [];
    let reachCount = 0;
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
            reach[reachCount++] = from;
            reach[reachCount++] = from + over[3 * k + 2];
        }
    };
    /** Whether a read of no memory was said: once a root. */
    let saidMissing = false;
    /** Whether a call is being played: what it writes, the recorded one wrote too. */
    let playing = false;

    /** Return the loan if Cellar cannot record its write history.
     * @param {number} lend @param {number} address @param {number} length */
    const markLend = (lend, address, length)=>{
        try
        {
            stamps.mark(address, length);
        }
        catch (e){
            lends.release(lend);
            throw e;
        }
    };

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
        markLend(lend, address, length);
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
     * What the call being played brought of `[base, base + length)` and `brought` has not
     * answered yet, a start and an end each from `base`: read while its lends hold, these are
     * the program's bytes at the call, where the memory beside them may be what it wrote since.
     *
     * @param {number} base @param {number} length @param {number[]} out
     * @returns {number}  how many numbers it wrote into `out`
     */
    const brought = (base, length, out)=>{
        const from = wholeAddress(base);
        const to = from + length;
        let count = 0;
        for (let t = 0; t < takenCount; t++)
        {
            const one = taken[t];
            const end = one.address + one.length;
            if (!one.in && one.address < to && end > from)
            {
                out[count++] = Math.max(one.address, from) - from;
                out[count++] = Math.min(end, to) - from;
                one.in = one.address >= from && end <= to;
            }
        }
        for (let u = 0; u < unlentCount; u += 2)
        {
            if (!unlentIn[u] && unlent[u] < to && unlent[u + 1] > from)
            {
                out[count++] = Math.max(unlent[u], from) - from;
                out[count++] = Math.min(unlent[u + 1], to) - from;
                unlentIn[u] = unlent[u] >= from && unlent[u + 1] <= to;
            }
        }
        return count;
    };

    /** A lend the call was given, done: begun by a read, or given back unread. @param {{ lend: number, where: number }} one */
    const endTaken = one=>{
        if (one.where === NOT_BEGUN)
        {
            lends.release(one.lend);
        }
        else
        {
            lends.done(one.lend);
        }
    };

    /**
     * The lends told over one run of the memory done, unless one of them reaches past it.
     *
     * @param {number} place @param {number} _ @param {number} take
     */
    const letGoRun = (place, _, take)=>{
        const count = place >= 0 ? lends.over(place, take, over) : 0;
        for (let k = 0; k < count; k++)
        {
            if (over[3 * k + 1] < place || over[3 * k + 1] + over[3 * k + 2] > place + take)
            {
                return;
            }
        }
        for (let k = 0; k < count; k++)
        {
            lends.release(over[3 * k]);
        }
    };

    /**
     * The lends told over one run of the memory given back.
     *
     * @param {number} place @param {number} _ @param {number} take
     */
    const letGoAll = (place, _, take)=>{
        const count = place >= 0 ? lends.over(place, take, over) : 0;
        for (let k = 0; k < count; k++)
        {
            lends.release(over[3 * k]);
        }
    };

    /**
     * The device has a copy of its own of `[base, base + length)` and reads it here no more
     * during this call: the lends inside the range are done now, not once the call is played.
     * A call may be a run of a whole frame's draws, and a store of the program's to a page
     * being read waits. None is let go where one over the range reaches past it, or was not
     * answered by `brought`: what is left of it would be read over newer bytes.
     *
     * @param {number} base @param {number} length
     */
    const tookIn = (base, length)=>{
        const from = wholeAddress(base);
        const to = from + length;
        for (let t = 0; t < takenCount; t++)
        {
            const one = taken[t];
            const end = one.address + one.length;
            if (one.address < to && end > from && (!one.in || one.address < from || end > to))
            {
                return;
            }
        }
        let kept = 0;
        for (let t = 0; t < takenCount; t++)
        {
            const one = taken[t];
            if (one.address < to && one.address + one.length > from)
            {
                endTaken(one);
                continue;
            }
            taken[t] = taken[kept];
            taken[kept++] = one;
        }
        takenCount = kept;
        eachRun(from, length, letGoRun, undefined);
    };

    /** Whether a lend the call was given reaches `[address, address + length)`. @param {number} address @param {number} length */
    const reachesTaken = (address, length)=>{
        for (let t = 0; t < takenCount; t++)
        {
            const one = taken[t];
            if (one.address < address + length && one.address + one.length > address)
            {
                return true;
            }
        }
        return false;
    };

    /**
     * Whether every lend the call was given over `[address, address + length)` is read in
     * place, its bytes the memory's where they lie.
     *
     * @param {number} address @param {number} length
     */
    const takenInPlace = (address, length)=>{
        for (let t = 0; t < takenCount; t++)
        {
            const one = taken[t];
            if (one.address < address + length && one.address + one.length > address
                && whereOf(one) !== IN_PLACE)
            {
                return false;
            }
        }
        return true;
    };

    /**
     * Each run of `[address, address + length)` that lies together in the memory, by
     * the 64 KiB frames it spans: its place, or -1 where no RAM is.
     *
     * @template T
     * @param {number} address @param {number} length
     * @param {(place: number, offset: number, length: number, base: number,
     *     into: T, from: number) => void} each
     * @param {T} into @param {number} [from]
     */
    const eachRun = (address, length, each, into, from = 0)=>{
        const whole = placed(address, length);
        if (whole >= 0)
        {
            each(whole, 0, length, address, into, from);
            return;
        }
        for (let done = 0; done < length;)
        {
            const at = address + done;
            const take = Math.min(FRAME - at % FRAME, length - done);
            each(placed(at, take), done, take, address, into, from);
            done += take;
        }
    };

    /**
     * @param {number} place @param {number} offset @param {number} take
     * @param {number} address @param {Uint8Array} out @param {number} from
     */
    const copyRun = (place, offset, take, address, out, from)=>{
        // The index must begin every earlier lend this read reaches, even
        // under a newer one. Otherwise finish leaves it out for the next call.
        const indexed = place >= 0 && takenCount > 0 && lends.over(place, take, over) > 0;
        if (indexed)
        {
            lends.readInto(place, take, out, from + offset);
        }
        const start = address + offset;
        const past = start + take;
        for (let at = start; at < past;)
        {
            // The newest lend covering this byte owns the run until it ends
            // or a newer one starts. Read only the gaps from the frame.
            let end = past;
            let source = -1;
            for (let t = takenCount - 1; t >= 0; t--)
            {
                const one = taken[t];
                if (one.address > at)
                {
                    end = Math.min(end, one.address);
                }
                else if (at < one.address + one.length)
                {
                    end = Math.min(end, one.address + one.length);
                    const where = whereOf(one);
                    source = where >= 0 ? where + at - one.address : placed(at, end - at);
                    break;
                }
            }
            const into = from + at - address;
            if (source >= 0)
            {
                putBytes(out, into, borrower.memory(source + end - at), source, end - at);
            }
            else if (place < 0)
            {
                out.fill(0, into, into + (end - at));
                if (!saidMissing)
                {
                    saidMissing = true;
                    borrower.lost(`${end - at} bytes at 0x${at.toString(16)} a call`
                        + ' reads lie in no memory of the program: read as zeros');
                }
            }
            else if (!indexed)
            {
                lends.readInto(place + (at - start), end - at, out, into);
            }
            at = end;
        }
    };

    /**
     * The bytes copied out: what `readBytes` is asked for, and a span that lies
     * nowhere as one - frames not one after another, or lends over parts of it.
     * Zeros where no RAM is, said the first time. Into `out` from `from` when given, the
     * caller's (`readInto`).
     *
     * @param {number} address @param {number} length
     * @param {Uint8Array} [out] @param {number} [from]
     */
    const copyOf = (address, length, out = new Uint8Array(length), from = 0)=>{
        eachRun(address, length, copyRun, out, from);
        return out;
    };

    /**
     * Where `[address, address + length)` is read as one run of the lending's memory: as the
     * memory lies, where no lend over it holds other bytes, or in the newest lend the call was
     * given, where that holds all of it. -1 where neither, and the reader copies.
     *
     * @param {number} address @param {number} length
     */
    const runAt = (address, length)=>{
        const given = takenCount > 0 && reachesTaken(address, length);
        if (!given || takenInPlace(address, length))
        {
            const place = placed(address, length);
            if (place >= 0 && lends.over(place, length, over) === 0)
            {
                return place;
            }
        }
        if (!given)
        {
            return -1;
        }
        // Newest of all: one given that holds the range reads it alone.
        let newest = taken[0];
        for (let t = 0; t < takenCount; t++)
        {
            const one = taken[t];
            newest = one.address < address + length && one.address + one.length > address
                ? one : newest;
        }
        if (newest.address > address || newest.address + newest.length < address + length)
        {
            return -1;
        }
        const where = whereOf(newest);
        // Read in place, its pages held and its frames pinned: it lies where it was lent.
        return where >= 0 ? where + address - newest.address : placed(address, length);
    };

    /** @param {number} signed @param {number} length */
    const window = (signed, length)=>{
        const address = wholeAddress(signed);
        const at = runAt(address, length);
        if (at >= 0)
        {
            return borrower.memory(at + length).subarray(at, at + length);
        }
        // Lends made ahead alone: the newest of them, where it holds the range.
        const place = takenCount > 0 && reachesTaken(address, length) ? -1
            : placed(address, length);
        return (place >= 0 ? lends.viewOf(place, length) : null) ?? copyOf(address, length);
    };

    /**
     * The range where it lies, whole as one run or else a page at a time: a piece as a view
     * was most of what a draw's indices read here left for the collector.
     *
     * @type {import('../../../system/port.js').FoldRuns}
     */
    const foldRuns = (signed, length, take, seed)=>{
        const address = wholeAddress(signed);
        for (let done = 0; done < length;)
        {
            const from = address + done;
            let size = length - done;
            let at = runAt(from, size);
            if (at < 0)
            {
                size = Math.min(PAGE - from % PAGE, size);
                at = runAt(from, size);
            }
            seed = at >= borrower.from
                ? take(seed, done, borrower.past(at - borrower.from + size), at - borrower.from,
                    size)
                : at >= 0 ? take(seed, done, borrower.memory(at + size), at, size)
                    : take(seed, done, window(from, size), 0, size);
            done += size;
        }
        return seed;
    };

    /**
     * `readBytes`' bytes copied into `into` at `at`, from where they lie: no view made
     * and no array of them.
     *
     * @param {number} address @param {number} length @param {Uint8Array} into
     * @param {number} at
     */
    const readInto = (address, length, into, at)=>{
        copyOf(wholeAddress(address), length, into, at);
        return length;
    };

    /** Where a scalar is read: the one list each read fills again. */
    const readScalar = new Uint8Array(4);
    /**
     * A scalar's bytes as `window` reads them, copied into `readScalar` where no lend the call
     * was given reaches them and they lie as one run: a read of a field makes no view.
     *
     * @param {number} signed @param {number} length
     */
    const scalarAt = (signed, length)=>{
        const address = wholeAddress(signed);
        const place = takenCount > 0 && reachesTaken(address, length) ? -1
            : placed(address, length);
        if (place < 0)
        {
            return window(signed, length);
        }
        lends.readInto(place, length, readScalar, 0);
        return readScalar;
    };

    /** @param {number} address */
    const byteAt = address=>scalarAt(address, 1)[0];

    /**
     * The device's own bytes. During a call the recorded device made the same
     * writes, and what it wrote is what the program was answered: the played
     * device's go nowhere, or a format it fills otherwise (an unused alpha) would
     * change the program's memory under it. Outside a call they are handed on,
     * for the program that waits on them (pixels read back).
     *
     * @param {number} signed @param {Uint8Array} bytes
     * @param {number} [from] @param {number} [length]
     */
    const ownWrite = (signed, bytes, from = 0, length = bytes.length)=>{
        const address = wholeAddress(signed);
        stamps.mark(address, length);
        if (!playing)
        {
            forward(address, length === bytes.length ? bytes : bytes.subarray(from, from + length));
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
            if (!takesIn)
            {
                markLend(lend, at, length);
            }
            const one = taken[takenCount] ??= { lend: 0, address: 0, length: 0, where: 0,
                in: false };
            takenCount++;
            one.lend = lend;
            one.address = at;
            one.length = length;
            one.where = NOT_BEGUN;
            one.in = false;
        },
        /**
         * A block of memory given to a new object of the played device. What an earlier one
         * there was lent and nobody read is no one's: found by a read of the new one, whose
         * bytes the memory has, it would be read for them.
         *
         * @param {number} address @param {number} length
         */
        renewed(address, length){
            eachRun(wholeAddress(address), length, letGoAll, undefined);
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
            if (!takesIn)
            {
                stamps.mark(at, length);
            }
            unlentIn[unlentCount] = false;
            unlent[unlentCount++] = at;
            unlent[unlentCount++] = at + length;
        },
        /**
         * Whether the call being played was handed all of a range: lent, in pieces or
         * whole, or read in place where it could not be.
         *
         * @param {number} signed @param {number} length
         */
        lentWhole(signed, length){
            const address = wholeAddress(signed);
            reachCount = 0;
            for (let k = 0; k < unlentCount; k += 2)
            {
                if (unlent[k] < address + length && unlent[k + 1] > address)
                {
                    reach[reachCount++] = unlent[k];
                    reach[reachCount++] = unlent[k + 1];
                }
            }
            reachFrom = address;
            eachRun(address, length, reachRun, undefined);
            for (let t = 0; t < takenCount; t++)
            {
                const one = taken[t];
                if (one.address < address + length && one.address + one.length > address)
                {
                    reach[reachCount++] = one.address;
                    reach[reachCount++] = one.address + one.length;
                }
            }
            // Each range that holds the next byte not yet found carries it on.
            let at = address;
            for (let moved = true; moved && at < address + length;)
            {
                moved = false;
                for (let k = 0; k < reachCount; k += 2)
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
            for (let u = 0; u < unlentCount; u += 2)
            {
                if (takesIn && !unlentIn[u])
                {
                    stamps.mark(unlent[u], unlent[u + 1] - unlent[u]);
                }
            }
            for (let t = 0; t < takenCount; t++)
            {
                const one = taken[t];
                if (takesIn && !one.in)
                {
                    stamps.mark(one.address, one.length);
                }
                endTaken(one);
            }
            takenCount = 0;
            unlentCount = 0;
        },
        tookIn,
        /** @param {boolean} now  whether a call is being played */
        playing(now){
            playing = now;
        },
        readU8: byteAt,
        /** @param {number} address */
        readU16: address=>{
            const bytes = scalarAt(address, 2);
            return bytes[0] | bytes[1] << 8;
        },
        /** @param {number} address */
        readU32: address=>{
            const bytes = scalarAt(address, 4);
            return (bytes[0] | bytes[1] << 8 | bytes[2] << 16 | bytes[3] << 24) >>> 0;
        },
        /** @param {number} address @param {number} length */
        readBytes: (address, length)=>copyOf(wholeAddress(address), length),
        readInto,
        window,
        foldRuns,
        // Every range here may be read and written: one where no RAM lies reads as zeros,
        // and a write goes on. A check that read its pieces made a view of each.
        assert: ()=>{},
        writeBytes: ownWrite,
        writeFrom: ownWrite,
        /** @param {number} address @param {number} value */
        writeU8: (address, value)=>writeScalar(address, value, 1),
        /** @param {number} address @param {number} value */
        writeU16: (address, value)=>writeScalar(address, value, 2),
        /** @param {number} address @param {number} value */
        writeU32: (address, value)=>writeScalar(address, value, 4),
        /** @param {number} address @param {number} value @param {number} length */
        fillBytes: (address, value, length)=>writeMade(ownWrite, wholeAddress(address), length,
            chunk=>void chunk.fill(value)),
        /**
         * @param {number} address @param {number} length
         * @returns {ReturnType<typeof stamps.watch> & { brought?: typeof brought }}
         */
        watch: (address, length)=>(takesIn
            ? Object.assign(stamps.watch(address, length), { brought })
            : stamps.watch(address, length)),
    };
}

/** A frame of the memory: a span lies together in it within one. */
const FRAME = 0x10000;

/** A page of the memory: what a lend is made of. */
const PAGE = 0x1000;

/** A lend the call was given, not read yet: where its bytes lie is asked at the first read. */
const NOT_BEGUN = -100;

/**
 * @param {number} lend @param {number} address @param {number} length @param {string} why
 * @param {Record<string, any>} figures  the lending's
 */
const notLent = (lend, address, length, why, figures)=>new Error(`remote: a lend of ${length}`
    + ` bytes at 0x${address.toString(16)} ${why} (lend ${lend}; the lending's`
    + ` ${Object.entries(figures).filter(([, count])=>typeof count === 'number')
        .map(([name, count])=>`${name} ${count}`).join(', ')})`);

