/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { PageIndex } from '../../../system/page-index.js';

/**
 * Pages of the program's memory held from its writes while another thread
 * still has to read them where they lie: the graphics worker, which reads an
 * upload's source after the call that handed it over has returned
 * (`graphics/remote/fence.js`). A held page is closed to the program's
 * stores, whichever executor runs them; a store there, or a host write over
 * it, waits for the reader to be done with every hold on the page, the page
 * is opened again, and the write goes on - nothing is copied.
 *
 * A hold is let go once its reader is done, whatever holds made before it still
 * wait, and a page opens when no hold left covers it: a lend the reader never
 * reads (a managed texture's small level, valid until its next lock claims it)
 * keeps its own pages closed and no others. Holds are found by the pages they
 * cover, so a store's look costs its pages, not the holds outstanding. The
 * reader reads mostly in the order the holds were made: those done are let go
 * from the oldest at each hold or store, and every hold is looked at once as
 * many more have been made as are out, which sets aside those the reader went
 * past - a hold costs the same however many are outstanding.
 */

// Cellar gap: page holds kept and found by page in core, replace with lender.claim/outOver
// when they exist.

/**
 * @typedef {Object} HoldUntil
 * @property {() => boolean} settled  whether the reader is done
 * @property {() => boolean} wait  waits for it: false when it did not finish in time
 * @property {string} [kind]  what the reader was handed, for the waits' count by kind
 */

/**
 * @param {Object} options
 * @param {(address: number, length: number) => boolean} options.close
 *     closes whole pages to the program's stores: false, and none closed, when any
 *     of them cannot be (one the program closed, the engine's, past the RAM)
 * @param {(address: number, length: number) => void} options.open
 *     opens pages `close` closed
 * @param {(detail: string) => void} options.lost  a reader that did not finish in time:
 *     the write goes on over bytes it has not read
 */
