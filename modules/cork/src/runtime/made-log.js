/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a run goes on making, for a run under observation (`madeLog`): the regions published, by
 * why and by the minute, and the addresses met most often: a sum that stays small however long
 * the run is. Each region with its time, and where the interpreter began and how much it ran from
 * there, only where asked for (`'rows'`, for `tools/lib/made-twice.mjs` and
 * `tools/translator/recipe.mjs`). And what became of the wasm made for them: a region's part of
 * its module's bytes, dead as the region leaves it, and the modules, each gone with the last of
 * its regions: the engine holds one gone until it collects.
 */

import { keyOf } from './entries.js';

/**
 * How many addresses had a region published so many times, and moved to another module so many
 * (`relinked`): what the regions of a run are made once and moved once is read off it. `more`:
 * past `TIMES_TOLD`.
 * @param {Map<number, Record<string, number>>} met
 */
function timesOf(met){
    /** @type {Record<'published' | 'moved', Record<string, number>>} */
    const told = { published: {}, moved: {} };
    /** @param {'published' | 'moved'} what @param {number} times */
    const put = (what, times)=>{
        const at = times > TIMES_TOLD ? 'more' : `${times}`;
        told[what][at] = (told[what][at] ?? 0) + 1;
    };
    for (const by of met.values())
    {
        const moved = by.relinked ?? 0;
        put('published', Object.values(by).reduce((sum, times)=>sum + times, 0) - moved);
        put('moved', moved);
    }
    return told;
}

/** The most often met addresses told, the last minutes told apart, and what is remembered. */
const TOLD = 20, TIMES_TOLD = 6, MINUTES = 30, REMEMBERED = 1 << 16;
/** The stretch of the wall clock what was interpreted is told by, in milliseconds. */
const STRETCH_MS = 10_000;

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

/** @typedef {{ regions: number, guest: number, stored: number }} MadeOf */

/**
 * The minutes to tell: the last by themselves, all before them as one, `earlier`.
 * @template T
 * @param {Map<number, T>} minutes @param {(into: T, one: T) => T} join  adds one to another
 * @param {() => T} none
 * @returns {Record<string, T>}
 */
function lastOf(minutes, join, none){
    const from = Math.max(0, ...minutes.keys()) - MINUTES;
    const earlier = [...minutes].filter(([minute])=>minute <= from);
    return { ...earlier.length > 0 ? { earlier: earlier.reduce((into, [, one])=>join(into, one),
        none()) } : {}, ...Object.fromEntries([...minutes].filter(([minute])=>minute > from)) };
}

/** @param {Record<string, MadeOf>} into @param {Record<string, MadeOf>} one */
function joinReasons(into, one){
    for (const [why, { regions, guest, stored }] of Object.entries(one))
    {
        const sum = into[why] ??= { regions: 0, guest: 0, stored: 0 };
        sum.regions += regions;
        sum.guest += guest;
        sum.stored += stored;
    }
    return into;
}

/** What was interpreted as lists: a map has none in JSON.
 * @param {Map<number, Map<number, number>>} interpreted */
function stretchesOf(interpreted){
    /** @type {[number, [number, number][]][]} */
    const told = [];
    // cold: for a report
    interpreted.forEach((from, stretch)=>told.push([stretch, [...from]]));
    return told;
}

/** @param {() => number} nowMs @param {(entry: number) => boolean} [ran]  whether the region there
 *     was ever entered
 * @param {boolean} [wholeRows]  every region made here is kept and told, a row each */
