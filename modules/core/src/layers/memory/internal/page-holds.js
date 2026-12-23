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
 */

/*
 * No hold waits for a store under way on another executor, its page tested and the bytes not
 * yet written: nothing in the program put it after the call that lends, so on Windows it may
 * land in what that call copies as well. One the program did put after finds the page held
 * (`held-stores.itest.js`). So a reader that reads lent bytes twice - OpenGL's client
 * indices, their bounds first and then the list - may find the two apart.
 */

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
 * The answer for a range with a page the program's access found held: a range is lent again
 * only as the program wrote it again, so it is about to find it held once more, and pay a
 * fault for the copy its claim makes. The reader is to copy it at once, or to ask again.
 */
const REWRITTEN = Object.freeze({ lend: -1, rewritten: true });

/** The most bytes a range answered so has: a longer copy may cost more than a fault, not measured. */
const REWRITTEN_BYTES = 16 * 4096;

/** The pages an access found held last, each in the place its number gives. */
const FOUND_PAGES = 1024;

/** Closed ranges looked at, at each hold or trapped store. */
const LOOKED_AT = 4;

/** The pages of a range still read walked at every look; a longer one is walked once. */
const WALKED_PAGES = 16;

/**
 * @param {Object} options
 * @param {(address: number, length: number) => boolean} options.close  Hold whole pages.
 *     Preserve existing holds. On failure return false without closing new pages.
 * @param {(address: number, length: number) => void} options.open  Open held pages.
 * @param {(detail: string) => void} options.lost  Report a reader that timed out
 *     before the write proceeds over unread bytes.
 * @param {(address: number, length: number) => boolean} [options.held]  Any page held?
 * @param {(address: number, length: number) => boolean} [options.untested]  May skip page checks?
 */
export function createPageHolds({ close, open: release, lost, held = ()=>true,
    untested = ()=>false })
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
    /** Who holds pages: each asked of every page a write or a store reaches. @type {Set<PageReader>} */
    const readers = new Set();
    /** The ranges closed and not looked at since, from `head`. @type {Hold[]} */
    let closed = [];
    let head = 0;
    /**
     * Bytes held so far; stores that waited on a held page, the milliseconds they
     * waited in all and at most; waits past their limit; holds refused (a page that
     * could not be closed); holds over pages whose stores test none (`untested`); the
     * program's accesses that found a page held (`faulted`), and the ranges not held for
     * one such before (`rewritten`).
     */
    const figures = { held: 0, waited: 0, waitedMs: 0, maxWaitMs: 0, timedOut: 0, refused: 0,
        untested: 0, faulted: 0, rewritten: 0 };
    /** The stores that waited and their milliseconds, by what the lend was. @type {Record<string, { waited: number, ms: number }>} */
    const waitedBy = {};

    /** Page numbers, a memory64's past 32 bits. */
    const found = new Float64Array(FOUND_PAGES).fill(-1);
    /** @param {number} address @param {number} length */
    const foundHeld = (address, length)=>{
        for (let at = address; at < address + length; at += 4096)
        {
            if (found[at / 4096 % FOUND_PAGES] === at / 4096)
            {
                return true;
            }
        }
        return false;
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
        for (const reader of readers)
        {
            if (reader.closed())
            {
                readers.delete(reader);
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
        for (const reader of readers)
        {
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
        for (let k = 0; k < count && head < closed.length; k++)
        {
            const hold = closed[head++];
            const { address, length } = hold;
            /** @type {number} */
            let lend;
            if (hold.lend >= 0 && hold.reader.readsInPlace(hold.lend))
            {
                // Its own lend still reads the range where it lies.
                closed.push(hold);
            }
            else if ((lend = readBy(address, length)) < 0)
            {
                open(address, length);
            }
            else if (length === 4096 || (hold.walked && length > WALKED_PAGES * 4096 && !always))
            {
                // Waits on the lend found reading it now: one load a look until it is done.
                hold.lend = lend;
                hold.reader = /** @type {PageReader} */ (readByReader);
                hold.walked = true;
                closed.push(hold);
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
                        closed.push({ address: from, length: page - from, reader: hold.reader,
                            lend: -1, walked: true });
                        from = -1;
                    }
                    if (!read && page < address + length)
                    {
                        open(page, 4096);
                    }
                }
            }
        }
        if (head > 0 && head * 2 >= closed.length)
        {
            // Taken in once half of it is looked at: each range moved once a look.
            closed = closed.slice(head);
            head = 0;
        }
    };

    return {
        /** @param {number} address @param {number} length */
        borrowed: (address, length)=>overlaps(address, length)
            || (closed.length !== head && readBy(address, length) >= 0),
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
         * Holds whole pages while `reader` reads them: the hold, whose `lend` the caller
         * sets once it lent the range. One marked `untested` (no store stops there) or, unless
         * `anyway`, `REWRITTEN` closes nothing; null where they cannot be held.
         *
         * @param {number} address @param {number} length  page-aligned
         * @param {PageReader} reader
         * @param {boolean} [anyway]
         * @returns {Hold | typeof REWRITTEN | null}
         */
        hold(address, length, reader, anyway = false){
            if (address % 4096 !== 0 || length % 4096 !== 0 || length <= 0)
            {
                throw new Error(`memory: a hold of 0x${length.toString(16)} bytes at`
                    + ` 0x${address.toString(16)} is not of whole pages`);
            }
            before(address, length);
            readers.add(reader);
            lookAt(LOOKED_AT);
            if (untested(address, length))
            {
                figures.untested++;
                return { address, length, reader, lend: -1, walked: false, untested: true };
            }
            if (!anyway && length <= REWRITTEN_BYTES && foundHeld(address, length))
            {
                figures.rewritten++;
                return REWRITTEN;
            }
            if (!close(address, length))
            {
                figures.refused++;
                return null;
            }
            const hold = { address, length, reader, lend: -1, walked: false };
            closed.push(hold);
            figures.held += length;
            return hold;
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
            if (closed.length === head || length <= 0 || !held(address, length))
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
                found[page / 4096 % FOUND_PAGES] = page / 4096;
            }
            before(page, 4096);
            claim(page, 4096, 'the program\'s access', address);
            // The claim left the lends over the page stashed: a range closed over it that
            // nothing else reads in place opens whole, where the program writing it on
            // would trap again at each of its pages.
            for (let k = head; k < closed.length; k++)
            {
                const hold = closed[k];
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
            lookAt(closed.length - head, true);
        },
        /**
         * The bytes held so far and the ranges closed not looked at since; the waits
         * and refusals so far, and the waits by what was lent as one line (the figures
         * stay flat: a report keeps only a flat table of a layer's).
         */
        figures: ()=>({ ...figures, holds: closed.length - head,
            waitedBy: Object.entries(waitedBy)
                .sort((a, b)=>b[1].ms - a[1].ms)
                .map(([kind, by])=>`${kind} ${by.waited} (${by.ms.toFixed(0)} ms)`).join(', ') }),
    };
}
