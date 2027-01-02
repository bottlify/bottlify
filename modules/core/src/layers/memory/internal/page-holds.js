/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pages of the program's memory held from its stores while the graphics worker
 * reads them where they lie (`graphics/remote/fence.js`). A store there, or a host
 * write, has the readers claim the page (Cellar's `claim`), opens it and goes on.
 * Who reads what is the readers' own index (`PageReader.reads`, Cellar's `outOver`);
 * kept here are only the ranges closed, a few looked at per hold or trapped store,
 * so pages nothing reads any more open without a trap each, and a trapped store
 * opens the ranges over its page that its claim left read in place by nothing.
 *
 * A range nobody writes before it is read is kept (`keep`): its pages stay open, and only its
 * frames stay in the memory until then.
 */

/*
 * No hold waits for a store under way on another executor, its page tested and the bytes not
 * yet written: nothing in the program put it after the call that lends, so on Windows it may
 * land in what that call copies as well. One the program did put after finds the page held
 * (`held-stores.itest.js`). So a reader that reads lent bytes twice - OpenGL's client
 * indices, their bounds first and then the list - may find the two apart.
 */

import { KeptList } from '../../../system/kept-list.js';

/**
 * What reads pages where they lie (a graphics root's lender): asked of every page a
 * write or a trapped store reaches.
 *
 * @typedef {Object} PageReader
 * @property {(address: number, length: number) => number} reads  a lend that reads the
 *     range in place, or -1 where none does
 * @property {(lend: number) => string} kindOf  what a lend was lent as, for the waits' count
 * @property {(address: number, length: number) => boolean} claim  every lend over the
 *     range made safe to write over: false where a read did not end in time
 * @property {(lend: number) => boolean} readsInPlace  whether a lend of its still reads
 *     its range where it lies (not stashed, not done): one load, the look a closed range
 *     makes before asking `reads`
 * @property {() => boolean} closed  whether it closed: it reads nothing then
 * @property {() => void} [send]  has the other thread told of the lends it has not heard of, or
 *     copies them where that cannot be now: they read their ranges in place no more
 * @property {(() => void) | null} [look]  set by the first hold: opens the ranges whose reads
 *     have ended, a few loads, to be called where the reader hears of its lends' progress
 */

/**
 * A range closed: its reader, and the lend it was closed for once it is made (`lend`,
 * -1 before), whether it still reads in place the cheap look before the reader is asked; `walked`
 * where it was walked page by page already; `untested` for one not closed at all, whose
 * stores test no page (a thread's stack while stores through esp go untested): its reader
 * is to take its own copy at once.
 *
 * @typedef {{ address: number, length: number, reader: PageReader, lend: number,
 *     walked: boolean, untested?: boolean }} Hold
 */

/**
 * The answer for a range the program wrote while a lend of it was still to be read: it may
 * again, and pay a fault for the copy its claim makes. The reader is to copy it at once, or
 * to ask again.
 */
const REWRITTEN = Object.freeze({ lend: -1, rewritten: true });

/**
 * What is copied at the lend after such a race before the range is held again: 16 copies of
 * 40 KB, near what a fault costs over one (80 to 95 us, node 24, on the process's thread and
 * from an executor). So whatever comes, some twice the cheaper of the two is the most paid.
 */
const RACE_BYTES = 640 * 1024;

/** And the most, doubled at each race that follows at once. */
const MOST_RACE_BYTES = 16 * RACE_BYTES;

/** The pages raced for last, each in the place its number gives. */
const RACED_PAGES = 1024;

/** What is brought back and kept together. */
const FRAME = 0x10000;

/** Closed ranges looked at, at each hold or trapped store. */
const LOOKED_AT = 4;

/** The pages of a range still read walked at every look; a longer one is walked once. */
const WALKED_PAGES = 16;

