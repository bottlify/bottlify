/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the storages of dynamic vertex and index buffers lie in the guest's heap. What such a
 * buffer lends the graphics worker is found by the pages written, so whatever else lies on its
 * pages and is written lends it again: a program's own data, or a buffer beside it. One of a
 * page or more has its pages to itself, for less than a page each; smaller ones lie together,
 * beside no other data, since a page for each would cost a game of a thousand of them
 * megabytes.
 */

const PAGE = 4096;
/** How much small storages are given room by at once. */
const ROOM = 4 * PAGE;
const ALIGNMENT = 16;

/** @param {number} bytes @param {number} to */
const roundUp = (bytes, to)=>Math.ceil(bytes / to) * to;

/** @typedef {{ base: number, free: { at: number, size: number }[] }} Room */

/**
 * @param {{ allocate: (bytes: number, options?: { alignment?: number, owner?: symbol }) => number,
 *     free: (address: number) => unknown }} heap
 * @param {symbol} owner  whose the heap's blocks are
 */
export function createDynamicStorages(heap, owner){
    /** @type {Room[]} */
    const rooms = [];
    /** Each storage by its address: what was asked for, and the room a small one lies in. */
    /** @type {Map<number, { bytes: number, room: Room | null }>} */
    const storages = new Map();

    /** A small storage's place in a room, or 0. @param {Room} room @param {number} size */
    const placeIn = (room, size)=>{
        const index = room.free.findIndex(span=>span.size >= size);
        if (index < 0)
        {
            return 0;
        }
        const span = room.free[index];
        const { at } = span;
        span.at += size;
        span.size -= size;
        if (span.size === 0)
        {
            room.free.splice(index, 1);
        }
        return at;
    };

    /** @param {number} size @returns {{ address: number, room: Room | null }} */
    const small = size=>{
        for (const room of rooms)
        {
            const address = placeIn(room, size);
            if (address !== 0)
            {
                return { address, room };
            }
        }
        const base = heap.allocate(ROOM, { alignment: PAGE, owner });
        if (base === 0)
        {
            return { address: 0, room: null };
        }
        const room = { base, free: [{ at: base, size: ROOM }] };
        rooms.push(room);
        return { address: placeIn(room, size), room };
    };

    /** @param {Room} room @param {number} at @param {number} size */
    const giveBack = (room, at, size)=>{
        const { free } = room;
        const next = free.findIndex(span=>span.at > at);
        const index = next < 0 ? free.length : next;
        free.splice(index, 0, { at, size });
        for (let left = Math.max(index - 1, 0); left < free.length - 1 && left <= index;)
        {
            if (free[left].at + free[left].size === free[left + 1].at)
            {
                free[left].size += free[left + 1].size;
                free.splice(left + 1, 1);
            }
            else
            {
                left++;
            }
        }
        if (free[0].size === ROOM)
        {
            rooms.splice(rooms.indexOf(room), 1);
            heap.free(room.base);
        }
    };

    return {
        /** @param {number} bytes @returns {number}  the address, or 0 where the heap has no room */
        allocate(bytes){
            const { address, room } = bytes < PAGE
                ? small(roundUp(Math.max(bytes, 1), ALIGNMENT))
                : { address: heap.allocate(roundUp(bytes, PAGE), { alignment: PAGE, owner }),
                    room: null };
            if (address !== 0)
            {
                storages.set(address, { bytes, room });
            }
            return address;
        },
        /** @param {number} address @returns {boolean}  whether it was one of these */
        free(address){
            const storage = storages.get(address);
            if (!storage)
            {
                return false;
            }
            storages.delete(address);
            if (storage.room)
            {
                giveBack(storage.room, address, roundUp(Math.max(storage.bytes, 1), ALIGNMENT));
            }
            else
            {
                heap.free(address);
            }
            return true;
        },
        /** How many storages there are by size, the bytes asked for and the heap's they take. */
        figures(){
            const figures = { small: 0, upTo64K: 0, upTo1M: 0, larger: 0, asked: 0,
                taken: rooms.length * ROOM };
            for (const { bytes, room } of storages.values())
            {
                figures.asked += bytes;
                figures.taken += room ? 0 : roundUp(bytes, PAGE);
                figures[bytes < PAGE ? 'small' : bytes <= 0x10000 ? 'upTo64K'
                    : bytes <= 0x100000 ? 'upTo1M' : 'larger']++;
            }
            return figures;
        },
    };
}
