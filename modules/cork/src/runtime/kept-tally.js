/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * kept-tally - how often the functions kept for a relink are read again, for a run under
 * `timings`. One runtime counts what it wrote and what its own batches took: a body
 * another runtime of the run wrote is counted apart, one another took is not seen.
 */

/** @typedef {{ bytes: number, reads: number, relinked: boolean, here: boolean }} Body */

export function createKeptTally(){
    /** By name. @type {Map<string, Body>} */
    const bodies = new Map();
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
                for (const as of before ? [before[i], keptAs[i]] : [])
                {
                    if (as && !as.startsWith('!'))
                    {
                        bodyOf(as.slice(as.indexOf(' ') + 1)).relinked = true;
                    }
                }
                if (keptHow[i] === 'taken')
                {
                    bodyOf(keptAs[i].slice(keptAs[i].indexOf(' ') + 1)).reads++;
                }
            }
        },
        /** Bodies and their bytes: by reads, of regions already relinked, and those read
         * or relinked here that another runtime wrote (their bytes unknown here). */
        figures(){
            const sum = ()=>({ bodies: 0, bytes: 0 });
            const figures = { written: sum(), neverRead: sum(), readOnce: sum(), readMore: sum(),
                relinked: sum(), elsewhere: { bodies: 0, reads: 0 } };
            for (const { bytes, reads, relinked, here } of bodies.values())
            {
                if (!here)
                {
                    figures.elsewhere.bodies++;
                    figures.elsewhere.reads += reads;
                    continue;
                }
                const read = reads === 0 ? figures.neverRead
                    : reads === 1 ? figures.readOnce : figures.readMore;
                for (const one of [figures.written, read, ...relinked ? [figures.relinked] : []])
                {
                    one.bodies++;
                    one.bytes += bytes;
                }
            }
            return figures;
        },
    };
}
