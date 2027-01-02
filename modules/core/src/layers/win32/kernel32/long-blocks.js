/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The host's side of the blocks past the cells' size that the guest frees and hands out again by
 * itself (`long-blocks-guest.js`): a row for each the host placed lately, and the shelves of each
 * heap taken down when the arena wants the room, when they stood untouched, or the heap goes.
 *
 * The arena's allocator knows such a block as one placed once: what the guest made of it since
 * is in its row, and told to the allocator before anyone asks it of the block.
 */

import { hostWhole } from '../../../system/host-clock.js';
import { BLOCK, BUSY, GIVEN, HEAP_OF, KINDS, KINDS_OF_SIXTEEN, LEAST, LIVE, MOST, PLACE_BYTES,
    ROOM, ROW_BYTES, SETS, SET_BYTES, SHELF_BYTES, SHELVES, SIZE_SHIFT, STATE, WAYS, kindOf,
    placesOf, rowOf } from './long-blocks-guest.js';

/** What the rows take: four thousand blocks, four to a set. */
export const ROWS_BYTES = SETS * SET_BYTES;
/** A block no call took off its shelf for so long is the arena's again. */
const UNTOUCHED_MS = 10_000;
/** A kind asked of the host so many times since a rest is asked for on, and so many more blocks of
 * the size are laid on its shelf with the one it gets. */
const ASKED_ON = 4;
const LAID_WITH = 8;
/** Every place of a heap's shelves, from its control block. */
const PLACES = placesOfShelves();

/**
 * @typedef {{ address: number, size: number, capacity: number, owner: any, fresh: boolean,
 *     recycledTo?: number }} Block  of the arena's
 */

/**
 * @param {{ allocator: { block: (address: number) => Block | null,
 *     free: (address: number) => boolean,
 *     allocate: (bytes: number, heap: number) => number },
 *     memory: { readU32: (address: number) => number,
 *     writeU32: (address: number, value: number) => void,
 *     compareExchangeU32?: (address: number, expected: number, value: number) => number },
 *     heaps: () => Iterable<number>, now?: () => number }} options
 *     heaps: every heap that has shelves
 */
