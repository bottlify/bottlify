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
 * it, waits for the reader to be done with every hold on the page, the page
 * is opened again, and the write goes on -- nothing is copied.
 *
 * The reader reads in the order the holds were made, so those it is done with
 * are let go from the oldest at the next hold or write, the look ending at the
 * first it is not: a hold costs the same however many are outstanding. One done
 * behind one that is not is let go when a write reaches its pages.
 */

/**
 * @typedef {Object} HoldUntil
 * @property {() => boolean} settled  whether the reader is done
 * @property {() => boolean} wait  waits for it: false when it did not finish in time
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
    /** The holds outstanding, oldest first, from `head`. @type {{ first: number, last: number, until: HoldUntil }[]} */
    let holds = [];
    let head = 0;
    /** How many holds lie on each held page. @type {Map<number, number>} */
    const counts = new Map();
    /**
     * Bytes held so far; stores that waited on a held page, the milliseconds they
     * waited in all and at most; waits past their limit; holds refused (a page that
     * could not be closed).
     */
    const figures = { held: 0, waited: 0, waitedMs: 0, maxWaitMs: 0, timedOut: 0, refused: 0 };

    /** @param {{ first: number, last: number, until: HoldUntil }} hold */
    const letGo = hold=>{
        for (let page = hold.first; page <= hold.last; page++)
        {
            const count = /** @type {number} */ (counts.get(page)) - 1;
            if (count > 0)
            {
                counts.set(page, count);
                continue;
            }
            counts.delete(page);
            open(page * 4096, 4096);
        }
    };

    /** The oldest holds whose reader is done, let go. */
    const sweep = ()=>{
        while (head < holds.length && holds[head].until.settled())
        {
            letGo(holds[head++]);
        }
        // The list taken in once half of it is let go: each hold moved once at most.
        if (head > 0 && head * 2 >= holds.length)
        {
            holds = holds.slice(head);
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
        holds = holds.slice(head);
        head = 0;
        const over = holds.filter(hold=>hold.first <= last && hold.last >= first);
        if (over.length === 0)
        {
            return false;
        }
        for (const hold of over)
        {
            if (!hold.until.settled())
            {
                figures.waited++;
                const started = performance.now();
                const done = hold.until.wait();
                const ms = performance.now() - started;
                figures.waitedMs += ms;
                figures.maxWaitMs = Math.max(figures.maxWaitMs, ms);
                if (!done)
                {
                    figures.timedOut++;
                    lost(`${what} waited for the graphics worker to read pages`
                        + ` 0x${(hold.first * 4096).toString(16)}-0x${(hold.last * 4096 + 4095)
                            .toString(16)} it was lent, and it did not: it goes on over`
                        + ' bytes it has not read');
                }
            }
        }
        const gone = new Set(over);
        holds = holds.filter(hold=>!gone.has(hold));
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
            sweep();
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
                if (page <= last && !counts.has(page))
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
            for (let page = first; page <= last; page++)
            {
                counts.set(page, (counts.get(page) ?? 0) + 1);
            }
            holds.push({ first, last, until });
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
            if (head === holds.length || length <= 0)
            {
                return;
            }
            sweep();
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
            if (!counts.has(page))
            {
                return false;
            }
            // Every hold the reader is done with let go at once: a source
            // written over page by page faults once, not once a page.
            sweep();
            return !counts.has(page)
                || waitOut(page, page, `the program's access at 0x${address.toString(16)}`);
        },
        sweep,
        /** The bytes held now, and the waits and refusals so far. */
        figures: ()=>({ ...figures, holding: counts.size * 4096 }),
    };
}
