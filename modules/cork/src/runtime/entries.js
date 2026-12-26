/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The entry map: guest address and x87 top -> the translated function that
 * starts a block there, and the block's label in it. What `entryOf` answers
 * to the host's slice loop, and what an invalidation removes by page. A
 * region without x87 instructions is entered with any top: its entries are
 * added under `ANY_TOP` and found whatever the top asked.
 */

import { EntrySlot, Tables, HASH_BLOCK, HASH_FACTOR, HASH_NEAR, HASH_WITHIN } from './layout.js';
import { PAGE_MASK, PAGE_SHIFT, PAGE_WORDS, createPagedWords } from './paged-words.js';
import { RowList } from './row-list.js';
import { createAddressSet } from './address-set.js';

/** The top a region indifferent to the x87 stack is registered under. */
export const ANY_TOP = 8;

/** The route chosen by the emitted code, before the diagnostic probes independently. */
export const TransferPath = Object.freeze({ linked: 0, tail: 1, empty: 2, predicted: 3,
    back: 4 });

/** The key of an address at an x87 top (`ANY_TOP` included) the entries and the
 * runtime's queue, misses, barren addresses and records are kept by. Every "has an entry"
 * question is for a top, so a region compiled for another top is no answer.
 * @param {number} eip @param {number} top */
export const keyOf = (eip, top)=>eip * 16 + top;

/**
 * The slot an address hashes to: the formula translated code (`hashSlot`) and the interpreter
 * (`slotOf` in interp-wasm.c) probe with. A block of 8 KB of code has 1024 slots of its own,
 * three pages, where its entries are spread; the blocks are spread over the hash. So a hash
 * takes memory by the code a program met, where one spread whole had all of its 12 MB in use.
 *
 * @param {number} eip @param {number} [shift]  32 less the bits of a slot's number, 22 at most
 */
export const slotOf = (eip, shift = 16)=>Math.imul(eip >>> HASH_BLOCK, HASH_FACTOR) >>> shift
    & ~HASH_WITHIN | Math.imul(eip, HASH_FACTOR) >>> 22;
/**
 * The slot looked at next, after `looks` of them: the one beside it, and past `HASH_NEAR` the
 * one a block further on. A block with more entries than slots (a game had 1 128 in one) so
 * spills over into many others, and no search walks a full one to its end.
 *
 * @param {number} slot @param {number} looks @param {number} mask  the slots less one
 */
export const nextSlot = (slot, looks, mask)=>
    slot + (looks < HASH_NEAR ? 1 : HASH_WITHIN + 2) & mask;

const EMPTY = 0;
const REMOVED = 0xffffffff;
/** A removed slot's top byte, with an empty code of 0 (`remove`). */
const REMOVED_TOP = 0xff;

/**
 * An entry as `at` answers it, a copy for a report or a test: what runs asks for the one
 * fact it needs (`enter`, `fnOf`), which makes nothing.
 *
 * @typedef {Object} Entry
 * @property {number} eip
 * @property {EntryFunction} fn
 * @property {number} label    the block's label in the function's dispatcher
 * @property {number} page     the page the block starts in
 * @property {number} top      the x87 top it was compiled for, or ANY_TOP
 * @property {number} table    the region function's index in the function table, or -1
 * @property {number} slot     the entry's slot in the hash, or -1
 * @property {number} empty    the block a function that does nothing, as `emptyCode` (region.js)
 *     answers it, or 0
 * @property {number} heat     times the host entered it (`run`), until the runtime reads them
 */

/** A region function (`enterRegion` supplies the state).
 * @typedef {(label: number, budget: number, ...state: number[]) => number} EntryFunction */

/** An entry's row, in words. MARKS: its label, top and empty code; LIFE: the
 * generation of its last entry, from 1; NEXT and PREVIOUS, by row plus one, the entries of its
 * page, NEXT the free rows too. */
const EIP = 0, TABLE = 1, MARKS = 2, SLOT = 3, HEAT = 4, NEXT = 5, PREVIOUS = 6, LIFE = 7;
const ROW_SHIFT = 3;
/** The rows of a page of words: a row never crosses one. */
const ROWS_MASK = (PAGE_MASK + 1 >>> ROW_SHIFT) - 1;
const ROWS_SHIFT = PAGE_SHIFT - ROW_SHIFT;
/** An index is a row and the generation it was made in, so one kept past its entry is told
 * from the next entry of that row; a small integer of every engine. */
