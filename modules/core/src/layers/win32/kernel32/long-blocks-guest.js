/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The heap's blocks past the cells' size, to a megabyte, in the guest: one freed is laid on a
 * shelf of its heap, and the next of about its size is taken off it. Each block the host placed
 * has a row (`long-blocks.js`), whose two words - where it is, and how large while the program has
 * it - are exchanged as one: who changes them has the block, and a call that changes nothing is
 * the host's as it was made. A cell that outgrows itself moves here too.
 */

/** @typedef {import('../msvcrt/guest-code.js').Guest} Guest */
/** @typedef {import('../msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../msvcrt/guest-code.js').ptr} ptr */

/** The sizes these take: past the largest cell, to a megabyte. */
export const LEAST = 4096;
export const MOST = 0x100000;

/** A row, by byte: the block's address, or 0; its state; the bytes it has room for; its heap.
 * The state is 0 while the block is free, else LIVE, GIVEN where its bytes are as the host gave
 * them, and its size above those. */
export const BLOCK = 0;
export const STATE = 4;
export const ROOM = 8;
export const HEAP_OF = 12;
export const ROW_BYTES = 16;
export const LIVE = 1;
export const GIVEN = 2;
export const SIZE_SHIFT = 2;
/** A block's row is one of this many together, which its page says. */
export const WAYS = 4;
export const SET_BYTES = 64;
export const SETS = 1024;

/** A heap's shelves, a kind of size after another from here in its control block: a quarter of a
 * doubling each, of so many places, a place a row and the room of its block. */
export const SHELVES = 0x8040;
export const SHELF_BYTES = 128;
export const PLACE_BYTES = 8;
export const KINDS = 33;
/** The kinds to 16 KB have sixteen places, those to 64 KB four, to 256 KB two and the rest one:
 * what a heap's shelves hold at most is some eleven megabytes. */
export const KINDS_OF_SIXTEEN = 8;
const KINDS_OF_FOUR = 16;
const KINDS_OF_TWO = 24;
/** A place being filled or emptied: no row's address. */
export const BUSY = 1;

/** A heap's control block says so here. */
const MAGIC = 4;
const HEAP_MAGIC = 0x50414548;
export const CONTROL_BYTES = SHELVES + KINDS * SHELF_BYTES;

/** What HeapAlloc's flags may be: not serialized, exceptions, zeroes; HeapReAlloc's, in place. */
const ALLOC_FLAGS = 0x1 | 0x4 | 0x8;
const IN_PLACE = 0x10;
const ZEROES = 0x8;

/** The cells as `guest-heap.js` lays them out: a slab's record, and in a control block each class's
 * cache. */
export const SLAB_SHIFT = 14;
export const CELL_BYTES = 4;
export const SLAB_BASE = 12;
export const SLAB_CELLS = 16;
export const SLAB_CLASS = 20;
export const SIZES = 32;
export const CLASSES = 0x40;
export const CLASS_SHIFT = 10;
export const ENTRIES = 8;
export const CACHE = 127;

/** Written where the code is placed: the rows, the arena's start and its bytes, the slabs'
 * directory and the classes of the sizes, and the C runtime's heap. */
export const ROWS = new Uint32Array(1);
export const ARENA_FROM = new Uint32Array(1);
export const ARENA_BYTES = new Uint32Array(1);
export const DIRECTORY = new Uint32Array(1);
export const CLASS_MAP = new Uint32Array(1);
export const RUNTIME_HEAP = new Uint32Array(1);

/**
 * The kind of a size from 4096 on: 0 to 32.
 *
 * @guestCode cdecl
 * @param {u32} bytes
 * @returns {u32}
 */
export function kindOf(bytes){
    let doubling = 0;
    let rest = bytes >>> 12;
    while (rest > 1)
    {
        rest = rest >>> 1;
        doubling++;
    }
    const kind = (doubling * 4 + (bytes >>> (doubling + 10) & 3)) >>> 0;
    return kind < KINDS ? kind : KINDS - 1;
}

/**
 * How many places a kind's shelf has.
 *
 * @guestCode cdecl
 * @param {u32} kind
 * @returns {u32}
 */
export function placesOf(kind){
    return kind < KINDS_OF_SIXTEEN ? 16 : kind < KINDS_OF_FOUR ? 4 : kind < KINDS_OF_TWO ? 2 : 1;
}

/**
 * The row of a block, whoever has it, or 0.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32'>} guest @param {u32} rows @param {ptr} block
 * @returns {u32}
 */
