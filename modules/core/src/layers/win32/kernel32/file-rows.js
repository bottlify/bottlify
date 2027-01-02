/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The files the guest reads by itself (`file-guest.js`): a few rows in its memory, each an open's
 * file pointer and what is known of its file, and a table of pieces of 64 KB, which every open of a
 * file shares and which stay once it is closed. An open has a row from its first moment until the
 * host does anything else with it, which takes the row, and the pointer, first (`taken`).
 */
/*
 * A file being written, by whatever handle, loses its pieces (`watchWriters`); one that a view of
 * the program's writes with no call has none. What another process changes, or this one by another
 * name, the file's change word tells, the host and the guest alike. A file is known by its name,
 * and once names have changed by what the volume says of it: another by that name is another.
 */

import {
    BASE, CHANGE_AT, CHANGE_WAS, FILE, GENERATION, HOST, LENGTH, LIES, NUMBER, OWNER, PIECES,
    PIECE_BYTES, PIECE_LENGTH, PLACE, READ_AT, SETS, SIZE_HIGH, SIZE_LOW, placesOf,
} from './file-guest.js';
import { CHANGE_KINDS } from '../../../system/change-kinds.js';
import { guestTarget } from './vfs.js';

export const ROWS = 32;
const ROW_BYTES = 48;
/** How many pieces there are, two to a place: 4 MiB of the program's memory at the most, each asked
 * for when first filled. */
const TABLE = SETS * 2;
/** A read of more than this is the volume's whole: its bytes would be copied twice for it alone. */
const LONGEST = PIECE_LENGTH / 2;
/** How many of the last reads by themselves are remembered: a piece they come back to is filled. */
const PLACES_KEPT = 32;
/** How many files' numbers are kept. */
const FILES_KEPT = 1024;
/** FILE_NO_INTERMEDIATE_BUFFERING, of a handle's mode. */
const UNBUFFERED = 0x8;

/** @typedef {{ key?: string, path?: string }} Node  the volume's record of an open file */
/** @typedef {{ node: Node, position: number, read?: boolean, write?: boolean,
 *     overlapped?: boolean,
 *     mode?: number, terms?: { shareWrite?: boolean }, sharesPointer?: boolean,
 *     window?: { leave: (file: any) => void } | null }} File */
/** @typedef {{ number: number, kind: number, names: number, version: string, size: number,
 *     was: number }} Known  a file: the number its pieces go by; its change word, and what it is
 *     (`versionOf`), as the names stood at `names`; its size as it was last given, and what its
 *     word said then */
/** @typedef {{ at: number, file: File | null, key: string, base: number,
 *     given: boolean, allowed: boolean, used: number, near: number, words: number[] }} Row
 *     `allowed`: the last read found that the guest may have it. `near`: where it was last read.
 *     `words`: where the words of handles are that were had to name it */
/** @typedef {{ at: number, lies: number, filled: number }} Piece  `lies`: its memory, 0 for none
 *     yet; `filled`: which filling was the last */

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
 *     changeKind?: (node: any) => number,
 *     versionOf?: (node: any) => string }} Files
 */
/** The volume's change words in this process's memory, and where its guest finds them.
 * @typedef {{ words: Int32Array, at: number }} Changes */
/**
 * `allocate`: 0 where there is no room. `giveWord`: has a handle's word name a row, and says where
 * that word is, null for a handle past the table. `isRead`: whether a thread that has not ended
 * says it copies out of a piece, by the piece's address in the table. `changes`: asked once, null
 * where the process has no such words: a file's pieces are then a process's that is `alone`, no
 * other of the run there to write it, and go with the file's last open.
 */
/** @typedef {{ guest: import('../common/guest.js').Guest, files: () => Files, alone: () => boolean,
 *     changes?: () => Changes | null,
 *     compareExchange: (address: number, expected: number, value: number) => number,
 *     allocate: (bytes: number) => number,
 *     isRead: (piece: number) => boolean,
 *     giveWord: (handle: number, address: number) => number | null,
 *     copy: (to: number, from: number, length: number) => void }} RowsHost
 */
