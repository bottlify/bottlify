/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The open files the guest reads by itself (`file-guest.js`): a few rows in its memory, each with
 * a window of its file, and with them the file pointer of an open that has one. An open has a row
 * while its file has no writer: the host gives it after a read of its own, and takes it, the
 * pointer with it, before anything else it does with the open (`taken`). A file about to be
 * written has its rows taken and their windows emptied first (`watchWriters`).
 */

import { BASE_HIGH, BASE_LOW, GENERATION, HOST, LENGTH, PLACE, SIZE_HIGH, SIZE_LOW, WINDOW }
    from './file-guest.js';
import { guestTarget } from './vfs.js';

const ROWS = 16;
const ROW_BYTES = 32;
export const WINDOW_BYTES = 16384;
/** FILE_NO_INTERMEDIATE_BUFFERING, of a handle's mode. */
const UNBUFFERED = 0x8;

/** @typedef {{ key?: string, path?: string }} Node  the volume's record of an open file */
/** @typedef {{ node: Node, position: number, write?: boolean, overlapped?: boolean,
 *     mode?: number, terms?: { shareWrite?: boolean } }} File */
/** @typedef {{ at: number, window: number, file: File | null, key: string, base: number,
 *     length: number, given: boolean, used: number }} Row */

/** What every open of a file has the same. @param {Node} node */
const keyOf = node=>node.key ?? node.path ?? '';

/**
 * @param {Object} host
 * @param {import('../common/guest.js').Guest & {
 *     compareExchange?: (address: number, expected: number, value: number) => number }} host.guest
 * @param {(address: number, expected: number, value: number) => number} host.compareExchange
 * @param {(bytes: number) => number} host.allocate  0 where there is no room
 * @param {() => { readInto: (node: any, at: number, length: number, put: any) =>
 *     number | Promise<number>, sizeOf?: (node: any) => number | undefined }} host.files
 * @param {(handle: number, address: number) => void} host.giveWord  has a handle's word name a row
 * @param {() => boolean} host.alone  whether no other process of the run may write a file, or
 *     share an open and its file pointer
 */
