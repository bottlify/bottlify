/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a run goes on making, for a run under observation (`madeLog`): every region published, by
 * why and by the minute, and the addresses met most often under each reason. In a level that no
 * longer changes, anything but nothing is a rule that does not come to rest. Each of them with its
 * time, for what one executor of a process made that another had made (`tools/lib/made-twice.mjs`).
 * And what became of the wasm made for them: a region's part of its module's bytes, dead as the
 * region leaves it.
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

/**
 * Why a region left its module. `calls`, `copies` and `quieted`: formed again, as it is published;
 * `absorbed`: a larger region had its entries; `moved`: a relink or a merge built it into another
 * module; `written`: its code was; `form`: it is to be compiled otherwise; `unrun`: a relink let
 * go what no entry reached; `cold`: its module was let go, unused for long or for room.
 * @typedef {'calls' | 'copies' | 'quieted' | 'absorbed' | 'moved' | 'written' | 'form' | 'unrun'
 *     | 'cold'} Death
 */

/** @typedef {{ held?: { bytes: number, functions: number }, entry: number,
 *     linked?: boolean }} Placed  `linked`: a relink or a merge moved it before */

/** @typedef {{ entry: number, entryTop: number, hash: string, form: string, copying?: boolean,
 *     calls?: boolean, again: boolean, returned: boolean, guest: number, stored: boolean,
 *     spans?: [number, number][] }} Made */
/**
 * A region made, not taken from the store: its address, top, bytes' hash and how it is compiled;
 * why; its code's spans; when the store had none for it last (0: not asked) and when it was
 * published, in milliseconds of the wall clock, which executors share.
 * @typedef {{ entry: number, top: number, hash: string, form: string, why: Why,
 *     spans: [number, number][], missedAt: number, at: number }} MadeRow */

/** A region's part of the bytes of the module it is in: an even one, so of a region with copies,
 * two functions, a little under its own. @param {Placed} record */
const partOf = ({ held })=>(held === undefined ? 0 : held.bytes / Math.max(1, held.functions));

/** @param {() => number} nowMs @param {(entry: number) => boolean} [ran]  whether the region there
 *     was ever entered */
export function createMadeLog(nowMs, ran = ()=>true){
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

    /** Wasm bytes: made, by minute; dead, by why and by minute. */
    const bytes = { made: 0, dead: 0 };
    /** @type {Map<number, { made: number, dead: number }>} */
    const bytesByMinute = new Map();
    /** `along`: of regions the program had not asked for; `again`: of those moved before.
     * @type {Record<string, { regions: number, bytes: number, never: number,
     *     neverBytes: number, alongBytes: number, againBytes: number }>} */
    const deaths = {};
    /** @param {'made' | 'dead'} what @param {number} size */
    const weigh = (what, size)=>{
        const minute = Math.floor((nowMs() - bornAt) / 60_000);
        const row = bytesByMinute.get(minute) ?? { made: 0, dead: 0 };
        bytesByMinute.set(minute, row);
        row[what] += size;
        bytes[what] += size;
    };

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
        /** The region is in a module from now on. @param {Placed} record */
        placed: record=>weigh('made', partOf(record)),
        /** It leaves the module it is in, whose bytes for it stay with the rest of the module.
         * @param {Placed} record @param {Death} why */
        died(record, why){
            if (record.held === undefined)
            {
                return;
            }
            const part = partOf(record);
            const never = !ran(record.entry);
            const one = deaths[why] ??= { regions: 0, bytes: 0, never: 0, neverBytes: 0,
                alongBytes: 0, againBytes: 0 };
            one.regions++;
            one.bytes += part;
            one.never += never ? 1 : 0;
            one.neverBytes += never ? part : 0;
            one.alongBytes += askedFor.has(record.entry) ? 0 : part;
            one.againBytes += record.linked === true ? part : 0;
            weigh('dead', part);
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
            wasm: { ...bytes, minutes: Object.fromEntries(bytesByMinute), deaths },
            // Those met more than once.
            again: Object.fromEntries([...met].map(([why, times])=>[why, [...times]
                .filter(([, count])=>count > 1).sort((a, b)=>b[1] - a[1]).slice(0, TOLD)
                .map(([entry, count])=>[entry.toString(16), count])])) }),
    };
}