/**
 * @param {Object} options
 * @param {(address: number, length: number) => true | string} options.close  Hold whole pages.
 *     Preserve existing holds. On failure answer why, without closing new pages.
 * @param {(address: number, length: number) => void} options.open  Open held pages.
 * @param {(address: number, length: number) => boolean} [options.pin]  Brings a range's frames
 *     back where they are out and keeps them in the memory: false where it cannot.
 * @param {(address: number, length: number) => void} [options.unpin]  Lets go of them.
 * @param {(detail: string) => void} options.lost  Report a reader that timed out
 *     before the write proceeds over unread bytes.
 * @param {(address: number, length: number) => boolean} [options.held]  Any page held?
 * @param {(address: number, length: number) => boolean} [options.untested]  May skip page checks?
 */
export function createPageHolds({ close, open: release, lost, held = ()=>true,
    untested = ()=>false, pin = ()=>true, unpin = ()=>{} })
{
    // One writer can borrow memory at a time. A competing writer can always
    // use an ordinary store. A reader must never see a partially written page.
    /** @type {{ from: number, end: number, finish: () => void } | null} */
    let writer = null;
    /** @param {number} address @param {number} length */
    const overlaps = (address, length)=>writer !== null && address < writer.end
        && address + length > writer.from;
    /** @param {number} address @param {number} length */
    const before = (address, length)=>{
        if (writer && overlaps(address, length))
        {
            writer.finish();
        }
    };
    /** An old reader's hold may still be on the sweep list. */
    const open = (/** @type {number} */ address, /** @type {number} */ length)=>{
        before(address, length);
        release(address, length);
    };
    /**
     * Who holds pages, each once: asked of every page a write or a store reaches. Walked by number,
     * as a walk of a set makes its iterator, and from the last, as one may go while it is walked.
     *
     * @type {PageReader[]}
     */
    const readers = [];
    /** The ranges closed and not looked at since, from `head` to `tail`: one list kept, as a
     * list cut is made again to grow. @type {(Hold | null)[]} */
    const closed = [];
    let head = 0;
    let tail = 0;
    /** @param {Hold} hold */
    const put = hold=>{
        closed[tail++] = hold;
    };
    /** The records of ranges opened, for the next: a program lends hundreds a frame.
     * @type {KeptList<Hold>} */
    const spare = new KeptList();
    /** @param {number} address @param {number} length @param {PageReader} reader
     * @param {boolean} walked @returns {Hold} */
    const recordOf = (address, length, reader, walked)=>{
        const hold = spare.pop();
        if (hold === undefined)
        {
            return { address, length, reader, lend: -1, walked };
        }
        hold.address = address;
        hold.length = length;
        hold.reader = reader;
        hold.lend = -1;
        hold.walked = walked;
        return hold;
    };
    /** A record off the list for good; the last made may still be given its lend, and is to
     * spare once another is asked for. @param {Hold} hold */
    const spent = hold=>{
        if (hold === making)
        {
            makingSpent = true;
            return;
        }
        spare.push(hold);
    };
    /** The frames kept and not read yet, in the order they were: a list kept as `closed` is.
     * @type {(Hold | null)[]} */
    const keeping = [];
    let keptHead = 0;
    let keptTail = 0;
    /** The frames at the head nothing reads any more let go of. A reader that closed reads none. */
    const letGoRead = ()=>{
        while (keptHead < keptTail)
        {
            const one = /** @type {Hold} */ (keeping[keptHead]);
            if (!one.reader.readsInPlace(one.lend))
            {
                // Its last lend is read, or was copied for a write: one before it may not be.
                one.lend = one.reader.closed() ? -1 : one.reader.reads(one.address, one.length);
                if (one.lend < 0)
                {
                    unpin(one.address, one.length);
                    keeping[keptHead++] = null;
                    spare.push(one);
                    continue;
                }
            }
            break;
        }
        if (keptHead > 0 && keptHead * 2 >= keptTail)
        {
            // As `lookAt` takes its list in.
            keeping.copyWithin(0, keptHead, keptTail);
            keeping.fill(null, keptTail - keptHead, keptTail);
            keptTail -= keptHead;
            keptHead = 0;
        }
    };
    const holdAt = (/** @type {number} */ k)=>/** @type {Hold} */ (closed[k]);
    const left = ()=>tail - head;
    /** The last hold made: its lend is made next, or its pages wait for nothing. @type {Hold | null} */
    let making = null;
    let makingSpent = false;
    /**
     * Bytes held so far, in how many ranges; stores that waited, their milliseconds in all and
     * at most, and those past their limit; holds refused, and over pages whose stores test none
     * (`untested`); short ranges copied as they were lent, and held for no room (`roomless`); the
     * program's accesses that found a page held (`faulted`), of them a lend still read (`raced`),
     * and the ranges copied for one such before, with the bytes of their pages (`rewritten`);
     * and the runs of frames kept with no page held (`kept`).
     */
    const figures = { held: 0, ranges: 0, waited: 0, waitedMs: 0, maxWaitMs: 0, timedOut: 0,
        refused: 0, untested: 0, copied: 0, roomless: 0, faulted: 0, raced: 0, rewritten: 0,
        rewrittenBytes: 0, kept: 0 };
    /** The holds refused, by why. @type {Record<string, number>} */
    const refusedFor = {};
    /** The stores that waited and their milliseconds, by what the lend was. @type {Record<string, { waited: number, ms: number }>} */
    const waitedBy = {};

    /** The pages raced for by number, a memory64's past 32 bits. */
    const raced = new Float64Array(RACED_PAGES).fill(-1);
    /** The bytes to copy for each before it is held again, and those its last race set. */
    const owed = new Float64Array(RACED_PAGES);
    const owedAtFirst = new Float64Array(RACED_PAGES);
    /** Whether each was held since: the next hold finds that one came through. */
    const triedAgain = new Uint8Array(RACED_PAGES);
    /** @param {number} page  its number */
    const race = page=>{
        const k = page % RACED_PAGES;
        figures.raced++;
        owedAtFirst[k] = raced[k] === page ? Math.min(MOST_RACE_BYTES, owedAtFirst[k] * 2)
            : RACE_BYTES;
        owed[k] = owedAtFirst[k];
        raced[k] = page;
        triedAgain[k] = 0;
    };
    /**
     * Whether the range is to be copied for a race before, the copy counted; where not, a page
     * raced for is held again, and forgotten once such a hold came through.
     *
     * @param {number} address @param {number} length
     */
    const copiedInstead = (address, length)=>{
        const first = address / 4096;
        const end = first + length / 4096;
        let copied = false;
        for (let page = first; page < end && !copied; page++)
        {
            const k = page % RACED_PAGES;
            copied = raced[k] === page && owed[k] >= length;
        }
        for (let page = first; page < end; page++)
        {
            const k = page % RACED_PAGES;
            if (raced[k] !== page)
            {
                continue;
            }
            if (copied)
            {
                owed[k] -= length;
            }
            else if (triedAgain[k] === 1)
            {
                raced[k] = -1;
            }
            else
            {
                triedAgain[k] = 1;
            }
        }
        return copied;
    };

    /** The reader whose lend `readBy` answered last. @type {PageReader | null} */
    let readByReader = null;
    /**
     * A lend that reads the range in place, its reader left in `readByReader`; -1 where
     * nothing does.
     *
     * @param {number} address @param {number} length
     */
    const readBy = (address, length)=>{
        for (let k = readers.length - 1; k >= 0; k--)
        {
            const reader = readers[k];
            if (reader.closed())
            {
                readers.splice(k, 1);
                continue;
            }
            const lend = reader.reads(address, length);
            if (lend >= 0)
            {
                readByReader = reader;
                return lend;
            }
        }
        return -1;
    };

    /**
     * Every reader of the range has it claimed: safe to write over once it returns.
     *
     * @param {number} address @param {number} length
     * @param {string | null} what  the write, for a reader that did not finish; null for a
     *     write of the range's bytes, said only then, not made for every write
     * @param {number} at  where it was made
     */
    const claim = (address, length, what, at)=>{
        for (let k = readers.length - 1; k >= 0; k--)
        {
            const reader = readers[k];
            const lend = reader.closed() ? -1 : reader.reads(address, length);
            if (lend < 0)
            {
                continue;
            }
            const kind = reader.kindOf(lend);
            figures.waited++;
            const started = performance.now();
            const done = reader.claim(address, length);
            const ms = performance.now() - started;
            figures.waitedMs += ms;
            figures.maxWaitMs = Math.max(figures.maxWaitMs, ms);
            const by = waitedBy[kind] ??= { waited: 0, ms: 0 };
            by.waited++;
            by.ms += ms;
            if (!done)
            {
                figures.timedOut++;
                lost(`${what ?? `a write of ${length} bytes`} at 0x${at.toString(16)}`
                    + ' waited for the graphics worker to read pages'
                    + ` 0x${address.toString(16)}-0x${(address + length - 1).toString(16)}`
                    + ' it was lent, and it did not: it goes on over bytes it has not read');
            }
        }
    };

    /**
     * Up to `count` closed ranges looked at, from the oldest: one nothing reads opened;
     * one still read walked page by page, the pages nothing reads opened and each run
     * still read sent to the back as a range of its own. A range past `WALKED_PAGES` is
     * walked once, or on every look where `always`.
     *
     * @param {number} count @param {boolean} [always]
     */
    const lookAt = (count, always = false)=>{
        for (let k = 0; k < count && head < tail; k++)
        {
            const hold = holdAt(head++);
            const { address, length } = hold;
            /** @type {number} */
            let lend;
            if (hold.lend >= 0 && hold.reader.readsInPlace(hold.lend))
            {
                // Its own lend still reads the range where it lies.
                put(hold);
            }
            else if ((lend = readBy(address, length)) < 0)
            {
                open(address, length);
                spent(hold);
            }
            else if (length === 4096 || (hold.walked && length > WALKED_PAGES * 4096 && !always))
            {
                // Waits on the lend found reading it now: one load a look until it is done.
                hold.lend = lend;
                hold.reader = /** @type {PageReader} */ (readByReader);
                hold.walked = true;
                put(hold);
            }
            else
            {
                let from = -1;
                for (let page = address; page <= address + length; page += 4096)
                {
                    const read = page < address + length && readBy(page, 4096) >= 0;
                    if (read && from < 0)
                    {
                        from = page;
                    }
                    else if (!read && from >= 0)
                    {
                        put(recordOf(from, page - from, hold.reader, true));
                        from = -1;
                    }
                    if (!read && page < address + length)
                    {
                        open(page, 4096);
                    }
                }
                spent(hold);
            }
        }
        if (head > 0 && head * 2 >= tail)
        {
            // Taken in once half of it is looked at: each range moved once a look.
            closed.copyWithin(0, head, tail);
            closed.fill(null, tail - head, tail);
            tail -= head;
            head = 0;
        }
    };

    /**
     * The ranges at the head whose reads have ended opened, before the program's next store
     * pays a fault to find that out. It stops after a few still read, as lends are read in the
     * order made, and does nothing while a hold waits for its lend: an older range over the
     * same pages, read by now, would open them under it.
     */
    const lookEnded = ()=>{
        letGoRead();
        if (making !== null && making.lend < 0)
        {
            return;
        }
        for (let reads = 0; reads < LOOKED_AT && left() > 0;)
        {
            const waiting = left();
            lookAt(1);
            reads += left() >= waiting ? 1 : 0;
        }
    };

    return {
        /** @param {number} address @param {number} length */
        borrowed: (address, length)=>overlaps(address, length)
            || (tail !== head && readBy(address, length) >= 0),
        /**
         * A writer needs the pages exclusively until its last store. Never
         * wait for a reader here: it may be on the thread asking to write.
         * The writer must stop before any competing use or release. A
         * failure to stop leaves the range pinned and the operation fails.
         *
         * @param {number} address @param {number} length
         * @param {() => void} stop
         */
        write(address, length, stop){
            const from = Math.floor(address / 4096) * 4096;
            const end = Math.ceil((address + length) / 4096) * 4096;
            if (writer || length <= 0 || untested(from, end - from)
                || readBy(from, end - from) >= 0 || !close(from, end - from))
            {
                return null;
            }
            const finish = ()=>{
                if (writer?.finish === finish)
                {
                    stop();
                    writer = null;
                    release(from, end - from);
                }
            };
            writer = { from, end, finish };
            return finish;
        },
        /** Before closing a region, changing its protection or tearing the machine down. */
        finishWrite: ()=>writer?.finish(),
        /**
         * Holds whole pages while `reader` reads them: the hold, whose `lend` the caller sets once
         * it lent the range. One marked `untested` (no store stops there) or `REWRITTEN` closes
         * nothing; null where they cannot be held. `short` is one its reader copies at once;
         * `anyway`, one to hold all the same.
         *
         * @param {number} address @param {number} length  page-aligned
         * @param {PageReader} reader @param {boolean} [anyway] @param {boolean} [short]
         * @returns {Hold | typeof REWRITTEN | null}
         */
        hold(address, length, reader, anyway = false, short = false){
            if (address % 4096 !== 0 || length % 4096 !== 0 || length <= 0)
            {
                throw new Error(`memory: a hold of 0x${length.toString(16)} bytes at`
                    + ` 0x${address.toString(16)} is not of whole pages`);
            }
            before(address, length);
            // The last one's lend was made, or could not be, before another is asked for.
            if (making !== null && makingSpent)
            {
                spare.push(making);
            }
            making = null;
            makingSpent = false;
            readers.includes(reader) || readers.push(reader);
            reader.look = lookEnded;
            lookAt(LOOKED_AT);
            if (short && !anyway)
            {
                figures.copied++;
                return REWRITTEN;
            }
            if (short)
            {
                // Asked for again: the copy counted was not made.
                figures.copied--;
                figures.roomless++;
            }
            if (untested(address, length))
            {
                figures.untested++;
                return { address, length, reader, lend: -1, walked: false, untested: true };
            }
            if (!anyway && copiedInstead(address, length))
            {
                figures.rewritten++;
                figures.rewrittenBytes += length;
                return REWRITTEN;
            }
            const answer = close(address, length);
            if (answer !== true)
            {
                figures.refused++;
                refusedFor[answer] = (refusedFor[answer] ?? 0) + 1;
                return null;
            }
            const hold = recordOf(address, length, reader, false);
            put(hold);
            making = hold;
            figures.held += length;
            figures.ranges++;
            return hold;
        },
        /**
         * Keeps a range's frames in the memory until `reader` has read `lend`, its pages open: for
         * bytes nobody writes before that. `lend` is asked for once they are there, as a frame
         * brought back may lie elsewhere. Its answer, or -1 where they cannot be kept.
         *
         * @param {number} address @param {number} length @param {PageReader} reader
         * @param {(address: number, length: number, kind: string) => number} lend
         * @param {string} kind  what it is lent as
         */
        keep(address, length, reader, lend, kind){
            letGoRead();
            const from = Math.floor(address / FRAME) * FRAME;
            const bytes = Math.ceil((address + length) / FRAME) * FRAME - from;
            const last = keptHead < keptTail ? /** @type {Hold} */ (keeping[keptTail - 1]) : null;
            if (last !== null && last.reader === reader && last.address <= from
                && from + bytes <= last.address + last.length)
            {
                // Kept already: a buffer's storages lie one after another.
                const more = lend(address, length, kind);
                last.lend = more < 0 ? last.lend : more;
                return more;
            }
            if (!pin(from, bytes))
            {
                return -1;
            }
            const lent = lend(address, length, kind);
            if (lent < 0)
            {
                unpin(from, bytes);
                return -1;
            }
            readers.includes(reader) || readers.push(reader);
            reader.look = lookEnded;
            const one = recordOf(from, bytes, reader, false);
            one.lend = lent;
            keeping[keptTail++] = one;
            figures.kept++;
            return lent;
        },
        /**
         * Before a host write, or before the RAM under the range is given back (a
         * frame a reader still reads is no frame to give another owner): the range
         * claimed of its readers, and its whole pages opened where nothing reads them.
         *
         * @param {number} address @param {number} length
         * @param {string} [what]  what waits, for a reader that did not finish
         */
        writing(address, length, what){
            if (writer)
            {
                before(address, length);
            }
            if (tail === head || length <= 0 || !held(address, length))
            {
                return;
            }
            claim(address, length, what ?? null, address);
            const first = Math.floor(address / 4096) * 4096;
            const end = Math.ceil((address + length) / 4096) * 4096;
            if (readBy(first, end - first) < 0)
            {
                open(first, end - first);
            }
        },
        /**
         * Whether a lend reads the range where it lies still: asked by who can do without its
         * pages for now, rather than wait for that.
         *
         * @param {number} address @param {number} length
         */
        isRead: (address, length)=>tail !== head && held(address, length)
            && readBy(address, length) >= 0,
        /**
         * What a thread that waits for pages does at each look: the readers told of every lend,
         * and the ranges read by now opened, which lets their pages go - nobody else opens them.
         * Whether some are still read.
         */
        readsOut(){
            for (let k = readers.length - 1; k >= 0; k--)
            {
                const reader = readers[k];
                reader.closed() || reader.send?.();
            }
            // All of them, not the few a store looks at: any page serves the wait.
            if (making === null || making.lend >= 0)
            {
                lookAt(left());
            }
            letGoRead();
            return left() > 0 || keptHead < keptTail;
        },
        /**
         * The program's access to a page it held: the page claimed of its readers and
         * opened, the access to be made again.
         *
         * @param {number} address
         */
        faulted(address){
            const page = Math.floor(address / 4096) * 4096;
            // One a writer held is no lend's, and none the next lend is to spare.
            if (!overlaps(page, 4096))
            {
                figures.faulted++;
                if (readBy(page, 4096) >= 0)
                {
                    race(page / 4096);
                }
            }
            before(page, 4096);
            claim(page, 4096, 'the program\'s access', address);
            // The claim left the lends over the page stashed: a range closed over it that
            // nothing else reads in place opens whole, where the program writing it on
            // would trap again at each of its pages.
            for (let k = head; k < tail; k++)
            {
                const hold = holdAt(k);
                if (hold.length > 4096 && hold.address <= page && page < hold.address + hold.length
                    && readBy(hold.address, hold.length) < 0)
                {
                    open(hold.address, hold.length);
                }
            }
            open(page, 4096);
            lookAt(LOOKED_AT);
            return true;
        },
        /** Every closed range looked at now. */
        sweep(){
            lookAt(left(), true);
            letGoRead();
        },
        /**
         * The bytes held so far and the ranges closed not looked at since; the waits
         * and refusals so far, and the waits by what was lent as one line (the figures
         * stay flat: a report keeps only a flat table of a layer's).
         */
        figures: ()=>({ ...figures, holds: left(),
            keeping: keptTail - keptHead,
            refusedFor: Object.entries(refusedFor).sort((a, b)=>b[1] - a[1])
                .map(([why, count])=>`${why} ${count}`).join(', '),
            waitedBy: Object.entries(waitedBy)
                .sort((a, b)=>b[1].ms - a[1].ms)
                .map(([kind, by])=>`${kind} ${by.waited} (${by.ms.toFixed(0)} ms)`).join(', ') }),
    };
}