export function createFileRows({ guest, compareExchange, allocate, files, giveWord, alone }){
    /** @type {Row[] | null} */
    let rows = null;
    let uses = 0;
    /** How many opens may write each file. @type {Map<string, number>} */
    const writers = new Map();
    const counts = { given: 0, filled: 0, taken: 0, emptied: 0 };
    const target = guestTarget(guest);
    /** Whether the rows are given at all: for a diagnosis, and the gate's other arm. */
    let on = true;

    const place = ()=>{
        const at = allocate(ROWS * ROW_BYTES + 8);
        const windows = at === 0 ? 0 : allocate(ROWS * WINDOW_BYTES);
        if (windows === 0)
        {
            return [];
        }
        // The pair is exchanged at an address of whole eights.
        const first = Math.ceil(at / 8) * 8;
        return Array.from({ length: ROWS }, (_, k)=>{ // cold: once
            const row = first + k * ROW_BYTES;
            guest.fill(row, 0, ROW_BYTES);
            guest.set32(row + GENERATION, HOST);
            guest.set32(row + WINDOW, windows + k * WINDOW_BYTES);
            return { at: row, window: windows + k * WINDOW_BYTES, file: null, key: '', base: 0,
                length: 0, given: false, used: 0 };
        });
    };
    /** The host's from now on, its open's pointer as the guest left it. @param {Row} row */
    const take = row=>{
        if (!row.given)
        {
            return;
        }
        row.given = false;
        counts.taken++;
        const generation = guest.u32(row.at + GENERATION);
        // No guest changes it: an exchange under way there finds it another and fails.
        compareExchange(row.at + GENERATION, generation, (generation | HOST) >>> 0);
        if (row.file !== null)
        {
            row.file.position = row.base + guest.u32(row.at + PLACE);
        }
    };
    /** @param {Row} row */
    const leave = row=>{
        take(row);
        row.file = null;
        row.length = 0;
        row.key = '';
    };
    /** @param {File} file */
    const rowOf = file=>{
        if (rows !== null)
        {
            for (let k = 0; k < rows.length; k++)
            {
                if (rows[k].file === file)
                {
                    return rows[k];
                }
            }
        }
        return null;
    };
    const oldest = ()=>{
        const all = /** @type {Row[]} */ (rows);
        let found = all[0];
        for (let k = 1; k < all.length; k++)
        {
            found = all[k].used < found.used ? all[k] : found;
        }
        return found;
    };
    /** @param {File} file */
    const mayRead = file=>on && file.write !== true && file.overlapped !== true
        && ((file.mode ?? 0) & UNBUFFERED) === 0 && file.terms !== undefined
        && (writers.get(keyOf(file.node)) ?? 0) === 0 && alone();

    /**
     * The window from `at` on, as much of it as is here: a read that would wait is not waited for.
     *
     * @param {Row} row @param {File} file @param {number} at
     */
    const fill = (row, file, at)=>{
        row.length = 0;
        target.aim(row.window);
        const read = files().readInto(file.node, at, WINDOW_BYTES, target.put);
        if (typeof read !== 'number')
        {
            // What comes later is the cache's, and nobody's here.
            read.catch(()=>{});
            return false;
        }
        counts.filled++;
        row.base = at;
        row.length = read;
        return read > 0;
    };

    return {
        /** The open is the host's again before the host does anything with it. @param {File} file */
        taken(file){
            const row = rowOf(file);
            row !== null && take(row);
        },
        /**
         * A ReadFile of the host's went whole, its file pointer moved: the open's next reads may
         * be the guest's. @param {number} handle @param {File} file @param {number} from  where
         * it read
         */
        give(handle, file, from){
            if (!mayRead(file))
            {
                return;
            }
            rows ??= place();
            if (rows.length === 0)
            {
                return;
            }
            let row = rowOf(file);
            if (row === null)
            {
                row = oldest();
                leave(row);
                row.file = file;
                row.key = keyOf(file.node);
            }
            const { position } = file;
            const inside = row.length > 0 && position >= row.base
                && position <= row.base + row.length;
            const size = files().sizeOf?.(file.node);
            if (size === undefined || position - from > WINDOW_BYTES
                || !inside && !fill(row, file, from) || position > row.base + row.length)
            {
                return;
            }
            row.used = ++uses;
            const { at } = row;
            guest.set32(at + PLACE, position - row.base);
            guest.set32(at + BASE_LOW, row.base >>> 0);
            guest.set32(at + BASE_HIGH, Math.floor(row.base / 2 ** 32));
            guest.set32(at + LENGTH, row.length);
            guest.set32(at + SIZE_LOW, size >>> 0);
            guest.set32(at + SIZE_HIGH, Math.floor(size / 2 ** 32));
            const generation = guest.u32(at + GENERATION);
            // Last, by a locked exchange: whoever reads it even reads the rest as it is now.
            compareExchange(at + GENERATION, generation, (generation + 1) >>> 0);
            row.given = true;
            counts.given++;
            giveWord(handle, at);
        },
        /** The open's last handle closed. @param {File} file */
        closed(file){
            const row = rowOf(file);
            row !== null && leave(row);
        },
        /** A file is about to be written, or cut: no window of it holds from here on.
         * @param {Node} node */
        written(node){
            if (rows === null)
            {
                return;
            }
            const key = keyOf(node);
            for (let k = 0; k < rows.length; k++)
            {
                if (rows[k].file !== null && rows[k].key === key)
                {
                    take(rows[k]);
                    rows[k].length = 0;
                    counts.emptied++;
                }
            }
        },
        /** An open that may write its file, or the end of one. @param {Node} node
         * @param {1 | -1} by */
        writer(node, by){
            const key = keyOf(node);
            writers.set(key, Math.max(0, (writers.get(key) ?? 0) + by));
        },
        /** Every row is the host's: another process may write from here on. */
        takeAll(){
            rows?.forEach(leave); // cold: as a process starts
        },
        /** @param {boolean} wanted */
        turn(wanted){
            on = wanted;
            rows?.forEach(leave); // cold: a diagnosis
        },
        diagnostics: ()=>counts,
    };
}

/** @typedef {ReturnType<typeof createFileRows>} FileRows */

/**
 * Has a volume tell the rows of every open that may write and of every write, whoever's.
 *
 * A mapping holds its open after the handle has closed: the volume says when the last is gone.
 *
 * @template {{ open: Function, write: Function, truncate: Function, rename?: Function,
 *     writeOrFetch?: Function, closedLast?: (node: any) => void }} V
 * @param {V} volume @param {FileRows} rows @returns {V}
 */
export function watchWriters(volume, rows){
    const { open, write, truncate, writeOrFetch, rename } = volume;
    /** The opens that may write. @type {WeakSet<object>} */
    const writing = new WeakSet();
    volume.open = (/** @type {string} */ path, /** @type {any} */ mode)=>{
        const node = open.call(volume, path, mode);
        if (node && (mode?.write || mode?.truncate))
        {
            writing.add(node);
            rows.writer(node, 1);
            rows.written(node);
        }
        return node;
    };
    volume.closedLast = node=>{
        if (writing.delete(node))
        {
            rows.writer(node, -1);
        }
    };
    if (rename)
    {
        // An open goes by its file's new name from then on.
        volume.rename = (/** @type {any[]} */ ...args)=>{
            rows.takeAll();
            return rename.apply(volume, args);
        };
    }
    volume.write = (/** @type {any[]} */ ...args)=>{
        rows.written(args[0]);
        return write.apply(volume, args);
    };
    volume.truncate = (/** @type {any[]} */ ...args)=>{
        rows.written(args[0]);
        return truncate.apply(volume, args);
    };
    if (writeOrFetch)
    {
        volume.writeOrFetch = (/** @type {any[]} */ ...args)=>{
            rows.written(args[0]);
            return writeOrFetch.apply(volume, args);
        };
    }
    return volume;
}
