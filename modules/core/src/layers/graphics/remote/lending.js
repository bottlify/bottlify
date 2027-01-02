/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Guest memory lent to the played side rather than copied into a batch: what
 * a call reads is sent as where it lies, and the played side reads it there
 * when it plays the record. Cellar's lending does the work (`lend`, `claim`,
 * `settled`, `begin`, `done`): everything on this side that lets the program
 * write the range again claims it first, which stashes a lend not yet read,
 * waits out one being read, and costs nothing for one read. The lending is
 * placed in the run's memory (`run.place`), where the RAM it lends from lies.
 *
 * What is ours is where a guest address lies: through the frame table
 * (`placeOf`), made once at this boundary into a place of the memory, which is
 * what the lending is told.
 */

import { NumberList } from '../internal/number-list.js';
import { CannotWait, FRAME_CHECK, FRAME_CLOSED, FRAME_OUT, FRAME_TRIMMED, LendTimedOut,
    bufferReaching, createLendingMemory, frameBits, frameDelta, lendingBytes, openBorrower,
    openLender, viewReaching,
} from '@bottlify/cellar';
import { RESERVED_MOST, reservedOf } from '../../../system/reserved.js';
import { WATCH_BYTES, watchWaits } from './worker-watch.js';
import { createWriteStamps } from './write-stamps.js';
import { lendTally } from './lend-tally.js';
import { roomDenied } from '../../../system/byte-range.js';

/** How many lends may be outstanding at once; one more is copied as before. */
export const LEND_SLOTS = 4096;

/**
 * The bytes the stash holds in a bottle of 1 GiB and more, fewer in a smaller one (`reservedOf`):
 * the copies claims make of lends not read yet. A lend takes none; a claim's copy that finds no
 * room waits for the lend's read.
 */
export const STASH_BYTES = RESERVED_MOST;

/**
 * The bytes of blocks let go of that may wait for the played side's reads: their pages are
 * pinned, and a program whose next block finds none left faults at its first store there. A
 * quarter of it made the program wait two to three times as long in all (full-heap.c, 256 MB).
 */
const LEAVING_BYTES = 16 << 20;

/**
 * The part of the stash kept for claims made inside an open record. What was lent and not sent by
 * then cannot be read before the record ends, and a stash full of other copies has no room for it:
 * the write went over bytes nobody had read. So no record opens with more unsent than this holds
 * (`mustSend`), and a claim in one that finds no room has this for the unsent.
 */
const KEPT_PART = 1/8;
/** The most a copy takes of a room given back whole: a block twice its length, of a grain at least
 * (Cellar's `buddy.js`). @param {number} length */
const roomAtMost = length=>2 * length + 512;

/** The frames of 4 GiB, which a space has unless it reaches past them. */
export const LOW_FRAMES = 0x10000;
const FRAME_BYTES = 0x10000;
/** The frame an address lies in, past 4 GiB too. @param {number} address */
const frameOf = address=>(address < 2 ** 32 ? address >>> 16 : Math.floor(address / FRAME_BYTES));

/** The longest lend Cellar takes. */
const LEND_MOST = 0x7fffffff;

/**
 * A call's lend's options: a claim's copy in one room, read where it lies with no copy more
 * (`in-place.js`). A copy that finds no such room waits for the call's read.
 */
const WHOLE = Object.freeze({});

/**
 * A lend made ahead of the call that reads it may never be read, so its claim must not
 * wait for a read: the room for its copy is taken at the lend (Cellar's `room`), in pieces
 * where the stash has no one room for it.
 */
const AHEAD = Object.freeze({ room: true, pieces: true });

/**
 * A call's lend over pages whose stores no hold would stop (`untested`): whole, as a call's,
 * its copy's room taken at the lend, and stashed at once.
 */
const STASHED = Object.freeze({ room: true });

/** Why a lend was refused, in a report's words, by its count's name (`Lender.whyRefused`). */
const REFUSED = Object.freeze({ unplaced: 'not whole in the memory',
    tooLong: 'past the longest lend', noSlot: 'no slot free',
    unpinned: 'a frame that would not pin', aheadRoomless: 'no room in the stash, ahead',
    stashRoomless: 'no room in the stash' });

/** A claim that may not wait: inside an open record a lend not sent is never read. */
const NO_WAIT = Object.freeze({ wait: false });

/**
 * Where `length` bytes from guest `address` lie in the memory of `ram`, the RAM from `base`, by the
 * frame table at byte `frames` of its buffer: their frames one after another, or -1, as for
 * a frame not mapped, out or trimmed (`lies`).
 *
 * @param {Uint8Array} ram @param {number} frames @param {number} base @param {number} address
 * @param {number} length @param {number} [entryBytes] @param {number} [frameCount]  the table's
 */
export function placeOf(ram, frames, base, address, length, entryBytes = 4,
    frameCount = LOW_FRAMES)
{
    return frames < 0 ? address - base
        : placeIn(tableAt(ram.buffer, frames, entryBytes, frameCount), base, address, length);
}

/**
 * Whether a frame of `length` bytes from guest `address` is out on the disk, by the frame table as
 * `placeOf` reads it: the program's still, where one it gave back or never had is not.
 *
 * @param {Uint8Array} ram @param {number} frames  -1 for no table, which puts nothing out
 * @param {number} address @param {number} length
 * @param {number} [entryBytes] @param {number} [frameCount]
 */
