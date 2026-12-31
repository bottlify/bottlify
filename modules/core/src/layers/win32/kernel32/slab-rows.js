/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The slabs of the heap's small blocks (`guest-heap.js`) as rows in the run's memory, the
 * process's thread's alone. `heap-rust/lib.rs` reads the same rows: a cache filled or emptied in
 * one call, by address. The JavaScript is its reference, and stands in where it cannot be linked.
 * A place is told by the number of its 32-bit word in that memory, a row by its place, 0 for none.
 * A cache is the guest's memory: what is read of it is checked, as its program may write over it.
 */

import { RoomRefused } from '@bottlify/cellar';
import { viewsTo } from '@bottlify/cellar/advanced';
import { heapKernelOf } from './heap-kernel.js';

/** A slab's size, and what one directory word covers. */
export const SLAB = 16384;
export const SLAB_SHIFT = 14;

/** A cache: how many it holds, its cells' size, then the entries, a cell and its word's. */
export const CACHE = 127;
const ENTRIES = 8;
const AREA_BYTES = ENTRIES + CACHE * 8;

/**
 * A slab's row, by word. SLOTS: the guest's address of its cells' words. NEXT: cells from here
 * on were never handed out. FREED: how many free cells its stack holds, which lies after the
 * row, 16 bits each. KIND: its class's place. LISTED, BEFORE, AFTER: its place among those of
 * its class with a cell to give. TOUCHED: the next slab a drain met. The last two: its place
 * among all of its class's.
 */
export const ROW = Object.freeze({ BASE: 0, SLOTS: 1, CELL: 2, CELLS: 3, NEXT: 4, FREED: 5,
    KIND: 6, LISTED: 7, BEFORE: 8, AFTER: 9, TOUCHED: 10, HEAP: 11, CLASS: 12, OWN_BEFORE: 13,
    OWN_AFTER: 14, STACK: 16 });
/** A class's words: the last slab with a cell to give, and the first and last of all. */
const KIND = Object.freeze({ LAST: 0, OWN_FIRST: 1, OWN_LAST: 2, WORDS: 3 });
/** The end of the slabs a drain touched: no row's number. */
const END = 1;
/** The bits of a slab's number the directory's second level takes. */
const CHUNK_SHIFT = 10;
const CHUNK = 1 << CHUNK_SHIFT;

/**
 * @typedef {{ memory: WebAssembly.Memory | ArrayBufferLike | null,
 *     place: (bytes: number, options?: { name?: string }) => number,
 *     give: (at: number) => void }} Room
 */
/**
 * @typedef {Object} CacheMemory  the guest's memory, where the caches are
 * @property {(address: number) => number} readU32
 * @property {(address: number, value: number) => void} writeU32
 * @property {(to: number, from: number, length: number) => void} copyBytes
 * @property {(address: number, length: number) => number} [wordToWrite]  the word of the run's
 *     memory a range starts at, writable and whole there until this call of the host ends; -1
 *     where it is not
 * @property {(address: number, length: number) => void} [adopt]  written there, by place
 */

/** The rows of a heap with no run, a unit test's: a list of numbers. @returns {Room} */
function ownRoom(){
    let end = 2;
    /** Places given back, by how many words. @type {Map<number, number[]>} */
    const spare = new Map();
    /** @type {Map<number, number>} */
    const counts = new Map();
    return { // cold: once a heap, a test's
        memory: null,
        place(bytes){
            const count = Math.ceil(bytes / 4);
            const at = spare.get(count)?.pop() ?? (end += count) - count;
            counts.set(at, count);
            return at * 4;
        },
        give(at){
            const count = /** @type {number} */ (counts.get(at / 4));
            spare.has(count) ? spare.get(count)?.push(at / 4) : spare.set(count, [at / 4]);
        },
    };
}

/**
 * @param {Object} options
 * @param {Room} [options.run]
 * @param {number} options.from  the address the first slab's worth begins at
 * @param {number} options.span  the bytes of the arena from there
 * @param {CacheMemory} options.memory
 * @param {boolean} [options.kernel]  false: by the reference alone
 */