export function createLongBlocks({ allocator, memory, heaps, now = hostWhole }){
    /** Where the rows are, 0 until the guest's routines are placed. */
    let rows = 0;
    /** Where they end: kept, as an address past 1 GiB is an object each time it is added up. */
    let end = 0;
    /** The set's way the next row without a free one goes to. */
    let next = 0;
    /** By the heap, the row that lay on each of its places at the last look.
     * @type {Map<number, Uint32Array>} */
    const stood = new Map();
    let looked = now();
    const counts = { placed: 0, forgotten: 0, takenDown: 0, laidAhead: 0 };
    /** How many times the host was asked for each kind since a rest. */
    const asked = new Uint32Array(KINDS);
    const reader = { u32: memory.readU32 };

    /** Changes a word no other thread changed meanwhile. @param {number} at
     * @param {number} held @param {number} value */
    const change = (at, held, value)=>{
        if (memory.compareExchangeU32)
        {
            return memory.compareExchangeU32(at, held, value) === held;
        }
        if (memory.readU32(at) !== held)
        {
            return false;
        }
        memory.writeU32(at, value);
        return true;
    };

    /** @param {number} address */
    const rowAt = address=>(rows === 0 ? 0 : rowOf(reader, rows, address));

    /** What the guest made of a live block told to the allocator.
     * @param {number} address @param {number} state */
    const tell = (address, state)=>{
        const block = allocator.block(address);
        if (block !== null)
        {
            block.size = state >>> SIZE_SHIFT;
            if ((state & GIVEN) === 0)
            {
                // Another's bytes are in it.
                block.fresh = false;
                block.recycledTo = block.address + block.capacity;
            }
        }
        return block;
    };

    /** A live block's row emptied, as the host alone has the block from now on: false where it is
     * the program's no more. @param {number} row @param {number} address */
    const forget = (row, address)=>{
        for (;;)
        {
            const state = memory.readU32(row + STATE);
            if ((state & LIVE) === 0)
            {
                return false;
            }
            if (change(row + STATE, state, 0))
            {
                change(row + BLOCK, address, 0);
                tell(address, state);
                return true;
            }
        }
    };

    /** A row of a set for a new block: a free one, else a live block's, which is the host's alone
     * from then on; 0 where every one of them is on a shelf. @param {number} address */
    const rowFor = address=>{
        const set = rows + ((address >>> 12 ^ address >>> 17 ^ address >>> 22) & SETS - 1)
            * SET_BYTES;
        for (let way = 0; way < WAYS; way++)
        {
            if (memory.readU32(set + way * ROW_BYTES + BLOCK) === 0)
            {
                return set + way * ROW_BYTES;
            }
        }
        for (let tried = 0; tried < WAYS; tried++)
        {
            const row = set + (next++ & WAYS - 1) * ROW_BYTES;
            if (forget(row, memory.readU32(row + BLOCK)))
            {
                counts.forgotten++;
                return row;
            }
        }
        return 0;
    };

    /** What lies on one place is the arena's again: whether anything did.
     * @param {number} place */
    const takeDown = place=>{
        const row = memory.readU32(place);
        if (row <= BUSY || !change(place, row, BUSY))
        {
            return false;
        }
        memory.writeU32(place + 4, 0);
        change(place, BUSY, 0);
        const address = memory.readU32(row + BLOCK);
        change(row + BLOCK, address, 0);
        allocator.free(address);
        counts.takenDown++;
        return true;
    };

    /** A new block laid on a free place of a shelf: false where there is no room for it.
     * @param {number} heap @param {number} at @param {number} bytes */
    const lay = (heap, at, bytes)=>{
        const address = allocator.allocate(bytes, heap);
        const row = address === 0 ? 0 : rowFor(address);
        if (row === 0 || !change(at, 0, BUSY))
        {
            address !== 0 && allocator.free(address);
            return false;
        }
        const room = allocator.block(address)?.capacity ?? 0;
        memory.writeU32(row + ROOM, room);
        memory.writeU32(row + HEAP_OF, heap);
        change(row + BLOCK, 0, address);
        memory.writeU32(at + 4, room);
        change(at, BUSY, row);
        counts.laidAhead++;
        return true;
    };

    /** Where the next row with a block is from one on, or the end. @param {number} from */
    const nextRow = from=>{
        let row = from;
        while (row < end && memory.readU32(row + BLOCK) === 0)
        {
            row += ROW_BYTES;
        }
        return row;
    };

    /** A heap's shelves taken down, or every heap's: whether anything lay there.
     * @param {number} [heap] */
    const clear = heap=>{
        let any = false;
        const all = rows === 0 ? [] : heap === undefined ? heaps() : [heap]; // cold: room is wanted
        for (const one of all)
        {
            for (const place of PLACES)
            {
                any = takeDown(one + place) || any;
            }
        }
        return any;
    };

    /** What waits on shelves, in bytes: asked as room is, so nothing is made. */
    const freeBytes = ()=>{
        let bytes = 0;
        for (let row = nextRow(rows); row < end; row = nextRow(row + ROW_BYTES))
        {
            bytes += (memory.readU32(row + STATE) & LIVE) !== 0 ? 0 : memory.readU32(row + ROOM);
        }
        return bytes;
    };
    /** The rows by what the guest has of them. */
    const held = ()=>{
        let live = 0;
        let onShelves = 0;
        for (let row = nextRow(rows); row < end; row = nextRow(row + ROW_BYTES))
        {
            const isLive = (memory.readU32(row + STATE) & LIVE) !== 0;
            live += isLive ? 1 : 0;
            onShelves += isLive ? 0 : 1;
        }
        // cold: for a report
        return { live, onShelves, bytesOnShelves: freeBytes() };
    };

    return {
        /** The guest's routines read the rows there, which are zeros. @param {number} at */
        begin(at){
            rows = at;
            end = at + ROWS_BYTES;
        },
        rows: ()=>rows,

        /** A block the host placed for a heap: the guest may free it from now on.
         * @param {number} heap @param {number} address @param {number} bytes */
        placed(heap, address, bytes){
            const room = rows === 0 || bytes <= LEAST || bytes > MOST ? 0
                : allocator.block(address)?.capacity ?? 0;
            const row = room === 0 ? 0 : rowFor(address);
            if (row === 0)
            {
                return;
            }
            memory.writeU32(row + ROOM, room);
            memory.writeU32(row + HEAP_OF, heap);
            change(row + STATE, 0, (bytes << SIZE_SHIFT | GIVEN | LIVE) >>> 0);
            change(row + BLOCK, 0, address);
            counts.placed++;
        },

        /** A heap's program asked the host for so many bytes: where it does so over and over, the
         * next of the kind wait on the shelf. @param {number} heap @param {number} bytes */
        layAhead(heap, bytes){
            const kind = rows === 0 || bytes <= LEAST ? KINDS : kindOf(bytes);
            if (kind >= KINDS_OF_SIXTEEN || ++asked[kind] < ASKED_ON)
            {
                return;
            }
            const shelf = heap + SHELVES + kind * SHELF_BYTES;
            for (let place = 0; place < LAID_WITH; place++)
            {
                const at = shelf + place * PLACE_BYTES;
                if (memory.readU32(at) === 0 && !lay(heap, at, bytes))
                {
                    return;
                }
            }
        },

        /** A block as the allocator has it, by what the guest made of it: null for one it freed,
         * undefined for one with no row. @param {number} address */
        block(address){
            const row = rowAt(address);
            if (row === 0)
            {
                return undefined;
            }
            const state = memory.readU32(row + STATE);
            return (state & LIVE) === 0 ? null : tell(address, state);
        },

        /** The block is the host's to free or to make another size: false for one the guest freed.
         * @param {number} address */
        take(address){
            const row = rowAt(address);
            return row === 0 || forget(row, address);
        },

        clear,

        /** All the allocator says of a heap's blocks is so: its shelves taken down, and each live
         * block's size told. @param {number} heap */
        settle(heap){
            clear(heap);
            for (let row = nextRow(rows); row < end; row = nextRow(row + ROW_BYTES))
            {
                const state = memory.readU32(row + STATE);
                memory.readU32(row + HEAP_OF) === heap && (state & LIVE) !== 0
                    && tell(memory.readU32(row + BLOCK), state);
            }
        },

        /** The heap goes: what it had, on a shelf or not, is the allocator's. @param {number} heap */
        drop(heap){
            clear(heap);
            stood.delete(heap); // cold: once a heap
            for (let row = nextRow(rows); row < end; row = nextRow(row + ROW_BYTES))
            {
                memory.readU32(row + HEAP_OF) === heap && forget(row, memory.readU32(row + BLOCK));
            }
        },

        /** The program rests: what lay on a shelf since the last look is taken down. */
        rested(){
            const at = now();
            if (rows === 0 || at - looked < UNTOUCHED_MS)
            {
                return;
            }
            looked = at;
            asked.fill(0);
            for (const heap of heaps()) // cold: once in ten seconds
            {
                // cold: once a heap
                const before = stood.get(heap) ?? new Uint32Array(PLACES.length);
                stood.set(heap, before);
                for (let place = 0; place < PLACES.length; place++)
                {
                    const row = memory.readU32(heap + PLACES[place]);
                    before[place] = row > BUSY && !(before[place] === row
                        && takeDown(heap + PLACES[place])) ? row : 0;
                }
            }
        },

        /** Whether a block waits on a shelf: free, though the allocator has it placed.
         * @param {number} address */
        isFree(address){
            const row = rowAt(address);
            return row !== 0 && (memory.readU32(row + STATE) & LIVE) === 0;
        },

        /** What waits on shelves, in bytes: no less the program's to have than the arena's room. */
        freeBytes,

        diagnostics: ()=>({ ...held(), ...counts }),
    };
}

function placesOfShelves(){
    const places = [];
    for (let kind = 0; kind < KINDS; kind++)
    {
        for (let place = 0; place < placesOf(kind); place++)
        {
            places.push(SHELVES + kind * SHELF_BYTES + place * PLACE_BYTES);
        }
    }
    return places;
}