export function putOutOf(ram, frames, address, length, entryBytes = 4, frameCount = LOW_FRAMES){
    if (frames < 0)
    {
        return false;
    }
    const table = tableAt(ram.buffer, frames, entryBytes, frameCount);
    const last = Math.min(frameOf(address + length - 1), table.length - 1);
    let out = false;
    for (let frame = frameOf(address); !out && frame <= last; frame++)
    {
        out = (frameBits(table, frame) & NOT_THERE) !== 0;
    }
    return out;
}

/** The view of each table by its memory's buffer and its place there: a table is one, and is
 * asked at every look for where an address lies.
 * @type {WeakMap<ArrayBufferLike, Map<number, Int32Array | BigInt64Array>>} */
const tables = new WeakMap();

/**
 * A space's frame table at `frames` of `buffer`, `count` entries of `entryBytes` each.
 *
 * @param {ArrayBufferLike} buffer @param {number} frames @param {number} entryBytes
 * @param {number} count
 * @returns {Int32Array | BigInt64Array}
 */
const tableAt = (buffer, frames, entryBytes, count)=>{
    let made = tables.get(buffer);
    if (made === undefined)
    {
        made = new Map();
        tables.set(buffer, made);
    }
    let table = made.get(frames);
    // A place given back and taken again may hold a table of another width.
    if (table === undefined || table.BYTES_PER_ELEMENT !== entryBytes || table.length !== count)
    {
        table = entryBytes === 8 ? new BigInt64Array(buffer, frames, count)
            : new Int32Array(buffer, frames, count);
        made.set(frames, table);
    }
    return table;
};

/** Why a frame with FRAME_CHECK has it, where its bytes are not to be read by its delta. */
const NOT_THERE = FRAME_OUT | FRAME_TRIMMED;

/**
 * Whether a frame's bytes lie where its delta says: no FRAME_CHECK, or that for a page of it
 * closed alone - one the program never committed, or protects - beside pages it hands over.
 * One not mapped has FRAME_CHECK and no reason.
 *
 * @param {number} bits  the entry's
 */
const lies = bits=>(bits & FRAME_CHECK) === 0
    || ((bits & FRAME_CLOSED) !== 0 && (bits & NOT_THERE) === 0);

/** The place an address has by its frame's delta.
 * @param {Int32Array | BigInt64Array} table @param {number} address @param {number} delta */
const placeBy = (table, address, delta)=>(table.BYTES_PER_ELEMENT === 8 ? address + delta
    : (address + delta) % 2 ** 32);

/**
 * A frame's delta. A 4-byte entry is read as any word of an array: one aligned word is never torn;
 * who reads it here is ordered by the lend, begun and ended by atomics or pinned at the place the
 * entry says; and one plain load is how Cellar has such an entry read, as translated code does. In
 * Chrome `Atomics.load` makes an object of a word past 2^30, several a draw.
 *
 * @param {Int32Array | BigInt64Array} table @param {number} frame
 */
export const deltaAt = (table, frame)=>(table.BYTES_PER_ELEMENT === 8 ? frameDelta(table, frame)
    : (/** @type {Int32Array} */ (table)[frame] >>> 16) * FRAME_BYTES);

/**
 * `placeOf` by the frame table itself.
 *
 * @param {Int32Array | BigInt64Array} table @param {number} base @param {number} address
 * @param {number} length
 */
function placeIn(table, base, address, length){
    const first = frameOf(address);
    const last = frameOf(address + length - 1);
    if (last >= table.length)
    {
        return -1;
    }
    if (table.BYTES_PER_ELEMENT === 8)
    {
        const delta = frameDelta(table, first);
        for (let frame = first; frame <= last; frame++)
        {
            if (!lies(frameBits(table, frame)) || frameDelta(table, frame) !== delta)
            {
                return -1;
            }
        }
        return address + delta - base;
    }
    const high = highOf(/** @type {Int32Array} */ (table), first, last);
    return high < 0 ? -1 : (address + high * FRAME_BYTES) % 2 ** 32 - base;
}

/**
 * The upper half of the delta the frames from `first` to `last` have in a table of 4-byte entries,
 * where all lie by one, or -1. A half, as a small number is no object from call to call; each
 * entry's bits and its delta are of one read of it (`deltaAt`).
 *
 * @param {Int32Array} table @param {number} first @param {number} last
 */
function highOf(table, first, last){
    const high = table[first] >>> 16;
    for (let frame = first; frame <= last; frame++)
    {
        const entry = table[frame];
        if (!lies(entry) || entry >>> 16 !== high)
        {
            return -1;
        }
    }
    return high;
}

/**
 * A lending placed in the run's memory; the played side gives it back at its close. `watch`:
 * the place after it where the played side says what it does while a wait is on
 * (`worker-watch.js`).
 *
 * @typedef {import('@bottlify/cellar').LendingMemory & { watch?: number }} Lending
 * @param {{ memory: WebAssembly.Memory, hot: number,
 *     place: (bytes: number, options?: { name?: string }) => number }} run
 * @param {number} [stash]  its bytes, a power of two @returns {Lending}
 */
