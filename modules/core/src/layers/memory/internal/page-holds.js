/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pages of the program's memory held from its writes while another thread
 * still has to read them where they lie: the graphics worker, which reads an
 * upload's source after the call that handed it over has returned
 * (`graphics/remote/fence.js`). A held page is closed to the program's
 * stores, whichever executor runs them; a store there, or a host write over
 * it, has the readers claim it - a lend not read stashed, one being read waited
 * out (Cellar's `claim`) - the page is opened again, and the write goes on.
 *
 * Who reads what is the readers' to say, from their own index of lends
 * (`PageReader.reads`, Cellar's `outOver`): nothing here keeps a lend. What is
 * kept is the ranges closed, in the order closed, so pages nothing reads any
 * more are opened without a store trapping on each: a few are looked at as
 * each hold or trapped store comes, one still read going to the back.
 */

/**
 * What reads pages where they lie (a graphics root's lender): asked of every page a
 * write or a trapped store reaches.
 *
 * @typedef {Object} PageReader
 * @property {(address: number, length: number) => string | null} reads  what a lend
 *     that reads the range in place was lent as, or null where none does
 * @property {(address: number, length: number) => boolean} claim  every lend over the
 *     range made safe to write over: false where a read did not end in time
 * @property {() => boolean} closed  whether it closed: it reads nothing then
 */

/** Closed ranges looked at, at each hold or trapped store. */
const LOOKED_AT = 4;

/** The pages of a range still read walked at every look; a longer one is walked once. */
const WALKED_PAGES = 16;

/**
 * @param {Object} options
 * @param {(address: number, length: number) => boolean} options.close
 *     closes whole pages to the program's stores, those held already left as they
 *     are: false, and none closed, when any of them cannot be (one the program
 *     closed, the engine's, past the RAM)
 * @param {(address: number, length: number) => void} options.open
 *     opens the held pages of a range
 * @param {(detail: string) => void} options.lost  a reader that did not finish in time:
 *     the write goes on over bytes it has not read
 */
export function createPageHolds({ close, open, lost }){
    /** Who holds pages: each asked of every page a write or a store reaches. @type {Set<PageReader>} */
    const readers = new Set();
    /**
     * The ranges closed and not looked at since, from `head`: an address, a length and
     * whether it was walked page by page already (1), each.
     */
    let closed = /** @type {number[]} */ ([]);
    let head = 0;
    /**
     * Bytes held so far; stores that waited on a held page, the milliseconds they
     * waited in all and at most; waits past their limit; holds refused (a page that
     * could not be closed).
     */
    const figures = { held: 0, waited: 0, waitedMs: 0, maxWaitMs: 0, timedOut: 0, refused: 0 };
    /** The stores that waited and their milliseconds, by what the lend was. @type {Record<string, { waited: number, ms: number }>} */
    const waitedBy = {};

    /**
     * What reads the range in place, by what it was lent as; null where nothing does.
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
            const kind = reader.reads(address, length);
            if (kind !== null)
            {
                return kind;
            }
        }
        return null;
    };

    /**
     * Every reader of the range has it claimed: safe to write over once it returns.
     *
     * @param {number} address @param {number} length
     * @param {string} what  the write, for a reader that did not finish
     */
    const claim = (address, length, what)=>{
        for (const reader of readers)
        {
            const kind = reader.closed() ? null : reader.reads(address, length);
            if (kind === null)
            {
                continue;
            }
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
                lost(`${what} waited for the graphics worker to read pages`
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
            const address = closed[head];
            const length = closed[head + 1];
            const walked = closed[head + 2];
            head += 3;
            if (readBy(address, length) === null)
            {
                open(address, length);
            }
            else if (length === 4096 || (walked === 1 && length > WALKED_PAGES * 4096 && !always))
            {
                closed.push(address, length, 1);
            }
            else
            {
                let from = -1;
                for (let page = address; page <= address + length; page += 4096)
                {
                    const read = page < address + length && readBy(page, 4096) !== null;
                    if (read && from < 0)
                    {
                        from = page;
                    }
                    else if (!read && from >= 0)
                    {
                        closed.push(from, page - from, 1);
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
        /**
         * Holds whole pages while `reader` reads them: false when they cannot be.
         *
         * @param {number} address @param {number} length  page-aligned
         * @param {PageReader} reader
         */
        hold(address, length, reader){
            if (address % 4096 !== 0 || length % 4096 !== 0 || length <= 0)
            {
                throw new Error(`memory: a hold of 0x${length.toString(16)} bytes at`
                    + ` 0x${address.toString(16)} is not of whole pages`);
            }
            readers.add(reader);
            lookAt(LOOKED_AT);
            if (!close(address, length))
            {
                figures.refused++;
                return false;
            }
            closed.push(address, length, 0);
            figures.held += length;
            return true;
        },
        /**
         * Before a host write, or before the RAM under the range is given back (a
         * frame a reader still reads is no frame to give another owner): the range
         * claimed of its readers, and its whole pages opened where nothing reads them.
         *
         * @param {number} address @param {number} length
         * @param {string} [what]  what waits, for a reader that did not finish
         */
        writing(address, length, what = `a write of ${length} bytes`){
            if (closed.length === head || length <= 0)
            {
                return;
            }
            claim(address, length, `${what} at 0x${address.toString(16)}`);
            const first = Math.floor(address / 4096) * 4096;
            const end = Math.ceil((address + length) / 4096) * 4096;
            if (readBy(first, end - first) === null)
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
            claim(page, 4096, `the program's access at 0x${address.toString(16)}`);
            open(page, 4096);
            lookAt(LOOKED_AT);
            return true;
        },
        /** Every closed range looked at now. */
        sweep(){
            lookAt((closed.length - head) / 3, true);
        },
        /**
         * The bytes held so far and the ranges closed not looked at since; the waits
         * and refusals so far, and the waits by what was lent as one line (the figures
         * stay flat: a report keeps only a flat table of a layer's).
         */
        figures: ()=>({ ...figures, holds: (closed.length - head) / 3,
            waitedBy: Object.entries(waitedBy)
                .sort((a, b)=>b[1].ms - a[1].ms)
                .map(([kind, by])=>`${kind} ${by.waited} (${by.ms.toFixed(0)} ms)`).join(', ') }),
    };
}
