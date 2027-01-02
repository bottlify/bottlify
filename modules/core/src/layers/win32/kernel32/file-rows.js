/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The open files the guest reads by itself (`file-guest.js`): a few rows in its memory, each a
 * window of a file and an open's file pointer. An open has one from a read of the host's until
 * the host does anything else with it, which takes the row, and the pointer, first (`taken`); of
 * a read by itself it has the pointer alone, so that the guest seeks by itself.
 */
/*
 * A file being written, by whatever handle, has its windows emptied (`watchWriters`); one that a
 * view of the program's writes with no call has none. What another process changes, or this one
 * by another name, the file's change word tells, the host and the guest alike.
 */

import {
    BASE_HIGH, BASE_LOW, CHANGE_AT, CHANGE_WAS, GENERATION, HOST, LENGTH, PLACE, READERS,
    SIZE_HIGH, SIZE_LOW, WINDOW,
} from './file-guest.js';
import { CHANGE_KINDS } from '../../../system/change-kinds.js';
import { guestTarget } from './vfs.js';

export const ROWS = 32;
const ROW_BYTES = 48;
/** What a large window has, for reads that follow one another: of every row one, 2 MiB. A window's
 * memory is another open's once its own reads elsewhere. */
export const LARGE_BYTES = 65536;
/** A read of more than this has a large window at once, as a small one would hold three of it. */
const LARGE_FROM = 4096;
/** And one of more than this none: its bytes would be copied twice for it alone. */
const LONGEST = LARGE_BYTES / 2;
/** How many windows a row leaves to readers that have not ended: a thread that ends in its call
 * never does. One is kept by its address, its lowest bit said for a large one. */
const LEFT_TO_READERS = 4;
export const WINDOW_BYTES = 16384;
/** How many pieces of files are remembered for the count of reads that come back (`again`). */
const PIECES_KEPT = 32;
/**
 * How many reads of an open one thread makes, and no other, before its seeks alone are the guest's.
 * Of an open that threads share they stay the host's as its reads are: between a seek that waits
 * for nothing and a read that does, another thread's seek fits nearly always, and on Windows
 * hardly ever.
 */
export const READS_BY_ONE = 16;
/** FILE_NO_INTERMEDIATE_BUFFERING, of a handle's mode. */
const UNBUFFERED = 0x8;

/** @typedef {{ key?: string, path?: string }} Node  the volume's record of an open file */
/** @typedef {{ node: Node, position: number, write?: boolean, overlapped?: boolean,
 *     mode?: number, terms?: { shareWrite?: boolean }, sharesPointer?: boolean,
 *     window?: { leave: (file: any) => void } | null, reader?: number, readsByOne?: number }} File
 *     `reader`: the thread that last read it, and how many reads it made, no other having read */
/** @typedef {{ at: number, window: number, room: number, left: number[], file: File | null,
 *     key: string, base: number,
 *     length: number, given: boolean, allowed: boolean, follows: boolean, used: number,
 *     near: number, size: number, kind: number,
 *     named: number, was: number, words: number[] }} Row  `room`: what its window has, 0 for none.
 *     `allowed`: the last read found that the guest may have it. `follows`: a window was filled
 *     near the last. `near`: where it was last read. `size`:
 *     the file's, as it was given. `kind`: its change word, as the names stood at `named`; `was`:
 *     what that said. `words`: where the words of handles are that were had to name it. `left`: the
 *     windows a call in the guest may be copying out of yet */

const nothing = ()=>{};
/** Where bytes go that nobody wants. */
const NOWHERE = { copy: nothing, address: ()=>null };
/** @type {readonly Row[]} */
const NO_ROWS = [];

/** What every open of a file has the same. @param {Node} node */
const keyOf = node=>node.key ?? node.path ?? '';

/**
 * @typedef {{ readInto: (node: any, at: number, length: number, put: any) =>
 *         number | Promise<number>,
 *     sizeOf?: (node: any) => number | undefined,
 *     hasWritableView?: (node: any) => boolean,
 *     changeKind?: (node: any) => number }} Files
 */
/** The volume's change words in this process's memory, and where its guest finds them.
 * @typedef {{ words: Int32Array, at: number }} Changes */
/**
 * `allocate`: 0 where there is no room. `giveWord`: has a handle's word name a row, and says where
 * that word is, null for a handle past the table. `changes`:
 * asked once, null where the process has no such words: a window is then a process's that is
 * `alone`, no other of the run there to write a file.
 */
/** @typedef {{ guest: import('../common/guest.js').Guest, files: () => Files, alone: () => boolean,
 *     changes?: () => Changes | null,
 *     compareExchange: (address: number, expected: number, value: number) => number,
 *     allocate: (bytes: number) => number, reader?: () => number,
 *     giveWord: (handle: number, address: number) => number | null,
 *     copy: (to: number, from: number, length: number) => void }} RowsHost
 */