export function placeLending(run, stash = reservedOf(run)){
    const shape = { slots: LEND_SLOTS, stash };
    const bytes = lendingBytes(shape);
    const at = run.place(bytes + WATCH_BYTES, { name: 'lend' });
    new Uint8Array(bufferReaching(run.memory, at + bytes + WATCH_BYTES), at + bytes, WATCH_BYTES)
        .fill(0);
    return { ...createLendingMemory({ memory: run.memory, at, ...shape }), watch: at + bytes };
}

/**
 * What reads pages of the program's memory where they lie, as the memory layer
 * asks it: the lender's own index of its lends answers (Cellar's `outOver`), by
 * guest address, so nothing beside it keeps a list of them.
 *
 * @typedef {import('../../memory/internal/page-holds.js').PageReader} PageReader
 */

/**
 * @typedef {Object} Lender
 * @property {(address: number, length: number, kind?: string, ahead?: boolean,
 *     stashed?: boolean) => number} lend
 *     a lend of the range, or -1 where it is not whole in the memory or Cellar refused it
 *     (no slot free, a frame that would not pin): then the call is fenced. One made `ahead`
 *     of the call that reads it may never be read: it takes its copy's room at the lend, so
 *     its claim never waits for that read; where the stash has not so
 *     much free it is refused (`aheadRoomless`), but one longer than the stash. One `stashed`
 *     lies on pages no hold guards: claimed at once, its copy's room taken at the lend, and
 *     refused where the stash has none (`stashRoomless`)
 * @property {(address: number, length: number, kind: string) => number} lendKept  a lend of bytes
 *     nobody writes before they are read: no page held, its frames kept until then; -1 as `lend`
 * @property {() => string} whyRefused  why `lend` answered -1 last
 * @property {(address: number, length: number, into: import('../internal/number-list.js').NumberList) => void} pieces  the
 *     range as runs of frames that lie together in the memory, an address and a length
 *     each, the caller's list filled: what `lend` takes whole
 * @property {(slot: number) => boolean} settled  whether the played side is done
 *     with a lend: one load, nothing claimed
 * @property {(slot: number) => boolean} readsInPlace  whether a lend still reads its range
 *     where it lies (not stashed, not done): one load
 * @property {() => boolean} keepRoom  takes the room kept for claims inside a record, as a root
 *     opens: its number is a lend's, and those after it are not to depend on when it is taken
 * @property {() => boolean} mustSend  asked as a record opens: whether what is not sent has to
 *     go first, as a claim inside the record might find no room for its copy (`KEPT_PART`)
 * @property {() => boolean} unsent
 *     whether anything was lent since the last `sent`: the sooner the played
 *     side has it, the likelier it is read before a claim
 * @property {() => void} sent  what was lent went to the played side
 * @property {() => void} played  the played side ended a frame, and the reads of its lends
 * @property {(address: number, length: number) => boolean} claim
 *     before anything on this side lets the range be written: every lend it
 *     overlaps made safe to write over; false where a read under way did not end
 *     in time, or where inside an open record a lend not sent has no room for its copy
 *     (`lost` said)
 * @property {(lend: number) => number} sentAs  the lend to send for one: another where a claim
 *     inside its own record had its bytes put apart (`putApart`)
 * @property {(address: number, length: number) => void} claimAtEnd  the same for a write that
 *     comes only once the open record has ended: what has no room for its copy inside it is
 *     claimed at its end (`recordEnded`), where it can be sent and its read waited for
 * @property {(address: number, length: number, give: () => void) => void} whenRead
 *     a block let go of: `give` once the played side has read what was lent of it, now where
 *     nothing is out. A lend made ahead is read where its range lies, which a block given back
 *     to the heap no longer says: it read as zeros
 * @property {() => number} leaving  how many blocks wait so
 * @property {() => boolean} leavingSent  whether one of them waits only for lends that are sent:
 *     no other can be read while a record is open
 * @property {() => boolean} leavingMost  whether they hold more than may wait (`LEAVING_BYTES`)
 * @property {() => void} giveRead  those the played side has read by now given back. Never from
 *     inside a batch's sending or a wait: the heap's own free may be what sends (a held page
 *     claimed, the stash full), and a free inside it tore the heap's lists
 * @property {() => void} giveHeard  the same, where a batch went or a present came since
 * @property {() => void} recordEnded  the last open record ended: what was owed is claimed
 * @property {PageReader} reader  the same lends, as the memory layer's held pages ask
 * @property {() => void} close  lends not begun withdrawn, those being read waited out; once
 * @property {ReturnType<typeof watchWaits> | null} watch  where any long wait is kept with
 *     what the played side did in it
 * @property {() => Record<string, any>} diagnostics  the lending's figures (the bytes
 *     lent are the transport's, `lent`)
 */

