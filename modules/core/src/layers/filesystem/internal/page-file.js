/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The writable layer of a run's volume, its pieces kept in the run's cache:
 * a piece being written is memory the cache holds for it (`hold`), then put
 * in the cache as a body of its own, the only copy (the cache keeps it in
 * shared memory and writes it to the run's folder for room or when idle,
 * never letting it go), and read from there in place. No byte the program
 * wrote is outside the run's one budget.
 *
 * An installer writes gigabytes -- its own setup files unpacked, then what it
 * installs -- and a writable layer in memory held every byte of it on the
 * engine's thread until the tab was ended. A store of its own beside the
 * cache, a pool of pieces and a file on the disk, was a second budget and a
 * second disk neither of which the run's memory saw. A guest's ReadFile and
 * WriteFile answer synchronously, and so does the cache on the thread that
 * holds its keeper, which is the thread that holds the volume: a process in a
 * worker of its own reaches the volume across its link.
 *
 * Two parts: the page file (`createPageFile`), which knows pieces and nothing
 * of paths, shared by every drive of a run; and a store over it
 * (`createPageFileStore`), which keeps the same contract, answer for answer,
 * as the store in memory (`memory-store.js`) -- the differential gate holds
 * the two to that.
 */

import { NoRoom, zero } from '@bottlify/cellar';
import { putAt, putPart } from '../../../system/put.js';
import { ErrorCode, fsError } from './errors.js';
import { PIECE_SIZE, SMALLEST_PIECE, readFromInto, zeroes } from './memory-store.js';
import { URGENT } from './urgent.js';
import { UNDER } from '../../../system/laid-image.js';

/**
 * Where the pieces are kept: one space of the run's cache, its bodies only
 * copies (`cacheSpace` with `onlyCopy` and `disk: 'run'`). `with` reads a body
 * in place, brought back from the disk first where it is cold (`wait`); `put`
 * replaces a body whole, false where the cache has no room for it; `hold` is
 * memory written and read in place until released, null where there is no room.
 *
 * @typedef {Object} PieceSpace
 * @property {<T>(key: string, read: (body: Uint8Array) => T,
 *     options?: { wait?: boolean }) => T | undefined} with
 * @property {(key: string, bytes: Uint8Array,
 *     options?: { urgent?: boolean }) => boolean} put
 * @property {(key: string) => void} drop
 * @property {(prefix: string) => void} dropPrefix  every body under `prefix`
 * @property {(key: string) => 'hot' | 'cold' | null} look
 * @property {(key: string, length: number, options?: { urgent?: boolean })
 *     => { bytes: Uint8Array, release: () => void } | null} hold
 */

/**
 * A piece of a file: its bytes while it is being written (`bytes`, held by the cache until
 * `release`), else the cache's body of it (`kept`), else a read-only source's still
 * (`from`). `refs` count the file and what a `contents` handed out: held by more than one,
 * it is copied before it is changed. `pin` is the last write that held a view of it.
 *
 * @typedef {{ key: string, length: number, bytes: Uint8Array | null,
 *     release: (() => void) | null, kept: boolean, refs: number, from: Sourced | null,
 *     pin: number }} Piece
 */

/**
 * Where a piece's bytes lie in a file of a source (`over`).
 *
 * @typedef {{ source: import('./memory-store.js').SourceStore, path: string, at: number }} Sourced
 */

/**
 * @typedef {ReturnType<typeof createPageFile>} PageFile
 */

/**
 * The bytes of pieces being written held at most: an installer's writes of a
 * few kilobytes each fill a piece before it is put, so a piece is put once,
 * not once a write; past this the least recently written are put.
 */
export const WORKING_BYTES = 8 * 1024 * 1024;

/**
 * Trims a cache that had no room skips before it tries to put again, nothing
 * of this file let go of meanwhile: a refusal costs a look at the cache, and
 * a trim follows every write.
 */
const RETRY_EVERY = 256;

/**
 * A `Put` that copies into `target`, or is filled there by a device.
 *
 * @param {Uint8Array} target @returns {import('./memory-store.js').Put}
 */
const putTo = target=>Object.assign(
    (/** @type {Uint8Array} */ bytes, /** @type {number} */ at)=>target.set(bytes, at), {
        into: (/** @type {number} */ at, /** @type {number} */ length)=>
            target.subarray(at, at + length),
        adopted: ()=>{},
    });

/** How long room made for a write waits for it. */
const ASIDE_MS = 1000;
/** The code of a read of a piece the store could not bring back now. */
export const PIECE_AWAY = 'PIECE_AWAY';

/**
 * A page file over `space`, holding at most `workingBytes` of pieces being
 * written.
 *
 * A put the cache refuses is made again once its writer has let go of its bytes (`putOwed`),
 * waiting for room then. Refused so too - no room left, its disk refusing, or no disk - it is
 * said once through `onFailure`: the pieces stay held, and nothing
 * the program wrote is lost; they are put again once the cache may have room:
 * a body of this file let go of (a file deleted or cut, a piece brought in),
 * or every `RETRY_EVERY` trims. Memory for a piece the cache will not hold
 * even once the pieces being written are put is a full disk: the write is
 * refused (`DISK_FULL`) before it changes anything. What is lost is said once
 * each through `onFailure` as a loss: a write refused, a piece the cache could
 * not bring back to be read.
 *
 * @param {PieceSpace} space
 * @param {{ workingBytes?: number,
 *     onFailure?: (error: Error, severity?: 'loss') => void,
 *     onClosed?: () => void }} [options]
 *     `onClosed`: the page file is done, after `close` and the last contents
 *     handed out were released
 */
