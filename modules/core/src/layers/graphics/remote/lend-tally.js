/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many of the pieces of the program's memory lent to the graphics worker need not have been
 * lent, while asked for (`lendPlay`, a debugging switch on a running program): those that lie in
 * one lent before that the worker has yet to read, and those that begin where the last one ended,
 * which could have been one with it. Off, it costs a look at `on`; on, a walk of the lends out at
 * each lend, some 12 us with 256 of them, so no time is measured beside it. One for the thread,
 * whatever roots it lends for.
 */

/**
 * @typedef {{ lends: number, bytes: number, within: number, withinBytes: number, stale: number,
 *     staleBytes: number, next: number, nextBytes: number }} Lent  of a kind: all; those within one
 *     not read yet and not written since; within one written since, whose bytes are others now;
 *     and those that begin where the last lend ended
 */

/** @returns {Lent} */
const none = ()=>({ lends: 0, bytes: 0, within: 0, withinBytes: 0, stale: 0, staleBytes: 0,
    next: 0, nextBytes: 0 });

export class LendTally {
    on = false;
    since = 0;
    /** @type {Record<string, Lent>} */
    kinds = {};
    /** @type {{ lender: any, lend: number, from: number, to: number }[]} */
    out = [];
    /** Where the last lend ended, and whose it was. */
    end = -1;
    /** @type {any} */
    last = null;

    /** @param {() => number} [now] */
    constructor(now = ()=>performance.now()){
        this.now = now;
    }

    clear(){
        this.since = this.now();
        this.kinds = {};
        this.out = [];
        this.end = -1;
        this.last = null;
    }

    /**
     * A piece lent.
     *
     * @param {{ settled: (lend: number) => boolean,
     *     readsInPlace: (lend: number) => boolean }} lender
     * @param {number} lend @param {number} address @param {number} length @param {string} kind
     */
    lent(lender, lend, address, length, kind){
        const to = address + length;
        const count = this.kinds[kind] ??= none();
        count.lends++;
        count.bytes += length;
        this.out = this.out.filter(one=>!one.lender.settled(one.lend));
        const over = this.out.filter(one=>one.lender === lender && one.from <= address
            && one.to >= to);
        // One that is read in place still is the program's bytes as they are now.
        if (over.some(one=>lender.readsInPlace(one.lend)))
        {
            count.within++;
            count.withinBytes += length;
        }
        else if (over.length > 0)
        {
            count.stale++;
            count.staleBytes += length;
        }
        else if (this.last === lender && this.end === address)
        {
            count.next++;
            count.nextBytes += length;
        }
        this.out.push({ lender, lend, from: address, to });
        this.last = lender;
        this.end = to;
    }

    figures(){
        return { ms: this.now() - this.since, kinds: this.kinds };
    }
}

/** This thread's. */
export const lendTally = new LendTally();

/**
 * Turns the tally on, from nothing, or off, or leaves it; answers what it came to until then
 * as a report's lines, or none while it was off.
 *
 * @param {boolean} [on] @param {LendTally} [tally]
 * @returns {string[]}
 */
export function lendPlay(on, tally = lendTally){
    const lines = tally.on ? lendLines(tally.figures()) : [];
    if (on !== undefined)
    {
        tally.on = on;
        tally.clear();
    }
    return lines;
}

/** @param {ReturnType<LendTally['figures']>} figures */
export function lendLines({ ms, kinds }){
    const seconds = `${(ms / 1000).toFixed(1)} s`;
    const all = none();
    for (const one of Object.values(kinds))
    {
        for (const key of /** @type {(keyof Lent)[]} */ (Object.keys(all)))
        {
            all[key] += one[key];
        }
    }
    if (all.lends === 0)
    {
        return [`lent to the graphics worker: not measured (nothing lent in ${seconds})`];
    }
    /** @param {number} part @param {number} bytes @param {Lent} of */
    const share = (part, bytes, of)=>`${part} (${(100 * part / of.lends).toFixed(1)} %,`
        + ` ${(bytes / 1024).toFixed(0)} KiB)`;
    /** @param {Lent} one */
    const said = one=>`${one.lends} pieces, ${(one.bytes / 1024).toFixed(0)} KiB: within one not`
        + ` read yet ${share(one.within, one.withinBytes, one)}, within one written since`
        + ` ${share(one.stale, one.staleBytes, one)}, begun where the last ended`
        + ` ${share(one.next, one.nextBytes, one)}`;
    return [`lent to the graphics worker over ${seconds}: ${said(all)}`,
        ...Object.entries(kinds).sort((a, b)=>b[1].lends - a[1].lends)
            .map(([kind, one])=>`  as ${kind}: ${said(one)}`)];
}