export function rowOf({ u32 }, rows, block){
    const low = block >>> 0;
    /** @type {ptr} */
    const whole = low;
    if (low === 0 || block !== whole)
    {
        return 0;
    }
    const set = (low >>> 12 ^ low >>> 17 ^ low >>> 22) & SETS - 1;
    let row = (rows + set * SET_BYTES) >>> 0;
    for (let way = 0; way < WAYS; way++)
    {
        if (u32(row + BLOCK) === low)
        {
            return row;
        }
        row = (row + ROW_BYTES) >>> 0;
    }
    return 0;
}

/**
 * A block of `bytes` off a heap's shelves, the program's from then on, or 0: of the kind the size
 * is, where one has room for it, else of the next, whose every block has.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'exchangePair'>} guest @param {u32} heap
 * @param {u32} bytes  from LEAST to MOST
 * @returns {u32}
 */
export function takeOff({ u32, exchangePair }, heap, bytes){
    const kind = kindOf(bytes);
    for (let next = kind; next <= ((kind + 1) >>> 0) && next < KINDS; next++)
    {
        let place = (heap + SHELVES + next * SHELF_BYTES) >>> 0;
        for (let left = placesOf(next); left > 0; left--)
        {
            const row = u32(place);
            const room = u32(place + 4);
            if (row > BUSY && room >= bytes && exchangePair(place, row, room, 0, 0) !== 0)
            {
                const block = u32(row + BLOCK);
                return exchangePair(row, block, 0, block, (bytes << SIZE_SHIFT | LIVE) >>> 0)
                    !== 0 ? block : 0;
            }
            place = (place + PLACE_BYTES) >>> 0;
        }
    }
    return 0;
}

/**
 * A live block laid on its heap's shelf: 1, or 0 with nothing changed where it has no place left,
 * or the block is not the program's any more.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'exchangePair'>} guest @param {u32} row @param {u32} block
 * @returns {u32}
 */
export function layDown({ u32, exchangePair }, row, block){
    const state = u32(row + STATE);
    const room = u32(row + ROOM);
    const heap = u32(row + HEAP_OF);
    if ((state & LIVE) === 0 || exchangePair(row, block, state, block, state) === 0)
    {
        return 0;
    }
    const kind = kindOf(room);
    let place = (heap + SHELVES + kind * SHELF_BYTES) >>> 0;
    for (let left = placesOf(kind); left > 0; left--)
    {
        if (u32(place) === 0 && exchangePair(place, 0, 0, BUSY, 0) !== 0)
        {
            if (exchangePair(row, block, state, block, 0) !== 0)
            {
                return exchangePair(place, BUSY, 0, row, room);
            }
            exchangePair(place, BUSY, 0, 0, 0);
            return 0;
        }
        place = (place + PLACE_BYTES) >>> 0;
    }
    return 0;
}

/**
 * The record of the slab a live cell starts in, or 0.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32'>} guest @param {ptr} block
 * @returns {u32}
 */
export function slabOf({ u32 }, block){
    const low = block >>> 0;
    /** @type {ptr} */
    const whole = low;
    const from = (low - ARENA_FROM[0]) >>> 0;
    if (block !== whole || from >= ARENA_BYTES[0])
    {
        return 0;
    }
    const slab = u32(DIRECTORY[0] + (from >>> SLAB_SHIFT) * 4);
    if (slab === 0)
    {
        return 0;
    }
    const offset = (low - u32(slab + SLAB_BASE)) >>> 0;
    const cell = u32(slab + CELL_BYTES);
    const index = (offset / cell) >>> 0;
    return index < u32(slab + SLAB_CELLS) && Math.imul(index, cell) >>> 0 === offset ? slab : 0;
}

/**
 * A live cell's bytes in a larger block of its heap, the cell back in its class's cache: the
 * block, or 0 with nothing changed where the lock, the cache or the block is not to be had.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u8' | 'u16' | 'u32' | 'setU16' | 'setU32' | 'copyUp' | 'fill'
 *     | 'compareExchange' | 'exchangePair'>} guest
 * @param {u32} slab @param {u32} block @param {u32} bytes @param {u32} zeroTo  or 0 for none
 * @returns {u32}
 */