export function createPageFile(space, { workingBytes = WORKING_BYTES, onFailure,
    onClosed } = {})
{
    /** The pieces being written, held, least recently written first. @type {Set<Piece>} */
    const working = new Set();
    let workingTotal = 0;
    /** The most held at once: held memory cannot go to the disk, whatever the cache lacks. */
    let workingPeak = 0;
    /** The number the next piece's body is named by. */
    let next = 1;
    /** The number the next hold is named by: a piece grown holds two at once. */
    let nextHold = 0;
    /** The pieces the cache holds a body of, and their bytes. @type {Set<Piece>} */
    const kept = new Set();
    let keptBytes = 0;
    /** The cache's last refusal of a put, said once. @type {Error | null} */
    let refused = null;
    /** The bytes the last write refused for a full disk had no room for. */
    let wanted = PIECE_SIZE;
    /** The stored piece they were to be a copy of. @type {Piece | null} */
    let wantedOf = null;
    /** Such copies made (`copyAside`), each its piece's bytes as they are in the store.
     * @type {Map<Piece, { bytes: Uint8Array, release: () => void }>} */
    const copies = new Map();
    /** Room made for the write to come (`makeRoom`), held: free, another would have it by then.
     * @type {{ bytes: Uint8Array, release: () => void }[]} */
    const aside = [];
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let asideUntil;
    /** Whether the write under way may take the programs' frames for its pieces. */
    let urgent = false;
    /** The first write refused for a full disk, said once. @type {Error | null} */
    let full = null;
    /** The first piece the cache could not bring back to be read, said once. @type {Error | null} */
    let unread = null;
    /** Trims since the cache refused with nothing of this file let go of: none try to put. */
    let stalled = -1;
    /** Whether `putOwed` is to come. */
    let owed = false;
    /** Whether the last refusal (`stalled`) was of a put that waited for room. */
    let futile = false;
    /** The number of the write in progress: no trim puts a piece it pinned (`pin`). */
    let writing = 1;
    /** The piece written last, the last of `working`: most writes go on in it. @type {Piece | null} */
    let newest = null;
    let closing = false;
    let closed = false;
    /** Contents handed out and not yet released, which keep the page file past `close`. */
    let outstanding = 0;
    const counts = { put: 0, putBytes: 0, readBytes: 0, loaded: 0, copied: 0,
        copiedBytes: 0, shared: 0, sharedBytes: 0, holds: 0, diskFull: 0, unreadPieces: 0 };

    /** The cache's body of `piece` let go of, where it has one. @param {Piece} piece */
    const forget = piece=>{
        // Of what it was in the store.
        copies.get(piece)?.release();
        copies.delete(piece);
        if (piece.kept)
        {
            space.drop(piece.key);
            piece.kept = false;
            kept.delete(piece);
            keptBytes -= piece.length;
            stalled = -1;
        }
    };

    /** The cache had no room: said the first time that waiting for it (`waited`) found none.
     * @param {boolean} waited */
    const refuse = waited=>{
        stalled = 0;
        futile = waited;
        if (waited && !refused)
        {
            refused = new Error('the run\'s cache has no room for what the program wrote');
            onFailure?.(refused);
        }
    };

    /** Whether the cache took a body. @param {string} key @param {Uint8Array} bytes
     * @param {typeof URGENT} [how] */
    const taken = (key, bytes, how)=>{
        try
        {
            return space.put(key, bytes, how);
        }
        catch (e){
            if (!(e instanceof NoRoom))
            {
                throw e;
            }
            return false;
        }
    };

    /**
     * Puts `piece`, being written, in the cache, its held memory let go of:
     * false where the cache refused it, which then stays held.
     *
     * @param {Piece} piece @param {typeof URGENT} [how]
     */
    const putOne = (piece, how)=>{
        const bytes = /** @type {Uint8Array} */ (piece.bytes);
        if (!taken(piece.key, bytes, how))
        {
            refuse(how !== undefined);
            return false;
        }
        stalled = -1;
        if (!piece.kept)
        {
            piece.kept = true;
            kept.add(piece);
            keptBytes += piece.length;
        }
        working.delete(piece);
        workingTotal -= piece.length;
        counts.put++;
        counts.putBytes += bytes.length;
        piece.release?.();
        piece.bytes = null;
        piece.release = null;
        return true;
    };

    /**
     * Puts the least recently written piece no write holds a view of, for
     * room: false where there is none, or the cache refused it.
     *
     * @param {typeof URGENT} [how]
     */
    const putOldest = how=>{
        for (const piece of working)
        {
            if (piece.pin !== writing)
            {
                return putOne(piece, how);
            }
        }
        return false;
    };

    /**
     * Memory of the cache's, zeroes, held for a piece; null where it has none.
     *
     * @param {number} length @param {typeof URGENT} [how]
     */
    const takeHeld = (length, how)=>{
        try
        {
            const got = space.hold(`w${nextHold++}`, length, how);
            if (got)
            {
                counts.holds++;
                // The cache's shared memory: eight bytes a store.
                zero(got.bytes, 0, got.bytes.length);
            }
            return got;
        }
        catch (e){
            if (!(e instanceof NoRoom))
            {
                throw e;
            }
            return null;
        }
    };

    /** Whether a piece's bytes lie in the store alone. @param {Piece} piece */
    const isStored = piece=>piece.kept && !piece.bytes;
    /**
     * What a write is refused with for want of `length` bytes, which `makeRoom` may still make.
     *
     * @param {number} length @param {Piece | null} [piece]  a stored one they are to be a copy of
     */
    const noRoomFor = (length, piece = null)=>{
        if (urgent)
        {
            sayFull();
        }
        counts.diskFull++;
        wanted = length;
        wantedOf = piece;
        return fsError(ErrorCode.DISK_FULL,
            `the run's cache has no room to hold ${length} bytes the program writes`);
    };

    /**
     * `length` bytes of zeroes held in the cache: room made by putting the
     * pieces being written, which a body may take to the disk and a hold may
     * not; a full disk (`DISK_FULL`) where none is left, which `makeRoom` may still make.
     *
     * @param {number} length @param {Piece | null} [piece]  as `noRoomFor`'s
     * @returns {{ bytes: Uint8Array, release: () => void }}
     */
    const holdBytes = (length, piece = null)=>{
        const ready = aside.findIndex(one=>one.bytes.length === length);
        if (ready >= 0)
        {
            return aside.splice(ready, 1)[0];
        }
        for (;;)
        {
            const got = takeHeld(length);
            if (got)
            {
                return got;
            }
            if (!putOldest())
            {
                break;
            }
        }
        if (urgent)
        {
            const got = takeHeld(length, URGENT);
            if (got)
            {
                return got;
            }
        }
        throw noRoomFor(length, piece);
    };

    /**
     * Room for the piece a write was refused as a full disk for (`wanted`), and for one more
     * where there is any: a guest frame reaches into two at most. For a caller that has let go of
     * the bytes it writes, a frame lent being given away under it. False where nothing can go.
     * Kept for that write until one is made, or for `ASIDE_MS`: it may never come.
     *
     * @param {boolean} [ofFrames]  asked of the programs' frames too, which one that stands in
     *     this call cannot give
     */
    const makeRoom = (ofFrames = true)=>{
        const how = ofFrames ? URGENT : undefined;
        // Another's write may be answered in these waits, and ask for room of its own.
        const [length, piece] = [wanted, wantedOf];
        clearTimeout(asideUntil);
        const made = piece !== null && isStored(piece) ? copyAside(piece, length, how)
            : holdAside(length, how);
        asideUntil = setTimeout(letAside, ASIDE_MS);
        return made;
    };
    /** Two runs of `length` bytes aside, or one. @param {number} length
     * @param {typeof URGENT} [how] */
    const holdAside = (length, how)=>{
        const rooms = aside.filter(one=>one.bytes.length === length).length;
        /** @type {typeof aside} */
        const got = [];
        for (let one = rooms; one < 2; one++)
        {
            const room = takeHeld(length, how);
            room && got.push(room);
        }
        aside.push(...got);
        return rooms + got.length > 0;
    };
    /**
     * A stored piece's bytes in a room of `length` for the write to go on in: it is brought back
     * and copied here, where both may be waited for. Room alone would not do for it: what a hold
     * lets go of is no place for a body.
     *
     * @param {Piece} piece @param {number} length @param {typeof URGENT} [how]
     */
    const copyAside = (piece, length, how)=>{
        const held = takeHeld(length, how);
        if (held === null)
        {
            return false;
        }
        if (!copyStored(piece, putTo(held.bytes)))
        {
            held.release();
            // Held by now, its write goes on in what it is.
            return !isStored(piece);
        }
        copies.get(piece)?.release();
        copies.set(piece, held);
        return true;
    };
    /** What a write left of the room made for it, let go of. */
    const letAside = ()=>{
        clearTimeout(asideUntil);
        while (aside.length > 0)
        {
            aside.pop()?.release();
        }
        // Seldom any, and this is asked at every write.
        if (copies.size > 0)
        {
            for (const held of copies.values())
            {
                held.release();
            }
            copies.clear();
        }
    };

    /** A write refused for good, said once as a loss: the disk is full. */
    const sayFull = ()=>{
        letAside();
        if (!full)
        {
            full = fsError(ErrorCode.DISK_FULL,
                'the run\'s cache has no room for what the program writes, nor its frames any');
            onFailure?.(full, 'loss');
        }
    };

    /**
     * Puts the least recently written pieces in the cache until those held
     * fit: each replaces the body it had there.
     */
    const trim = ()=>{
        if (workingTotal <= workingBytes)
        {
            return;
        }
        const waits = stalled >= 0 && ++stalled % RETRY_EVERY !== 0;
        for (let more = !waits; more;)
        {
            more = putOldest() && workingTotal > workingBytes;
        }
        // Not where waiting for room found none either: each try may wait a second.
        if (workingTotal > workingBytes && !owed && !closing && !(waits && futile))
        {
            owed = true;
            queueMicrotask(putOwed);
        }
    };
    /**
     * What `trim` could not put, once the writer has its bytes back, or its call is over. Till
     * then they are lent to the write and no page of the program can go for the room; held on,
     * the pieces filled the memory, as nothing held can leave it.
     */
    const putOwed = ()=>{
        if (!owed)
        {
            return;
        }
        owed = false;
        for (let more = !closed; more;)
        {
            more = workingTotal > workingBytes && putOldest(URGENT);
        }
    };

    /**
     * Hands `length` bytes of `piece` from `within` to `put`, views of where
     * they lie, valid inside the call.
     *
     * @param {Piece} piece @param {number} within @param {number} length
     * @param {import('./memory-store.js').Put} put
     */
    const read = (piece, within, length, put)=>{
        if (piece.bytes)
        {
            putPart(put, piece.bytes, within, length, 0);
            return;
        }
        if (piece.from)
        {
            const { source, path, at } = piece.from;
            const got = readFromInto(source, path, at + within, length, put);
            if (got !== length)
            {
                throw new Error(`page file: "${path}" answered ${got} of the ${length} bytes at`
                    + ` ${at + within} its source listed`);
            }
            return;
        }
        readKept(piece, within, length, put);
    };

    /**
     * Whether `part` had the body of a piece in the store, waited for where it is cold. A wait
     * the cache ends with no room is a no as any: there may be some once a piece held is put.
     *
     * @param {Piece} piece @param {(body: Uint8Array) => boolean} part
     */
    const broughtBack = (piece, part)=>{
        try
        {
            return space.with(piece.key, part, { wait: true }) === true;
        }
        catch (e){
            if (!(e instanceof NoRoom))
            {
                throw e;
            }
            return false;
        }
    };

    /**
     * `broughtBack`, for room the pieces being written make as they are put where there is no
     * other: a body can go to the disk, held memory cannot.
     *
     * @param {Piece} piece @param {(body: Uint8Array) => boolean} part
     */
    const bringBack = (piece, part)=>{
        while (!broughtBack(piece, part))
        {
            if (space.look(piece.key) !== 'cold' || !putOldest())
            {
                return false;
            }
        }
        return true;
    };

    /**
     * A stored piece not brought back: its memory all held, or only copies a full disk will not
     * take, or no room to be made in the call that reads. That one asks again once it is over
     * (`PIECE_AWAY`); `say`, by who gives up, tells of it as a loss, once.
     *
     * @param {Piece} piece
     */
    const awayError = piece=>{
        counts.unreadPieces++;
        const error = Object.assign(new Error('page file: the run\'s cache has no room to bring'
            + ` back a piece of ${piece.length} bytes the program wrote`), { code: PIECE_AWAY,
            say: ()=>{
                if (!unread)
                {
                    unread = error;
                    onFailure?.(error, 'loss');
                }
            } });
        return error;
    };

    /**
     * `read` of a piece that lies in the store. Apart, as the write that is urgent: a function
     * with a closure in it is given a scope at every call by JavaScriptCore.
     *
     * @param {Piece} piece @param {number} within @param {number} length
     * @param {import('./memory-store.js').Put} put
     */
    const readKept = (piece, within, length, put)=>{
        const part = (/** @type {Uint8Array} */ body)=>{
            putPart(put, body, within, length, 0);
            return true;
        };
        if (!bringBack(piece, part))
        {
            throw awayError(piece);
        }
        counts.readBytes += length;
    };

    /** A stored piece's bytes handed `to`, brought back for it: whether they were.
     * @param {Piece} piece @param {ReturnType<typeof putTo>} to */
    const copyStored = (piece, to)=>bringBack(piece, body=>{
        to(body.subarray(0, piece.length), 0);
        return true;
    });

    /**
     * Fill the final hold before publishing it to the working set. With no room for it, or for
     * its source to come back, the write is a full disk's: its caller lets go of its bytes and
     * has the copy made (`makeRoom`).
     * @param {Piece} piece @param {number} length
     */
    const copyHeld = (piece, length)=>{
        const ready = copies.get(piece);
        if (ready?.bytes.length === length)
        {
            copies.delete(piece);
            return ready;
        }
        const held = holdBytes(length, isStored(piece) ? piece : null);
        try
        {
            // Looked at now: for the room it may have been put in the store itself.
            if (!isStored(piece))
            {
                read(piece, 0, piece.length, putTo(held.bytes));
            }
            else if (!copyStored(piece, putTo(held.bytes)))
            {
                throw noRoomFor(length, piece);
            }
            return held;
        }
        catch (e){
            held.release();
            throw e;
        }
    };

    const finishClose = ()=>{
        if (!closed)
        {
            closed = true;
            onClosed?.();
        }
    };

    /**
     * A store can be gone before the last reader. Keep the registry on the
     * page file, holding only the same sparse list as the reader.
     * @param {(Piece | undefined)[]} pieces @param {number} [end] @returns {void}
     */
    const letGo = (pieces, end = pieces.length)=>{
        try
        {
            /** @type {unknown[] | undefined} */
            let failures;
            for (let i = 0; i < end; i++)
            {
                const piece = pieces[i];
                if (piece)
                {
                    try
                    {
                        pageFile.release(piece);
                    }
                    catch (e){
                        (failures ??= []).push(e);
                    }
                }
            }
            if (failures)
            {
                throw new AggregateError(failures, 'page file: snapshot release failed');
            }
        }
        finally
        {
            outstanding--;
            if (closing && outstanding === 0)
            {
                finishClose();
            }
        }
    };
    // Only an explicit release has a caller to catch a cleanup failure.
    const loans = new FinalizationRegistry((/** @type {(Piece | undefined)[]} */ pieces)=>{
        try
        {
            letGo(pieces);
        }
        catch (e){
            const error = e instanceof Error ? e
                : new Error('page file: snapshot release failed', { cause: e });
            try
            {
                onFailure?.(error, 'loss');
            }
            catch (_e){
                console.error(error, _e);
            }
        }
    });

    const pageFile = {
        /** @param {number} length @param {Piece} [source] @returns {Piece} */
        make(length, source){
            const held = source ? copyHeld(source, length) : holdBytes(length);
            /** @type {Piece} */
            const piece = { key: String(next++), length, bytes: held.bytes,
                release: ()=>held.release(),
                kept: false, refs: 1, from: null, pin: 0 };
            working.add(piece);
            newest = piece;
            workingTotal += length;
            workingPeak = Math.max(workingPeak, workingTotal);
            return piece;
        },

        read,

        /**
         * A piece whose bytes are a source's still: nothing of it is held here.
         *
         * @param {Sourced} from @param {number} length @returns {Piece}
         */
        over: (from, length)=>({ key: String(next++), length, bytes: null, release: null,
            kept: false, refs: 1, from, pin: 0 }),

        /**
         * A piece one write fills whole, put in the cache from where its
         * bytes lie: nothing of it is held, as a piece filled a write at a
         * time is until it is put. Null where the cache would not take it
         * (refused, said once): the write holds it instead.
         *
         * @param {Uint8Array} bytes @returns {Piece | null}
         */
        whole(bytes){
            if (stalled >= 0)
            {
                return null;
            }
            /** @type {Piece} */
            const piece = { key: String(next++), length: bytes.length, bytes: null, release: null,
                kept: true, refs: 1, from: null, pin: 0 };
            if (!space.put(piece.key, bytes))
            {
                refuse(false);
                return null;
            }
            kept.add(piece);
            keptBytes += piece.length;
            counts.put++;
            counts.putBytes += bytes.length;
            return piece;
        },

        /**
         * A piece's bytes to change, held until `trim` puts it. Its body in
         * the cache is let go of as it is brought in: a piece is in one
         * place, so every byte written is held once, and a body is never
         * stale.
         *
         * @param {Piece} piece @returns {Uint8Array}
         */
        change(piece){
            if (!piece.bytes)
            {
                const bytes = pageFile.grow(piece, piece.length);
                counts.loaded++;
                return bytes;
            }
            if (piece !== newest)
            {
                working.delete(piece);
                working.add(piece);
                newest = piece;
            }
            return piece.bytes;
        },

        /**
         * The piece to change: this one, or a copy of it where something else
         * holds it too.
         *
         * @param {Piece} piece @param {number} [length] @returns {Piece}
         */
        own(piece, length = piece.length){
            if (piece.refs <= 1)
            {
                return piece;
            }
            const copy = pageFile.make(length, piece);
            pageFile.release(piece);
            counts.copied++;
            counts.copiedBytes += piece.length;
            return copy;
        },

        /**
         * Brings a piece of one holder into the working set, growing it
         * with zeroes in the same operation if needed.
         *
         * @param {Piece} piece @param {number} length @returns {Uint8Array}
         */
        grow(piece, length){
            const held = copyHeld(piece, length);
            try
            {
                forget(piece);
                piece.release?.();
            }
            catch (e){
                held.release();
                throw e;
            }
            if (working.delete(piece))
            {
                workingTotal -= piece.length;
            }
            piece.bytes = held.bytes;
            piece.release = ()=>held.release();
            piece.from = null;
            piece.length = length;
            working.add(piece);
            newest = piece;
            workingTotal += length;
            workingPeak = Math.max(workingPeak, workingTotal);
            return piece.bytes;
        },

        /**
         * Keeps the views a write holds of `piece` from being put for room
         * until `unpin`: a write takes every piece it needs before it changes
         * any, so a full disk refuses it whole.
         *
         * @param {Piece} piece
         */
        pin(piece){
            piece.pin = writing;
        },

        unpin(){
            writing++;
        },

        /** @param {Piece} piece */
        hold(piece){
            piece.refs++;
        },

        /** A file made of another's pieces, none of its bytes moved: said for a report.
         * @param {number} bytes */
        shared(bytes){
            counts.shared++;
            counts.sharedBytes += bytes;
        },

        /** @param {Piece} piece */
        release(piece){
            piece.refs--;
            if (piece.refs > 0)
            {
                return;
            }
            if (working.delete(piece))
            {
                workingTotal -= piece.length;
            }
            piece.release?.();
            piece.bytes = null;
            piece.release = null;
            forget(piece);
        },

        trim,

        /**
         * Puts a piece now, not once the bound is passed: what brings a file in
         * whole does not come back to it.
         *
         * @param {Piece} piece
         */
        finish(piece){
            if (piece.bytes && stalled < 0)
            {
                putOne(piece);
            }
        },

        /**
         * Where a snapshot's pieces lie, for frames filled from them on any thread: a list
         * of their bodies' names, a body beside them (`BodiesPlace`'s `list`), `drop` its end.
         * Null where a piece being written cannot be put, or one still a source's does not
         * lie in the run's cache to be read at once.
         *
         * @param {(Piece | undefined)[]} pieces @param {number} size
         * @returns {{ place: import('./memory-store.js').FilePlace, drop: () => void } | null}
         */
        placed(pieces, size){
            const first = pieces.find(piece=>piece?.from)?.from;
            const under = first ? first.source.placeOf?.(first.path, false) ?? null : null;
            if (first && (!under?.atOnce || PIECE_SIZE % under.blockSize !== 0
                || pieces.some((piece, index)=>piece?.from
                    && (piece.from.source !== first.source || piece.from.path !== first.path
                        || piece.from.at !== index * PIECE_SIZE
                        // Cut short: zeroes follow, where the source goes on.
                        || piece.length < Math.min(PIECE_SIZE, under.size - piece.from.at)))))
            {
                return null;
            }
            const words = new Uint32Array(Math.ceil(size / PIECE_SIZE));
            for (const [index, piece] of pieces.entries())
            {
                if (piece?.bytes && !putOne(piece))
                {
                    return null;
                }
                if (piece && index < words.length)
                {
                    words[index] = piece.from ? UNDER : Number(piece.key);
                }
            }
            const list = `l${next++}`;
            if (!space.put(list, new Uint8Array(words.buffer)))
            {
                return null;
            }
            return { place: { space: 'pages', prefix: '', firstBlock: 0, blockSize: PIECE_SIZE,
                size, list, under, atOnce: true, missing: [] }, drop: ()=>{
                space.drop(list);
            } };
        },

        /** @param {object} token @param {(Piece | undefined)[]} pieces */
        lend(token, pieces){
            outstanding++;
            let end = 0;
            try
            {
                for (; end < pieces.length; end++)
                {
                    const piece = pieces[end];
                    if (piece)
                    {
                        pageFile.hold(piece);
                    }
                }
                loans.register(token, pieces, token);
            }
            catch (e){
                letGo(pieces, end);
                throw e;
            }
        },
        /** @param {object} token @param {(Piece | undefined)[]} pieces */
        unlend(token, pieces){
            if (loans.unregister(token))
            {
                letGo(pieces);
            }
        },

        /**
         * Done once nothing handed out still reads from it: a save under way
         * when the run ends reads its files to the end.
         */
        close(){
            closing = true;
            letAside();
            if (outstanding === 0)
            {
                finishClose();
            }
        },

        makeRoom,
        owes: ()=>owed,
        putOwed,
        letAside,
        sayFull,

        /**
         * `work` with its pieces held of the programs' frames where need be.
         *
         * @param {() => void} work
         */
        urgently(work){
            urgent = true;
            try
            {
                work();
            }
            finally
            {
                urgent = false;
            }
        },

        /** Bytes of pieces being written, held in the cache. */
        workingBytes: ()=>workingTotal,

        diagnostics(){
            return {
                ...refused ? { refused: refused.message, stalled: stalled >= 0 } : {},
                ...full ? { full: full.message } : {},
                ...unread ? { unread: unread.message } : {},
                workingBytes: workingTotal,
                workingPeak,
                workingPieces: working.size,
                workingLimit: workingBytes,
                keptPieces: kept.size,
                keptBytes,
                ...counts,
                outstanding,
                closed,
            };
        },
    };
    return pageFile;
}

