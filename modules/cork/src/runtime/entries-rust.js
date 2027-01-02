/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * entries-rust - the entry map of `entries.rs`: what it takes of JavaScript, the functions an entry
 * is entered by, pages of the run's memory as it asks for them, and the errors it cannot throw.
 * `entries.js` is its reference and says what each of these does.
 */

import { ANY_TOP, ROW_OF, nextSlot, slotOf } from './entries.js';
import { HASH_NEAR, Tables } from './layout.js';
import { PAGE_MASK, PAGE_WORDS } from './paged-words.js';
import { RowList } from './row-list.js';
import { placeOf, placeSpare } from './spare-pages.js';

const PAGE_BYTES = PAGE_WORDS * 4;
/** What `entryAdd` answers below every index and its inverse (`entries.rs`). */
const WANTS_PAGE = -(2 ** 31), HASH_LOST = WANTS_PAGE + 1, FULL = WANTS_PAGE + 2;
/** A row's words. */
const EIP = 0, TABLE = 1, MARKS = 2, SLOT = 3, HEAT = 4, LIVE = 6;
/** `entriesCount`'s. */
const COUNTS = Object.freeze({ live: 0, hashed: 1, rows: 2, keyMask: 3, rowPages: 4, keyPages: 5,
    otherPages: 6 });

/** @typedef {import('./entries.js').EntryFunction} EntryFunction */

/**
 * @param {() => any} module  the interpreter's exports, asked for at the first entry
 * @param {{ run: import('./spare-pages.js').WorkspaceRun, hashBase?: number, shift?: number,
 *     load?: number, zeroed?: boolean, wide?: boolean,
 *     full?: (live: number, slots: number) => void }} of  `wide`: its places are of 64 bits
 * @returns {ReturnType<typeof import('./entries.js').createEntries>}
 */