export function movedCell({ u8, u16, u32, setU16, setU32, copyUp, fill, compareExchange,
    exchangePair }, slab, block, bytes, zeroTo)
{
    const heap = u32(slab);
    if (bytes > MOST || compareExchange(heap, 0, 1) !== 0)
    {
        return 0;
    }
    const index = ((block - u32(slab + SLAB_BASE) >>> 0) / u32(slab + CELL_BYTES)) >>> 0;
    const word = (slab + SIZES + index * 2) >>> 0;
    const size = u16(word);
    const cache = (heap + CLASSES + (u32(slab + SLAB_CLASS) << CLASS_SHIFT)) >>> 0;
    const kept = u32(cache);
    /** @type {u32} */
    let moved = 0;
    if (size !== 0 && kept < CACHE)
    {
        if (bytes > LEAST)
        {
            moved = takeOff({ u32, exchangePair }, heap, bytes);
        }
        else
        {
            const area = (heap + CLASSES
                + (u8(CLASS_MAP[0] + (bytes + 7 >>> 3)) << CLASS_SHIFT)) >>> 0;
            const left = u32(area);
            if (left !== 0 && left <= CACHE)
            {
                const entry = (area + ENTRIES - 8 + left * 8) >>> 0;
                moved = u32(entry);
                setU16(u32(entry + 4), (bytes + 1) >>> 0);
                setU32(area, (left - 1) >>> 0);
            }
        }
    }
    if (moved !== 0)
    {
        const old = (size - 1) >>> 0;
        copyUp(moved, block, old);
        if (zeroTo > old)
        {
            fill(moved + old, 0, (zeroTo - old) >>> 0);
        }
        setU16(word, 0);
        setU32(cache + ENTRIES + kept * 8, block);
        setU32(cache + ENTRIES + kept * 8 + 4, word);
        setU32(cache, (kept + 1) >>> 0);
    }
    compareExchange(heap, 1, 0);
    return moved;
}

/**
 * LPVOID HeapAlloc(HANDLE hHeap, DWORD dwFlags, SIZE_T dwBytes)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} heap @param {u32} flags @param {ptr} bytes
 * @returns {ptr}
 */
export function longAlloc({ u32, fill, exchangePair, host, pointerBytes }, heap, flags, bytes){
    const size = bytes >>> 0;
    /** @type {ptr} */
    const whole = size;
    const control = heap >>> 0;
    if (bytes !== whole || size <= LEAST || size > MOST
        || (flags & ~ALLOC_FLAGS) !== 0
        || (control - ARENA_FROM[0]) >>> 0 > ARENA_BYTES[0] - CONTROL_BYTES >>> 0
        || u32(control + MAGIC) !== HEAP_MAGIC)
    {
        return host();
    }
    const block = takeOff({ u32, exchangePair }, control, size);
    if (block === 0)
    {
        return host();
    }
    if ((flags & ZEROES) !== 0)
    {
        fill(block, 0, (size + pointerBytes - 1 & -pointerBytes) >>> 0);
    }
    return block;
}

/**
 * BOOL HeapFree(HANDLE hHeap, DWORD dwFlags, LPVOID lpMem)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} heap @param {u32} flags @param {ptr} block
 * @returns {u32}
 */
export function longFree({ u32, exchangePair, host }, heap, flags, block){
    const row = rowOf({ u32 }, ROWS[0], block);
    if (row === 0 || (heap >>> 0) !== u32(row + HEAP_OF)
        || layDown({ u32, exchangePair }, row, block >>> 0) === 0)
    {
        return host();
    }
    return 1;
}

/**
 * SIZE_T HeapSize(HANDLE hHeap, DWORD dwFlags, LPCVOID lpMem)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} heap @param {u32} flags @param {ptr} block
 * @returns {u32}
 */
export function longSize({ u32, exchangePair, host }, heap, flags, block){
    const row = rowOf({ u32 }, ROWS[0], block);
    if (row === 0 || (heap >>> 0) !== u32(row + HEAP_OF))
    {
        return host();
    }
    const state = u32(row + STATE);
    if ((state & LIVE) === 0
        || exchangePair(row, block >>> 0, state, block >>> 0, state) === 0)
    {
        return host();
    }
    return state >>> SIZE_SHIFT;
}

/**
 * LPVOID HeapReAlloc(HANDLE hHeap, DWORD dwFlags, LPVOID lpMem, SIZE_T dwBytes)
 *
 * In place where the block has the room and keeps half of it: a smaller one's is given back. A
 * cell moves to a larger.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} heap @param {u32} flags @param {ptr} block @param {ptr} bytes
 * @returns {ptr}
 */