export function createPageHolds({ close, open, lost }){
    /** @typedef {{ address: number, length: number, until: HoldUntil, gone: boolean }} Hold */
    /** The holds not let go, by the pages they cover. @type {PageIndex<Hold>} */
    const held = new PageIndex();
    /** The holds not let go nor passed, in the order made, from `head`. @type {Hold[]} */
    let made = [];
    let head = 0;
    /** Holds the reader went past without being done: let go once done, or by a store. @type {Set<Hold>} */
    const passed = new Set();
    /** Holds made since every hold was last looked at, and how many were out then. */
    let madeSinceLook = 0;
    let outAtLook = 0;
    /**
     * Bytes held so far; stores that waited on a held page, the milliseconds they
     * waited in all and at most; waits past their limit; holds refused (a page that
     * could not be closed).
     */
    const figures = { held: 0, waited: 0, waitedMs: 0, maxWaitMs: 0, timedOut: 0, refused: 0 };
    /** The stores that waited and their milliseconds, by what the hold lent. @type {Record<string, { waited: number, ms: number }>} */
    const waitedBy = {};

    /** The hold gone, and its pages no other hold covers opened. @param {Hold} hold */
    const letGo = hold=>{
        if (hold.gone)
        {
            return;
        }
        hold.gone = true;
        held.remove(hold);
        passed.delete(hold);
        const first = hold.address / 4096;
        const end = first + hold.length / 4096;
        let from = -1;
        for (let page = first; page <= end; page++)
        {
            if (page < end && !held.covers(page))
            {
                from = from < 0 ? page : from;
                continue;
            }
            if (from >= 0)
            {
                open(from * 4096, (page - from) * 4096);
                from = -1;
            }
        }
    };

    /** Every hold the reader is done with let go, and those older than one it is done with passed. */
    const lookAtAll = ()=>{
        madeSinceLook = 0;
        for (const hold of passed)
        {
            if (hold.until.settled())
            {
                letGo(hold);
            }
        }
        /** @type {Hold[]} */
        const waiting = [];
        let newest = 0;
        for (let at = head; at < made.length; at++)
        {
            const hold = made[at];
            if (hold.gone)
            {
                continue;
            }
            if (hold.until.settled())
            {
                letGo(hold);
                newest = waiting.length;
                continue;
            }
            waiting.push(hold);
        }
        for (let at = 0; at < newest; at++)
        {
            passed.add(waiting[at]);
        }
        made = waiting.slice(newest);
        head = 0;
        outAtLook = held.size;
    };

    /** The holds the reader is done with let go: from the oldest, all of them now and then. */
    const letGoDone = ()=>{
        while (head < made.length && (made[head].gone || made[head].until.settled()))
        {
            letGo(made[head++]);
        }
        if (head < made.length && madeSinceLook > outAtLook)
        {
            lookAtAll();
        }
        else if (head > 0 && head * 2 >= made.length)
        {
            // Taken in once half of it is let go: each hold moved once at most.
            made = made.slice(head);
            head = 0;
        }
    };

    /**
     * Every hold over the pages waited out and let go.
     *
     * @param {number} first @param {number} last  pages
     * @param {string} what  the write or the free, for a reader that did not finish
     */
    const waitOut = (first, last, what)=>{
        const over = held.overlapping(first * 4096, (last - first + 1) * 4096);
        if (over.length === 0)
        {
            return false;
        }
        for (const hold of over)
        {
            if (!hold.gone && !hold.until.settled())
            {
                figures.waited++;
                const started = performance.now();
                const done = hold.until.wait();
                const ms = performance.now() - started;
                figures.waitedMs += ms;
                figures.maxWaitMs = Math.max(figures.maxWaitMs, ms);
                const by = waitedBy[hold.until.kind ?? 'other'] ??= { waited: 0, ms: 0 };
                by.waited++;
                by.ms += ms;
                if (!done)
                {
                    figures.timedOut++;
                    lost(`${what} waited for the graphics worker to read pages`
                        + ` 0x${hold.address.toString(16)}-0x${(hold.address + hold.length - 1)
                            .toString(16)} it was lent, and it did not: it goes on over`
                        + ' bytes it has not read');
                }
            }
        }
        for (const hold of over)
        {
            letGo(hold);
        }
        return true;
    };

    return {
        /**
         * Holds whole pages until `until` is settled: false when they cannot be.
         *
         * @param {number} address @param {number} length  page-aligned
         * @param {HoldUntil} until
         */
        hold(address, length, until){
            if (address % 4096 !== 0 || length % 4096 !== 0 || length <= 0)
            {
                throw new Error(`memory: a hold of 0x${length.toString(16)} bytes at`
                    + ` 0x${address.toString(16)} is not of whole pages`);
            }
            letGoDone();
            const first = address / 4096;
            const last = (address + length) / 4096 - 1;
            // Only the pages no hold has closed yet are closed; one that cannot
            // be leaves the whole range unheld, as it was.
            /** @type {[number, number][]} */
            const closed = [];
            let from = -1;
            const closeRun = (/** @type {number} */ to)=>{
                if (from < 0)
                {
                    return true;
                }
                const ok = close(from * 4096, (to - from) * 4096);
                if (ok)
                {
                    closed.push([from, to]);
                }
                from = -1;
                return ok;
            };
            for (let page = first; page <= last + 1; page++)
            {
                if (page <= last && !held.covers(page))
                {
                    from = from < 0 ? page : from;
                    continue;
                }
                if (!closeRun(page))
                {
                    figures.refused++;
                    for (const [start, end] of closed)
                    {
                        open(start * 4096, (end - start) * 4096);
                    }
                    return false;
                }
            }
            const hold = { address, length, until, gone: false };
            held.add(hold);
            made.push(hold);
            madeSinceLook++;
            figures.held += length;
            return true;
        },
        /**
         * Before a host write, or before the RAM under the range is given back (a
         * frame a reader still reads is no frame to give another owner): the holds
         * over it waited out.
         *
         * @param {number} address @param {number} length
         * @param {string} [what]  what waits, for a reader that did not finish
         */
        writing(address, length, what = `a write of ${length} bytes`){
            if (held.size === 0 || length <= 0)
            {
                return;
            }
            letGoDone();
            waitOut(Math.floor(address / 4096), Math.floor((address + length - 1) / 4096),
                `${what} at 0x${address.toString(16)}`);
        },
        /**
         * The program's access to a page it found closed: whether a hold
         * closed it, then waited out and the page opened, the access to be
         * made again.
         *
         * @param {number} address
         */
        faulted(address){
            const page = Math.floor(address / 4096);
            if (!held.covers(page))
            {
                return false;
            }
            // Every hold the reader is done with let go at once: a source
            // written over page by page faults once, not once a page.
            letGoDone();
            return !held.covers(page)
                || waitOut(page, page, `the program's access at 0x${address.toString(16)}`);
        },
        /** Every hold the reader is done with let go now. */
        sweep(){
            letGoDone();
            lookAtAll();
        },
        /**
         * The bytes held now, the holds out and those the reader went past; the
         * waits and refusals so far, and the waits by what was lent as one line (the
         * figures stay flat: a report keeps only a flat table of a layer's).
         */
        figures: ()=>({ ...figures, holding: held.pages * 4096, holds: held.size,
            passed: passed.size, waitedBy: Object.entries(waitedBy)
                .sort((a, b)=>b[1].ms - a[1].ms)
                .map(([kind, by])=>`${kind} ${by.waited} (${by.ms.toFixed(0)} ms)`).join(', ') }),
    };
}