/**
 * The lending side, on the program's thread. Each call of it is a few loads and
 * Cellar's own: the RAM's place and the frame table are known once.
 *
 * @param {Object} options
 * @param {Lending} options.lending
 * @param {import('@bottlify/cellar').Identity} options.identity  this thread's in the run
 * @param {number} [options.ramAt]   where in the lending's memory guest address `base` lies
 * @param {number} [options.ramBytes]  the RAM's length, which bounds a lend where there is
 *     no frame table; with one, the table says where a range lies
 * @param {number} [options.base]    the guest address of the RAM's first byte
 * @param {number} [options.frames]  the frame table's place in the memory (`placeOf`)
 * @param {number} [options.entryBytes]  its entries' bytes, a memory64's 8
 * @param {number} [options.frameCount]  and how many it has
 * @param {(detail: string) => void} options.lost  a read that did not end in time:
 *     the program writes over bytes the played side has not read
 * @param {() => void} [options.beforeWait]  sends what was lent and not sent, before a
 *     claim waits for a read: its copy found no room in the stash (Cellar's `beforeWait`);
 *     and before this thread waits for pages of the run, which the lends pin
 * @param {() => boolean} [options.recordOpen]  whether a record is open, so nothing can be
 *     sent: a claim then waits for no lend not sent, which would never be read
 * @param {import('./read-back.js').Outside} [options.outside]  how a wait for the played side is
 *     made: what is lent stays, its pages held (`holdPages` pins their frames)
 * @param {KeepRead} [options.keepRead]  the memory layer's: the frames of what is lent with no
 *     page held stay in the memory until it is read. Without it they are to stay by themselves
 * @param {() => number} [options.clock]  the clock both threads read: with it and a place to
 *     (`lending.watch`), the longest waits for room are kept with what the played side did
 * @param {{ place: (bytes: number, options?: { name?: string }) => number,
 *     give: (at: number) => void } | null} [options.run]  the run's memory, where a lend's bytes
 *     are put apart
 * @returns {Lender}
 */