export function createMadeLog(nowMs, ran = ()=>true, wholeRows = false){
    const bornAt = nowMs();
    /** By minute, by reason. @type {Map<number, Record<string, MadeOf>>} */
    const minutes = new Map();
    /** By address, how often for each reason. @type {Map<number, Record<string, number>>} */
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
    /** By the stretch of the clock and address it began at, the instructions interpreted.
     * @type {Map<number, Map<number, number>>} */
    const interpreted = new Map();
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
    /** A module here: when it came, how many regions it was given, how many it has, and what those
     * that left died of. @type {WeakMap<object, { at: number, given: number, left: number,
     *     whys: Set<Death> }>} */
    const modules = new WeakMap();
    /** @type {Map<number, { made: number, gone: number }>} */
    const modulesByMinute = new Map();
    const lives = { made: 0, gone: 0 };
    /** The modules gone, by what their last region died of. `single`: those of one region;
     * `mixed`: those whose regions died of several; `seconds` they were here, all together.
     * @type {Record<string, { modules: number, bytes: number, regions: number, single: number,
     *     mixed: number, seconds: number }>} */
    const gone = {};
    /** @param {'made' | 'gone'} what */
    const countModule = what=>{
        const minute = Math.floor((nowMs() - bornAt) / 60_000);
        const row = modulesByMinute.get(minute) ?? { made: 0, gone: 0 };
        modulesByMinute.set(minute, row);
        row[what]++;
        lives[what]++;
    };
    /** @param {NonNullable<Placed['held']>} held */
    const joined = held=>{
        const one = modules.get(held) ?? { at: nowMs(), given: 0, left: 0, whys: new Set() };
        one.given === 0 && countModule('made');
        modules.set(held, one);
        one.given++;
        one.left++;
    };
    /** @param {NonNullable<Placed['held']>} held @param {Death} why */
    const parted = (held, why)=>{
        const one = modules.get(held);
        if (one === undefined)
        {
            return;
        }
        one.whys.add(why);
        if (--one.left > 0)
        {
            return;
        }
        modules.delete(held);
        countModule('gone');
        const sum = gone[why] ??= { modules: 0, bytes: 0, regions: 0, single: 0, mixed: 0,
            seconds: 0 };
        sum.modules++;
        sum.bytes += held.bytes;
        sum.regions += one.given;
        sum.single += one.given === 1 ? 1 : 0;
        sum.mixed += one.whys.size > 1 ? 1 : 0;
        sum.seconds += (nowMs() - one.at) / 1000;
    };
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
        const times = met.get(entry) ?? (met.size < REMEMBERED ? {} : null);
        if (times !== null)
        {
            times[why] = (times[why] ?? 0) + 1;
            met.set(entry, times);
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
            if (wholeRows && !stored && rows.length < REMEMBERED)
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
        placed(record){
            weigh('made', partOf(record));
            record.held !== undefined && joined(record.held);
        },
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
            parted(record.held, why);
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
        /** So many instructions were interpreted from an address on.
         * @param {number} at @param {number} instructions */
        interpreted(at, instructions){
            if (wholeRows)
            {
                const stretch = Math.floor(Date.now() / STRETCH_MS) * STRETCH_MS;
                const from = interpreted.get(stretch) ?? new Map();
                interpreted.set(stretch, from);
                from.set(at, (from.get(at) ?? 0) + instructions);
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
        report: ()=>({ ...wholeRows ? { rows, interpreted: stretchesOf(interpreted) } : {},
            minutes: lastOf(minutes, joinReasons,
                ()=>/** @type {Record<string, MadeOf>} */ ({})),
            wasm: { ...bytes, deaths, minutes: lastOf(bytesByMinute, (into, { made, dead })=>
                ({ made: into.made + made, dead: into.dead + dead }), ()=>({ made: 0, dead: 0 })) },
            modules: { ...lives, why: gone, minutes: lastOf(modulesByMinute, (into, one)=>
                ({ made: into.made + one.made, gone: into.gone + one.gone }),
            ()=>({ made: 0, gone: 0 })) },
            times: timesOf(met),
            // Those met more than once, with how often for each reason.
            often: [...met].map(([entry, by])=>/** @type {const} */ ([entry, by,
                Object.values(by).reduce((sum, times)=>sum + times, 0)]))
                .filter(([, , times])=>times > 1).sort((a, b)=>b[2] - a[2]).slice(0, TOLD)
                .map(([entry, by])=>/** @type {const} */ ([entry.toString(16), by])) }),
    };
}