/** @param {RowsHost} host */
export function createFileRows({ guest, compareExchange, allocate, files, copy, giveWord, alone,
    isRead, changes: lend = ()=>null })
{
    /** @type {Row[] | null} */
    let rows = null;
    /** @type {Piece[]} */
    let pieces = [];
    /** Where their table is. */
    let table = 0;
    let uses = 0;
    let fillings = 0;
    /** @type {Changes | null | undefined} */
    let changes;
    /** @type {Map<string, Known>} */
    const known = new Map();
    let numbers = 0;
    /** Reads that no piece answered, by why. `large`: of more than is worth one; `far`: by itself,
     * in a piece none of the last was in; `waits`: its bytes were not here, or threads were copying
     * out of both its places; `beside`: another process of the run is there; `viewed`: a view of
     * the program's writes the file. Of the far `first` were an open's first. `held`: what the
     * host answered from pieces. */
    const counts = { given: 0, filled: 0, taken: 0, emptied: 0, large: 0, far: 0, waits: 0,
        beside: 0, viewed: 0, first: 0, held: 0 };
    /** The pieces the last reads by themselves were in, by their files' numbers. */
    const places = { files: new Float64Array(PLACES_KEPT), at: new Float64Array(PLACES_KEPT),
        next: 0 };
    let target = guestTarget(guest);
    /** Whether the rows are given at all: for a diagnosis, and the gate's other arm. */
    let on = true;

    /** cold: once. @returns {Row[]} */
    const place = ()=>{
        const at = allocate(ROWS * ROW_BYTES + TABLE * PIECE_BYTES + 8);
        if (at === 0)
        {
            return []; // cold: once
        }
        // The pair is exchanged at an address of whole eights.
        const first = Math.ceil(at / 8) * 8;
        guest.fill(first, 0, ROWS * ROW_BYTES + TABLE * PIECE_BYTES);
        table = first + ROWS * ROW_BYTES;
        pieces = Array.from({ length: TABLE }, (_, k)=>( // cold: once
            { at: table + k * PIECE_BYTES, lies: 0, filled: 0 })); // cold: once a piece
        return Array.from({ length: ROWS }, (_, k)=>{ // cold: once
            const row = first + k * ROW_BYTES;
            guest.set32(row + GENERATION, HOST);
            guest.set32(row + PIECES, table);
            // cold: once a row
            return { at: row, file: null, key: '', base: 0, given: false,
                allowed: false, used: 0, near: 0, words: [] };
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
            row.file.position = row.base * PIECE_LENGTH + guest.u32(row.at + PLACE);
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
        row.key = '';
        row.allowed = false;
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
    /** An open's row, the longest unused given to one that had none; null where there are none.
     * @param {File} file */
    const rowFor = file=>{
        rows ??= place();
        if (rows.length === 0)
        {
            return null;
        }
        let row = rowOf(file);
        if (row === null)
        {
            row = oldest();
            leave(row);
            row.file = file;
            row.key = keyOf(file.node);
            row.near = -Infinity;
            file.window = api;
        }
        row.used = ++uses;
        row.allowed = true;
        return row;
    };
    /** Whether an open may have a row, the reads that may not for another's sake counted.
     * @param {File} file */
    const mayRead = file=>{
        if (!on || file.overlapped === true || ((file.mode ?? 0) & UNBUFFERED) !== 0
            || file.terms === undefined)
        {
            return false;
        }
        if (changes === undefined)
        {
            changes = lend();
        }
        // Its pointer moves with no word to this process.
        const isAlone = file.sharesPointer !== true && (changes !== null || alone());
        const isViewed = isAlone && (files().hasWritableView?.(file.node) ?? false);
        counts.beside += isAlone ? 0 : 1;
        counts.viewed += isViewed ? 1 : 0;
        return isAlone && !isViewed;
    };

    /** What a file's change word says now. @param {Known} file */
    const saidOf = file=>(changes ? Atomics.load(changes.words, file.kind) : 0);
    /** The file a row's open is of, as the names stand now. @param {Row} row @param {Node} node */
    const look = (row, node)=>{
        const names = changes ? Atomics.load(changes.words, CHANGE_KINDS) : 0;
        let file = known.get(row.key);
        if (file === undefined || file.names !== names)
        {
            const volume = files();
            // Before what is asked of it: a name changed meanwhile is looked at again.
            const kind = volume.changeKind?.(node) ?? 0;
            const version = changes ? volume.versionOf?.(node) ?? '' : '';
            if (file === undefined || file.version !== version || file.kind !== kind)
            {
                if (known.size >= FILES_KEPT)
                {
                    known.clear(); // cold: once in so many files
                }
                // cold: once a file
                file = { number: ++numbers, kind, names, version, size: -1, was: 0 };
                known.set(row.key, file);
            }
            file.names = names;
        }
        return file;
    };
    /** @param {Known} file @param {number} number @returns {Piece | null} as it stands */
    const pieceOf = (file, number)=>{
        const first = placesOf(file.number, number) / PIECE_BYTES;
        for (let k = first; k < first + 2; k++)
        {
            const { at } = pieces[k];
            if (guest.u32(at + OWNER) === file.number && guest.u32(at + NUMBER) === number
                && guest.u32(at + READ_AT) === saidOf(file) >>> 0)
            {
                return pieces[k];
            }
        }
        return null;
    };
    /** A piece is nobody's: no call begun in the guest from now on reads it. @param {number} at */
    const disown = at=>{
        const owner = guest.u32(at + OWNER);
        owner !== 0 && compareExchange(at + OWNER, owner, 0);
    };
    /** @param {number} number  a file's */
    const disownAll = number=>{
        for (let k = 0; k < pieces.length; k++)
        {
            guest.u32(pieces[k].at + OWNER) === number && disown(pieces[k].at);
        }
    };
    /** No open has a row, and no file a piece. */
    const leaveAll = ()=>{
        for (const row of rows ?? NO_ROWS)
        {
            leave(row);
        }
        for (const { at } of pieces)
        {
            disown(at);
        }
    };
    /** The place a piece is filled in: its own where it was, or of its two one never filled, or the
     * one filled first; the other where a thread is copying out of that. Null where one is out of
     * both, or there is no room.
     * @param {Known} file @param {number} number */
    const placeFor = (file, number)=>{
        const first = placesOf(file.number, number) / PIECE_BYTES;
        const [one, two] = [pieces[first], pieces[first + 1]];
        const isIts = (/** @type {Piece} */ { at })=>guest.u32(at + OWNER) === file.number
            && guest.u32(at + NUMBER) === number;
        let piece = isIts(one) || (!isIts(two) && one.filled < two.filled) ? one : two;
        disown(piece.at);
        // Looked at after that: a thread that says so later finds it nobody's.
        if (isRead(piece.at))
        {
            piece = piece === one ? two : one;
            disown(piece.at);
            if (isRead(piece.at))
            {
                return null;
            }
        }
        piece.lies ||= allocate(PIECE_LENGTH);
        return piece.lies === 0 ? null : piece;
    };
    /**
     * A piece filled, where all of it is here: a read that would wait is not waited for.
     *
     * @param {Known} file @param {Node} node @param {number} number
     */
    const fill = (file, node, number)=>{
        const piece = placeFor(file, number);
        if (piece === null)
        {
            return null;
        }
        // Before the bytes: a change made since is told by it.
        const said = saidOf(file);
        target.aim(piece.lies);
        const read = files().readInto(node, number * PIECE_LENGTH, PIECE_LENGTH, target.put);
        if (typeof read !== 'number')
        {
            // What comes later is the cache's, and nobody's here: the piece by then is another's.
            target.aim(NOWHERE);
            target = guestTarget(guest);
            read.catch(nothing);
            return null;
        }
        counts.filled++;
        piece.filled = ++fillings;
        guest.set32(piece.at + NUMBER, number);
        guest.set32(piece.at + LENGTH, read);
        guest.set32(piece.at + LIES, piece.lies);
        guest.set32(piece.at + READ_AT, said >>> 0);
        // Last, by a locked exchange: whoever finds it the file's finds the rest as it is now.
        compareExchange(piece.at + OWNER, 0, file.number);
        return piece;
    };
    /** Whether one of the last reads by themselves was there; it is from now on.
     * @param {number} file @param {number} number */
    const cameBack = (file, number)=>{
        for (let k = 0; k < PLACES_KEPT; k++)
        {
            if (places.files[k] === file && places.at[k] === number)
            {
                return true;
            }
        }
        places.files[places.next] = file;
        places.at[places.next] = number;
        places.next = (places.next + 1) % PLACES_KEPT;
        return false;
    };
    /**
     * Bytes of a piece to the program.
     *
     * @param {Piece} piece @param {number} from @param {number} to @param {number} count
     * @returns {number} how many it had of them
     */
    const given = (piece, from, to, count)=>{
        const read = Math.max(0, Math.min(count, guest.u32(piece.at + LENGTH) - from));
        read > 0 && copy(to, piece.lies + from, read);
        return read;
    };

    const api = {
        /** The open is the host's again before the host does anything with it. @param {File} file */
        taken(file){
            const row = rowOf(file);
            row !== null && take(row);
        },
        /** A file has been opened to be read: its pointer is the guest's from there.
         * @param {number} handle @param {File} file */
        opened(handle, file){
            if (file.read && !file.write && mayRead(file) && rowFor(file) !== null)
            {
                this.give(handle, file);
            }
        },
        /**
         * A ReadFile of the host's by way of a piece or two, which the guest's next may be from.
         *
         * @param {File} file @param {number} at @param {number} count @param {number} to
         * @returns {number} how many bytes went to the buffer, or -1: read as if there were none
         */
        read(file, at, count, to){
            const had = rowOf(file);
            if (had !== null)
            {
                had.allowed = false;
            }
            if (count === 0 || !mayRead(file))
            {
                return -1;
            }
            const row = rowFor(file);
            if (row === null)
            {
                return -1;
            }
            const its = look(row, file.node);
            const isFirst = row.near === -Infinity;
            const isNear = Math.abs(at - row.near) <= PIECE_LENGTH;
            row.near = at;
            if (count > LONGEST)
            {
                counts.large++;
                return -1;
            }
            const number = Math.floor(at / PIECE_LENGTH);
            const from = at - number * PIECE_LENGTH;
            const here = Math.min(count, PIECE_LENGTH - from);
            let one = pieceOf(its, number);
            let two = here === count ? null : pieceOf(its, number + 1);
            if (one === null || (two === null && here !== count))
            {
                if (!cameBack(its.number, number) && !isNear)
                {
                    // A read by itself: a piece for it alone would cost more than it.
                    counts.far++;
                    counts.first += isFirst ? 1 : 0;
                    return -1;
                }
                one ??= fill(its, file.node, number);
                two = one === null || here === count ? null
                    : two ?? fill(its, file.node, number + 1);
                if (one === null || (two === null && here !== count))
                {
                    counts.waits++;
                    return -1;
                }
            }
            const read = given(one, from, to, here);
            const all = two === null || read < here ? read
                : read + given(two, 0, to + here, count - here);
            counts.held += all > 0 ? 1 : 0;
            return all > 0 ? all : -1;
        },
        /**
         * The open's next calls are the guest's, from its file pointer on: reads where a piece has
         * them, and seeks.
         *
         * @param {number} handle @param {File} file
         */
        give(handle, file){
            const row = rowOf(file);
            if (row === null || !row.allowed)
            {
                return;
            }
            const { position } = file;
            const its = look(row, file.node);
            const number = Math.floor(position / PIECE_LENGTH);
            const said = saidOf(its);
            const size = files().sizeOf?.(file.node);
            if (size === undefined)
            {
                return;
            }
            its.size = size;
            its.was = said;
            row.base = size < 2 ** 32 && position < 2 ** 32 ? 0 : number;
            const { at } = row;
            guest.set32(at + PLACE, position - row.base * PIECE_LENGTH);
            guest.set32(at + BASE, row.base);
            guest.set32(at + FILE, its.number);
            guest.set32(at + SIZE_LOW, size >>> 0);
            guest.set32(at + SIZE_HIGH, Math.floor(size / 2 ** 32));
            // With no words of the volume's, the row's own says that nothing changed.
            guest.set32(at + CHANGE_AT, changes ? changes.at + its.kind * 4 : at + CHANGE_WAS);
            guest.set32(at + CHANGE_WAS, said >>> 0);
            const generation = guest.u32(at + GENERATION);
            // Last, by a locked exchange: whoever reads it even reads the rest as it is now.
            compareExchange(at + GENERATION, generation, (generation + 1) >>> 0);
            row.given = true;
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
            if (row === null)
            {
                return;
            }
            leave(row);
            // With nobody to tell of a change, what is kept is kept beside an open alone.
            changes || this.leftAlone(keyOf(file.node));
        },
        /** A file's pieces go, where no open of it has a row. @param {string} key */
        leftAlone(key){
            for (const one of rows ?? NO_ROWS)
            {
                if (one.key === key)
                {
                    return;
                }
            }
            this.forgotten(key);
        },
        /** The open has a row no more, its pointer its own again. @param {File} file */
        leave(file){
            const row = rowOf(file);
            row !== null && leave(row);
        },
        /** No piece of a file is its own any more. @param {string} key
         * @returns {boolean} whether an open of it was given since the last time */
        forgotten(key){
            const file = known.get(key);
            if (file === undefined)
            {
                return false;
            }
            const wasGiven = file.size >= 0;
            disownAll(file.number);
            file.size = -1;
            return wasGiven;
        },
        /** A file is about to be written, or cut: no piece of it holds from here on.
         * @param {Node} node */
        written(node){
            const key = keyOf(node);
            const all = rows ?? NO_ROWS;
            let did = this.forgotten(key);
            for (let k = 0; k < all.length; k++)
            {
                if (all[k].file !== null && all[k].key === key)
                {
                    take(all[k]);
                    did = true;
                }
            }
            counts.emptied += did ? 1 : 0;
        },
        /** A view of the program's writes a file with no call from here on. @param {Node} node */
        viewed(node){
            this.written(node);
            // And whoever else keeps bytes of it (`msvcrt/stream-rows.js`) is told.
            changes && Atomics.add(changes.words, files().changeKind?.(node) ?? 0, 1);
        },
        /** A file's length is about to be set: to what it is, no piece of it is less so.
         * @param {Node} node @param {number} size */
        cut(node, size){
            const file = known.get(keyOf(node));
            if (file !== undefined && !(file.size === size && file.was === saidOf(file)))
            {
                this.written(node);
            }
        },
        /** Every row is the host's: another process may write from here on, or a name is another's. */
        takeAll(){
            leaveAll();
        },
        /** @param {boolean} wanted */
        turn(wanted){
            on = wanted;
            leaveAll();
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
 * again as one that waited is done, since a read beside it may have had a piece filled.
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