export function createLender({ lending, identity, ramAt = 0, ramBytes = 0, base = 0, frames = -1,
    entryBytes = 4, frameCount = LOW_FRAMES, lost, beforeWait, recordOpen = ()=>false,
    clock, outside = wait=>wait(), run = null,
    keepRead = (address, length, _reader, lend, kind)=>lend(address, length, kind) })
{
    const watch = clock && lending.watch !== undefined
        ? watchWaits(lending.memory, lending.watch, clock) : null;
    /** The wait for room under way: the watch's, when it began, and what the stash held. */
    const roomWait = { on: false, number: 0, since: 0,
        stash: /** @type {Record<string, number>} */ ({}) };
    const lender = openLender(lending, { base: 0 }, { identity, beforeWait: ()=>{
        beforeWait?.();
        if (watch && clock)
        {
            roomWait.on = true;
            roomWait.stash = inStash();
            roomWait.since = clock();
            roomWait.number = watch.began();
        }
    } });
    // The table lies below anything the memory grows by: a view made once reaches it.
    const table = frames < 0 ? null
        : tableAt(bufferReaching(/** @type {WebAssembly.Memory} */ (lending.memory),
            frames + frameCount * entryBytes), frames, entryBytes, frameCount);
    /** The lends made since the last `sent`, kept from batch to batch. */
    const unsent = new NumberList();
    /** The most room copies of those take, and the room kept for them, null while it is given up. */
    let unsentRoom = 0;
    const keptBytes = Math.floor(lending.stash * KEPT_PART);
    /** @type {Uint8Array | null} */
    let kept = null;
    /**
     * Set as this side ends. The played side then gives the lending back to the run, and its
     * words are somebody else's: nothing here reads them any more.
     */
    let closed = false;
    /** The figures as they stood at the end. @type {Record<string, any> | null} */
    let atEnd = null;
    const figures = ()=>({ ...lendsMade(), ...refusals, ...forRoom,
        // Blocks let go of that wait for their reads: the program's heap counts them full.
        keptUsed, putApart: apart.length, putApartBytes,
        blocksLeaving: leaving.length, blocksLeavingBytes: leavingBytes,
        longWaits: watch?.figures() ?? 'not measured' });
    /** Cellar's own, less the room kept, which it counts for a lend. */
    const lendsMade = ()=>{
        const made = lender.figures();
        // cold: a report's.
        return { ...made, lent: made.lent - keptTaken,
            outstanding: made.outstanding - (kept === null ? 0 : 1) };
    };
    /** What each slot's lend was lent as, for the waits' count by kind. @type {string[]} */
    const kinds = new Array(LEND_SLOTS).fill('other');
    /** Each slot's last lend, and its bytes. */
    const lastLent = new Float64Array(LEND_SLOTS).fill(-1);
    const lengths = new Float64Array(LEND_SLOTS);
    /** Its guest address. */
    const starts = new Float64Array(LEND_SLOTS);
    /** The bytes copied into the stash and not read yet, by what lent them. */
    const inStash = ()=>{
        /** @type {Record<string, number>} */
        const by = {};
        for (let slot = 0; slot < LEND_SLOTS; slot++)
        {
            const lend = lastLent[slot];
            if (lend >= 0 && !lender.settled(lend) && !lender.readsInPlace(lend))
            {
                by[kinds[slot]] = (by[kinds[slot]] ?? 0) + lengths[slot];
            }
        }
        // Room taken at a lend made ahead, for a copy not made yet, and what copies round up to.
        const taken = lending.stash - lender.figures().stashFree - (kept?.length ?? 0)
            - Object.values(by).reduce((sum, bytes)=>sum + bytes, 0);
        return taken > 0 ? { ...by, 'held for a copy not made': taken } : by;
    };
    /**
     * Lends not made, whose call is fenced: not whole in the memory (`unplaced`), past
     * the longest Cellar takes (`tooLong`), refused by Cellar for every slot out
     * (`noSlot`) or a frame that would not pin (`unpinned`).
     */
    const refusals = { unplaced: 0, tooLong: 0, noSlot: 0, unpinned: 0, aheadRoomless: 0,
        stashRoomless: 0, stashedAtOnce: 0 };
    let whyRefused = '';
    /** @param {keyof typeof REFUSED} why */
    const refuse = why=>{
        refusals[why]++;
        whyRefused = REFUSED[why];
        return -1;
    };
    /**
     * What a wait for a page inside a call had copied, on the program's thread: how many times,
     * the lends and their bytes, and the milliseconds in all and at the most.
     */
    const forRoom = { roomCopies: 0, roomCopiedLends: 0, roomCopiedBytes: 0, roomCopiesMs: 0,
        roomCopyMsPeak: 0 };
    /**
     * A claim that could not wait - past its limit, or on a thread that may not block -
     * said as a loss; anything else thrown on.
     *
     * @param {unknown} e
     */
    const timedOut = e=>{
        if (!(e instanceof LendTimedOut) && !(e instanceof CannotWait))
        {
            throw e;
        }
        lost(e.message);
        return false;
    };
    /**
     * Each run of `[address, address + length)` whose frames follow one another in the
     * memory handed to `each` as a place of the memory and a length. A frame closed
     * since a lend is placed by its delta all the same.
     *
     * @param {number} address @param {number} length
     * @param {(place: number, length: number) => boolean} each  false stops the walk
     */
    const eachRun = (address, length, each)=>{
        if (table === null)
        {
            each(ramAt + address - base, length);
            return;
        }
        const end = address + length;
        for (let at = address; at < end;)
        {
            const frame = frameOf(at);
            if (frame >= table.length)
            {
                // Past the space, where nothing was lent.
                return;
            }
            const delta = deltaAt(table, frame);
            let next = Math.min(end, (frame + 1) * FRAME_BYTES);
            while (next < end && frameOf(next) < table.length
                && deltaAt(table, frameOf(next)) === delta)
            {
                next = Math.min(end, next + FRAME_BYTES);
            }
            if (!each(ramAt + placeBy(table, at, delta) - base, next - at))
            {
                return;
            }
            at = next;
        }
    };
    let safe = true;
    /** Whether the claim being made may be owed, and whether it is. */
    let mayOwe = false;
    let owes = false;
    /** The claims owed to the open record's end: an address and a length each. */
    const owed = new NumberList();
    /** What `outOver` found: three numbers a lend, the first lend first. @type {number[]} */
    const found = [];
    /**
     * Whether a lend not sent still reads the run in place after a claim that did not
     * wait: its copy found no room, and with a record open it cannot be sent to be read.
     *
     * @param {number} place @param {number} length
     */
    const unsentOver = (place, length)=>{
        const count = lender.outOver(place, length, found);
        for (let k = 0; k < count; k++)
        {
            if (unsent.includes(found[3 * k]))
            {
                return true;
            }
        }
        return false;
    };
    /**
     * Every lend not sent copied, into the room kept for them: all of them, the oldest first, as
     * no other copy is to have it before.
     */
    const copyUnsent = ()=>{
        if (kept !== null)
        {
            lender.dropRoom(kept);
            kept = null;
            keptUsed++;
        }
        for (let k = 0; k < unsent.length; k++)
        {
            const lend = unsent.at(k);
            if (lender.readsInPlace(lend))
            {
                const slot = lend % LEND_SLOTS;
                eachRun(starts[slot], lengths[slot], stashRun);
            }
        }
    };
    /** Takes that room, where it is not held. Whether it is. */
    const keepRoom = ()=>{
        if (kept === null)
        {
            kept = lender.takeRoom(keptBytes);
            keptTaken += kept === null ? 0 : 1;
        }
        return kept !== null;
    };
    /** How often it was given up for them, and taken. */
    let keptUsed = 0;
    let keptTaken = 0;
    /**
     * What was lent by the open record itself and is written over by it, past what is kept: its
     * bytes put in a place of their own in the run, and lent from there under another number
     * (`sentAs`), as the record says its lends at its end.
     *
     * @type {{ lend: number, was: number, at: number }[]}
     */
    let apart = [];
    /** Whether every lend not sent over the run is apart now.
     * @param {number} place @param {number} length */
    // cold: a call that writes over megabytes it reads, which none we know of does
    const putApart = (place, length)=>{
        const count = lender.outOver(place, length, found);
        for (let k = 0; k < count; k++)
        {
            const was = found[3 * k];
            const from = found[3 * k + 1];
            const bytes = found[3 * k + 2];
            const index = unsent.indexOf(was);
            if (index < 0)
            {
                continue;
            }
            let at = -1;
            try
            {
                at = run === null ? -1 : run.place(bytes, { name: 'lend' });
            }
            catch (e){
                if (!roomDenied(e))
                {
                    throw e;
                }
            }
            if (at < 0)
            {
                return false;
            }
            const memory = new Uint8Array(bufferReaching(
                /** @type {WebAssembly.Memory} */ (lending.memory), Math.max(at, from) + bytes));
            memory.copyWithin(at, from, from + bytes);
            const lend = lender.lend(at, bytes, WHOLE);
            if (lend < 0)
            {
                run?.give(at);
                return false;
            }
            const slot = lend % LEND_SLOTS;
            kinds[slot] = kinds[was % LEND_SLOTS];
            lastLent[slot] = lend;
            lengths[slot] = bytes;
            // Nobody finds it by the program's address: its bytes are there no more.
            starts[slot] = -bytes;
            unsent.set(index, lend);
            lender.withdraw(was);
            apart.push({ lend, was, at });
            putApartBytes += bytes;
        }
        return true;
    };
    let putApartBytes = 0;
    /** The places read by now given back. */
    const giveApart = ()=>{
        if (apart.length > 0)
        {
            // cold: only where something was put apart.
            apart = apart.filter(({ lend, at })=>{
                const read = lender.settled(lend);
                read && run?.give(at);
                return !read;
            });
        }
    };
    /** The range `claimWaiting` claims, which makes no closure of a claim. */
    let waitedAt = 0;
    let waitedFor = 0;
    const claimWaiting = ()=>lender.claim(waitedAt, waitedFor);
    const closeWaiting = ()=>lender.close();
    /** @param {number} place @param {number} length */
    const claimRun = (place, length)=>{
        try
        {
            // Most claims meet nothing still being read, and wait for nothing.
            if (lender.claim(place, length, NO_WAIT) === 0)
            {
                return true;
            }
            if (unsent.length > 0 && recordOpen() && unsentOver(place, length))
            {
                if (mayOwe)
                {
                    owes = true;
                    return true;
                }
                copyUnsent();
            }
            if (unsent.length > 0 && recordOpen() && unsentOver(place, length)
                && !putApart(place, length))
            {
                // Lent by this very record, past what is kept, and the run has no memory left.
                lost(`a claim of ${length} bytes inside an open record: a lend not sent`
                    + ' found no room in the stash for its copy, and is written under');
                safe = false;
                return true;
            }
            // What reads it in place was sent: its read ends, or a read under way does.
            waitedAt = place;
            waitedFor = length;
            outside(claimWaiting);
        }
        catch (e){
            safe = timedOut(e) && safe;
        }
        finally
        {
            if (roomWait.on)
            {
                roomWait.on = false;
                watch?.ended(roomWait.number, roomWait.since, 'room in the stash', length,
                    roomWait.stash);
            }
        }
        return true;
    };
    /** The lends over a run copied, those the stash has room for. @param {number} place @param {number} length */
    const stashRun = (place, length)=>{
        lender.claim(place, length, NO_WAIT);
        return true;
    };
    /** @param {number} address @param {number} length */
    const claim = (address, length)=>{
        if (closed)
        {
            return true;
        }
        safe = true;
        eachRun(address, length, claimRun);
        return safe;
    };
    /** @param {number} address @param {number} length */
    const claimAtEnd = (address, length)=>{
        mayOwe = true;
        owes = false;
        try
        {
            claim(address, length);
        }
        finally
        {
            mayOwe = false;
        }
        if (owes)
        {
            owed.push(address);
            owed.push(length);
        }
    };
    let readsLend = -1;
    /** @param {number} place @param {number} length */
    const readsRun = (place, length)=>{
        readsLend = lender.outOver(place, length, found) > 0 ? found[0] : -1;
        return readsLend < 0;
    };
    /** Blocks let go of, each back to the heap once the lends made of it are read (`whenRead`).
     * @type {{ address: number, length: number, lends: number[], give: () => void }[]} */
    let leaving = [];
    let leavingBytes = 0;
    /** Whether the played side was heard of since the last look at them. */
    let heard = false;
    /** Lends done let go of their pages as they are looked at: a frame still pinned is not the
     * memory's again when its block is freed. @param {number} place @param {number} length */
    const unpinRun = (place, length)=>{
        lender.outOver(place, length, found);
        return true;
    };
    /** Whether the played side is done with a lend, or this side is. @param {number} lend */
    const isRead = lend=>closed || lender.settled(lend);
    const giveRead = ()=>{
        if (leaving.length === 0)
        {
            return;
        }
        const looked = leaving;
        leaving = [];
        for (const one of looked)
        {
            if (one.lends.every(isRead))
            {
                if (!closed)
                {
                    eachRun(one.address, one.length, unpinRun);
                }
                leavingBytes -= one.length;
                one.give();
            }
            else
            {
                leaving.push(one);
            }
        }
    };
    /** @type {PageReader} */
    const reader = {
        reads(address, length){
            if (closed)
            {
                return -1;
            }
            readsLend = -1;
            eachRun(address, length, readsRun);
            return readsLend;
        },
        kindOf: lend=>kinds[lend % LEND_SLOTS],
        claim: (address, length)=>closed || claim(address, length),
        readsInPlace: lend=>!closed && lender.readsInPlace(lend),
        closed: ()=>closed,
        send(){
            if (closed || unsent.length === 0)
            {
                return;
            }
            if (!recordOpen())
            {
                beforeWait?.();
                return;
            }
            // Half a call is never played: its lends, and those of the calls before it in the
            // batch, are copied as far as the stash has room.
            const before = forRoom.roomCopiedLends;
            const began = performance.now();
            for (let k = 0; k < unsent.length; k++)
            {
                const lend = unsent.at(k);
                const slot = lend % LEND_SLOTS;
                // One copied at an earlier look is passed by.
                if (lender.readsInPlace(lend))
                {
                    eachRun(starts[slot], lengths[slot], stashRun);
                    if (!lender.readsInPlace(lend))
                    {
                        forRoom.roomCopiedLends++;
                        forRoom.roomCopiedBytes += lengths[slot];
                    }
                }
            }
            if (forRoom.roomCopiedLends > before)
            {
                const ms = performance.now() - began;
                forRoom.roomCopies++;
                forRoom.roomCopiesMs += ms;
                forRoom.roomCopyMsPeak = Math.max(forRoom.roomCopyMsPeak, ms);
            }
        },
        look: null,
    };
    /** @type {Lender} */
    const self = {
        lend(address, length, kind = 'other', ahead = false, stashed = false){
            if (length <= 0 || length > LEND_MOST)
            {
                return refuse('tooLong');
            }
            // By the table a page may lie before the RAM's own first: away from its home, where the
            // run had one.
            const at = table === null ? (address - base + length <= ramBytes ? address : -1)
                : placeIn(table, 0, address, length);
            if (at < 0)
            {
                return refuse('unplaced');
            }
            // One the whole stash would not hold is never copied: it is read where it lies.
            const copied = length <= lending.stash;
            const lend = lender.lend(ramAt - base + at, length, ahead && copied ? AHEAD
                : stashed ? STASHED : WHOLE);
            if (lend < 0 && (stashed || ahead) && lender.figures().outstanding < LEND_SLOTS)
            {
                return refuse(stashed ? 'stashRoomless' : 'aheadRoomless');
            }
            if (lend < 0)
            {
                // Cellar refuses for a slot or a pin only.
                return refuse(lender.figures().outstanding >= LEND_SLOTS ? 'noSlot' : 'unpinned');
            }
            kinds[lend % LEND_SLOTS] = kind;
            lastLent[lend % LEND_SLOTS] = lend;
            lengths[lend % LEND_SLOTS] = length;
            starts[lend % LEND_SLOTS] = address;
            unsent.push(lend);
            unsentRoom += stashed ? 0 : roomAtMost(length);
            if (lendTally.on)
            {
                lendTally.lent(lender, lend, address, length, kind);
            }
            if (stashed)
            {
                // Its room taken at the lend, the copy is made now, before the program
                // runs on to store there.
                refusals.stashedAtOnce++;
                claimAtEnd(address, length);
            }
            return lend;
        },
        lendKept: (address, length, kind)=>keepRead(address, length, reader, lendOpen, kind),
        whyRefused: ()=>whyRefused,
        pieces(address, length, pieces){
            pieces.clear();
            // One past the space is one piece, which `lend` refuses.
            if (table === null || frameOf(address + length - 1) >= table.length)
            {
                pieces.push(address);
                pieces.push(length);
                return;
            }
            const end = address + length;
            let from = address;
            const last = frameOf(end - 1);
            for (let frame = frameOf(address) + 1; frame <= last; frame++)
            {
                if (deltaAt(table, frame) !== deltaAt(table, frame - 1))
                {
                    pieces.push(from);
                    pieces.push(frame * FRAME_BYTES - from);
                    from = frame * FRAME_BYTES;
                }
            }
            pieces.push(from);
            pieces.push(end - from);
        },
        settled: slot=>closed || lender.settled(slot),
        readsInPlace: slot=>!closed && lender.readsInPlace(slot),
        keepRoom,
        mustSend(){
            if (closed || unsentRoom === 0)
            {
                return false;
            }
            return !keepRoom() || unsentRoom > keptBytes;
        },
        unsent: ()=>unsent.length > 0,
        sent(){
            giveApart();
            unsent.clear();
            unsentRoom = 0;
            reader.look?.();
            heard = true;
        },
        played(){
            reader.look?.();
            heard = true;
        },
        whenRead(address, length, give){
            // Not only those that read it in place: one stashed is found by its address as well.
            /** @type {number[]} */
            const lends = [];
            for (let slot = 0; slot < lastLent.length; slot++)
            {
                const from = starts[slot];
                if (from < address + length && from + lengths[slot] > address
                    && !isRead(lastLent[slot]))
                {
                    lends.push(lastLent[slot]);
                }
            }
            leaving.push({ address, length, lends, give });
            leavingBytes += length;
            if (lends.length === 0)
            {
                giveRead();
            }
        },
        giveRead,
        giveHeard(){
            if (heard)
            {
                heard = false;
                giveRead();
            }
        },
        leaving: ()=>leaving.length,
        leavingSent: ()=>leaving.some(({ lends })=>!lends.some(lend=>unsent.includes(lend))),
        leavingMost: ()=>leavingBytes > LEAVING_BYTES,
        claim,
        sentAs(lend){
            for (let k = 0; k < apart.length; k++)
            {
                if (apart[k].was === lend)
                {
                    return apart[k].lend;
                }
            }
            return lend;
        },
        claimAtEnd,
        recordEnded(){
            for (let at = 0; at < owed.length; at += 2)
            {
                claim(owed.at(at), owed.at(at + 1));
            }
            owed.clear();
        },
        reader,
        close(){
            // Once: a sender ended twice (its root and then its process) ends its side once.
            if (!closed)
            {
                closed = true;
                kept === null || lender.dropRoom(kept);
                kept = null;
                outside(closeWaiting);
                // cold: once a root.
                apart.forEach(({ at })=>run?.give(at));
                apart = [];
                giveRead();
                // What it kept in the memory is let go of: it reads nothing now.
                reader.look?.();
                // The rings close after this one: until then the place is the lending's.
                atEnd = figures();
            }
        },
        watch,
        diagnostics: ()=>atEnd ?? figures(),
    };
    /** `lend` of bytes whose frames are kept. @param {number} address @param {number} length
     * @param {string} kind */
    const lendOpen = (address, length, kind)=>self.lend(address, length, kind);
    return self;
}