export function longReAlloc({ u8, u16, u32, setU16, setU32, copyUp, fill, compareExchange,
    exchangePair, host, pointerBytes }, heap, flags, block, bytes)
{
    const row = rowOf({ u32 }, ROWS[0], block);
    const size = bytes >>> 0;
    /** @type {ptr} */
    const whole = size;
    if (bytes !== whole || (flags & ~(ALLOC_FLAGS | IN_PLACE)) !== 0)
    {
        return host();
    }
    const wanted = (size + pointerBytes - 1 & -pointerBytes) >>> 0;
    if (row === 0)
    {
        const slab = slabOf({ u32 }, block);
        if (slab === 0 || u32(slab) !== (heap >>> 0) || (flags & IN_PLACE) !== 0
            || size <= u32(slab + CELL_BYTES))
        {
            return host();
        }
        const moved = movedCell({ u8, u16, u32, setU16, setU32, copyUp, fill, compareExchange,
            exchangePair }, slab, block >>> 0, size, (flags & ZEROES) !== 0 ? wanted : 0);
        if (moved === 0)
        {
            return host();
        }
        return moved;
    }
    if ((heap >>> 0) !== u32(row + HEAP_OF))
    {
        return host();
    }
    const state = u32(row + STATE);
    const room = u32(row + ROOM);
    if ((state & LIVE) === 0 || size <= LEAST || size > room || size < room >>> 1
        || exchangePair(row, block >>> 0, state, block >>> 0,
            (size << SIZE_SHIFT | state & GIVEN | LIVE) >>> 0) === 0)
    {
        return host();
    }
    const old = state >>> SIZE_SHIFT;
    if ((flags & ZEROES) !== 0 && size > old)
    {
        fill(block + old, 0, (wanted - old) >>> 0);
    }
    return block;
}

/**
 * void *malloc(size_t size)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} bytes
 * @returns {ptr}
 */
export function longMalloc({ u32, exchangePair, host }, bytes){
    const size = bytes >>> 0;
    /** @type {ptr} */
    const whole = size;
    if (bytes !== whole || size <= LEAST || size > MOST)
    {
        return host();
    }
    const block = takeOff({ u32, exchangePair }, RUNTIME_HEAP[0], size);
    if (block === 0)
    {
        return host();
    }
    return block;
}

/**
 * void *calloc(size_t count, size_t size)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} count @param {ptr} size
 * @returns {ptr}
 */
export function longCalloc({ u32, fill, exchangePair, host, pointerBytes }, count, size){
    const many = count >>> 0;
    const each = size >>> 0;
    /** @type {ptr} */
    const wholeCount = many;
    /** @type {ptr} */
    const wholeSize = each;
    // Of two factors below these bounds the product is below 2^32.
    if (count !== wholeCount || size !== wholeSize || many === 0 || each > MOST || many > MOST
        || (many >>> 11) !== 0 && (each >>> 11) !== 0)
    {
        return host();
    }
    const bytes = Math.imul(many, each) >>> 0;
    if (bytes <= LEAST || bytes > MOST)
    {
        return host();
    }
    const block = takeOff({ u32, exchangePair }, RUNTIME_HEAP[0], bytes);
    if (block === 0)
    {
        return host();
    }
    fill(block, 0, (bytes + pointerBytes - 1 & -pointerBytes) >>> 0);
    return block;
}

/**
 * void free(void *block)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} block
 * @returns {void}
 */
export function longFreeOfC({ u32, exchangePair, host }, block){
    const row = rowOf({ u32 }, ROWS[0], block);
    if (row === 0 || layDown({ u32, exchangePair }, row, block >>> 0) === 0)
    {
        return /** @type {any} */ (host());
    }
}

/**
 * size_t _msize(void *block)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} block
 * @returns {u32}
 */
export function longMsize({ u32, exchangePair, host }, block){
    const row = rowOf({ u32 }, ROWS[0], block);
    if (row === 0)
    {
        return host();
    }
    const state = u32(row + STATE);
    if ((state & LIVE) === 0
        || exchangePair(row, block >>> 0, state, block >>> 0, state) === 0)
    {
        return host();
    }
    return state >>> SIZE_SHIFT;
}

/**
 * void *realloc(void *block, size_t size)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} block @param {ptr} bytes
 * @returns {ptr}
 */
export function longRealloc({ u8, u16, u32, setU16, setU32, copyUp, fill, compareExchange,
    exchangePair, host }, block, bytes)
{
    const row = rowOf({ u32 }, ROWS[0], block);
    const size = bytes >>> 0;
    /** @type {ptr} */
    const whole = size;
    if (bytes !== whole)
    {
        return host();
    }
    if (row === 0)
    {
        const slab = slabOf({ u32 }, block);
        // Where it moves is the C runtime's heap, whichever it was of: another's is the host's.
        if (slab === 0 || u32(slab) !== RUNTIME_HEAP[0] || size <= u32(slab + CELL_BYTES))
        {
            return host();
        }
        const moved = movedCell({ u8, u16, u32, setU16, setU32, copyUp, fill, compareExchange,
            exchangePair }, slab, block >>> 0, size, 0);
        if (moved === 0)
        {
            return host();
        }
        return moved;
    }
    const state = u32(row + STATE);
    const room = u32(row + ROOM);
    if ((state & LIVE) === 0 || size <= LEAST || size > room || size < room >>> 1
        || exchangePair(row, block >>> 0, state, block >>> 0,
            (size << SIZE_SHIFT | state & GIVEN | LIVE) >>> 0) === 0)
    {
        return host();
    }
    return block;
}
