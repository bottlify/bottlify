/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory as a played device reads it: the RAM in place, never a copy, each
 * byte from the newest lend over it (`lending.js`), else the RAM. A lend is read by its number
 * where Cellar's borrower says it lies (`begin`), never where its range lies now: once a claim
 * stashed one, its frame may go to the disk, or the range be another frame's, before it is
 * read. A call's lends are done once the device has its own copy of them (`tookIn`) or the call
 * is played, or given back unread (`release`); one made ahead of its call waits for the call
 * that reads it. The pages stay held meanwhile (`fence.js`).
 */

import { IN_PIECES, IN_PLACE } from '@bottlify/cellar';
import { wholeAddress } from '../../../system/address.js';
import { putBytes } from '../../../system/byte-source.js';
import { writeMade } from '../../../system/port.js';
import { HANDED } from '../internal/handed.js';

/**
 * @param {Object} options
 * @param {import('./lending.js').Borrower} options.borrower  the lending's reading side
 * @param {(address: number, bytes: Uint8Array) => void} options.forward  what the device
 *     writes outside a call: the program waits on it (pixels read back)
 * @param {boolean} [options.takesIn]  the device takes in what a call brings its buffers as it
 *     plays it (`brought`): the watch then says only what a call brought and it did not take
 * @param {((address: number, length: number) => void) | null} [options.owing]  has the device
 *     take up now what could not be lent ahead of its call (`owed`)
 */