/**
 * @typedef {(address: number, length: number, reader: PageReader,
 *     lend: (address: number, length: number, kind: string) => number, kind: string) => number}
 *     KeepRead  the memory layer's `keepRead`
 */

/** @typedef {Object} BorrowerSide @property {ReturnType<typeof createWriteStamps>} stamps
 * @property {ReturnType<typeof openBorrower>} lends  Cellar's reading side, by places
 * @property {(address: number, length: number) => number} placed  a span's place, or -1
 * @property {(address: number, length: number) => boolean} putOut  whether that is for the disk
 * @property {(end: number) => Uint8Array} memory  the lending's memory, as far as `end` at least
 * @property {number} from  where the program's memory begins in the lending's
 * @property {(end: number) => Uint8Array} past  the same from `from` on: a place a small number
 * @property {(detail: string) => void} lost  told what a call was to read and no place has
 * @property {() => void} close  the side ended and the lending given back to the run
 */

/**
 * With `reading`, what a played device reads through in place of its memory: a capture's,
 * which writes down what is read.
 *
 * @typedef {BorrowerSide & { reading?: (memory: any) => any }} Borrower
 */

/**
 * The played side's thread in the run's memory (Cellar's `joined`, `openMemory`).
 *
 * @typedef {Pick<import('@bottlify/cellar').MemoryHandle,
 *     'identity' | 'memory' | 'give' | 'place'>} BorrowerRun
 */