const INDEX_ROWS = 22;
export const ROW_OF = (1 << INDEX_ROWS) - 1;
const GENERATIONS = 0xff;
/** Over the generation in LIFE, one more than where the region's facts lie. */
const FACTS_SHIFT = 8;
const FACTS_MOST = 2 ** (32 - FACTS_SHIFT) - 1;
/** The keys a look goes over at most: one racing the tables' writer may find no end. */
const PROBES_MOST = 1 << 12;

/** Rows of one address lie in one probe, whatever their tops.
 * @param {number} eip @param {number} mask */
const homeOf = (eip, mask)=>{
    const mixed = Math.imul(eip, 0x9e3779b1);
    return (mixed ^ mixed >>> 15) & mask;
};

/**
 * The row of an address at a top, else at `other`, in the tables of `createEntries`; -1 for
 * none, and where they hold what no entry left there.
 * @param {Uint32Array[]} keys @param {Uint32Array[]} rows @param {number} mask
 * @param {number} eip @param {number} top @param {number} other
 */
export function rowIn(keys, rows, mask, eip, top, other){
    let second = -1;
    for (let at = homeOf(eip, mask), tried = 0; tried < PROBES_MOST; at = at + 1 & mask, tried++)
    {
        const row = keys[at >>> PAGE_SHIFT][at & PAGE_MASK] - 1;
        const words = rows[row >>> ROWS_SHIFT];
        if (row < 0 || words === undefined)
        {
            return second;
        }
        const place = (row & ROWS_MASK) << ROW_SHIFT;
        if (words[place | EIP] === eip)
        {
            const its = words[place | MARKS] >>> 16 & 0xff;
            if (its === top)
            {
                return row;
            }
            second = its === other ? row : second;
        }
    }
    return second;
}

/** Where the facts of a row's region lie, -1 where it says none.
 * @param {Uint32Array[]} rows @param {number} row */
export const factsIn = (rows, row)=>
    (rows[row >>> ROWS_SHIFT][(row & ROWS_MASK) << ROW_SHIFT | LIFE] >>> FACTS_SHIFT) - 1;

/**
 * @param {{ memory?: WebAssembly.Memory, hashBase?: number, shift?: number,
 *     load?: number, zeroed?: boolean, full?: (live: number, slots: number) => void,
 *     run?: import('./spare-pages.js').WorkspaceRun }} [hash]  the memory and the offset of
 *     the entry hash in it, and the layout's slot shift; without them the rows alone answer.
 *     `run`: whose spare pages the rows lie in. `load`: the share of the slots live past which
 *     entries stay in the map alone (three quarters), `full` told once. `zeroed`: the hash is
 *     all empty slots already, and not cleared: that wrote every page of it
 */