export function createEntriesInRust(module, { run, hashBase = 0, shift = 16, load: share = 0.75,
    zeroed = false, wide = false, full = undefined })
{
    const place = (/** @type {number} */ at)=>(wide ? BigInt(at) : at);
    /** A place the Rust answers: of a memory32 it comes signed, below zero past 2 GiB. */
    const placeFrom = (/** @type {number | bigint} */ said)=>(typeof said === 'bigint'
        ? Number(said) : said >>> 0);
    const slotCount = 2 ** (32 - shift);
    const load = Math.ceil(slotCount * Math.min(Math.max(share, 0.1), 0.95));
    /** A page of the run: a spare one, else one it makes room for; null for none. */
    const page = ()=>placeSpare(run, PAGE_BYTES) ?? placeOf(run, PAGE_BYTES);
    /** Where the map itself lies, a page taken before the first entry; 0 for none yet. */
    let at = 0;
    let map = place(0);
    /** @type {any} */
    let rust = null;
    /** @type {number | undefined} */
    let ended;
    if (hashBase > 0 && !zeroed)
    {
        // Before the first entry too: the interpreter and translated code look there from then.
        new Uint8Array(run.memory.buffer, hashBase, slotCount * Tables.HASH_SLOT).fill(0);
    }
    const begin = ()=>{
        const taken = ended === undefined ? page() : null;
        if (taken === null)
        {
            return false;
        }
        new Uint8Array(run.memory.buffer, taken, PAGE_BYTES).fill(0);
        rust ??= module();
        at = taken;
        map = place(at);
        rust.entriesAt(map, place(hashBase), shift, load);
        return true;
    };
    /** The pages its last ask lacks. @returns {boolean} whether it has them all */
    const giveWanted = ()=>{
        for (let wanted = rust.entriesWant(map); wanted > 0; wanted--)
        {
            const taken = page();
            if (taken === null)
            {
                return false;
            }
            rust.entriesGive(map, place(taken));
        }
        return true;
    };
    const mine = ()=>(ended === undefined && run.identity?.fenced() !== true ? 1 : 0);
    const count = (/** @type {number} */ which)=>(at === 0 ? 0 : rust.entriesCount(map, which));
    const keyMask = ()=>(at === 0 ? PAGE_MASK : count(COUNTS.keyMask));
    const fns = new RowList(/** @type {EntryFunction | null} */ (null));
    const entered = { fn: /** @type {EntryFunction} */ (()=>0), label: 0, table: -1 };
    let toldFull = false;
    const lost = ()=>{
        throw new Error(`cork: the entry hash at 0x${hashBase.toString(16)} has no slot free with ${
            count(COUNTS.hashed)} of ${slotCount} live: written by something else`);
    };
    /** @param {number} index */
    const rowOf = index=>{
        if (at === 0 || rust.entryLives(map, index) === 0)
        {
            throw new Error(`cork: entry ${index} is not live`);
        }
        return index & ROW_OF;
    };
    const word = (/** @type {number} */ row, /** @type {number} */ which)=>
        rust.entryWord(map, row, which) >>> 0;
    const pagesOf = (/** @type {number} */ keys)=>{
        /** @type {number[]} */
        const places = [];
        for (let k = 0; k < count(keys ? COUNTS.keyPages : COUNTS.rowPages); k++)
        {
            places.push(placeFrom(rust.entriesPage(map, keys, k)));
        }
        return places;
    };
    return {
        kept: 'Rust',
        /** Where the map lies, 0 before its first entry. */
        mapAt: ()=>at,
        add(eip, fn, label, top = ANY_TOP, table = -1, empty = 0){
            if (eip !== eip >>> 0 || label > 0xffff)
            {
                throw new RangeError(`cork: an entry at ${eip} with label ${label}`);
            }
            if (at === 0 && !begin())
            {
                return -1;
            }
            let index = rust.entryAdd(map, eip, label, top, table, empty, mine());
            while (index === WANTS_PAGE)
            {
                if (!giveWanted())
                {
                    return -1;
                }
                index = rust.entryAdd(map, eip, label, top, table, empty, mine());
            }
            index === HASH_LOST && lost();
            if (index < 0)
            {
                // The inverse of one there before.
                return index === FULL ? -1 : ~index;
            }
            fns.set(index & ROW_OF, fn);
            if (!toldFull && full !== undefined && count(COUNTS.hashed) >= load
                && word(index & ROW_OF, SLOT) === 0xffffffff)
            {
                toldFull = true;
                full(count(COUNTS.hashed), slotCount);
            }
            return index;
        },
        entryOf: (eip, top = 0)=>(at === 0 ? -1 : rust.entryOf(map, eip, top)),
        elsewhere: eip=>at !== 0 && rust.entryElsewhere(map, eip) !== 0,
        heldAtSomeTop: eip=>(at === 0 ? -1 : rust.entryHeld(map, eip)),
        isSpecialised: eip=>at !== 0 && rust.entrySpecialised(map, eip) !== 0,
        noteStart(eip){
            // With no page for it a miss there is as any other.
            if (at !== 0 || begin())
            {
                while (rust.entryNoteStart(map, eip) === WANTS_PAGE && giveWanted());
            }
        },
        isBlocked: eip=>at !== 0 && rust.entryBlocked(map, eip) !== 0,
        hold(index, facts){
            rowOf(index);
            rust.entryHold(map, index, facts);
        },
        holderAt: (eip, top)=>(at === 0 ? -1 : rust.entryHolder(map, eip, top)),
        // cold: as the tables grew
        places: ()=>({ rows: pagesOf(0), keys: pagesOf(1), keyMask: keyMask() }),
        // cold: once a batch asked for
        sizes: ()=>({ rows: count(COUNTS.rowPages), keys: count(COUNTS.keyPages),
            keyMask: keyMask() }),
        // They lie nowhere else.
        tablesHome: ()=>true,
        fnOf: index=>/** @type {EntryFunction} */ (fns.get(rowOf(index))),
        labelOf: index=>word(rowOf(index), MARKS) & 0xffff,
        eipOf: index=>word(rowOf(index), EIP),
        topOf: index=>word(rowOf(index), MARKS) >>> 16 & 0xff,
        enter(index){
            const label = at === 0 ? -1 : rust.entryEnter(map, index);
            const row = index & ROW_OF;
            const fn = fns.get(row);
            if (label < 0 || fn === null)
            {
                throw new Error(`cork: entry ${index} is not live`);
            }
            entered.fn = fn;
            entered.label = label;
            entered.table = rust.entryWord(map, row, TABLE);
            return entered;
        },
        takeHeat(indices){
            let heat = 0;
            for (let i = 0; i < indices.length; i++)
            {
                rowOf(indices[i]);
                heat += rust.entryTakeHeat(map, indices[i]) >>> 0;
            }
            return heat;
        },
        at(index){
            const row = rowOf(index);
            const eip = word(row, EIP), marks = word(row, MARKS);
            // cold: for a check
            return { eip, fn: /** @type {EntryFunction} */ (fns.get(row)), label: marks & 0xffff,
                page: eip >>> 12, top: marks >>> 16 & 0xff, table: word(row, TABLE) | 0,
                slot: word(row, SLOT) | 0, empty: marks >>> 24, heat: word(row, HEAT) };
        },
        retable(index, fn, table){
            if (at !== 0 && rust.entryRetable(map, index, table, mine()) !== 0)
            {
                fns.set(index & ROW_OF, fn);
            }
        },
        remove(index){
            if (at === 0 || rust.entryLives(map, index) === 0)
            {
                return;
            }
            fns.set(index & ROW_OF, null);
            rust.entryRemove(map, index, mine()) === 0 && lost();
        },
        looks(){
            let sum = 0, most = 0, found = 0;
            for (let row = 0; row < count(COUNTS.rows); row++)
            {
                const slotAt = word(row, LIVE) === 0 ? -1 : word(row, SLOT) | 0;
                if (slotAt < 0)
                {
                    continue;
                }
                let looks = 1;
                for (let slot = slotOf(word(row, EIP), shift); slot !== slotAt
                    && looks < slotCount + HASH_NEAR;)
                {
                    slot = nextSlot(slot, looks++, slotCount - 1);
                }
                sum += looks;
                most = Math.max(most, looks);
                found++;
            }
            // cold: for a report
            return { mean: found > 0 ? sum / found : 0, most };
        },
        hashed: ()=>count(COUNTS.hashed),
        count: ()=>ended ?? count(COUNTS.live),
        release(){
            ended = count(COUNTS.live);
            fns.clear();
            if (at === 0)
            {
                return;
            }
            for (let taken; (taken = placeFrom(rust.entriesTaken(map))) !== 0;)
            {
                run.give(taken);
            }
            run.give(at);
            at = 0;
        },
        // cold: for a report
        bytes: ()=>({ shared: at === 0 ? 0 : PAGE_BYTES * (1 + count(COUNTS.rowPages)
            + count(COUNTS.keyPages) + count(COUNTS.otherPages)), own: 0 }),
    };
}