/**
 * This thread's views of a memory, from its first byte (0) and from others, one each for all who
 * read it: a view of its own for each root kept the buffer that root had last needed, and each
 * buffer is counted at the memory's whole length. One goes with the last borrower that reads
 * through it.
 *
 * @type {WeakMap<object, Map<number, WholeView>>}
 */
const wholeOf = new WeakMap();
/** @typedef {{ view: Uint8Array, readers: number }} WholeView */
/** @param {object} memory @param {number} from @returns {WholeView} */
const wholeFrom = (memory, from)=>{
    const views = wholeOf.get(memory) ?? new Map();
    wholeOf.set(memory, views);
    const one = views.get(from) ?? { view: new Uint8Array(0), readers: 0 };
    views.set(from, one);
    one.readers++;
    return one;
};
/** @param {object} memory @param {number} from  `wholeFrom`'s, read through no more */
const wholeLeft = (memory, from)=>{
    const views = wholeOf.get(memory);
    const one = views?.get(from);
    if (one && --one.readers === 0)
    {
        views?.delete(from);
    }
};
/**
 * The memory has another buffer: the views from other bytes are made on it too, as a process
 * that draws nothing asks for none and would keep the old.
 *
 * @param {object} memory @param {ArrayBufferLike} buffer
 */
const wholeMoved = (memory, buffer)=>{
    wholeOf.get(memory)?.forEach((one, from)=>{
        if (one.view.buffer !== buffer && one.view.byteLength > 0)
        {
            one.view = new Uint8Array(buffer, from);
        }
    });
};