export function createInPlace({ borrower, forward, takesIn = false, owing = null }){
    const { lends, placed, stamps } = borrower;
    // Kept from call to call and emptied, as `over` keeps its: a call makes nothing here.
    /**
     * The lends the call being played may read, by their guest range, oldest first - those it was
     * given, and those made ahead of it that no call has read. `where`, where its bytes lie
     * once a read began it (`NOT_BEGUN` before; an offset of the stash, `IN_PLACE` or `IN_PIECES`);
     * `in`, whether the device took its bytes in (`brought`); `ahead`, one no call was given;
     * `read`, whether a read of the call's reached it. The first `takenCount` hold a lend.
     *
     * @type {{ lend: number, address: number, length: number, where: number, in: boolean,
     *     ahead: boolean, read: boolean }[]}
     */
    const taken = [];
    let takenCount = 0;
    /** The first of `taken` that ends with the call: none before it was read or given to it. */
    let endsFrom = NONE;
    /**
     * How many lends lie over the frames of each of `COVERS` places, a frame's place its number's
     * low bits: a level loaded and not drawn yet keeps its lend, and a read of anything else must
     * not look at each of hundreds.
     */
    const covers = new Uint32Array(COVERS);
    // The two lists below are written over with a count: an array emptied by its length
    // gives its storage back, and grew a new one at the next call.
    /** Ranges the call being played reads in place, not lent: a start and an end each. @type {number[]} */
    const unlent = [];
    let unlentCount = 0;
    /** Which of them the device took in, by the place of their start. @type {boolean[]} */
    const unlentIn = [];
    /**
     * What was written and could not be lent ahead of the call that reads it, a start and an end
     * each: read in place, at whichever call, until the device took it in.
     *
     * @type {number[]}
     */
    const owes = [];
    let owesCount = 0;
    /** Those of the record being read. @type {number[]} */
    const owedNow = [];
    let owedCount = 0;
    /** As `covers`, for them: a level loaded under a full stash owes thousands. */
    const owesOver = new Uint32Array(COVERS);
    /** @param {number} from @param {number} to @param {1 | -1} by */
    const coverOwed = (from, to, by)=>{
        const last = Math.floor((to - 1) / FRAME);
        for (let frame = Math.floor(from / FRAME); frame <= last; frame++)
        {
            owesOver[frame % COVERS] += by;
        }
    };
    /** @param {number} from @param {number} to */
    const mayOwe = (from, to)=>{
        const last = Math.floor((to - 1) / FRAME);
        for (let frame = Math.floor(from / FRAME); frame <= last; frame++)
        {
            if (owesOver[frame % COVERS] > 0)
            {
                return true;
            }
        }
        return false;
    };
    /** @param {number} from @param {number} to */
    const owe = (from, to)=>{
        owes[owesCount++] = from;
        owes[owesCount++] = to;
        coverOwed(from, to, 1);
    };
    /**
     * The bytes from `from` to `to` owed no more: taken in, or another object's now. Asked only
     * where some are (`owesCount`): past 2 GiB each address handed over is a number on the heap.
     *
     * @param {number} from @param {number} to
     */
    const oweNoMore = (from, to)=>{
        if (!mayOwe(from, to))
        {
            return;
        }
        for (let k = owesCount - 2; k >= 0; k -= 2)
        {
            const start = owes[k];
            const end = owes[k + 1];
            if (start >= to || end <= from)
            {
                continue;
            }
            coverOwed(start, end, -1);
            owes[k] = owes[owesCount - 2];
            owes[k + 1] = owes[owesCount - 1];
            owesCount -= 2;
            start < from && owe(start, from);
            end > to && owe(to, end);
        }
    };

    /** What reaches the range `lentWhole` looks at: a start and an end each. @type {number[]} */
    const reach = [];
    /** Whether a read of no memory was said: once a root. */
    /** @type {Set<string>} */
    const saidMissing = new Set();
    /** Whether a call is being played: what it writes, the recorded one wrote too. */
    let playing = false;
    let playedNow = '';

    /** Return the loan if Cellar cannot record its write history.
     * @param {number} lend @param {number} address @param {number} length */
    const HIST = /** @type {any} */ ((what, address, length, more = '')=>void ((length === null || length >= 4096) && console.log(`HIST-W ${Math.round(performance.now())} ${what} 0x${(address >>> 0).toString(16)} ${length} ${more}`)));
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
     * Where a lend the call was given lies, begun at the first read that reaches it.
     *
     * @param {{ lend: number, address: number, length: number, where: number }} one
     */
    const whereOf = one=>{
        if (one.where === NOT_BEGUN)
        {
            one.where = lends.begin(one.lend);
            if (one.where === -1)
            {
                throw notLent(one.lend, one.address, one.length, 'not lent when read',
                    lends.figures());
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
            if (!one.in && !one.ahead && one.address < to && end > from)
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

    /** Lend `one` counted into `covers`, or out of it.
     * @param {typeof taken[number]} one @param {1 | -1} by */
    const cover = (one, by)=>{
        const last = Math.floor((one.address + one.length - 1) / FRAME);
        for (let frame = Math.floor(one.address / FRAME); frame <= last; frame++)
        {
            covers[frame % COVERS] += by;
        }
    };
    /**
     * Whether a lend may lie over the frames from `first` to `last`: false, none does. Asked by
     * frames, small numbers however high they lie: an address past 1 GiB handed on is an object
     * wherever the browser leaves this a call.
     *
     * @param {number} first @param {number} last
     */
    const mayReach = (first, last)=>{
        const end = takenCount > 0 ? Math.min(last, first + COVERS - 1) : first - 1;
        for (let frame = first; frame <= end; frame++)
        {
            if (covers[frame % COVERS] > 0)
            {
                return true;
            }
        }
        return false;
    };

    /** Lend `one` done: begun by a read, or given back unread.
     * @param {typeof taken[number]} one */
    const endTaken = one=>{
        HIST('END', one.address, one.length, `lend ${one.lend} ahead ${one.ahead} read ${one.read} in ${one.in} begun ${one.where !== NOT_BEGUN} during ${playedNow}`);
        cover(one, -1);
        if (one.where === NOT_BEGUN)
        {
            lends.release(one.lend);
        }
        else
        {
            lends.done(one.lend);
        }
    };

    /** What a call leaves for another: made ahead, and no read of its reached it.
     * @param {typeof taken[number]} one */
    const readOrGiven = one=>!one.ahead || one.read;
    /**
     * The range `endWhere` asks of, its start and its end: handed to a function not known
     * beforehand, an address past 1 GiB is an object each time.
     */
    const asked = new Float64Array(2);
    /**
     * The lends `ends` says done, each where the others stay in their order: the records of
     * those that go are the next ones'.
     *
     * @param {(one: typeof taken[number]) => boolean} ends
     * @param {number} [first]  the first of them asked
     */
    const endWhere = (ends, first = 0)=>{
        let kept = Math.min(first, takenCount);
        // Counted here and written once: one made for each lend kept was kilobytes a frame.
        let from = endsFrom < kept ? endsFrom : NONE;
        for (let t = kept; t < takenCount; t++)
        {
            const one = taken[t];
            if (ends(one))
            {
                endTaken(one);
                continue;
            }
            taken[t] = taken[kept];
            from = from === NONE && readOrGiven(one) ? kept : from;
            taken[kept++] = one;
        }
        endsFrom = from;
        takenCount = kept;
    };
    /** @param {typeof taken[number]} one */
    const reaches = one=>one.address < asked[1] && one.address + one.length > asked[0];
    /** @param {typeof taken[number]} one */
    const aheadReaches = one=>one.ahead && reaches(one);
    /**
     * Whether lends made after lend `one`, one of them or several, hold all of it: no byte of it
     * is read then, as each is taken from the newest over it. Only one the newest reaches is
     * asked: `asked` is its range.
     *
     * @param {typeof taken[number]} one
     */
    const aheadHidden = one=>{
        let at = one.address;
        const end = at + one.length;
        for (let moved = aheadReaches(one); moved && at < end;)
        {
            moved = false;
            for (let t = takenCount - 1; t >= 0 && taken[t] !== one; t--)
            {
                const newer = taken[t];
                if (newer.address <= at && newer.address + newer.length > at)
                {
                    at = newer.address + newer.length;
                    moved = true;
                }
            }
        }
        return at >= end;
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
        owesCount > 0 && oweNoMore(from, to);
        if (!mayReach(Math.floor(from / FRAME), Math.floor((to - 1) / FRAME)))
        {
            return;
        }
        let first = NONE;
        for (let t = 0; t < takenCount; t++)
        {
            const one = taken[t];
            const end = one.address + one.length;
            if (one.address >= to || end <= from)
            {
                continue;
            }
            if ((!one.in && !one.ahead) || one.address < from || end > to)
            {
                return;
            }
            first = Math.min(first, t);
        }
        if (first !== NONE)
        {
            asked[0] = from;
            asked[1] = to;
            endWhere(reaches, first);
        }
    };

    /**
     * Whether a lend reaches `[address, address + length)`, which the call reads now: one made
     * ahead that does is done with it, though a newer lend over it is what is read.
     *
     * @param {number} address @param {number} length
     */
    const reachesTaken = (address, length)=>{
        let reached = false;
        const count = mayReach(Math.floor(address / FRAME),
            Math.floor((address + length - 1) / FRAME)) ? takenCount : 0;
        for (let t = 0; t < count; t++)
        {
            const one = taken[t];
            if (one.address < address + length && one.address + one.length > address)
            {
                reached = true;
                one.read = true;
                endsFrom = Math.min(endsFrom, t);
            }
        }
        return reached;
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
        const start = address + offset;
        const past = start + take;
        const newest = reachesTaken(start, take) ? takenCount - 1 : -1;
        for (let at = start; at < past;)
        {
            // The newest lend covering this byte owns the run until it ends
            // or a newer one starts. Read only the gaps from the frame.
            let end = past;
            let source = -1;
            /** The lend that owns the run, where its copy lies in pieces. */
            let pieced = null;
            for (let t = newest; t >= 0; t--)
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
                    pieced = where === IN_PIECES ? one : null;
                    source = where >= 0 ? where + at - one.address
                        : pieced ? -1 : placed(at, end - at);
                    break;
                }
            }
            const into = from + at - address;
            if (pieced)
            {
                if (!lends.readBegun(pieced.lend, at - pieced.address, end - at, out, into))
                {
                    throw notLent(pieced.lend, at, end - at, 'ended while read', lends.figures());
                }
            }
            else if (source >= 0)
            {
                putBytes(out, into, borrower.memory(source + end - at), source, end - at);
            }
            else if (place < 0)
            {
                out.fill(0, into, into + (end - at));
                const why = borrower.putOut(at, end - at)
                    ? 'are out on the disk, and no call was lent them'
                    : 'lie in no memory of the program';
                const who = playedNow === '' ? 'a call' : `a ${playedNow}`;
                if (!saidMissing.has(who + why))
                {
                    saidMissing.add(who + why);
                    borrower.lost(`${end - at} bytes at 0x${at.toString(16)} ${who}`
                        + ` reads ${why}: read as zeros`);
                }
            }
            else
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
        const given = reachesTaken(address, length);
        if (!given || takenInPlace(address, length))
        {
            const place = placed(address, length);
            if (place >= 0)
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
        return where >= 0 ? where + address - newest.address
            : where === IN_PIECES ? -1 : placed(address, length);
    };

    /** @type {import('../../../system/port.js').PortMemory['window']} */
    const window = (signed, length, _pitch, _row, scratch)=>{
        const address = wholeAddress(signed);
        const at = runAt(address, length);
        if (at >= 0)
        {
            return borrower.memory(at + length).subarray(at, at + length);
        }
        const out = scratch?.(length);
        if (out && out.byteLength !== length)
        {
            throw new RangeError('graphics window needs an exact scratch span');
        }
        return copyOf(address, length, out);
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
     * How far from `at` on, `end` at the most, the call was handed what lies there; as far as it
     * was not, below zero.
     *
     * @param {number} at @param {number} end
     */
    const handedTo = (at, end)=>{
        let next = end;
        for (let t = takenCount - 1; t >= 0; t--)
        {
            const one = taken[t];
            if (one.address <= at && one.address + one.length > at)
            {
                return Math.min(end, one.address + one.length);
            }
            next = one.address > at ? Math.min(next, one.address) : next;
        }
        for (let k = 0; k < unlentCount; k += 2)
        {
            if (unlent[k] <= at && unlent[k + 1] > at)
            {
                return Math.min(end, unlent[k + 1]);
            }
            next = unlent[k] > at ? Math.min(next, unlent[k]) : next;
        }
        const owed = owesCount > 0 && mayOwe(at, end) ? owesCount : 0;
        for (let k = 0; k < owed; k += 2)
        {
            if (owes[k] <= at && owes[k + 1] > at)
            {
                return Math.min(end, owes[k + 1]);
            }
            next = owes[k] > at ? Math.min(next, owes[k]) : next;
        }
        return -next;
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
        const place = reachesTaken(address, length) ? -1 : placed(address, length);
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

    /** @param {number} lend @param {number} address @param {number} length @param {boolean} ahead */
    const add = (lend, address, length, ahead)=>{
        const one = taken[takenCount] ??= { lend: 0, address: 0, length: 0, where: 0, in: false,
            ahead: false, read: false };
        endsFrom = ahead ? endsFrom : Math.min(endsFrom, takenCount);
        takenCount++;
        one.lend = lend;
        one.address = address;
        one.length = length;
        one.where = NOT_BEGUN;
        one.in = false;
        one.ahead = ahead;
        one.read = false;
        cover(one, 1);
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
            if (!takesIn)
            {
                markLend(lend, at, length);
            }
            add(lend, at, length, false);
        },
        /**
         * The bytes of the lend taken last, for who writes a capture: looked at by its number, no
         * other lend over its range read by it. A call's own, so in one room (`WHOLE`).
         */
        lastTaken(){
            const one = taken[takenCount - 1];
            const where = whereOf(one);
            const at = where >= 0 ? where : placed(one.address, one.length);
            return borrower.memory(at + one.length).subarray(at, at + one.length);
        },
        /**
         * A block of memory given to a new object of the played device. What an earlier one
         * there was lent and nobody read is no one's: found by a read of the new one, whose
         * bytes the memory has, it would be read for them.
         *
         * @param {number} address @param {number} length
         */
        renewed(address, length){
            const from = wholeAddress(address);
            HIST('RENEWED', from, length);
            asked[0] = from;
            asked[1] = from + length;
            owesCount > 0 && oweNoMore(from, from + length);
            endWhere(aheadReaches);
        },
        /**
         * A range written and not lent ahead of the call that reads it: the memory's own bytes
         * are the newest of it, over whatever was lent before.
         *
         * @param {number} address @param {number} length
         */
        owed(address, length){
            const at = wholeAddress(address);
            HIST('OWED', at, length);
            stamps.mark(at, length);
            if (owing === null)
            {
                return;
            }
            let from = at;
            let to = at + length;
            for (let t = 0; t < takenCount; t++)
            {
                const one = taken[t];
                if (one.ahead && one.address < to && one.address + one.length > from)
                {
                    from = Math.min(from, one.address);
                    to = Math.max(to, one.address + one.length);
                }
            }
            asked[0] = at;
            asked[1] = at + length;
            endWhere(aheadReaches);
            oweNoMore(from, to);
            owe(from, to);
            owedNow[owedCount++] = from;
            owedNow[owedCount++] = to;
        },
        /**
         * What a record said could not be lent, all of it said and what it lent beside: taken up
         * now, since a texture goes up with every part written of it.
         */
        takeUpOwed(){
            for (let k = 0; k < owedCount; k += 2)
            {
                owing?.(owedNow[k], owedNow[k + 1] - owedNow[k]);
            }
            owedCount = 0;
        },
        /**
         * A lend made ahead of the call that reads it, whichever that is: begun by the first
         * read that reaches it.
         *
         * @param {number} lend @param {number} address @param {number} length
         */
        ahead(lend, address, length){
            const at = wholeAddress(address);
            HIST('AHEAD', at, length, `lend ${lend}`);
            markLend(lend, at, length);
            add(lend, at, length, true);
            // One wholly under newer ones is given back, not left holding its slot and its copy.
            asked[0] = at;
            asked[1] = at + length;
            endWhere(aheadHidden);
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
            let reachCount = 0;
            for (let k = 0; k < unlentCount; k += 2)
            {
                if (unlent[k] < address + length && unlent[k + 1] > address)
                {
                    reach[reachCount++] = unlent[k];
                    reach[reachCount++] = unlent[k + 1];
                }
            }
            const count = mayReach(Math.floor(address / FRAME),
                Math.floor((address + length - 1) / FRAME)) ? takenCount : 0;
            for (let t = 0; t < count; t++)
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
         * no read reached given back unread, so none holds its slot for nothing. One made
         * ahead that it did not read stays for the call that does.
         */
        unlend(){
            for (let u = 0; u < unlentCount; u += 2)
            {
                if (takesIn && !unlentIn[u])
                {
                    stamps.mark(unlent[u], unlent[u + 1] - unlent[u]);
                }
            }
            for (let t = endsFrom; t < takenCount; t++)
            {
                const one = taken[t];
                if (takesIn && !one.in && !one.ahead)
                {
                    stamps.mark(one.address, one.length);
                }
            }
            endWhere(readOrGiven, endsFrom);
            unlentCount = 0;
        },
        tookIn,
        /** How much of a range the call was handed (`HANDED`). @param {number} signed @param {number} length */
        handed(signed, length){
            const address = wholeAddress(signed);
            const end = address + length;
            let held = false;
            let missing = false;
            for (let at = address; at < end; at = Math.abs(handedTo(at, end)))
            {
                const covered = handedTo(at, end) > 0;
                held ||= covered;
                missing ||= !covered;
            }
            return !missing ? HANDED.ALL : held ? HANDED.PART : HANDED.NONE;
        },
        /**
         * What the call was handed of a range, zeros between.
         *
         * @param {number} signed @param {number} length @param {Uint8Array} [into]
         * @param {number} [from]
         */
        readHanded(signed, length, into = new Uint8Array(length), from = 0){
            const address = wholeAddress(signed);
            const end = address + length;
            for (let at = address; at < end;)
            {
                const next = handedTo(at, end);
                const to = Math.abs(next);
                const place = from + at - address;
                next > 0 ? copyOf(at, to - at, into, place)
                    : into.fill(0, place, from + to - address);
                at = to;
            }
            return into;
        },
        /** @param {boolean} now  whether a call is being played @param {string} [name]  which */
        playing(now, name = ''){
            playing = now;
            playedNow = now ? name : '';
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
        /**
         * During a call as any write of the device's own: nothing goes there, so nothing is read
         * for it. The program may have given back the memory it was copied from.
         *
         * @param {number} to @param {number} from @param {number} length
         */
        copyBytes(to, from, length){
            if (playing)
            {
                stamps.mark(wholeAddress(to), length);
                return;
            }
            ownWrite(to, copyOf(wholeAddress(from), length));
        },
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

/** No lend of `taken`: past any there may be, and a number made nowhere, as Infinity is. */
const NONE = 2 ** 30 - 1;

/** A frame of the memory: a span lies together in it within one. */
const FRAME = 0x10000;

/** Places the frames lends lie over are counted at: 32 MiB of addresses apart. */
const COVERS = 512;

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