/** @param {RowsHost} host */
export function createFileRows({ guest, compareExchange, allocate, files, copy, giveWord, alone,
    changes: lend = ()=>null, reader = ()=>0 })
{
    /** @type {Row[] | null} */
    let rows = null;
    let uses = 0;
    /** @type {Changes | null | undefined} */
    let changes;
    /** Reads that had no window, by why. `large`: of more than one holds; `far`: one by itself;
     * `waits`: its bytes were not here; `beside`: another process of the run is there; `viewed`: a
     * view of the program's writes the file. Of the far: `first`, an open's first; `short`, of 4 KB
     * and less; `again`, in a piece of the file that one of the last ones was in, by any open. */
    const counts = { given: 0, filled: 0, taken: 0, emptied: 0, large: 0, far: 0, waits: 0,
        beside: 0, viewed: 0, first: 0, short: 0, again: 0 };
    /** The pieces of 64 KB the last reads by themselves were in, whatever open read them. */
    const pieces = { keys: /** @type {string[]} */ (new Array(PIECES_KEPT).fill('')),
        at: new Float64Array(PIECES_KEPT), next: 0 };
    /** What a read by itself was. @param {Row} row @param {number} at @param {number} count
     * @param {boolean} isFirst  of its open */
    const countFar = (row, at, count, isFirst)=>{
        counts.far++;
        counts.first += isFirst ? 1 : 0;
        counts.short += count <= LARGE_FROM ? 1 : 0;
        const piece = Math.floor(at / LARGE_BYTES);
        for (let k = 0; k < PIECES_KEPT; k++)
        {
            if (pieces.at[k] === piece && pieces.keys[k] === row.key)
            {
                counts.again++;
                return;
            }
        }
        pieces.keys[pieces.next] = row.key;
        pieces.at[pieces.next] = piece;
        pieces.next = (pieces.next + 1) % PIECES_KEPT;
    };
    let target = guestTarget(guest);
    /** Whether the rows are given at all: for a diagnosis, and the gate's other arm. */
    let on = true;

    /** cold: once. @returns {Row[]} */
    const place = ()=>{
        const at = allocate(ROWS * ROW_BYTES + 8);
        if (at === 0)
        {
            return []; // cold: once
        }
        // The pair is exchanged at an address of whole eights.
        const first = Math.ceil(at / 8) * 8;
        return Array.from({ length: ROWS }, (_, k)=>{ // cold: once
            const row = first + k * ROW_BYTES;
            guest.fill(row, 0, ROW_BYTES);
            guest.set32(row + GENERATION, HOST);
            // cold: once a row
            return { at: row, window: 0, room: 0, left: [], file: null, key: '', base: 0,
                length: 0, given: false, allowed: false, follows: false, used: 0, near: 0,
                size: 0, kind: -1, named: 0, was: 0, words: [] };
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
            // A seek before the window wraps, as the guest seeks in a file below 4 GiB alone.
            const at = row.base + guest.u32(row.at + PLACE);
            row.file.position = row.base < 2 ** 32 && row.size < 2 ** 32 ? at % 2 ** 32 : at;
        }
    };
    /** @param {Row} row */
    const leave = row=>{
        take(row);
        // The row is another file's next: a handle that named it still would read that one, and
        // move its pointer. One closed since may have a word of another object's by now.
        for (let k = 0; k < row.words.length; k++)
        {
            if (guest.u32(row.words[k]) === row.at)
            {
                guest.set32(row.words[k], 0);
            }
        }
        row.words.length = 0;
        row.file = null;
        row.length = 0;
        row.key = '';
        row.allowed = false;
        row.follows = false;
        if (!readBy(row) && row.room > 0)
        {
            spareOf(row.room).push(row.window);
            row.room = 0;
        }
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
    /** Whether an open may have a row, the reads that may not for another's sake counted.
     * @param {File} file */
    const mayRead = file=>{
        if (!on || file.overlapped === true || ((file.mode ?? 0) & UNBUFFERED) !== 0
            || file.terms === undefined)
        {
            return false;
        }
        // Its pointer moves with no word to this process.
        const isAlone = file.sharesPointer !== true && (changes !== null || alone());
        const isViewed = isAlone && (files().hasWritableView?.(file.node) ?? false);
        counts.beside += isAlone ? 0 : 1;
        counts.viewed += isViewed ? 1 : 0;
        return isAlone && !isViewed;
    };

    /** Whether what a row has of its file is so yet. @param {Row} row */
    const stands = row=>!changes || Atomics.load(changes.words, row.kind) === row.was;
    /** What a row's change word says now, for bytes about to be read. @param {Row} row
     * @param {Node} node */
    const lookAt = (row, node)=>{
        if (!changes)
        {
            guest.set32(row.at + CHANGE_AT, row.at + CHANGE_WAS);
            return;
        }
        const { words, at } = changes;
        const names = Atomics.load(words, CHANGE_KINDS);
        if (row.kind < 0 || row.named !== names)
        {
            // By another name it may be kept elsewhere.
            row.named = names;
            row.kind = files().changeKind?.(node) ?? 0;
        }
        row.was = Atomics.load(words, row.kind);
        guest.set32(row.at + CHANGE_AT, at + row.kind * 4);
        guest.set32(row.at + CHANGE_WAS, row.was);
    };

    /** Windows no row has, small and large. */
    const spare = /** @type {number[]} */ ([]);
    const spareLarge = /** @type {number[]} */ ([]);
    /** @param {number} room */
    const spareOf = room=>(room === LARGE_BYTES ? spareLarge : spare);
    /** The windows left to readers are any row's again: there is no reader. @param {Row} row */
    const readBy = row=>{
        if (guest.u32(row.at + READERS) !== 0)
        {
            return true;
        }
        while (row.left.length > 0)
        {
            const kept = /** @type {number} */ (row.left.pop());
            spareOf(kept % 2 === 1 ? LARGE_BYTES : WINDOW_BYTES).push(kept - kept % 2);
        }
        return false;
    };
    /** A window of the row's that no call in the guest is reading, large where that is wanted and
     * there is room for one. @param {Row} row @param {number} room @returns {boolean} */
    const windowFor = (row, room)=>{
        const isRead = readBy(row);
        if (!isRead && row.room >= room)
        {
            return true;
        }
        if (isRead && row.left.length === LEFT_TO_READERS)
        {
            return false;
        }
        const next = spareOf(room).pop() ?? allocate(room);
        if (next === 0)
        {
            return room > WINDOW_BYTES && windowFor(row, WINDOW_BYTES);
        }
        if (isRead)
        {
            row.left.push(row.window + (row.room === LARGE_BYTES ? 1 : 0));
        }
        else if (row.room > 0)
        {
            spareOf(row.room).push(row.window);
        }
        row.window = next;
        row.room = room;
        guest.set32(row.at + WINDOW, next);
        return true;
    };

    /**
     * The window from `at` on, as much of it as is here: a read that would wait is not waited for.
     *
     * @param {Row} row @param {File} file @param {number} at @param {number} room
     */
    const fill = (row, file, at, room)=>{
        row.length = 0;
        if (!windowFor(row, room))
        {
            return false;
        }
        // Before the bytes: a change made since is told by it.
        lookAt(row, file.node);
        target.aim(row.window);
        const read = files().readInto(file.node, at, row.room, target.put);
        if (typeof read !== 'number')
        {
            // What comes later is the cache's, and nobody's here: a window by then is another
            // place's of a file, or another file's.
            target.aim(NOWHERE);
            target = guestTarget(guest);
            read.catch(nothing);
            return false;
        }
        counts.filled++;
        row.base = at;
        row.length = read;
        return read > 0;
    };

    const api = {
        /** The open is the host's again before the host does anything with it. @param {File} file */
        taken(file){
            const row = rowOf(file);
            row !== null && take(row);
        },
        /**
         * A ReadFile of the host's by way of a window, which the guest's next ones may be from.
         *
         * @param {File} file @param {number} at @param {number} count @param {number} to
         * @returns {number} how many bytes went to the buffer, or -1: read as if there were none
         */
        read(file, at, count, to){
            let row = rowOf(file);
            if (row !== null)
            {
                row.allowed = false;
            }
            const by = reader();
            // Once another thread has read it, it is not one's again.
            file.readsByOne = file.reader === undefined || file.reader === by
                ? (file.readsByOne ?? 0) + 1 : -Infinity;
            file.reader = by;
            if (count === 0)
            {
                return -1;
            }
            if (changes === undefined)
            {
                changes = lend();
            }
            if (!mayRead(file))
            {
                return -1;
            }
            rows ??= place();
            if (rows.length === 0)
            {
                return -1;
            }
            if (row === null)
            {
                row = oldest();
                leave(row);
                row.file = file;
                row.key = keyOf(file.node);
                row.near = -Infinity;
                row.kind = -1;
                file.window = api;
            }
            row.used = ++uses;
            row.allowed = true;
            const held = row.length > 0 && stands(row) && at >= row.base
                && at + count <= row.base + row.length;
            const isFirst = row.near === -Infinity;
            const isNear = Math.abs(at - row.near) <= LARGE_BYTES;
            row.near = at;
            if (!held && (count > LONGEST || !isNear))
            {
                // A read by itself: a window for it alone would cost more than it.
                count > LONGEST ? counts.large++ : countFar(row, at, count, isFirst);
                row.length = 0;
                row.follows = false;
                return -1;
            }
            if (!held)
            {
                const room = row.follows || count > LARGE_FROM ? LARGE_BYTES : WINDOW_BYTES;
                row.follows = true;
                if (!fill(row, file, at, room))
                {
                    counts.waits++;
                    return -1;
                }
            }
            const read = Math.min(count, row.base + row.length - at);
            copy(to, row.window + at - row.base, read);
            return read;
        },
        /**
         * The open's next reads are the guest's, from its file pointer on, where a window has it;
         * where none has, its seeks alone, unless threads share it (`READS_BY_ONE`).
         *
         * @param {number} handle @param {File} file
         */
        give(handle, file){
            const row = rowOf(file);
            const { position } = file;
            if (row === null || !row.allowed)
            {
                return;
            }
            if (row.length === 0 || position < row.base || position > row.base + row.length)
            {
                if ((file.readsByOne ?? 0) < READS_BY_ONE)
                {
                    return;
                }
                row.length = 0;
                row.base = position;
                lookAt(row, file.node);
            }
            const size = files().sizeOf?.(file.node);
            if (size === undefined)
            {
                return;
            }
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
            row.size = size;
            counts.given++;
            const word = giveWord(handle, at);
            if (word !== null && !row.words.includes(word))
            {
                row.words.push(word);
            }
        },
        /** The open's last handle closed. @param {File} file */
        closed(file){
            const row = rowOf(file);
            row !== null && leave(row);
        },
        /** The open has a row no more, its pointer its own again. @param {File} file */
        leave(file){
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
        /** A view of the program's writes a file with no call from here on. @param {Node} node */
        viewed(node){
            this.written(node);
            // And whoever else keeps bytes of it (`msvcrt/stream-rows.js`) is told.
            changes && Atomics.add(changes.words, files().changeKind?.(node) ?? 0, 1);
        },
        /** A file's length is about to be set: to what it is, no window of it is less so.
         * @param {Node} node @param {number} size */
        cut(node, size){
            const key = keyOf(node);
            const all = rows ?? NO_ROWS;
            for (let k = 0; k < all.length; k++)
            {
                const row = all[k];
                if (row.file !== null && row.key === key
                    && !(row.size === size && stands(row)))
                {
                    this.written(node);
                    return;
                }
            }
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
    return api;
}

/** @typedef {ReturnType<typeof createFileRows>} FileRows */

/** cold: a write that waits. @param {Promise<any>} done @param {FileRows} rows @param {Node} node */
const emptiedAfter = (done, rows, node)=>done.finally(()=>rows.written(node));

/** A change of a volume's that tells the rows of it. @param {any} volume @param {Function} change
 * @param {FileRows} rows */
const watched = (volume, change, rows)=>(/** @type {any[]} */ ...args)=>{
    rows.written(args[0]);
    const done = change.apply(volume, args);
    return typeof done?.then === 'function' ? emptiedAfter(done, rows, args[0]) : done;
};

/**
 * Has a volume tell the rows of every write of a file and every cut, whoever's: as it begins, and
 * again as one that waited is done, since a read beside it may have had a window filled.
 *
 * @template {{ open: Function, write: Function, truncate: Function, writeOrFetch?: Function,
 *     rename?: Function, copyWithin?: Function }} V
 * @param {V} volume @param {FileRows} rows @returns {V}
 */
export function watchWriters(volume, rows){
    const { open, rename, write, truncate, writeOrFetch, copyWithin } = volume;
    volume.write = watched(volume, write, rows);
    volume.copyWithin = copyWithin && ((/** @type {any[]} */ ...args)=>{
        rows.written(args[1]);
        return copyWithin.apply(volume, args);
    });
    volume.truncate = (/** @type {any} */ node, /** @type {number} */ size)=>{
        rows.cut(node, size);
        return truncate.call(volume, node, size);
    };
    volume.writeOrFetch = writeOrFetch && watched(volume, writeOrFetch, rows);
    volume.open = (/** @type {string} */ path, /** @type {any} */ mode)=>{
        const node = open.call(volume, path, mode);
        node && mode?.truncate && rows.written(node);
        return node;
    };
    if (rename)
    {
        // An open goes by its file's new name from then on.
        volume.rename = (/** @type {any[]} */ ...args)=>{
            rows.takeAll();
            return rename.apply(volume, args);
        };
    }
    return volume;
}