/**
 * The reading side, on the played side's thread.
 *
 * @param {import('@bottlify/cellar').LendingMemory} lending
 * @param {Borrower['placed']} placed  as the lender found it (`placeOf`): the frame table
 *     holds while a range is lent
 * @param {BorrowerRun} run  this thread's part of the run, which takes the lending back
 * @param {Borrower['lost']} [lost] @param {number} [from] @param {Borrower['putOut']} [putOut]
 * @returns {Borrower}
 */
export function createBorrower(lending, placed, run, lost = ()=>{}, from = 0, putOut = ()=>false){
    const stamps = createWriteStamps(run);
    const lends = openBorrower(lending, { base: 0 }, { identity: run.identity });
    // As long as this thread last saw the memory, made again where a place lies past them: the
    // lender's thread may have grown it for that place, and a view that ends before it would give
    // fewer bytes and say nothing. At every read of a draw, so one that reaches costs a compare.
    const whole = wholeFrom(lending.memory, 0);
    const past = wholeFrom(lending.memory, from);
    const held = lending.memory instanceof WebAssembly.Memory ? lending.memory
        : { buffer: lending.memory };
    return {
        lends,
        from,
        past(end){
            if (past.view.byteLength < end)
            {
                past.view = new Uint8Array(bufferReaching(held, from + end), from);
                wholeMoved(lending.memory, past.view.buffer);
            }
            return past.view;
        },
        lost,
        putOut,
        stamps,
        placed,
        memory(end){
            const view = viewReaching(whole.view, held, end);
            if (view !== whole.view)
            {
                whole.view = view;
                wholeMoved(lending.memory, view.buffer);
            }
            return view;
        },
        close(){
            // Refused the second time: a view is left once.
            lends.close();
            wholeLeft(lending.memory, 0);
            wholeLeft(lending.memory, from);
            stamps.close();
            // The lender closed first (its rings closed after it), so nothing writes here.
            run.give(lending.at);
        },
    };
}