/**
 * A file of the store: its size and its pieces, a missing one all zeroes.
 *
 * @typedef {{ directory: boolean, size: number, pieces: (Piece | undefined)[] }} PagedFile
 */

/** Private so a consumer cannot insert the reader into the registry's retained list. */
const snapshotPieces = Symbol('page-file snapshot pieces');

/** @param {string} path */
function parentOf(path){
    const cut = path.lastIndexOf('\\');
    return cut < 0 ? '' : path.slice(0, cut);
}

/**
 * A writable store whose pieces live in `pageFile`. Several stores -- a run's
 * drives -- may stand on one page file, and hand contents between them
 * without copying.
 *
 * @param {PageFile} pageFile
 * @returns {import('./memory-store.js').WritableStore & { pageFile: PageFile }}
 */
export function createPageFileStore(pageFile){
    /** @type {Map<string, PagedFile>} */
    const entries = new Map();

    /** @param {string} path */
    const requireParent = path=>{
        const parent = parentOf(path);
        if (parent.length > 0 && !entries.get(parent)?.directory)
        {
            throw fsError(ErrorCode.PATH_NOT_FOUND, `No directory "${parent}" to hold "${path}"`);
        }
    };

    /** @param {string} path @returns {PagedFile} */
    const file = path=>{
        const entry = entries.get(path);
        if (entry && entry.directory)
        {
            throw fsError(ErrorCode.IS_A_DIRECTORY, `"${path}" is a directory`);
        }
        if (entry)
        {
            return entry;
        }
        requireParent(path);
        /** @type {PagedFile} */
        const created = { directory: false, size: 0, pieces: [] };
        entries.set(path, created);
        return created;
    };

    /** @param {string} path @returns {PagedFile} */
    const existing = path=>{
        const entry = entries.get(path);
        if (!entry || entry.directory)
        {
            throw fsError(ErrorCode.NOT_FOUND, `No file "${path}" to read`);
        }
        return entry;
    };

    /** @param {PagedFile} entry */
    const dropPieces = entry=>{
        for (const piece of entry.pieces)
        {
            if (piece)
            {
                pageFile.release(piece);
            }
        }
        entry.pieces = [];
    };

    /**
     * Hands `length` bytes of `pieces` from `offset` to `put`, at `into`
     * onward, each piece's part where it lies: in memory while it is being
     * written, else in the cache's body of it. Past a piece, and in one never
     * written, they are zeroes, handed too unless `zeroed` says the
     * destination holds them already.
     *
     * @param {(Piece | undefined)[]} pieces @param {number} offset @param {number} length
     * @param {import('./memory-store.js').Put} put @param {number} into @param {boolean} zeroed
     */
    const putOut = (pieces, offset, length, put, into, zeroed)=>{
        for (let done = 0; done < length;)
        {
            const at = offset + done;
            const piece = pieces[Math.floor(at / PIECE_SIZE)];
            const within = at % PIECE_SIZE;
            const span = Math.min(length - done, PIECE_SIZE - within);
            const held = piece ? Math.max(0, Math.min(span, piece.length - within)) : 0;
            if (held > 0)
            {
                const to = into + done;
                pageFile.read(/** @type {Piece} */ (piece), within, held, putAt(put, to));
            }
            if (held < span && !zeroed)
            {
                put(zeroes(span - held), into + done + held);
            }
            done += span;
        }
    };

    /**
     * Copies `length` bytes of `pieces` from `offset` into `out` at `into`;
     * past a piece, and in one never written, they are zeroes, which `out`
     * already holds.
     *
     * @param {(Piece | undefined)[]} pieces @param {number} offset @param {number} length
     * @param {Uint8Array} out @param {number} into
     */
    const copyOut = (pieces, offset, length, out, into)=>
        putOut(pieces, offset, length, putTo(out), into, true);

    /**
     * The bytes of the piece at `index`, this file's own and able to hold
     * `needed`, held to change: the store in memory's rule for its length
     * (`memory-store.js` `pieceFor`).
     *
     * @param {PagedFile} entry @param {number} index @param {number} needed
     * @returns {Uint8Array}
     */
    const pieceFor = (entry, index, needed)=>{
        const previous = entry.pieces[index];
        let length = previous?.length ?? (index > 0 ? PIECE_SIZE : SMALLEST_PIECE);
        while (length < needed)
        {
            length *= 2;
        }
        length = Math.min(length, PIECE_SIZE);
        const piece = previous ? pageFile.own(previous, length) : pageFile.make(length);
        entry.pieces[index] = piece;
        if (piece.length < length)
        {
            return pageFile.grow(piece, length);
        }
        return pageFile.change(piece);
    };

    /**
     * Contents another store of this page file takes without copying, read
     * a piece at a time by anyone else.
     *
     * @param {PagedFile} entry
     * @returns {import('./memory-store.js').FileContents}
     */
    const handOut = entry=>{
        const size = entry.size;
        const pieces = entry.pieces.slice();
        // Detached readers keep the token alive. The registered pieces
        // never refer back to the token or to the contents.
        const token = { released: false };
        /** @type {(() => void) | undefined} */
        let drop;
        /** @param {number} offset @param {number} length @param {Uint8Array} [into] */
        const read = (offset, length, into)=>{
            if (token.released)
            {
                throw new Error('page file: contents read after they were released');
            }
            const start = Math.min(Math.max(offset, 0), size);
            const span = Math.min(start + Math.max(length, 0), size) - start;
            if (into && into.length < span)
            {
                throw new RangeError('page file: read buffer too small');
            }
            // cold: a view for a file's last piece alone
            const out = into ? into.length === span ? into : into.subarray(0, span)
                : new Uint8Array(span);
            // A reused buffer also needs the zeroes between and past pieces.
            putOut(pieces, start, out.length, putTo(out), 0, !into);
            return out;
        };
        /** @type {import('./memory-store.js').PagedContents & { [snapshotPieces]: typeof pieces,
         *     released: boolean }} */
        const paged = {
            owner: pageFile,
            pieceCount: pieces.length,
            sourced: pieces.some(piece=>piece?.from),
            [snapshotPieces]: pieces,
            get released(){
                return token.released;
            },
            /** @param {number} index */
            piece(index){
                if (!pieces[index])
                {
                    return undefined;
                }
                const at = index * PIECE_SIZE;
                return read(at, Math.min(PIECE_SIZE, size - at));
            },
            read,
            /** Where it lies for a view's frames, until it is released (`placed`). */
            place(){
                const found = token.released ? null : pageFile.placed(pieces, size);
                drop = found?.drop;
                return found?.place ?? null;
            },
            release(){
                if (token.released)
                {
                    return;
                }
                token.released = true;
                drop?.();
                pageFile.unlend(token, pieces);
            },
        };
        // Released when nothing reaches what reads them any more: a reader
        // may keep the contents or only what reads them.
        /** @type {import('./memory-store.js').FileContents} */
        const contents = /** @type {any} */ ({ size, flat: null, pieceSize: PIECE_SIZE, paged });
        // Read whole only when a reader asks for pieces of its own: what a
        // store in memory takes, or an exit's files moved to the page.
        Object.defineProperty(contents, 'pieces', {
            enumerable: true,
            get: ()=>pieces.map((_, index)=>paged.piece(index)),
        });
        pageFile.lend(token, pieces);
        return contents;
    };

    /**
     * @param {string} path @param {number} offset @param {Uint8Array} bytes
     * @param {boolean} [urgent]  the room it needs is asked of the programs' frames too, by a
     *     caller that borrows none (`makeRoom`), and a refusal is said: it is for good
     */
    const write = (path, offset, bytes, urgent = false)=>{
        if (urgent)
        {
            writeUrgently(path, offset, bytes);
        }
        else
        {
            writeNow(path, offset, bytes);
        }
        pageFile.letAside();
    };

    /** @param {string} path @param {number} offset @param {Uint8Array} bytes */
    const writeUrgently = (path, offset, bytes)=>
        pageFile.urgently(()=>writeNow(path, offset, bytes));

    /** @param {string} path @param {number} offset @param {Uint8Array} bytes */
    const writeNow = (path, offset, bytes)=>{
        if (offset < 0)
        {
            throw fsError(ErrorCode.INVALID_PARAMETER, `Negative offset writing "${path}"`);
        }
        const entry = file(path);
        const { length } = bytes;
        /** Those the write fills whole, by index: put as they lie. @type {Map<number, Piece> | null} */
        let wholes = null;
        // Every piece the write needs is taken first, its bytes unchanged (a
        // copy, a longer piece, zeroes where none was): a full disk refuses
        // the write before any of it lands.
        try
        {
            for (let done = 0; done < length;)
            {
                const index = Math.floor((offset + done) / PIECE_SIZE);
                const within = (offset + done) % PIECE_SIZE;
                const span = Math.min(length - done, PIECE_SIZE - within);
                const whole = span === PIECE_SIZE
                    ? pageFile.whole(bytes.subarray(done, done + span)) : null;
                if (whole)
                {
                    (wholes ??= new Map()).set(index, whole);
                }
                else
                {
                    pieceFor(entry, index, within + span);
                    pageFile.pin(/** @type {Piece} */ (entry.pieces[index]));
                }
                done += span;
            }
        }
        catch (e){
            wholes?.forEach(whole=>pageFile.release(whole));
            throw e;
        }
        finally
        {
            pageFile.unpin();
        }
        for (let done = 0; done < length;)
        {
            const index = Math.floor((offset + done) / PIECE_SIZE);
            const within = (offset + done) % PIECE_SIZE;
            const span = Math.min(length - done, PIECE_SIZE - within);
            const whole = wholes?.get(index);
            const old = entry.pieces[index];
            if (whole)
            {
                if (old)
                {
                    pageFile.release(old);
                }
                entry.pieces[index] = whole;
            }
            else
            {
                /** @type {Uint8Array} */ (/** @type {Piece} */ (old).bytes).set(span === length
                    ? bytes : bytes.subarray(done, done + span), within);
            }
            done += span;
        }
        pageFile.trim();
        entry.size = Math.max(entry.size, offset + bytes.length);
    };

    return {
        pageFile,

        list(){
            return [...entries.entries()].map(([path, entry])=>({
                path,
                directory: entry.directory,
                size: entry.size,
            }));
        },

        /** @param {string} path */
        stat(path){
            const entry = entries.get(path);
            return entry ? { directory: entry.directory, size: entry.size } : null;
        },

        /** @param {string} path @param {number} offset @param {number} length */
        read(path, offset, length){
            const entry = existing(path);
            const start = Math.min(Math.max(offset, 0), entry.size);
            const end = Math.min(start + Math.max(length, 0), entry.size);
            const out = new Uint8Array(end - start);
            try
            {
                copyOut(entry.pieces, start, end - start, out, 0);
            }
            catch (e){
                /** @type {any} */ (e)?.say?.();
                throw e;
            }
            return out;
        },

        /**
         * read, handed to `put` piece by piece where the bytes lie.
         *
         * @param {string} path @param {number} offset @param {number} length
         * @param {import('./memory-store.js').Put} put
         */
        readInto(path, offset, length, put){
            const entry = existing(path);
            const start = Math.min(Math.max(offset, 0), entry.size);
            const end = Math.min(start + Math.max(length, 0), entry.size);
            putOut(entry.pieces, start, end - start, put, 0, false);
            return end - start;
        },

        write,

        /**
         * @param {string} path @param {import('./memory-store.js').SourceStore} source
         * @param {string} from  its path there @param {number} size
         */
        over(path, source, from, size){
            const entry = file(path);
            dropPieces(entry);
            for (let at = 0; at < size; at += PIECE_SIZE)
            {
                entry.pieces.push(pageFile.over({ source, path: from, at },
                    Math.min(PIECE_SIZE, size - at)));
            }
            entry.size = size;
        },

        /**
         * A file's bytes another's too, by its pieces: one is copied as either is written there.
         *
         * @param {string} from @param {string} path
         */
        shareInto(from, path){
            const { pieces, size } = existing(from);
            const entry = file(path);
            // Held before the others go: a file may be copied over itself.
            for (let index = 0; index < pieces.length; index++)
            {
                const piece = pieces[index];
                piece && pageFile.hold(piece);
            }
            dropPieces(entry);
            entry.pieces = pieces.slice();
            entry.size = size;
        },

        /** A file was copied with none of its bytes moved. @param {number} bytes */
        shared: bytes=>pageFile.shared(bytes),

        /** @param {string} path */
        bringIn(path){
            const entry = existing(path);
            for (const [index, piece] of entry.pieces.entries())
            {
                if (piece?.from)
                {
                    pieceFor(entry, index, piece.length);
                    pageFile.finish(/** @type {Piece} */ (entry.pieces[index]));
                    pageFile.trim();
                }
            }
        },

        /** @param {string} path @param {number} size */
        truncate(path, size){
            if (size < 0)
            {
                throw fsError(ErrorCode.INVALID_PARAMETER, `Negative size for "${path}"`);
            }
            const entry = file(path);
            if (size < entry.size)
            {
                // What lies past the new end reads as zeroes if the file grows
                // again, so the cut piece is cleared beyond it.
                const last = Math.floor(size / PIECE_SIZE);
                const within = size % PIECE_SIZE;
                const kept = Math.min(entry.pieces.length, within === 0 ? last : last + 1);
                for (const dropped of entry.pieces.splice(kept))
                {
                    if (dropped)
                    {
                        pageFile.release(dropped);
                    }
                }
                const piece = entry.pieces[last];
                if (within !== 0 && piece?.from)
                {
                    // A shorter piece of the source: what lies past a piece is zeroes.
                    entry.pieces[last] = pageFile.over(piece.from, Math.min(within, piece.length));
                    pageFile.release(piece);
                }
                else if (within !== 0 && piece)
                {
                    pieceFor(entry, last, piece.length).fill(0, within);
                    pageFile.trim();
                }
            }
            entry.size = size;
        },

        /** @param {string} path @returns {import('./memory-store.js').FileContents} */
        contents(path){
            return handOut(existing(path));
        },

        /**
         * Takes contents handed out: the same pieces where they are this page
         * file's, a copy a piece at a time where they are not.
         *
         * @param {string} path @param {import('./memory-store.js').FileContents} contents
         */
        adoptContents(path, contents){
            const paged = /** @type {any} */ (contents.paged);
            if (paged?.released)
            {
                throw new Error('page file: contents adopted after they were released');
            }
            const entry = file(path);
            dropPieces(entry);
            entry.size = 0;
            if (paged?.owner === pageFile)
            {
                entry.pieces = (paged[snapshotPieces] ?? paged.pieces).slice();
                for (const piece of entry.pieces)
                {
                    if (piece)
                    {
                        pageFile.hold(piece);
                    }
                }
                entry.size = contents.size;
                return;
            }
            for (let at = 0, index = 0; at < contents.size; at += PIECE_SIZE, index++)
            {
                const span = Math.min(PIECE_SIZE, contents.size - at);
                const part = contents.flat ? contents.flat.subarray(at, at + span)
                    : paged ? paged.piece(index) : contents.pieces[index]?.subarray(0, span);
                if (part)
                {
                    write(path, at, part);
                }
            }
            entry.size = contents.size;
        },

        /** @param {string} from @param {string} to */
        move(from, to){
            const entry = entries.get(from);
            if (!entry || entry.directory)
            {
                throw fsError(ErrorCode.NOT_FOUND, `No file "${from}" to move`);
            }
            if (entries.has(to))
            {
                throw fsError(ErrorCode.ALREADY_EXISTS, `"${to}" already exists`);
            }
            requireParent(to);
            entries.delete(from);
            entries.set(to, entry);
        },

        /** @param {string} path */
        remove(path){
            const entry = entries.get(path);
            if (!entry)
            {
                throw fsError(ErrorCode.NOT_FOUND, `Nothing at "${path}" to remove`);
            }
            dropPieces(entry);
            entries.delete(path);
        },

        /** @param {string} path */
        mkdir(path){
            if (entries.has(path))
            {
                throw fsError(ErrorCode.ALREADY_EXISTS, `"${path}" already exists`);
            }
            requireParent(path);
            entries.set(path, { directory: true, size: 0, pieces: [] });
        },

        makeRoom: urgent=>pageFile.makeRoom(urgent),
        owes: ()=>pageFile.owes(),
        putOwed: ()=>pageFile.putOwed(),
        sayFull: ()=>pageFile.sayFull(),

        /** The page file's pieces held in memory, every store on it together. */
        heldBytes: ()=>pageFile.workingBytes(),
    };
}
