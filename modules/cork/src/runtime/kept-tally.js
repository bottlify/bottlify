/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * kept-tally - what becomes of the functions kept for a relink, for a run under `timings`:
 * how often each is read again, by whom, and whether its region was relinked. A relink
 * leaves a mark in the run's cache beside each function its regions are done with, so
 * a runtime taking it later knows: that take is what letting it go then would cost.
 */

/** @typedef {{ bytes: number, reads: number, relinked: boolean, here: boolean }} Body */

/** Before a function's name: its writer, or another runtime, has relinked its region. */
const BY_WRITER = 'relinked-by-writer/';
const BY_OTHER = 'relinked-by-other/';
const MARK = new Uint8Array(1);

/** The function's name in `keptAs`. @param {string} as */
const nameIn = as=>as.slice(as.indexOf(' ') + 1);

/** @param {Pick<import('./kept.js').KeptSpace, 'put' | 'look'>} [space] where marks are left */
export function createKeptTally(space){
    /** By name. @type {Map<string, Body>} */
    const bodies = new Map();
    /** The takes of functions another runtime wrote: all, by a batch forming the region anew
     * here, and those after its writer's relink, or another's. */
    const elsewhere = { reads: 0, byBatches: 0, afterWriter: 0, afterOther: 0 };
    /** @param {string} name */
    const bodyOf = name=>{
        let body = bodies.get(name);
        if (body === undefined)
        {
            body = { bytes: 0, reads: 0, relinked: false, here: false };
            bodies.set(name, body);
        }
        return body;
    };
    /** @param {string} name @param {boolean} byBatch */
    const read = (name, byBatch)=>{
        const body = bodyOf(name);
        body.reads++;
        if (!body.here)
        {
            elsewhere.reads++;
            elsewhere.byBatches += byBatch ? 1 : 0;
            // On the disk it is a mark all the same.
            elsewhere.afterWriter += space?.look?.(BY_WRITER + name) ? 1 : 0;
            elsewhere.afterOther += !body.relinked && space?.look?.(BY_OTHER + name) ? 1 : 0;
        }
    };
    /** @param {string} name */
    const relinked = name=>{
        const body = bodyOf(name);
        if (!body.relinked)
        {
            body.relinked = true;
            space?.put((body.here ? BY_WRITER : BY_OTHER) + name, MARK);
        }
    };
    return {
        /** A body kept by this runtime; one of another length took its place.
         * @param {string} name @param {number} bytes */
        wrote(name, bytes){
            const body = bodyOf(name);
            if (body.bytes !== bytes)
            {
                Object.assign(body, { bytes, reads: 0, relinked: false, here: true });
            }
        },
        /**
         * What a batch took, and which bodies its regions are done with: a relink's own
         * and the ones its regions were kept as before it (`before`).
         *
         * @param {Pick<import('./emit-built.js').BuiltBatch,
         *     'results' | 'keptAs' | 'keptHow'>} batch
         * @param {(string | undefined)[]} [before]
         */
        batch({ results, keptAs, keptHow }, before){
            for (const [i, { ok }] of results.entries())
            {
                if (!ok)
                {
                    continue;
                }
                if (keptHow[i] === 'taken')
                {
                    read(nameIn(keptAs[i]), before === undefined);
                }
                for (const as of before ? [before[i], keptAs[i]] : [])
                {
                    if (as && !as.startsWith('!'))
                    {
                        relinked(nameIn(as));
                    }
                }
            }
        },
        /**
         * Bodies and their bytes: by reads, of regions already relinked, and why the rest
         * were never read; and the takes of those another runtime wrote.
         *
         * @param {Iterable<{ kept?: string, linked?: boolean }>} regions  those running now
         */
        figures(regions){
            /** The bodies running regions were kept as, and whether each was relinked.
             * @type {Map<string, boolean>} */
            const running = new Map();
            for (const { kept, linked } of regions)
            {
                if (kept && !kept.startsWith('!'))
                {
                    running.set(nameIn(kept), linked === true);
                }
            }
            const sum = ()=>({ bodies: 0, bytes: 0 });
            // Never read: its region not relinked yet, moved to a module another runtime
            // relinked, relinked by emitting it anew, or no region's any more.
            const unread = { waiting: sum(), adopted: sum(), emittedAnew: sum(), gone: sum() };
            const figures = { written: sum(), neverRead: sum(), readOnce: sum(), readMore: sum(),
                relinked: sum(), unread, elsewhere: { bodies: 0, ...elsewhere } };
            for (const [name, body] of bodies)
            {
                const { bytes, reads, here } = body;
                if (!here)
                {
                    figures.elsewhere.bodies++;
                    continue;
                }
                const linked = running.get(name);
                const into = [figures.written, reads === 0 ? figures.neverRead
                    : reads === 1 ? figures.readOnce : figures.readMore];
                if (body.relinked)
                {
                    into.push(figures.relinked);
                }
                if (reads === 0)
                {
                    into.push(body.relinked ? unread.emittedAnew : linked === undefined
                        ? unread.gone : linked ? unread.adopted : unread.waiting);
                }
                for (const one of into)
                {
                    one.bodies++;
                    one.bytes += bytes;
                }
            }
            return figures;
        },
    };
}
