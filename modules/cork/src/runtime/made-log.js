/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a run goes on making, for a run under observation (`madeLog`): every region published, by
 * why and by the minute, and the addresses met most often under each reason. In a level that no
 * longer changes, anything but nothing is a rule that does not come to rest. And each of them with
 * its time, for what one executor of a process made that another had made (`tools/lib/made-twice.mjs`).
 */

import { keyOf } from './entries.js';

/** The most often met told a reason, and the regions remembered. */
const TOLD = 12, REMEMBERED = 1 << 16;

/**
 * Why a region is published. `new`: none was at its address. `returned`: let go and brought back.
 * `calls`: formed again for its calls' callees; `copies`: with copies of its loops' blocks;
 * `quieted`: again with neither, a call of its own sampled no more. `top`: its address had one at
 * another x87 top. `form`: compiled otherwise. `code`: of other guest bytes or other stops.
 * `same`: as it was, nothing changed. `relinked`: moved to another module.
 * @typedef {'new' | 'returned' | 'calls' | 'copies' | 'quieted' | 'top' | 'form' | 'code' | 'same'
 *     | 'relinked'} Why
 */

/** @typedef {{ entry: number, entryTop: number, hash: string, form: string, copying?: boolean,
 *     calls?: boolean, again: boolean, returned: boolean, guest: number, stored: boolean,
 *     spans?: [number, number][] }} Made */
/**
 * A region made, not taken from the store: its address, top, bytes' hash and how it is compiled;
 * why; its code's spans; when the store had none for it last (0: not asked) and when it was
 * published, in milliseconds of the wall clock, which executors share.
 * @typedef {{ entry: number, top: number, hash: string, form: string, why: Why,
 *     spans: [number, number][], missedAt: number, at: number }} MadeRow */

/** @param {() => number} nowMs */
export function createMadeLog(nowMs){
    const bornAt = nowMs();
    /** By minute, by reason. @type {Map<number, Record<string, { regions: number, guest: number,
     *     stored: number }>>} */
    const minutes = new Map();
    /** By reason, how often each address. @type {Map<string, Map<number, number>>} */
    const met = new Map();
    /** What was last published at an address and top. @type {Map<number, string>} */
    const last = new Map();
    /** The addresses any was at. @type {Set<number>} */
    const known = new Set();
    /** The addresses the program asked for: met interpreted often enough to be queued. */
    const askedFor = new Set();
    /** By address, why its region was published last, and what for. @type {Map<number, string>} */
    const causes = new Map();
    /** @type {MadeRow[]} */
    const rows = [];
    /** By address, when the store had no record for it last. @type {Map<number, number>} */
    const missed = new Map();

    /** @param {Why} why @param {number} entry @param {number} guest @param {boolean} stored */
    const add = (why, entry, guest, stored)=>{
        const minute = Math.floor((nowMs() - bornAt) / 60_000);
        const row = minutes.get(minute) ?? {};
        minutes.set(minute, row);
        const one = row[why] ??= { regions: 0, guest: 0, stored: 0 };
        one.regions++;
        one.guest += guest;
        one.stored += stored ? 1 : 0;
        const times = met.get(why) ?? new Map();
        met.set(why, times);
        if (times.size < REMEMBERED || times.has(entry))
        {
            times.set(entry, (times.get(entry) ?? 0) + 1);
        }
    };
    /** @param {Made} one @returns {Why} */
    const whyOf = ({ entry, entryTop, hash, form, copying, calls, again, returned })=>{
        const before = last.get(keyOf(entry, entryTop));
        return again ? copying ? 'copies' : calls ? 'calls' : 'quieted'
            : returned ? 'returned'
                : before === undefined ? known.has(entry) ? 'top' : 'new'
                    : before === `${hash} ${form}` ? 'same'
                        : before.startsWith(`${hash} `) ? 'form' : 'code';
    };
    return {
        /** @param {Made} one */
        published(one){
            const { entry, entryTop, hash, form, guest, stored } = one;
            const why = whyOf(one);
            add(why, entry, guest, stored);
            if (!stored && rows.length < REMEMBERED)
            {
                rows.push({ entry, top: entryTop, hash, form, why, spans: one.spans ?? [],
                    missedAt: missed.get(entry) ?? 0, at: Date.now() });
            }
            if (causes.size < REMEMBERED || causes.has(entry))
            {
                causes.set(entry, `${why}, ${askedFor.has(entry) ? 'asked for' : 'taken along'}${
                    stored ? ', from the store' : ''}`);
            }
            if (known.size < REMEMBERED)
            {
                known.add(entry);
                last.set(keyOf(entry, entryTop), `${hash} ${form}`);
            }
        },
        /** @param {number} entry @param {number} guest */
        relinked: (entry, guest)=>add('relinked', entry, guest, false),
        /** The store had no record for an address, which is formed. @param {number} entry */
        missed(entry){
            if (missed.size < REMEMBERED || missed.has(entry))
            {
                missed.set(entry, Date.now());
            }
        },
        /** @param {number} entry */
        asked(entry){
            if (askedFor.size < REMEMBERED)
            {
                askedFor.add(entry);
            }
        },
        /** Why a held region is here: what `published` said of its address last, and whether
         * the program asked for it or a region calling it took it along. @param {number} entry */
        causeOf: entry=>causes.get(entry) ?? 'not known',
        report: ()=>({ rows, minutes: Object.fromEntries(minutes),
            // Those met more than once.
            again: Object.fromEntries([...met].map(([why, times])=>[why, [...times]
                .filter(([, count])=>count > 1).sort((a, b)=>b[1] - a[1]).slice(0, TOLD)
                .map(([entry, count])=>[entry.toString(16), count])])) }),
    };
}