export function createSlabRows({ run, from, span, memory, kernel: wanted = true }){
    const room = run ?? ownRoom();
    const kernel = wanted && room.memory && memory.wordToWrite ? heapKernelOf(room.memory) : null;
    /** @type {{ ints: Int32Array | number[] }} */
    let views = { ints: [] };
    /** The run's memory as words: read anew at each use, as it is another array once it grew. */
    const words = ()=>views.ints;
    /** Words of zeros, or 0 where the run has no room for them. @param {number} count */
    const place = count=>{
        try
        {
            const at = room.place(count * 4, { name: 'heap' });
            views = room.memory ? viewsTo(room.memory, at + count * 4) : views;
            for (let word = at / 4; word < at / 4 + count; word++)
            {
                set(word, 0);
            }
            return at / 4;
        }
        catch (e){
            if (e instanceof RoomRefused)
            {
                return 0;
            }
            throw e;
        }
    };
    /** @param {number} at */
    const give = at=>room.give(at * 4);
    /** @param {number} at */
    const get = at=>words()[at] >>> 0;
    /** @param {number} at @param {number} value */
    const set = (at, value)=>{
        words()[at] = value;
    };

    /** A word for every CHUNK slabs' worth, the place of their rows' numbers: made when first
     * asked for, as a heap is made before the machine is. */
    let directory = 0;
    const chunks = Math.ceil(span / SLAB / CHUNK);
    /** The row of the slab an address is in, or 0. @param {number} address */
    const rowOver = address=>{
        const offset = address - from;
        if (directory === 0 || offset < 0 || offset >= span)
        {
            return 0;
        }
        const slab = Math.floor(offset / SLAB);
        const chunk = get(directory + (slab >>> CHUNK_SHIFT));
        return chunk === 0 ? 0 : get(chunk + slab % CHUNK);
    };
    /** @param {number} base @param {number} row @returns {boolean} false without room */
    const enter = (base, row)=>{
        if (directory === 0 && (directory = place(chunks)) === 0)
        {
            return false;
        }
        const slab = (base - from) / SLAB;
        const at = directory + (slab >>> CHUNK_SHIFT);
        if (get(at) === 0)
        {
            const chunk = place(CHUNK);
            if (chunk === 0)
            {
                return false;
            }
            set(at, chunk);
        }
        set(get(at) + slab % CHUNK, row);
        return true;
    };

    /** A free cell's place in a slab's stack, by 16 bits. @param {number} row @param {number} index */
    const readStack = (row, index)=>
        get(row + ROW.STACK + (index >>> 1)) >>> (index & 1) * 16 & 0xffff;
    /** @param {number} row @param {number} index @param {number} cell */
    const writeStack = (row, index, cell)=>{
        const at = row + ROW.STACK + (index >>> 1);
        const shift = (index & 1) * 16;
        set(at, get(at) & ~(0xffff << shift) | cell << shift);
    };

    /** Puts a row at the end of a list of its class. @param {number} row @param {number} last
     * @param {number} before @param {number} after */
    const link = (row, last, before, after)=>{
        const was = get(last);
        set(row + before, was);
        set(row + after, 0);
        if (was !== 0)
        {
            set(was + after, row);
        }
        set(last, row);
    };
    /** Takes it out of one, the rest in the order they were. @param {number} row
     * @param {number} last @param {number} before @param {number} after */
    const unlink = (row, last, before, after)=>{
        const back = get(row + before);
        const on = get(row + after);
        if (back !== 0)
        {
            set(back + after, on);
        }
        set(on === 0 ? last : on + before, back);
    };
    /** @param {number} row */
    const list = row=>{
        if (get(row + ROW.LISTED) === 0)
        {
            set(row + ROW.LISTED, 1);
            link(row, get(row + ROW.KIND) + KIND.LAST, ROW.BEFORE, ROW.AFTER);
        }
    };
    /** @param {number} row */
    const unlist = row=>{
        if (get(row + ROW.LISTED) !== 0)
        {
            set(row + ROW.LISTED, 0);
            unlink(row, get(row + ROW.KIND) + KIND.LAST, ROW.BEFORE, ROW.AFTER);
        }
    };

    /** The number of the cell that starts at `address` in a slab, or -1.
     * @param {number} row @param {number} address */
    const indexOf = (row, address)=>{
        const index = (address - get(row + ROW.BASE)) / get(row + ROW.CELL);
        return Number.isInteger(index) && index < get(row + ROW.CELLS) ? index : -1;
    };
    /** A free cell kept by the host: false where it has as many as there are, one of them named
     * twice by a cache the program wrote over. @param {number} row @param {number} index */
    const keep = (row, index)=>{
        const freed = get(row + ROW.FREED);
        if (freed >= get(row + ROW.CELLS))
        {
            return false;
        }
        writeStack(row, freed, index);
        set(row + ROW.FREED, freed + 1);
        list(row);
        return true;
    };
    /** A free cell of a class's, its row's number in `taken`: its number, or -1.
     * @param {number} kind */
    const take = kind=>{
        const row = get(kind + KIND.LAST);
        taken = row;
        if (row === 0)
        {
            return -1;
        }
        let freed = get(row + ROW.FREED);
        let next = get(row + ROW.NEXT);
        const index = freed > 0 ? readStack(row, --freed) : next++;
        set(row + ROW.FREED, freed);
        set(row + ROW.NEXT, next);
        if (freed === 0 && next === get(row + ROW.CELLS))
        {
            unlist(row);
        }
        return index;
    };
    let taken = 0;

    /** `refill` by the reference. @param {number} kind @param {number} area @param {number} most */
    const refillHere = (kind, area, most)=>{
        let count = memory.readU32(area);
        for (; count < most; count++)
        {
            const index = take(kind);
            if (index < 0)
            {
                break;
            }
            const at = area + ENTRIES + count * 8;
            memory.writeU32(at, get(taken + ROW.BASE) + index * get(taken + ROW.CELL));
            memory.writeU32(at + 4, get(taken + ROW.SLOTS) + index * 2);
        }
        memory.writeU32(area, count);
        return count;
    };
    /** `drain` by the reference. @param {number} area @param {number} most */
    const drainHere = (area, most)=>{
        const count = Math.min(memory.readU32(area), CACHE);
        const gone = Math.min(most, count);
        let touched = END;
        for (let i = 0; i < gone; i++)
        {
            const address = memory.readU32(area + ENTRIES + i * 8);
            const row = rowOver(address);
            const index = row === 0 ? -1 : indexOf(row, address);
            if (index >= 0 && keep(row, index) && get(row + ROW.TOUCHED) === 0)
            {
                set(row + ROW.TOUCHED, touched);
                touched = row;
            }
        }
        memory.copyBytes(area + ENTRIES, area + ENTRIES + gone * 8, (count - gone) * 8);
        memory.writeU32(area, count - gone);
        return touched;
    };
    /** Where the Rust finds a cache, or -1: by the reference then. @param {number} area */
    const placeOf = area=>(kernel === null ? -1
        : /** @type {NonNullable<CacheMemory['wordToWrite']>} */ (memory.wordToWrite)(area,
            AREA_BYTES));

    return {
        /** Whether the Rust does the work. */
        byKernel: kernel !== null,
        get,

        /** A heap's classes, so many: the place of the first's words, or 0.
         * @param {number} count */
        kinds: count=>place(count * KIND.WORDS),
        /** @param {number} kinds @param {number} cls */
        kindOf: (kinds, cls)=>kinds + cls * KIND.WORDS,
        /** @param {number} kinds */
        giveKinds: kinds=>give(kinds),

        /**
         * A slab's row, its cells all to give.
         *
         * @param {number} kind @param {{ base: number, slots: number, cell: number,
         *     cells: number, heap: number, cls: number }} slab
         * @returns {number} 0 where the run has no room for it
         */
        add(kind, { base, slots, cell, cells, heap, cls }){
            const row = place(ROW.STACK + Math.ceil(cells / 2));
            if (row === 0 || !enter(base, row))
            {
                row !== 0 && give(row);
                return 0;
            }
            set(row + ROW.BASE, base);
            set(row + ROW.SLOTS, slots);
            set(row + ROW.CELL, cell);
            set(row + ROW.CELLS, cells);
            set(row + ROW.KIND, kind);
            set(row + ROW.HEAP, heap);
            set(row + ROW.CLASS, cls);
            link(row, kind + KIND.OWN_LAST, ROW.OWN_BEFORE, ROW.OWN_AFTER);
            if (get(row + ROW.OWN_BEFORE) === 0)
            {
                set(kind + KIND.OWN_FIRST, row);
            }
            list(row);
            return row;
        },
        /** @param {number} row */
        remove(row){
            const kind = get(row + ROW.KIND);
            unlist(row);
            if (get(kind + KIND.OWN_FIRST) === row)
            {
                set(kind + KIND.OWN_FIRST, get(row + ROW.OWN_AFTER));
            }
            unlink(row, kind + KIND.OWN_LAST, ROW.OWN_BEFORE, ROW.OWN_AFTER);
            enter(get(row + ROW.BASE), 0);
            give(row);
        },
        /** The first of a class's slabs, in the order they were made; `ROW.OWN_AFTER` the next.
         * @param {number} kind */
        first: kind=>get(kind + KIND.OWN_FIRST),
        /** The slab a cell that starts at `address` is in, or 0. @param {number} address */
        of(address){
            const row = rowOver(address);
            return row !== 0 && indexOf(row, address) >= 0 ? row : 0;
        },
        indexOf,
        /** Whether the host holds every cell of it ever handed out. @param {number} row */
        isWhole: row=>get(row + ROW.FREED) === get(row + ROW.NEXT),
        keep,
        /** A cell of a class's to give: its address, or 0. @param {number} kind */
        cell(kind){
            const index = take(kind);
            return index < 0 ? 0 : get(taken + ROW.BASE) + index * get(taken + ROW.CELL);
        },

        /**
         * Cells from a class's slabs into its cache, up to `most`; with its heap's lock held.
         *
         * @param {number} kind @param {number} area  the cache's address @param {number} most
         * @returns {number} how many it holds: fewer once no slab has one
         */
        refill(kind, area, most){
            const at = placeOf(area);
            if (kernel === null || at < 0)
            {
                return refillHere(kind, area, most);
            }
            const count = kernel.refill(kind, at, most) >>> 0;
            memory.adopt?.(area, AREA_BYTES);
            return count;
        },
        /**
         * The oldest `most` of a cache back to their slabs; with its heap's lock held.
         *
         * @param {number} area @param {number} most @param {(row: number) => void} each
         *     told of every slab given one, the last first; it may go meanwhile
         */
        drain(area, most, each){
            const at = directory === 0 ? -1 : placeOf(area);
            let row = kernel === null || at < 0 ? drainHere(area, most)
                : kernel.drain(at, directory, from, span, most) >>> 0;
            at >= 0 && memory.adopt?.(area, AREA_BYTES);
            while (row !== END)
            {
                const next = get(row + ROW.TOUCHED);
                set(row + ROW.TOUCHED, 0);
                each(row);
                row = next;
            }
        },
    };
}