export function createEntries({ memory, hashBase = -1, shift = 16, load: share = 0.75,
    zeroed = false, run = undefined, full = undefined } = {})
{
    const identity = run?.identity;
    const hashed = memory !== undefined && hashBase >= 0;
    // As many slots as the shift leaves bits for; past `share` of them live,
    // entries stay in the map alone -- an open-addressed probe grows long as
    // the slots fill.
    const slotCount = 2 ** (32 - shift);
    const load = slotCount * Math.min(Math.max(share, 0.1), 0.95);
    /** @type {DataView | null} */
    let seenBy = null;
    /** One view, and another only once a growth took its buffer away: the hash lies where it
     * lay, whatever the memory grew by. */
    const view = ()=>{
        if (seenBy === null || seenBy.buffer.byteLength === 0)
        {
            seenBy = new DataView(/** @type {WebAssembly.Memory} */ (memory).buffer);
        }
        return seenBy;
    };
    const clear = ()=>new Uint8Array(/** @type {WebAssembly.Memory} */ (memory).buffer)
        .fill(0, hashBase, hashBase + slotCount * Tables.HASH_SLOT);
    /** How many lived as they were released. @type {number | undefined} */
    let ended;
    /**
     * Whether the hash is this runtime's to write. Released, or its thread said gone from the
     * run, the memory is another's by then, which a thread not yet stopped does not know.
     */
    const mine = ()=>ended === undefined && identity?.fenced() !== true;
    let inHash = 0;
    let toldFull = false;
    let removed = 0;
    if (hashed && !zeroed)
    {
        clear();
    }
    /**
     * A slot: the address, the function-table index, the label (u16), the top (u8) and
     * `empty` (u8), which the transfer reads (`finishModule`).
     *
     * @param {number} eip @param {number} table @param {number} label @param {number} top
     * @param {number} empty
     */
    const insert = (eip, table, label, top, empty)=>{
        if (hashed && inHash >= load && !toldFull)
        {
            toldFull = true;
            full?.(inHash, slotCount);
        }
        // A sentinel would give two entries the same slot on the next collision.
        if (!hashed || table < 0 || inHash >= load || eip === EMPTY || eip === REMOVED || !mine())
        {
            return -1;
        }
        const v = view();
        let slot = slotOf(eip, shift);
        // Every slot at most once: the count of live ones says one is free, but
        // the hash lies in memory a store of the guest's may reach, and a probe
        // over slots it filled would go round for ever, holding the thread.
        for (let tried = 0; tried < slotCount + HASH_NEAR; tried++)
        {
            const at = hashBase + slot * Tables.HASH_SLOT;
            const key = v.getUint32(at, true);
            if (key === EMPTY || key === REMOVED)
            {
                v.setUint32(at, eip, true);
                v.setUint32(at + EntrySlot.INDEX, table, true);
                v.setUint16(at + EntrySlot.LABEL, label, true);
                v.setUint8(at + EntrySlot.TOP, top);
                v.setUint8(at + EntrySlot.EMPTY, empty);
                inHash++;
                if (key === REMOVED)
                {
                    removed--;
                }
                return slot;
            }
            slot = nextSlot(slot, tried + 1, slotCount - 1);
        }
        throw new Error(`cork: the entry hash at 0x${hashBase.toString(16)} has no slot free`
            + ` with ${inHash} of ${slotCount} live: written by something else`);
    };
    const rows = createPagedWords(run);
    const { pages } = rows;
    /** By row. */
    const fns = new RowList(/** @type {EntryFunction | null} */ (null));
    /** The first free row plus one, 0 where none was let go of. */
    let free = 0;
    /** Rows by key, open-addressed: a row plus one, 0 for none. Never past half full. */
    let keys = createPagedWords(run);
    let keyMask = PAGE_WORDS - 1;
    /** By page, the row plus one its entries begin with. @type {Map<number, number>} */
    const byPage = new Map();

    /** @param {number} row @param {number} word */
    const get = (row, word)=>pages[row >>> ROWS_SHIFT][(row & ROWS_MASK) << ROW_SHIFT | word];
    /** @param {number} row @param {number} word @param {number} value */
    const set = (row, word, value)=>{
        pages[row >>> ROWS_SHIFT][(row & ROWS_MASK) << ROW_SHIFT | word] = value;
    };
    /** Rows of one address lie in one probe, whatever their tops. @param {number} eip */
    const home = eip=>homeOf(eip, keyMask);
    /** @param {number} at @returns {number} -1 for none */
    const keyRow = at=>keys.pages[at >>> PAGE_SHIFT][at & PAGE_MASK] - 1;
    /** @param {number} at @param {number} value */
    const setKey = (at, value)=>{
        keys.pages[at >>> PAGE_SHIFT][at & PAGE_MASK] = value;
    };
    /** @param {number} row */
    const topOf = row=>get(row, MARKS) >>> 16 & 0xff;
    /** @param {number} row */
    const indexOf = row=>(get(row, LIFE) & GENERATIONS) - 1 << INDEX_ROWS | row;
    /** The row of an address at a top, else at `other`; -1 for none.
     * @param {number} eip @param {number} top @param {number} [other] */
    const rowAt = (eip, top, other = top)=>(live === 0 ? -1
        : rowIn(keys.pages, pages, keyMask, eip, top, other));
    /** @param {number} row */
    const placeKey = row=>{
        let at = home(get(row, EIP));
        while (keyRow(at) >= 0)
        {
            at = at + 1 & keyMask;
        }
        setKey(at, row + 1);
    };
    /** A live entry's row, -1 for an index of none or of one gone. @param {number} index */
    const liveRow = index=>{
        const row = index & ROW_OF;
        return index >= 0 && row < fns.length && fns.get(row) !== null
            && indexOf(row) === index ? row : -1;
    };
    /** @param {number} index */
    const rowOf = index=>{
        const row = liveRow(index);
        if (row < 0)
        {
            throw new Error(`cork: entry ${index} is not live`);
        }
        return row;
    };
    /** Twice the room for keys, every live row placed again. */
    const growKeys = ()=>{
        const old = keys;
        keys = createPagedWords(run);
        keyMask = keyMask * 2 + 1;
        keys.reach(keyMask + 1);
        old.release();
        for (let row = 0; row < fns.length; row++)
        {
            if (fns.get(row) !== null)
            {
                placeKey(row);
            }
        }
    };
    /** Takes a row's key out, those its probe pushed on moved back over the gap.
     * @param {number} gone */
    const dropKey = gone=>{
        let gap = home(get(gone, EIP));
        while (keyRow(gap) !== gone)
        {
            gap = gap + 1 & keyMask;
        }
        for (let at = gap + 1 & keyMask; ; at = at + 1 & keyMask)
        {
            const row = keyRow(at);
            if (row < 0)
            {
                setKey(gap, 0);
                return;
            }
            // Moved where its own home is not past the gap.
            if ((at - home(get(row, EIP)) & keyMask) >= (at - gap & keyMask))
            {
                setKey(gap, row + 1);
                gap = at;
            }
        }
    };
    /** Addresses with an entry compiled for some top. */
    const specialised = createAddressSet(run);
    /**
     * Block starts some region holds but cannot enter itself -- a block the
     * x87 tracker reached with no known state, or one cut for a second top.
     * A miss at one is a candidate for a region of its own, compiled for the
     * top the machine has (`runtime.entryOf`), not a plain uncached address.
     */
    const blocked = createAddressSet(run);
    let live = 0;
    // The last entry found: the interpreter stops at an address it finds an
    // entry for, and the host's slice loop asks for the same one next.
    let lastEip = -1;
    let lastTop = -1;
    let lastEntry = -1;
    const entered = { fn: /** @type {EntryFunction} */ (()=>0), label: 0,
        table: -1 };
    /** @param {number} row */
    const removeRow = row=>{
        const eip = get(row, EIP), slot = get(row, SLOT) | 0;
        dropKey(row);
        const next = get(row, NEXT), previous = get(row, PREVIOUS);
        if (next !== 0)
        {
            set(next - 1, PREVIOUS, previous);
        }
        if (previous !== 0)
        {
            set(previous - 1, NEXT, next);
        }
        else if (next !== 0)
        {
            byPage.set(eip >>> 12, next);
        }
        else
        {
            byPage.delete(eip >>> 12);
        }
        fns.set(row, null);
        set(row, NEXT, free);
        free = row + 1;
        lastEip = -1;
        live--;
        if (slot < 0 || !mine())
        {
            return;
        }
        const at = hashBase + slot * Tables.HASH_SLOT;
        view().setUint32(at, REMOVED, true);
        // No top an entry has, and no empty code: translated calls test
        // the top and empty code as one halfword for `ANY_TOP`
        // (`addGuestCall`), which a call to address all ones must not
        // find in a removed slot.
        view().setUint16(at + EntrySlot.TOP, REMOVED_TOP, true);
        inHash--;
        removed++;
        if (removed > slotCount / 4)
        {
            // Removed slots lengthen every probe: the hash is rebuilt
            // from the live entries.
            clear();
            inHash = 0;
            removed = 0;
            for (let kept = 0; kept < fns.length; kept++)
            {
                if (fns.get(kept) !== null)
                {
                    const marks = get(kept, MARKS);
                    set(kept, SLOT, insert(get(kept, EIP), get(kept, TABLE) | 0,
                        marks & 0xffff, marks >>> 16 & 0xff, marks >>> 24));
                }
            }
        }
    };
    return {
        /**
         * Adds an entry and answers its index; an address already mapped
         * keeps its earlier entry.
         *
         * @param {number} eip @param {EntryFunction} fn @param {number} label
         * @param {number} [top] @param {number} [table]  the region's function-table index
         * @param {number} [empty]  the block a function that does nothing (`Entry`)
         */
        add(eip, fn, label, top = ANY_TOP, table = -1, empty = 0){
            if (eip !== eip >>> 0 || label > 0xffff)
            {
                throw new RangeError(`cork: an entry at ${eip} with label ${label}`);
            }
            const known = rowAt(eip, top);
            if (known >= 0)
            {
                return indexOf(known);
            }
            // No page is taken before the first entry.
            keys.reach(keyMask + 1);
            if (2 * live > keyMask)
            {
                growKeys();
            }
            let row = free - 1;
            if (row >= 0)
            {
                free = get(row, NEXT);
            }
            else
            {
                row = fns.length;
                if (row > ROW_OF)
                {
                    throw new RangeError(`cork: ${row} entries`);
                }
                rows.reach(row + 1 << ROW_SHIFT);
            }
            fns.set(row, fn);
            set(row, EIP, eip);
            set(row, TABLE, table);
            set(row, MARKS, label | top << 16 | empty << 24);
            set(row, SLOT, insert(eip, table, label, top, empty));
            set(row, HEAT, 0);
            set(row, LIFE, (get(row, LIFE) & GENERATIONS) % GENERATIONS + 1);
            const page = eip >>> 12;
            const next = byPage.get(page) ?? 0;
            set(row, NEXT, next);
            set(row, PREVIOUS, 0);
            if (next !== 0)
            {
                set(next - 1, PREVIOUS, row + 1);
            }
            byPage.set(page, row + 1);
            placeKey(row);
            // One for the top alone comes before one for any top.
            lastEip = -1;
            if (top !== ANY_TOP)
            {
                specialised.add(eip);
            }
            live++;
            return indexOf(row);
        },
        /**
         * The entry for an address at a top: compiled for that top, or for any.
         *
         * @param {number} eip @param {number} [top] @returns {number} the index, or -1
         */
        entryOf(eip, top = 0){
            if (eip === lastEip && top === lastTop)
            {
                return lastEntry;
            }
            const row = rowAt(eip, top, ANY_TOP);
            if (row < 0)
            {
                return -1;
            }
            lastEip = eip;
            lastTop = top;
            lastEntry = indexOf(row);
            return lastEntry;
        },
        /** An entry the address has now, whatever top it is for, or -1. @param {number} eip */
        heldAtSomeTop(eip){
            for (let top = 0; specialised.has(eip) && top < 8; top++)
            {
                const row = rowAt(eip, top, ANY_TOP);
                if (row >= 0)
                {
                    return indexOf(row);
                }
            }
            return -1;
        },
        /** Whether some entry at the address was compiled for a top. @param {number} eip */
        isSpecialised(eip){
            return specialised.has(eip);
        },
        /**
         * Notes that a block starts here in some region but has no entry of
         * its own: entering it there is a miss the runtime should turn into a
         * region of its own, at the top the machine has.
         * @param {number} eip
         */
        noteStart(eip){
            blocked.add(eip);
        },
        /**
         * Whether some region holds a block here that has no entry of its own.
         * @param {number} eip
         */
        isBlocked(eip){
            return blocked.has(eip);
        },
        /** Where the facts of the region it enters lie, for a reader with these tables alone
         * (`held-reader.js`). @param {number} index @param {number} facts */
        hold(index, facts){
            const row = rowOf(index);
            set(row, LIFE, get(row, LIFE) & GENERATIONS
                | (facts < FACTS_MOST ? facts + 1 << FACTS_SHIFT : 0));
        },
        /** The facts of the region with an entry at an address and top, or `NO_FACTS`.
         * @param {number} eip @param {number} top */
        holderAt(eip, top){
            const row = rowAt(eip, top, ANY_TOP);
            return row < 0 ? -1 : factsIn(pages, row);
        },
        /** The pages of the rows and of their keys, and the keys' mask. */
        tables: ()=>({ rows: pages, keys: keys.pages, keyMask }),
        /** Whether they all lie in the run now (`home` of `paged-words.js`). */
        tablesHome: ()=>rows.home() && keys.home(),
        /** @param {number} index */
        fnOf: index=>/** @type {EntryFunction} */ (fns.get(rowOf(index))),
        /** @param {number} index */
        labelOf: index=>get(rowOf(index), MARKS) & 0xffff,
        /** @param {number} index */
        eipOf: index=>get(rowOf(index), EIP),
        /** @param {number} index */
        topOf: index=>topOf(rowOf(index)),
        /** The host enters it once more: its function, label and table index, in one record
         * written over by the next. @param {number} index */
        enter(index){
            const row = index & ROW_OF;
            const words = pages[row >>> ROWS_SHIFT];
            const at = (row & ROWS_MASK) << ROW_SHIFT;
            const fn = fns.get(row);
            if (!fn || (words[at | LIFE] & GENERATIONS) - 1 !== index >> INDEX_ROWS)
            {
                throw new Error(`cork: entry ${index} is not live`);
            }
            words[at | HEAT]++;
            entered.fn = fn;
            entered.label = words[at | MARKS] & 0xffff;
            entered.table = words[at | TABLE] | 0;
            return entered;
        },
        /** How often these entries were entered since last asked, all told. By their places: a load
         * relinks while this is new to the engine, and an iterator then made an object an entry,
         * of every region at each look. @param {number[]} indices */
        takeHeat(indices){
            let heat = 0;
            for (let i = 0; i < indices.length; i++)
            {
                const row = rowOf(indices[i]);
                heat += get(row, HEAT);
                set(row, HEAT, 0);
            }
            return heat;
        },
        /** @param {number} index @returns {Entry} */
        at(index){
            const row = rowOf(index);
            const eip = get(row, EIP), marks = get(row, MARKS);
            return { eip, fn: /** @type {EntryFunction} */ (fns.get(row)), label: marks & 0xffff,
                page: eip >>> 12, top: marks >>> 16 & 0xff, table: get(row, TABLE) | 0,
                slot: get(row, SLOT) | 0, empty: marks >>> 24, heat: get(row, HEAT) };
        },
        /**
         * Moves an entry to another function-table index -- its region's function
         * in a relinked module -- in the map and in the hash translated code probes.
         *
         * @param {number} index @param {EntryFunction} fn @param {number} table
         */
        retable(index, fn, table){
            const row = liveRow(index);
            if (row < 0)
            {
                return;
            }
            fns.set(row, fn);
            set(row, TABLE, table);
            const slot = get(row, SLOT) | 0;
            if (slot >= 0 && mine())
            {
                view().setUint32(hashBase + slot * Tables.HASH_SLOT
                    + EntrySlot.INDEX, table, true);
            }
        },
        /** Removes one entry. @param {number} index */
        remove(index){
            const row = liveRow(index);
            if (row >= 0)
            {
                removeRow(row);
            }
        },
        /** How many slots a search looks at for the entries in the hash: on the mean, at the
         * most. */
        looks(){
            let sum = 0, most = 0, found = 0;
            for (let row = 0; row < fns.length; row++)
            {
                const at = fns.get(row) === null ? -1 : get(row, SLOT) | 0;
                if (at < 0)
                {
                    continue;
                }
                let looks = 1;
                for (let slot = slotOf(get(row, EIP), shift); slot !== at;)
                {
                    slot = nextSlot(slot, looks++, slotCount - 1);
                }
                sum += looks;
                most = Math.max(most, looks);
                found++;
            }
            return { mean: found > 0 ? sum / found : 0, most };
        },
        /** How many entries the hash holds, for the diagnostics. */
        hashed(){
            return inHash;
        },
        /**
         * Drops every entry that starts in the page; answers how many.
         *
         * @param {number} page
         */
        removePage(page){
            let count = 0;
            for (let row; (row = byPage.get(page)) !== undefined; count++)
            {
                removeRow(row - 1);
            }
            return count;
        },
        /** How many live, or lived as the runtime ended. */
        count(){
            return ended ?? live;
        },
        /** Every entry forgotten and their pages given back, the runtime at its end; the hash
         * is left as it is. */
        release(){
            rows.release();
            keys.release();
            specialised.release();
            blocked.release();
            run = undefined;
            ended = live;
            fns.clear();
            byPage.clear();
            free = live = 0;
            lastEip = -1;
        },
        /** The bytes the entries take, in the run's memory and in arrays of their own. */
        bytes(){
            const held = { shared: 0, own: 0 };
            for (const table of [rows, keys, specialised, blocked])
            {
                const { shared, own } = table.bytes();
                held.shared += shared;
                held.own += own;
            }
            return held;
        },
    };
}
